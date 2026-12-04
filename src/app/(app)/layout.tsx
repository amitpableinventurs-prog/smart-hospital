import { redirect } from "next/navigation";
import { cookies } from "next/headers";
import { connection } from "next/server";
import { AppShell } from "@/components/AppShell";
import { BrandTheme } from "@/components/BrandTheme";
import { LicenceBanner, LicenceLock } from "@/components/LicenceLock";
import { licenceView } from "@/lib/licence";
import { orgInfo } from "@/lib/org";
import { getSessionUser } from "@/lib/session";

// Every request re-checks the session against the database (deactivation and
// module changes apply immediately), so these routes intentionally block.
export const instant = false;

/** The hospital letterhead for printed reports (read after licenceView(), which loads the branding). */
function letterhead() {
  const o = orgInfo();
  return { name: o.name, address: o.address, phone: o.phone, email: o.email, website: o.website, gstin: o.gstin, logo: o.logo };
}

export default async function AuthenticatedLayout({ children }: LayoutProps<"/">) {
  // The licence view reads the clock (expiry, offline days), so never compute it while prerendering.
  await connection();
  const licence = await licenceView();
  if (licence.locked?.reason === "not_activated") redirect("/setup");
  const user = await getSessionUser();
  if (!user) redirect("/login");
  // The side menu is collapsed to icons when the user last left it that way (cookie set by AppShell).
  const sidebarCollapsed = (await cookies()).get("sidebar")?.value === "collapsed";
  // Suspended, expired or offline too long: nothing but the lock screen until the licence is good again.
  if (licence.locked) {
    return (
      <>
        <BrandTheme color={licence.brand.color} />
        <LicenceLock licence={licence} user={{ name: user.name, email: user.email, role: user.role }} />
      </>
    );
  }
  return (
    <>
      <BrandTheme color={licence.brand.color} />
      <AppShell user={user} deployment={{ mode: licence.mode, hospitalName: licence.hospitalName, brand: licence.brand }} letterhead={letterhead()} sidebarCollapsed={sidebarCollapsed}>
        <LicenceBanner licence={licence} canRenew={user.role === "super_admin"} />
        {children}
      </AppShell>
    </>
  );
}
