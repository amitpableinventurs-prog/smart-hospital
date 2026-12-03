import "server-only";
import { Types } from "mongoose";
import { ApiError, pagination, parsePaging } from "../api";
import { logActivity } from "../audit";
import type { SessionUser } from "../session";
import { isObjectId } from "../validation";
import { clearConfigCache, ENVIRONMENTS, requireConfig, savedConfig, sealClientSecret, sealSmsUrl, settingsView, type AbdmEnvironment, type AbdmRuntime } from "./config";
import { AbdmError, abdmCall, sessionToken } from "./gateway";
import { linkPatientRecords, scheduleLinking, sendLinkSms } from "./hip";
import { serializeRequest } from "./hiu";
import { checkCallbackUrl, formatAbhaNumber } from "./shared";
import { AbdmCareContext, AbdmConfig, AbdmConsentRequest, AbdmHipConsent, AbdmMessage, AbdmPatientLink, AbdmShare, AbdmTransfer, CONSENT_REQUEST_STATUSES } from "@/models/abdm";
import { getRecordModel } from "@/models/records";

/** Settings, desk actions and read views behind /api/abdm/*. */

type Body = Record<string, unknown>;
const patients = () => getRecordModel("patients", "patients")!;
const iso = (d: Date | null | undefined) => (d ? new Date(d).toISOString() : null);
const text = (v: unknown, max = 200) => (typeof v === "string" ? v.trim().slice(0, max) : "");

/* ======================= settings (super admin) ======================= */

export async function saveSettings(user: SessionUser, req: Request, body: Body) {
  const doc = (await AbdmConfig.findById("abdm").select("+clientSecretEnc +smsUrlEnc")) ?? new AbdmConfig({ _id: "abdm" });
  const errors: Record<string, string> = {};

  const environment = String(body.environment ?? doc.environment ?? "sandbox") as AbdmEnvironment;
  if (!ENVIRONMENTS[environment]) errors.environment = "Choose sandbox or production";
  const clientId = text(body.clientId, 100);
  if (!clientId) errors.clientId = "Enter the client ID ABDM issued for this facility";
  const clientSecret = text(body.clientSecret, 200);
  if (!clientSecret && (!doc.clientSecretEnc || clientId !== doc.clientId)) errors.clientSecret = "Enter the client secret for this client ID";
  const facilityId = text(body.facilityId, 40);
  if (!/^[A-Za-z0-9_-]{3,40}$/.test(facilityId)) errors.facilityId = "Enter the HFR facility ID (HIP ID), e.g. IN2710000123";
  const facilityName = text(body.facilityName, 120);
  if (!facilityName) errors.facilityName = "Enter the facility name as registered on HFR";
  const hiuId = text(body.hiuId, 40);
  if (hiuId && !/^[A-Za-z0-9_-]{3,40}$/.test(hiuId)) errors.hiuId = "Letters, digits, - and _ only";
  // The callback URL ABDM calls back on: the same rules the ABDM sandbox portal applies.
  const callback = checkCallbackUrl(text(body.bridgeUrl, 300));
  if (callback.error) errors.bridgeUrl = callback.error;
  const bridgeUrl = callback.url;
  const smsUrl = text(body.smsUrl, 1000);
  if (smsUrl) {
    if (!/^https?:\/\//i.test(smsUrl) || !smsUrl.includes("{mobile}") || !smsUrl.includes("{message}")) errors.smsUrl = "A full http(s) address containing {mobile} and {message}";
  }
  const smsTemplate = text(body.smsTemplate, 300);
  if (smsTemplate && !smsTemplate.includes("{otp}")) errors.smsTemplate = "The message must contain {otp}";
  const enabled = body.enabled === true;
  if (Object.keys(errors).length) throw new ApiError(422, "Please correct the highlighted fields", errors);

  const changedCredentials = environment !== doc.environment || clientId !== doc.clientId || !!clientSecret;
  doc.environment = environment;
  doc.clientId = clientId;
  if (clientSecret) {
    doc.clientSecretEnc = sealClientSecret(clientSecret);
    doc.secretLast4 = clientSecret.slice(-4);
  }
  doc.facilityId = facilityId;
  doc.facilityName = facilityName;
  doc.hiuId = hiuId || undefined;
  const bridgeChanged = (doc.bridgeUrl ?? "") !== bridgeUrl;
  doc.bridgeUrl = bridgeUrl || undefined;
  if (bridgeChanged || changedCredentials) doc.bridgeRegisteredAt = undefined;
  if (smsUrl) doc.smsUrlEnc = sealSmsUrl(smsUrl);
  else if (body.removeSms === true) doc.smsUrlEnc = undefined;
  doc.smsTemplate = smsTemplate || undefined;
  if (typeof body.verifyCallbacks === "boolean") doc.verifyCallbacks = body.verifyCallbacks;
  if (typeof body.autoLink === "boolean") doc.autoLink = body.autoLink;
  if (changedCredentials) doc.verifiedAt = undefined;
  doc.enabled = enabled;
  doc.updatedByName = user.name;
  await doc.save();
  clearConfigCache();
  if (changedCredentials) globalThis.__abdmToken = undefined;

  await logActivity({
    req, user, action: "update", module: "system", resource: "abdm_settings", entityId: "abdm", entityLabel: facilityId,
    summary: `Updated ABDM settings (${environment}, facility ${facilityId}${clientSecret ? ", new client secret" : ""}${smsUrl ? ", new SMS gateway" : ""}, ${enabled ? "enabled" : "disabled"})`,
  });
  return settingsView();
}

async function configForAdmin(): Promise<AbdmRuntime> {
  const cfg = await savedConfig();
  if (!cfg) throw new ApiError(409, "Save the client ID, client secret and facility ID first.");
  return cfg;
}

export async function settingsAction(user: SessionUser, req: Request, action: string) {
  const cfg = await configForAdmin();
  if (action === "test") {
    await sessionToken(cfg, true);
    await AbdmConfig.updateOne({ _id: "abdm" }, { $set: { verifiedAt: new Date() } });
    return { message: `Connected to the ABDM ${cfg.environment} gateway`, settings: await settingsView() };
  }
  if (action === "bridge") {
    if (!cfg.bridgeUrl) throw new ApiError(409, "Save the public HTTPS callback (bridge) URL first.");
    const callback = checkCallbackUrl(cfg.bridgeUrl);
    if (callback.error) throw new ApiError(409, `The saved callback URL is not accepted by ABDM: ${callback.error}. Correct it and save.`);
    await abdmCall(cfg, "/api/hiecm/gateway/v3/bridge/url", { method: "PATCH", kind: "bridge-url", body: { url: cfg.bridgeUrl } });
    await AbdmConfig.updateOne({ _id: "abdm" }, { $set: { bridgeRegisteredAt: new Date(), verifiedAt: new Date() } });
    await logActivity({ req, user, action: "update", module: "system", resource: "abdm_settings", entityId: "abdm", entityLabel: cfg.facilityId, summary: `Registered ABDM bridge URL ${cfg.bridgeUrl}` });
    return { message: "ABDM will now send callbacks to the bridge URL", settings: await settingsView() };
  }
  if (action === "services") {
    // Which HIP / HIU services are linked to this bridge (done on the HFR / facility portal).
    // With nothing linked yet the sandbox answers 400 {"error":{"code":"ABDM-1001","message":"No data found"}}.
    const data = await abdmCall<unknown>(cfg, "/api/hiecm/gateway/v3/bridge-services", { kind: "bridge-services" }).then(
      (r) => r.data,
      (err) => {
        if (err instanceof AbdmError && err.code === "ABDM-1001") return [];
        throw err;
      },
    );
    const list = (Array.isArray(data) ? data : Array.isArray((data as { services?: unknown })?.services) ? (data as { services: unknown[] }).services : []) as Record<string, unknown>[];
    const services = list.map((s) => ({
      id: String(s.id ?? ""), name: String(s.name ?? ""), active: s.active !== false,
      types: (Array.isArray(s.types) ? s.types : []).map(String),
    }));
    const facility = services.find((s) => s.id === cfg.facilityId);
    return {
      services,
      message: facility
        ? `${facility.id} is linked to this bridge${facility.types.length ? ` as ${facility.types.join(" + ")}` : ""}`
        : `${cfg.facilityId} is not linked to this bridge yet. Link it on the facility portal (${ENVIRONMENTS[cfg.environment].facilityPortal}).`,
    };
  }
  throw new ApiError(400, "Unknown action");
}

/* ======================= status for the UI ======================= */

export async function publicStatus() {
  const doc = await AbdmConfig.findById("abdm").select("enabled environment facilityName facilityId clientId bridgeUrl").lean();
  const enabled = !!(doc?.enabled && doc.clientId && doc.facilityId);
  const env = ENVIRONMENTS[(doc?.environment as AbdmEnvironment) ?? "sandbox"] ?? ENVIRONMENTS.sandbox;
  return { enabled, environment: doc?.environment ?? "sandbox", cmId: env.cmId, facilityName: doc?.facilityName ?? null, hiuReady: enabled && /^https:\/\//.test(doc?.bridgeUrl ?? "") };
}

/* ======================= patient ABDM card ======================= */

export async function patientSummary(patientId: string) {
  if (!isObjectId(patientId)) throw new ApiError(404, "Patient not found");
  const link = await AbdmPatientLink.findOne({ patient: patientId }).lean();
  const contexts = await AbdmCareContext.find({ patient: patientId }).sort({ recordDate: -1 }).limit(100).lean();
  const counts = { Pending: 0, Linking: 0, Linked: 0, Failed: 0 } as Record<string, number>;
  for (const c of contexts) counts[c.status ?? "Pending"]++;
  return {
    link: link
      ? {
          abhaNumber: link.abhaNumber ?? null, abhaAddress: link.abhaAddress ?? null, name: link.name ?? null, verifiedVia: link.verifiedVia ?? null,
          linkedByName: link.linkedByName ?? null, linkedAt: iso(link.createdAt), linkTokenValid: !!(link.linkTokenExpiresAt && link.linkTokenExpiresAt > new Date()), tokenError: link.tokenError ?? null,
        }
      : null,
    counts,
    careContexts: contexts.map((c) => ({
      id: String(c._id), referenceNumber: c.referenceNumber, display: c.display, hiType: c.hiType, recordDate: iso(c.recordDate),
      status: c.status ?? "Pending", linkedVia: c.linkedVia ?? null, linkedAt: iso(c.linkedAt), error: c.error ?? null,
    })),
  };
}

export async function patientAction(user: SessionUser, req: Request, patientId: string, action: unknown) {
  if (!isObjectId(patientId)) throw new ApiError(404, "Patient not found");
  const p = await patients().findById(patientId).select("code fullName mobile abhaNumber").lean<{ _id: Types.ObjectId; code: string; fullName: string; mobile?: string; abhaNumber?: string }>();
  if (!p) throw new ApiError(404, "Patient not found");
  if (action === "sync") {
    await requireConfig();
    const r = await linkPatientRecords(patientId, { manual: true, retryFailed: true });
    const messages: Record<string, string> = {
      "no-abha": "Link the patient's ABHA first.",
      "up-to-date": "All records are already linked.",
      sent: `Sent ${r.count} record(s) to ABDM for linking.`,
      "token-requested": `Asked ABDM for a linking token; ${r.count} record(s) will be linked when it arrives.`,
      "not-configured": "ABDM is not set up.",
      "auto-link-off": "",
    };
    return { status: r.status, message: messages[r.status] };
  }
  if (action === "sms") {
    const cfg = await requireConfig();
    const mobile = String(p.mobile ?? "").replace(/\D/g, "").slice(-10);
    if (mobile.length !== 10) throw new ApiError(409, "The patient has no 10-digit mobile number.");
    await sendLinkSms(cfg, mobile);
    await logActivity({ req, user, action: "update", module: "abdm", resource: "patients", entityId: patientId, entityLabel: `${p.code} · ${p.fullName}`, summary: `Sent ABDM record-linking SMS to ${p.code}` });
    return { message: `ABDM will SMS ${p.fullName} a link to find and link their records here.` };
  }
  throw new ApiError(400, "Unknown action");
}

/* ======================= Scan & Share desk ======================= */

const SHARE_STATUSES = ["Needs review", "Registered", "Matched", "Dismissed"] as const;

export async function listShares(url: URL) {
  const date = url.searchParams.get("date");
  const day = date && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
  const status = SHARE_STATUSES.find((s) => s === url.searchParams.get("status"));
  const rows = await AbdmShare.find({ shareDate: day, ...(status ? { status } : {}) }).sort({ tokenNumber: -1 }).limit(500).populate({ path: "patient", select: "code fullName" }).lean();
  return {
    date: day,
    rows: rows.map((r) => {
      const patient = r.patient as unknown as { _id: Types.ObjectId; code: string; fullName: string } | null;
      return {
        id: String(r._id), tokenNumber: r.tokenNumber, context: r.context ?? null, status: r.status, note: r.note ?? null, acknowledged: !!r.acknowledged, ackError: r.ackError ?? null,
        createdAt: iso(r.createdAt), patient: patient ? { id: String(patient._id), code: patient.code, name: patient.fullName } : null,
        profile: {
          abhaNumber: r.profile?.abhaNumber ?? null, abhaAddress: r.profile?.abhaAddress ?? null, name: r.profile?.name ?? null, gender: r.profile?.gender ?? null,
          dob: r.profile?.dob ?? null, yearOfBirth: r.profile?.yearOfBirth ?? null, mobile: r.profile?.mobile ?? null,
          address: [r.profile?.address, r.profile?.district, r.profile?.state, r.profile?.pincode].filter(Boolean).join(", ") || null,
        },
      };
    }),
  };
}

export async function shareAction(user: SessionUser, req: Request, id: string, body: Body) {
  if (!isObjectId(id)) throw new ApiError(404, "Not found");
  const share = await AbdmShare.findById(id);
  if (!share) throw new ApiError(404, "Not found");
  if (body.action === "dismiss") {
    share.status = "Dismissed";
    await share.save();
    return { message: `Token ${share.tokenNumber} dismissed` };
  }
  if (body.action !== "match") throw new ApiError(400, "Unknown action");
  if (!isObjectId(body.patient)) throw new ApiError(422, "Choose the patient", { patient: "Choose the patient" });
  const p = await patients().findById(body.patient).select("code fullName gender dateOfBirth abhaNumber").lean<{ _id: Types.ObjectId; code: string; fullName: string; gender?: string; dateOfBirth?: Date; abhaNumber?: string }>();
  if (!p) throw new ApiError(404, "Patient not found");
  const abhaNumber = formatAbhaNumber(share.profile?.abhaNumber);
  const abhaAddress = share.profile?.abhaAddress ?? undefined;
  if (abhaNumber) {
    if (p.abhaNumber && p.abhaNumber !== abhaNumber) throw new ApiError(409, `${p.fullName} is linked to ABHA ${p.abhaNumber}.`);
    const taken = await AbdmPatientLink.findOne({ abhaNumber, patient: { $ne: p._id } }).select("_id").lean();
    if (taken) throw new ApiError(409, "This ABHA is already linked to another patient.");
    await AbdmPatientLink.updateOne(
      { patient: p._id },
      {
        $set: {
          abhaNumber, abhaAddress, name: share.profile?.name ?? p.fullName, gender: share.profile?.gender ?? undefined,
          yearOfBirth: share.profile?.yearOfBirth ?? (p.dateOfBirth ? new Date(p.dateOfBirth).getUTCFullYear() : undefined),
          mobile: share.profile?.mobile ?? undefined, verifiedVia: "Scan & Share", linkedByName: user.name,
        },
      },
      { upsert: true }
    );
    await patients().updateOne({ _id: p._id }, { $set: { abhaNumber, ...(abhaAddress ? { abhaAddress } : {}), updatedBy: user.id } });
  }
  share.patient = p._id;
  share.status = "Matched";
  share.note = undefined;
  await share.save();
  await logActivity({
    req, user, action: "update", module: "patients", resource: "patients", entityId: String(p._id), entityLabel: `${p.code} · ${p.fullName}`,
    changedFields: abhaNumber ? ["abhaNumber", "abhaAddress"] : undefined, summary: `Matched Scan & Share token ${share.tokenNumber} to ${p.code}${abhaNumber ? ` and linked ABHA ${abhaNumber}` : ""}`,
  });
  if (abhaNumber) scheduleLinking(String(p._id));
  return { message: `Token ${share.tokenNumber} matched to ${p.fullName} (${p.code})` };
}

/** Profile of a share, to prefill the registration form. */
export async function shareProfile(id: string) {
  if (!isObjectId(id)) throw new ApiError(404, "Not found");
  const s = await AbdmShare.findById(id).lean();
  if (!s) throw new ApiError(404, "Not found");
  return { id: String(s._id), tokenNumber: s.tokenNumber, status: s.status, profile: s.profile ?? null };
}

/* ======================= HIP activity ======================= */

export async function listHipActivity(url: URL) {
  const { page, limit, skip } = parsePaging(url, 20);
  const [consents, total, transfers] = await Promise.all([
    AbdmHipConsent.find().sort({ updatedAt: -1 }).skip(skip).limit(limit).lean(),
    AbdmHipConsent.countDocuments(),
    AbdmTransfer.find().sort({ createdAt: -1 }).limit(50).lean(),
  ]);
  const contextCounts = await AbdmCareContext.aggregate<{ _id: string; n: number }>([{ $group: { _id: "$status", n: { $sum: 1 } } }]);
  return {
    contexts: Object.fromEntries(contextCounts.map((c) => [c._id, c.n])),
    consents: consents.map((c) => ({
      consentId: c.consentId, status: c.status, abhaAddress: c.abhaAddress ?? null, hiuId: c.hiuId ?? null, requesterName: c.requesterName ?? null, purpose: c.purpose ?? null,
      hiTypes: c.hiTypes ?? [], careContexts: c.careContexts?.length ?? 0, from: iso(c.permission?.from), to: iso(c.permission?.to), dataEraseAt: iso(c.permission?.dataEraseAt), updatedAt: iso(c.updatedAt),
    })),
    transfers: transfers.map((t) => ({
      transactionId: t.transactionId, consentId: t.consentId, status: t.status, entries: t.entries?.length ?? 0,
      delivered: t.entries?.filter((e) => e.hiStatus === "DELIVERED").length ?? 0, error: t.error ?? null, createdAt: iso(t.createdAt), transferredAt: iso(t.transferredAt),
    })),
    pagination: pagination(page, limit, total),
  };
}

/* ======================= HIU list ======================= */

export async function listConsentRequests(url: URL) {
  const { page, limit, skip } = parsePaging(url, 20);
  const status = url.searchParams.get("status");
  const patient = url.searchParams.get("patient");
  const filter: Record<string, unknown> = {};
  if (status && (CONSENT_REQUEST_STATUSES as readonly string[]).includes(status)) filter.status = status;
  if (patient && isObjectId(patient)) filter.patient = patient;
  const [rows, total] = await Promise.all([AbdmConsentRequest.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(), AbdmConsentRequest.countDocuments(filter)]);
  return { rows: rows.map((r) => serializeRequest(r)), pagination: pagination(page, limit, total) };
}

/* ======================= gateway log ======================= */

export async function listMessages(url: URL) {
  const { page, limit, skip } = parsePaging(url, 50);
  const filter: Record<string, unknown> = {};
  if (url.searchParams.get("failed") === "1") filter.ok = false;
  const direction = url.searchParams.get("direction");
  if (direction === "in" || direction === "out") filter.direction = direction;
  const [rows, total] = await Promise.all([AbdmMessage.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(), AbdmMessage.countDocuments(filter)]);
  return {
    rows: rows.map((m) => ({ id: String(m._id), direction: m.direction, kind: m.kind, requestId: m.requestId ?? null, correlationId: m.correlationId ?? null, httpStatus: m.httpStatus ?? null, ok: m.ok !== false, error: m.error ?? null, summary: m.summary ?? null, at: iso(m.createdAt) })),
    pagination: pagination(page, limit, total),
  };
}
