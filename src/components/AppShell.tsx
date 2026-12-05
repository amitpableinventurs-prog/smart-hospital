"use client";

import { Activity, BadgeCheck, Building2, CalendarDays, ChevronDown, CreditCard, Crown, FileHeart, Gem, Keyboard, KeyRound, LayoutDashboard, LogOut, Megaphone, Menu, PanelLeftClose, PanelLeftOpen, ReceiptIndianRupee, ShieldCheck, UserCog, X } from "lucide-react";
import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { api } from "@/lib/client";
import type { LicenceView } from "@/lib/licence-protocol";
import { MODULE_MAP, moduleHref, moduleSections, type ModuleKey, type Role } from "@/lib/modules";
import { AssistantPanel } from "./assistant/AssistantPanel";
import { BrandMark } from "./BrandTheme";
import { PrintFrame, PrintProvider, type Letterhead } from "./print/PrintKit";
import { ModuleIcon } from "./ModuleIcon";
import { SessionKeeper } from "./SessionKeeper";
import { ShortcutHelp } from "./ShortcutHelp";
import { Kbd, ToastProvider, cx } from "./ui";

export interface ShellUser {
  id: string;
  name: string;
  email: string;
  role: Role;
  modules: ModuleKey[];
}

interface NavItem {
  href: string;
  label: string;
  icon: ReactNode;
  exact?: boolean;
  /** Another path prefix that belongs to this item (a module's bespoke pages, e.g. /billing/bills/…). */
  also?: string;
  /** Module tabs, listed under the item while the module is open. */
  sections?: { key: string; label: string; group?: string }[];
}

/** How this server is deployed (see lib/deployment.ts); adds the Control Panel or licence screens. */
export interface ShellDeployment {
  mode: "standalone" | "control" | "client";
  hospitalName: string | null;
  brand?: LicenceView["brand"];
}

type Popover = "drawer" | "account";

/** Cookie that remembers a collapsed (icons-only) side menu; the (app) layout reads it so the first paint is right. */
const SIDEBAR_COOKIE = "sidebar";

function rememberSidebar(collapsed: boolean) {
  document.cookie = `${SIDEBAR_COOKIE}=${collapsed ? "collapsed" : "expanded"}; path=/; max-age=31536000; samesite=lax`;
}

export function AppShell({ user, deployment, letterhead, sidebarCollapsed = false, children }: { user: ShellUser; deployment?: ShellDeployment; letterhead: Letterhead; sidebarCollapsed?: boolean; children: ReactNode }) {
  const pathname = usePathname();
  const tabParam = useSearchParams().get("tab");
  // Menus belong to the page they were opened on, so navigating closes them.
  const [open, setOpenState] = useState<{ which: Popover; path: string } | null>(null);
  const openMenu = open?.path === pathname ? open.which : null;
  const setOpen = (which: Popover | null) => setOpenState(which ? { which, path: pathname } : null);
  const toggle = (which: Popover) => setOpen(openMenu === which ? null : which);
  const [signingOut, setSigningOut] = useState(false);
  // Desktop side menu: full width or icons only. Remembered for a year in a cookie.
  const [collapsed, setCollapsed] = useState(sidebarCollapsed);
  function toggleSidebar() {
    const next = !collapsed;
    setCollapsed(next);
    rememberSidebar(next);
  }
  const isSuper = user.role === "super_admin";
  // The browser's local date; nothing on the server render, so it never mismatches on hydration.
  const today = useSyncExternalStore(noopSubscribe, todayLabel, () => null);

  const primary: NavItem[] = isSuper
    ? [
        { href: "/super-admin", label: "Monitoring", icon: <LayoutDashboard className="size-4" />, exact: true },
        { href: "/super-admin/admins", label: "Admins & Access", icon: <UserCog className="size-4" /> },
        { href: "/super-admin/activity", label: "Activity Log", icon: <Activity className="size-4" /> },
        { href: "/super-admin/payments", label: "Payment Gateway", icon: <CreditCard className="size-4" /> },
        { href: "/super-admin/abdm", label: "ABDM Integration", icon: <FileHeart className="size-4" /> },
        ...(deployment?.mode === "control"
          ? [
              { href: "/super-admin/clients", label: "Clients & Licences", icon: <Building2 className="size-4" /> },
              { href: "/super-admin/plans", label: "Plans & Pricing", icon: <Gem className="size-4" /> },
              { href: "/super-admin/subscriptions", label: "Licence Payments", icon: <ReceiptIndianRupee className="size-4" /> },
              { href: "/super-admin/sales", label: "Sales & Marketing", icon: <Megaphone className="size-4" /> },
            ]
          : []),
        ...(deployment?.mode === "client" ? [{ href: "/super-admin/licence", label: "Licence & Sync", icon: <BadgeCheck className="size-4" /> }] : []),
      ]
    : [{ href: "/dashboard", label: "Dashboard", icon: <LayoutDashboard className="size-4" />, exact: true }];

  const modules: NavItem[] = user.modules.map((k) => ({
    href: moduleHref(k),
    also: `/${k}`,
    label: MODULE_MAP[k].label,
    icon: <ModuleIcon name={MODULE_MAP[k].icon} className="size-4" />,
    sections: moduleSections(MODULE_MAP[k]),
  }));

  const under = (path: string, prefix: string) => path === prefix || path.startsWith(prefix + "/");
  const isActive = (item: NavItem) => (item.exact ? pathname === item.href : under(pathname, item.href) || (!!item.also && under(pathname, item.also)));

  const initials =
    user.name
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((w) => w[0]?.toUpperCase())
      .join("") || "U";
  const subtitle = deployment?.mode === "client" && deployment.hospitalName ? deployment.hospitalName : deployment?.mode === "control" ? "Control Panel" : "Hospital ERP";
  const accountLabel = isSuper ? "Account & Password" : "Account & Razorpay";

  // Escape closes whichever menu is open.
  useEffect(() => {
    if (!openMenu) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpenState(null);
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [openMenu]);

  async function signOut() {
    if (signingOut) return;
    setSigningOut(true);
    await api("/api/auth/logout", { method: "POST" }).catch(() => {});
    // One full load of /login: faster than a client navigation plus refresh (two server renders),
    // and it drops every cached page of the signed-in session.
    window.location.replace("/login");
  }

  /* ---------- Left sidebar ---------- */

  /** The side menu: full, or icons only (`mini`, desktop) with the names as tooltips. `onToggle` adds the collapse button. */
  const renderNav = (mini: boolean, onToggle?: () => void) => (
    <nav className="relative flex h-full flex-col">
      {/* Soft glow behind the brand block */}
      <div className="pointer-events-none absolute -left-16 -top-24 size-64 rounded-full bg-brand-500/25 blur-3xl" aria-hidden />

      <div className={cx("relative pb-4 pt-5", mini ? "px-3" : "px-4")}>
        {mini ? (
          <div className="flex flex-col items-center gap-3">
            <BrandMark brand={deployment?.brand} />
            {onToggle && <SidebarToggle collapsed onClick={onToggle} />}
          </div>
        ) : (
          <div className="flex items-center gap-3 rounded-2xl bg-white/[0.06] py-3 pl-3 pr-2 ring-1 ring-inset ring-white/10">
            <BrandMark brand={deployment?.brand} />
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-semibold leading-tight text-white">{deployment?.brand?.appName ?? "MediCare"}</p>
              <p className="truncate text-[11px] leading-tight text-brand-200/90">{subtitle}</p>
            </div>
            {onToggle && <SidebarToggle collapsed={false} onClick={onToggle} />}
          </div>
        )}
      </div>

      <div className="relative flex-1 overflow-y-auto overflow-x-hidden px-3 pb-4 [scrollbar-color:rgb(255_255_255/0.15)_transparent] [scrollbar-width:thin]">
        <NavGroup mini={mini} title={isSuper ? "Super Admin" : "Overview"} items={primary} isActive={isActive} />
        <NavGroup mini={mini} title={isSuper ? "All Modules" : "My Modules"} items={modules} isActive={isActive} tab={tabParam} empty="No modules allocated yet. Ask the super admin for access." />
      </div>

      <div className="relative border-t border-white/10 p-3">
        <NavGroup mini={mini} title="" items={[{ href: "/account", label: accountLabel, icon: <KeyRound className="size-4" /> }]} isActive={isActive} />
        {mini ? (
          <div className="mt-2 flex flex-col items-center gap-1.5" title={user.name}>
            <Avatar initials={initials} super={isSuper} />
            <button onClick={signOut} disabled={signingOut} title="Sign out" aria-label={signingOut ? "Signing out…" : "Sign out"} className="rounded-lg p-2 text-brand-100 transition-colors hover:bg-white/10 hover:text-white disabled:opacity-60">
              <LogOut className="size-4" />
            </button>
          </div>
        ) : (
          <div className="mt-2 flex items-center gap-3 rounded-2xl bg-white/[0.06] p-2.5 ring-1 ring-inset ring-white/10">
            <Avatar initials={initials} super={isSuper} />
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-medium leading-tight text-white">{user.name}</p>
              <p className="truncate text-[11px] leading-tight text-brand-200/80">{isSuper ? "Super Admin" : "Admin"}</p>
            </div>
            <button onClick={signOut} disabled={signingOut} title="Sign out" aria-label={signingOut ? "Signing out…" : "Sign out"} className="rounded-lg p-2 text-brand-100 transition-colors hover:bg-white/10 hover:text-white disabled:opacity-60">
              <LogOut className="size-4" />
            </button>
          </div>
        )}
      </div>
    </nav>
  );

  const sidebarBg = "bg-brand-950 bg-linear-to-b from-brand-900 via-brand-950 to-slate-950";

  return (
    <ToastProvider>
      <PrintProvider letterhead={letterhead} userName={user.name}>
      <div className="app-backdrop min-h-screen">
        <aside className={cx("fixed inset-y-0 left-0 z-30 hidden overflow-hidden border-r border-white/5 transition-[width] duration-200 lg:block print:!hidden", collapsed ? "w-18" : "w-68", sidebarBg)}>{renderNav(collapsed, toggleSidebar)}</aside>

        {openMenu === "drawer" && (
          <div className="fixed inset-0 z-40 lg:hidden print:hidden">
            <div className="absolute inset-0 animate-fade-in bg-slate-950/50 backdrop-blur-sm" onClick={() => setOpen(null)} aria-hidden />
            <aside className={cx("absolute inset-y-0 left-0 w-72 animate-slide-in overflow-hidden shadow-pop", sidebarBg)}>
              <button onClick={() => setOpen(null)} className="absolute right-3 top-3 z-10 rounded-lg p-1.5 text-brand-100 hover:bg-white/10" aria-label="Close menu">
                <X className="size-5" />
              </button>
              {renderNav(false)}
            </aside>
          </div>
        )}

        <div className={cx("transition-[padding] duration-200 print:!pl-0", collapsed ? "lg:pl-18" : "lg:pl-68")}>
          {/* ---------- Top bar: date, role and account (modules are in the side menu) ---------- */}
          <header className="relative z-20 border-b border-slate-200/70 bg-white/80 backdrop-blur-xl backdrop-saturate-150 print:hidden">
            <div className="flex h-14 items-center gap-3 px-4 sm:px-6 lg:px-8">
              <button onClick={() => toggle("drawer")} className="-ml-1 rounded-lg p-1.5 text-slate-600 hover:bg-slate-100 lg:hidden" aria-label="Open menu">
                <Menu className="size-5" />
              </button>
              {today && (
                <div className="hidden min-w-0 items-center gap-2 text-sm text-slate-500 md:flex">
                  <CalendarDays className="size-4 text-brand-500" aria-hidden />
                  <span>{today}</span>
                </div>
              )}
              <div className="flex-1" />
              <button onClick={() => window.dispatchEvent(new Event("hotkeys:help"))} title="Keyboard shortcuts (F1)" aria-label="Keyboard shortcuts"
                className="hidden items-center gap-1.5 rounded-lg px-2 py-1.5 text-xs text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-800 md:inline-flex">
                <Keyboard className="size-4" aria-hidden /> <Kbd>F1</Kbd>
              </button>
              <span className={cx("hidden items-center gap-1 rounded-full px-2.5 py-1 text-xs font-medium ring-1 ring-inset sm:inline-flex", isSuper ? "bg-amber-50 text-amber-800 ring-amber-600/20" : "bg-brand-50 text-brand-700 ring-brand-600/15")}>
                {isSuper ? <Crown className="size-3.5" aria-hidden /> : <ShieldCheck className="size-3.5" aria-hidden />}
                {isSuper ? "Super Admin" : "Admin"}
              </span>
              <div className="hidden h-8 w-px bg-slate-200 sm:block" aria-hidden />

              <div className="relative shrink-0">
                <button
                  onClick={() => toggle("account")}
                  aria-expanded={openMenu === "account"}
                  aria-haspopup="menu"
                  className="flex items-center gap-2.5 rounded-full py-1 pl-1 pr-1 transition-colors hover:bg-slate-100 sm:pl-3"
                >
                  <span className="hidden text-right leading-tight sm:block">
                    <span className="block max-w-44 truncate text-sm font-medium text-slate-900">{user.name}</span>
                    <span className="block max-w-44 truncate text-xs text-slate-500">{user.email}</span>
                  </span>
                  <Avatar initials={initials} super={isSuper} />
                  <ChevronDown className={cx("hidden size-4 text-slate-400 transition-transform sm:block", openMenu === "account" && "rotate-180")} aria-hidden />
                </button>
                {openMenu === "account" && (
                  <>
                    <div className="fixed inset-0 z-40" onClick={() => setOpen(null)} aria-hidden />
                    <div role="menu" className="absolute right-0 top-full z-50 mt-2 w-72 animate-pop-in overflow-hidden rounded-2xl bg-white shadow-pop ring-1 ring-slate-900/5">
                      <div className="flex items-center gap-3 border-b border-slate-100 bg-slate-50/70 px-4 py-3.5">
                        <Avatar initials={initials} super={isSuper} />
                        <div className="min-w-0">
                          <p className="truncate text-sm font-semibold text-slate-900">{user.name}</p>
                          <p className="truncate text-xs text-slate-500">{user.email}</p>
                        </div>
                      </div>
                      <div className="p-1.5">
                        <Link role="menuitem" href="/account" className="flex items-center gap-3 rounded-xl px-3 py-2 text-sm text-slate-700 hover:bg-slate-100 hover:text-slate-900">
                          <KeyRound className="size-4 text-slate-400" aria-hidden /> {accountLabel}
                        </Link>
                        <button role="menuitem" onClick={signOut} disabled={signingOut} className="flex w-full items-center gap-3 rounded-xl px-3 py-2 text-sm text-red-600 hover:bg-red-50 disabled:opacity-60">
                          <LogOut className="size-4" aria-hidden /> {signingOut ? "Signing out…" : "Sign out"}
                        </button>
                      </div>
                    </div>
                  </>
                )}
              </div>
            </div>
          </header>

          <PrintFrame className="mx-auto max-w-7xl px-4 py-6 sm:px-6 lg:px-8 lg:py-8 print:max-w-none print:p-0">{children}</PrintFrame>
        </div>
        <AssistantPanel modules={user.modules} />
        <ShortcutHelp />
        <SessionKeeper />
      </div>
      </PrintProvider>
    </ToastProvider>
  );
}

const noopSubscribe = () => () => {};
const todayLabel = () => new Date().toLocaleDateString("en-IN", { weekday: "long", day: "numeric", month: "long", year: "numeric" });

function Avatar({ initials, super: isSuper }: { initials: string; super?: boolean }) {
  return (
    <span
      className={cx(
        "grid size-9 shrink-0 place-items-center rounded-full bg-linear-to-br text-xs font-semibold text-white shadow-sm ring-2 ring-white/80",
        isSuper ? "from-amber-400 to-orange-500" : "from-brand-400 to-brand-700"
      )}
      aria-hidden
    >
      {initials}
    </span>
  );
}

/** The button at the top of the side menu that makes it narrow (icons only) or wide again. */
function SidebarToggle({ collapsed, onClick }: { collapsed: boolean; onClick: () => void }) {
  const label = collapsed ? "Expand menu" : "Collapse menu";
  return (
    <button onClick={onClick} title={label} aria-label={label} aria-expanded={!collapsed} className="shrink-0 rounded-lg p-1.5 text-brand-200 transition-colors hover:bg-white/10 hover:text-white">
      {collapsed ? <PanelLeftOpen className="size-4.5" /> : <PanelLeftClose className="size-4.5" />}
    </button>
  );
}

function NavGroup({ title, items, isActive, empty, tab, mini }: { title: string; items: NavItem[]; isActive: (i: NavItem) => boolean; empty?: string; tab?: string | null; mini?: boolean }) {
  return (
    <div className={cx("first:mt-0", mini ? "mt-3 border-t border-white/10 pt-3 first:border-t-0 first:pt-0" : "mt-5")}>
      {title && !mini && <p className="px-3 pb-2 text-[10.5px] font-semibold uppercase tracking-[0.12em] text-brand-200/60">{title}</p>}
      {items.length === 0 && empty && !mini ? <p className="px-3 py-2 text-xs text-brand-200/80">{empty}</p> : null}
      <ul className="space-y-0.5">
        {items.map((item) => {
          const active = isActive(item);
          return (
            <li key={item.href}>
              <Link
                href={item.href}
                aria-current={active ? "page" : undefined}
                title={mini ? item.label : undefined}
                className={cx(
                  "group relative flex items-center rounded-xl py-2 text-sm transition-all duration-150",
                  mini ? "justify-center px-0" : "gap-3 px-2.5",
                  active
                    ? "bg-linear-to-r from-white/[0.14] to-white/[0.04] font-medium text-white shadow-sm ring-1 ring-inset ring-white/10"
                    : "text-brand-100/85 hover:bg-white/[0.07] hover:text-white"
                )}
              >
                {active && <span className="absolute -left-3 top-1/2 h-5 w-1 -translate-y-1/2 rounded-r-full bg-brand-300 shadow-[0_0_12px_var(--color-brand-300)]" aria-hidden />}
                <span
                  className={cx(
                    "grid size-7 shrink-0 place-items-center rounded-lg transition-colors",
                    active ? "bg-linear-to-br from-brand-400 to-brand-600 text-white shadow-md shadow-brand-950/40" : "bg-white/[0.06] text-brand-200 group-hover:bg-white/10 group-hover:text-white"
                  )}
                >
                  {item.icon}
                </span>
                <span className={mini ? "sr-only" : "truncate"}>{item.label}</span>
              </Link>
              {!mini && active && item.sections && item.sections.length > 1 && <SectionNav href={item.href} sections={item.sections} tab={tab} />}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** The open module's tabs, grouped under small headings when the module defines groups. */
function SectionNav({ href, sections, tab }: { href: string; sections: NonNullable<NavItem["sections"]>; tab?: string | null }) {
  const current = sections.some((s) => s.key === tab) ? tab : sections[0].key;
  const groups: { name?: string; items: typeof sections }[] = [];
  for (const s of sections) {
    const last = groups[groups.length - 1];
    if (last && last.name === s.group) last.items.push(s);
    else groups.push({ name: s.group, items: [s] });
  }
  return (
    <div className="mb-2 ml-[1.35rem] mt-1.5 border-l border-white/10 pl-2.5">
      {groups.map((g, gi) => (
        <div key={gi} className={gi > 0 ? "mt-2" : undefined}>
          {g.name && <p className="px-2 pb-0.5 pt-1 text-[10px] font-semibold uppercase tracking-wider text-brand-200/60">{g.name}</p>}
          <ul className="space-y-px">
            {g.items.map((s) => (
              <li key={s.key}>
                <Link
                  href={`${href}?tab=${s.key}`}
                  aria-current={s.key === current ? "page" : undefined}
                  className={cx(
                    "relative block rounded-lg px-2.5 py-1.5 text-[13px] transition-colors",
                    s.key === current
                      ? "bg-white/10 font-medium text-white before:absolute before:-left-[13px] before:top-1/2 before:size-1.5 before:-translate-y-1/2 before:rounded-full before:bg-brand-300"
                      : "text-brand-100/75 hover:bg-white/[0.07] hover:text-white"
                  )}
                >
                  {s.label}
                </Link>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}
