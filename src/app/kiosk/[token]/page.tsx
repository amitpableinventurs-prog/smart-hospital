import type { Metadata } from "next";
import { FaceKiosk } from "@/components/hr/FaceKiosk";

export const metadata: Metadata = { title: "Attendance kiosk", robots: { index: false, follow: false } };

// Looked up by token on every request; nothing here can be prerendered.
export const instant = false;

/** Face attendance kiosk opened from HR's kiosk link (no sign-in; the token is the credential). */
export default async function KioskPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  return <FaceKiosk token={token} />;
}
