"use client";

import { BadgeCheck, Clock, Download, IdCard, KeyRound, RotateCw, ShieldCheck, UserPlus } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useId, useState } from "react";
import { ApiClientError, api } from "@/lib/client";
import { ABHA_LOGIN_METHODS, type AbhaFlowView, type AbhaLoginMethod, type AbhaProfileView } from "@/lib/abdm/shared";
import { formatDate } from "@/lib/format";
import { Alert, Badge, Button, Field, Modal, cx, errorRing, inputClass } from "../ui";

type Mode = "verify" | "create";

/**
 * Verify an existing ABHA (OTP) or create one with Aadhaar OTP.
 * - With `patientId`, the verified ABHA is linked to that patient.
 * - With `onUse`, the verified profile is handed back (e.g. to prefill registration).
 * Aadhaar numbers and OTPs are never stored on the server. The number typed in stays in this dialog
 * only until it closes, so an OTP can be resent and a timed-out session restarted without retyping.
 * The desk session slides: every step extends it, and it warns 2 minutes before it would end.
 */

/** ABDM refuses an OTP resend within about a minute of the last one. */
const RESEND_AFTER_S = 60;
const WARN_BEFORE_S = 120;

const mmss = (s: number) => `${Math.floor(s / 60)}:${String(Math.max(0, s) % 60).padStart(2, "0")}`;
export function AbhaWizard({
  open,
  onClose,
  patientId,
  patientName,
  onLinked,
  onUse,
  useLabel = "Use these details",
}: {
  open: boolean;
  onClose: () => void;
  patientId?: string;
  patientName?: string;
  onLinked?: () => void;
  onUse?: (flow: AbhaFlowView) => void;
  useLabel?: string;
}) {
  const ids = useId();
  const [mode, setMode] = useState<Mode>("verify");
  const [method, setMethod] = useState<AbhaLoginMethod>("abha-number");
  const [value, setValue] = useState("");
  const [otp, setOtp] = useState("");
  const [mobile, setMobile] = useState("");
  const [consent, setConsent] = useState(false);
  const [address, setAddress] = useState("");
  const [suggestions, setSuggestions] = useState<string[] | null>(null);
  const [flow, setFlow] = useState<AbhaFlowView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  // Deadlines in this browser's clock, from the seconds the server sends with each step.
  const [deadline, setDeadline] = useState<{ session: number; otp: number | null; sent: number } | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const sessionLeft = deadline ? Math.round((deadline.session - now) / 1000) : null;
  const otpLeft = deadline?.otp != null ? Math.round((deadline.otp - now) / 1000) : null;
  const resendIn = deadline ? RESEND_AFTER_S - Math.round((now - deadline.sent) / 1000) : 0;

  /** The server forgot the flow (30 min idle): back to the first screen, keeping what was typed. */
  const expired = useCallback(() => {
    setFlow(null);
    setDeadline(null);
    setOtp("");
    setSuggestions(null);
    setErrors({});
    setError("The ABHA session timed out after 30 minutes without activity. What you entered is kept: send a new OTP to continue.");
  }, []);

  // A one-second clock for the countdowns; it also ends the session on time when nobody clicks anything.
  useEffect(() => {
    if (!open || !deadline) return;
    const t = setInterval(() => {
      const n = Date.now();
      setNow(n);
      if (n >= deadline.session) expired();
    }, 1000);
    return () => clearInterval(t);
  }, [open, deadline, expired]);

  function track(f: AbhaFlowView, otpSent: boolean) {
    const t = Date.now();
    setNow(t);
    setDeadline((d) => ({ session: t + f.expiresIn * 1000, otp: f.otpExpiresIn != null ? t + f.otpExpiresIn * 1000 : null, sent: otpSent || !d ? t : d.sent }));
  }

  const isExpiry = (e: unknown) => e instanceof ApiClientError && e.status === 404 && e.fields?.session === "expired";

  /** "Keep working": touches the flow so the server extends it. */
  async function keepAlive() {
    if (!flow) return;
    try {
      const { data } = await api<AbhaFlowView>("/api/abdm/abha", { method: "POST", body: { action: "state", flowId: flow.id } });
      setFlow({ ...data, message: flow.message });
      track(data, false);
    } catch (e) {
      if (isExpiry(e)) expired();
      else setError((e as Error).message);
    }
  }

  function reset(next: Mode = mode) {
    setMode(next);
    setFlow(null);
    setValue("");
    setOtp("");
    setMobile("");
    setConsent(false);
    setAddress("");
    setSuggestions(null);
    setError(null);
    setErrors({});
    setDeadline(null);
  }

  function close() {
    reset("verify");
    onClose();
  }

  async function step(body: Record<string, unknown>, after?: (f: AbhaFlowView) => void) {
    setBusy(true);
    setError(null);
    setErrors({});
    try {
      const { data } = await api<AbhaFlowView>("/api/abdm/abha", { method: "POST", body: { ...body, flowId: flow?.id } });
      setFlow(data);
      setOtp("");
      track(data, /otp$/.test(String(body.action)));
      after?.(data);
    } catch (e) {
      if (isExpiry(e)) return expired();
      if (e instanceof ApiClientError && e.fields) setErrors(e.fields);
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function loadSuggestions() {
    if (!flow) return;
    try {
      const { data } = await api<string[]>("/api/abdm/abha", { method: "POST", body: { action: "address-suggestions", flowId: flow.id } });
      setSuggestions(data);
    } catch {
      setSuggestions([]);
    }
  }

  async function downloadCard() {
    if (!flow) return;
    setBusy(true);
    setError(null);
    try {
      const { data } = await api<{ dataUrl: string; type: string }>("/api/abdm/abha", { method: "POST", body: { action: "card", flowId: flow.id } });
      const a = document.createElement("a");
      a.href = data.dataUrl;
      a.download = `ABHA-${flow.profile?.abhaNumber ?? "card"}.${data.type === "application/pdf" ? "pdf" : data.type === "image/jpeg" ? "jpg" : "png"}`;
      a.click();
    } catch (e) {
      if (isExpiry(e)) return expired();
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function link() {
    if (!flow || !patientId) return;
    setBusy(true);
    setError(null);
    try {
      await api("/api/abdm/abha", { method: "POST", body: { action: "link", flowId: flow.id, patientId } });
      onLinked?.();
      close();
    } catch (e) {
      if (isExpiry(e)) return expired();
      setError((e as Error).message);
      setBusy(false);
    }
  }

  const m = ABHA_LOGIN_METHODS.find((x) => x.key === method)!;
  const profile = flow?.profile ?? null;
  const done = !!profile?.abhaNumber && (flow?.step === "verified" || flow?.step === "enrolled");
  const enrolPending = flow?.kind === "enrol" && done && (flow.mobileVerificationNeeded || flow.needsAddress);

  /** Sends the same OTP request again (a new OTP; the old one stops working). */
  const resend = () =>
    flow?.step === "mobile-otp-sent" ? step({ action: "mobile-otp" })
    : flow?.kind === "enrol" ? step({ action: "enrol-otp", aadhaar: value })
    : step({ action: "login-otp", method, value });

  const otpTimer = otpLeft !== null && (
    <div className="flex items-center justify-between gap-3 text-xs">
      <span className={cx("inline-flex items-center gap-1.5", otpLeft > 60 ? "text-slate-500" : otpLeft > 0 ? "text-amber-700" : "font-medium text-red-600")}>
        <Clock className="size-3.5" aria-hidden />
        {otpLeft > 0 ? <>OTP valid for <span className="font-mono tabular-nums">{mmss(otpLeft)}</span></> : "OTP expired. Send a new one."}
      </span>
      <Button variant="ghost" className="px-2 py-1 text-xs text-brand-700" disabled={busy || (otpLeft > 0 && resendIn > 0)} onClick={resend}>
        <RotateCw className="size-3.5" /> {otpLeft > 0 && resendIn > 0 ? `Resend in ${resendIn}s` : "Resend OTP"}
      </Button>
    </div>
  );

  const sessionWarning = sessionLeft !== null && sessionLeft > 0 && sessionLeft <= WARN_BEFORE_S && (
    <div className="flex items-center justify-between gap-3 rounded-xl bg-amber-50 px-4 py-2.5 text-sm text-amber-900 ring-1 ring-inset ring-amber-200" role="alert">
      <span>The ABHA session ends in <span className="font-mono tabular-nums">{mmss(sessionLeft)}</span> without activity.</span>
      <Button variant="secondary" className="shrink-0" onClick={keepAlive}>Keep working</Button>
    </div>
  );

  let body: React.ReactNode;
  let footer: React.ReactNode = <Button variant="secondary" onClick={close}>Cancel</Button>;

  if (!flow || (flow.step === "otp-sent" && !done)) {
    const otpSent = flow?.step === "otp-sent";
    body = (
      <div className="space-y-4">
        {!otpSent && (
          <div className="grid grid-cols-2 gap-2" role="tablist">
            {(["verify", "create"] as const).map((k) => (
              <button
                key={k}
                type="button"
                role="tab"
                aria-selected={mode === k}
                onClick={() => reset(k)}
                className={cx("flex items-center gap-2 rounded-xl px-3 py-2.5 text-left text-sm font-medium ring-1 ring-inset transition", mode === k ? "bg-brand-50 text-brand-800 ring-brand-300" : "bg-white text-slate-600 ring-slate-200 hover:bg-slate-50")}
              >
                {k === "verify" ? <ShieldCheck className="size-4" /> : <UserPlus className="size-4" />}
                {k === "verify" ? "Patient has an ABHA" : "Create a new ABHA"}
              </button>
            ))}
          </div>
        )}
        {error && <Alert>{error}</Alert>}
        {flow?.message && otpSent && <Alert tone="green">{flow.message}</Alert>}

        {mode === "verify" && !otpSent && (
          <>
            <Field label="Find the ABHA by" htmlFor={`${ids}-m`}>
              <select id={`${ids}-m`} className={inputClass} value={method} onChange={(e) => { setMethod(e.target.value as AbhaLoginMethod); setValue(""); }}>
                {ABHA_LOGIN_METHODS.map((x) => <option key={x.key} value={x.key}>{x.label}</option>)}
              </select>
            </Field>
            <Field label={m.input} htmlFor={`${ids}-v`} hint={m.hint} error={errors.value} required>
              <input id={`${ids}-v`} className={cx(inputClass, errorRing(errors.value))} inputMode="numeric" autoComplete="off" value={value} onChange={(e) => setValue(e.target.value)} />
            </Field>
          </>
        )}
        {mode === "create" && !otpSent && (
          <>
            <Field label="Aadhaar number" htmlFor={`${ids}-a`} hint="Sent to ABDM encrypted; it is not stored in this software." error={errors.aadhaar} required>
              <input id={`${ids}-a`} className={cx(inputClass, errorRing(errors.aadhaar))} inputMode="numeric" autoComplete="off" maxLength={14} value={value} onChange={(e) => setValue(e.target.value)} />
            </Field>
            <label className="flex gap-2 rounded-xl bg-slate-50 p-3 text-xs leading-relaxed text-slate-600 ring-1 ring-inset ring-slate-200">
              <input type="checkbox" className="mt-0.5" checked={consent} onChange={(e) => setConsent(e.target.checked)} />
              <span>
                The patient consents to share their Aadhaar number and authenticate with UIDAI by OTP to create an Ayushman Bharat Health Account (ABHA), and to use their
                Aadhaar demographic details and photo for the ABHA. They have been informed that they may instead use another ID, and that ABHA can be used to link their
                health records with consent. (Read the full consent text to the patient in a language they understand.)
              </span>
            </label>
          </>
        )}
        {otpSent && (
          <>
            <Field label="OTP" htmlFor={`${ids}-o`} error={errors.otp} required>
              <input id={`${ids}-o`} className={cx(inputClass, "tracking-[0.4em]", errorRing(errors.otp))} inputMode="numeric" autoComplete="one-time-code" maxLength={8} value={otp} onChange={(e) => setOtp(e.target.value)} />
            </Field>
            {otpTimer}
            {flow?.kind === "enrol" && (
              <Field label="Patient's mobile number" htmlFor={`${ids}-mo`} hint="Used for ABHA communication. If it differs from the Aadhaar mobile, it is verified next." error={errors.mobile} required>
                <input id={`${ids}-mo`} className={cx(inputClass, errorRing(errors.mobile))} inputMode="tel" maxLength={10} value={mobile} onChange={(e) => setMobile(e.target.value)} />
              </Field>
            )}
          </>
        )}
      </div>
    );
    footer = (
      <>
        <Button variant="secondary" onClick={otpSent ? () => reset() : close} disabled={busy}>{otpSent ? "Start again" : "Cancel"}</Button>
        {!otpSent ? (
          <Button
            loading={busy}
            disabled={mode === "create" ? !consent || !value.trim() : !value.trim()}
            onClick={() => (mode === "create" ? step({ action: "enrol-otp", aadhaar: value }) : step({ action: "login-otp", method, value }))}
          >
            <KeyRound className="size-4" /> Send OTP
          </Button>
        ) : (
          <Button loading={busy} disabled={!otp.trim() || otpLeft === 0} onClick={() => (flow?.kind === "enrol" ? step({ action: "enrol-verify", otp, mobile }) : step({ action: "login-verify", otp }))}>
            Verify OTP
          </Button>
        )}
      </>
    );
  } else if (flow.step === "choose-account") {
    body = (
      <div className="space-y-3">
        {error && <Alert>{error}</Alert>}
        {flow.message && <p className="text-sm text-slate-600">{flow.message}</p>}
        <ul className="divide-y divide-slate-100 rounded-xl ring-1 ring-slate-200">
          {flow.accounts.map((a) => (
            <li key={a.abhaNumber} className="flex items-center justify-between gap-3 px-4 py-3">
              <div>
                <p className="text-sm font-medium text-slate-900">{a.name ?? "—"}</p>
                <p className="font-mono text-xs text-slate-500">{a.abhaNumber}{a.abhaAddress ? ` · ${a.abhaAddress}` : ""}</p>
              </div>
              <Button variant="secondary" loading={busy} onClick={() => step({ action: "choose-account", abhaNumber: a.abhaNumber })}>Choose</Button>
            </li>
          ))}
        </ul>
      </div>
    );
  } else if (flow.step === "mobile-otp-sent") {
    body = (
      <div className="space-y-4">
        {error && <Alert>{error}</Alert>}
        {flow.message && <Alert tone="green">{flow.message}</Alert>}
        <Field label="OTP sent to the mobile number" htmlFor={`${ids}-mo2`} error={errors.otp} required>
          <input id={`${ids}-mo2`} className={cx(inputClass, "tracking-[0.4em]")} inputMode="numeric" autoComplete="one-time-code" maxLength={8} value={otp} onChange={(e) => setOtp(e.target.value)} />
        </Field>
        {otpTimer}
      </div>
    );
    footer = (
      <>
        <Button variant="secondary" onClick={close} disabled={busy}>Cancel</Button>
        <Button loading={busy} disabled={!otp.trim() || otpLeft === 0} onClick={() => step({ action: "mobile-verify", otp })}>Verify mobile</Button>
      </>
    );
  } else if (profile) {
    body = (
      <div className="space-y-4">
        {error && <Alert>{error}</Alert>}
        {flow.message && <Alert tone="green">{flow.message}</Alert>}
        <AbhaProfileCard profile={profile} />
        {flow.existingPatient && flow.existingPatient.id !== patientId && (
          <Alert tone="amber">
            This ABHA is already linked to <Link className="font-medium underline" href={`/patients/${flow.existingPatient.id}`}>{flow.existingPatient.name} ({flow.existingPatient.code})</Link>.
          </Alert>
        )}
        {enrolPending && flow.mobileVerificationNeeded && (
          <div className="flex items-center justify-between gap-3 rounded-xl bg-amber-50 px-4 py-3 text-sm text-amber-900 ring-1 ring-inset ring-amber-200">
            <span>Verify the communication mobile number for this ABHA.</span>
            <Button variant="secondary" loading={busy} onClick={() => step({ action: "mobile-otp" })}>Send OTP</Button>
          </div>
        )}
        {flow.kind === "enrol" && flow.needsAddress && (
          <div className="space-y-2 rounded-xl bg-slate-50 p-4 ring-1 ring-inset ring-slate-200">
            <p className="text-sm font-medium text-slate-800">Choose an ABHA address (like an email ID for health records)</p>
            {suggestions === null ? (
              <Button variant="ghost" className="px-0 text-brand-700" onClick={loadSuggestions}>Show suggestions</Button>
            ) : suggestions.length > 0 ? (
              <div className="flex flex-wrap gap-1.5">
                {suggestions.map((s) => (
                  <button key={s} type="button" onClick={() => setAddress(s)} className="rounded-full bg-white px-2.5 py-1 font-mono text-xs text-slate-700 ring-1 ring-slate-200 hover:ring-brand-400">{s}</button>
                ))}
              </div>
            ) : null}
            <div className="flex gap-2">
              <input aria-label="ABHA address" className={cx(inputClass, errorRing(errors.address))} value={address} onChange={(e) => setAddress(e.target.value)} placeholder="e.g. ramesh.kumar1990" />
              <Button variant="secondary" loading={busy} disabled={!address.trim()} onClick={() => step({ action: "address-create", address })}>Create</Button>
            </div>
            {errors.address && <p className="text-xs text-red-600">{errors.address}</p>}
          </div>
        )}
      </div>
    );
    footer = (
      <>
        <Button variant="ghost" onClick={downloadCard} disabled={busy} className="mr-auto">
          <Download className="size-4" /> ABHA card
        </Button>
        <Button variant="secondary" onClick={close} disabled={busy}>Close</Button>
        {patientId ? (
          <Button loading={busy} disabled={!done || (!!flow.existingPatient && flow.existingPatient.id !== patientId)} onClick={link}>
            <BadgeCheck className="size-4" /> Link to {patientName ?? "patient"}
          </Button>
        ) : onUse ? (
          <Button disabled={!done} onClick={() => { onUse(flow); close(); }}>{useLabel}</Button>
        ) : null}
      </>
    );
  }

  return (
    <Modal open={open} onClose={close} title="ABHA — Ayushman Bharat Health Account" description={patientName ? `For ${patientName}` : "Verify the patient's ABHA or create one"} footer={footer}>
      <div className="space-y-4">
        {sessionWarning}
        {body}
      </div>
    </Modal>
  );
}

export function AbhaProfileCard({ profile }: { profile: AbhaProfileView }) {
  return (
    <div className="flex gap-4 rounded-2xl bg-linear-to-br from-brand-50 to-white p-4 ring-1 ring-inset ring-brand-200">
      {profile.photo ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={profile.photo} alt="" className="size-20 shrink-0 rounded-xl object-cover ring-1 ring-slate-200" />
      ) : (
        <div className="flex size-20 shrink-0 items-center justify-center rounded-xl bg-white text-brand-600 ring-1 ring-slate-200"><IdCard className="size-8" /></div>
      )}
      <dl className="grid min-w-0 flex-1 grid-cols-2 gap-x-4 gap-y-2 text-sm">
        <div className="col-span-2">
          <dt className="sr-only">Name</dt>
          <dd className="flex items-center gap-2 font-semibold text-slate-900">{profile.name ?? "—"} {profile.kycVerified && <Badge tone="green">KYC verified</Badge>}</dd>
        </div>
        <Item label="ABHA number" value={profile.abhaNumber} mono />
        <Item label="ABHA address" value={profile.abhaAddress} mono />
        <Item label="Gender" value={profile.gender} />
        <Item label="Date of birth" value={profile.dob ? formatDate(profile.dob) : profile.yearOfBirth ? String(profile.yearOfBirth) : null} />
        <Item label="Mobile" value={profile.mobile} />
        <Item label="Address" value={[profile.address, profile.district, profile.state, profile.pincode].filter(Boolean).join(", ") || null} wide />
      </dl>
    </div>
  );
}

function Item({ label, value, mono, wide }: { label: string; value: string | null; mono?: boolean; wide?: boolean }) {
  return (
    <div className={wide ? "col-span-2" : undefined}>
      <dt className="text-[11px] font-medium uppercase tracking-wide text-slate-500">{label}</dt>
      <dd className={cx("truncate text-slate-800", mono && "font-mono text-xs")}>{value || "—"}</dd>
    </div>
  );
}
