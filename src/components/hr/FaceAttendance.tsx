"use client";

import { Ban, Check, Copy, ExternalLink, Link2, Pencil, Plus, ScanFace, Search, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api, qs } from "@/lib/client";
import { descriptorDistance, loadFaceApi, readFace, startCamera, stopCamera } from "@/lib/face-client";
import { formatDateTime, timeAgo } from "@/lib/format";
import { useApiQuery } from "@/lib/useApi";
import { FormModal } from "../FormModal";
import { Alert, Badge, Button, Card, CardHeader, ConfirmDialog, EmptyState, ErrorState, Modal, Pagination, Spinner, cx, inputClass, useDebounced, useToast } from "../ui";

/* Face kiosks (camera attendance in the browser) and employees' face enrolment. */

interface Kiosk {
  id: string;
  name: string;
  location: string | null;
  token: string;
  status: "Active" | "Disabled";
  lastSeenAt: string | null;
  lastIp: string | null;
  lastPunchAt: string | null;
  punchCount: number;
}
interface KiosksData {
  kiosks: Kiosk[];
  enrolled: number;
}
interface FaceStaff {
  id: string;
  code: string | null;
  name: string;
  designation: string | null;
  department: string | null;
  enrolled: boolean;
  samples: number;
  enrolledAt: string | null;
  enrolledByName: string | null;
}

const th = "whitespace-nowrap px-3 py-2.5 text-left text-xs font-semibold uppercase tracking-wide text-slate-500";
const kioskUrl = (k: Kiosk) => `${window.location.origin}/kiosk/${k.token}`;
/** An open kiosk checks in every few minutes. */
const kioskOnline = (k: Kiosk) => !!k.lastSeenAt && Date.now() - new Date(k.lastSeenAt).getTime() < 10 * 60_000;

export function FaceAttendance({ refresh, onChanged }: { refresh: number; onChanged: () => void }) {
  const q = useApiQuery<KiosksData>(`/api/hr/biometric/kiosks${qs({ r: refresh || undefined })}`);
  const data = q.data ?? q.stale;
  return (
    <>
      {q.error && !data ? <ErrorState message={q.error} onRetry={q.reload} /> : !data ? <Spinner label="Loading kiosks…" /> : <Kiosks data={data} onChanged={() => { q.reload(); onChanged(); }} />}
      <Enrolment onChanged={q.reload} />
    </>
  );
}

/* ======================= Kiosks ======================= */

function Kiosks({ data, onChanged }: { data: KiosksData; onChanged: () => void }) {
  const toast = useToast();
  const [editing, setEditing] = useState<Kiosk | "new" | null>(null);
  const [relink, setRelink] = useState<Kiosk | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const secure = typeof window !== "undefined" && (window.isSecureContext || window.location.hostname === "localhost");

  async function save(k: Kiosk, patch: Partial<{ status: Kiosk["status"]; newLink: boolean }>) {
    setBusy(k.id);
    setError(null);
    try {
      await api("/api/hr/biometric/kiosks", { method: "POST", body: { id: k.id, name: k.name, location: k.location ?? "", status: k.status, ...patch } });
      toast(patch.newLink ? `New link issued for ${k.name}. Open it on the kiosk device; the old link has stopped working.` : patch.status === "Disabled" ? `${k.name} switched off` : `${k.name} switched on`);
      setRelink(null);
      onChanged();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  async function copy(k: Kiosk) {
    try {
      await navigator.clipboard.writeText(kioskUrl(k));
      toast("Kiosk link copied");
    } catch {
      setError(`Copy this link: ${kioskUrl(k)}`);
    }
  }

  return (
    <Card>
      <CardHeader
        title="Face kiosks"
        description="Any tablet or PC with a camera becomes an attendance point. It runs in the browser; no app or licence is needed."
        actions={<Button variant="secondary" onClick={() => setEditing("new")}><Plus className="size-4" /> Add kiosk</Button>}
      />
      <div className="border-b border-slate-100 bg-slate-50/60 px-5 py-3 text-sm text-slate-600">
        <p>
          Add a kiosk, then open its link in Chrome or Edge on the device at the gate or staff room and allow the camera. Employees stand in front of it; the first
          recognition of the day is <b>In</b> and the last is <b>Out</b>. {data.enrolled} employee{data.enrolled === 1 ? " has" : "s have"} a face enrolled (below).
        </p>
        <p className="mt-1 text-xs text-slate-500">
          The browser turns a face into 128 numbers with the open-source face-api library; only those numbers are stored, never a photo.
          Browsers allow the camera only over <b>https://</b> (or on the computer itself as localhost).
        </p>
      </div>
      {!secure && <div className="border-b border-slate-100 p-3"><Alert tone="amber">This page is open over plain HTTP, so the camera cannot be used for enrolment or kiosks here. Use the https:// address of this site.</Alert></div>}
      {error && <div className="border-b border-slate-100 p-3"><Alert>{error}</Alert></div>}
      {data.kiosks.length === 0 ? (
        <EmptyState title="No kiosks yet" description="Add one for each attendance point, e.g. Staff entrance." />
      ) : (
        <div className="overflow-x-auto">
          <table className="min-w-full divide-y divide-slate-100 text-sm">
            <thead className="bg-slate-50/60">
              <tr>{["Kiosk", "Status", "Connection", "Last punch", "Punches", ""].map((h) => <th key={h} className={th}>{h}</th>)}</tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {data.kiosks.map((k) => (
                <tr key={k.id}>
                  <td className="px-3 py-2">
                    <div className="font-medium text-slate-900">{k.name}</div>
                    {k.location && <div className="text-xs text-slate-500">{k.location}</div>}
                  </td>
                  <td className="px-3 py-2"><Badge tone={k.status === "Active" ? "green" : "slate"}>{k.status}</Badge></td>
                  <td className="px-3 py-2 text-xs text-slate-600">
                    {kioskOnline(k) ? <span className="text-emerald-700">Open now</span> : k.lastSeenAt ? `Seen ${timeAgo(k.lastSeenAt)}` : "Never opened"}
                    {k.lastIp && <div className="font-mono text-slate-400">{k.lastIp}</div>}
                  </td>
                  <td className="px-3 py-2 tabular-nums text-slate-700">{k.lastPunchAt ?? "—"}</td>
                  <td className="px-3 py-2 tabular-nums text-slate-700">{k.punchCount.toLocaleString("en-IN")}</td>
                  <td className="px-3 py-2">
                    <div className="flex justify-end gap-1.5">
                      {k.status === "Active" && (
                        <>
                          <Button variant="secondary" onClick={() => copy(k)} title="Copy the kiosk link"><Copy className="size-4" /> Link</Button>
                          <a href={`/kiosk/${k.token}`} target="_blank" rel="noopener noreferrer" className="inline-flex items-center rounded-lg px-2 text-slate-500 hover:bg-slate-100 hover:text-slate-800" title="Open the kiosk here" aria-label={`Open ${k.name}`}><ExternalLink className="size-4" /></a>
                        </>
                      )}
                      {k.status === "Active"
                        ? <Button variant="secondary" onClick={() => save(k, { status: "Disabled" })} loading={busy === k.id}><Ban className="size-4" /> Disable</Button>
                        : <Button onClick={() => save(k, { status: "Active" })} loading={busy === k.id}><Check className="size-4" /> Enable</Button>}
                      <Button variant="ghost" onClick={() => setRelink(k)} title="Issue a new link (the old one stops working)" aria-label={`New link for ${k.name}`}><Link2 className="size-4" /></Button>
                      <Button variant="ghost" onClick={() => setEditing(k)} aria-label={`Edit ${k.name}`}><Pencil className="size-4" /></Button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {editing && (
        <FormModal
          title={editing === "new" ? "Add face kiosk" : `Edit ${editing.name}`}
          confirmLabel="Save"
          fields={[
            { name: "name", label: "Name", required: true, maxLength: 60, placeholder: "e.g. Staff entrance", defaultValue: editing === "new" ? "" : editing.name },
            { name: "location", label: "Location", maxLength: 80, placeholder: "e.g. Ground floor, near the lifts", defaultValue: editing === "new" ? "" : editing.location ?? "" },
          ]}
          onSubmit={async (v) => {
            await api("/api/hr/biometric/kiosks", { method: "POST", body: { ...(editing === "new" ? {} : { id: editing.id, status: editing.status }), ...v } });
            toast(editing === "new" ? "Kiosk added. Copy its link and open it on the kiosk device." : "Kiosk saved");
            setEditing(null);
            onChanged();
          }}
          onClose={() => setEditing(null)}
        />
      )}
      <ConfirmDialog
        open={!!relink}
        title={`New link for ${relink?.name ?? "kiosk"}?`}
        confirmLabel="Issue new link"
        message="Use this if the link was shared with someone who should not have it. The kiosk device must then be opened with the new link."
        loading={!!relink && busy === relink.id}
        error={null}
        onConfirm={() => relink && save(relink, { newLink: true })}
        onClose={() => setRelink(null)}
      />
    </Card>
  );
}

/* ======================= Enrolment ======================= */

function Enrolment({ onChanged }: { onChanged: () => void }) {
  const toast = useToast();
  const [search, setSearch] = useState("");
  const [enrolled, setEnrolled] = useState("");
  const [page, setPage] = useState(1);
  const debounced = useDebounced(search);
  const q = useApiQuery<FaceStaff[]>(`/api/hr/biometric/faces${qs({ search: debounced, enrolled, page })}`);
  const rows = q.data ?? q.stale ?? [];
  const [enrolling, setEnrolling] = useState<FaceStaff | null>(null);
  const [removing, setRemoving] = useState<FaceStaff | null>(null);
  const [busy, setBusy] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);

  async function remove() {
    if (!removing) return;
    setBusy(true);
    setRemoveError(null);
    try {
      await api(`/api/hr/biometric/faces${qs({ staffId: removing.id })}`, { method: "DELETE" });
      toast(`Face of ${removing.name} removed`);
      setRemoving(null);
      q.reload();
      onChanged();
    } catch (e) {
      setRemoveError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card>
      <CardHeader title="Face enrolment" description="Enrol each employee once with the camera here. Re-enrol after a big change in appearance." />
      <div className="grid gap-3 border-b border-slate-100 p-4 sm:grid-cols-3">
        <div className="relative sm:col-span-2">
          <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-slate-400" aria-hidden />
          <input value={search} onChange={(e) => { setSearch(e.target.value); setPage(1); }} placeholder="Employee name, ID, designation or department…" className={cx(inputClass, "pl-9")} aria-label="Search employees" />
        </div>
        <select value={enrolled} onChange={(e) => { setEnrolled(e.target.value); setPage(1); }} className={inputClass} aria-label="Enrolment">
          <option value="">All employees</option>
          <option value="no">Not enrolled</option>
          <option value="yes">Enrolled</option>
        </select>
      </div>
      {q.error && !q.stale ? (
        <ErrorState message={q.error} onRetry={q.reload} />
      ) : q.loading && !q.stale ? (
        <Spinner label="Loading employees…" />
      ) : rows.length === 0 ? (
        <EmptyState title="No employees found" description={search || enrolled ? "Try a different search." : "Add employees under HR → Employees."} />
      ) : (
        <div className="overflow-x-auto">
          <table className="min-w-full divide-y divide-slate-100 text-sm">
            <thead className="bg-slate-50/60">
              <tr>{["Employee", "Face", ""].map((h) => <th key={h} className={th}>{h}</th>)}</tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {rows.map((s) => (
                <tr key={s.id}>
                  <td className="px-3 py-2">
                    <span className="font-medium text-slate-900">{s.name}</span> <span className="font-mono text-xs text-slate-500">{s.code}</span>
                    <div className="text-xs text-slate-500">{[s.designation, s.department].filter(Boolean).join(" · ")}</div>
                  </td>
                  <td className="px-3 py-2 text-xs">
                    {s.enrolled ? (
                      <><Badge tone="green">Enrolled</Badge><div className="mt-0.5 text-slate-500">{formatDateTime(s.enrolledAt)}{s.enrolledByName ? ` · ${s.enrolledByName}` : ""}</div></>
                    ) : (
                      <Badge tone="slate">Not enrolled</Badge>
                    )}
                  </td>
                  <td className="px-3 py-2">
                    <div className="flex justify-end gap-1.5">
                      <Button variant={s.enrolled ? "secondary" : "primary"} onClick={() => setEnrolling(s)}><ScanFace className="size-4" /> {s.enrolled ? "Re-enrol" : "Enrol face"}</Button>
                      {s.enrolled && <Button variant="ghost" className="text-red-600" onClick={() => { setRemoveError(null); setRemoving(s); }} aria-label={`Remove the face of ${s.name}`}><Trash2 className="size-4" /></Button>}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <Pagination pagination={q.pagination} onPage={setPage} />
      {enrolling && <EnrolModal staff={enrolling} onClose={() => setEnrolling(null)} onDone={() => { toast(`Face of ${enrolling.name} enrolled. They can now use any face kiosk.`); setEnrolling(null); q.reload(); onChanged(); }} />}
      <ConfirmDialog
        open={!!removing}
        danger
        title={`Remove the face of ${removing?.name ?? "this employee"}?`}
        confirmLabel="Remove"
        message="They can no longer mark attendance at a face kiosk until enrolled again. Punches already recorded are kept."
        loading={busy}
        error={removeError}
        onConfirm={remove}
        onClose={() => setRemoving(null)}
      />
    </Card>
  );
}

const SAMPLES = 3;
const PROMPTS = ["Look straight at the camera", "Turn your head slightly to one side", "Turn your head slightly to the other side"];

function EnrolModal({ staff, onClose, onDone }: { staff: FaceStaff; onClose: () => void; onDone: () => void }) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [status, setStatus] = useState<"starting" | "ready" | "capturing" | "saving">("starting");
  const [error, setError] = useState<string | null>(null);
  const [hint, setHint] = useState<string | null>(null);
  const [samples, setSamples] = useState<number[][]>([]);

  useEffect(() => {
    let stream: MediaStream | null = null;
    let cancelled = false;
    (async () => {
      try {
        stream = await startCamera(videoRef.current!);
        if (cancelled) return stopCamera(stream);
        await loadFaceApi();
        if (!cancelled) setStatus("ready");
      } catch (e) {
        if (!cancelled) setError((e as Error).message);
      }
    })();
    return () => {
      cancelled = true;
      stopCamera(stream);
    };
  }, []);

  // Capture: one good sample per prompt, a moment apart.
  useEffect(() => {
    if (status !== "capturing") return;
    let stop = false;
    let timer: ReturnType<typeof setTimeout>;
    const taken: number[][] = [];
    let wait = 0;
    const step = async () => {
      if (stop) return;
      const face = await readFace(videoRef.current!).catch(() => null);
      if (stop) return;
      if (!face) setHint("No face found — face the camera in good light");
      else if (face.size < 0.2) setHint("Come a little closer");
      else if (face.score < 0.8) setHint("Hold still, in good light");
      else if (taken.length && descriptorDistance(taken[taken.length - 1], face.descriptor) < 0.08 && wait < 6) {
        // Nearly the same as the last sample: give them a moment to turn.
        wait++;
        setHint(PROMPTS[taken.length]);
      } else {
        taken.push(face.descriptor);
        wait = 0;
        setSamples([...taken]);
        setHint(taken.length < SAMPLES ? PROMPTS[taken.length] : null);
        if (taken.length >= SAMPLES) {
          setStatus("ready");
          return;
        }
      }
      timer = setTimeout(step, 700);
    };
    timer = setTimeout(step, 400);
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [status]);

  async function save() {
    setStatus("saving");
    setError(null);
    try {
      await api("/api/hr/biometric/faces", { method: "POST", body: { staffId: staff.id, descriptors: samples } });
      onDone();
    } catch (e) {
      setError((e as Error).message);
      setSamples([]);
      setStatus("ready");
    }
  }

  const done = samples.length >= SAMPLES;
  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      title={`Enrol face · ${staff.name}`}
      description="Only this employee should be in front of the camera. No photo is saved: only the face measurement."
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={status === "saving"}>Cancel</Button>
          {done ? (
            <>
              <Button variant="secondary" onClick={() => { setSamples([]); setHint(PROMPTS[0]); setStatus("capturing"); }} disabled={status === "saving"}>Retake</Button>
              <Button onClick={save} loading={status === "saving"}>Save face</Button>
            </>
          ) : (
            <Button onClick={() => { setSamples([]); setError(null); setHint(PROMPTS[0]); setStatus("capturing"); }} disabled={status !== "ready"} loading={status === "capturing"}>
              <ScanFace className="size-4" /> {status === "starting" ? "Starting camera…" : status === "capturing" ? "Capturing…" : "Start capture"}
            </Button>
          )}
        </>
      }
    >
      <div className="space-y-3">
        {error && <Alert>{error}</Alert>}
        <div className="relative mx-auto aspect-[4/3] w-full max-w-md overflow-hidden rounded-xl bg-slate-900">
          <video ref={videoRef} className="size-full -scale-x-100 object-cover" muted playsInline aria-label="Camera" />
          {status === "starting" && !error && <div className="absolute inset-0 flex items-center justify-center text-sm text-slate-300">Starting camera and face recognition…</div>}
        </div>
        <div className="flex items-center justify-center gap-2" aria-label={`${samples.length} of ${SAMPLES} samples`}>
          {Array.from({ length: SAMPLES }, (_, i) => (
            <span key={i} className={cx("size-3 rounded-full", i < samples.length ? "bg-emerald-500" : "bg-slate-200")} />
          ))}
        </div>
        <p className="min-h-5 text-center text-sm text-slate-600" aria-live="polite">
          {done ? "Samples captured. Save to finish, or retake." : status === "capturing" ? hint : status === "ready" ? "Press Start capture and follow the prompts." : ""}
        </p>
      </div>
    </Modal>
  );
}
