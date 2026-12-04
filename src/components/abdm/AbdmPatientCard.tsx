"use client";

import { BadgeCheck, Link2, MessageSquareText, RefreshCw, Unlink } from "lucide-react";
import { useState } from "react";
import { api } from "@/lib/client";
import { HI_TYPE_LABELS } from "@/lib/abdm/shared";
import { formatDate, formatDateTime } from "@/lib/format";
import { useApiQuery } from "@/lib/useApi";
import { Alert, Badge, Button, Card, CardHeader, ConfirmDialog, Modal, Spinner, useToast } from "../ui";
import { AbhaWizard } from "./AbhaWizard";

export interface AbdmStatus {
  enabled: boolean;
  environment: string;
  cmId: string;
  facilityName: string | null;
  hiuReady: boolean;
}

export function useAbdmStatus() {
  return useApiQuery<AbdmStatus>("/api/abdm/status").data;
}

interface Summary {
  link: { abhaNumber: string | null; abhaAddress: string | null; name: string | null; verifiedVia: string | null; linkedByName: string | null; linkedAt: string | null; linkTokenValid: boolean; tokenError: string | null } | null;
  counts: Record<string, number>;
  careContexts: { id: string; referenceNumber: string; display: string; hiType: string; recordDate: string | null; status: string; linkedVia: string | null; linkedAt: string | null; error: string | null }[];
}

const TONE: Record<string, "green" | "amber" | "red" | "violet"> = { Linked: "green", Pending: "amber", Linking: "violet", Failed: "red" };

/** ABHA panel on the patient page: link / unlink the ABHA and see which records are shared with it. */
export function AbdmPatientCard({ patientId, patientName, onChanged }: { patientId: string; patientName: string; onChanged: () => void }) {
  const status = useAbdmStatus();
  const q = useApiQuery<Summary>(status?.enabled ? `/api/abdm/patients/${patientId}` : null);
  const toast = useToast();
  const [wizard, setWizard] = useState(false);
  const [records, setRecords] = useState(false);
  const [confirmUnlink, setConfirmUnlink] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (!status?.enabled) return null;
  const s = q.data ?? q.stale;

  async function act(action: "sync" | "sms" | "unlink") {
    setBusy(action);
    setError(null);
    try {
      const { data } = await api<{ message?: string }>(`/api/abdm/patients/${patientId}`, { method: "POST", body: { action } });
      if (data.message) toast(data.message);
      setConfirmUnlink(false);
      q.reload();
      if (action === "unlink") onChanged();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  return (
    <Card>
      <CardHeader title="ABHA (ABDM)" description={status.environment === "sandbox" ? "Sandbox — test data only" : undefined} />
      <div className="space-y-3 p-5">
        {error && <Alert>{error}</Alert>}
        {!s ? (
          q.error ? <Alert>{q.error}</Alert> : <Spinner label="Loading ABHA…" />
        ) : s.link ? (
          <>
            <div className="flex items-start gap-2">
              <BadgeCheck className="mt-0.5 size-5 shrink-0 text-emerald-600" />
              <div className="min-w-0 text-sm">
                <p className="font-mono text-slate-900">{s.link.abhaNumber}</p>
                {s.link.abhaAddress && <p className="font-mono text-xs text-slate-500">{s.link.abhaAddress}</p>}
                <p className="mt-1 text-xs text-slate-500">{s.link.verifiedVia ?? "Verified"}{s.link.linkedByName ? ` · by ${s.link.linkedByName}` : ""}{s.link.linkedAt ? ` · ${formatDate(s.link.linkedAt)}` : ""}</p>
              </div>
            </div>
            <button type="button" onClick={() => setRecords(true)} className="flex w-full flex-wrap gap-1.5 rounded-xl bg-slate-50 p-2.5 text-left ring-1 ring-inset ring-slate-200 hover:bg-slate-100">
              <span className="w-full text-xs font-medium text-slate-600">Records shared with the ABHA app</span>
              {(["Linked", "Pending", "Linking", "Failed"] as const).filter((k) => s.counts[k]).map((k) => <Badge key={k} tone={TONE[k]}>{s.counts[k]} {k.toLowerCase()}</Badge>)}
              {!s.careContexts.length && <span className="text-xs text-slate-500">None yet</span>}
            </button>
            {s.link.tokenError && <p className="text-xs text-red-600">Linking: {s.link.tokenError}</p>}
            <div className="flex flex-wrap gap-2">
              <Button variant="secondary" loading={busy === "sync"} onClick={() => act("sync")} title="Link new or failed records now"><RefreshCw className="size-4" /> Sync records</Button>
              <Button variant="ghost" className="text-red-600" onClick={() => setConfirmUnlink(true)}><Unlink className="size-4" /> Unlink</Button>
            </div>
          </>
        ) : (
          <>
            <p className="text-sm text-slate-600">No ABHA linked. Linking lets the patient see this hospital&apos;s reports in their ABHA app, and share them with other doctors.</p>
            <div className="flex flex-wrap gap-2">
              <Button onClick={() => setWizard(true)}><Link2 className="size-4" /> Link / create ABHA</Button>
              <Button variant="secondary" loading={busy === "sms"} onClick={() => act("sms")} title="ABDM sends the patient an SMS to find and link their records from their ABHA app">
                <MessageSquareText className="size-4" /> Send link SMS
              </Button>
            </div>
          </>
        )}
      </div>

      <AbhaWizard open={wizard} onClose={() => setWizard(false)} patientId={patientId} patientName={patientName} onLinked={() => { toast("ABHA linked. Records will be shared with the patient's ABHA app."); q.reload(); onChanged(); }} />

      <ConfirmDialog
        open={confirmUnlink}
        title="Unlink ABHA?"
        message="The ABHA number is removed from this patient. Records already linked stay in the patient's ABHA app; the patient can remove them there."
        confirmLabel="Unlink"
        danger
        loading={busy === "unlink"}
        error={error}
        onConfirm={() => act("unlink")}
        onClose={() => setConfirmUnlink(false)}
      />

      <Modal open={records} onClose={() => setRecords(false)} title="Records linked to ABHA" description="Each consultation, completed OPD visit, discharge and reported lab order is shared as one record." size="xl">
        {s && (
          <div className="overflow-x-auto">
            <table className="min-w-full divide-y divide-slate-100 text-sm">
              <thead>
                <tr className="text-left text-xs font-semibold uppercase tracking-wide text-slate-500">
                  <th className="px-3 py-2">Record</th><th className="px-3 py-2">Type</th><th className="px-3 py-2">Date</th><th className="px-3 py-2">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {s.careContexts.map((c) => (
                  <tr key={c.id}>
                    <td className="px-3 py-2"><p className="text-slate-900">{c.display}</p><p className="font-mono text-xs text-slate-500">{c.referenceNumber}</p></td>
                    <td className="px-3 py-2 text-slate-600">{HI_TYPE_LABELS[c.hiType] ?? c.hiType}</td>
                    <td className="px-3 py-2 text-slate-600">{formatDate(c.recordDate)}</td>
                    <td className="px-3 py-2">
                      <Badge tone={TONE[c.status] ?? "slate"}>{c.status}</Badge>
                      {c.linkedAt && <p className="mt-0.5 text-xs text-slate-500">{c.linkedVia === "Patient" ? "By patient" : "By hospital"} · {formatDateTime(c.linkedAt)}</p>}
                      {c.error && <p className="mt-0.5 max-w-xs text-xs text-red-600">{c.error}</p>}
                    </td>
                  </tr>
                ))}
                {!s.careContexts.length && <tr><td colSpan={4} className="px-3 py-4 text-slate-500">No shareable records yet.</td></tr>}
              </tbody>
            </table>
          </div>
        )}
      </Modal>
    </Card>
  );
}
