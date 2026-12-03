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
