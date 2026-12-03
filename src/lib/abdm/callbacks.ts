import "server-only";
import { after } from "next/server";
import { activeConfig, type AbdmRuntime } from "./config";
import { callbackAuthError, logMessage } from "./gateway";
import * as hip from "./hip";
import * as hiu from "./hiu";

/**
 * Everything ABDM sends to the bridge URL lands on app/api/v3/[...path].
 * Gateway callbacks are verified (signed gateway token), de-duplicated by
 * REQUEST-ID, answered 202 at once and processed after the response.
 */

type Body = Record<string, unknown>;
type Ctx = { cfg: AbdmRuntime; body: Body; requestId: string | null; req: Request };
interface Route {
  kind: string;
  run: (c: Ctx) => Promise<unknown>;
  /** Answer only after processing (the reply body carries the result). */
  sync?: boolean;
  /** Sent by another HIP straight to us, not through the gateway: no gateway token. */
  direct?: boolean;
}

const ROUTES: Record<string, Route> = {
  // Scan & Share
  "hip/patient/share": { kind: "profile-share", run: (c) => hip.onProfileShare(c.cfg, c.body, c.requestId, c.req) },
  // HIP-initiated linking
  "hip/token/on-generate-token": { kind: "on-generate-token", run: (c) => hip.onGenerateToken(c.cfg, c.body) },
  "link/on-carecontext": { kind: "on-carecontext", run: (c) => hip.onCareContextLinked(c.cfg, c.body) },
  // Patient-initiated linking
  "hip/patient/care-context/discover": { kind: "discover", sync: true, run: (c) => hip.onDiscover(c.cfg, c.body, c.requestId) },
  "hip/link/care-context/init": { kind: "link-init", run: (c) => hip.onLinkInit(c.cfg, c.body, c.requestId) },
  "hip/link/care-context/confirm": { kind: "link-confirm", run: (c) => hip.onLinkConfirm(c.cfg, c.body, c.requestId) },
  // HIP consent & data transfer
  "consent/request/hip/notify": { kind: "hip-consent-notify", run: (c) => hip.onHipConsentNotify(c.cfg, c.body, c.requestId) },
  "hip/health-information/request": { kind: "hip-hi-request", run: (c) => hip.onHealthInfoRequest(c.cfg, c.body, c.requestId) },
  // HIU
  "hiu/consent/request/on-init": { kind: "consent-on-init", run: (c) => hiu.onConsentInit(c.cfg, c.body) },
  "hiu/consent/request/on-status": { kind: "consent-on-status", run: (c) => hiu.onConsentStatus(c.cfg, c.body) },
  "hiu/consent/request/notify": { kind: "hiu-consent-notify", run: (c) => hiu.onConsentNotify(c.cfg, c.body, c.requestId) },
  "hiu/consent/on-fetch": { kind: "consent-on-fetch", run: (c) => hiu.onConsentFetch(c.cfg, c.body) },
  "hiu/health-information/on-request": { kind: "hi-on-request", run: (c) => hiu.onHiRequest(c.cfg, c.body) },
  "hiu/health-information/transfer": { kind: "hiu-data-push", direct: true, run: (c) => hiu.onDataPush(c.cfg, c.body) },
};

/** Spellings seen across ABDM documents and sandbox versions. */
const ALIASES: Record<string, string> = {
  "hip/link/on-carecontext": "link/on-carecontext",
  "link/carecontext/on-link": "link/on-carecontext",
  "hip/consent/request/notify": "consent/request/hip/notify",
  "hip/care-context/discover": "hip/patient/care-context/discover",
  "care-contexts/discover": "hip/patient/care-context/discover",
  "links/link/init": "hip/link/care-context/init",
  "links/link/confirm": "hip/link/care-context/confirm",
  "patient/share": "hip/patient/share",
  "patients/profile/share": "hip/patient/share",
  "consent-requests/on-init": "hiu/consent/request/on-init",
  "consent-requests/on-status": "hiu/consent/request/on-status",
  "consents/hiu/notify": "hiu/consent/request/notify",
  "consents/on-fetch": "hiu/consent/on-fetch",
  "health-information/hiu/on-request": "hiu/health-information/on-request",
  "health-information/hip/request": "hip/health-information/request",
  "health-information/transfer": "hiu/health-information/transfer",
};

export function normalisePath(segments: string[]) {
  const key = segments.map((p) => p.toLowerCase().replaceAll("_", "-")).join("/");
  return ALIASES[key] ?? key;
}

const accepted = (body?: unknown) => (body === undefined ? new Response(null, { status: 202 }) : Response.json(body, { status: 202 }));

export async function handleCallback(req: Request, segments: string[]): Promise<Response> {
  const path = normalisePath(segments);
  const route = ROUTES[path];
  const cfg = await activeConfig();
  if (!cfg) return Response.json({ error: { code: "ABDM-NOT-ENABLED", message: "ABDM integration is not enabled at this facility" } }, { status: 503 });

  const requestId = req.headers.get("request-id")?.trim() || null;
  if (!route?.direct) {
    const authError = await callbackAuthError(cfg, req);
    if (authError) {
      await logMessage({ direction: "in", kind: route?.kind ?? `unknown:${path}`.slice(0, 80), ok: false, httpStatus: 401, error: authError });
      return Response.json({ error: { code: "ABDM-UNAUTHORIZED", message: authError } }, { status: 401 });
    }
  }

  let body: Body;
  try {
    const parsed = await req.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
    body = parsed as Body;
  } catch {
    return Response.json({ error: { code: "ABDM-BAD-REQUEST", message: "Body must be a JSON object" } }, { status: 400 });
  }

  const correlationId = String(body.transactionId ?? (body.response as Body | undefined)?.requestId ?? "").slice(0, 100) || undefined;
  if (!route) {
    // Unknown notifications (acknowledgements of SMS etc.) are kept in the log so they can be looked at, and accepted.
    await logMessage({ direction: "in", kind: `unhandled:${path}`.slice(0, 80), requestId: requestId ?? undefined, correlationId, ok: true });
    return accepted();
  }

  const fresh = await logMessage({ direction: "in", kind: route.kind, requestId: requestId ?? undefined, correlationId, httpStatus: 202, ok: true });
  if (!fresh) return accepted(); // gateway retry of a callback we already handled

  const ctx: Ctx = { cfg, body, requestId, req };
  const run = async () => {
    try {
      return await route.run(ctx);
    } catch (err) {
      console.error(`[abdm] ${route.kind} failed:`, err);
      await logMessage({ direction: "in", kind: `${route.kind}-failed`, correlationId, ok: false, error: (err as Error)?.message?.slice(0, 300) || "Processing failed" });
      return undefined;
    }
  };

  if (route.sync) return accepted(await run());
  try {
    after(run);
  } catch {
    // Outside a request scope (should not happen in a route handler): process in the background.
    void run();
  }
  return accepted();
}
