import "server-only";
import { Schema, type InferSchemaType, type Model } from "mongoose";
import { defineModel } from "./define";
import { modelName } from "./records";

/**
 * Ayushman Bharat Digital Mission (ABDM) integration.
 * The hospital acts as an HIP (shares its records with consent) and an HIU
 * (requests records from other facilities with consent). See lib/abdm/.
 */

const PATIENT = modelName("patients", "patients");

/* ---------- settings (one document) ---------- */

const ConfigSchema = new Schema(
  {
    _id: { type: String, default: "abdm" },
    environment: { type: String, enum: ["sandbox", "production"], default: "sandbox" },
    clientId: { type: String, trim: true },
    clientSecretEnc: { type: String, select: false },
    secretLast4: String,
    /** HFR facility ID (e.g. IN2710000123): the HIP / HIU ID linked to this bridge. */
    facilityId: { type: String, trim: true },
    /** HIP name as registered against the bridge (shown in the ABHA app). */
    facilityName: { type: String, trim: true },
    /** Separate HIU service ID, when it differs from the facility ID. */
    hiuId: { type: String, trim: true },
    /** Public HTTPS base URL ABDM calls back on (ABDM appends /api/v3/...). */
    bridgeUrl: { type: String, trim: true },
    enabled: { type: Boolean, default: false },
    /** Check the ABDM gateway signature on every callback. */
    verifyCallbacks: { type: Boolean, default: true },
    /** Link new records to the patient's ABHA as soon as they are created. */
    autoLink: { type: Boolean, default: true },
    /** SMS gateway URL with {mobile} and {message} placeholders, for linking OTPs. Encrypted: it usually holds an API key. */
    smsUrlEnc: { type: String, select: false },
    smsTemplate: { type: String, trim: true },
    verifiedAt: Date,
    bridgeRegisteredAt: Date,
    updatedByName: String,
  },
  { timestamps: true, collection: "abdm_config" }
);

/* ---------- ABHA linked to a patient ---------- */

const PatientLinkSchema = new Schema(
  {
    patient: { type: Schema.Types.ObjectId, ref: PATIENT, required: true, unique: true },
    abhaNumber: String,
    abhaAddress: String,
    /** Demographics as held by ABHA (generate-token must match them exactly). */
    name: String,
    gender: String,
    yearOfBirth: Number,
    mobile: String,
    verifiedVia: String,
    linkedByName: String,
    /** HIP-initiated linking token (valid for months); never leaves the server. */
    linkToken: { type: String, select: false },
    linkTokenExpiresAt: Date,
    tokenRequestId: String,
    tokenRequestedAt: Date,
    tokenError: String,
  },
  { timestamps: true, collection: "abdm_patient_links" }
);
PatientLinkSchema.index({ abhaNumber: 1 }, { unique: true, partialFilterExpression: { abhaNumber: { $type: "string" } } });
PatientLinkSchema.index({ abhaAddress: 1 });
PatientLinkSchema.index({ tokenRequestId: 1 });

/* ---------- care contexts (one per visit / report we can share) ---------- */

export const HI_TYPES = ["OPConsultation", "Prescription", "DiagnosticReport", "DischargeSummary", "ImmunizationRecord", "HealthDocumentRecord", "WellnessRecord"] as const;
export const CARE_CONTEXT_SOURCES = ["consultation", "opd_visit", "admission", "lab_order"] as const;
export const CARE_CONTEXT_STATUSES = ["Pending", "Linking", "Linked", "Failed"] as const;

const CareContextSchema = new Schema(
  {
    patient: { type: Schema.Types.ObjectId, ref: PATIENT, required: true },
    source: { type: String, enum: CARE_CONTEXT_SOURCES, required: true },
    sourceId: { type: Schema.Types.ObjectId, required: true },
    /** Our record code (CON-…, OPD-…, IPD-…, LAB-…): the care context reference. */
    referenceNumber: { type: String, required: true, unique: true },
    display: { type: String, required: true },
    hiType: { type: String, enum: HI_TYPES, required: true },
    recordDate: { type: Date, required: true },
    status: { type: String, enum: CARE_CONTEXT_STATUSES, default: "Pending" },
    linkedVia: { type: String, enum: ["HIP", "Patient"] },
    linkedAt: Date,
    linkRequestId: String,
    error: String,
  },
  { timestamps: true, collection: "abdm_care_contexts" }
);
CareContextSchema.index({ patient: 1, recordDate: -1 });
CareContextSchema.index({ status: 1, updatedAt: -1 });
CareContextSchema.index({ linkRequestId: 1 });
CareContextSchema.index({ source: 1, sourceId: 1 }, { unique: true });

/* ---------- ABHA desk: one create / verify session ---------- */

const ProfileSchema = new Schema(
  {
    abhaNumber: String,
    abhaAddress: String,
    name: String,
    firstName: String,
    middleName: String,
    lastName: String,
    gender: String,
    dob: String,
    yearOfBirth: Number,
    mobile: String,
    email: String,
    address: String,
    district: String,
    state: String,
    pincode: String,
    photo: String,
    kycVerified: Boolean,
    abhaAddresses: [String],
  },
  { _id: false }
);

const FlowSchema = new Schema(
  {
    kind: { type: String, enum: ["enrol", "login"], required: true },
    method: String,
    step: String,
    txnId: { type: String, select: false },
    /** ABHA user token (X-token) for profile / card calls; short-lived. */
    userToken: { type: String, select: false },
    userTokenExpiresAt: Date,
    /** When the last OTP was sent; it is valid for about 10 minutes. */
    otpSentAt: Date,
    mobile: String,
    profile: ProfileSchema,
    accounts: [{ _id: false, abhaNumber: String, abhaAddress: String, name: String }],
    createdBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true, collection: "abdm_flows" }
);
FlowSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

/* ---------- Scan & Share registrations ---------- */

const ShareSchema = new Schema(
  {
    requestId: { type: String, required: true, unique: true },
    hipId: String,
    /** Counter / desk code from the facility QR. */
    context: String,
    profile: ProfileSchema,
    patient: { type: Schema.Types.ObjectId, ref: PATIENT },
    tokenNumber: { type: Number, required: true },
    shareDate: { type: String, required: true },
    status: { type: String, enum: ["Needs review", "Registered", "Matched", "Dismissed"], required: true },
    note: String,
    acknowledged: { type: Boolean, default: false },
    ackError: String,
  },
  { timestamps: true, collection: "abdm_shares" }
);
ShareSchema.index({ shareDate: -1, tokenNumber: -1 });

/* ---------- patient-initiated linking (discover → init → confirm) ---------- */

const LinkSessionSchema = new Schema(
  {
    transactionId: { type: String, required: true, unique: true },
    patient: { type: Schema.Types.ObjectId, ref: PATIENT, required: true },
    abhaAddress: String,
    abhaNumber: String,
    references: [String],
    linkRefNumber: String,
    otpHash: { type: String, select: false },
    otpExpiresAt: Date,
    attempts: { type: Number, default: 0 },
    status: { type: String, enum: ["Discovered", "OTP sent", "Linked", "Failed"], default: "Discovered" },
    error: String,
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true, collection: "abdm_link_sessions" }
);
LinkSessionSchema.index({ linkRefNumber: 1 });
LinkSessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

/* ---------- HIP: consents granted to other facilities, and data transfers ---------- */

const PermissionSchema = new Schema(
  {
    accessMode: String,
    from: Date,
    to: Date,
    dataEraseAt: Date,
    frequency: { unit: String, value: Number, repeats: Number },
  },
  { _id: false }
);

const HipConsentSchema = new Schema(
  {
    consentId: { type: String, required: true, unique: true },
    status: { type: String, required: true },
    abhaAddress: String,
    hiuId: String,
    requesterName: String,
    purpose: String,
    hiTypes: [String],
    permission: PermissionSchema,
    careContexts: [{ _id: false, patientReference: String, careContextReference: String }],
    signature: String,
  },
  { timestamps: true, collection: "abdm_hip_consents" }
);

const TransferSchema = new Schema(
  {
    transactionId: { type: String, required: true, unique: true },
    consentId: { type: String, required: true },
    requestId: String,
    from: Date,
    to: Date,
    dataPushUrl: String,
    status: { type: String, enum: ["Requested", "Transferred", "Failed"], default: "Requested" },
    entries: [{ _id: false, careContextReference: String, hiStatus: String, description: String }],
    error: String,
    transferredAt: Date,
  },
  { timestamps: true, collection: "abdm_transfers" }
);
TransferSchema.index({ consentId: 1, createdAt: -1 });

/* ---------- HIU: records requested from other facilities ---------- */

export const CONSENT_REQUEST_STATUSES = ["Sending", "Requested", "Granted", "Denied", "Expired", "Revoked", "Failed"] as const;

const ArtefactSchema = new Schema(
  {
    consentId: { type: String, required: true },
    status: String,
    hipId: String,
    hiTypes: [String],
    permission: PermissionSchema,
    careContexts: [{ _id: false, patientReference: String, careContextReference: String }],
    fetchRequestId: String,
    fetchedAt: Date,
    /** Data request for this artefact. The private key never leaves the server. */
    hiRequestId: String,
    transactionId: String,
    privateKey: { type: String, select: false },
    publicKey: String,
    nonce: String,
    dataStatus: { type: String, enum: ["Not requested", "Requested", "Receiving", "Received", "Failed"], default: "Not requested" },
    error: String,
  },
  { _id: false }
);

const ConsentRequestSchema = new Schema(
  {
    code: { type: String, required: true, unique: true },
    requestId: { type: String, required: true, unique: true },
    consentRequestId: String,
    patient: { type: Schema.Types.ObjectId, ref: PATIENT },
    abhaAddress: { type: String, required: true },
    purposeCode: { type: String, required: true },
    purposeText: { type: String, required: true },
    hiTypes: [String],
    from: { type: Date, required: true },
    to: { type: Date, required: true },
    dataEraseAt: { type: Date, required: true },
    requesterName: String,
    requesterId: String,
    status: { type: String, enum: CONSENT_REQUEST_STATUSES, default: "Sending" },
    statusRequestId: String,
    artefacts: { type: [ArtefactSchema], default: [] },
    error: String,
    createdBy: { type: Schema.Types.ObjectId, ref: "User" },
    createdByName: String,
  },
  { timestamps: true, collection: "abdm_consent_requests" }
);
ConsentRequestSchema.index({ consentRequestId: 1 });
ConsentRequestSchema.index({ "artefacts.consentId": 1 });
ConsentRequestSchema.index({ "artefacts.fetchRequestId": 1 });
ConsentRequestSchema.index({ "artefacts.hiRequestId": 1 });
ConsentRequestSchema.index({ "artefacts.transactionId": 1 });
ConsentRequestSchema.index({ statusRequestId: 1 });
ConsentRequestSchema.index({ patient: 1, createdAt: -1 });

/** One decrypted FHIR document received from another facility; erased automatically when consent says. */
const HealthRecordSchema = new Schema(
  {
    consentRequest: { type: Schema.Types.ObjectId, ref: "AbdmConsentRequest", required: true },
    consentId: String,
    transactionId: String,
    hipId: String,
    careContextReference: String,
    title: String,
    recordDate: Date,
    bundle: String,
    error: String,
    eraseAt: { type: Date, required: true },
  },
  { timestamps: true, collection: "abdm_health_records" }
);
HealthRecordSchema.index({ consentRequest: 1, recordDate: -1 });
HealthRecordSchema.index({ eraseAt: 1 }, { expireAfterSeconds: 0 });

/* ---------- gateway message log (no clinical content) ---------- */

const MessageSchema = new Schema(
  {
    direction: { type: String, enum: ["out", "in"], required: true },
    kind: { type: String, required: true },
    requestId: String,
    correlationId: String,
    httpStatus: Number,
    ok: Boolean,
    summary: String,
    error: String,
  },
  { timestamps: { createdAt: true, updatedAt: false }, collection: "abdm_messages" }
);
MessageSchema.index({ createdAt: -1 });
// Callbacks are retried by the gateway: the REQUEST-ID of an inbound call is processed once.
MessageSchema.index({ requestId: 1 }, { unique: true, partialFilterExpression: { direction: "in", requestId: { $type: "string" } } });
MessageSchema.index({ createdAt: 1 }, { expireAfterSeconds: 60 * 60 * 24 * 180 });

function model<S extends Schema>(name: string, schema: S): Model<InferSchemaType<S>> {
  return defineModel(name, schema) as unknown as Model<InferSchemaType<S>>;
}

export const AbdmConfig = model("AbdmConfig", ConfigSchema);
export const AbdmPatientLink = model("AbdmPatientLink", PatientLinkSchema);
export const AbdmCareContext = model("AbdmCareContext", CareContextSchema);
export const AbdmFlow = model("AbdmFlow", FlowSchema);
export const AbdmShare = model("AbdmShare", ShareSchema);
export const AbdmLinkSession = model("AbdmLinkSession", LinkSessionSchema);
export const AbdmHipConsent = model("AbdmHipConsent", HipConsentSchema);
export const AbdmTransfer = model("AbdmTransfer", TransferSchema);
export const AbdmConsentRequest = model("AbdmConsentRequest", ConsentRequestSchema);
export const AbdmHealthRecord = model("AbdmHealthRecord", HealthRecordSchema);
export const AbdmMessage = model("AbdmMessage", MessageSchema);

export type HiType = (typeof HI_TYPES)[number];
export type CareContextSource = (typeof CARE_CONTEXT_SOURCES)[number];
export type AbhaProfile = InferSchemaType<typeof ProfileSchema>;
