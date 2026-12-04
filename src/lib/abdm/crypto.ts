import { createCipheriv, createDecipheriv, createHash, createPublicKey, createPrivateKey, diffieHellman, generateKeyPairSync, hkdfSync, publicEncrypt, randomBytes, constants, type KeyObject } from "node:crypto";

/**
 * Cryptography used by ABDM.
 *
 * 1. ABHA APIs: Aadhaar numbers, mobiles, ABHA numbers and OTPs are sent
 *    RSA-encrypted (RSA/ECB/OAEPWithSHA-1AndMGF1Padding) with ABDM's public key.
 *
 * 2. Health data exchange ("Fidelius"): ECDH on Curve25519, HKDF-SHA256 and
 *    AES-256-GCM. ABDM's reference library (BouncyCastle) publishes keys as
 *    65-byte uncompressed points on the short-Weierstrass form of Curve25519 and
 *    uses that form's x-coordinate (32 bytes, big-endian) as the shared secret.
 *    Node only has X25519 (Montgomery form), so points are mapped between the
 *    two forms: x = u + A/3 (mod p). Peers that send raw 32-byte X25519 keys get
 *    the raw X25519 secret instead, so both kinds of HIP / HIU interoperate.
 *
 *    salt = first 20 bytes and IV = last 12 bytes of (nonceA XOR nonceB);
 *    key = HKDF-SHA256(sharedSecret, salt, no info, 32 bytes);
 *    content = base64(ciphertext || 16-byte GCM tag).
 */

/* ======================= RSA (ABHA) ======================= */

export function rsaEncrypt(publicKey: KeyObject, plain: string) {
  return publicEncrypt({ key: publicKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha1" }, Buffer.from(plain, "utf8")).toString("base64");
}

export function rsaPublicKey(base64OrPem: string): KeyObject {
  const body = base64OrPem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  return createPublicKey(`-----BEGIN PUBLIC KEY-----\n${body.match(/.{1,64}/g)!.join("\n")}\n-----END PUBLIC KEY-----\n`);
}

/* ======================= Curve25519 field maths ======================= */

// BigInt() rather than 1n literals: the project compiles to ES2017.
const B = BigInt;

const P = B(2) ** B(255) - B(19);
const A = B(486662);
const mod = (x: bigint) => ((x % P) + P) % P;
function pow(b: bigint, e: bigint) {
  let r = B(1);
  b = mod(b);
  while (e > B(0)) {
    if (e & B(1)) r = (r * b) % P;
    b = (b * b) % P;
    e >>= B(1);
  }
  return r;
}
const inv = (x: bigint) => pow(x, P - B(2));
/** Montgomery u → Weierstrass x offset (A/3), and the Weierstrass coefficients a, b. */
const SHIFT = mod(A * inv(B(3)));
const WA = mod((B(3) - A * A) * inv(B(3)));
const WB = mod((B(2) * A ** B(3) - B(9) * A) * inv(B(27)));
const SQRT_M1 = pow(B(2), (P - B(1)) / B(4));

function sqrt(n: bigint): bigint | null {
  const c = pow(n, (P + B(3)) / B(8));
  if (mod(c * c - n) === B(0)) return c;
  const c2 = mod(c * SQRT_M1);
  return mod(c2 * c2 - n) === B(0) ? c2 : null;
}

const beToBig = (b: Buffer) => BigInt("0x" + (b.toString("hex") || "0"));
const leToBig = (b: Buffer) => beToBig(Buffer.from(b).reverse());
function bigToBe(n: bigint) {
  return Buffer.from(n.toString(16).padStart(64, "0"), "hex");
}
const bigToLe = (n: bigint) => bigToBe(n).reverse();

/* ======================= key material ======================= */

export type KeyFormat = "weierstrass" | "x25519";

export interface KeyMaterial {
  /** Our X25519 private key (raw 32 bytes, base64). Keep server-side. */
  privateKey: string;
  /** Public key as sent to the peer (base64). */
  publicKey: string;
  nonce: string;
  format: KeyFormat;
}

export function generateKeyMaterial(format: KeyFormat = "weierstrass"): KeyMaterial {
  const { privateKey } = generateKeyPairSync("x25519");
  const jwk = privateKey.export({ format: "jwk" }) as { d: string; x: string };
  const u = Buffer.from(jwk.x, "base64url");
  return {
    privateKey: Buffer.from(jwk.d, "base64url").toString("base64"),
    publicKey: (format === "weierstrass" ? weierstrassPoint(leToBig(u)) : u).toString("base64"),
    nonce: randomBytes(32).toString("base64"),
    format,
  };
}

/** 0x04 || x || y for the Montgomery point with coordinate u. */
function weierstrassPoint(u: bigint) {
  const x = mod(u + SHIFT);
  const y = sqrt(mod(x * x * x + WA * x + WB));
  if (y === null) throw new Error("Point is not on Curve25519");
  return Buffer.concat([Buffer.from([4]), bigToBe(x), bigToBe(y)]);
}

/** Accepts a 65-byte (or 33-byte compressed) Weierstrass point, an X.509 key holding one, or a raw / SPKI X25519 key. */
export function parsePeerKey(base64: string): { u: bigint; format: KeyFormat } {
  let buf = Buffer.from(String(base64 ?? ""), "base64");
  if (buf[0] === 0x30) {
    // DER SubjectPublicKeyInfo: the key is at the end.
    if (buf.length > 65 && buf[buf.length - 65] === 4) buf = buf.subarray(buf.length - 65);
    else if (buf.length === 44) buf = buf.subarray(12);
  }
  if (buf.length === 32) return { u: leToBig(buf), format: "x25519" };
  if ((buf.length === 65 && buf[0] === 4) || (buf.length === 33 && (buf[0] === 2 || buf[0] === 3))) {
    const x = beToBig(buf.subarray(1, 33));
    if (buf.length === 65) {
      const y = beToBig(buf.subarray(33));
      if (mod(y * y - (x * x * x + WA * x + WB)) !== B(0)) throw new Error("Peer public key is not on Curve25519");
    }
    return { u: mod(x - SHIFT), format: "weierstrass" };
  }
  throw new Error("Unsupported public key format");
}

const X25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");

function sharedSecret(ownPrivateKey: string, peerPublicKey: string) {
  const peer = parsePeerKey(peerPublicKey);
  const own = createPrivateKey({ key: Buffer.concat([X25519_PKCS8_PREFIX, Buffer.from(ownPrivateKey, "base64")]), format: "der", type: "pkcs8" });
  const theirs = createPublicKey({ key: { kty: "OKP", crv: "X25519", x: bigToLe(peer.u).toString("base64url") }, format: "jwk" });
  const raw = diffieHellman({ privateKey: own, publicKey: theirs });
  return peer.format === "x25519" ? raw : bigToBe(mod(leToBig(raw) + SHIFT));
}

function keyAndIv(secret: Buffer, nonceA: string, nonceB: string) {
  const a = Buffer.from(nonceA, "base64");
  const b = Buffer.from(nonceB, "base64");
  if (a.length !== 32 || b.length !== 32) throw new Error("Nonces must be 32 bytes");
  const xor = Buffer.alloc(32);
  for (let i = 0; i < 32; i++) xor[i] = a[i] ^ b[i];
  const key = Buffer.from(hkdfSync("sha256", secret, xor.subarray(0, 20), Buffer.alloc(0), 32));
  return { key, iv: xor.subarray(20) };
}

export function encryptForPeer(plain: string, own: Pick<KeyMaterial, "privateKey" | "nonce">, peer: { publicKey: string; nonce: string }) {
  const { key, iv } = keyAndIv(sharedSecret(own.privateKey, peer.publicKey), own.nonce, peer.nonce);
  const c = createCipheriv("aes-256-gcm", key, iv);
  return Buffer.concat([c.update(plain, "utf8"), c.final(), c.getAuthTag()]).toString("base64");
}

export function decryptFromPeer(content: string, own: Pick<KeyMaterial, "privateKey" | "nonce">, peer: { publicKey: string; nonce: string }) {
  const { key, iv } = keyAndIv(sharedSecret(own.privateKey, peer.publicKey), own.nonce, peer.nonce);
  const data = Buffer.from(content, "base64");
  if (data.length < 17) throw new Error("Encrypted content is too short");
  const d = createDecipheriv("aes-256-gcm", key, iv);
  d.setAuthTag(data.subarray(data.length - 16));
  return Buffer.concat([d.update(data.subarray(0, data.length - 16)), d.final()]).toString("utf8");
}

export function md5(text: string) {
  return createHash("md5").update(text, "utf8").digest("hex");
}
