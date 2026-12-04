"use client";

import { FileDown } from "lucide-react";
import { useState } from "react";
import { formatDate, formatDateTime } from "@/lib/format";
import { Button } from "../ui";

/** Readable view of a FHIR R4 document bundle received from another facility (NRCeS profiles). */

type R = Record<string, unknown>;
const o = (v: unknown): R => (v && typeof v === "object" && !Array.isArray(v) ? (v as R) : {});
const a = (v: unknown): R[] => (Array.isArray(v) ? v.filter((x) => x && typeof x === "object") : []) as R[];
const str = (v: unknown) => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");

function concept(v: unknown): string {
  const c = o(v);
  return str(c.text) || a(c.coding).map((x) => str(x.display) || str(x.code)).filter(Boolean).join(", ");
}

function quantity(v: unknown) {
  const q = o(v);
  return [str(q.value), str(q.unit) || str(q.code)].filter(Boolean).join(" ");
}

function observationValue(r: R): string {
  if (r.valueQuantity) return quantity(r.valueQuantity);
  if (r.valueString) return str(r.valueString);
  if (r.valueCodeableConcept) return concept(r.valueCodeableConcept);
  if (r.valueBoolean !== undefined) return r.valueBoolean ? "Yes" : "No";
  if (r.component) return a(r.component).map((c) => `${concept(c.code)}: ${observationValue(c)}`).join("; ");
  return "";
}

function summary(r: R): { label: string; detail?: string; attachment?: { url: string; title: string } } {
  switch (r.resourceType) {
    case "Condition":
      return { label: concept(r.code) || "Condition", detail: [concept(r.clinicalStatus), r.recordedDate ? formatDate(str(r.recordedDate)) : ""].filter(Boolean).join(" · ") };
    case "Observation": {
      const range = a(r.referenceRange)[0];
      const ref = range ? [quantity(range.low), quantity(range.high)].filter(Boolean).join(" – ") || str(range.text) : "";
      const flag = a(r.interpretation).map(concept).join(", ");
      return { label: concept(r.code) || "Observation", detail: [observationValue(r), ref && `ref ${ref}`, flag].filter(Boolean).join(" · ") };
    }
    case "MedicationRequest":
    case "MedicationStatement":
      return { label: concept(r.medicationCodeableConcept) || str(o(r.medicationReference).display) || "Medication", detail: a(r.dosageInstruction).map((d) => str(d.text) || concept(d.timing)).join("; ") };
    case "DiagnosticReport":
      return { label: concept(r.code) || "Diagnostic report", detail: [str(r.conclusion), r.issued ? formatDateTime(str(r.issued)) : ""].filter(Boolean).join(" · ") };
    case "ServiceRequest":
      return { label: concept(r.code) || "Investigation advised", detail: str(r.status) };
    case "Procedure":
      return { label: concept(r.code) || "Procedure", detail: str(r.performedDateTime) ? formatDate(str(r.performedDateTime)) : "" };
    case "AllergyIntolerance":
      return { label: concept(r.code) || "Allergy", detail: concept(r.clinicalStatus) };
    case "Immunization":
      return { label: concept(r.vaccineCode) || "Immunization", detail: str(r.occurrenceDateTime) ? formatDate(str(r.occurrenceDateTime)) : "" };
    case "Appointment":
      return { label: "Follow-up", detail: [str(r.description), str(r.start) ? formatDateTime(str(r.start)) : ""].filter(Boolean).join(" · ") };
    case "Encounter":
      return { label: "Encounter", detail: [concept(o(r.class)) || str(o(r.class).display) || str(o(r.class).code), str(o(r.period).start) ? formatDate(str(o(r.period).start)) : ""].filter(Boolean).join(" · ") };
    case "DocumentReference":
    case "Binary": {
      const att = r.resourceType === "Binary" ? { contentType: r.contentType, data: r.data, title: "Document" } : o(a(r.content)[0]?.attachment);
      const data = str(att.data);
      const type = str(att.contentType) || "application/octet-stream";
      return { label: str(att.title) || concept(r.type) || "Document", attachment: data ? { url: `data:${type};base64,${data}`, title: str(att.title) || "document" } : undefined };
    }
    default:
      return { label: String(r.resourceType ?? "Entry"), detail: concept(r.code) };
  }
}

export function FhirViewer({ bundle }: { bundle: unknown }) {
  const [raw, setRaw] = useState(false);
  const b = o(bundle);
  const entries = a(b.entry);
  const byRef = new Map<string, R>();
  for (const e of entries) {
    const res = o(e.resource);
    if (str(e.fullUrl)) byRef.set(str(e.fullUrl), res);
    if (res.resourceType && res.id) byRef.set(`${res.resourceType}/${res.id}`, res);
  }
  const composition = entries.map((e) => o(e.resource)).find((r) => r.resourceType === "Composition");
  const patient = entries.map((e) => o(e.resource)).find((r) => r.resourceType === "Patient");
  const authors = a(composition?.author).map((x) => str(x.display) || concept(byRef.get(str(x.reference))?.name) || str(a(byRef.get(str(x.reference))?.name)[0]?.text)).filter(Boolean);
  const sections = a(composition?.section);

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div>
          <p className="font-semibold text-slate-900">{str(composition?.title) || "Health record"}</p>
          <p className="text-xs text-slate-500">
            {[composition?.date ? formatDateTime(str(composition.date)) : "", authors.join(", "), patient ? str(a(patient.name)[0]?.text) : ""].filter(Boolean).join(" · ")}
          </p>
        </div>
        <Button variant="ghost" className="text-xs" onClick={() => setRaw((v) => !v)}>{raw ? "Readable view" : "FHIR JSON"}</Button>
      </div>
      {raw ? (
        <pre className="max-h-96 overflow-auto rounded-xl bg-slate-950 p-3 text-xs text-slate-100">{JSON.stringify(bundle, null, 2)}</pre>
      ) : sections.length ? (
        sections.map((s, i) => (
          <div key={i} className="rounded-xl ring-1 ring-slate-200">
            <p className="border-b border-slate-100 bg-slate-50 px-3 py-1.5 text-xs font-semibold uppercase tracking-wide text-slate-600">{str(s.title) || concept(s.code) || "Section"}</p>
            <ul className="divide-y divide-slate-100">
              {a(s.entry).map((ref, j) => {
                const res = byRef.get(str(ref.reference));
                if (!res) return null;
                const sum = summary(res);
                return (
                  <li key={j} className="flex items-start justify-between gap-3 px-3 py-2 text-sm">
                    <div className="min-w-0">
                      <p className="text-slate-900">{sum.label}</p>
                      {sum.detail && <p className="text-xs text-slate-500">{sum.detail}</p>}
                    </div>
                    {sum.attachment && (
                      <a href={sum.attachment.url} download={sum.attachment.title} className="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-brand-700 hover:underline">
                        <FileDown className="size-3.5" /> Download
                      </a>
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
        ))
      ) : (
        <p className="text-sm text-slate-500">This record has no readable sections. Use the FHIR JSON view.</p>
      )}
    </div>
  );
}
