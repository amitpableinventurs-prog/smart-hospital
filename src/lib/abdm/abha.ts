import "server-only";
import { Types } from "mongoose";
import type { KeyObject } from "node:crypto";
import { ApiError } from "../api";
import { logActivity } from "../audit";
import type { SessionUser } from "../session";
import { isObjectId } from "../validation";
import { requireConfig, type AbdmRuntime } from "./config";
import { rsaEncrypt, rsaPublicKey } from "./crypto";
import { abdmCall, AbdmError } from "./gateway";
import { scheduleLinking } from "./hip";
import { formatAbhaNumber, type AbhaFlowView, type AbhaLoginMethod, type AbhaProfileView } from "./shared";
import { AbdmFlow, AbdmPatientLink } from "@/models/abdm";
import { getRecordModel } from "@/models/records";

/**
 * Milestone 1: create an ABHA with Aadhaar OTP, or verify an existing ABHA,
 * then link it to a patient. Aadhaar numbers, mobiles and OTPs go to ABDM
 * RSA-encrypted and are never stored. Tokens stay on the server, in a flow
 * document that expires after 30 minutes without activity: every step pushes
 * the expiry back (sliding session).
 */

const FLOW_TTL_MS = 30 * 60_000;
/** ABDM / UIDAI OTPs are valid for about 10 minutes. */
const OTP_TTL_MS = 10 * 60_000;
const OTP_STEPS = new Set(["otp-sent", "mobile-otp-sent"]);
const patients = () => getRecordModel("patients", "patients")!;

/* ======================= encryption key ======================= */

declare global {
  var __abhaKey: { env: string; at: number; key: KeyObject } | undefined;
}

async function encrypt(cfg: AbdmRuntime, value: string) {
  const c = globalThis.__abhaKey;
  let key = c?.env === cfg.environment && Date.now() - c.at < 3600_000 ? c.key : null;
  if (!key) {
    const { data } = await abdmCall<{ publicKey?: string; certificate?: string }>(cfg, "/v3/profile/public/certificate", { service: "abha", kind: "abha-certificate" });
    const pem = data?.publicKey ?? data?.certificate;
    if (!pem) throw new AbdmError("ABDM did not return its encryption key");
    key = rsaPublicKey(pem);
    globalThis.__abhaKey = { env: cfg.environment, at: Date.now(), key };
  }
  return rsaEncrypt(key, value);
}

/** ABHA wants "yyyy-MM-dd HH:mm:ss" here. */
const otpTimestamp = () => new Date().toISOString().replace("T", " ").slice(0, 19);

/* ======================= profiles ======================= */

type Raw = Record<string, unknown>;
const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);

export function normalizeProfile(raw: unknown): AbhaProfileView {
  const r = (raw && typeof raw === "object" ? raw : {}) as Raw;
  const addresses = [...(Array.isArray(r.phrAddress) ? r.phrAddress : []), r.preferredAbhaAddress, r.abhaAddress, r.healthId]
    .map(str)
    .filter((v, i, a): v is string => !!v && v.includes("@") && a.indexOf(v) === i);
  const first = str(r.firstName);
  const middle = str(r.middleName);
  const last = str(r.lastName);
  const name = str(r.name) ?? ([first, middle, last].filter(Boolean).join(" ") || null);

  let dob: string | null = null;
  const d = str(r.dob) ?? str(r.dateOfBirth);
  const m = d?.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
  if (m) dob = `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
  else if (d && /^\d{4}-\d{2}-\d{2}/.test(d)) dob = d.slice(0, 10);
  else if (r.dayOfBirth && r.monthOfBirth && r.yearOfBirth) dob = `${r.yearOfBirth}-${String(r.monthOfBirth).padStart(2, "0")}-${String(r.dayOfBirth).padStart(2, "0")}`;
  if (dob && Number.isNaN(Date.parse(dob))) dob = null;
  const yearOfBirth = Number(r.yearOfBirth) || (dob ? Number(dob.slice(0, 4)) : null) || null;

  const mobileDigits = String(r.mobile ?? r.phoneNumber ?? "").replace(/\D/g, "").slice(-10);
  const photoRaw = str(r.photo) ?? str(r.profilePhoto);
  const photo = photoRaw && photoRaw.length < 400_000 ? (photoRaw.startsWith("data:") ? photoRaw : `data:image/jpeg;base64,${photoRaw}`) : null;

  return {
    abhaNumber: formatAbhaNumber(r.ABHANumber ?? r.abhaNumber ?? r.healthIdNumber),
    abhaAddress: str(r.preferredAbhaAddress) ?? str(r.abhaAddress) ?? addresses[0] ?? null,
    name,
    firstName: first,
    middleName: middle,
    lastName: last,
    gender: str(r.gender)?.slice(0, 1).toUpperCase() ?? null,
    dob,
    yearOfBirth,
    mobile: mobileDigits.length === 10 ? mobileDigits : null,
    email: str(r.email),
    address: str(r.address),
    district: str(r.districtName) ?? str(r.district),
    state: str(r.stateName) ?? str(r.state),
    pincode: str(r.pinCode) ?? str(r.pincode),
    photo,
    kycVerified: r.kycVerified === true || r.kycVerified === "true",
    abhaAddresses: addresses,
  };
}

/* ======================= flows ======================= */

type FlowDoc = Awaited<ReturnType<typeof loadFlow>>;

async function loadFlow(user: SessionUser, id: unknown) {
  if (!isObjectId(id)) throw new ApiError(404, "This ABHA session has expired. Start again.");
  // Sliding expiry: any step on a live flow keeps it alive for another FLOW_TTL_MS.
  const flow = await AbdmFlow.findOneAndUpdate(
    { _id: id, createdBy: user.id, expiresAt: { $gt: new Date() } },
    { $set: { expiresAt: new Date(Date.now() + FLOW_TTL_MS) } },
    { new: true }
  ).select("+txnId +userToken");
  if (!flow) throw new ApiError(404, "This ABHA session has expired. Start again.", { session: "expired" });
  return flow;
}

async function view(flow: FlowDoc, message: string | null = null): Promise<AbhaFlowView> {
  // A plain copy: spreading the Mongoose subdocument would give its internals, not the profile fields.
  const profile = flow.profile ? normalizeProfile(flow.toObject().profile) : null;
  let existingPatient: AbhaFlowView["existingPatient"] = null;
  if (profile?.abhaNumber || profile?.abhaAddress) {
    const link = await AbdmPatientLink.findOne(profile.abhaNumber ? { abhaNumber: profile.abhaNumber } : { abhaAddress: profile.abhaAddress }).select("patient").lean();
    const p = link ? await patients().findById(link.patient).select("code fullName").lean<{ _id: Types.ObjectId; code: string; fullName: string }>() : null;
    if (p) existingPatient = { id: String(p._id), code: p.code, name: p.fullName };
  }
  return {
    id: String(flow._id),
    kind: flow.kind as "enrol" | "login",
    method: flow.method ?? null,
    step: flow.step ?? "",
    message,
    profile,
    accounts: (flow.accounts ?? []).map((a) => ({ abhaNumber: a.abhaNumber ?? "", abhaAddress: a.abhaAddress ?? null, name: a.name ?? null })),
    mobileVerificationNeeded: flow.kind === "enrol" && flow.step === "enrolled" && !!flow.mobile && profile?.mobile !== flow.mobile,
    needsAddress: flow.kind === "enrol" && !!profile && !profile.abhaAddress,
    existingPatient,
    // Seconds rather than timestamps, so a wrong clock on the workstation does not matter.
    expiresIn: Math.max(0, Math.round((flow.expiresAt.getTime() - Date.now()) / 1000)),
    otpExpiresIn: OTP_STEPS.has(flow.step ?? "") && flow.otpSentAt ? Math.max(0, Math.round((flow.otpSentAt.getTime() + OTP_TTL_MS - Date.now()) / 1000)) : null,
  };
}

function storeProfile(flow: NonNullable<FlowDoc>, profile: AbhaProfileView) {
  flow.set("profile", { ...profile, photo: profile.photo ?? undefined });
}

const digits = (v: unknown) => String(v ?? "").replace(/\D/g, "");
const otpValue = (v: unknown) => {
  const otp = digits(v);
  if (otp.length < 4 || otp.length > 8) throw new ApiError(422, "Enter the OTP", { otp: "Enter the OTP received" });
  return otp;
};

/* ----- create ABHA with Aadhaar ----- */

export async function enrolRequestOtp(user: SessionUser, aadhaarInput: unknown) {
  const aadhaar = digits(aadhaarInput);
  if (aadhaar.length !== 12) throw new ApiError(422, "Enter the 12-digit Aadhaar number", { aadhaar: "Aadhaar number is 12 digits" });
  const cfg = await requireConfig();
  const { data } = await abdmCall<{ txnId?: string; message?: string }>(cfg, "/v3/enrollment/request/otp", {
    service: "abha", kind: "abha-enrol-otp",
    body: { txnId: "", scope: ["abha-enrol"], loginHint: "aadhaar", loginId: await encrypt(cfg, aadhaar), otpSystem: "aadhaar" },
  });
  if (!data?.txnId) throw new AbdmError("ABDM did not start the enrolment. Try again.");
  const flow = await AbdmFlow.create({ kind: "enrol", method: "aadhaar", step: "otp-sent", txnId: data.txnId, otpSentAt: new Date(), createdBy: user.id, expiresAt: new Date(Date.now() + FLOW_TTL_MS) });
  return view(flow, data.message ?? "OTP sent to the mobile linked with Aadhaar");
}

export async function enrolVerify(user: SessionUser, flowId: unknown, otpInput: unknown, mobileInput: unknown) {
  const flow = await loadFlow(user, flowId);
  if (flow.kind !== "enrol" || flow.step !== "otp-sent") throw new ApiError(409, "Request a new OTP first.");
  const mobile = digits(mobileInput).slice(-10);
  if (mobile.length !== 10) throw new ApiError(422, "Enter the patient's mobile number", { mobile: "Enter a 10-digit mobile number for ABHA communication" });
  const cfg = await requireConfig();
  const { data } = await abdmCall<{ txnId?: string; message?: string; tokens?: { token?: string; expiresIn?: number }; ABHAProfile?: Raw; isNew?: boolean }>(cfg, "/v3/enrollment/enrol/byAadhaar", {
    service: "abha", kind: "abha-enrol-aadhaar",
    body: {
      authData: { authMethods: ["otp"], otp: { timeStamp: otpTimestamp(), txnId: flow.txnId, otpValue: await encrypt(cfg, otpValue(otpInput)), mobile } },
      consent: { code: "abha-enrollment", version: "1.4" },
    },
  });
  const profile = normalizeProfile(data?.ABHAProfile);
  if (!profile.abhaNumber) throw new AbdmError(data?.message ?? "ABDM did not return an ABHA number");
  flow.txnId = data?.txnId ?? flow.txnId;
  flow.userToken = data?.tokens?.token ?? undefined;
  flow.userTokenExpiresAt = new Date(Date.now() + (Number(data?.tokens?.expiresIn) || 1800) * 1000);
  flow.mobile = mobile;
  flow.step = "enrolled";
  storeProfile(flow, profile);
  await flow.save();
  return view(flow, data?.isNew === false ? "This Aadhaar already has an ABHA — its details are shown below." : data?.message ?? "ABHA created");
}

export async function enrolMobileOtp(user: SessionUser, flowId: unknown) {
  const flow = await loadFlow(user, flowId);
  if (flow.kind !== "enrol" || !flow.mobile) throw new ApiError(409, "Complete the Aadhaar step first.");
  const cfg = await requireConfig();
  const { data } = await abdmCall<{ txnId?: string; message?: string }>(cfg, "/v3/enrollment/request/otp", {
    service: "abha", kind: "abha-mobile-otp",
    body: { txnId: flow.txnId, scope: ["abha-enrol", "mobile-verify"], loginHint: "mobile", loginId: await encrypt(cfg, flow.mobile), otpSystem: "abdm" },
  });
  flow.txnId = data?.txnId ?? flow.txnId;
  flow.step = "mobile-otp-sent";
  flow.otpSentAt = new Date();
  await flow.save();
  return view(flow, data?.message ?? `OTP sent to ${flow.mobile}`);
}

export async function enrolMobileVerify(user: SessionUser, flowId: unknown, otpInput: unknown) {
  const flow = await loadFlow(user, flowId);
  if (flow.step !== "mobile-otp-sent") throw new ApiError(409, "Send the mobile OTP first.");
  const cfg = await requireConfig();
  const { data } = await abdmCall<{ txnId?: string; message?: string; authResult?: string }>(cfg, "/v3/enrollment/auth/byAbdm", {
    service: "abha", kind: "abha-mobile-verify",
    body: { scope: ["abha-enrol", "mobile-verify"], authData: { authMethods: ["otp"], otp: { timeStamp: otpTimestamp(), txnId: flow.txnId, otpValue: await encrypt(cfg, otpValue(otpInput)) } } },
  });
  if (data?.authResult && data.authResult !== "success") throw new AbdmError(data.message ?? "The OTP did not verify");
  flow.txnId = data?.txnId ?? flow.txnId;
  flow.step = "enrolled";
  storeProfile(flow, { ...normalizeProfile(flow.profile), mobile: flow.mobile ?? null });
  await flow.save();
  return view(flow, "Mobile number verified");
}

export async function addressSuggestions(user: SessionUser, flowId: unknown) {
  const flow = await loadFlow(user, flowId);
  if (flow.kind !== "enrol") throw new ApiError(409, "Only new enrolments choose an ABHA address here.");
  const cfg = await requireConfig();
  const { data } = await abdmCall<{ abhaAddressList?: string[]; txnId?: string }>(cfg, "/v3/enrollment/enrol/suggestion", {
    service: "abha", kind: "abha-address-suggest", headers: { Transaction_Id: flow.txnId ?? "", "Transaction-Id": flow.txnId ?? "" },
  });
  if (data?.txnId) {
    flow.txnId = data.txnId;
    await flow.save();
  }
  return (data?.abhaAddressList ?? []).filter((s) => typeof s === "string").slice(0, 12);
}

export async function addressCreate(user: SessionUser, flowId: unknown, addressInput: unknown) {
  const flow = await loadFlow(user, flowId);
  if (flow.kind !== "enrol") throw new ApiError(409, "Only new enrolments choose an ABHA address here.");
  const address = String(addressInput ?? "").trim().toLowerCase().replace(/@.*$/, "");
  if (!/^[a-z0-9][a-z0-9._]{6,16}[a-z0-9]$/.test(address)) {
    throw new ApiError(422, "Check the ABHA address", { address: "8–18 letters or digits; dot and underscore allowed in the middle" });
  }
  const cfg = await requireConfig();
  const { data } = await abdmCall<{ preferredAbhaAddress?: string; txnId?: string }>(cfg, "/v3/enrollment/enrol/abha-address", {
    service: "abha", kind: "abha-address-create", body: { txnId: flow.txnId, abhaAddress: address, preferred: 1 },
  });
  const created = data?.preferredAbhaAddress ?? `${address}@${cfg.cmId}`;
  flow.txnId = data?.txnId ?? flow.txnId;
  const profile = normalizeProfile(flow.profile);
  storeProfile(flow, { ...profile, abhaAddress: created, abhaAddresses: [created, ...profile.abhaAddresses] });
  await flow.save();
  return view(flow, `ABHA address ${created} created`);
}

/* ----- verify an existing ABHA ----- */

const LOGIN: Record<AbhaLoginMethod, { scope: string[]; loginHint: string; otpSystem: string; length: number[] }> = {
  "abha-number": { scope: ["abha-login", "mobile-verify"], loginHint: "abha-number", otpSystem: "abdm", length: [14] },
  "abha-number-aadhaar": { scope: ["abha-login", "aadhaar-verify"], loginHint: "abha-number", otpSystem: "aadhaar", length: [14] },
  mobile: { scope: ["abha-login", "mobile-verify"], loginHint: "mobile", otpSystem: "abdm", length: [10] },
  aadhaar: { scope: ["abha-login", "aadhaar-verify"], loginHint: "aadhaar", otpSystem: "aadhaar", length: [12] },
};

export async function loginRequestOtp(user: SessionUser, methodInput: unknown, valueInput: unknown) {
  const method = String(methodInput) as AbhaLoginMethod;
  const m = LOGIN[method];
  if (!m) throw new ApiError(422, "Choose how to find the ABHA");
  const value = digits(valueInput);
  if (!m.length.includes(value.length)) throw new ApiError(422, "Check the number", { value: `Enter ${m.length[0]} digits` });
  const cfg = await requireConfig();
  const { data } = await abdmCall<{ txnId?: string; message?: string }>(cfg, "/v3/profile/login/request/otp", {
    service: "abha", kind: "abha-login-otp",
    body: { scope: m.scope, loginHint: m.loginHint, loginId: await encrypt(cfg, value), otpSystem: m.otpSystem },
  });
  if (!data?.txnId) throw new AbdmError("ABDM did not send an OTP. Try again.");
  const flow = await AbdmFlow.create({ kind: "login", method, step: "otp-sent", txnId: data.txnId, otpSentAt: new Date(), createdBy: user.id, expiresAt: new Date(Date.now() + FLOW_TTL_MS) });
  return view(flow, data.message ?? "OTP sent");
}

export async function loginVerify(user: SessionUser, flowId: unknown, otpInput: unknown) {
  const flow = await loadFlow(user, flowId);
  if (flow.kind !== "login" || flow.step !== "otp-sent") throw new ApiError(409, "Request a new OTP first.");
  const m = LOGIN[flow.method as AbhaLoginMethod];
  const cfg = await requireConfig();
  const { data } = await abdmCall<{ txnId?: string; token?: string; expiresIn?: number; authResult?: string; message?: string; accounts?: Raw[] }>(cfg, "/v3/profile/login/verify", {
    service: "abha", kind: "abha-login-verify",
    body: { scope: m.scope, authData: { authMethods: ["otp"], otp: { txnId: flow.txnId, otpValue: await encrypt(cfg, otpValue(otpInput)) } } },
  });
  if (data?.authResult && data.authResult !== "success") throw new AbdmError(data.message ?? "The OTP did not verify");
  if (!data?.token) throw new AbdmError(data?.message ?? "ABDM did not confirm the OTP");
  flow.txnId = data.txnId ?? flow.txnId;
  flow.userToken = data.token;
  flow.userTokenExpiresAt = new Date(Date.now() + (Number(data.expiresIn) || 1800) * 1000);
  const accounts = (data.accounts ?? []).map((a) => normalizeProfile(a)).filter((a) => a.abhaNumber);
  flow.set("accounts", accounts.map((a) => ({ abhaNumber: a.abhaNumber, abhaAddress: a.abhaAddress ?? undefined, name: a.name ?? undefined })));

  // A mobile can hold several ABHAs: the desk picks one, which issues the profile token.
  if (flow.method === "mobile") {
    if (accounts.length === 1) return chooseAccount(user, flow, accounts[0].abhaNumber!);
    if (accounts.length === 0) throw new AbdmError("No ABHA is registered with this mobile number.");
    flow.step = "choose-account";
    await flow.save();
    return view(flow, `${accounts.length} ABHAs use this mobile number. Choose the patient's.`);
  }
  flow.step = "verified";
  storeProfile(flow, await fetchProfile(cfg, flow.userToken!));
  await flow.save();
  return view(flow, "ABHA verified");
}

export async function loginChooseAccount(user: SessionUser, flowId: unknown, abhaNumber: unknown) {
  const flow = await loadFlow(user, flowId);
  if (flow.step !== "choose-account") throw new ApiError(409, "Verify the OTP first.");
  return chooseAccount(user, flow, String(abhaNumber ?? ""));
}

async function chooseAccount(user: SessionUser, flow: NonNullable<FlowDoc>, abhaNumberInput: string) {
  const abhaNumber = formatAbhaNumber(abhaNumberInput);
  if (!abhaNumber || !(flow.accounts ?? []).some((a) => a.abhaNumber === abhaNumber)) throw new ApiError(422, "Choose one of the listed ABHAs");
  const cfg = await requireConfig();
  const { data } = await abdmCall<{ token?: string; expiresIn?: number }>(cfg, "/v3/profile/login/verify/user", {
    service: "abha", kind: "abha-login-user",
    headers: { "T-token": `Bearer ${flow.userToken}` },
    body: { ABHANumber: abhaNumber.replace(/-/g, ""), txnId: flow.txnId },
  });
  if (!data?.token) throw new AbdmError("ABDM did not open this ABHA. Try again.");
  flow.userToken = data.token;
  flow.userTokenExpiresAt = new Date(Date.now() + (Number(data.expiresIn) || 1800) * 1000);
  flow.step = "verified";
  storeProfile(flow, await fetchProfile(cfg, data.token));
  await flow.save();
  return view(flow, "ABHA verified");
}

async function fetchProfile(cfg: AbdmRuntime, userToken: string) {
  const { data } = await abdmCall<Raw>(cfg, "/v3/profile/account", { service: "abha", kind: "abha-profile", headers: { "X-token": `Bearer ${userToken}` } });
  const profile = normalizeProfile(data);
  if (!profile.abhaNumber) throw new AbdmError("ABDM did not return the ABHA profile");
  return profile;
}

export async function abhaCard(user: SessionUser, flowId: unknown) {
  const flow = await loadFlow(user, flowId);
  if (!flow.userToken || !flow.userTokenExpiresAt || flow.userTokenExpiresAt < new Date()) throw new ApiError(409, "The ABHA session has ended. Verify the ABHA again to download the card.");
  const cfg = await requireConfig();
  const res = await abdmCall<Buffer>(cfg, "/v3/profile/account/abha-card", { service: "abha", kind: "abha-card", binary: true, headers: { "X-token": `Bearer ${flow.userToken}` } });
  const type = /pdf/i.test(res.contentType) ? "application/pdf" : /jpe?g/i.test(res.contentType) ? "image/jpeg" : "image/png";
  return { dataUrl: `data:${type};base64,${res.data.toString("base64")}`, type };
}

export async function flowState(user: SessionUser, flowId: unknown) {
  return view(await loadFlow(user, flowId));
}

/* ======================= patient link ======================= */

const GENDER_CODE: Record<string, string> = { Male: "M", Female: "F", Other: "O" };

export async function linkAbha(user: SessionUser, req: Request, flowId: unknown, patientId: unknown) {
  const flow = await loadFlow(user, flowId);
  const profile = flow.profile ? normalizeProfile(flow.profile) : null;
  if (!profile?.abhaNumber || (flow.step !== "verified" && flow.step !== "enrolled")) throw new ApiError(409, "Verify the ABHA first.");
  if (!isObjectId(patientId)) throw new ApiError(404, "Patient not found");
  const patient = await patients().findById(patientId).lean<{ _id: Types.ObjectId; code: string; fullName: string; gender?: string; dateOfBirth?: Date; abhaNumber?: string }>();
  if (!patient) throw new ApiError(404, "Patient not found");

  const taken = await AbdmPatientLink.findOne({ abhaNumber: profile.abhaNumber, patient: { $ne: patient._id } }).select("patient").lean();
  if (taken) {
    const other = await patients().findById(taken.patient).select("code fullName").lean<{ code: string; fullName: string }>();
    throw new ApiError(409, `This ABHA is already linked to ${other ? `${other.fullName} (${other.code})` : "another patient"}.`);
  }
  if (patient.abhaNumber && patient.abhaNumber !== profile.abhaNumber) throw new ApiError(409, `${patient.fullName} is linked to ABHA ${patient.abhaNumber}. Unlink it first.`);

  await AbdmPatientLink.findOneAndUpdate(
    { patient: patient._id },
    {
      $set: {
        abhaNumber: profile.abhaNumber,
        abhaAddress: profile.abhaAddress ?? undefined,
        name: profile.name ?? patient.fullName,
        gender: profile.gender ?? GENDER_CODE[patient.gender ?? ""] ?? "O",
        yearOfBirth: profile.yearOfBirth ?? (patient.dateOfBirth ? new Date(patient.dateOfBirth).getUTCFullYear() : undefined),
        mobile: profile.mobile ?? undefined,
        verifiedVia: flow.kind === "enrol" ? "Created with Aadhaar OTP" : `Verified by OTP (${flow.method})`,
        linkedByName: user.name,
      },
    },
    { upsert: true }
  );
  await patients().updateOne({ _id: patient._id }, { $set: { abhaNumber: profile.abhaNumber, ...(profile.abhaAddress ? { abhaAddress: profile.abhaAddress } : {}), updatedBy: user.id } });
  await logActivity({
    req, user, action: "update", module: "patients", resource: "patients", entityId: String(patient._id), entityLabel: `${patient.code} · ${patient.fullName}`,
    changedFields: ["abhaNumber", "abhaAddress"], summary: `Linked ABHA ${profile.abhaNumber}${profile.abhaAddress ? ` (${profile.abhaAddress})` : ""} to ${patient.code}`,
  });
  scheduleLinking(String(patient._id));
  return { patientId: String(patient._id), abhaNumber: profile.abhaNumber, abhaAddress: profile.abhaAddress };
}

export async function unlinkAbha(user: SessionUser, req: Request, patientId: unknown) {
  if (!isObjectId(patientId)) throw new ApiError(404, "Patient not found");
  const patient = await patients().findById(patientId).select("code fullName abhaNumber").lean<{ _id: Types.ObjectId; code: string; fullName: string; abhaNumber?: string }>();
  if (!patient) throw new ApiError(404, "Patient not found");
  if (!patient.abhaNumber) throw new ApiError(409, "No ABHA is linked to this patient.");
  await AbdmPatientLink.deleteOne({ patient: patient._id });
  await patients().updateOne({ _id: patient._id }, { $unset: { abhaNumber: 1, abhaAddress: 1 }, $set: { updatedBy: user.id } });
  await logActivity({
    req, user, action: "update", module: "patients", resource: "patients", entityId: String(patient._id), entityLabel: `${patient.code} · ${patient.fullName}`,
    changedFields: ["abhaNumber", "abhaAddress"], summary: `Unlinked ABHA ${patient.abhaNumber} from ${patient.code}`,
  });
  return { patientId: String(patient._id) };
}
