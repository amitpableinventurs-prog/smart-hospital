import type { Metadata } from "next";
import { AbdmSettings } from "@/components/abdm/AbdmSettings";
import { PageHeader } from "@/components/ui";

export const metadata: Metadata = { title: "ABDM Integration" };

export default function AbdmSettingsPage() {
  return (
    <>
      <PageHeader
        title="ABDM Integration"
        description="Ayushman Bharat Digital Mission: ABHA creation and verification, Scan & Share registration, sharing this hospital's records (HIP) and requesting records from other facilities (HIU), with the patient's consent."
      />
      <AbdmSettings />
    </>
  );
}
