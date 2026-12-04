"use client";

import { Circle, CircleCheck, CircleX, Copy, PlugZap, Radio, ServerCog } from "lucide-react";
import { useId, useState } from "react";
import type { AbdmSettingsView } from "@/lib/abdm/config";
import { checkCallbackUrl } from "@/lib/abdm/shared";
import { ApiClientError, api } from "@/lib/client";
import { formatDateTime } from "@/lib/format";
import { useApiQuery } from "@/lib/useApi";
import { Alert, Badge, Button, Card, CardHeader, ErrorState, Field, Spinner, cx, errorRing, inputClass, useToast } from "../ui";

/** Super admin: ABDM gateway credentials, facility IDs, bridge URL and SMS gateway for linking OTPs. */
export function AbdmSettings() {
  const q = useApiQuery<AbdmSettingsView>("/api/abdm/config");
  if (q.error) return <ErrorState message={q.error} onRetry={q.reload} />;
  if (!q.data) return <Spinner label="Loading ABDM settings…" />;
  return <SettingsForm key={q.data.updatedAt ?? "new"} saved={q.data} onSaved={q.reload} />;
}

function SettingsForm({ saved, onSaved }: { saved: AbdmSettingsView; onSaved: () => void }) {
  const ids = useId();
  const toast = useToast();
  const [v, setV] = useState({
    environment: saved.environment,
    clientId: saved.clientId,
    clientSecret: "",
    facilityId: saved.facilityId,
    facilityName: saved.facilityName,
    hiuId: saved.hiuId,
    bridgeUrl: saved.bridgeUrl,
    smsUrl: "",
    smsTemplate: saved.smsTemplate,
    enabled: saved.enabled,
    verifyCallbacks: saved.verifyCallbacks,
    autoLink: saved.autoLink,
    removeSms: false,
  });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [services, setServices] = useState<string | null>(null);
  const set = <K extends keyof typeof v>(k: K, val: (typeof v)[K]) => setV((s) => ({ ...s, [k]: val }));
  const env = saved.environments.find((e) => e.key === v.environment) ?? saved.environments[0];

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setBusy("save");
    setError(null);
    setErrors({});
    try {
      await api("/api/abdm/config", { method: "PUT", body: v });
      toast("ABDM settings saved");
      onSaved();
    } catch (err) {
      if (err instanceof ApiClientError && err.fields) setErrors(err.fields);
      setError((err as Error).message);
      setBusy(null);
    }
  }

  async function action(name: "test" | "bridge" | "services") {
    setBusy(name);
    setError(null);
    try {
      const { data } = await api<{ message: string }>(`/api/abdm/config/${name}`, { method: "POST" });
      if (name === "services") setServices(data.message);
      else {
        toast(data.message);
        onSaved();
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(null);
    }
  }

  const input = (k: "clientId" | "clientSecret" | "facilityId" | "facilityName" | "hiuId" | "bridgeUrl" | "smsUrl" | "smsTemplate", props: React.InputHTMLAttributes<HTMLInputElement> = {}) => (
    <input id={`${ids}-${k}`} className={cx(inputClass, errorRing(errors[k]))} value={v[k]} onChange={(e) => set(k, e.target.value)} autoComplete="off" {...props} />
  );
  const callbackBase = (saved.bridgeUrl || "https://your-hms.example.in").replace(/\/+$/, "");

  return (
    <div className="grid items-start gap-6 xl:grid-cols-3">
      <Card className="xl:col-span-2">
        <CardHeader
          title="Gateway & facility"
          description="Credentials from the ABDM sandbox / production onboarding, and the facility's HFR ID linked to them."
          actions={saved.enabled ? <Badge tone="green">On</Badge> : <Badge tone="slate">Off</Badge>}
        />
        <form onSubmit={save} noValidate className="space-y-5 p-5">
          {error && <Alert>{error}</Alert>}
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Environment" htmlFor={`${ids}-env`} required error={errors.environment}>
              <select id={`${ids}-env`} className={inputClass} value={v.environment} onChange={(e) => set("environment", e.target.value as typeof v.environment)}>
                {saved.environments.map((e) => <option key={e.key} value={e.key}>{e.label}</option>)}
              </select>
            </Field>
            <div />
            <Field label="Client ID" htmlFor={`${ids}-clientId`} required error={errors.clientId}>{input("clientId", { placeholder: "SBX_1F6E…" })}</Field>
            <Field label="Client secret" htmlFor={`${ids}-clientSecret`} required={!saved.secretHint} error={errors.clientSecret} hint={saved.secretHint ? `Saved (${saved.secretHint}). Leave blank to keep it.` : "Stored encrypted"}>
              {input("clientSecret", { type: "password", placeholder: saved.secretHint ?? "" })}
            </Field>
            <Field label="HFR facility ID (HIP ID)" htmlFor={`${ids}-facilityId`} required error={errors.facilityId} hint="From the Health Facility Registry, e.g. IN2710000123">{input("facilityId")}</Field>
            <Field label="Facility name" htmlFor={`${ids}-facilityName`} required error={errors.facilityName} hint="As registered on HFR; shown in ABHA apps">{input("facilityName")}</Field>
            <Field label="HIU ID" htmlFor={`${ids}-hiuId`} error={errors.hiuId} hint="Only if your HIU service ID differs from the facility ID">{input("hiuId")}</Field>
            <Field
              label="Callback URL (bridge URL)"
              htmlFor={`${ids}-bridgeUrl`}
              error={errors.bridgeUrl}
              className="sm:col-span-2"
              hint="The public HTTPS URL of this software where the ABDM gateway delivers callbacks. Enter the same URL in the sandbox portal's Callback URL field."
            >
              {input("bridgeUrl", { placeholder: "https://hms.example.in", spellCheck: false, inputMode: "url", "aria-describedby": `${ids}-bridgeUrl-rules` })}
              <CallbackRules id={`${ids}-bridgeUrl-rules`} value={v.bridgeUrl} />
            </Field>
          </div>

          <fieldset className="space-y-2 rounded-xl bg-slate-50 p-4 ring-1 ring-inset ring-slate-200">
            <legend className="sr-only">Options</legend>
            <Toggle checked={v.enabled} onChange={(x) => set("enabled", x)} label="Switch ABDM on" hint="Shows ABHA panels to staff and answers ABDM callbacks." />
            <Toggle checked={v.autoLink} onChange={(x) => set("autoLink", x)} label="Link new records automatically" hint="Consultations, completed OPD visits, discharges and reported lab orders of ABHA-linked patients." />
            <Toggle checked={v.verifyCallbacks} onChange={(x) => set("verifyCallbacks", x)} label="Verify ABDM signatures on callbacks" hint="Keep on. Switch off only to debug in the sandbox." />
          </fieldset>

          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              label="SMS gateway URL (for linking OTPs)"
              htmlFor={`${ids}-smsUrl`}
              error={errors.smsUrl}
              className="sm:col-span-2"
              hint={`${saved.smsConfigured ? "Saved (hidden). Enter a new one to replace it. " : ""}When a patient links records from their ABHA app, the OTP is sent with this URL: use {mobile} and {message}.`}
            >
              {input("smsUrl", { placeholder: "https://sms.example.com/send?key=…&to={mobile}&text={message}" })}
            </Field>
            {saved.smsConfigured && (
              <label className="flex items-center gap-2 text-sm text-slate-600 sm:col-span-2">
                <input type="checkbox" checked={v.removeSms} onChange={(e) => set("removeSms", e.target.checked)} /> Remove the saved SMS gateway
              </label>
            )}
            <Field label="OTP message" htmlFor={`${ids}-smsTemplate`} error={errors.smsTemplate} className="sm:col-span-2" hint="Placeholders: {otp}, {hospital}. Must match your DLT-approved template.">
              {input("smsTemplate", { placeholder: "{otp} is your OTP to link your records at {hospital} with your ABHA. Valid for 10 minutes." })}
            </Field>
          </div>

          <div className="flex flex-wrap items-center justify-end gap-2 border-t border-slate-100 pt-4">
            {saved.updatedAt && <p className="mr-auto text-xs text-slate-500">Saved {formatDateTime(saved.updatedAt)}{saved.updatedByName ? ` by ${saved.updatedByName}` : ""}</p>}
            <Button type="submit" loading={busy === "save"}>Save settings</Button>
          </div>
        </form>
      </Card>

      <div className="space-y-6">
        <Card>
          <CardHeader title="Connection" />
          <div className="space-y-3 p-5 text-sm">
            <Status ok={!!saved.verifiedAt} label="Gateway session" detail={saved.verifiedAt ? `Verified ${formatDateTime(saved.verifiedAt)}` : "Not tested"} />
            <Status ok={!!saved.bridgeRegisteredAt} label="Callback URL registered" detail={saved.bridgeRegisteredAt ? formatDateTime(saved.bridgeRegisteredAt) : "Not registered"} />
            <div className="flex flex-wrap gap-2 pt-1">
              <Button variant="secondary" loading={busy === "test"} disabled={!saved.configured} onClick={() => action("test")}><PlugZap className="size-4" /> Test</Button>
              <Button variant="secondary" loading={busy === "bridge"} disabled={!saved.configured || !saved.bridgeUrl} onClick={() => action("bridge")}><Radio className="size-4" /> Register bridge</Button>
              <Button variant="secondary" loading={busy === "services"} disabled={!saved.configured} onClick={() => action("services")}><ServerCog className="size-4" /> Check services</Button>
            </div>
            {services && <Alert tone="amber">{services}</Alert>}
          </div>
        </Card>
        <Card>
          <CardHeader title="Set-up steps" />
          <ol className="list-decimal space-y-2 p-5 pl-9 text-sm text-slate-600">
            <li>Register on the <a className="text-brand-700 underline" href={env.portal} target="_blank" rel="noreferrer">ABDM {v.environment} portal</a> and get a client ID and secret (the sandbox portal calls them username and password).</li>
            <li>Register the hospital on HFR and doctors on HPR; add each doctor&apos;s HPR ID in Doctors.</li>
            <li>Enter the credentials, the HFR ID and the public HTTPS callback URL here, save, then <b>Test</b> and <b>Register bridge</b>. Also paste the same URL into the portal&apos;s <b>Callback URL</b> field and save it there.</li>
            <li>On the <a className="text-brand-700 underline" href={env.facilityPortal} target="_blank" rel="noreferrer">facility portal</a>, link the HFR ID to the bridge as HIP and HIU, and download the Scan &amp; Share QR.</li>
            <li>Switch ABDM on. Complete the ABDM functional tests and security audit before going live.</li>
          </ol>
        </Card>
        <Card>
          <CardHeader
            title="Callback addresses"
            description="ABDM calls these on the callback URL; they need no login."
            actions={saved.bridgeUrl ? (
              <button type="button" className="text-slate-400 hover:text-slate-700" aria-label="Copy the callback URL" title="Copy the callback URL" onClick={() => { navigator.clipboard?.writeText(callbackBase); toast("Callback URL copied"); }}><Copy className="size-4" /></button>
            ) : undefined}
          />
          <ul className="max-h-64 space-y-1 overflow-y-auto p-5 font-mono text-[11px] text-slate-600">
            {saved.callbackPaths.map((p) => (
              <li key={p} className="flex items-center justify-between gap-2">
                <span className="truncate">{callbackBase}{p}</span>
                <button type="button" className="shrink-0 text-slate-400 hover:text-slate-700" aria-label="Copy" onClick={() => navigator.clipboard?.writeText(`${callbackBase}${p}`)}><Copy className="size-3.5" /></button>
              </li>
            ))}
          </ul>
        </Card>
      </div>
    </div>
  );
}

/** The ABDM portal's callback URL rules, ticked off as the URL is typed. */
function CallbackRules({ id, value }: { id: string; value: string }) {
  const { rules, error } = checkCallbackUrl(value);
  const typed = value.trim() !== "";
  return (
    <ul id={id} className="mt-2 space-y-1 text-xs" aria-live="polite">
      {rules.map((r) => {
        const Icon = !typed ? Circle : r.ok ? CircleCheck : CircleX;
        return (
          <li key={r.label} className={cx("flex items-center gap-2", !typed ? "text-slate-500" : r.ok ? "text-emerald-700" : "text-red-600")}>
            <Icon className="size-3.5 shrink-0" aria-hidden />
            <span>{r.label}</span>
            <span className="sr-only">{!typed ? "" : r.ok ? "(met)" : "(not met)"}</span>
          </li>
        );
      })}
      {typed && error && rules.every((r) => r.ok) && (
        <li className="flex items-center gap-2 text-red-600">
          <CircleX className="size-3.5 shrink-0" aria-hidden />
          <span>{error}</span>
        </li>
      )}
    </ul>
  );
}

function Toggle({ checked, onChange, label, hint }: { checked: boolean; onChange: (v: boolean) => void; label: string; hint: string }) {
  return (
    <label className="flex cursor-pointer gap-3">
      <input type="checkbox" className="mt-1" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span>
        <span className="block text-sm font-medium text-slate-800">{label}</span>
        <span className="block text-xs text-slate-500">{hint}</span>
      </span>
    </label>
  );
}

function Status({ ok, label, detail }: { ok: boolean; label: string; detail: string }) {
  return (
    <div className="flex items-start gap-2">
      <CircleCheck className={cx("mt-0.5 size-4 shrink-0", ok ? "text-emerald-600" : "text-slate-300")} />
      <div>
        <p className="font-medium text-slate-800">{label}</p>
        <p className="text-xs text-slate-500">{detail}</p>
      </div>
    </div>
  );
}
