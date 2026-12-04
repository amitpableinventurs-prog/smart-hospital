import "server-only";
import { randomUUID } from "node:crypto";
import { Types } from "mongoose";
import { ApiError } from "../api";
import { logActivity } from "../audit";
import type { SessionUser } from "../session";
import { isObjectId } from "../validation";
import { requireConfig, type AbdmRuntime } from "./config";
import { decryptFromPeer, generateKeyMaterial } from "./crypto";
import { abdmCall, abdmErrorMessage, logMessage } from "./gateway";
import { responseRequestId } from "./hip";
import { CONSENT_PURPOSES } from "./shared";
import { AbdmConsentRequest, AbdmHealthRecord, HI_TYPES } from "@/models/abdm";
import { nextCode } from "@/models/Counter";
import { getRecordModel } from "@/models/records";

/**
 * Milestone 3: the hospital as a Health Information User (HIU).
 * consent request → patient approves in the ABHA app → notify (artefact ids)
 * → fetch each artefact → health information request with our ECDH key
 * → the HIP pushes encrypted FHIR documents to our bridge → decrypt, store
 * until the consent's erase date, and tell ABDM they arrived.
 */

type Body = Record<string, unknown>;
type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});
const arr = (v: unknown): Obj[] => (Array.isArray(v) ? v.filter((x) => x && typeof x === "object") : []) as Obj[];
const s = (v: unknown) => (typeof v === "string" ? v.trim() : v == null ? "" : String(v));
const date = (v: unknown) => (v && !Number.isNaN(Date.parse(String(v))) ? new Date(String(v)) : undefined);

const STATUS: Record<string, string> = { REQUESTED: "Requested", GRANTED: "Granted", DENIED: "Denied", EXPIRED: "Expired", REVOKED: "Revoked" };
const dataPushUrl = (cfg: AbdmRuntime) => `${cfg.bridgeUrl}/api/v3/hiu/health-information/transfer`;

/* ======================= create / refresh ======================= */

export async function createConsentRequest(user: SessionUser, req: Request, body: Body) {
  const cfg = await requireConfig();
  if (!/^https:\/\//i.test(cfg.bridgeUrl)) throw new ApiError(409, "Set the public HTTPS bridge URL in ABDM settings first: records are delivered there.");
  const errors: Record<string, string> = {};

  let patient: Types.ObjectId | undefined;
  let abhaAddress = s(body.abhaAddress).toLowerCase();
  if (isObjectId(body.patient)) {
    const p = await getRecordModel("patients", "patients")!.findById(body.patient).select("abhaAddress").lean<{ _id: Types.ObjectId; abhaAddress?: string }>();
    if (!p) errors.patient = "Patient not found";
    else {
      patient = p._id;
      if (!abhaAddress) abhaAddress = p.abhaAddress ?? "";
    }
  }
  if (!/^[a-z0-9._]+@[a-z]+$/.test(abhaAddress)) errors.abhaAddress = `Enter the patient's ABHA address, e.g. name@${cfg.cmId}`;

  const purpose = CONSENT_PURPOSES.find((p) => p.code === body.purpose);
  if (!purpose) errors.purpose = "Choose a purpose";
  const hiTypes = (Array.isArray(body.hiTypes) ? body.hiTypes : []).map(String).filter((t) => (HI_TYPES as readonly string[]).includes(t));
  if (!hiTypes.length) errors.hiTypes = "Choose at least one record type";

  const now = new Date();
  const from = date(body.from);
  const to = date(body.to);
  if (!from) errors.from = "Enter the start date";
  if (!to) errors.to = "Enter the end date";
  else if (to > now) errors.to = "Cannot be in the future";
  if (from && to && from > to) errors.from = "Must be before the end date";
  const eraseAt = date(body.dataEraseAt);
  if (!eraseAt || eraseAt <= now) errors.dataEraseAt = "Choose a date after today";
  else if (eraseAt.getTime() - now.getTime() > 366 * 86400_000) errors.dataEraseAt = "At most one year from today";

  let requesterName = "";
  let requesterId = "";
  if (!isObjectId(body.doctor)) errors.doctor = "Choose the requesting doctor";
  else {
    const d = await getRecordModel("doctors", "doctors")!.findById(body.doctor).select("fullName registrationNo hprId").lean<{ fullName: string; registrationNo?: string; hprId?: string }>();
    if (!d) errors.doctor = "Doctor not found";
    else {
      requesterName = d.fullName;
      requesterId = d.hprId || d.registrationNo || "";
      if (!requesterId) errors.doctor = "Add the doctor's HPR ID or registration number first";
    }
  }
  if (Object.keys(errors).length) throw new ApiError(422, "Please correct the highlighted fields", errors);

  const requestId = randomUUID();
  const doc = await AbdmConsentRequest.create({
    code: await nextCode("CNS"), requestId, patient, abhaAddress, purposeCode: purpose!.code, purposeText: purpose!.text, hiTypes,
    from: from!, to: to!, dataEraseAt: eraseAt!, requesterName, requesterId, status: "Sending", createdBy: user.id, createdByName: user.name,
  });
  try {
    await abdmCall(cfg, "/api/hiecm/consent/v3/request/init", {
      as: "hiu", kind: "consent-init", requestId, correlationId: doc.code,
      body: {
        consent: {
          purpose: { text: purpose!.text, code: purpose!.code, refUri: "http://terminology.hl7.org/ValueSet/v3-PurposeOfUse" },
          patient: { id: abhaAddress },
          hiu: { id: cfg.hiuId },
          requester: { name: requesterName, identifier: { type: "REGNO", value: requesterId, system: "https://www.mciindia.org" } },
          hiTypes,
          permission: { accessMode: "VIEW", dateRange: { from: from!.toISOString(), to: to!.toISOString() }, dataEraseAt: eraseAt!.toISOString(), frequency: { unit: "HOUR", value: 1, repeats: 0 } },
        },
      },
    });
    await AbdmConsentRequest.updateOne({ _id: doc._id, status: "Sending" }, { $set: { status: "Requested" } });
  } catch (e) {
    await AbdmConsentRequest.updateOne({ _id: doc._id }, { $set: { status: "Failed", error: (e as Error).message } });
    throw e;
  }
  await logActivity({ req, user, action: "create", module: "abdm", resource: "consent_requests", entityId: String(doc._id), entityLabel: doc.code, summary: `Requested health records of ${abhaAddress} (${hiTypes.join(", ")}) – ${doc.code}` });
  return { id: String(doc._id), code: doc.code };
}

export async function refreshConsentRequest(id: string, action: unknown) {
  const cfg = await requireConfig();
  const cr = await AbdmConsentRequest.findById(id);
  if (!cr) throw new ApiError(404, "Consent request not found");
  if (action === "status") {
    if (!cr.consentRequestId) throw new ApiError(409, "ABDM has not acknowledged this request yet.");
    const requestId = randomUUID();
    cr.statusRequestId = requestId;
    await cr.save();
    await abdmCall(cfg, "/api/hiecm/consent/v3/request/status", { as: "hiu", kind: "consent-status", requestId, correlationId: cr.code, body: { consentRequestId: cr.consentRequestId } });
    return { message: "Asked ABDM for the latest status" };
  }
  if (action === "fetch") {
    const granted = cr.artefacts.filter((a) => a.status !== "REVOKED" && a.status !== "EXPIRED");
    if (cr.status !== "Granted" || !granted.length) throw new ApiError(409, "Records can be fetched once the patient grants consent.");
    for (const a of granted) {
      if (!a.fetchedAt) await fetchArtefact(cfg, cr._id, a.consentId);
      else await requestHealthInfo(cfg, cr._id, a.consentId);
    }
    return { message: `Requested records for ${granted.length} consent artefact(s)` };
  }
  throw new ApiError(400, "Unknown action");
}

async function fetchArtefact(cfg: AbdmRuntime, crId: Types.ObjectId, consentId: string) {
  const requestId = randomUUID();
  await AbdmConsentRequest.updateOne({ _id: crId, "artefacts.consentId": consentId }, { $set: { "artefacts.$.fetchRequestId": requestId } });
  await abdmCall(cfg, "/api/hiecm/consent/v3/fetch", { as: "hiu", kind: "consent-fetch", requestId, correlationId: consentId, body: { consentId } }).catch(async (e) => {
    await AbdmConsentRequest.updateOne({ _id: crId, "artefacts.consentId": consentId }, { $set: { "artefacts.$.error": (e as Error).message } });
  });
}

async function requestHealthInfo(cfg: AbdmRuntime, crId: Types.ObjectId, consentId: string) {
  const cr = await AbdmConsentRequest.findById(crId).lean();
  const a = cr?.artefacts.find((x) => x.consentId === consentId);
  if (!cr || !a) return;
  const km = generateKeyMaterial("weierstrass");
  const requestId = randomUUID();
  await AbdmConsentRequest.updateOne(
    { _id: crId, "artefacts.consentId": consentId },
    { $set: { "artefacts.$.hiRequestId": requestId, "artefacts.$.privateKey": km.privateKey, "artefacts.$.publicKey": km.publicKey, "artefacts.$.nonce": km.nonce, "artefacts.$.dataStatus": "Requested" }, $unset: { "artefacts.$.transactionId": 1, "artefacts.$.error": 1 } }
  );
  const from = a.permission?.from ?? cr.from;
  const to = a.permission?.to ?? cr.to;
  await abdmCall(cfg, "/api/hiecm/data-flow/v3/health-information/request", {
    as: "hiu", kind: "hi-request", requestId, correlationId: cr.code,
    body: {
      hiRequest: {
        consent: { id: consentId },
        dateRange: { from: new Date(from).toISOString(), to: new Date(to).toISOString() },
        dataPushUrl: dataPushUrl(cfg),
        keyMaterial: { cryptoAlg: "ECDH", curve: "Curve25519", dhPublicKey: { expiry: new Date(Date.now() + 2 * 86400_000).toISOString(), parameters: "Curve25519/32byte random key", keyValue: km.publicKey }, nonce: km.nonce },
      },
    },
  }).catch(async (e) => {
    await AbdmConsentRequest.updateOne({ _id: crId, "artefacts.consentId": consentId }, { $set: { "artefacts.$.dataStatus": "Failed", "artefacts.$.error": (e as Error).message } });
  });
}

/* ======================= callbacks ======================= */

/** /api/v3/hiu/consent/request/on-init */
export async function onConsentInit(_cfg: AbdmRuntime, body: Body) {
  const requestId = responseRequestId(body);
  if (!requestId) return;
  const id = s(obj(body.consentRequest).id);
  await AbdmConsentRequest.updateOne(
    { requestId },
    body.error || !id ? { $set: { status: "Failed", error: abdmErrorMessage(body.error) ?? "ABDM did not accept the request" } } : { $set: { consentRequestId: id, status: "Requested" }, $unset: { error: 1 } }
  );
}

/** /api/v3/hiu/consent/request/on-status */
export async function onConsentStatus(cfg: AbdmRuntime, body: Body) {
  const c = obj(body.consentRequest);
  const cr = await AbdmConsentRequest.findOne({ $or: [{ statusRequestId: responseRequestId(body) }, ...(s(c.id) ? [{ consentRequestId: s(c.id) }] : [])] });
  if (!cr) return;
  if (body.error) {
    cr.error = abdmErrorMessage(body.error) ?? undefined;
    await cr.save();
    return;
  }
  await applyStatus(cfg, cr, s(c.status), arr(c.consentArtefacts).map((a) => s(a.id)));
}

/** /api/v3/hiu/consent/request/notify */
export async function onConsentNotify(cfg: AbdmRuntime, body: Body, requestId: string | null) {
  const n = obj(body.notification);
  const ids = arr(n.consentArtefacts).map((a) => s(a.id)).filter(Boolean);
  const cr = await AbdmConsentRequest.findOne({ consentRequestId: s(n.consentRequestId) });
  await abdmCall(cfg, "/api/hiecm/consent/v3/request/hiu/on-notify", {
    as: "hiu", kind: "hiu-consent-on-notify", correlationId: cr?.code,
    body: { acknowledgement: ids.map((consentId) => ({ status: "OK", consentId })), response: { requestId } },
  }).catch(() => {});
  if (cr) await applyStatus(cfg, cr, s(n.status), ids, s(n.reason) || undefined);
}

type CrDoc = NonNullable<Awaited<ReturnType<typeof AbdmConsentRequest.findOne>>>;

async function applyStatus(cfg: AbdmRuntime, cr: CrDoc, rawStatus: string, artefactIds: string[], reason?: string) {
  const status = rawStatus.toUpperCase();
  if (STATUS[status]) cr.status = STATUS[status] as CrDoc["status"];
  if (reason) cr.error = reason;
  for (const id of artefactIds) {
    const a = cr.artefacts.find((x) => x.consentId === id);
    if (a) a.status = status;
    else cr.artefacts.push({ consentId: id, status });
  }
  await cr.save();
  if (status === "REVOKED" || status === "EXPIRED" || status === "DENIED") {
    // Records received under a withdrawn consent must not be kept.
    const ids = artefactIds.length ? artefactIds : cr.artefacts.map((a) => a.consentId);
    await AbdmHealthRecord.deleteMany({ consentRequest: cr._id, consentId: { $in: ids } });
    return;
  }
  if (status === "GRANTED") {
    for (const id of artefactIds) {
      const a = cr.artefacts.find((x) => x.consentId === id);
      if (a && !a.fetchedAt && !a.fetchRequestId) await fetchArtefact(cfg, cr._id, id);
    }
  }
}

/** /api/v3/hiu/consent/on-fetch */
export async function onConsentFetch(cfg: AbdmRuntime, body: Body) {
  const requestId = responseRequestId(body);
  const consent = obj(body.consent);
  const detail = obj(consent.consentDetail);
  const consentId = s(detail.consentId);
  const cr = await AbdmConsentRequest.findOne({ $or: [...(requestId ? [{ "artefacts.fetchRequestId": requestId }] : []), ...(consentId ? [{ "artefacts.consentId": consentId }] : [])] });
  if (!cr) return;
  const a = cr.artefacts.find((x) => (requestId && x.fetchRequestId === requestId) || x.consentId === consentId);
  if (!a) return;
  if (body.error) {
    a.error = abdmErrorMessage(body.error) ?? "Could not fetch the consent artefact";
    await cr.save();
    return;
  }
  const permission = obj(detail.permission);
  const range = obj(permission.dateRange);
  a.status = s(consent.status).toUpperCase() || a.status;
  a.hipId = s(obj(detail.hip).id) || undefined;
  a.hiTypes = (Array.isArray(detail.hiTypes) ? detail.hiTypes : []).map(String);
  a.permission = { accessMode: s(permission.accessMode), from: date(range.from), to: date(range.to), dataEraseAt: date(permission.dataEraseAt), frequency: obj(permission.frequency) };
  a.set("careContexts", arr(detail.careContexts).map((c) => ({ patientReference: s(c.patientReference), careContextReference: s(c.careContextReference) })));
  a.fetchedAt = new Date();
  a.error = undefined;
  await cr.save();
  if (a.status === "GRANTED") await requestHealthInfo(cfg, cr._id, a.consentId);
}

/** /api/v3/hiu/health-information/on-request */
export async function onHiRequest(_cfg: AbdmRuntime, body: Body) {
  const requestId = responseRequestId(body);
  if (!requestId) return;
  const hi = obj(body.hiRequest);
  await AbdmConsentRequest.updateOne(
    { "artefacts.hiRequestId": requestId },
    body.error || !s(hi.transactionId)
      ? { $set: { "artefacts.$.dataStatus": "Failed", "artefacts.$.error": abdmErrorMessage(body.error) ?? "ABDM refused the data request" } }
      : { $set: { "artefacts.$.transactionId": s(hi.transactionId) } }
  );
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** HIP → our dataPushUrl (/api/v3/hiu/health-information/transfer). Not from the gateway: trusted by transaction ID. */
export async function onDataPush(cfg: AbdmRuntime, body: Body) {
  const transactionId = s(body.transactionId);
  if (!transactionId) return;
  // The data can overtake the on-request callback that tells us the transaction ID.
  let cr = null;
  for (let i = 0; i < 6 && !cr; i++) {
    cr = await AbdmConsentRequest.findOne({ "artefacts.transactionId": transactionId }).select("+artefacts.privateKey");
    if (!cr) await pause(5_000);
  }
  if (!cr) {
    await logMessage({ direction: "in", kind: "hiu-data-unmatched", correlationId: transactionId, ok: false, error: "No data request has this transaction ID" });
    return;
  }
  const a = cr.artefacts.find((x) => x.transactionId === transactionId)!;
  const km = obj(body.keyMaterial);
  const peer = { publicKey: s(obj(km.dhPublicKey).keyValue), nonce: s(km.nonce) };
  const eraseAt = a.permission?.dataEraseAt ?? cr.dataEraseAt;
  const results: { careContextReference: string; hiStatus: string; description: string }[] = [];

  for (const e of arr(body.entries)) {
    const ref = s(e.careContextReference);
    let bundle: string | undefined;
    let error: string | undefined;
    let title: string | undefined;
    let recordDate: Date | undefined;
    try {
      if (!e.content) throw new Error(e.link ? "Linked (non-inline) content is not supported" : "Entry has no content");
      bundle = decryptFromPeer(s(e.content), { privateKey: a.privateKey!, nonce: a.nonce! }, peer);
      const parsed = JSON.parse(bundle) as { entry?: { resource?: Obj }[]; timestamp?: string };
      const composition = parsed.entry?.find((x) => x.resource?.resourceType === "Composition")?.resource;
      title = s(composition?.title) || undefined;
      recordDate = date(composition?.date) ?? date(parsed.timestamp);
    } catch (err) {
      error = err instanceof SyntaxError ? "Not valid FHIR JSON" : (err as Error).message.slice(0, 200) || "Could not decrypt";
      bundle = undefined;
    }
    await AbdmHealthRecord.create({ consentRequest: cr._id, consentId: a.consentId, transactionId, hipId: a.hipId, careContextReference: ref, title, recordDate, bundle, error, eraseAt });
    results.push({ careContextReference: ref, hiStatus: error ? "ERRORED" : "OK", description: error ?? "Received" });
  }

  const last = Number(body.pageNumber ?? 1) >= Number(body.pageCount ?? 1);
  const anyOk = results.some((r) => r.hiStatus === "OK");
  await AbdmConsentRequest.updateOne({ _id: cr._id, "artefacts.consentId": a.consentId }, { $set: { "artefacts.$.dataStatus": last ? (anyOk || !results.length ? "Received" : "Failed") : "Receiving" } });
  if (!last) return;
  await abdmCall(cfg, "/api/hiecm/data-flow/v3/health-information/notify", {
    as: "hiu", kind: "hiu-hi-notify", correlationId: cr.code,
    body: {
      notification: {
        consentId: a.consentId, transactionId, doneAt: new Date().toISOString(), notifier: { type: "HIU", id: cfg.hiuId },
        statusNotification: { sessionStatus: anyOk || !results.length ? "TRANSFERRED" : "FAILED", hipId: a.hipId, statusResponses: results },
      },
    },
  }).catch(() => {});
}

/* ======================= reading ======================= */

export async function consentRequestDetail(user: SessionUser, req: Request, id: string) {
  if (!isObjectId(id)) throw new ApiError(404, "Consent request not found");
  const cr = await AbdmConsentRequest.findById(id).populate({ path: "patient", select: "code fullName" }).lean();
  if (!cr) throw new ApiError(404, "Consent request not found");
  const records = await AbdmHealthRecord.find({ consentRequest: cr._id, eraseAt: { $gt: new Date() } }).sort({ recordDate: -1, createdAt: -1 }).lean();
  // Records received from other facilities are patient data: log every view.
  if (records.length) {
    await logActivity({ req, user, action: "view", module: "abdm", resource: "consent_requests", entityId: id, entityLabel: cr.code, summary: `Viewed ${records.length} record(s) received under ${cr.code} (${cr.abhaAddress})` });
  }
  const patient = cr.patient as unknown as { _id: Types.ObjectId; code: string; fullName: string } | null;
  return {
    ...serializeRequest(cr),
    patient: patient ? { id: String(patient._id), code: patient.code, name: patient.fullName } : null,
    artefacts: cr.artefacts.map((a) => ({
      consentId: a.consentId, status: a.status ?? null, hipId: a.hipId ?? null, hiTypes: a.hiTypes ?? [], careContexts: a.careContexts?.length ?? 0,
      from: a.permission?.from?.toISOString() ?? null, to: a.permission?.to?.toISOString() ?? null, dataEraseAt: a.permission?.dataEraseAt?.toISOString() ?? null,
      dataStatus: a.dataStatus, error: a.error ?? null,
    })),
    records: records.map((r) => ({
      id: String(r._id), hipId: r.hipId ?? null, careContextReference: r.careContextReference ?? null, title: r.title ?? null, recordDate: r.recordDate?.toISOString() ?? null,
      receivedAt: r.createdAt?.toISOString() ?? null, eraseAt: r.eraseAt.toISOString(), error: r.error ?? null, bundle: r.bundle ? JSON.parse(r.bundle) : null,
    })),
  };
}

type CrLean = { _id: Types.ObjectId; code: string; abhaAddress: string; purposeText: string; hiTypes?: string[]; from: Date; to: Date; dataEraseAt: Date; requesterName?: string | null; status: string; error?: string | null; createdAt?: Date; createdByName?: string | null; consentRequestId?: string | null; artefacts: { dataStatus?: string | null }[] };

export function serializeRequest(cr: CrLean) {
  return {
    id: String(cr._id), code: cr.code, abhaAddress: cr.abhaAddress, purpose: cr.purposeText, hiTypes: cr.hiTypes ?? [],
    from: cr.from.toISOString(), to: cr.to.toISOString(), dataEraseAt: cr.dataEraseAt.toISOString(), requesterName: cr.requesterName ?? null,
    status: cr.status, error: cr.error ?? null, createdAt: cr.createdAt?.toISOString() ?? null, createdByName: cr.createdByName ?? null,
    consentRequestId: cr.consentRequestId ?? null, artefactCount: cr.artefacts.length, received: cr.artefacts.filter((a) => a.dataStatus === "Received").length,
  };
}
