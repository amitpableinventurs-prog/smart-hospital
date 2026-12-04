#!/usr/bin/env node
/**
 * ABDM mock test: plays the ABDM gateway, the ABHA service, another hospital (HIP)
 * and another hospital's records app (HIU) against a locally running copy of the
 * app, and checks every ABDM flow end to end with synthetic patients.
 *
 * Nothing reaches the real ABDM and the app's normal database is not touched:
 * the app runs against a separate database (default medicare_erp_abdm_mock),
 * which this script empties and fills with test data on each run.
 *
 *   1. node scripts/abdm-mock/run.mjs cert          (once: makes a localhost TLS certificate)
 *   2. start the app with the variables it prints, e.g.
 *        MONGODB_URI=mongodb://127.0.0.1:27017/medicare_erp_abdm_mock \
 *        ABDM_MOCK_GATEWAY=http://127.0.0.1:4590 NODE_EXTRA_CA_CERTS=<cert> npx next dev -p 3010
 *   3. SA_EMAIL=… SA_PASSWORD=… node scripts/abdm-mock/run.mjs
 *
 * The super admin is copied from the normal database (MONGODB_URI in .env.local),
 * so sign in with the usual super-admin email and password.
 */
import { execFileSync } from "node:child_process";
import { createPrivateKey, createPublicKey, generateKeyPairSync, privateDecrypt, constants, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { MongoClient, ObjectId } from "mongodb";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const CERT_DIR = path.join(tmpdir(), "abdm-mock");
const CERT = path.join(CERT_DIR, "cert.pem");
const KEY = path.join(CERT_DIR, "key.pem");
const APP = (process.env.APP_URL ?? "http://localhost:3010").replace(/\/+$/, "");
const GATEWAY_PORT = Number(process.env.MOCK_GATEWAY_PORT ?? 4590);
const HIU_PORT = Number(process.env.MOCK_HIU_PORT ?? 4591);
const MOCK_DB = process.env.MOCK_DB ?? "medicare_erp_abdm_mock";

function envFile() {
  const file = path.join(ROOT, ".env.local");
  const out = {};
  if (!existsSync(file)) return out;
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
  return out;
}
const ENV = envFile();
const SOURCE_URI = process.env.SOURCE_MONGODB_URI ?? ENV.MONGODB_URI;

/* ======================= step 1: certificate ======================= */

if (process.argv[2] === "cert") {
  mkdirSync(CERT_DIR, { recursive: true });
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", KEY, "-out", CERT, "-days", "30", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1"], { stdio: "ignore" });
  const dbUri = new URL(SOURCE_URI);
  dbUri.pathname = `/${MOCK_DB}`;
  console.log(`Certificate: ${CERT}\n\nStart the app with:\n  MONGODB_URI=${dbUri.href} ABDM_MOCK_GATEWAY=http://127.0.0.1:${GATEWAY_PORT} NODE_EXTRA_CA_CERTS=${CERT} npx next dev -p 3010`);
  process.exit(0);
}

/* ======================= shared helpers ======================= */

const { encryptForPeer, decryptFromPeer, generateKeyMaterial, md5 } = await import(pathToFileURL(path.join(ROOT, "src/lib/abdm/crypto.ts")).href);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const today = () => new Date().toISOString().slice(0, 10);
const daysFromNow = (n) => new Date(Date.now() + n * 86400_000).toISOString();

const results = [];
let current = "";
function check(ok, label, detail = "") {
  results.push({ section: current, ok: !!ok, label, detail });
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${label}${detail ? `  (${detail})` : ""}`);
  return !!ok;
}
async function section(name, fn) {
  current = name;
  console.log(`\n▶ ${name}`);
  try {
    await fn();
  } catch (e) {
    check(false, "stopped with an error", e instanceof Error ? e.message : String(e));
  }
}
async function waitFor(fn, timeout = 30_000, every = 300) {
  const end = Date.now() + timeout;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) return null;
    await sleep(every);
  }
}

/* ======================= mock gateway ======================= */

// Keys are kept between runs: a running app caches the gateway certificates and the ABHA key.
function persistentRsa(name) {
  const file = path.join(CERT_DIR, `${name}.pem`);
  if (!existsSync(file)) writeFileSync(file, generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }));
  const privateKey = createPrivateKey(readFileSync(file));
  return { privateKey, publicKey: createPublicKey(privateKey) };
}
const gatewayKey = persistentRsa("gateway-signing");
const gatewayJwk = { ...(await exportJWK(gatewayKey.publicKey)), kid: "mock-gateway-1", use: "sig", alg: "RS256" };
const strangerKey = await generateKeyPair("RS256");
const signToken = (key = gatewayKey.privateKey, kid = "mock-gateway-1", extra = {}) =>
  new SignJWT({ clientId: "mock-gateway", ...extra }).setProtectedHeader({ alg: "RS256", kid }).setIssuedAt().setIssuer("https://mock.abdm.local").setExpirationTime("20m").sign(key);

const abhaRsa = persistentRsa("abha-encryption");
const abhaPublicKey = abhaRsa.publicKey.export({ type: "spki", format: "der" }).toString("base64");
const rsaOpen = (b64) => privateDecrypt({ key: abhaRsa.privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha1" }, Buffer.from(String(b64), "base64")).toString("utf8");

/** Every request the app sent to the mock gateway. */
const inbox = [];
const smsBox = [];
const issued = { linkTokens: new Set(), userTokens: new Set() };
const state = { consentRequests: new Map(), hiuRequests: new Map() };
const VALID_OTP = "123456";

const PROFILES = {
  rahul: {
    ABHANumber: "91-1234-5678-9012", preferredAbhaAddress: "rahul.mock@sbx", phrAddress: ["rahul.mock@sbx"], firstName: "Rahul", middleName: "", lastName: "Deshmukh",
    gender: "M", dob: "15-08-1990", yearOfBirth: "1990", mobile: "9876500001", stateName: "MAHARASHTRA", districtName: "PUNE", pinCode: "411001", address: "Flat 4, Shivaji Nagar", kycVerified: true,
  },
};

async function callApp(p, body, { token, requestId = randomUUID(), headers = {} } = {}) {
  const auth = token === undefined ? await signToken() : token;
  const res = await fetch(`${APP}/api/v3/${p}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "REQUEST-ID": requestId, TIMESTAMP: new Date().toISOString(), "X-CM-ID": "sbx", ...(auth ? { Authorization: `Bearer ${auth}` } : {}), ...headers },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: res.status, data, requestId };
}
const later = (fn, ms = 150) => setTimeout(() => fn().catch((e) => console.error("  [mock] callback failed:", e.message)), ms);

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      try {
        resolve(raw ? JSON.parse(raw) : null);
      } catch {
        resolve(raw);
      }
    });
  });
}
const send = (res, status, body) => {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(body === undefined ? "" : JSON.stringify(body));
};

function otherHospitalBundle() {
  const id = () => randomUUID();
  const patient = { resourceType: "Patient", id: id(), name: [{ text: "Rahul Deshmukh" }], gender: "male" };
  const composition = { resourceType: "Composition", id: id(), status: "final", type: { text: "Clinical consultation report" }, title: "Consultation Report – Other Hospital (mock)", date: "2026-11-20T10:30:00+05:30", subject: { reference: `urn:uuid:${patient.id}` }, section: [] };
  return { resourceType: "Bundle", id: id(), type: "document", timestamp: new Date().toISOString(), entry: [composition, patient].map((r) => ({ fullUrl: `urn:uuid:${r.id}`, resource: r })) };
}

async function gatewayHandler(req, res) {
  const url = new URL(req.url, "http://mock");
  const p = url.pathname;
  const body = await readBody(req);
  const headers = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
  const requestId = headers["request-id"];
  inbox.push({ method: req.method, path: p, headers, body, at: Date.now() });

  // SMS gateway used by the hospital for linking OTPs.
  if (p === "/sms") {
    smsBox.push({ to: url.searchParams.get("to"), text: url.searchParams.get("text") });
    return send(res, 200, { status: "queued" });
  }

  /* ----- gateway ----- */
  if (p === "/api/hiecm/gateway/v3/sessions") {
    if (!body?.clientId || !body?.clientSecret) return send(res, 401, { error: { code: "ABDM-1017", message: "Invalid client credentials" } });
    return send(res, 200, { accessToken: await signToken(), expiresIn: 1200, refreshExpiresIn: 1800, refreshToken: "mock-refresh", tokenType: "bearer" });
  }
  if (p === "/api/hiecm/gateway/v3/certs") return send(res, 200, { keys: [gatewayJwk] });
  if (p === "/api/hiecm/gateway/v3/bridge/url") return send(res, 202);
  if (p === "/api/hiecm/gateway/v3/bridge-services") return send(res, 200, [{ id: "MOCK-HIP-01", name: "MediCare Hospital (mock)", types: ["HIP", "HIU"], active: true }]);

  // Every other gateway call must carry a session token.
  if (!/^Bearer\s+\S+/.test(headers.authorization ?? "")) return send(res, 401, { error: { code: "ABDM-1001", message: "Missing session token" } });

  /* ----- ABHA service ----- */
  if (p === "/abha/api/v3/profile/public/certificate") return send(res, 200, { publicKey: abhaPublicKey, encryptionAlgorithm: "RSA/ECB/OAEPWithSHA-1AndMGF1Padding" });
  if (p === "/abha/api/v3/enrollment/request/otp") {
    const loginId = rsaOpen(body.loginId);
    return send(res, 200, { txnId: randomUUID(), message: `OTP sent to Aadhaar registered mobile number ending with ******0001`, decryptedForTest: loginId.length });
  }
  if (p === "/abha/api/v3/enrollment/enrol/byAadhaar") {
    const otp = rsaOpen(body?.authData?.otp?.otpValue);
    if (otp !== VALID_OTP) return send(res, 400, { error: { code: "ABDM-1204", message: "Invalid OTP value" } });
    const token = `mock-user-${randomUUID()}`;
    issued.userTokens.add(token);
    return send(res, 200, { message: "Account created successfully", txnId: body.authData.otp.txnId, tokens: { token, expiresIn: 1800 }, ABHAProfile: { ...PROFILES.rahul, mobile: body.authData.otp.mobile }, isNew: true });
  }
  if (p === "/abha/api/v3/profile/login/request/otp") {
    rsaOpen(body.loginId);
    return send(res, 200, { txnId: randomUUID(), message: "OTP is sent to Mobile number ending with ******0001" });
  }
  if (p === "/abha/api/v3/profile/login/verify") {
    const otp = rsaOpen(body?.authData?.otp?.otpValue);
    if (otp !== VALID_OTP) return send(res, 200, { authResult: "failed", message: "OTP did not match, please try again" });
    const token = `mock-user-${randomUUID()}`;
    issued.userTokens.add(token);
    return send(res, 200, { txnId: body.authData.otp.txnId, authResult: "success", message: "OTP verified successfully", token, expiresIn: 1800, accounts: [{ ABHANumber: PROFILES.rahul.ABHANumber, preferredAbhaAddress: PROFILES.rahul.preferredAbhaAddress, name: "Rahul Deshmukh" }] });
  }
  if (p === "/abha/api/v3/profile/account") {
    const token = (headers["x-token"] ?? "").replace(/^Bearer\s+/i, "");
    if (!issued.userTokens.has(token)) return send(res, 401, { error: { code: "ABDM-1006", message: "Invalid X-token" } });
    return send(res, 200, { ...PROFILES.rahul, name: "Rahul Deshmukh" });
  }

  /* ----- HIP-initiated linking ----- */
  if (p === "/api/hiecm/v3/token/generate-token") {
    send(res, 202);
    const linkToken = await new SignJWT({ abhaNumber: body.abhaNumber, hipId: headers["x-hip-id"] }).setProtectedHeader({ alg: "RS256", kid: "mock-gateway-1" }).setExpirationTime("180d").sign(gatewayKey.privateKey);
    issued.linkTokens.add(linkToken);
    return later(() => callApp("hip/token/on-generate-token", { abhaAddress: body.abhaAddress, linkToken, response: { requestId } }));
  }
  if (p === "/api/hiecm/hip/v3/link/carecontext") {
    if (!issued.linkTokens.has(headers["x-link-token"])) return send(res, 401, { error: { code: "ABDM-1094", message: "Link token is invalid or expired" } });
    send(res, 202);
    return later(() => callApp("link/on_carecontext", { abhaAddress: body.abhaAddress, status: "Successfully Linked care context", response: { requestId } }));
  }

  /* ----- HIU: consent ----- */
  if (p === "/api/hiecm/consent/v3/request/init") {
    const crId = randomUUID();
    const artefactId = randomUUID();
    state.consentRequests.set(crId, { artefactId, consent: body.consent });
    send(res, 202);
    later(() => callApp("hiu/consent/request/on-init", { consentRequest: { id: crId }, response: { requestId } }));
    return later(() => callApp("hiu/consent/request/notify", { notification: { consentRequestId: crId, status: "GRANTED", consentArtefacts: [{ id: artefactId }] } }), 1200);
  }
  if (p === "/api/hiecm/consent/v3/fetch") {
    const entry = [...state.consentRequests.values()].find((c) => c.artefactId === body.consentId);
    send(res, 202);
    if (!entry) return later(() => callApp("hiu/consent/on-fetch", { error: { code: "ABDM-1090", message: "Consent artefact not found" }, response: { requestId } }));
    return later(() =>
      callApp("hiu/consent/on-fetch", {
        consent: {
          status: "GRANTED",
          consentDetail: {
            schemaVersion: "v3", consentId: entry.artefactId, createdAt: new Date().toISOString(), patient: entry.consent.patient, hiu: entry.consent.hiu,
            hip: { id: "MOCK-OTHER-HIP", name: "Other Hospital (mock)" }, requester: entry.consent.requester, purpose: entry.consent.purpose, hiTypes: entry.consent.hiTypes,
            permission: entry.consent.permission, careContexts: [{ patientReference: "OTH-P-001", careContextReference: "OTH-CC-001" }],
          },
          signature: "mock-signature",
        },
        response: { requestId },
      })
    );
  }
  if (p === "/api/hiecm/data-flow/v3/health-information/request") {
    const transactionId = randomUUID();
    const km = body.hiRequest.keyMaterial;
    state.hiuRequests.set(transactionId, { body });
    send(res, 202);
    later(() => callApp("hiu/health-information/on-request", { hiRequest: { transactionId, sessionStatus: "REQUESTED" }, response: { requestId } }));
    // Then the other hospital pushes the encrypted record straight to the data push URL (here: the app itself).
    return later(async () => {
      const own = generateKeyMaterial("weierstrass");
      const json = JSON.stringify(otherHospitalBundle());
      const content = encryptForPeer(json, own, { publicKey: km.dhPublicKey.keyValue, nonce: km.nonce });
      state.hiuRequests.get(transactionId).pushUrl = body.hiRequest.dataPushUrl;
      const r = await fetch(`${APP}/api/v3/hiu/health-information/transfer`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          pageNumber: 1, pageCount: 1, transactionId,
          entries: [{ content, media: "application/fhir+json", checksum: md5(json), careContextReference: "OTH-CC-001" }],
          keyMaterial: { cryptoAlg: "ECDH", curve: "Curve25519", dhPublicKey: { expiry: daysFromNow(1), parameters: "Curve25519/32byte random key", keyValue: own.publicKey }, nonce: own.nonce },
        }),
      });
      state.hiuRequests.get(transactionId).pushStatus = r.status;
    }, 900);
  }

  // Acknowledgements the app sends (on-share, on-discover, on-init, on-confirm, on-notify, notify…): just accepted.
  if (p.startsWith("/api/hiecm/")) return send(res, 202);
  return send(res, 404, { error: { code: "MOCK-404", message: `Mock has no ${p}` } });
}

/* ======================= mock HIU (receives records the app sends as HIP) ======================= */

const hiuPushes = [];
function hiuHandler(req, res) {
  readBody(req).then((body) => {
    hiuPushes.push({ path: req.url, body, at: Date.now() });
    send(res, 202);
  });
}

/* ======================= app session ======================= */

let cookie = "";
async function api(p, { method = "GET", body } = {}) {
  const res = await fetch(`${APP}${p}`, {
    method,
    headers: { "Content-Type": "application/json", Origin: APP, Referer: `${APP}/`, ...(cookie ? { Cookie: cookie } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: "manual",
  });
  const set = res.headers.getSetCookie?.() ?? [];
  if (set.length) cookie = set.map((c) => c.split(";")[0]).join("; ");
  const json = await res.json().catch(() => null);
  return { status: res.status, data: json?.data ?? json, error: json?.error?.message ?? null, raw: json };
}

/* ======================= test data ======================= */

async function prepareDatabase() {
  if (!MOCK_DB.endsWith("_abdm_mock")) throw new Error(`Refusing to reset ${MOCK_DB}: the mock database name must end with _abdm_mock`);
  const client = await MongoClient.connect(SOURCE_URI);
  const source = client.db(new URL(SOURCE_URI).pathname.slice(1) || "test");
  if (source.databaseName === MOCK_DB) throw new Error("The source and mock databases are the same");
  const db = client.db(MOCK_DB);
  // Empty the collections but keep them: the app built their indexes (unique REQUEST-ID etc.) on first use.
  for (const c of await db.listCollections({}, { nameOnly: true }).toArray()) await db.collection(c.name).deleteMany({});

  const admin = await source.collection("users").findOne({ role: "super_admin", ...(process.env.SA_EMAIL ? { email: process.env.SA_EMAIL.toLowerCase() } : {}) });
  if (!admin) throw new Error("No super admin found in the source database to copy");
  await db.collection("users").insertOne({ ...admin, failedLogins: 0, lockUntil: null });
  const cfg = await source.collection("abdm_config").findOne({ _id: "abdm" });
  if (!cfg?.clientSecretEnc) throw new Error("Save the ABDM settings in the normal database first (client ID and secret are copied from there)");
  await db.collection("abdm_config").insertOne({ ...cfg, bridgeRegisteredAt: undefined, verifiedAt: undefined });

  const now = new Date();
  const doctorId = new ObjectId();
  await db.collection("doctors").insertOne({ _id: doctorId, code: "DOC-MOCK-01", fullName: "Dr. Anjali Kulkarni", qualification: "MBBS, MD", registrationNo: "MMC-2011-12345", hprId: "71-1111-2222-3333", createdAt: now, updatedAt: now });

  const rahul = new ObjectId();
  const sunita = new ObjectId();
  await db.collection("patients").insertMany([
    { _id: rahul, code: "PAT-MOCK-0001", fullName: "Rahul Deshmukh", gender: "Male", dateOfBirth: new Date("1990-08-15"), mobile: "9876500001", address: "Flat 4, Shivaji Nagar, Pune", patientType: "OPD", createdAt: now, updatedAt: now },
    { _id: sunita, code: "PAT-MOCK-0002", fullName: "Sunita Patil", gender: "Female", dateOfBirth: new Date("1985-03-10"), mobile: "98765 00002", address: "Kothrud, Pune", patientType: "OPD", createdAt: now, updatedAt: now },
  ]);
  const consult = (code, patient, daysAgo, extra) => ({ _id: new ObjectId(), code, patient, doctor: doctorId, visitDate: new Date(Date.now() - daysAgo * 86400_000), createdAt: now, updatedAt: now, ...extra });
  await db.collection("clinic_consultations").insertMany([
    consult("CON-MOCK-0001", rahul, 20, { complaints: "Fever for 3 days\nBody ache", diagnosis: "Viral fever", prescription: "Tab Paracetamol 650 mg TDS x 3 days", advice: "Plenty of fluids", temperature: 101.2, pulse: 96 }),
    consult("CON-MOCK-0002", rahul, 5, { complaints: "Follow-up", diagnosis: "Recovered", advice: "No medicines needed" }),
    consult("CON-MOCK-0003", sunita, 10, { complaints: "Headache", diagnosis: "Migraine", prescription: "Tab Naproxen 250 mg SOS" }),
  ]);
  await client.close();
  return { doctorId: String(doctorId), rahul: String(rahul), sunita: String(sunita) };
}

async function db() {
  const client = await MongoClient.connect(SOURCE_URI);
  return { client, db: client.db(MOCK_DB) };
}

/* ======================= run ======================= */

if (!existsSync(CERT)) {
  console.error(`No certificate yet. Run: node scripts/abdm-mock/run.mjs cert`);
  process.exit(1);
}
const gatewayServer = http.createServer((q, s) => gatewayHandler(q, s).catch((e) => send(s, 500, { error: { message: e.message } })));
const hiuServer = https.createServer({ key: readFileSync(KEY), cert: readFileSync(CERT) }, hiuHandler);
await new Promise((r) => gatewayServer.listen(GATEWAY_PORT, "127.0.0.1", r));
await new Promise((r) => hiuServer.listen(HIU_PORT, "127.0.0.1", r));
console.log(`Mock ABDM gateway on http://127.0.0.1:${GATEWAY_PORT}, mock HIU on https://localhost:${HIU_PORT}, app ${APP}, database ${MOCK_DB}`);

const ids = await prepareDatabase();
const { client: mongo, db: mdb } = await db();
const col = (n) => mdb.collection(n);
const since = () => inbox.length;
const sent = (from, suffix) => inbox.slice(from).filter((m) => m.path.endsWith(suffix));

await section("Sign in and settings", async () => {
  const login = await api("/api/auth/login", { method: "POST", body: { email: process.env.SA_EMAIL ?? ENV.SUPER_ADMIN_EMAIL, password: process.env.SA_PASSWORD ?? ENV.SUPER_ADMIN_PASSWORD } });
  if (!check(login.status === 200, "super admin signs in", login.error ?? "")) throw new Error("cannot continue without a session");
  const status = await api("/api/abdm/status");
  check(status.status === 200 && status.data?.enabled === true, "ABDM reported as switched on", JSON.stringify(status.data));
  const save = await api("/api/abdm/config", {
    method: "PUT",
    body: {
      environment: "sandbox", clientId: (await col("abdm_config").findOne({ _id: "abdm" })).clientId, clientSecret: "", facilityId: "MOCK-HIP-01", facilityName: "MediCare Hospital (mock)",
      hiuId: "MOCK-HIU-01", bridgeUrl: "https://bridge.mock-abdm.in", smsUrl: `http://127.0.0.1:${GATEWAY_PORT}/sms?to={mobile}&text={message}`, smsTemplate: "{otp} is your OTP to link your records at {hospital}.",
      verifyCallbacks: true, autoLink: true, enabled: true,
    },
  });
  check(save.status === 200 && save.data?.facilityId === "MOCK-HIP-01" && save.data?.smsConfigured, "settings saved with mock facility, bridge and SMS gateway", save.error ?? "");
  const from = since();
  const test = await api("/api/abdm/config/test", { method: "POST", body: {} });
  check(test.status === 200, "Test: gateway session opens", test.data?.message ?? test.error);
  const session = sent(from, "/gateway/v3/sessions")[0];
  check(session?.body?.grantType === "client_credentials" && session?.headers["x-cm-id"] === "sbx" && session?.headers["request-id"] && session?.headers.timestamp, "session request carries client credentials and REQUEST-ID / TIMESTAMP / X-CM-ID");
  const bridge = await api("/api/abdm/config/bridge", { method: "POST", body: {} });
  const patch = sent(from, "/gateway/v3/bridge/url")[0];
  check(bridge.status === 200 && patch?.method === "PATCH" && patch?.body?.url === "https://bridge.mock-abdm.in", "Register bridge sends PATCH bridge/url with the saved URL", bridge.error ?? "");
  const services = await api("/api/abdm/config/services", { method: "POST", body: {} });
  check(services.status === 200 && /linked to this bridge as HIP \+ HIU/.test(services.data?.message ?? ""), "Check services finds the facility as HIP + HIU", services.data?.message ?? services.error);
});

let enrolFlow = null;
await section("M1 · Create ABHA with Aadhaar OTP and link it to a patient", async () => {
  const from = since();
  const otp = await api("/api/abdm/abha", { method: "POST", body: { action: "enrol-otp", aadhaar: "9999 4105 7058" } });
  check(otp.status === 200 && otp.data?.step === "otp-sent", "Aadhaar OTP requested", otp.error ?? otp.data?.message);
  const req = sent(from, "/v3/enrollment/request/otp")[0];
  check(req && rsaOpen(req.body.loginId) === "999941057058", "Aadhaar number sent RSA-OAEP encrypted (mock decrypts it back)");
  check(req && !JSON.stringify(req.body).includes("999941057058"), "Aadhaar number never sent in clear");
  const wrong = await api("/api/abdm/abha", { method: "POST", body: { action: "enrol-verify", flowId: otp.data.id, otp: "111111", mobile: "9876500001" } });
  check(wrong.status >= 400 && /Invalid OTP/i.test(wrong.error ?? ""), "wrong OTP is refused with ABDM's message", wrong.error ?? "");
  const ok = await api("/api/abdm/abha", { method: "POST", body: { action: "enrol-verify", flowId: otp.data.id, otp: VALID_OTP, mobile: "9876500001" } });
  check(ok.status === 200 && ok.data?.profile?.abhaNumber === "91-1234-5678-9012" && ok.data?.profile?.abhaAddress === "rahul.mock@sbx", "ABHA created: number and address read from the profile", ok.error ?? ok.data?.message);
  check(ok.data?.profile?.dob === "1990-08-15" && ok.data?.profile?.gender === "M", "date of birth (dd-mm-yyyy) and gender normalised");
  enrolFlow = ok.data;
  const link = await api("/api/abdm/abha", { method: "POST", body: { action: "link", flowId: enrolFlow.id, patientId: ids.rahul } });
  check(link.status === 200 && link.data?.abhaNumber === "91-1234-5678-9012", "ABHA linked to patient PAT-MOCK-0001", link.error ?? "");
  const p = await col("patients").findOne({ _id: new ObjectId(ids.rahul) });
  check(p?.abhaNumber === "91-1234-5678-9012" && p?.abhaAddress === "rahul.mock@sbx", "patient record now shows the ABHA number and address");
  const again = await api("/api/abdm/abha", { method: "POST", body: { action: "link", flowId: enrolFlow.id, patientId: ids.sunita } });
  check(again.status === 409, "same ABHA cannot be linked to a second patient", again.error ?? "");
});

await section("M2 · HIP-initiated linking (records linked automatically)", async () => {
  const linked = await waitFor(async () => {
    const ccs = await col("abdm_care_contexts").find({ patient: new ObjectId(ids.rahul) }).toArray();
    return ccs.length === 2 && ccs.every((c) => c.status === "Linked") ? ccs : null;
  }, 40_000);
  const tokenReq = inbox.find((m) => m.path.endsWith("/v3/token/generate-token"));
  check(tokenReq?.headers["x-hip-id"] === "MOCK-HIP-01" && tokenReq?.body?.abhaNumber === "91-1234-5678-9012", "link token requested with X-HIP-ID and the ABHA number");
  const linkReq = inbox.find((m) => m.path.endsWith("/hip/v3/link/carecontext"));
  check(issued.linkTokens.has(linkReq?.headers["x-link-token"]), "care contexts sent with the issued X-LINK-TOKEN");
  const refs = (linkReq?.body?.patient ?? []).flatMap((x) => x.careContexts.map((c) => c.referenceNumber)).sort();
  check(JSON.stringify(refs) === JSON.stringify(["CON-MOCK-0001", "CON-MOCK-0002"]), "both consultations sent as care contexts", refs.join(", "));
  check(linkReq?.body?.patient?.[0]?.hiType === "OPConsultation" && linkReq?.body?.patient?.[0]?.count === 2, "grouped by HI type with a count");
  check(!!linked, "on_carecontext callback marks both records Linked", linked ? "" : "still not linked after 40 s");
});

await section("M1 · Verify an existing ABHA (ABHA number + mobile OTP)", async () => {
  const from = since();
  const otp = await api("/api/abdm/abha", { method: "POST", body: { action: "login-otp", method: "abha-number", value: "91-1234-5678-9012" } });
  check(otp.status === 200 && otp.data?.step === "otp-sent", "OTP requested for the ABHA number", otp.error ?? "");
  const req = sent(from, "/v3/profile/login/request/otp")[0];
  check(req && rsaOpen(req.body.loginId) === "91123456789012" && req.body.loginHint === "abha-number" && req.body.otpSystem === "abdm", "ABHA number encrypted, login hint abha-number, OTP system abdm");
  const bad = await api("/api/abdm/abha", { method: "POST", body: { action: "login-verify", flowId: otp.data.id, otp: "000000" } });
  check(bad.status >= 400, "wrong OTP refused", bad.error ?? "");
  const otp2 = await api("/api/abdm/abha", { method: "POST", body: { action: "login-otp", method: "abha-number", value: "91123456789012" } });
  const ok = await api("/api/abdm/abha", { method: "POST", body: { action: "login-verify", flowId: otp2.data.id, otp: VALID_OTP } });
  check(ok.status === 200 && ok.data?.step === "verified" && ok.data?.profile?.name === "Rahul Deshmukh", "ABHA verified and profile fetched with X-token", ok.error ?? "");
  check(ok.data?.existingPatient?.code === "PAT-MOCK-0001", "desk shows the patient this ABHA is already linked to");
});

await section("Scan & Share (patient scans the hospital QR)", async () => {
  const from = since();
  const share = {
    intent: "PROFILE_SHARE",
    metaData: { hipId: "MOCK-HIP-01", context: "OPD-COUNTER-1", hprid: "", latitude: "18.52", longitude: "73.85" },
    profile: { patient: { abhaNumber: "91-5555-6666-7777", abhaAddress: "arjun.mock@sbx", name: "Arjun Mehta", gender: "M", dayOfBirth: "5", monthOfBirth: "6", yearOfBirth: "1995", phoneNumber: "9876500003", address: { line: "12 MG Road", district: "Pune", state: "Maharashtra", pincode: "411001" } } },
  };
  const r = await callApp("hip/patient/share", share);
  check(r.status === 202, "share callback accepted (202)", String(r.status));
  const ack = await waitFor(() => sent(from, "/patient-share/v3/on-share")[0], 20_000);
  check(ack?.body?.acknowledgement?.status === "SUCCESS" && ack?.body?.acknowledgement?.profile?.tokenNumber === "1" && ack?.body?.response?.requestId === r.requestId, "on-share answers with token 1 for the same REQUEST-ID", JSON.stringify(ack?.body?.acknowledgement ?? {}));
  const p = await waitFor(() => col("patients").findOne({ abhaNumber: "91-5555-6666-7777" }), 10_000);
  check(p?.fullName === "Arjun Mehta" && p?.mobile && p?.gender === "Male", "new patient registered from the ABHA profile", p ? `${p.code} · ${p.fullName}` : "not created");
  const from2 = since();
  const r2 = await callApp("hip/patient/share", share);
  const ack2 = await waitFor(() => sent(from2, "/patient-share/v3/on-share")[0], 20_000);
  check(r2.status === 202 && ack2?.body?.acknowledgement?.profile?.tokenNumber === "1", "second scan the same day keeps token 1");
  check((await col("patients").countDocuments({ abhaNumber: "91-5555-6666-7777" })) === 1, "no duplicate patient on a second scan");
  const list = await api("/api/abdm/shares");
  check(list.status === 200 && JSON.stringify(list.raw).includes("Arjun Mehta"), "share listed on the Scan & Share desk");
});

await section("Callback security", async () => {
  const none = await callApp("hip/patient/share", {}, { token: null });
  check(none.status === 401, "callback without a gateway token refused (401)", String(none.status));
  const forged = await callApp("hip/patient/share", {}, { token: await signToken(strangerKey.privateKey, "mock-gateway-1") });
  check(forged.status === 401, "callback signed with a foreign key refused (401)", String(forged.status));
  const rid = randomUUID();
  await callApp("hip/patient/care-context/discover", { transactionId: randomUUID(), patient: { id: "nobody@sbx", name: "Nobody", gender: "M", yearOfBirth: 1970 } }, { requestId: rid });
  const dup = await callApp("hip/patient/care-context/discover", { transactionId: randomUUID(), patient: { id: "nobody@sbx" } }, { requestId: rid });
  check(dup.status === 202 && !dup.data, "a repeated REQUEST-ID is acknowledged without being processed again");
});

await section("M2 · Patient-initiated linking (discover → OTP → confirm)", async () => {
  const transactionId = randomUUID();
  const from = since();
  const disc = await callApp("hip/patient/care-context/discover", {
    transactionId,
    patient: { id: "sunita.mock@sbx", name: "Sunita Patil", gender: "F", yearOfBirth: 1985, verifiedIdentifiers: [{ type: "MOBILE", value: "+91-9876500002" }], unverifiedIdentifiers: [] },
  });
  const found = disc.data?.patient?.[0];
  check(disc.status === 202 && found?.referenceNumber === "PAT-MOCK-0002" && found?.careContexts?.[0]?.referenceNumber === "CON-MOCK-0003", "patient found by verified mobile + name + gender + year of birth", JSON.stringify(disc.data?.matchedBy ?? disc.data?.error));
  check(!!sent(from, "/user-initiated-linking/v3/patient/care-context/on-discover")[0], "on-discover also sent to the gateway");
  const miss = await callApp("hip/patient/care-context/discover", { transactionId: randomUUID(), patient: { id: "ghost@sbx", name: "Ghost Person", gender: "M", yearOfBirth: 1960, verifiedIdentifiers: [{ type: "MOBILE", value: "9000000000" }] } });
  check(miss.data?.error?.code === "ABDM-1010", "unknown patient answered with ABDM-1010", miss.data?.error?.message ?? "");

  const from2 = since();
  const smsFrom = smsBox.length;
  await callApp("hip/link/care-context/init", { transactionId, abhaAddress: "sunita.mock@sbx", patient: [{ referenceNumber: "PAT-MOCK-0002", careContexts: [{ referenceNumber: "CON-MOCK-0003" }], hiType: "OPConsultation", count: 1 }] });
  const onInit = await waitFor(() => sent(from2, "/link/care-context/on-init")[0], 20_000);
  const sms = smsBox[smsFrom];
  const otp = sms?.text?.match(/\d{6}/)?.[0];
  check(sms?.to === "9876500002" && !!otp, "OTP sent by SMS to the patient's registered mobile", sms ? `to ${sms.to}` : "no SMS");
  const linkRef = onInit?.body?.link?.referenceNumber;
  check(!!linkRef && onInit.body.link.authenticationType === "DIRECT" && /0002$/.test(onInit.body.link.meta.communicationHint), "on-init returns a link reference and the masked mobile", onInit?.body?.link?.meta?.communicationHint ?? JSON.stringify(onInit?.body?.error ?? {}));

  const from3 = since();
  await callApp("hip/link/care-context/confirm", { confirmation: { linkRefNumber: linkRef, token: otp === "000000" ? "111111" : "000000" } });
  const wrong = await waitFor(() => sent(from3, "/link/care-context/on-confirm")[0], 20_000);
  check(wrong?.body?.error?.code === "ABDM-1015", "wrong OTP answered with ABDM-1015");
  const from4 = since();
  await callApp("hip/link/care-context/confirm", { confirmation: { linkRefNumber: linkRef, token: otp } });
  const right = await waitFor(() => sent(from4, "/link/care-context/on-confirm")[0], 20_000);
  check(right?.body?.patient?.[0]?.careContexts?.[0]?.referenceNumber === "CON-MOCK-0003", "correct OTP: on-confirm lists the linked record");
  const cc = await col("abdm_care_contexts").findOne({ referenceNumber: "CON-MOCK-0003" });
  check(cc?.status === "Linked" && cc?.linkedVia === "Patient", "record marked Linked (via patient)");
  const p = await col("patients").findOne({ _id: new ObjectId(ids.sunita) });
  check(p?.abhaAddress === "sunita.mock@sbx", "patient's ABHA address remembered");
});

async function hipDataRequest(consentId, format) {
  const hiuKm = generateKeyMaterial(format);
  const transactionId = randomUUID();
  const pushFrom = hiuPushes.length;
  const from = since();
  await callApp("hip/health-information/request", {
    transactionId,
    hiRequest: {
      consent: { id: consentId },
      dateRange: { from: "2020-01-01T00:00:00.000Z", to: new Date().toISOString() },
      dataPushUrl: `https://localhost:${HIU_PORT}/data/push`,
      keyMaterial: { cryptoAlg: "ECDH", curve: "Curve25519", dhPublicKey: { expiry: daysFromNow(1), parameters: "Curve25519/32byte random key", keyValue: hiuKm.publicKey }, nonce: hiuKm.nonce },
    },
  });
  const ack = await waitFor(() => sent(from, "/health-information/hip/on-request")[0], 20_000);
  const push = await waitFor(() => hiuPushes[pushFrom], 30_000);
  const notify = await waitFor(() => sent(from, "/data-flow/v3/health-information/notify")[0], 30_000);
  return { hiuKm, transactionId, ack, push, notify };
}

await section("M2 · Consent and encrypted record transfer (hospital as HIP)", async () => {
  const consentId = randomUUID();
  const from = since();
  await callApp("consent/request/hip/notify", {
    notification: {
      status: "GRANTED", consentId, signature: "mock",
      consentDetail: {
        consentId, createdAt: new Date().toISOString(), patient: { id: "rahul.mock@sbx" }, hiu: { id: "OTHER-HIU" }, hip: { id: "MOCK-HIP-01" }, requester: { name: "Dr. Other" },
        purpose: { text: "Care Management", code: "CAREMGT" }, hiTypes: ["OPConsultation"],
        permission: { accessMode: "VIEW", dateRange: { from: "2020-01-01T00:00:00.000Z", to: new Date().toISOString() }, dataEraseAt: daysFromNow(30), frequency: { unit: "HOUR", value: 1, repeats: 0 } },
        careContexts: [{ patientReference: "PAT-MOCK-0001", careContextReference: "CON-MOCK-0001" }, { patientReference: "PAT-MOCK-0001", careContextReference: "CON-MOCK-0002" }],
      },
    },
  });
  const onNotify = await waitFor(() => sent(from, "/consent/v3/request/hip/on-notify")[0], 20_000);
  check(onNotify?.body?.acknowledgement?.consentId === consentId && onNotify?.body?.acknowledgement?.status === "ok", "consent notification acknowledged");

  for (const format of ["weierstrass", "x25519"]) {
    const { hiuKm, transactionId, ack, push, notify } = await hipDataRequest(consentId, format);
    check(ack?.body?.hiRequest?.sessionStatus === "ACKNOWLEDGED", `[${format} key] data request acknowledged`);
    const entries = push?.body?.entries ?? [];
    check(push?.body?.transactionId === transactionId && entries.length === 2, `[${format} key] 2 encrypted documents pushed to the HIU`, `${entries.length} entries`);
    let decrypted = 0;
    let checksums = 0;
    let titles = [];
    for (const e of entries) {
      try {
        const json = decryptFromPeer(e.content, hiuKm, { publicKey: push.body.keyMaterial.dhPublicKey.keyValue, nonce: push.body.keyMaterial.nonce });
        const bundle = JSON.parse(json);
        if (bundle.resourceType === "Bundle" && bundle.type === "document") decrypted++;
        if (md5(json) === e.checksum) checksums++;
        titles.push(bundle.entry?.find((x) => x.resource?.resourceType === "Composition")?.resource?.title);
        if (format === "weierstrass" && e.careContextReference === "CON-MOCK-0001") {
          const kinds = bundle.entry.map((x) => x.resource.resourceType);
          check(["Composition", "Patient", "Organization", "Practitioner", "Encounter", "Condition", "MedicationRequest"].every((k) => kinds.includes(k)), "consultation bundle holds Composition, Patient, Organization, Practitioner, Encounter, Condition, MedicationRequest", [...new Set(kinds)].join(", "));
          const pat = bundle.entry.find((x) => x.resource.resourceType === "Patient").resource;
          check(JSON.stringify(pat.identifier ?? []).includes("91-1234-5678-9012"), "FHIR Patient carries the ABHA number");
        }
      } catch {
        /* counted below */
      }
    }
    check(decrypted === entries.length && entries.length > 0, `[${format} key] HIU decrypts every document (Fidelius ECDH + AES-GCM)`, `${decrypted}/${entries.length}`);
    check(checksums === entries.length && entries.length > 0, `[${format} key] MD5 checksums match`);
    check(notify?.body?.notification?.statusNotification?.sessionStatus === "TRANSFERRED", `[${format} key] gateway told TRANSFERRED`, titles.filter(Boolean).join(" / "));
  }

  const from2 = since();
  await callApp("consent/request/hip/notify", { notification: { status: "REVOKED", consentId } });
  await waitFor(() => sent(from2, "/consent/v3/request/hip/on-notify")[0], 20_000);
  const after = await hipDataRequest(consentId, "weierstrass").catch(() => null);
  check(after?.ack?.body?.hiRequest?.sessionStatus === "ERRORED" && !after?.push, "after the patient revokes consent, a data request is refused and nothing is sent", after?.ack?.body?.error?.message ?? "");
});

await section("M3 · Request records from another hospital (hospital as HIU)", async () => {
  const from = since();
  const create = await api("/api/abdm/consent-requests", {
    method: "POST",
    body: { patient: ids.rahul, purpose: "CAREMGT", hiTypes: ["OPConsultation"], from: "2024-01-01", to: today(), dataEraseAt: daysFromNow(30), doctor: ids.doctorId },
  });
  check(create.status === 201 && /^CNS/.test(create.data?.code ?? ""), "consent request created", create.data?.code ?? `${create.error} ${JSON.stringify(create.raw?.error ?? {})}`);
  const init = sent(from, "/consent/v3/request/init")[0];
  check(init?.headers["x-hiu-id"] === "MOCK-HIU-01" && init?.body?.consent?.patient?.id === "rahul.mock@sbx" && init?.body?.consent?.requester?.identifier?.value === "71-1111-2222-3333", "consent init carries X-HIU-ID, the patient's ABHA address and the doctor's HPR ID");
  const id = create.data?.id;
  const done = await waitFor(async () => {
    const d = await api(`/api/abdm/consent-requests/${id}`);
    return d.data?.records?.length ? d.data : null;
  }, 60_000, 1000);
  const hiReq = inbox.find((m) => m.path.endsWith("/data-flow/v3/health-information/request"));
  check(hiReq?.body?.hiRequest?.dataPushUrl === "https://bridge.mock-abdm.in/api/v3/hiu/health-information/transfer", "data push URL is the bridge URL + /api/v3/hiu/health-information/transfer");
  check(done?.status === "Granted", "status Granted after the patient approves", done?.status ?? "");
  check(done?.records?.[0]?.title === "Consultation Report – Other Hospital (mock)" && !done.records[0].error, "record from the other hospital received, decrypted and stored", done?.records?.[0]?.error ?? done?.records?.[0]?.title ?? "nothing received in 60 s");
  const notify = await waitFor(() => inbox.find((m) => m.path.endsWith("/data-flow/v3/health-information/notify") && m.body?.notification?.notifier?.type === "HIU"), 20_000);
  check(notify?.body?.notification?.statusNotification?.sessionStatus === "TRANSFERRED", "HIU tells the gateway the records arrived");

  const crId = [...state.consentRequests.keys()].pop();
  if (!crId) throw new Error("no consent request reached the gateway");
  const artefactId = state.consentRequests.get(crId).artefactId;
  await callApp("hiu/consent/request/notify", { notification: { consentRequestId: crId, status: "REVOKED", consentArtefacts: [{ id: artefactId }] } });
  const gone = await waitFor(async () => {
    const d = await api(`/api/abdm/consent-requests/${id}`);
    return d.data?.status === "Revoked" && d.data?.records?.length === 0 ? d.data : null;
  }, 20_000, 1000);
  check(!!gone, "patient revokes consent: received records are deleted");
});

await section("Desk views and gateway log", async () => {
  const hip = await api("/api/abdm/hip");
  check(hip.status === 200, "Shared Records (HIP) view loads", hip.error ?? "");
  const msgs = await api("/api/abdm/messages");
  check(msgs.status === 200 && Array.isArray(msgs.data) && msgs.data.length > 10, "Gateway Activity log lists the calls", `${Array.isArray(msgs.data) ? msgs.data.length : 0} entries`);
  const failed = await col("abdm_messages").find({ kind: /-failed$/ }).toArray();
  check(failed.length === 0, "no callback failed while processing", failed.map((f) => `${f.kind}: ${f.error}`).join("; "));
});

/* ======================= report ======================= */

const passed = results.filter((r) => r.ok).length;
console.log(`\n${passed}/${results.length} checks passed`);
for (const r of results.filter((x) => !x.ok)) console.log(`  FAIL  [${r.section}] ${r.label}${r.detail ? ` – ${r.detail}` : ""}`);
await mongo.close();
gatewayServer.close();
hiuServer.close();
process.exit(passed === results.length ? 0 : 1);
