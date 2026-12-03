import "server-only";
import { randomUUID } from "node:crypto";
import { createLocalJWKSet, errors as joseErrors, jwtVerify, type JSONWebKeySet } from "jose";
import { ApiError } from "../api";
import type { AbdmRuntime } from "./config";
import { AbdmMessage } from "@/models/abdm";

/**
 * ABDM V3 gateway client. Every call carries a gateway session token and the
 * REQUEST-ID / TIMESTAMP / X-CM-ID headers; HIP and HIU calls add X-HIP-ID /
 * X-HIU-ID. Asynchronous answers arrive later on the bridge (app/api/v3/…)
 * carrying our REQUEST-ID as `response.requestId`.
 */

export class AbdmError extends ApiError {
  constructor(message: string, public httpStatus = 0, public code?: string) {
    super(502, message);
  }
}

declare global {
  var __abdmToken: { key: string; token: string; expires: number } | undefined;
  var __abdmJwks: { key: string; at: number; jwks: JSONWebKeySet } | undefined;
}

function standardHeaders(cfg: AbdmRuntime, requestId: string = randomUUID()) {
  return { "REQUEST-ID": requestId, TIMESTAMP: new Date().toISOString(), "X-CM-ID": cfg.cmId };
}

/** Pull a readable message out of the many error shapes ABDM services return. */
export function abdmErrorMessage(data: unknown): string | null {
  if (!data) return null;
  if (typeof data === "string") return data.trim().slice(0, 300) || null;
  if (Array.isArray(data)) return abdmErrorMessage(data[0]);
  if (typeof data !== "object") return null;
  const d = data as Record<string, unknown>;
  if (d.error && typeof d.error === "object") return abdmErrorMessage(d.error);
  const msg = [d.message, d.description, d.errorDetails].find((v) => typeof v === "string" && v.trim()) as string | undefined;
  if (msg) return d.code ? `${msg} (${d.code})` : msg;
  // ABHA validation errors come as { field: "message" }.
  const fieldMsgs = Object.values(d).filter((v): v is string => typeof v === "string" && v.length > 3);
  return fieldMsgs.length ? fieldMsgs.join("; ").slice(0, 300) : null;
}

export async function logMessage(entry: { direction: "out" | "in"; kind: string; requestId?: string; correlationId?: string; httpStatus?: number; ok?: boolean; summary?: string; error?: string }) {
  try {
    await AbdmMessage.create(entry);
    return true;
  } catch (err) {
    // A repeated inbound REQUEST-ID means the gateway retried a callback we already have.
    if (typeof err === "object" && err && (err as { code?: number }).code === 11000) return false;
    console.error("[abdm] could not log message:", err);
    return true;
  }
}

/* ======================= session token ======================= */

export async function sessionToken(cfg: AbdmRuntime, force = false): Promise<string> {
  const key = `${cfg.environment}:${cfg.clientId}:${cfg.clientSecret.length}`;
  const cached = globalThis.__abdmToken;
  if (!force && cached?.key === key && cached.expires > Date.now()) return cached.token;

  let res: Response;
  try {
    res = await fetch(`${cfg.gateway}/api/hiecm/gateway/v3/sessions`, {
      method: "POST",
      headers: { ...standardHeaders(cfg), "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ clientId: cfg.clientId, clientSecret: cfg.clientSecret, grantType: "client_credentials" }),
      signal: AbortSignal.timeout(20_000),
      cache: "no-store",
    });
  } catch {
    throw new AbdmError("Could not reach the ABDM gateway. Check the internet connection and try again.");
  }
  const data = (await res.json().catch(() => null)) as { accessToken?: string; expiresIn?: number } | null;
  if (!res.ok || !data?.accessToken) {
    const message = abdmErrorMessage(data) ?? `HTTP ${res.status}`;
    await logMessage({ direction: "out", kind: "session", httpStatus: res.status, ok: false, error: message });
    throw new AbdmError(res.status === 401 || res.status === 400 ? `ABDM rejected the client ID / secret: ${message}` : `ABDM session failed: ${message}`, res.status);
  }
  const seconds = Math.max(120, Number(data.expiresIn) || 1200);
  globalThis.__abdmToken = { key, token: data.accessToken, expires: Date.now() + (seconds - 60) * 1000 };
  return data.accessToken;
}

/* ======================= calls ======================= */

export interface CallOptions {
  method?: "GET" | "POST" | "PATCH";
  body?: unknown;
  /** Which ABDM service: the HIE-CM gateway (default) or the ABHA service. */
  service?: "gateway" | "abha";
  /** Adds X-HIP-ID or X-HIU-ID. */
  as?: "hip" | "hiu";
  headers?: Record<string, string>;
  /** Short name for the message log, e.g. "consent-init". */
  kind: string;
  /** Our record the call is about (consent request code, care context, …). */
  correlationId?: string;
  summary?: string;
  /** Read the body as bytes (ABHA card). */
  binary?: boolean;
  /** Pre-assigned REQUEST-ID, saved before the call so an early callback can be matched. */
  requestId?: string;
}

export interface CallResult<T> {
  status: number;
  data: T;
  requestId: string;
  contentType: string;
}

export async function abdmCall<T = Record<string, unknown>>(cfg: AbdmRuntime, path: string, opts: CallOptions): Promise<CallResult<T>> {
  const url = (opts.service === "abha" ? cfg.abha : cfg.gateway) + path;
  const requestId = opts.requestId ?? randomUUID();
  const send = async (token: string) =>
    fetch(url, {
      method: opts.method ?? (opts.body === undefined ? "GET" : "POST"),
      headers: {
        ...standardHeaders(cfg, requestId),
        Authorization: `Bearer ${token}`,
        Accept: opts.binary ? "*/*" : "application/json",
        ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(opts.as === "hip" ? { "X-HIP-ID": cfg.facilityId } : opts.as === "hiu" ? { "X-HIU-ID": cfg.hiuId } : {}),
        ...opts.headers,
      },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: AbortSignal.timeout(25_000),
      cache: "no-store",
    });

  let res: Response;
  try {
    res = await send(await sessionToken(cfg));
    if (res.status === 401) res = await send(await sessionToken(cfg, true));
  } catch (err) {
    if (err instanceof AbdmError) throw err;
    await logMessage({ direction: "out", kind: opts.kind, requestId, correlationId: opts.correlationId, ok: false, summary: opts.summary, error: "Network error" });
    throw new AbdmError("Could not reach ABDM. Check the internet connection and try again.");
  }

  const contentType = res.headers.get("content-type") ?? "";
  let data: unknown = null;
  if (opts.binary && res.ok) {
    data = Buffer.from(await res.arrayBuffer());
  } else {
    const text = await res.text().catch(() => "");
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
  }
  const error = res.ok ? undefined : abdmErrorMessage(data) ?? `HTTP ${res.status}`;
  await logMessage({ direction: "out", kind: opts.kind, requestId, correlationId: opts.correlationId, httpStatus: res.status, ok: res.ok, summary: opts.summary, error });
  if (!res.ok) {
    const code = data && typeof data === "object" ? String((data as { code?: unknown; error?: { code?: unknown } }).code ?? (data as { error?: { code?: unknown } }).error?.code ?? "") || undefined : undefined;
    throw new AbdmError(`ABDM: ${error}`, res.status, code);
  }
  return { status: res.status, data: data as T, requestId, contentType };
}

/* ======================= callback authentication ======================= */

async function gatewayKeys(cfg: AbdmRuntime, force = false): Promise<JSONWebKeySet> {
  const key = cfg.gateway;
  const cached = globalThis.__abdmJwks;
  if (!force && cached?.key === key && Date.now() - cached.at < 6 * 3600_000) return cached.jwks;
  const res = await fetch(`${cfg.gateway}/api/hiecm/gateway/v3/certs`, { headers: { ...standardHeaders(cfg), Accept: "application/json" }, signal: AbortSignal.timeout(15_000), cache: "no-store" });
  const jwks = (await res.json().catch(() => null)) as JSONWebKeySet | null;
  if (!res.ok || !Array.isArray(jwks?.keys)) throw new Error(`Could not load ABDM certificates (HTTP ${res.status})`);
  globalThis.__abdmJwks = { key, at: Date.now(), jwks };
  return jwks;
}

/**
 * Callbacks carry an ABDM-signed token in Authorization. Returns null when it
 * verifies (or verification is switched off), otherwise the reason.
 */
export async function callbackAuthError(cfg: AbdmRuntime, req: Request): Promise<string | null> {
  if (!cfg.verifyCallbacks) return null;
  const token = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "").trim();
  if (!token) return "Missing gateway token";
  const verify = async (force: boolean) => jwtVerify(token, createLocalJWKSet(await gatewayKeys(cfg, force)), { algorithms: ["RS256", "RS512"], clockTolerance: 120 });
  try {
    await verify(false);
    return null;
  } catch (err) {
    if (err instanceof joseErrors.JWKSNoMatchingKey) {
      try {
        await verify(true);
        return null;
      } catch {
        /* fall through */
      }
    }
    return err instanceof Error && /certificates/.test(err.message) ? err.message : "Gateway token did not verify";
  }
}
