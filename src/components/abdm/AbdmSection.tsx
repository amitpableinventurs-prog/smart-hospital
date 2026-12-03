"use client";

import { ClipboardList, Download, FileCheck2, IdCard, Plus, RefreshCw, ScanLine, Send, ShieldCheck, UserPlus } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useId, useState } from "react";
import { ApiClientError, api, qs } from "@/lib/client";
import { CONSENT_PURPOSES, HI_TYPE_LABELS, type AbhaFlowView } from "@/lib/abdm/shared";
import { formatDate, formatDateTime } from "@/lib/format";
import type { FieldDef } from "@/lib/modules";
import { useApiQuery } from "@/lib/useApi";
import { RefSelect } from "../RecordForm";
import { TableCard } from "../TableCard";
import { Alert, Badge, Button, Card, CardHeader, EmptyState, ErrorState, Field, Modal, Pagination, Spinner, StatCard, cx, errorRing, inputClass, statusTone, useToast } from "../ui";
import { AbhaProfileCard, AbhaWizard } from "./AbhaWizard";
import { useAbdmStatus } from "./AbdmPatientCard";
import { FhirViewer } from "./FhirViewer";

const PATIENT_FIELD: FieldDef = { name: "patient", label: "Patient", type: "ref", ref: "patients.patients" };
const DOCTOR_FIELD: FieldDef = { name: "doctor", label: "Doctor", type: "ref", ref: "doctors.doctors" };
const isoDay = (d: Date) => d.toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });

/** ABDM module tabs: ABHA desk, Scan & Share, shared records (HIP), record requests (HIU), gateway activity. */
export function AbdmSection({ section }: { section: string }) {
  const status = useAbdmStatus();
  if (!status) return <Spinner label="Loading ABDM…" />;
  if (!status.enabled) {
    return (
      <Card>
        <EmptyState
          title="ABDM is not switched on"
          description="The super admin enters the ABDM client ID, secret and HFR facility ID under Super Admin → ABDM Integration. Until then ABHA and record exchange are unavailable."
        />
      </Card>
    );
  }
  return (
    <div className="space-y-4">
      {status.environment === "sandbox" && <Alert tone="amber">Connected to the ABDM <b>sandbox</b>. Use test ABHAs only — nothing here reaches real patients.</Alert>}
      {section === "abha" ? <AbhaDesk /> : section === "share" ? <ScanShare /> : section === "hip" ? <HipActivity /> : section === "hiu" ? <ConsentRequests hiuReady={status.hiuReady} /> : section === "activity" ? <GatewayLog /> : null}
    </div>
  );
}

/* ======================= ABHA desk ======================= */

function AbhaDesk() {
  const router = useRouter();
  const toast = useToast();
  const [wizard, setWizard] = useState(false);
  const [flow, setFlow] = useState<AbhaFlowView | null>(null);
  const [patient, setPatient] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function link() {
    if (!flow || !patient) return;
    setBusy(true);
    setError(null);
    try {
      const { data } = await api<{ patientId: string }>("/api/abdm/abha", { method: "POST", body: { action: "link", flowId: flow.id, patientId: patient } });
      toast("ABHA linked");
      router.push(`/patients/${data.patientId}`);
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  }

  return (
    <>
      <div className="grid gap-4 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader title="Verify or create an ABHA" description="ABHA (Ayushman Bharat Health Account) is the patient's 14-digit health ID. Verify an existing one with OTP, or create one with Aadhaar OTP." />
          <div className="space-y-4 p-5">
            {error && <Alert>{error}</Alert>}
            {!flow ? (
              <Button onClick={() => setWizard(true)}><IdCard className="size-4" /> Start</Button>
            ) : (
              <>
                {flow.profile && <AbhaProfileCard profile={flow.profile} />}
                {flow.existingPatient ? (
                  <Alert tone="green">
                    Already registered as <Link className="font-medium underline" href={`/patients/${flow.existingPatient.id}`}>{flow.existingPatient.name} ({flow.existingPatient.code})</Link>.
                  </Alert>
                ) : (
                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="rounded-xl p-4 ring-1 ring-slate-200">
                      <p className="mb-2 text-sm font-medium text-slate-800">New to this hospital</p>
                      <Link href={`/patients/new?abhaFlow=${flow.id}`}><Button><UserPlus className="size-4" /> Register patient</Button></Link>
                    </div>
                    <div className="space-y-2 rounded-xl p-4 ring-1 ring-slate-200">
                      <p className="text-sm font-medium text-slate-800">Already registered</p>
                      <RefSelect id="abha-desk-patient" field={PATIENT_FIELD} value={patient} onChange={setPatient} className={inputClass} />
                      <Button variant="secondary" loading={busy} disabled={!patient} onClick={link}>Link ABHA</Button>
                    </div>
                  </div>
                )}
                <Button variant="ghost" onClick={() => { setFlow(null); setPatient(""); setWizard(true); }}>Next patient</Button>
              </>
            )}
          </div>
        </Card>
        <Card>
          <CardHeader title="What linking does" />
          <ul className="list-disc space-y-2 p-5 pl-9 text-sm text-slate-600">
            <li>Consultations, completed OPD visits, discharge summaries and reported lab orders appear in the patient&apos;s ABHA app (PHR).</li>
            <li>Other hospitals can see them only when the patient grants consent in the app.</li>
            <li>Aadhaar numbers and OTPs are sent to ABDM encrypted and never stored here.</li>
          </ul>
        </Card>
      </div>
      <AbhaWizard open={wizard} onClose={() => setWizard(false)} useLabel="Continue" onUse={(f) => setFlow(f)} />
    </>
  );
}

/* ======================= Scan & Share ======================= */

interface ShareRow {
  id: string;
  tokenNumber: number;
  context: string | null;
  status: string;
  note: string | null;
  acknowledged: boolean;
  ackError: string | null;
  createdAt: string | null;
  patient: { id: string; code: string; name: string } | null;
  profile: { abhaNumber: string | null; abhaAddress: string | null; name: string | null; gender: string | null; dob: string | null; yearOfBirth: number | null; mobile: string | null; address: string | null };
}

function ScanShare() {
  const toast = useToast();
  const [date, setDate] = useState(() => isoDay(new Date()));
  const q = useApiQuery<{ date: string; rows: ShareRow[] }>(`/api/abdm/shares${qs({ date })}`);
  const [match, setMatch] = useState<ShareRow | null>(null);
  const [patient, setPatient] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reload = q.reload;
  const today = date === isoDay(new Date());

  // Patients keep scanning at the counter: refresh today's queue every 20 seconds.
  useEffect(() => {
    if (!today) return;
    const t = setInterval(reload, 20_000);
    return () => clearInterval(t);
  }, [today, reload]);

  async function act(row: ShareRow, body: Record<string, unknown>) {
    setBusy(true);
    setError(null);
    try {
      const { data } = await api<{ message: string }>(`/api/abdm/shares/${row.id}`, { method: "POST", body });
      toast(data.message);
      setMatch(null);
      setPatient("");
      reload();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const d = q.data ?? q.stale;
  return (
    <>
      <Card className="flex flex-wrap items-center gap-3 p-4">
        <ScanLine className="size-5 text-brand-600" />
        <p className="flex-1 text-sm text-slate-600">Patients scan the facility QR (from the ABDM facility portal) with their ABHA app; they are registered and given a token here automatically.</p>
        <input type="date" value={date} max={isoDay(new Date())} onChange={(e) => e.target.value && setDate(e.target.value)} className={`${inputClass} w-auto`} aria-label="Date" />
        <Button variant="secondary" onClick={reload}><RefreshCw className="size-4" /></Button>
      </Card>
      {q.error && !d ? (
        <ErrorState message={q.error} onRetry={reload} />
      ) : !d ? (
        <Spinner />
      ) : (
        <TableCard
          title={`Scan & Share — ${formatDate(d.date)}`}
          description={`${d.rows.length} scan(s)`}
          headers={["Token", "Patient (from ABHA)", "Age / gender", "Mobile", "Status", ""]}
          empty="No one has scanned the QR on this day."
          rows={d.rows.map((r) => [
            <span key="t" className="text-lg font-semibold tabular-nums text-slate-900">{r.tokenNumber}</span>,
            <div key="p" className="text-left">
              <p className="font-medium text-slate-900">{r.profile.name ?? "—"}</p>
              <p className="font-mono text-xs text-slate-500">{r.profile.abhaNumber ?? r.profile.abhaAddress}</p>
            </div>,
            `${r.profile.yearOfBirth ? new Date().getFullYear() - r.profile.yearOfBirth : "—"} / ${r.profile.gender ?? "—"}`,
            r.profile.mobile ?? "—",
            <div key="s" className="flex flex-col items-end gap-0.5">
              <Badge tone={r.status === "Needs review" ? "amber" : r.status === "Dismissed" ? "slate" : "green"}>{r.status}</Badge>
              {r.patient && <Link className="text-xs text-brand-700 hover:underline" href={`/patients/${r.patient.id}`}>{r.patient.code}</Link>}
              {r.note && <span className="max-w-56 whitespace-normal text-xs text-slate-500">{r.note}</span>}
              {r.ackError && <span className="text-xs text-red-600">Token not sent to app</span>}
            </div>,
            r.status === "Needs review" ? (
              <div key="a" className="flex justify-end gap-1">
                <Link href={`/patients/new?share=${r.id}`}><Button variant="secondary" className="px-2.5 py-1.5">Register</Button></Link>
                <Button variant="secondary" className="px-2.5 py-1.5" onClick={() => { setError(null); setMatch(r); }}>Match</Button>
                <Button variant="ghost" className="px-2.5 py-1.5" disabled={busy} onClick={() => act(r, { action: "dismiss" })}>Dismiss</Button>
              </div>
            ) : null,
          ])}
        />
      )}
      <Modal
        open={!!match}
        onClose={() => setMatch(null)}
        title={`Match token ${match?.tokenNumber ?? ""} to a registered patient`}
        size="md"
        footer={
          <>
            <Button variant="secondary" onClick={() => setMatch(null)}>Cancel</Button>
            <Button loading={busy} disabled={!patient} onClick={() => match && act(match, { action: "match", patient })}>Match &amp; link ABHA</Button>
          </>
        }
      >
        <div className="space-y-3">
          {error && <Alert>{error}</Alert>}
          <p className="text-sm text-slate-600">{match?.profile.name} · {match?.profile.mobile ?? "no mobile"} · {match?.profile.abhaNumber ?? match?.profile.abhaAddress}</p>
          <RefSelect id="share-match" field={PATIENT_FIELD} value={patient} onChange={setPatient} className={inputClass} />
        </div>
      </Modal>
    </>
  );
}

/* ======================= HIP ======================= */

interface HipData {
  contexts: Record<string, number>;
  consents: { consentId: string; status: string; abhaAddress: string | null; hiuId: string | null; requesterName: string | null; purpose: string | null; hiTypes: string[]; careContexts: number; from: string | null; to: string | null; dataEraseAt: string | null; updatedAt: string | null }[];
  transfers: { transactionId: string; consentId: string; status: string; entries: number; delivered: number; error: string | null; createdAt: string | null; transferredAt: string | null }[];
  pagination: { page: number; limit: number; total: number; totalPages: number };
}

function HipActivity() {
  const [page, setPage] = useState(1);
  const q = useApiQuery<HipData>(`/api/abdm/hip${qs({ page })}`);
  const d = q.data ?? q.stale;
  if (q.error && !d) return <ErrorState message={q.error} onRetry={q.reload} />;
  if (!d) return <Spinner />;
  return (
    <div className="space-y-4">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard label="Records linked to ABHA" value={d.contexts.Linked ?? 0} icon={<FileCheck2 className="size-5" />} />
        <StatCard label="Waiting to link" value={(d.contexts.Pending ?? 0) + (d.contexts.Linking ?? 0)} tone="amber" icon={<RefreshCw className="size-5" />} />
        <StatCard label="Failed to link" value={d.contexts.Failed ?? 0} tone={d.contexts.Failed ? "red" : "slate"} icon={<ClipboardList className="size-5" />} />
        <StatCard label="Consents received" value={d.pagination.total} tone="slate" icon={<ShieldCheck className="size-5" />} />
      </div>
      <Card>
        <CardHeader title="Consents to share our records" description="Granted by patients in their ABHA app to other facilities (HIUs)." />
        <SimpleTable
          headers={["Requested by", "Patient", "Purpose", "Records", "Period", "Status"]}
          empty="No consents yet."
          rows={d.consents.map((c) => [
            <><p className="text-slate-900">{c.requesterName ?? "—"}</p><p className="font-mono text-xs text-slate-500">{c.hiuId}</p></>,
            <span key="c262" className="font-mono text-xs">{c.abhaAddress}</span>,
            c.purpose ?? "—",
            <>{c.careContexts} · <span className="text-xs text-slate-500">{c.hiTypes.map((t) => HI_TYPE_LABELS[t] ?? t).join(", ")}</span></>,
            <span key="c265" className="text-xs">{formatDate(c.from)} – {formatDate(c.to)}<br />erase {formatDate(c.dataEraseAt)}</span>,
            <Badge key="c266" tone={statusTone(c.status)}>{c.status}</Badge>,
          ])}
        />
        <Pagination pagination={d.pagination} onPage={setPage} />
      </Card>
      <TableCard
        title="Recent data transfers"
        description="Encrypted records sent to requesting facilities."
        headers={["When", "Transaction", "Records", "Status"]}
        empty="No transfers yet."
        rows={d.transfers.map((t) => [
          formatDateTime(t.createdAt),
          <span key="x" className="font-mono text-xs">{t.transactionId.slice(0, 8)}…</span>,
          `${t.delivered}/${t.entries}`,
          <span key="s" title={t.error ?? undefined}><Badge tone={statusTone(t.status)}>{t.status}</Badge></span>,
        ])}
      />
    </div>
  );
}

function SimpleTable({ headers, rows, empty }: { headers: string[]; rows: React.ReactNode[][]; empty: string }) {
  if (!rows.length) return <p className="px-5 py-4 text-sm text-slate-500">{empty}</p>;
  return (
    <div className="overflow-x-auto">
      <table className="min-w-full divide-y divide-slate-100 text-sm">
        <thead><tr>{headers.map((h) => <th key={h} className="whitespace-nowrap px-5 py-2 text-left text-xs font-semibold uppercase tracking-wide text-slate-500">{h}</th>)}</tr></thead>
        <tbody className="divide-y divide-slate-100">{rows.map((r, i) => <tr key={i}>{r.map((c, j) => <td key={j} className="px-5 py-2.5 align-top text-slate-700">{c}</td>)}</tr>)}</tbody>
      </table>
    </div>
  );
}

/* ======================= HIU ======================= */

interface RequestRow {
  id: string;
  code: string;
  abhaAddress: string;
  purpose: string;
  hiTypes: string[];
  from: string;
  to: string;
  dataEraseAt: string;
  requesterName: string | null;
  status: string;
  error: string | null;
  createdAt: string | null;
  createdByName: string | null;
  artefactCount: number;
  received: number;
}

interface RequestDetail extends RequestRow {
  patient: { id: string; code: string; name: string } | null;
  artefacts: { consentId: string; status: string | null; hipId: string | null; hiTypes: string[]; careContexts: number; from: string | null; to: string | null; dataEraseAt: string | null; dataStatus: string; error: string | null }[];
  records: { id: string; hipId: string | null; careContextReference: string | null; title: string | null; recordDate: string | null; receivedAt: string | null; eraseAt: string; error: string | null; bundle: unknown }[];
}

const REQUEST_STATUSES = ["Requested", "Granted", "Denied", "Expired", "Revoked", "Failed"];

function ConsentRequests({ hiuReady }: { hiuReady: boolean }) {
  const [page, setPage] = useState(1);
  const [status, setStatus] = useState("");
  const q = useApiQuery<{ rows: RequestRow[]; pagination: HipData["pagination"] }>(`/api/abdm/consent-requests${qs({ page, status })}`);
  const [creating, setCreating] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const d = q.data ?? q.stale;

  return (
    <>
      {!hiuReady && <Alert tone="amber">Records from other facilities are delivered to the bridge URL. The super admin must set a public HTTPS bridge URL first.</Alert>}
      <Card>
        <CardHeader
          title="Records requested from other facilities"
          description="The patient approves each request in their ABHA app. Received records are deleted automatically on the erase date."
          actions={
            <div className="flex gap-2">
              <select className={`${inputClass} w-auto`} value={status} onChange={(e) => { setStatus(e.target.value); setPage(1); }} aria-label="Status">
                <option value="">All statuses</option>
                {REQUEST_STATUSES.map((s) => <option key={s}>{s}</option>)}
              </select>
              <Button disabled={!hiuReady} onClick={() => setCreating(true)}><Plus className="size-4" /> New request</Button>
            </div>
          }
        />
        {q.error && !d ? (
          <ErrorState message={q.error} onRetry={q.reload} />
        ) : !d ? (
          <Spinner />
        ) : (
          <>
            <SimpleTable
              headers={["Request", "Patient (ABHA)", "Records", "Period", "Status", "Received"]}
              empty="No requests yet."
              rows={d.rows.map((r) => [
                <button key="c" className="text-left" onClick={() => setOpen(r.id)}>
                  <p className="font-mono text-xs font-semibold text-brand-700 hover:underline">{r.code}</p>
                  <p className="text-xs text-slate-500">{formatDateTime(r.createdAt)}{r.createdByName ? ` · ${r.createdByName}` : ""}</p>
                </button>,
                <span key="c366" className="font-mono text-xs">{r.abhaAddress}</span>,
                <span key="c367" className="text-xs">{r.hiTypes.map((t) => HI_TYPE_LABELS[t] ?? t).join(", ")}</span>,
                <span key="c368" className="text-xs">{formatDate(r.from)} – {formatDate(r.to)}</span>,
                <span key="c369" title={r.error ?? undefined}><Badge tone={statusTone(r.status)}>{r.status}</Badge></span>,
                r.artefactCount ? `${r.received}/${r.artefactCount} facilities` : "—",
              ])}
            />
            <Pagination pagination={d.pagination} onPage={setPage} />
          </>
        )}
      </Card>
      {creating && <NewConsentRequest onClose={() => setCreating(false)} onCreated={(id) => { setCreating(false); q.reload(); setOpen(id); }} />}
      {open && <RequestDetailModal id={open} onClose={() => { setOpen(null); q.reload(); }} />}
    </>
  );
}

function NewConsentRequest({ onClose, onCreated }: { onClose: () => void; onCreated: (id: string) => void }) {
  const ids = useId();
  const toast = useToast();
  const now = new Date();
  const [v, setV] = useState({
    patient: "", abhaAddress: "", purpose: "CAREMGT", hiTypes: ["OPConsultation", "DiagnosticReport", "DischargeSummary", "Prescription"] as string[],
    from: isoDay(new Date(now.getTime() - 5 * 365 * 86400_000)), to: isoDay(now), dataEraseAt: isoDay(new Date(now.getTime() + 30 * 86400_000)), doctor: "",
  });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (k: keyof typeof v, val: unknown) => setV((s) => ({ ...s, [k]: val }));
  const [minErase] = useState(() => isoDay(new Date(Date.now() + 86400_000)));

  async function submit() {
    setBusy(true);
    setError(null);
    setErrors({});
    try {
      // "to" is the end of that day, but never in the future.
      const to = new Date(`${v.to}T23:59:59+05:30`);
      const body = { ...v, from: new Date(`${v.from}T00:00:00+05:30`).toISOString(), to: (to > new Date() ? new Date() : to).toISOString(), dataEraseAt: new Date(`${v.dataEraseAt}T23:59:59+05:30`).toISOString() };
      const { data } = await api<{ id: string; code: string }>("/api/abdm/consent-requests", { method: "POST", body });
      toast(`Request ${data.code} sent. The patient approves it in their ABHA app.`);
      onCreated(data.id);
    } catch (e) {
      if (e instanceof ApiClientError && e.fields) setErrors(e.fields);
      setError((e as Error).message);
      setBusy(false);
    }
  }

  return (
    <Modal
      open
      onClose={onClose}
      title="Request health records"
      description="ABDM asks the patient to approve this in their ABHA app; records from every facility they choose are then sent here encrypted."
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>Cancel</Button>
          <Button loading={busy} onClick={submit}><Send className="size-4" /> Send request</Button>
        </>
      }
    >
      <div className="grid gap-4 sm:grid-cols-2">
        {error && <div className="sm:col-span-2"><Alert>{error}</Alert></div>}
        <Field label="Patient (optional)" htmlFor={`${ids}-p`} hint="A registered patient with a linked ABHA fills the ABHA address." error={errors.patient}>
          <RefSelect id={`${ids}-p`} field={PATIENT_FIELD} value={v.patient} onChange={(x) => set("patient", x)} className={inputClass} />
        </Field>
        <Field label="ABHA address" htmlFor={`${ids}-a`} hint="Leave blank to use the linked patient's" error={errors.abhaAddress}>
          <input id={`${ids}-a`} className={cx(inputClass, errorRing(errors.abhaAddress))} value={v.abhaAddress} onChange={(e) => set("abhaAddress", e.target.value)} placeholder="name@sbx" />
        </Field>
        <Field label="Purpose" htmlFor={`${ids}-pu`} required error={errors.purpose}>
          <select id={`${ids}-pu`} className={inputClass} value={v.purpose} onChange={(e) => set("purpose", e.target.value)}>
            {CONSENT_PURPOSES.map((p) => <option key={p.code} value={p.code}>{p.text}</option>)}
          </select>
        </Field>
        <Field label="Requesting doctor" htmlFor={`${ids}-d`} required hint="Needs an HPR ID or registration number" error={errors.doctor}>
          <RefSelect id={`${ids}-d`} field={DOCTOR_FIELD} value={v.doctor} onChange={(x) => set("doctor", x)} className={inputClass} />
        </Field>
        <fieldset className="sm:col-span-2">
          <legend className="mb-1.5 text-sm font-medium text-slate-700">Record types <span className="text-red-600">*</span></legend>
          <div className="flex flex-wrap gap-2">
            {Object.entries(HI_TYPE_LABELS).map(([k, label]) => (
              <label key={k} className={cx("flex cursor-pointer items-center gap-1.5 rounded-full px-3 py-1 text-sm ring-1 ring-inset", v.hiTypes.includes(k) ? "bg-brand-50 text-brand-800 ring-brand-300" : "text-slate-600 ring-slate-200")}>
                <input type="checkbox" className="sr-only" checked={v.hiTypes.includes(k)} onChange={(e) => set("hiTypes", e.target.checked ? [...v.hiTypes, k] : v.hiTypes.filter((t) => t !== k))} />
                {label}
              </label>
            ))}
          </div>
          {errors.hiTypes && <p className="mt-1 text-xs text-red-600">{errors.hiTypes}</p>}
        </fieldset>
        <Field label="Records from" htmlFor={`${ids}-f`} required error={errors.from}>
          <input id={`${ids}-f`} type="date" className={cx(inputClass, errorRing(errors.from))} value={v.from} max={v.to} onChange={(e) => set("from", e.target.value)} />
        </Field>
        <Field label="Records to" htmlFor={`${ids}-t`} required error={errors.to}>
          <input id={`${ids}-t`} type="date" className={cx(inputClass, errorRing(errors.to))} value={v.to} max={isoDay(new Date())} onChange={(e) => set("to", e.target.value)} />
        </Field>
        <Field label="Delete received records on" htmlFor={`${ids}-e`} required hint="Access ends and the records are erased on this date" error={errors.dataEraseAt}>
          <input id={`${ids}-e`} type="date" className={cx(inputClass, errorRing(errors.dataEraseAt))} value={v.dataEraseAt} min={minErase} onChange={(e) => set("dataEraseAt", e.target.value)} />
        </Field>
      </div>
    </Modal>
  );
}

function RequestDetailModal({ id, onClose }: { id: string; onClose: () => void }) {
  const toast = useToast();
  const q = useApiQuery<RequestDetail>(`/api/abdm/consent-requests/${id}`);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const d = q.data ?? q.stale;

  async function act(action: "status" | "fetch") {
    setBusy(action);
    setError(null);
    try {
      const { data } = await api<{ message: string }>(`/api/abdm/consent-requests/${id}`, { method: "POST", body: { action } });
      toast(`${data.message}. Refresh in a few seconds.`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  return (
    <Modal
      open
      onClose={onClose}
      size="xl"
      title={d ? `Consent request ${d.code}` : "Consent request"}
      description={d ? `${d.abhaAddress} · ${d.purpose}` : undefined}
      footer={
        <>
          <Button variant="ghost" className="mr-auto" onClick={q.reload}><RefreshCw className="size-4" /> Refresh</Button>
          <Button variant="secondary" loading={busy === "status"} onClick={() => act("status")}>Check status</Button>
          <Button loading={busy === "fetch"} disabled={d?.status !== "Granted"} onClick={() => act("fetch")}><Download className="size-4" /> Fetch records again</Button>
        </>
      }
    >
      {q.error && !d ? (
        <ErrorState message={q.error} onRetry={q.reload} />
      ) : !d ? (
        <Spinner />
      ) : (
        <div className="space-y-5">
          {error && <Alert>{error}</Alert>}
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <Badge tone={statusTone(d.status)}>{d.status}</Badge>
            {d.patient && <Link className="text-brand-700 hover:underline" href={`/patients/${d.patient.id}`}>{d.patient.name} ({d.patient.code})</Link>}
            <span className="text-slate-500">· {d.hiTypes.map((t) => HI_TYPE_LABELS[t] ?? t).join(", ")} · {formatDate(d.from)} – {formatDate(d.to)} · erase {formatDate(d.dataEraseAt)}</span>
          </div>
          {d.error && <Alert tone="amber">{d.error}</Alert>}
          {d.status === "Requested" && <p className="text-sm text-slate-600">Waiting for the patient to approve the request in their ABHA app.</p>}
          {d.artefacts.length > 0 && (
            <div>
              <p className="mb-1.5 text-sm font-semibold text-slate-800">Facilities sharing (consent artefacts)</p>
              <SimpleTable
                headers={["Facility (HIP)", "Records", "Consent", "Data"]}
                empty=""
                rows={d.artefacts.map((a) => [
                  <span key="c525" className="font-mono text-xs">{a.hipId ?? "…"}</span>,
                  `${a.careContexts} · ${a.hiTypes.map((t) => HI_TYPE_LABELS[t] ?? t).join(", ")}`,
                  <Badge key="c527" tone={statusTone(a.status ?? "")}>{a.status ?? "—"}</Badge>,
                  <span key="c528" title={a.error ?? undefined}><Badge tone={statusTone(a.dataStatus)}>{a.dataStatus}</Badge>{a.error && <p className="mt-0.5 max-w-xs text-xs text-red-600">{a.error}</p>}</span>,
                ])}
              />
            </div>
          )}
          <div className="space-y-3">
            <p className="text-sm font-semibold text-slate-800">Received records ({d.records.length})</p>
            {d.records.map((r) => (
              <div key={r.id} className="rounded-2xl p-4 ring-1 ring-slate-200">
                <p className="mb-2 text-xs text-slate-500">From {r.hipId ?? "—"} · {r.careContextReference} · received {formatDateTime(r.receivedAt)} · erased {formatDate(r.eraseAt)}</p>
                {r.bundle ? <FhirViewer bundle={r.bundle} /> : <Alert>{r.error ?? "Could not read this record"}</Alert>}
              </div>
            ))}
            {!d.records.length && <p className="text-sm text-slate-500">Nothing received yet.</p>}
          </div>
        </div>
      )}
    </Modal>
  );
}

/* ======================= gateway log ======================= */

interface Message { id: string; direction: string; kind: string; requestId: string | null; correlationId: string | null; httpStatus: number | null; ok: boolean; error: string | null; summary: string | null; at: string | null }

function GatewayLog() {
  const [page, setPage] = useState(1);
  const [failed, setFailed] = useState(false);
  const q = useApiQuery<Message[]>(`/api/abdm/messages${qs({ page, failed: failed ? 1 : undefined })}`);
  const rows = q.data ?? q.stale;
  return (
    <Card>
      <CardHeader
        title="Gateway activity"
        description="Calls to ABDM and callbacks received (no clinical content). Kept for 180 days."
        actions={
          <label className="flex items-center gap-2 text-sm text-slate-600">
            <input type="checkbox" checked={failed} onChange={(e) => { setFailed(e.target.checked); setPage(1); }} /> Failures only
          </label>
        }
      />
      {q.error && !rows ? (
        <ErrorState message={q.error} onRetry={q.reload} />
      ) : !rows ? (
        <Spinner />
      ) : (
        <>
          <SimpleTable
            headers={["When", "Direction", "Message", "Reference", "Result"]}
            empty="No activity yet."
            rows={rows.map((m) => [
              <span key="c579" className="whitespace-nowrap text-xs">{formatDateTime(m.at)}</span>,
              <Badge key="c580" tone={m.direction === "in" ? "violet" : "blue"}>{m.direction === "in" ? "From ABDM" : "To ABDM"}</Badge>,
              <span key="c581" className="font-mono text-xs">{m.kind}</span>,
              <span key="c582" className="font-mono text-xs text-slate-500">{m.correlationId ?? m.requestId?.slice(0, 8) ?? ""}</span>,
              m.ok ? <Badge tone="green">{m.httpStatus ?? "OK"}</Badge> : <span><Badge tone="red">{m.httpStatus ?? "Error"}</Badge> <span className="text-xs text-red-600">{m.error}</span></span>,
            ])}
          />
          <Pagination pagination={q.pagination} onPage={setPage} />
        </>
      )}
    </Card>
  );
}
