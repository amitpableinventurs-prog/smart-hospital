import "server-only";
import { createHash, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import { after } from "next/server";
import { Types } from "mongoose";
import { decodeJwt } from "jose";
import { escapeRegex } from "../api";
import { logActivity } from "../audit";
import { MODULE_MAP } from "../modules";
import { validateRecord } from "../validation";
import { activeConfig, type AbdmRuntime } from "./config";
import { encryptForPeer, generateKeyMaterial, md5, parsePeerKey } from "./crypto";
import { careContextBundle } from "./fhir";
import { abdmCall, AbdmError, abdmErrorMessage, logMessage } from "./gateway";
import { formatAbhaNumber, GENDER_FROM_ABHA } from "./shared";
import { AbdmCareContext, AbdmHipConsent, AbdmLinkSession, AbdmPatientLink, AbdmShare, AbdmTransfer, type CareContextSource, type HiType } from "@/models/abdm";
import { nextCode, nextSerial } from "@/models/Counter";
import { LabOrder } from "@/models/laboratory";
import { getRecordModel } from "@/models/records";

/**
 * Milestone 2: the hospital as a Health Information Provider (HIP).
 *  - Care contexts: each consultation, completed OPD visit, discharge and
 *    reported lab order is a record the patient can link to their ABHA.
 *  - HIP-initiated linking: records are linked automatically once the patient's
 *    ABHA is verified (link token → link care contexts).
 *  - Patient-initiated linking: discover → init (OTP by SMS) → confirm.
 *  - Consent & data flow: consent notifications, then encrypted FHIR documents
 *    pushed to the requesting HIU.
 *  - Scan & Share: a patient scans the facility QR, is registered and gets a token.
 */

type Body = Record<string, unknown>;
type Obj = Record<string, unknown>;
type PatientDoc = { _id: Types.ObjectId; code: string; fullName: string; gender?: string; dateOfBirth?: Date; mobile?: string; abhaNumber?: string; abhaAddress?: string };

const M = (m: string, r: string) => getRecordModel(m, r)!;
const patients = () => M("patients", "patients");
const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});
const arr = (v: unknown): Obj[] => (Array.isArray(v) ? v.filter((x) => x && typeof x === "object") : []) as Obj[];
const s = (v: unknown) => (typeof v === "string" ? v.trim() : v == null ? "" : String(v));
export const responseRequestId = (body: Body) => s(obj(body.response).requestId) || s(obj(body.resp).requestId) || null;
const IST = "Asia/Kolkata";
const fmtDate = (d: Date) => d.toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric", timeZone: IST });
export const istDay = (d = new Date()) => d.toLocaleDateString("en-CA", { timeZone: IST });

/* ======================= care contexts ======================= */

interface Found {
  source: CareContextSource;
  sourceId: Types.ObjectId;
  referenceNumber: string;
  display: string;
  hiType: HiType;
  recordDate: Date;
}

/** Find every shareable record of a patient and keep the care-context list in step. */
export async function collectCareContexts(patientId: Types.ObjectId) {
  type R = { _id: Types.ObjectId; code?: string; visitDate?: Date; admissionDate?: Date; dischargeDate?: Date; department?: string; ward?: string; doctor?: { fullName?: string } | null; createdAt?: Date };
  const doctor = { path: "doctor", select: "fullName" };
  const [consults, visits, admissions, labs] = await Promise.all([
    M("clinic", "consultations").find({ patient: patientId }).select("code visitDate doctor createdAt").populate(doctor).lean<R[]>(),
    M("opd_ipd", "visits").find({ patient: patientId, status: "Completed" }).select("code visitDate department doctor").populate(doctor).lean<R[]>(),
    M("opd_ipd", "admissions").find({ patient: patientId, status: "Discharged" }).select("code admissionDate dischargeDate ward").lean<R[]>(),
    LabOrder.find({ patient: patientId, "items.status": "Approved" }).select("code orderDate").lean(),
  ]);
  const by = (r: R) => (r.doctor?.fullName ? ` – ${r.doctor.fullName}` : "");
  const found: Found[] = [
    ...consults.filter((r) => r.code).map((r): Found => {
      const date = r.visitDate ?? r.createdAt ?? new Date();
      return { source: "consultation", sourceId: r._id, referenceNumber: r.code!, hiType: "OPConsultation", display: `OP consultation${by(r)} (${fmtDate(date)})`, recordDate: date };
    }),
    ...visits.filter((r) => r.code && r.visitDate).map((r): Found => ({
      source: "opd_visit", sourceId: r._id, referenceNumber: r.code!, hiType: "OPConsultation", display: `OPD visit – ${r.department ?? "General"}${by(r)} (${fmtDate(r.visitDate!)})`, recordDate: r.visitDate!,
    })),
    ...admissions.filter((r) => r.code && r.admissionDate).map((r): Found => ({
      source: "admission", sourceId: r._id, referenceNumber: r.code!, hiType: "DischargeSummary",
      display: `Discharge summary – ${r.ward ?? "Ward"} (${fmtDate(r.admissionDate!)}${r.dischargeDate ? ` to ${fmtDate(r.dischargeDate)}` : ""})`, recordDate: r.dischargeDate ?? r.admissionDate!,
    })),
    // Test names are left out on purpose: the title shows in the patient's ABHA app.
    ...labs.map((r): Found => ({ source: "lab_order", sourceId: r._id, referenceNumber: r.code, hiType: "DiagnosticReport", display: `Lab report ${r.code} (${fmtDate(r.orderDate)})`, recordDate: r.orderDate })),
  ];
  if (found.length) {
    await AbdmCareContext.bulkWrite(
      found.map((f) => ({
        updateOne: {
          filter: { source: f.source, sourceId: f.sourceId },
          update: { $setOnInsert: { patient: patientId, referenceNumber: f.referenceNumber, hiType: f.hiType, status: "Pending" }, $set: { display: f.display, recordDate: f.recordDate } },
          upsert: true,
        },
      })),
      { ordered: false }
    );
  }
  return found.length;
}

/* ======================= HIP-initiated linking ======================= */

/** Link the patient's new records after the response is sent (safe to call from any request). */
export function scheduleLinking(patientId: string, opts: { manual?: boolean } = {}) {
  const task = () => linkPatientRecords(patientId, opts).then(() => undefined, (e) => console.error("[abdm] linking failed:", e));
  try {
    after(task);
  } catch {
    void task();
  }
}

/** Saves that create a shareable record: consultations, completed OPD visits, discharges. */
const LINKABLE: Record<string, (d: Record<string, unknown>) => boolean> = {
  "clinic.consultations": () => true,
  "opd_ipd.visits": (d) => d.status === "Completed",
  "opd_ipd.admissions": (d) => d.status === "Discharged",
};

/** Called after a generic record is saved: links it to the patient's ABHA when it is shareable. */
export function onRecordSaved(key: string, doc: Record<string, unknown>) {
  const test = LINKABLE[key];
  if (!test?.(doc)) return;
  const p = doc.patient as { _id?: unknown } | string | null | undefined;
  const id = p && typeof p === "object" && "_id" in p ? p._id : p;
  if (id) scheduleLinking(String(id));
}

export async function linkPatientRecords(patientId: string, opts: { manual?: boolean; retryFailed?: boolean } = {}) {
  const cfg = await activeConfig();
  if (!cfg) return { status: "not-configured" as const, count: 0 };
  if (!opts.manual && !cfg.autoLink) return { status: "auto-link-off" as const, count: 0 };
  if (!Types.ObjectId.isValid(patientId)) return { status: "no-abha" as const, count: 0 };
  const oid = new Types.ObjectId(patientId);
  const link = await AbdmPatientLink.findOne({ patient: oid }).select("+linkToken");
  if (!link) return { status: "no-abha" as const, count: 0 };
  await collectCareContexts(oid);

  const stale = new Date(Date.now() - 15 * 60_000);
  const pending = await AbdmCareContext.find({
    patient: oid,
    $or: [{ status: { $in: opts.retryFailed ? ["Pending", "Failed"] : ["Pending"] } }, { status: "Linking", updatedAt: { $lt: stale } }],
  }).lean();
  if (!pending.length) return { status: "up-to-date" as const, count: 0 };

  if (link.linkToken && link.linkTokenExpiresAt && link.linkTokenExpiresAt > new Date()) {
    await sendCareContexts(cfg, link, pending);
    return { status: "sent" as const, count: pending.length };
  }
  await requestLinkToken(cfg, link);
  return { status: "token-requested" as const, count: pending.length };
}

type LinkDoc = NonNullable<Awaited<ReturnType<typeof AbdmPatientLink.findOne>>>;

async function requestLinkToken(cfg: AbdmRuntime, link: LinkDoc) {
  if (link.tokenRequestedAt && Date.now() - link.tokenRequestedAt.getTime() < 2 * 60_000 && !link.tokenError) return;
  const requestId = randomUUID();
  link.tokenRequestId = requestId;
  link.tokenRequestedAt = new Date();
  link.tokenError = undefined;
  await link.save();
  try {
    await abdmCall(cfg, "/api/hiecm/v3/token/generate-token", {
      as: "hip", kind: "link-token", requestId, correlationId: link.abhaNumber ?? undefined,
      body: { abhaNumber: link.abhaNumber, abhaAddress: link.abhaAddress, name: link.name, gender: link.gender, yearOfBirth: link.yearOfBirth },
    });
  } catch (e) {
    link.tokenError = (e as Error).message;
    await link.save();
  }
}

/** Callback: /api/v3/hip/token/on-generate-token */
export async function onGenerateToken(_cfg: AbdmRuntime, body: Body) {
  const link = await AbdmPatientLink.findOne({ tokenRequestId: responseRequestId(body) }).select("+linkToken");
  if (!link) return;
  const token = s(body.linkToken);
  if (body.error || !token) {
    link.tokenError = abdmErrorMessage(body.error) ?? "ABDM did not issue a link token";
    await link.save();
    await AbdmCareContext.updateMany({ patient: link.patient, status: "Pending" }, { $set: { error: `Link token: ${link.tokenError}` } });
    return;
  }
  let expires = Date.now() + 180 * 86400_000;
  try {
    const exp = decodeJwt(token).exp;
    if (exp) expires = exp * 1000;
  } catch {
    /* not a JWT: keep the default validity */
  }
  link.linkToken = token;
  link.linkTokenExpiresAt = new Date(expires);
  link.tokenError = undefined;
  await link.save();
  await linkPatientRecords(String(link.patient), { manual: true });
}

function groupByHiType<T extends { hiType: string; referenceNumber: string; display: string }>(ccs: T[]) {
  const groups = new Map<string, T[]>();
  for (const c of ccs) groups.set(c.hiType, [...(groups.get(c.hiType) ?? []), c]);
  return [...groups.entries()];
}

function patientEntries(patient: PatientDoc, ccs: { hiType: string; referenceNumber: string; display: string }[]) {
  return groupByHiType(ccs).map(([hiType, list]) => ({
    referenceNumber: patient.code,
    display: patient.fullName,
    careContexts: list.map((c) => ({ referenceNumber: c.referenceNumber, display: c.display })),
    hiType,
    count: list.length,
  }));
}

async function sendCareContexts(cfg: AbdmRuntime, link: LinkDoc, ccs: { _id: Types.ObjectId; hiType: string; referenceNumber: string; display: string }[]) {
  const patient = await patients().findById(link.patient).select("code fullName").lean<PatientDoc>();
  if (!patient) return;
  const ids = ccs.map((c) => c._id);
  const requestId = randomUUID();
  await AbdmCareContext.updateMany({ _id: { $in: ids } }, { $set: { status: "Linking", linkRequestId: requestId }, $unset: { error: 1 } });
  try {
    await abdmCall(cfg, "/api/hiecm/hip/v3/link/carecontext", {
      as: "hip", kind: "link-care-contexts", requestId, correlationId: patient.code, summary: `${ccs.length} record(s)`,
      headers: { "X-LINK-TOKEN": link.linkToken! },
      body: { abhaNumber: link.abhaNumber, abhaAddress: link.abhaAddress, patient: patientEntries(patient, ccs) },
    });
  } catch (e) {
    const message = (e as Error).message;
    if (e instanceof AbdmError && (e.httpStatus === 401 || /link.?token|expired/i.test(message))) {
      // The link token is no longer accepted: get a new one, which re-sends these records.
      await AbdmCareContext.updateMany({ _id: { $in: ids } }, { $set: { status: "Pending" }, $unset: { linkRequestId: 1 } });
      await AbdmPatientLink.updateOne({ _id: link._id }, { $unset: { linkToken: 1, linkTokenExpiresAt: 1, tokenRequestedAt: 1 } });
      link.tokenRequestedAt = undefined;
      await requestLinkToken(cfg, link);
      return;
    }
    await AbdmCareContext.updateMany({ _id: { $in: ids } }, { $set: { status: "Failed", error: message } });
  }
}

/** Callback: /api/v3/link/on_carecontext */
export async function onCareContextLinked(_cfg: AbdmRuntime, body: Body) {
  const requestId = responseRequestId(body);
  if (!requestId) return;
  const error = body.error ? abdmErrorMessage(body.error) ?? "Linking failed" : null;
  await AbdmCareContext.updateMany(
    { linkRequestId: requestId, status: { $ne: "Linked" } },
    error ? { $set: { status: "Failed", error } } : { $set: { status: "Linked", linkedVia: "HIP", linkedAt: new Date() }, $unset: { error: 1 } }
  );
}

/* ======================= patient-initiated linking ======================= */

const nameKey = (n: unknown) => s(n).toLowerCase().replace(/[^a-z ]/g, "").split(/\s+/).filter(Boolean);
function namesMatch(a: unknown, b: unknown) {
  const x = nameKey(a);
  const y = nameKey(b);
  if (!x.length || !y.length) return false;
  return x.join(" ") === y.join(" ") || x[0] === y[0] || x.join("").includes(y.join("")) || y.join("").includes(x.join(""));
}
const GENDER_TO_LOCAL: Record<string, string> = { M: "Male", F: "Female", O: "Other", T: "Other" };
const lastDigits = (v: unknown, n = 10) => s(v).replace(/\D/g, "").slice(-n);

async function findPatientForDiscovery(p: Obj): Promise<{ patient: PatientDoc; matchedBy: string[] } | { error: string }> {
  const ids = [...arr(p.verifiedIdentifiers), ...arr(p.unverifiedIdentifiers)].map((i) => ({ type: s(i.type).toUpperCase(), value: s(i.value), verified: arr(p.verifiedIdentifiers).includes(i) }));
  const abhaNumber = formatAbhaNumber(ids.find((i) => /ABHA_NUMBER|HEALTH_NUMBER/.test(i.type))?.value);
  const abhaAddress = s(p.id) || ids.find((i) => /ABHA_ADDRESS|HEALTH_ID/.test(i.type))?.value || "";
  const select = "code fullName gender dateOfBirth mobile abhaNumber abhaAddress";

  if (abhaNumber) {
    const hit = await patients().findOne({ abhaNumber }).select(select).lean<PatientDoc>();
    if (hit) return { patient: hit, matchedBy: ["ABHA_NUMBER"] };
  }
  if (abhaAddress) {
    const hit = await patients().findOne({ abhaAddress }).select(select).lean<PatientDoc>();
    if (hit) return { patient: hit, matchedBy: ["ABHA_ADDRESS"] };
  }

  // Demographic match: verified mobile (or our MR number) plus gender, year of birth and name.
  const gender = GENDER_TO_LOCAL[s(p.gender).slice(0, 1).toUpperCase()];
  const yob = Number(p.yearOfBirth) || null;
  const fits = (c: PatientDoc) =>
    (!gender || c.gender === gender) && (!yob || !c.dateOfBirth || new Date(c.dateOfBirth).getUTCFullYear() === yob) && namesMatch(c.fullName, p.name);
  const mobile = lastDigits(ids.find((i) => i.type === "MOBILE" && i.verified)?.value);
  if (mobile.length === 10) {
    const rx = new RegExp(`${mobile.split("").join("\\D*")}$`);
    const candidates = (await patients().find({ mobile: rx }).select(select).limit(20).lean<PatientDoc[]>()).filter(fits);
    if (candidates.length === 1) return { patient: candidates[0], matchedBy: ["MOBILE"] };
    if (candidates.length > 1) return { error: "More than one patient matches. Please contact the hospital to link your records." };
  }
  const mr = ids.find((i) => i.type === "MR")?.value;
  if (mr) {
    const hit = await patients().findOne({ code: new RegExp(`^${escapeRegex(mr)}$`, "i") }).select(select).lean<PatientDoc>();
    if (hit && fits(hit)) return { patient: hit, matchedBy: ["MR"] };
  }
  return { error: "No matching patient record was found at this hospital." };
}

/** Callback: /api/v3/hip/patient/care-context/discover. Also returns the answer for gateways that read it synchronously. */
export async function onDiscover(cfg: AbdmRuntime, body: Body, requestId: string | null) {
  const transactionId = s(body.transactionId);
  const p = obj(body.patient);
  const match = await findPatientForDiscovery(p);
  let reply: Obj;
  if ("error" in match) {
    reply = { transactionId, error: { code: "ABDM-1010", message: match.error } };
  } else {
    await collectCareContexts(match.patient._id);
    const ccs = await AbdmCareContext.find({ patient: match.patient._id, status: { $ne: "Linked" } }).sort({ recordDate: -1 }).limit(200).lean();
    if (!ccs.length) {
      reply = { transactionId, error: { code: "ABDM-1011", message: "All your records at this hospital are already linked." } };
    } else {
      await AbdmLinkSession.findOneAndUpdate(
        { transactionId },
        {
          $set: {
            patient: match.patient._id, abhaAddress: s(p.id) || undefined,
            abhaNumber: formatAbhaNumber(arr(p.verifiedIdentifiers).find((i) => /ABHA_NUMBER|HEALTH_NUMBER/.test(s(i.type).toUpperCase()))?.value) ?? undefined,
            references: ccs.map((c) => c.referenceNumber), status: "Discovered", expiresAt: new Date(Date.now() + 86400_000),
          },
        },
        { upsert: true }
      );
      reply = { transactionId, patient: patientEntries(match.patient, ccs), matchedBy: match.matchedBy };
    }
  }
  const payload = { ...reply, response: { requestId } };
  await abdmCall(cfg, "/api/hiecm/user-initiated-linking/v3/patient/care-context/on-discover", { as: "hip", kind: "on-discover", body: payload, correlationId: transactionId }).catch(() => {});
  return payload;
}

const otpHash = (linkRef: string, otp: string) => createHash("sha256").update(`${linkRef}:${otp}`).digest();

async function sendSms(cfg: AbdmRuntime, mobile: string, message: string) {
  if (!cfg.smsUrl) throw new Error("No SMS gateway is set up");
  const url = cfg.smsUrl.replaceAll("{mobile}", encodeURIComponent(mobile)).replaceAll("{message}", encodeURIComponent(message));
  const res = await fetch(url, { signal: AbortSignal.timeout(15_000), cache: "no-store" });
  if (!res.ok) throw new Error(`SMS gateway returned ${res.status}`);
}

/** Callback: /api/v3/hip/link/care-context/init */
export async function onLinkInit(cfg: AbdmRuntime, body: Body, requestId: string | null) {
  const transactionId = s(body.transactionId);
  const requested = (Array.isArray(body.patient) ? arr(body.patient) : [obj(body.patient)]).flatMap((p) => arr(p.careContexts).map((c) => s(c.referenceNumber))).filter(Boolean);
  const session = await AbdmLinkSession.findOne({ transactionId });
  const fail = (message: string, code = "ABDM-1012") =>
    abdmCall(cfg, "/api/hiecm/user-initiated-linking/v3/link/care-context/on-init", { as: "hip", kind: "on-link-init", correlationId: transactionId, body: { transactionId, error: { code, message }, response: { requestId } } }).catch(() => {});

  if (!session) return fail("This linking request has expired. Search for your records again.");
  if (!requested.length || !requested.every((r) => session.references.includes(r))) return fail("Some of the selected records are not available for linking.");
  const patient = await patients().findById(session.patient).select("mobile").lean<PatientDoc>();
  const mobile = lastDigits(patient?.mobile);
  if (!cfg.smsUrl || mobile.length !== 10) return fail("This hospital cannot send an OTP right now. Please ask the hospital to link your records.");

  const otp = String(randomInt(100000, 1000000));
  const linkRefNumber = randomUUID();
  const expiresAt = new Date(Date.now() + 10 * 60_000);
  try {
    await sendSms(cfg, mobile, cfg.smsTemplate.replaceAll("{otp}", otp).replaceAll("{hospital}", cfg.facilityName));
  } catch (e) {
    session.status = "Failed";
    session.error = (e as Error).message;
    await session.save();
    return fail("The OTP could not be sent. Please try again later.");
  }
  await AbdmLinkSession.updateOne({ _id: session._id }, { $set: { references: requested, linkRefNumber, otpHash: otpHash(linkRefNumber, otp).toString("hex"), otpExpiresAt: expiresAt, attempts: 0, status: "OTP sent" } });
  await abdmCall(cfg, "/api/hiecm/user-initiated-linking/v3/link/care-context/on-init", {
    as: "hip", kind: "on-link-init", correlationId: transactionId,
    body: {
      transactionId,
      link: { referenceNumber: linkRefNumber, authenticationType: "DIRECT", meta: { communicationMedium: "MOBILE", communicationHint: `OTP sent to mobile ending ${mobile.slice(-4)}`, communicationExpiry: expiresAt.toISOString() } },
      response: { requestId },
    },
  }).catch(() => {});
}

/** Callback: /api/v3/hip/link/care-context/confirm */
export async function onLinkConfirm(cfg: AbdmRuntime, body: Body, requestId: string | null) {
  const c = obj(body.confirmation);
  const linkRef = s(c.linkRefNumber);
  const token = s(c.token);
  const session = linkRef ? await AbdmLinkSession.findOne({ linkRefNumber: linkRef }).select("+otpHash") : null;
  const reply = (payload: Obj) => abdmCall(cfg, "/api/hiecm/user-initiated-linking/v3/link/care-context/on-confirm", { as: "hip", kind: "on-link-confirm", correlationId: session?.transactionId, body: { ...payload, response: { requestId } } }).catch(() => {});

  if (!session || session.status !== "OTP sent" || !session.otpExpiresAt || session.otpExpiresAt < new Date()) return reply({ error: { code: "ABDM-1013", message: "The OTP has expired. Please start again." } });
  if ((session.attempts ?? 0) >= 5) return reply({ error: { code: "ABDM-1014", message: "Too many wrong OTPs. Please start again." } });
  const expected = Buffer.from(session.otpHash ?? "", "hex");
  const given = otpHash(linkRef, token);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) {
    await AbdmLinkSession.updateOne({ _id: session._id }, { $inc: { attempts: 1 } });
    return reply({ error: { code: "ABDM-1015", message: "The OTP is incorrect." } });
  }

  await AbdmCareContext.updateMany({ referenceNumber: { $in: session.references }, patient: session.patient }, { $set: { status: "Linked", linkedVia: "Patient", linkedAt: new Date() }, $unset: { error: 1 } });
  session.status = "Linked";
  await session.save();
  // Remember the ABHA on the patient when it is not linked anywhere yet.
  const patient = await patients().findById(session.patient).select("code fullName abhaNumber abhaAddress").lean<PatientDoc>();
  if (patient && !patient.abhaNumber && !patient.abhaAddress && session.abhaAddress && !(await patients().exists({ abhaAddress: session.abhaAddress }))) {
    await patients().updateOne({ _id: patient._id }, { $set: { abhaAddress: session.abhaAddress, ...(session.abhaNumber && !(await AbdmPatientLink.exists({ abhaNumber: session.abhaNumber })) ? { abhaNumber: session.abhaNumber } : {}) } });
  }
  const linked = await AbdmCareContext.find({ referenceNumber: { $in: session.references } }).lean();
  await reply({ patient: patient ? patientEntries(patient, linked) : [] });
}

/* ======================= consent & data transfer ======================= */

const date = (v: unknown) => (v && !Number.isNaN(Date.parse(String(v))) ? new Date(String(v)) : undefined);

/** Callback: /api/v3/consent/request/hip/notify */
export async function onHipConsentNotify(cfg: AbdmRuntime, body: Body, requestId: string | null) {
  const n = obj(body.notification);
  const detail = obj(n.consentDetail);
  const consentId = s(n.consentId) || s(detail.consentId);
  const status = s(n.status).toUpperCase() || "GRANTED";
  if (consentId) {
    const permission = obj(detail.permission);
    const range = obj(permission.dateRange);
    await AbdmHipConsent.findOneAndUpdate(
      { consentId },
      {
        $set: {
          status,
          ...(Object.keys(detail).length
            ? {
                abhaAddress: s(obj(detail.patient).id), hiuId: s(obj(detail.hiu).id), requesterName: s(obj(detail.requester).name), purpose: s(obj(detail.purpose).text),
                hiTypes: (Array.isArray(detail.hiTypes) ? detail.hiTypes : []).map(String),
                permission: { accessMode: s(permission.accessMode), from: date(range.from), to: date(range.to), dataEraseAt: date(permission.dataEraseAt), frequency: obj(permission.frequency) },
                careContexts: arr(detail.careContexts).map((c) => ({ patientReference: s(c.patientReference), careContextReference: s(c.careContextReference) })),
                signature: s(n.signature) || undefined,
              }
            : {}),
        },
      },
      { upsert: true }
    );
  }
  await abdmCall(cfg, "/api/hiecm/consent/v3/request/hip/on-notify", {
    as: "hip", kind: "hip-consent-on-notify", correlationId: consentId,
    body: { acknowledgement: { status: "ok", consentId }, response: { requestId } },
  }).catch(() => {});
}

/** Callback: /api/v3/hip/health-information/request */
export async function onHealthInfoRequest(cfg: AbdmRuntime, body: Body, requestId: string | null) {
  const transactionId = s(body.transactionId);
  const hi = obj(body.hiRequest);
  const consentId = s(obj(hi.consent).id);
  const range = obj(hi.dateRange);
  const keyMaterial = obj(hi.keyMaterial);
  const peer = { publicKey: s(obj(keyMaterial.dhPublicKey).keyValue), nonce: s(keyMaterial.nonce) };
  const dataPushUrl = s(hi.dataPushUrl);
  if (!transactionId || (await AbdmTransfer.exists({ transactionId }))) return;

  const consent = await AbdmHipConsent.findOne({ consentId }).lean();
  let problem: string | null = null;
  let peerFormat: ReturnType<typeof parsePeerKey>["format"] = "weierstrass";
  if (!consent || consent.status !== "GRANTED") problem = "Consent not found or not granted";
  else if (consent.permission?.dataEraseAt && consent.permission.dataEraseAt < new Date()) problem = "Consent has expired";
  else if (!/^https:\/\//i.test(dataPushUrl)) problem = "Invalid data push URL";
  else {
    try {
      peerFormat = parsePeerKey(peer.publicKey).format;
      if (Buffer.from(peer.nonce, "base64").length !== 32) throw new Error();
    } catch {
      problem = "Invalid key material";
    }
  }
  const from = date(range.from) ?? consent?.permission?.from ?? new Date(0);
  const to = date(range.to) ?? consent?.permission?.to ?? new Date();
  await AbdmTransfer.create({ transactionId, consentId, requestId, from, to, dataPushUrl, status: problem ? "Failed" : "Requested", error: problem ?? undefined });
  await abdmCall(cfg, "/api/hiecm/data-flow/v3/health-information/hip/on-request", {
    as: "hip", kind: "hip-hi-on-request", correlationId: transactionId,
    body: { hiRequest: { transactionId, sessionStatus: problem ? "ERRORED" : "ACKNOWLEDGED" }, ...(problem ? { error: { code: "ABDM-1092", message: problem } } : {}), response: { requestId } },
  }).catch(() => {});
  if (problem || !consent) return;

  const refs = consent.careContexts.map((c) => c.careContextReference).filter(Boolean) as string[];
  const allowed = new Set(consent.hiTypes ?? []);
  const ccs = await AbdmCareContext.find({ referenceNumber: { $in: refs } }).lean();
  const own = generateKeyMaterial(peerFormat);
  const entries: Obj[] = [];
  const statuses: { careContextReference: string; hiStatus: string; description: string }[] = [];
  for (const ref of refs) {
    const cc = ccs.find((c) => c.referenceNumber === ref);
    const inRange = cc && cc.recordDate >= from && cc.recordDate <= new Date(to.getTime() + 86400_000);
    if (!cc || (allowed.size && !allowed.has(cc.hiType)) || !inRange) {
      statuses.push({ careContextReference: ref, hiStatus: "ERRORED", description: !cc ? "Record not found" : "Outside the consented types or dates" });
      continue;
    }
    try {
      const bundle = await careContextBundle(cc, cfg);
      if (!bundle) throw new Error("Record not found");
      const json = JSON.stringify(bundle);
      entries.push({ content: encryptForPeer(json, own, peer), media: "application/fhir+json", checksum: md5(json), careContextReference: ref });
      statuses.push({ careContextReference: ref, hiStatus: "DELIVERED", description: "Delivered" });
    } catch (e) {
      statuses.push({ careContextReference: ref, hiStatus: "ERRORED", description: (e as Error).message.slice(0, 200) });
    }
  }

  let pushError: string | null = null;
  try {
    const res = await fetch(dataPushUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pageNumber: 1, pageCount: 1, transactionId, entries,
        keyMaterial: { cryptoAlg: "ECDH", curve: "Curve25519", dhPublicKey: { expiry: new Date(Date.now() + 86400_000).toISOString(), parameters: "Curve25519/32byte random key", keyValue: own.publicKey }, nonce: own.nonce },
      }),
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok) pushError = `HIU returned ${res.status}`;
  } catch {
    pushError = "Could not reach the HIU";
  }
  await logMessage({ direction: "out", kind: "hip-data-push", correlationId: transactionId, ok: !pushError, summary: `${entries.length} document(s)`, error: pushError ?? undefined });
  const finalStatuses = pushError ? statuses.map((x) => ({ ...x, hiStatus: "ERRORED", description: pushError! })) : statuses;
  await AbdmTransfer.updateOne({ transactionId }, { $set: { status: pushError || !entries.length ? "Failed" : "Transferred", entries: finalStatuses, error: pushError ?? (entries.length ? undefined : "No records to send"), transferredAt: new Date() } });
  await abdmCall(cfg, "/api/hiecm/data-flow/v3/health-information/notify", {
    as: "hip", kind: "hip-hi-notify", correlationId: transactionId,
    body: {
      notification: {
        consentId, transactionId, doneAt: new Date().toISOString(), notifier: { type: "HIP", id: cfg.facilityId },
        statusNotification: { sessionStatus: pushError || !entries.length ? "FAILED" : "TRANSFERRED", hipId: cfg.facilityId, statusResponses: finalStatuses },
      },
    },
  }).catch(() => {});
}

/* ======================= Scan & Share ======================= */

/** Callback: /api/v3/hip/patient/share */
export async function onProfileShare(cfg: AbdmRuntime, body: Body, requestId: string | null, req: Request) {
  const meta = obj(body.metaData);
  const profileWrap = obj(body.profile);
  const p = obj(profileWrap.patient);
  const address = obj(p.address);
  const mobile = lastDigits(p.phoneNumber ?? p.mobile ?? arr(p.identifiers).find((i) => s(i.type).toUpperCase() === "MOBILE")?.value);
  const yob = Number(p.yearOfBirth) || null;
  const dob = yob && p.monthOfBirth && p.dayOfBirth ? `${yob}-${String(p.monthOfBirth).padStart(2, "0")}-${String(p.dayOfBirth).padStart(2, "0")}` : null;
  const profile = {
    abhaNumber: formatAbhaNumber(p.abhaNumber ?? p.healthIdNumber),
    abhaAddress: s(p.abhaAddress) || s(p.healthId) || null,
    name: s(p.name) || null,
    gender: s(p.gender).slice(0, 1).toUpperCase() || null,
    dob: dob && !Number.isNaN(Date.parse(dob)) ? dob : null,
    yearOfBirth: yob,
    mobile: mobile.length === 10 ? mobile : null,
    address: s(address.line) || null,
    district: s(address.district) || null,
    state: s(address.state) || null,
    pincode: s(address.pincode) || null,
  };
  const shareDate = istDay();
  const context = s(meta.context) || s(profileWrap.hipCode) || null;

  // A second scan the same day keeps the token already issued.
  const already = profile.abhaNumber || profile.abhaAddress
    ? await AbdmShare.findOne({ shareDate, ...(profile.abhaNumber ? { "profile.abhaNumber": profile.abhaNumber } : { "profile.abhaAddress": profile.abhaAddress }) }).lean()
    : null;
  let tokenNumber = already?.tokenNumber;
  let status: "Needs review" | "Registered" | "Matched" = "Needs review";
  let patientId: Types.ObjectId | undefined = already?.patient ?? undefined;
  let note: string | undefined;

  if (!already) {
    tokenNumber = await nextSerial(`abdm_share:${shareDate}`);
    const existing = await patients().findOne({ $or: [...(profile.abhaNumber ? [{ abhaNumber: profile.abhaNumber }] : []), ...(profile.abhaAddress ? [{ abhaAddress: profile.abhaAddress }] : [])] }).select("_id").lean<{ _id: Types.ObjectId }>();
    if (existing) {
      patientId = existing._id;
      status = "Matched";
    } else {
      const registered = await registerFromShare(profile, req);
      if ("id" in registered) {
        patientId = registered.id;
        status = registered.matched ? "Matched" : "Registered";
      } else note = registered.note;
    }
  }

  const share = already
    ? await AbdmShare.findById(already._id)
    : await AbdmShare.create({ requestId: requestId ?? randomUUID(), hipId: s(meta.hipId) || s(profileWrap.hipCode) || cfg.facilityId, context: context ?? undefined, profile, patient: patientId, tokenNumber, shareDate, status, note });
  try {
    await abdmCall(cfg, "/api/hiecm/patient-share/v3/on-share", {
      as: "hip", kind: "share-on-share", correlationId: `Token ${tokenNumber}`,
      body: { acknowledgement: { abhaAddress: profile.abhaAddress, status: "SUCCESS", profile: { context, tokenNumber: String(tokenNumber), expiry: "1800" } }, response: { requestId } },
    });
    if (share) await AbdmShare.updateOne({ _id: share._id }, { $set: { acknowledged: true }, $unset: { ackError: 1 } });
  } catch (e) {
    if (share) await AbdmShare.updateOne({ _id: share._id }, { $set: { ackError: (e as Error).message } });
  }
}

/** Registers the patient when ABHA gave every required detail; a duplicate is matched instead. */
async function registerFromShare(profile: { abhaNumber: string | null; abhaAddress: string | null; name: string | null; gender: string | null; dob: string | null; yearOfBirth: number | null; mobile: string | null; address: string | null; district: string | null; state: string | null; pincode: string | null }, req: Request): Promise<{ id: Types.ObjectId; matched: boolean } | { note: string }> {
  const resource = MODULE_MAP.patients.resources[0];
  const address = [profile.address, profile.district, profile.state, profile.pincode].filter(Boolean).join(", ");
  const input = { fullName: profile.name, dateOfBirth: profile.dob, gender: profile.gender ? GENDER_FROM_ABHA[profile.gender] : null, mobile: profile.mobile, address, patientType: "OPD" };
  const { values, errors } = validateRecord(resource, input);
  if (Object.keys(errors).length) return { note: `Complete registration: ${Object.keys(errors).map((k) => resource.fields.find((f) => f.name === k)?.label.toLowerCase() ?? k).join(", ")} missing or invalid` };
  if (profile.abhaNumber && (await AbdmPatientLink.exists({ abhaNumber: profile.abhaNumber }))) return { note: "This ABHA is linked to another patient" };

  const dup = await patients().findOne({ fullName: new RegExp(`^${escapeRegex(String(values.fullName))}$`, "i"), dateOfBirth: values.dateOfBirth, mobile: values.mobile }).select("_id abhaNumber").lean<{ _id: Types.ObjectId; abhaNumber?: string }>();
  let id: Types.ObjectId;
  let code: string;
  if (dup) {
    if (dup.abhaNumber) return { note: "A patient with these details already has another ABHA" };
    id = dup._id;
    code = "";
  } else {
    code = await nextCode(resource.codePrefix!);
    const created = await patients().create({ ...values, code });
    id = created._id as Types.ObjectId;
  }
  await patients().updateOne({ _id: id }, { $set: { ...(profile.abhaNumber ? { abhaNumber: profile.abhaNumber } : {}), ...(profile.abhaAddress ? { abhaAddress: profile.abhaAddress } : {}) } });
  if (profile.abhaNumber) {
    await AbdmPatientLink.updateOne(
      { patient: id },
      { $set: { abhaNumber: profile.abhaNumber, abhaAddress: profile.abhaAddress ?? undefined, name: profile.name ?? undefined, gender: profile.gender ?? undefined, yearOfBirth: profile.yearOfBirth ?? undefined, mobile: profile.mobile ?? undefined, verifiedVia: "Scan & Share" } },
      { upsert: true }
    );
  }
  if (!dup) {
    await logActivity({ req, user: null, actorEmail: "ABDM Scan & Share", action: "create", module: "patients", resource: "patients", entityId: String(id), entityLabel: `${code} · ${values.fullName}`, summary: `Registered patient ${code} from ABDM Scan & Share (ABHA ${profile.abhaNumber ?? profile.abhaAddress})` });
  }
  return { id, matched: !!dup };
}

/* ======================= other HIP actions ======================= */

/** Ask ABDM to SMS the patient a link to find and link their records here in the ABHA app. */
export async function sendLinkSms(cfg: AbdmRuntime, mobile: string) {
  await abdmCall(cfg, "/api/hiecm/hip/v3/link/patient/links/sms/notify2", {
    as: "hip", kind: "sms-notify", correlationId: `******${mobile.slice(-4)}`,
    body: { notification: { phoneNo: `+91-${mobile}`, hip: { name: cfg.facilityName, id: cfg.facilityId } } },
  });
}
