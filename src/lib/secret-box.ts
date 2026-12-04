import "server-only";
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";

/**
 * Encrypts saved third-party secrets (Razorpay key secrets, ABDM client secrets)
 * with AES-256-GCM. Each purpose gets its own key, derived from
 * PAYMENT_KEYS_SECRET, or AUTH_SECRET when that is not set — changing it
 * makes saved secrets unreadable, so they would need to be entered again.
 */
function cipherKey(purpose: string) {
  const base = process.env.PAYMENT_KEYS_SECRET || process.env.AUTH_SECRET;
  if (!base || base.length < 32) throw new Error("Set AUTH_SECRET (or PAYMENT_KEYS_SECRET) to at least 32 characters");
  return Buffer.from(hkdfSync("sha256", base, "medicare", purpose, 32));
}

export function sealSecret(plain: string, purpose: string) {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", cipherKey(purpose), iv);
  const enc = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return ["v1", iv.toString("base64url"), c.getAuthTag().toString("base64url"), enc.toString("base64url")].join(".");
}

/** Returns null when the value is malformed or was sealed with a different key. */
export function openSecret(stored: string, purpose: string): string | null {
  const [v, iv, tag, enc] = stored.split(".");
  if (v !== "v1" || !iv || !tag || !enc) return null;
  try {
    const d = createDecipheriv("aes-256-gcm", cipherKey(purpose), Buffer.from(iv, "base64url"));
    d.setAuthTag(Buffer.from(tag, "base64url"));
    return Buffer.concat([d.update(Buffer.from(enc, "base64url")), d.final()]).toString("utf8");
  } catch {
    return null;
  }
}
