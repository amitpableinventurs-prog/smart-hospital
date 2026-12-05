/** ABDM types and labels shared by the browser and the server (no server-only imports). */

export interface AbhaProfileView {
  abhaNumber: string | null;
  abhaAddress: string | null;
  name: string | null;
  firstName?: string | null;
  middleName?: string | null;
  lastName?: string | null;
  gender: string | null;
  dob: string | null;
  yearOfBirth: number | null;
  mobile: string | null;
  email: string | null;
  address: string | null;
  district: string | null;
  state: string | null;
  pincode: string | null;
  photo: string | null;
  kycVerified: boolean;
  abhaAddresses: string[];
}

export type AbhaLoginMethod = "abha-number" | "abha-number-aadhaar" | "mobile" | "aadhaar";

export const ABHA_LOGIN_METHODS: { key: AbhaLoginMethod; label: string; input: string; hint: string }[] = [
  { key: "abha-number", label: "ABHA number · OTP on mobile", input: "ABHA number (14 digits)", hint: "OTP goes to the mobile registered with the ABHA." },
  { key: "abha-number-aadhaar", label: "ABHA number · OTP on Aadhaar mobile", input: "ABHA number (14 digits)", hint: "OTP goes to the mobile linked with the patient's Aadhaar." },
  { key: "mobile", label: "Mobile number", input: "Mobile number (10 digits)", hint: "Lists every ABHA registered with this mobile." },
  { key: "aadhaar", label: "Aadhaar number", input: "Aadhaar number (12 digits)", hint: "OTP goes to the mobile linked with Aadhaar." },
];

export interface AbhaFlowView {
  id: string;
  kind: "enrol" | "login";
  method: string | null;
  step: string;
  message: string | null;
  profile: AbhaProfileView | null;
  accounts: { abhaNumber: string; abhaAddress: string | null; name: string | null }[];
  /** Enrolment: the mobile given differs from the Aadhaar mobile and must be verified. */
  mobileVerificationNeeded: boolean;
  /** Enrolment: no ABHA address yet. */
  needsAddress: boolean;
  /** A patient already registered with this ABHA. */
  existingPatient: { id: string; code: string; name: string } | null;
  /** Seconds until the desk session ends; each step extends it (30 min without activity). */
  expiresIn: number;
  /** While an OTP is awaited: seconds until it lapses (0 = expired, resend). */
  otpExpiresIn: number | null;
}

export const HI_TYPE_LABELS: Record<string, string> = {
  OPConsultation: "OP consultation",
  Prescription: "Prescription",
  DiagnosticReport: "Diagnostic report",
  DischargeSummary: "Discharge summary",
  ImmunizationRecord: "Immunization record",
  HealthDocumentRecord: "Health document",
  WellnessRecord: "Wellness record",
};

/** Purposes of use (HL7 v3 PurposeOfUse subset accepted by ABDM). */
export const CONSENT_PURPOSES = [
  { code: "CAREMGT", text: "Care Management" },
  { code: "BTG", text: "Break the Glass" },
  { code: "PUBHLTH", text: "Public Health" },
  { code: "HPAYMT", text: "Healthcare Payment" },
  { code: "DSRCH", text: "Disease Specific Healthcare Research" },
  { code: "PATRQT", text: "Self Requested" },
] as const;

export const GENDER_FROM_ABHA: Record<string, string> = { M: "Male", F: "Female", O: "Other", T: "Other", U: "Other" };

/** "91123412341234" or "91-1234-1234-1234" → "91-1234-1234-1234"; null when not 14 digits. */
export function formatAbhaNumber(v: unknown): string | null {
  const d = String(v ?? "").replace(/\D/g, "");
  return d.length === 14 ? `${d.slice(0, 2)}-${d.slice(2, 6)}-${d.slice(6, 10)}-${d.slice(10)}` : null;
}

/** Registration form values from a verified ABHA profile (patients.patients fields). */
export function patientValuesFromAbha(p: AbhaProfileView): Record<string, string> {
  const address = [p.address, p.district, p.state, p.pincode].filter(Boolean).join(", ");
  return {
    ...(p.name ? { fullName: p.name } : {}),
    ...(p.dob ? { dateOfBirth: p.dob } : {}),
    ...(p.gender && GENDER_FROM_ABHA[p.gender] ? { gender: GENDER_FROM_ABHA[p.gender] } : {}),
    ...(p.mobile ? { mobile: p.mobile } : {}),
    ...(p.email ? { email: p.email } : {}),
    ...(address ? { address } : {}),
  };
}

/* ---------- callback (bridge) URL ---------- */

export interface CallbackUrlRule {
  label: string;
  ok: boolean;
}

const PRIVATE_HOST = /^(localhost|.*\.local|.*\.localhost|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|0\.0\.0\.0|\[.*\])$/;

/**
 * The rules the ABDM sandbox portal applies to the callback URL (our bridge URL),
 * checked on the text as typed: the settings form shows them as a checklist and
 * the server refuses a URL that fails one.
 */
export function checkCallbackUrl(raw: string): { rules: CallbackUrlRule[]; error: string | null; url: string } {
  const value = raw.trim();
  const m = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)(.*)$/i.exec(value);
  const authority = m?.[2] ?? "";
  const rest = (m?.[3] ?? "").replace(/\/+$/, "");
  const https = value.startsWith("https://");
  const noPort = !!m && !/:/.test(authority.replace(/^[^@]*@/, ""));
  const plainPath = !!m && /^(\/[a-z0-9-]+)*$/.test(rest);
  const rules: CallbackUrlRule[] = [
    { label: "Starts with https://", ok: https },
    { label: "No port number", ok: noPort },
    { label: "Only lower-case letters, digits and hyphens after the host name", ok: plainPath },
  ];
  if (!value) return { rules, error: null, url: "" };

  let host = "";
  try {
    const u = new URL(value);
    if (u.username || u.password) return { rules, error: "Leave out the user name and password", url: "" };
    host = u.hostname;
  } catch {
    return { rules, error: "Enter a full address, e.g. https://hms.example.in", url: "" };
  }
  if (!m || !host) return { rules, error: "Enter a full address, e.g. https://hms.example.in", url: "" };
  if (!https) return { rules, error: "The callback URL must start with https://", url: "" };
  if (!noPort) return { rules, error: "Leave out the port number: ABDM only calls the standard HTTPS port", url: "" };
  if (/[?#]/.test(rest)) return { rules, error: "Enter the base address only, without ? or #", url: "" };
  if (!plainPath) return { rules, error: "After the host name use only lower-case letters, digits and hyphens", url: "" };
  if (PRIVATE_HOST.test(host) || !host.includes(".")) return { rules, error: "Use a public address the ABDM gateway can reach, not a local one", url: "" };
  return { rules, error: null, url: `https://${host}${rest}` };
}
