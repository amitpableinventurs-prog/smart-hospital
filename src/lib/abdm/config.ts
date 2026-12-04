import "server-only";
import { ApiError } from "../api";
import { connectDB } from "../db";
import { openSecret, sealSecret } from "../secret-box";
import { AbdmConfig } from "@/models/abdm";

/** ABDM endpoints per environment (ABDM sandbox documentation, V3 APIs). */
export const ENVIRONMENTS = {
  sandbox: {
    label: "Sandbox (testing)",
    gateway: "https://dev.abdm.gov.in",
    abha: "https://abhasbx.abdm.gov.in/abha/api",
    cmId: "sbx",
    portal: "https://sandbox.abdm.gov.in",
    facilityPortal: "https://hspsbx.abdm.gov.in",
  },
  production: {
    label: "Production (live)",
    gateway: "https://apis.abdm.gov.in",
    abha: "https://abha.abdm.gov.in/api/abha",
    cmId: "abdm",
    portal: "https://abdm.gov.in",
    facilityPortal: "https://facility.abdm.gov.in",
  },
} as const;
export type AbdmEnvironment = keyof typeof ENVIRONMENTS;

/**
 * Development only: ABDM_MOCK_GATEWAY sends every gateway and ABHA call to a
 * local mock instead (scripts/abdm-mock/run.mjs). Ignored in production.
 */
const MOCK_GATEWAY = process.env.NODE_ENV !== "production" ? process.env.ABDM_MOCK_GATEWAY?.trim().replace(/\/+$/, "") || null : null;

const SECRET_PURPOSE = "abdm-client-secret";
const SMS_PURPOSE = "abdm-sms-url";

/** Paths ABDM calls on the bridge URL (for the settings page). */
export const CALLBACK_PATHS = [
  "/api/v3/hip/patient/share",
  "/api/v3/hip/token/on-generate-token",
  "/api/v3/link/on_carecontext",
  "/api/v3/hip/patient/care-context/discover",
  "/api/v3/hip/link/care-context/init",
  "/api/v3/hip/link/care-context/confirm",
  "/api/v3/consent/request/hip/notify",
  "/api/v3/hip/health-information/request",
  "/api/v3/hiu/consent/request/on-init",
  "/api/v3/hiu/consent/request/on-status",
  "/api/v3/hiu/consent/request/notify",
  "/api/v3/hiu/consent/on-fetch",
  "/api/v3/hiu/health-information/on-request",
  "/api/v3/hiu/health-information/transfer",
];

export interface AbdmRuntime {
  environment: AbdmEnvironment;
  gateway: string;
  abha: string;
  cmId: string;
  clientId: string;
  clientSecret: string;
  facilityId: string;
  facilityName: string;
  hiuId: string;
  bridgeUrl: string;
  verifyCallbacks: boolean;
  autoLink: boolean;
  smsUrl: string | null;
  smsTemplate: string;
}

declare global {
  var __abdmConfig: { at: number; value: AbdmRuntime | null } | undefined;
}
const CACHE_MS = 30_000;

type ConfigDoc = NonNullable<Awaited<ReturnType<typeof readDoc>>>;

async function readDoc() {
  await connectDB();
  return AbdmConfig.findById("abdm").select("+clientSecretEnc +smsUrlEnc").lean();
}

function toRuntime(doc: ConfigDoc): AbdmRuntime | null {
  const env = ENVIRONMENTS[doc.environment as AbdmEnvironment] ?? ENVIRONMENTS.sandbox;
  const secret = doc.clientSecretEnc ? openSecret(doc.clientSecretEnc, SECRET_PURPOSE) : null;
  if (!doc.clientId || !secret || !doc.facilityId) return null;
  return {
    environment: (doc.environment as AbdmEnvironment) ?? "sandbox",
    gateway: MOCK_GATEWAY ?? env.gateway,
    abha: MOCK_GATEWAY ? `${MOCK_GATEWAY}/abha/api` : env.abha,
    cmId: env.cmId,
    clientId: doc.clientId,
    clientSecret: secret,
    facilityId: doc.facilityId,
    facilityName: doc.facilityName || doc.facilityId,
    hiuId: doc.hiuId || doc.facilityId,
    bridgeUrl: (doc.bridgeUrl ?? "").replace(/\/+$/, ""),
    verifyCallbacks: doc.verifyCallbacks !== false,
    autoLink: doc.autoLink !== false,
    smsUrl: doc.smsUrlEnc ? openSecret(doc.smsUrlEnc, SMS_PURPOSE) : null,
    smsTemplate: doc.smsTemplate || "{otp} is your OTP to link your records at {hospital} with your ABHA. Valid for 10 minutes.",
  };
}

/** Settings in use when ABDM is switched on and complete; null otherwise. Cached briefly. */
export async function activeConfig(): Promise<AbdmRuntime | null> {
  const c = globalThis.__abdmConfig;
  if (c && Date.now() - c.at < CACHE_MS) return c.value;
  const doc = await readDoc();
  const value = doc?.enabled ? toRuntime(doc) : null;
  globalThis.__abdmConfig = { at: Date.now(), value };
  return value;
}

export async function requireConfig(): Promise<AbdmRuntime> {
  const cfg = await activeConfig();
  if (!cfg) throw new ApiError(409, "ABDM is not set up. The super admin can enter the ABDM credentials under Super Admin → ABDM Integration.");
  return cfg;
}

/** Saved settings even while switched off (for "test connection" before enabling). */
export async function savedConfig(): Promise<AbdmRuntime | null> {
  const doc = await readDoc();
  return doc ? toRuntime(doc) : null;
}

export function clearConfigCache() {
  globalThis.__abdmConfig = undefined;
}

export const sealClientSecret = (s: string) => sealSecret(s, SECRET_PURPOSE);
export const sealSmsUrl = (s: string) => sealSecret(s, SMS_PURPOSE);

export interface AbdmSettingsView {
  configured: boolean;
  enabled: boolean;
  environment: AbdmEnvironment;
  clientId: string;
  secretHint: string | null;
  facilityId: string;
  facilityName: string;
  hiuId: string;
  bridgeUrl: string;
  verifyCallbacks: boolean;
  autoLink: boolean;
  smsConfigured: boolean;
  smsTemplate: string;
  verifiedAt: string | null;
  bridgeRegisteredAt: string | null;
  updatedAt: string | null;
  updatedByName: string | null;
  callbackPaths: string[];
  environments: { key: AbdmEnvironment; label: string; portal: string; facilityPortal: string }[];
}

export async function settingsView(): Promise<AbdmSettingsView> {
  await connectDB();
  const doc = await AbdmConfig.findById("abdm").select("+smsUrlEnc").lean();
  const iso = (d: Date | null | undefined) => (d ? new Date(d).toISOString() : null);
  return {
    configured: !!(doc?.clientId && doc.facilityId),
    enabled: !!doc?.enabled,
    environment: (doc?.environment as AbdmEnvironment) ?? "sandbox",
    clientId: doc?.clientId ?? "",
    secretHint: doc?.secretLast4 ? `••••${doc.secretLast4}` : null,
    facilityId: doc?.facilityId ?? "",
    facilityName: doc?.facilityName ?? "",
    hiuId: doc?.hiuId ?? "",
    bridgeUrl: doc?.bridgeUrl ?? "",
    verifyCallbacks: doc?.verifyCallbacks !== false,
    autoLink: doc?.autoLink !== false,
    smsConfigured: !!doc?.smsUrlEnc,
    smsTemplate: doc?.smsTemplate ?? "",
    verifiedAt: iso(doc?.verifiedAt),
    bridgeRegisteredAt: iso(doc?.bridgeRegisteredAt),
    updatedAt: iso(doc?.updatedAt),
    updatedByName: doc?.updatedByName ?? null,
    callbackPaths: CALLBACK_PATHS,
    environments: (Object.keys(ENVIRONMENTS) as AbdmEnvironment[]).map((key) => ({ key, label: ENVIRONMENTS[key].label, portal: ENVIRONMENTS[key].portal, facilityPortal: ENVIRONMENTS[key].facilityPortal })),
  };
}
