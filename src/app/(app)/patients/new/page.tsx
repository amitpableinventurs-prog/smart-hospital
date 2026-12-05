"use client";

import { ArrowLeft, BadgeCheck, IdCard, X } from "lucide-react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { AbhaWizard } from "@/components/abdm/AbhaWizard";
import { useAbdmStatus } from "@/components/abdm/AbdmPatientCard";
import { RecordFields, clientValidate, initialValues, toPayload, type FormValues } from "@/components/RecordForm";
import { Alert, Button, Card, Kbd, PageHeader, focusFirstInvalid, omitKey, useHotkeys, useToast } from "@/components/ui";
import { patientValuesFromAbha, type AbhaFlowView, type AbhaProfileView } from "@/lib/abdm/shared";
import { ApiClientError, api } from "@/lib/client";
import { MODULE_MAP } from "@/lib/modules";
import { useApiQuery } from "@/lib/useApi";

const resource = MODULE_MAP.patients.resources[0];

export default function NewPatientPage() {
  const router = useRouter();
  const toast = useToast();
  const [values, setValues] = useState<FormValues>(() => initialValues(resource));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  // ABHA verified at the desk (flow) or shared by Scan & Share (?share=…): linked once registered.
  const abdm = useAbdmStatus();
  const params = useSearchParams();
  const shareId = params.get("share");
  const flowParam = params.get("abhaFlow");
  const share = useApiQuery<{ id: string; tokenNumber: number; profile: AbhaProfileView | null }>(shareId ? `/api/abdm/shares/${shareId}` : null).data;
  const [abha, setAbha] = useState<{ flowId?: string; shareId?: string; profile: AbhaProfileView } | null>(null);
  const [wizard, setWizard] = useState(false);
  const [prefilledShare, setPrefilledShare] = useState<string | null>(null);
  if (share?.profile && prefilledShare !== share.id) {
    // Adjust state during render (not in an effect) when the shared profile arrives.
    setPrefilledShare(share.id);
    setAbha({ shareId: share.id, profile: share.profile });
    setValues((v) => ({ ...v, ...patientValuesFromAbha(share.profile!) }));
  }
  // Coming from the ABDM → ABHA desk with a verified ABHA.
  useEffect(() => {
    if (!flowParam) return;
    let live = true;
    api<AbhaFlowView>("/api/abdm/abha", { method: "POST", body: { action: "state", flowId: flowParam } })
      .then(({ data }) => {
        if (!live || !data.profile) return;
        setAbha({ flowId: data.id, profile: data.profile });
        setValues((v) => ({ ...v, ...patientValuesFromAbha(data.profile!) }));
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [flowParam]);

  const formRef = useRef<HTMLFormElement>(null);
  useHotkeys({ "ctrl+s": () => formRef.current?.requestSubmit(), F10: () => formRef.current?.requestSubmit() });

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setFormError(null);
    const clientErrors = clientValidate(resource, values);
    setErrors(clientErrors);
    if (Object.keys(clientErrors).length) {
      setFormError("Please correct the highlighted fields.");
      focusFirstInvalid(formRef.current);
      return;
    }
    setSaving(true);
    try {
      const { data } = await api<{ id: string; code: string }>("/api/patients", { method: "POST", body: toPayload(resource, values) });
      // Success is only reported once the API has confirmed the registration.
      let note = "";
      if (abha) {
        try {
          if (abha.flowId) await api("/api/abdm/abha", { method: "POST", body: { action: "link", flowId: abha.flowId, patientId: data.id } });
          else if (abha.shareId) await api(`/api/abdm/shares/${abha.shareId}`, { method: "POST", body: { action: "match", patient: data.id } });
          note = " and ABHA linked";
        } catch (e) {
          note = `. ABHA not linked: ${(e as Error).message}`;
        }
      }
      toast(`Patient registered with ID ${data.code}${note}`);
      router.push(`/patients/${data.id}`);
    } catch (err) {
      if (err instanceof ApiClientError && err.fields) {
        setErrors(err.fields);
        focusFirstInvalid(formRef.current);
      }
      setFormError((err as Error).message);
      setSaving(false);
    }
  }

  return (
    <>
      <Link href="/patients" className="mb-4 inline-flex items-center gap-1 text-sm text-slate-500 hover:text-slate-800">
        <ArrowLeft className="size-4" /> Back to patients
      </Link>
      <PageHeader title="Register patient" description="A unique patient ID is generated automatically once the registration is saved." />
      <Card className="max-w-3xl">
        <form ref={formRef} onSubmit={submit} noValidate className="space-y-5 p-6">
          {formError && <Alert>{formError}</Alert>}
          {abdm?.enabled && (
            abha ? (
              <div className="flex items-start gap-3 rounded-xl bg-emerald-50 px-4 py-3 text-sm text-emerald-900 ring-1 ring-inset ring-emerald-200">
                <BadgeCheck className="mt-0.5 size-5 shrink-0" />
                <div className="min-w-0 flex-1">
                  <p className="font-medium">ABHA {abha.profile.abhaNumber ?? abha.profile.abhaAddress} {abha.shareId && share ? `(Scan & Share token ${share.tokenNumber})` : "verified"}</p>
                  <p className="text-xs">Details below were filled from ABHA. The ABHA is linked to the patient when the registration is saved.</p>
                </div>
                <button type="button" onClick={() => setAbha(null)} className="rounded p-1 hover:bg-emerald-100" aria-label="Do not link this ABHA"><X className="size-4" /></button>
              </div>
            ) : (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-slate-50 px-4 py-3 ring-1 ring-inset ring-slate-200">
                <p className="text-sm text-slate-600">Has an ABHA, or wants one? Verify it to fill the details and link the patient&apos;s health records.</p>
                <Button type="button" variant="secondary" onClick={() => setWizard(true)}><IdCard className="size-4" /> Fill from ABHA</Button>
              </div>
            )
          )}
          <RecordFields
            resource={resource}
            values={values}
            errors={errors}
            disabled={saving}
            onChange={(name, v) => setValues((s) => ({ ...s, [name]: v }))}
            onValidate={(name, error) => setErrors((e) => (error ? (e[name] === error ? e : { ...e, [name]: error }) : name in e ? omitKey(e, name) : e))}
          />
          <div className="flex justify-end gap-2 border-t border-slate-100 pt-5">
            <Link href="/patients">
              <Button type="button" variant="secondary" disabled={saving}>Cancel</Button>
            </Link>
            <Button type="submit" loading={saving}>{saving ? "Registering…" : "Register patient"} <Kbd>Ctrl+S</Kbd></Button>
          </div>
        </form>
      </Card>
      <AbhaWizard
        open={wizard}
        onClose={() => setWizard(false)}
        useLabel="Fill registration form"
        onUse={(flow) => {
          if (flow.existingPatient) {
            router.push(`/patients/${flow.existingPatient.id}`);
            return;
          }
          if (!flow.profile) return;
          setAbha({ flowId: flow.id, profile: flow.profile });
          setValues((v) => ({ ...v, ...patientValuesFromAbha(flow.profile!) }));
          setErrors({});
        }}
      />
    </>
  );
}
