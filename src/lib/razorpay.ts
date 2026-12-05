import "server-only";
import { createHmac, timingSafeEqual } from "node:crypto";
import mongoose from "mongoose";
import { ApiError } from "./api";
import { logActivity } from "./audit";
import type { SessionUser } from "./session";
import { CASHFREE_APP_ID_RE, CASHFREE_SECRET_RE, cashfreeMode, verifyCashfreeKeys } from "./cashfree";
import { GatewayAccount, ensureGatewayIndexes, type GatewayProvider } from "@/models/payments";
import { User } from "@/models/User";
import { orgInfo } from "./org";
import { openSecret, sealSecret } from "./secret-box";

/* ======================= secret encryption ======================= */

const SECRET_PURPOSE: Record<GatewayProvider, string> = { razorpay: "razorpay-key-secret", cashfree: "cashfree-secret-key" };
export const PROVIDER_NAME: Record<GatewayProvider, string> = { razorpay: "Razorpay", cashfree: "Cashfree" };

function encrypt(plain: string, provider: GatewayProvider) {
  return sealSecret(plain, SECRET_PURPOSE[provider]);
}

function decrypt(stored: string, provider: GatewayProvider) {
  const plain = openSecret(stored, SECRET_PURPOSE[provider]);
  if (plain === null) throw new ApiError(500, `Saved ${PROVIDER_NAME[provider]} secret is unreadable (the encryption key changed). Enter the keys again.`);
  return plain;
}

export function parseProvider(v: unknown): GatewayProvider {
  return v === "cashfree" ? "cashfree" : "razorpay";
}

const providerOf = (a: { provider?: string | null }): GatewayProvider => (a.provider === "cashfree" ? "cashfree" : "razorpay");
/** Accounts saved before Cashfree existed have no provider field: they are Razorpay. */
const providerFilter = (p: GatewayProvider): { provider: GatewayProvider } =>
  (p === "razorpay" ? { provider: { $in: ["razorpay", null] } } : { provider: "cashfree" }) as unknown as { provider: GatewayProvider };

/* ======================= Razorpay REST ======================= */

const API = "https://api.razorpay.com/v1";
const KEY_ID_RE = /^rzp_(test|live)_[A-Za-z0-9]{8,32}$/;
const SECRET_RE = /^[A-Za-z0-9]{16,64}$/;

export interface Credentials {
  keyId: string;
  secret: string;
}

export async function rzp<T>(cred: Credentials, method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(API + path, {
      method,
      headers: {
        Authorization: `Basic ${Buffer.from(`${cred.keyId}:${cred.secret}`).toString("base64")}`,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15_000),
      cache: "no-store",
    });
  } catch {
    throw new ApiError(502, "Could not reach Razorpay. Check the internet connection and try again.");
  }
  const json = (await res.json().catch(() => null)) as { error?: { description?: string } } | null;
  if (res.status === 401) throw new ApiError(502, "Razorpay rejected the Key ID / Key Secret. Update the Razorpay settings.");
  if (!res.ok) throw new ApiError(502, `Razorpay: ${json?.error?.description ?? `request failed (${res.status})`}`);
  return json as T;
}

/** Razorpay's checkout signature: HMAC-SHA256(order_id|payment_id, key secret). */
export function signatureValid(secret: string, orderId: string, paymentId: string, signature: string) {
  const expected = createHmac("sha256", secret).update(`${orderId}|${paymentId}`).digest("hex");
  const a = Buffer.from(expected);
  const b = Buffer.from(String(signature));
  return a.length === b.length && timingSafeEqual(a, b);
}

/* ======================= accounts ======================= */

type AccountDoc = mongoose.HydratedDocument<mongoose.InferSchemaType<(typeof GatewayAccount)["schema"]>>;

export interface GatewaySettings {
  provider: GatewayProvider;
  configured: boolean;
  keyId: string | null;
  secretHint: string | null;
  mode: "test" | "live" | null;
  displayName: string;
  enabled: boolean;
  shared: boolean;
  verifiedAt: string | null;
  updatedAt: string | null;
  updatedByName: string | null;
}

type AccountLike = {
  provider?: string | null;
  keyId?: string | null;
  secretLast4?: string | null;
  mode?: string | null;
  displayName?: string | null;
  enabled?: boolean | null;
  shared?: boolean | null;
  verifiedAt?: Date | null;
  updatedAt?: Date | null;
  updatedByName?: string | null;
};

export function serializeAccount(a: AccountLike | null, provider: GatewayProvider = a ? providerOf(a) : "razorpay"): GatewaySettings {
  return {
    provider,
    configured: !!a,
    keyId: a?.keyId ?? null,
    secretHint: a?.secretLast4 ? `••••${a.secretLast4}` : null,
    mode: (a?.mode as "test" | "live") ?? null,
    displayName: a?.displayName ?? "",
    enabled: a ? a.enabled !== false : false,
    shared: a ? a.shared !== false : true,
    verifiedAt: a?.verifiedAt ? new Date(a.verifiedAt).toISOString() : null,
    updatedAt: a?.updatedAt ? new Date(a.updatedAt).toISOString() : null,
    updatedByName: a?.updatedByName ?? null,
  };
}

/** `owner` null means the hospital account. */
function ownerFilter(owner: string | null) {
  return owner ? { scope: "user" as const, user: new mongoose.Types.ObjectId(owner) } : { scope: "hospital" as const };
}

export async function getAccount(owner: string | null, provider: GatewayProvider = "razorpay") {
  return GatewayAccount.findOne({ ...ownerFilter(owner), ...providerFilter(provider) });
}

async function ownerLabel(owner: string | null, provider: GatewayProvider) {
  if (!owner) return `hospital ${PROVIDER_NAME[provider]} account`;
  const u = await User.findById(owner).select("name email").lean();
  return `${PROVIDER_NAME[provider]} account of ${u?.name ?? "admin"}${u?.email ? ` <${u.email}>` : ""}`;
}

/**
 * Save keys for an owner: { keyId, keySecret?, displayName?, enabled?, shared? }.
 * keyId is the Razorpay Key ID or the Cashfree App ID. The secret may be left blank to keep
 * the saved one. New or changed keys are checked with the gateway before they are stored.
 * Switching one provider on switches the owner's other provider off: one is active at a time.
 */
export async function saveAccount(owner: string | null, provider: GatewayProvider, body: Record<string, unknown>, actor: SessionUser, req: Request) {
  await ensureGatewayIndexes();
  const existing = await GatewayAccount.findOne({ ...ownerFilter(owner), ...providerFilter(provider) }).select("+secretEnc");
  const errors: Record<string, string> = {};
  const keyId = String(body.keyId ?? "").trim();
  const keySecret = String(body.keySecret ?? "").trim();
  const displayName = String(body.displayName ?? "").trim().slice(0, 80);
  const name = PROVIDER_NAME[provider];

  if (provider === "razorpay" && !KEY_ID_RE.test(keyId)) errors.keyId = "Enter the Key ID from Razorpay Dashboard → Account & Settings → API Keys (starts with rzp_test_ or rzp_live_)";
  if (provider === "cashfree" && !CASHFREE_APP_ID_RE.test(keyId)) errors.keyId = "Enter the App ID from Cashfree Dashboard → Developers → API Keys";
  const keyChanged = !existing || existing.keyId !== keyId;
  if (keySecret) {
    if (!(provider === "razorpay" ? SECRET_RE : CASHFREE_SECRET_RE).test(keySecret)) errors.keySecret = `Enter the ${provider === "razorpay" ? "Key Secret" : "Secret Key"} exactly as ${name} shows it`;
  } else if (keyChanged) {
    errors.keySecret = `Enter the ${provider === "razorpay" ? "Key Secret for this Key ID" : "Secret Key for this App ID"}`;
  }
  if (Object.keys(errors).length) throw new ApiError(422, "Please correct the highlighted fields", errors);

  const secret = keySecret || decrypt(existing!.secretEnc, provider);
  const verify = keyChanged || !!keySecret;
  if (verify) {
    try {
      if (provider === "razorpay") await rzp({ keyId, secret }, "GET", "/orders?count=1");
      else await verifyCashfreeKeys({ keyId, secret });
    } catch (e) {
      if (e instanceof ApiError && /rejected/.test(e.message)) {
        throw new ApiError(422, `${name} did not accept these keys`, { keySecret: `${name} rejected this ${provider === "razorpay" ? "Key ID / Key Secret" : "App ID / Secret Key"} pair` });
      }
      throw e;
    }
  }

  const doc = existing ?? new GatewayAccount({ ...ownerFilter(owner), provider });
  doc.provider = provider;
  doc.keyId = keyId;
  doc.mode = provider === "razorpay" ? (keyId.startsWith("rzp_live_") ? "live" : "test") : cashfreeMode(keyId, secret);
  if (keySecret || !existing) {
    doc.secretEnc = encrypt(secret, provider);
    doc.secretLast4 = secret.slice(-4);
  }
  doc.displayName = displayName || undefined;
  if (typeof body.enabled === "boolean") doc.enabled = body.enabled;
  if (!owner && typeof body.shared === "boolean") doc.shared = body.shared;
  if (verify) doc.verifiedAt = new Date();
  doc.updatedByName = actor.name;
  await doc.save();

  let switchedOff = 0;
  if (doc.enabled !== false) {
    const other = await GatewayAccount.updateMany({ ...ownerFilter(owner), _id: { $ne: doc._id }, enabled: { $ne: false } }, { $set: { enabled: false, updatedByName: actor.name } });
    switchedOff = other.modifiedCount;
  }

  await logActivity({
    req, user: actor, action: "update", module: "system", resource: "payment_gateway", entityId: String(doc._id),
    entityLabel: keyId,
    summary: `${existing ? "Updated" : "Connected"} ${await ownerLabel(owner, provider)} (${doc.mode} mode, ${provider === "razorpay" ? "key" : "app ID"} ${keyId}${keySecret ? ", new secret" : ""}${doc.enabled ? "" : ", disabled"})${switchedOff ? `; the other gateway was switched off` : ""}`,
  });
  return serializeAccount(doc, provider);
}

export async function removeAccount(owner: string | null, provider: GatewayProvider, actor: SessionUser, req: Request) {
  const doc = await GatewayAccount.findOneAndDelete({ ...ownerFilter(owner), ...providerFilter(provider) });
  if (!doc) throw new ApiError(404, `No ${PROVIDER_NAME[provider]} account is saved`);
  await logActivity({
    req, user: actor, action: "update", module: "system", resource: "payment_gateway", entityId: String(doc._id),
    entityLabel: doc.keyId, summary: `Removed ${await ownerLabel(owner, provider)} (key ${doc.keyId})`,
  });
  return serializeAccount(null, provider);
}

export interface ResolvedAccount {
  id: mongoose.Types.ObjectId;
  provider: GatewayProvider;
  scope: "hospital" | "user";
  label: string;
  keyId: string;
  mode: "test" | "live";
  displayName: string;
  credentials: () => Credentials;
}

function resolved(a: AccountDoc & { secretEnc: string }, label: string): ResolvedAccount {
  const provider = providerOf(a);
  return {
    id: a._id,
    provider,
    scope: a.scope as "hospital" | "user",
    label,
    keyId: a.keyId,
    mode: a.mode as "test" | "live",
    displayName: a.displayName || orgInfo().name,
    credentials: () => ({ keyId: a.keyId, secret: decrypt(a.secretEnc, provider) }),
  };
}

/**
 * The account a user's online collections go to: their own enabled account,
 * otherwise the hospital account if it is enabled and shared with admins.
 */
export async function accountFor(user: SessionUser): Promise<ResolvedAccount | null> {
  // Only one provider is on per owner; the most recently changed wins if older data has two.
  if (user.role !== "super_admin") {
    const own = await GatewayAccount.findOne({ ...ownerFilter(user.id), enabled: { $ne: false } }).sort({ updatedAt: -1 }).select("+secretEnc");
    if (own?.enabled) return resolved(own as AccountDoc & { secretEnc: string }, `${user.name} (own account)`);
  }
  const hospital = await GatewayAccount.findOne({ ...ownerFilter(null), enabled: { $ne: false } }).sort({ updatedAt: -1 }).select("+secretEnc");
  if (hospital?.enabled && (user.role === "super_admin" || hospital.shared !== false)) {
    return resolved(hospital as AccountDoc & { secretEnc: string }, "Hospital account");
  }
  return null;
}

/** The hospital account when it is enabled — on the Control Panel server, the vendor's account that licence renewals are paid into. */
export async function hospitalAccount(): Promise<ResolvedAccount | null> {
  // Licence renewals use Razorpay checkout.
  const a = await GatewayAccount.findOne({ ...ownerFilter(null), ...providerFilter("razorpay") }).select("+secretEnc");
  return a?.enabled ? resolved(a as AccountDoc & { secretEnc: string }, "Vendor account") : null;
}

/** Account by id, for verifying a payment against the account its order was raised on. */
export async function accountById(id: unknown): Promise<ResolvedAccount> {
  const a = await GatewayAccount.findById(id).select("+secretEnc");
  if (!a) throw new ApiError(409, "The gateway account this order was raised on has been removed");
  return resolved(a as AccountDoc & { secretEnc: string }, a.scope === "hospital" ? "Hospital account" : "Admin account");
}

/** Every admin with their gateway status, for the super admin's overview. */
export async function adminAccounts() {
  const [admins, accounts] = await Promise.all([
    User.find({ role: "admin" }).select("name email modules active").sort({ name: 1 }).lean(),
    GatewayAccount.find({ scope: "user" }).lean(),
  ]);
  // Per admin: the account that is switched on, else any saved one.
  const byUser = new Map<string, (typeof accounts)[number]>();
  for (const a of accounts) {
    const key = String(a.user);
    const seen = byUser.get(key);
    if (!seen || (a.enabled !== false && seen.enabled === false)) byUser.set(key, a);
  }
  return admins.map((u) => ({
    id: String(u._id),
    name: u.name,
    email: u.email,
    modules: u.modules ?? [],
    active: u.active !== false,
    gateway: serializeAccount(byUser.get(String(u._id)) ?? null),
  }));
}
