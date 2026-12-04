import "server-only";
import { randomUUID } from "node:crypto";
import type { Types } from "mongoose";
import type { AbdmRuntime } from "./config";
import { LabOrder } from "@/models/laboratory";
import { getRecordModel } from "@/models/records";

/**
 * FHIR R4 document bundles for ABDM health information exchange, following the
 * NRCeS ABDM implementation guide (OPConsultRecord, DiagnosticReportRecord,
 * DischargeSummaryRecord). Clinical text that is free text in this system is
 * shared as `.text` (no invented codes).
 */

const NRCES = "https://nrces.in/ndhm/fhir/r4/StructureDefinition/";
const SNOMED = "http://snomed.info/sct";
const LOINC = "http://loinc.org";
const V2_0203 = "http://terminology.hl7.org/CodeSystem/v2-0203";

type Doc = Record<string, unknown> & { _id: Types.ObjectId };
type Resource = Record<string, unknown> & { resourceType: string; id: string };

export interface CareContextRef {
  source: string;
  sourceId: Types.ObjectId;
  referenceNumber: string;
  hiType: string;
  display: string;
}

const ref = (r: Resource) => ({ reference: `urn:uuid:${r.id}` });
const iso = (d: unknown) => (d instanceof Date ? d.toISOString() : typeof d === "string" && !Number.isNaN(Date.parse(d)) ? new Date(d).toISOString() : undefined);
const day = (d: unknown) => iso(d)?.slice(0, 10);
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const narrative = (text: string) => ({ status: "generated", div: `<div xmlns="http://www.w3.org/1999/xhtml">${esc(text).replace(/\n/g, "<br/>")}</div>` });
const lines = (text: unknown) =>
  String(text ?? "")
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*(\d+[.)]|[-•*])\s*/, "").trim())
    .filter(Boolean);
const snomed = (code: string, display: string) => ({ coding: [{ system: SNOMED, code, display }], text: display });

function patientResource(p: Doc, cfg: AbdmRuntime): Resource {
  const gender = String(p.gender ?? "").toLowerCase();
  return {
    resourceType: "Patient",
    id: randomUUID(),
    meta: { profile: [`${NRCES}Patient`] },
    identifier: [
      { type: { coding: [{ system: V2_0203, code: "MR", display: "Medical record number" }] }, system: `https://facility.abdm.gov.in/${cfg.facilityId}`, value: String(p.code) },
      ...(p.abhaNumber ? [{ type: { text: "ABHA number" }, system: "https://healthid.abdm.gov.in", value: String(p.abhaNumber) }] : []),
      ...(p.abhaAddress ? [{ type: { text: "ABHA address" }, system: "https://healthid.abdm.gov.in", value: String(p.abhaAddress) }] : []),
    ],
    name: [{ text: String(p.fullName ?? "") }],
    ...(p.mobile ? { telecom: [{ system: "phone", value: String(p.mobile), use: "mobile" }] } : {}),
    gender: ["male", "female", "other"].includes(gender) ? gender : "unknown",
    ...(day(p.dateOfBirth) ? { birthDate: day(p.dateOfBirth) } : {}),
  };
}

function organizationResource(cfg: AbdmRuntime): Resource {
  return {
    resourceType: "Organization",
    id: randomUUID(),
    meta: { profile: [`${NRCES}Organization`] },
    identifier: [{ type: { coding: [{ system: V2_0203, code: "PRN", display: "Provider number" }] }, system: "https://facility.ndhm.gov.in", value: cfg.facilityId }],
    name: cfg.facilityName,
  };
}

function practitionerResource(d: Doc | null | undefined, fallbackName?: string): Resource | null {
  const name = (d?.fullName as string) ?? fallbackName;
  if (!name) return null;
  const id = (d?.hprId as string) || (d?.registrationNo as string);
  return {
    resourceType: "Practitioner",
    id: randomUUID(),
    meta: { profile: [`${NRCES}Practitioner`] },
    ...(id ? { identifier: [{ type: { coding: [{ system: V2_0203, code: "MD", display: "Medical License number" }] }, system: d?.hprId ? "https://hpr.abdm.gov.in" : "https://doctor.ndhm.gov.in", value: id }] } : {}),
    name: [{ text: name }],
  };
}

function encounterResource(patient: Resource, inpatient: boolean, start: unknown, end?: unknown): Resource {
  return {
    resourceType: "Encounter",
    id: randomUUID(),
    meta: { profile: [`${NRCES}Encounter`] },
    status: "finished",
    class: { system: "http://terminology.hl7.org/CodeSystem/v3-ActCode", code: inpatient ? "IMP" : "AMB", display: inpatient ? "inpatient encounter" : "ambulatory" },
    subject: ref(patient),
    period: { start: iso(start), ...(iso(end) ? { end: iso(end) } : {}) },
  };
}

function condition(patient: Resource, text: string, diagnosis: boolean): Resource {
  return {
    resourceType: "Condition",
    id: randomUUID(),
    meta: { profile: [`${NRCES}Condition`] },
    clinicalStatus: { coding: [{ system: "http://terminology.hl7.org/CodeSystem/condition-clinical", code: "active", display: "Active" }] },
    category: [{ coding: [{ system: "http://terminology.hl7.org/CodeSystem/condition-category", code: diagnosis ? "encounter-diagnosis" : "problem-list-item" }] }],
    code: { text },
    subject: ref(patient),
  };
}

function vitals(patient: Resource, c: Doc, when: string | undefined): Resource[] {
  const obs = (code: string, display: string, value: unknown, unit: string, ucum: string): Resource | null =>
    typeof value === "number"
      ? {
          resourceType: "Observation", id: randomUUID(), meta: { profile: [`${NRCES}Observation`] }, status: "final",
          category: [{ coding: [{ system: "http://terminology.hl7.org/CodeSystem/observation-category", code: "vital-signs" }] }],
          code: { coding: [{ system: LOINC, code, display }], text: display }, subject: ref(patient), effectiveDateTime: when,
          valueQuantity: { value, unit, system: "http://unitsofmeasure.org", code: ucum },
        }
      : null;
  const out: (Resource | null)[] = [
    obs("8867-4", "Heart rate", c.pulse, "/min", "/min"),
    obs("8310-5", "Body temperature", c.temperature, "°F", "[degF]"),
    obs("59408-5", "Oxygen saturation by pulse oximetry", c.spo2, "%", "%"),
    obs("29463-7", "Body weight", c.weight, "kg", "kg"),
  ];
  const bp = String(c.bp ?? "").match(/^(\d{2,3})\/(\d{2,3})$/);
  if (bp) {
    out.push({
      resourceType: "Observation", id: randomUUID(), meta: { profile: [`${NRCES}Observation`] }, status: "final",
      category: [{ coding: [{ system: "http://terminology.hl7.org/CodeSystem/observation-category", code: "vital-signs" }] }],
      code: { coding: [{ system: LOINC, code: "85354-9", display: "Blood pressure panel" }], text: "Blood pressure" },
      subject: ref(patient), effectiveDateTime: when,
      component: [
        { code: { coding: [{ system: LOINC, code: "8480-6", display: "Systolic blood pressure" }] }, valueQuantity: { value: Number(bp[1]), unit: "mmHg", system: "http://unitsofmeasure.org", code: "mm[Hg]" } },
        { code: { coding: [{ system: LOINC, code: "8462-4", display: "Diastolic blood pressure" }] }, valueQuantity: { value: Number(bp[2]), unit: "mmHg", system: "http://unitsofmeasure.org", code: "mm[Hg]" } },
      ],
    });
  }
  return out.filter((r): r is Resource => !!r);
}

interface Section {
  title: string;
  code?: ReturnType<typeof snomed>;
  entries?: Resource[];
  text?: string;
}

function documentBundle(opts: { profile: string; type: ReturnType<typeof snomed>; title: string; date: string; patient: Resource; org: Resource; author: Resource | null; encounter?: Resource; sections: Section[]; extra?: Resource[] }) {
  const sections = opts.sections.filter((s) => s.entries?.length || s.text);
  const composition: Resource = {
    resourceType: "Composition",
    id: randomUUID(),
    meta: { profile: [`${NRCES}${opts.profile}`] },
    identifier: { system: "https://ndhm.in/phr", value: randomUUID() },
    status: "final",
    type: opts.type,
    subject: ref(opts.patient),
    ...(opts.encounter ? { encounter: ref(opts.encounter) } : {}),
    date: opts.date,
    author: [ref(opts.author ?? opts.org)],
    title: opts.title,
    custodian: ref(opts.org),
    section: sections.map((s) => ({
      title: s.title,
      ...(s.code ? { code: s.code } : {}),
      ...(s.text ? { text: narrative(s.text) } : {}),
      ...(s.entries?.length ? { entry: s.entries.map(ref) } : {}),
    })),
  };
  const resources = [composition, opts.patient, opts.org, ...(opts.author ? [opts.author] : []), ...(opts.encounter ? [opts.encounter] : []), ...sections.flatMap((s) => s.entries ?? []), ...(opts.extra ?? [])];
  return {
    resourceType: "Bundle",
    id: randomUUID(),
    meta: { versionId: "1", lastUpdated: new Date().toISOString(), profile: [`${NRCES}DocumentBundle`], security: [{ system: "http://terminology.hl7.org/CodeSystem/v3-Confidentiality", code: "V", display: "very restricted" }] },
    identifier: { system: "http://hip.in", value: randomUUID() },
    type: "document",
    timestamp: new Date().toISOString(),
    entry: resources.map((r) => ({ fullUrl: `urn:uuid:${r.id}`, resource: r })),
  };
}

const M = (m: string, r: string) => getRecordModel(m, r)!;
const DOCTOR_FIELDS = "fullName registrationNo hprId qualification";

/** The FHIR document for one care context, or null when its source record is gone. */
export async function careContextBundle(cc: CareContextRef, cfg: AbdmRuntime) {
  const org = organizationResource(cfg);

  if (cc.source === "lab_order") {
    const order = await LabOrder.findById(cc.sourceId).lean();
    if (!order) return null;
    const patientDoc = await M("patients", "patients").findById(order.patient).lean<Doc>();
    if (!patientDoc) return null;
    const patient = patientResource(patientDoc, cfg);
    const items = order.items.filter((i) => i.status === "Approved");
    const pathologist = items.find((i) => i.pathologistName);
    const author = practitionerResource(pathologist ? { _id: order._id, fullName: pathologist.pathologistName, registrationNo: pathologist.pathologistRegNo } : null);
    const collected = order.samples.find((s) => s.collectedAt)?.collectedAt ?? order.orderDate;
    const flag: Record<string, string> = { L: "Low", H: "High", LL: "Critical low", HH: "Critical high", A: "Abnormal" };
    const observations: Resource[] = [];
    const reports: Resource[] = items.map((item) => {
      const results = (item.results ?? []).filter((r) => r.value != null && r.value !== "").map((r): Resource => {
        const range = r.rangeText || (r.low != null || r.high != null ? `${r.low ?? ""}–${r.high ?? ""} ${r.unit ?? ""}`.trim() : r.normalValue);
        return {
          resourceType: "Observation", id: randomUUID(), meta: { profile: [`${NRCES}Observation`] }, status: "final",
          code: { text: r.name }, subject: ref(patient), effectiveDateTime: iso(collected),
          ...(r.resultType === "Numeric" && typeof r.numeric === "number" ? { valueQuantity: { value: r.numeric, ...(r.unit ? { unit: r.unit } : {}) } } : { valueString: String(r.value) }),
          ...(range ? { referenceRange: [{ text: String(range) }] } : {}),
          ...(r.flag ? { interpretation: [{ coding: [{ system: "http://terminology.hl7.org/CodeSystem/v3-ObservationInterpretation", code: r.flag, display: flag[r.flag] ?? r.flag }] }] } : {}),
        };
      });
      observations.push(...results);
      return {
        resourceType: "DiagnosticReport", id: randomUUID(), meta: { profile: [`${NRCES}DiagnosticReportLab`] }, status: "final",
        ...(item.categoryName ? { category: [{ text: item.categoryName }] } : {}),
        code: { text: item.testName }, subject: ref(patient), effectiveDateTime: iso(collected), issued: iso(item.approvedAt) ?? new Date().toISOString(),
        performer: [ref(org)], ...(author ? { resultsInterpreter: [ref(author)] } : {}),
        result: results.map(ref),
        ...(item.reportText || item.remarks ? { conclusion: [item.reportText, item.remarks].filter(Boolean).join("\n") } : {}),
      };
    });
    return documentBundle({
      profile: "DiagnosticReportRecord", type: snomed("721981007", "Diagnostic studies report"), title: "Diagnostic Report", date: iso(items[0]?.approvedAt) ?? iso(order.orderDate)!,
      patient, org, author, sections: [{ title: "Lab reports", code: snomed("721981007", "Diagnostic studies report"), entries: reports }], extra: observations,
    });
  }

  if (cc.source === "consultation" || cc.source === "opd_visit") {
    const isConsult = cc.source === "consultation";
    const rec = await M(isConsult ? "clinic" : "opd_ipd", isConsult ? "consultations" : "visits").findById(cc.sourceId).populate({ path: "doctor", select: DOCTOR_FIELDS }).lean<Doc>();
    if (!rec) return null;
    const patientDoc = await M("patients", "patients").findById(rec.patient).lean<Doc>();
    if (!patientDoc) return null;
    const patient = patientResource(patientDoc, cfg);
    const author = practitionerResource(rec.doctor as Doc | null);
    const when = iso(rec.visitDate) ?? iso(rec.createdAt)!;
    const encounter = encounterResource(patient, false, when);
    const complaints = lines(isConsult ? rec.complaints : rec.complaint).map((t) => condition(patient, t, false));
    const diagnosis = lines(rec.diagnosis).map((t) => condition(patient, t, true));
    const exam = [...vitals(patient, rec, when)];
    if (rec.examination) exam.push({ resourceType: "Observation", id: randomUUID(), meta: { profile: [`${NRCES}Observation`] }, status: "final", code: { text: "Examination findings" }, subject: ref(patient), effectiveDateTime: when, valueString: String(rec.examination) });
    const meds = lines(rec.prescription).map((t): Resource => ({
      resourceType: "MedicationRequest", id: randomUUID(), meta: { profile: [`${NRCES}MedicationRequest`] }, status: "active", intent: "order",
      medicationCodeableConcept: { text: t }, subject: ref(patient), authoredOn: when, ...(author ? { requester: ref(author) } : {}),
    }));
    const tests = String(rec.investigations ?? "").split(/\r?\n|,/).map((t) => t.replace(/^\s*(\d+[.)]|[-•*])\s*/, "").trim()).filter(Boolean).map((t): Resource => ({
      resourceType: "ServiceRequest", id: randomUUID(), meta: { profile: [`${NRCES}ServiceRequest`] }, status: "active", intent: "order",
      code: { text: t }, subject: ref(patient), authoredOn: when, ...(author ? { requester: ref(author) } : {}),
    }));
    const followUp: Resource[] = rec.followUpDate
      ? [{ resourceType: "Appointment", id: randomUUID(), meta: { profile: [`${NRCES}Appointment`] }, status: "proposed", description: "Follow-up visit", start: iso(rec.followUpDate), participant: [{ actor: ref(patient), status: "needs-action" }] }]
      : [];
    return documentBundle({
      profile: "OPConsultRecord", type: snomed("371530004", "Clinical consultation report"), title: "Consultation Report", date: when,
      patient, org, author, encounter,
      sections: [
        { title: "Chief complaints", code: snomed("422843007", "Chief complaint section"), entries: complaints },
        { title: "Physical examination", code: snomed("425044008", "Physical exam section"), entries: exam },
        { title: "Diagnosis", code: snomed("371529009", "History and physical report"), entries: diagnosis },
        { title: "Medications", code: snomed("721912009", "Medication summary document"), entries: meds },
        { title: "Investigation advice", code: snomed("721963009", "Order document"), entries: tests },
        { title: "Follow up", code: snomed("736271009", "Outpatient care plan"), entries: followUp },
        ...(rec.advice ? [{ title: "Advice", text: String(rec.advice) }] : []),
      ],
    });
  }

  if (cc.source === "admission") {
    const rec = await M("opd_ipd", "admissions").findById(cc.sourceId).populate({ path: "doctor", select: DOCTOR_FIELDS }).lean<Doc>();
    if (!rec) return null;
    const patientDoc = await M("patients", "patients").findById(rec.patient).lean<Doc>();
    if (!patientDoc) return null;
    const patient = patientResource(patientDoc, cfg);
    const author = practitionerResource(rec.doctor as Doc | null);
    const encounter = encounterResource(patient, true, rec.admissionDate, rec.dischargeDate);
    const diagnosis = lines(rec.diagnosis).map((t) => condition(patient, t, true));
    return documentBundle({
      profile: "DischargeSummaryRecord", type: snomed("373942005", "Discharge summary"), title: "Discharge Summary", date: iso(rec.dischargeDate) ?? iso(rec.updatedAt)!,
      patient, org, author, encounter,
      sections: [
        { title: "Diagnosis", code: snomed("422843007", "Chief complaint section"), entries: diagnosis },
        { title: "Admission details", text: `Admitted ${day(rec.admissionDate) ?? ""} to ${rec.ward ?? ""}, bed ${rec.bedNumber ?? ""}; discharged ${day(rec.dischargeDate) ?? ""}.` },
      ],
    });
  }
  return null;
}
