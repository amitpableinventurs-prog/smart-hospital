"use client";

import { ChevronLeft, ChevronRight, CircleCheck, Inbox, LoaderCircle, TriangleAlert, X } from "lucide-react";
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { Paged } from "@/lib/client";

/** Copy of `obj` without `key` (e.g. to clear one field error). */
export function omitKey<T>(obj: Record<string, T>, key: string): Record<string, T> {
  const next = { ...obj };
  delete next[key];
  return next;
}

export function cx(...c: (string | false | null | undefined)[]) {
  return c.filter(Boolean).join(" ");
}

/* ---------- Buttons ---------- */

type Variant = "primary" | "secondary" | "danger" | "ghost";
const variants: Record<Variant, string> = {
  primary: "bg-linear-to-b from-brand-500 to-brand-600 text-white shadow-sm shadow-brand-900/20 ring-1 ring-inset ring-white/10 hover:from-brand-600 hover:to-brand-700",
  secondary: "bg-white text-slate-700 shadow-xs ring-1 ring-inset ring-slate-200 hover:bg-slate-50 hover:ring-slate-300",
  danger: "bg-linear-to-b from-red-500 to-red-600 text-white shadow-sm shadow-red-900/20 hover:from-red-600 hover:to-red-700",
  ghost: "text-slate-600 hover:bg-slate-100 hover:text-slate-900",
};

export function Button({
  variant = "primary",
  loading,
  className,
  children,
  disabled,
  ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; loading?: boolean }) {
  return (
    <button
      data-ui="button"
      {...props}
      disabled={disabled || loading}
      className={cx(
        "inline-flex items-center justify-center gap-2 rounded-xl px-3.5 py-2 text-sm font-medium transition-all duration-150 active:scale-[0.98]",
        "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-500 disabled:cursor-not-allowed disabled:opacity-60",
        variants[variant],
        className
      )}
    >
      {loading && <LoaderCircle className="size-4 animate-spin" aria-hidden />}
      {children}
    </button>
  );
}

/* ---------- Layout bits ---------- */

export function PageHeader({ title, description, actions }: { title: string; description?: string; actions?: ReactNode }) {
  return (
    <div className="page-header mb-6 flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
      <div className="min-w-0">
        <h1 className="text-2xl font-semibold tracking-tight text-slate-900 sm:text-[1.65rem]">{title}</h1>
        {description && <p className="mt-1 max-w-3xl text-sm text-slate-500">{description}</p>}
      </div>
      {actions && <div className="flex flex-wrap gap-2">{actions}</div>}
    </div>
  );
}

/** `ui` tags the box for the print styles (globals.css): "card", or "stat" for a summary figure. */
export function Card({ className, children, ui = "card" }: { className?: string; children: ReactNode; ui?: "card" | "stat" }) {
  return <div data-ui={ui} className={cx("rounded-2xl border border-slate-200/80 bg-white shadow-card print:shadow-none", className)}>{children}</div>;
}

export function CardHeader({ title, description, actions }: { title: string; description?: string; actions?: ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-3 border-b border-slate-100 px-5 py-4 [&_h2]:tracking-tight">
      <div>
        <h2 className="text-sm font-semibold text-slate-900">{title}</h2>
        {description && <p className="mt-0.5 text-xs text-slate-500">{description}</p>}
      </div>
      {actions}
    </div>
  );
}

export function StatCard({ label, value, hint, icon, tone = "brand" }: { label: string; value: ReactNode; hint?: string; icon?: ReactNode; tone?: "brand" | "amber" | "red" | "slate" }) {
  const tones = {
    brand: "from-brand-400 to-brand-600 shadow-brand-600/25",
    amber: "from-amber-400 to-orange-500 shadow-amber-500/25",
    red: "from-rose-400 to-red-600 shadow-red-600/25",
    slate: "from-slate-400 to-slate-600 shadow-slate-600/25",
  };
  const glows = { brand: "bg-brand-400/15", amber: "bg-amber-400/15", red: "bg-red-400/15", slate: "bg-slate-400/15" };
  return (
    <Card ui="stat" className="relative overflow-hidden p-5">
      <div className={cx("pointer-events-none absolute -right-8 -top-10 size-32 rounded-full blur-2xl print:hidden", glows[tone])} aria-hidden />
      <div className="relative flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="truncate text-xs font-medium text-slate-500">{label}</p>
          {/* Sized for amounts like ₹26,80,000.00 to fit beside the icon in a quarter-width card. */}
          <p className="mt-1.5 break-words text-xl font-semibold tabular-nums tracking-tight text-slate-900">{value}</p>
          {hint && <p className="mt-1 text-[11px] leading-snug text-slate-500">{hint}</p>}
        </div>
        {icon && <div className={cx("shrink-0 rounded-xl bg-linear-to-br p-2 text-white shadow-lg [&_svg]:size-4 [&_svg]:text-white", tones[tone])}>{icon}</div>}
      </div>
    </Card>
  );
}

const badgeTones: Record<string, string> = {
  green: "bg-emerald-50 text-emerald-700 ring-emerald-600/20",
  amber: "bg-amber-50 text-amber-800 ring-amber-600/20",
  red: "bg-red-50 text-red-700 ring-red-600/20",
  blue: "bg-brand-50 text-brand-700 ring-brand-600/20",
  slate: "bg-slate-100 text-slate-700 ring-slate-500/20",
  violet: "bg-violet-50 text-violet-700 ring-violet-600/20",
};

export function Badge({ tone = "slate", children }: { tone?: keyof typeof badgeTones; children: ReactNode }) {
  return (
    <span data-ui="badge" className={cx("inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-xs font-medium ring-1 ring-inset whitespace-nowrap [&:has(>svg)>.badge-dot]:hidden", badgeTones[tone])}>
      <span className="badge-dot size-1.5 shrink-0 rounded-full bg-current opacity-70 print:hidden" aria-hidden />
      {children}
    </span>
  );
}

/** Map common status words to a badge tone. */
export function statusTone(value: string): keyof typeof badgeTones {
  const v = value.toLowerCase();
  // Checked in order: "unpaid" / "inactive" must not fall through to "paid" / "active".
  if (/(unpaid|partial|refund due)/.test(v)) return "amber";
  if (/(cancel|rejected|absent|no-show|resigned|inactive|maintenance|^stat$|fail|out of stock|out of order|expired|critical)/.test(v)) return "red";
  if (/(completed|paid|approved|settled|active|available|discharged|on duty|reported|verified|pass|in stock|working)/.test(v)) return "green";
  if (/(pending|waiting|review|requested|urgent|on leave|on trip|transferred|warning|low stock|sent out|result entered|abnormal)/.test(v)) return "amber";
  if (/(ipd|admitted|in progress|in consultation|dispatched|sample|in process|collected|received)/.test(v)) return "violet";
  return "blue";
}

/* ---------- Form controls ---------- */

export const inputClass =
  "block w-full rounded-xl border-0 bg-white px-3 py-2 text-sm text-slate-900 shadow-xs ring-1 ring-inset ring-slate-200 outline-none transition-shadow placeholder:text-slate-400 hover:ring-slate-300 focus:ring-2 focus:ring-inset focus:ring-brand-500 focus:shadow-[0_0_0_4px_color-mix(in_oklab,var(--color-brand-500)_15%,transparent)] disabled:bg-slate-50 disabled:text-slate-500";

export function Field({ label, htmlFor, required, error, hint, className, children }: { label: string; htmlFor: string; required?: boolean; error?: string; hint?: string; className?: string; children: ReactNode }) {
  return (
    <div className={className}>
      <label htmlFor={htmlFor} className="mb-1.5 block text-sm font-medium text-slate-700">
        {label}
        {required ? <span className="ml-0.5 text-red-600">*</span> : <span className="ml-1 text-xs font-normal text-slate-400">(optional)</span>}
      </label>
      {children}
      {error ? (
        <p id={`${htmlFor}-error`} className="mt-1 text-xs text-red-600">{error}</p>
      ) : hint ? (
        <p className="mt-1 text-xs text-slate-500">{hint}</p>
      ) : null}
    </div>
  );
}

/** After a failed save: scroll to and focus the first field marked invalid (inside `root`, default the page). */
export function focusFirstInvalid(root?: HTMLElement | null) {
  requestAnimationFrame(() => {
    // An input marked invalid, or the message a <Field> shows under its control.
    const hit = (root ?? document).querySelector<HTMLElement>('[aria-invalid="true"], p[id$="-error"]');
    if (!hit) return;
    const el = hit.tagName === "P" ? (document.getElementById(hit.id.slice(0, -"-error".length)) ?? hit) : hit;
    el.scrollIntoView({ block: "center", behavior: "smooth" });
    el.focus({ preventScroll: true });
  });
}

export function errorRing(error?: string) {
  return error ? "ring-red-400 focus:ring-red-500" : "";
}

/* ---------- States ---------- */

export function Spinner({ label = "Loading…" }: { label?: string }) {
  return (
    <div className="flex items-center justify-center gap-2 py-16 text-sm text-slate-500" role="status">
      <LoaderCircle className="size-5 animate-spin text-brand-600" aria-hidden />
      {label}
    </div>
  );
}

export function EmptyState({ title, description, action }: { title: string; description?: string; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center px-6 py-16 text-center">
      <div data-ui="empty-icon" className="rounded-2xl bg-linear-to-br from-brand-50 to-slate-100 p-4 ring-1 ring-inset ring-slate-200/70">
        <Inbox className="size-6 text-brand-500" aria-hidden />
      </div>
      <p className="mt-3 text-sm font-medium text-slate-900">{title}</p>
      {description && <p className="mt-1 max-w-sm text-sm text-slate-500">{description}</p>}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

export function ErrorState({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div className="flex flex-col items-center justify-center px-6 py-14 text-center" role="alert">
      <div className="rounded-2xl bg-red-50 p-4 ring-1 ring-inset ring-red-100">
        <TriangleAlert className="size-6 text-red-500" aria-hidden />
      </div>
      <p className="mt-3 text-sm font-medium text-slate-900">Couldn&apos;t load data</p>
      <p className="mt-1 max-w-sm text-sm text-slate-500">{message}</p>
      {onRetry && (
        <Button variant="secondary" className="mt-4" onClick={onRetry}>
          Try again
        </Button>
      )}
    </div>
  );
}

export function Alert({ tone = "red", children }: { tone?: "red" | "amber" | "green"; children: ReactNode }) {
  const t = { red: "bg-red-50 text-red-800 ring-red-200", amber: "bg-amber-50 text-amber-900 ring-amber-200", green: "bg-emerald-50 text-emerald-800 ring-emerald-200" };
  return <div className={cx("rounded-xl px-4 py-3 text-sm ring-1 ring-inset", t[tone])} role={tone === "red" ? "alert" : "status"}>{children}</div>;
}

/* ---------- Pagination ---------- */

export function Pagination({ pagination, onPage }: { pagination?: Paged; onPage: (p: number) => void }) {
  if (!pagination || pagination.total === 0) return null;
  const { page, totalPages, total, limit } = pagination;
  const from = (page - 1) * limit + 1;
  const to = Math.min(total, page * limit);
  return (
    <div className="flex items-center justify-between gap-3 border-t border-slate-100 px-5 py-3 text-sm text-slate-600">
      <span>
        Showing <span className="font-medium tabular-nums">{from}–{to}</span> of <span className="font-medium tabular-nums">{total}</span>
      </span>
      <div className="flex items-center gap-1">
        <Button variant="ghost" className="px-2" disabled={page <= 1} onClick={() => onPage(page - 1)} aria-label="Previous page">
          <ChevronLeft className="size-4" />
        </Button>
        <span className="tabular-nums px-1">
          {page} / {totalPages}
        </span>
        <Button variant="ghost" className="px-2" disabled={page >= totalPages} onClick={() => onPage(page + 1)} aria-label="Next page">
          <ChevronRight className="size-4" />
        </Button>
      </div>
    </div>
  );
}

/* ---------- Modal ---------- */

export function Modal({ open, onClose, title, description, children, footer, size = "lg" }: { open: boolean; onClose: () => void; title: string; description?: string; children: ReactNode; footer?: ReactNode; size?: "md" | "lg" | "xl" }) {
  const ref = useRef<HTMLDivElement>(null);
  // Callers pass inline handlers; keep the latest in a ref so a parent re-render (e.g. a board
  // refreshing every 30 s) does not re-run the effect and steal focus from an open dropdown.
  const closeRef = useRef(onClose);
  useEffect(() => {
    closeRef.current = onClose;
  });
  useHotkeyLayer(open);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && closeRef.current();
    document.addEventListener("keydown", onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const body = ref.current?.querySelector<HTMLElement>("[data-modal-body]");
    (body?.querySelector<HTMLElement>("input:not([type=hidden]),select,textarea") ?? ref.current?.querySelector<HTMLElement>("input,select,textarea,button"))?.focus();
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = prev;
    };
  }, [open]);

  if (!open) return null;
  const widths = { md: "max-w-md", lg: "max-w-2xl", xl: "max-w-4xl" };
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center p-0 sm:items-center sm:p-4">
      <div className="absolute inset-0 animate-fade-in bg-slate-950/45 backdrop-blur-sm" onClick={onClose} aria-hidden />
      <div ref={ref} role="dialog" aria-modal="true" aria-label={title} className={cx("relative flex max-h-[92vh] w-full animate-pop-in flex-col rounded-t-3xl bg-white shadow-pop ring-1 ring-slate-900/5 sm:rounded-2xl", widths[size])}>
        <div className="flex items-start justify-between gap-4 border-b border-slate-100 px-6 py-4">
          <div>
            <h2 className="text-base font-semibold tracking-tight text-slate-900">{title}</h2>
            {description && <p className="mt-0.5 text-sm text-slate-500">{description}</p>}
          </div>
          <button onClick={onClose} className="rounded-lg p-1.5 text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-700" aria-label="Close">
            <X className="size-5" />
          </button>
        </div>
        <div data-modal-body className="overflow-y-auto px-6 py-5">{children}</div>
        {footer && <div className="flex justify-end gap-2 rounded-b-2xl border-t border-slate-100 bg-slate-50/70 px-6 py-4">{footer}</div>}
      </div>
    </div>
  );
}

export function ConfirmDialog({ open, title, message, confirmLabel = "Confirm", danger, loading, error, onConfirm, onClose }: { open: boolean; title: string; message: ReactNode; confirmLabel?: string; danger?: boolean; loading?: boolean; error?: string | null; onConfirm: () => void; onClose: () => void }) {
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={title}
      size="md"
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={loading}>
            Cancel
          </Button>
          <Button variant={danger ? "danger" : "primary"} onClick={onConfirm} loading={loading}>
            {confirmLabel}
          </Button>
        </>
      }
    >
      <div className="space-y-3 text-sm text-slate-600">
        <div>{message}</div>
        {error && <Alert>{error}</Alert>}
      </div>
    </Modal>
  );
}

/* ---------- Toasts ---------- */

interface Toast {
  id: number;
  message: string;
  tone: "success" | "error";
}
const ToastCtx = createContext<(message: string, tone?: Toast["tone"]) => void>(() => {});

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const push = useCallback((message: string, tone: Toast["tone"] = "success") => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t, { id, message, tone }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 4500);
  }, []);
  return (
    <ToastCtx.Provider value={push}>
      {children}
      <div className="pointer-events-none fixed bottom-4 right-4 z-[60] flex w-[min(24rem,calc(100vw-2rem))] flex-col gap-2" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={cx("pointer-events-auto flex animate-pop-in items-start gap-2.5 rounded-xl px-4 py-3 text-sm shadow-pop ring-1", t.tone === "success" ? "bg-white/95 text-slate-800 ring-slate-200 backdrop-blur" : "bg-red-600 text-white ring-red-700")}>
            {t.tone === "success" ? <CircleCheck className="mt-0.5 size-4 shrink-0 text-emerald-600" /> : <TriangleAlert className="mt-0.5 size-4 shrink-0" />}
            <span>{t.message}</span>
          </div>
        ))}
      </div>
    </ToastCtx.Provider>
  );
}

export function useToast() {
  return useContext(ToastCtx);
}

/* ---------- Hooks ---------- */

/** Debounce a value, e.g. a search box, before sending it to the API. */
export function useDebounced<T>(value: T, ms = 350) {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

/* ---------- Keyboard shortcuts ---------- */

function comboOf(e: KeyboardEvent) {
  const printable = e.key.length === 1;
  return [e.ctrlKey || e.metaKey ? "ctrl" : "", e.altKey ? "alt" : "", e.shiftKey && !printable ? "shift" : "", printable ? e.key.toLowerCase() : e.key]
    .filter(Boolean)
    .join("+");
}

function isTyping(target: EventTarget | null) {
  const el = target as HTMLElement | null;
  return !!el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable);
}

type Bindings = Record<string, (e: KeyboardEvent) => void>;
type Scope = { seq: number; ref: { current: Bindings } };

/**
 * One keydown listener for the whole app. Screens register their keys with useHotkeys; the most
 * recently enabled screen wins, and an open Modal hides the screens behind it (useHotkeyLayer).
 * Keys no screen handles fall back to defaults that work everywhere (see fallbackHotkey).
 */
type Registry = { seq: number; scopes: Set<Scope>; layers: number[]; installed: boolean; handle: (e: KeyboardEvent) => void };
// One registry per page, kept on window: when this file is reloaded during development (or bundled
// twice), a second copy would otherwise add its own listener, and the stale one, whose screens have
// all unregistered, would take every key first and leave the screen's own keys unanswered.
const hotkeys: Registry = ((typeof window !== "undefined" ? ((window as unknown as { __hotkeys?: Registry }).__hotkeys ??= { seq: 0, scopes: new Set(), layers: [], installed: false, handle: () => {} }) : null) ??
  { seq: 0, scopes: new Set(), layers: [], installed: false, handle: () => {} });
// The single listener always calls the newest handler.
hotkeys.handle = (e) => onHotkey(e);

function onHotkey(e: KeyboardEvent) {
  if (e.defaultPrevented || e.isComposing) return;
  const combo = comboOf(e);
  const barrier = hotkeys.layers.length ? Math.max(...hotkeys.layers) : -1;
  const scopes = [...hotkeys.scopes].filter((s) => s.seq > barrier).sort((a, b) => b.seq - a.seq);
  for (const scope of scopes) {
    const fn = scope.ref.current[combo];
    if (!fn) continue;
    if (combo.length === 1 && isTyping(e.target)) return;
    e.preventDefault();
    if (!e.repeat) fn(e);
    return;
  }
  fallbackHotkey(e, combo);
}

function installHotkeys() {
  if (hotkeys.installed || typeof window === "undefined") return;
  hotkeys.installed = true;
  window.addEventListener("keydown", (e) => hotkeys.handle(e));
}

/** Label of a combo as shown in a <Kbd> hint: "ctrl+s" -> "Ctrl+S", "F2" -> "F2". */
function comboLabel(combo: string) {
  return combo.split("+").map((p) => (p.length === 1 ? p.toUpperCase() : p[0].toUpperCase() + p.slice(1))).join("+");
}

const visible = (el: Element) => (el as HTMLElement).offsetParent !== null || (el as HTMLElement).getClientRects().length > 0;

/** The open dialog on top, else the page. */
function hotkeyRoot(): HTMLElement {
  const dialogs = [...document.querySelectorAll<HTMLElement>('[role="dialog"][aria-modal="true"]')].filter(visible);
  return dialogs[dialogs.length - 1] ?? document.body;
}

/** Shortcuts every screen gets without wiring anything up. */
function fallbackHotkey(e: KeyboardEvent, combo: string) {
  const isFn = /^F\d{1,2}$/.test(combo);
  const isSave = combo === "ctrl+s" || combo === "F10";
  if (!isFn && !isSave && combo !== "ctrl+p") return;
  if (combo === "F5" || combo === "F11" || combo === "F12") return; // leave reload, full screen and dev tools alone
  if (combo === "ctrl+p") return; // the browser's print is the right default

  if (combo === "F1") {
    e.preventDefault();
    if (!e.repeat) window.dispatchEvent(new Event("hotkeys:help"));
    return;
  }
  e.preventDefault(); // F3 (find), F7 (caret browsing), F10 (menu bar) and Ctrl+S (save page) would otherwise do browser things
  if (e.repeat) return;
  const root = hotkeyRoot();

  // 1. A button or link that shows this key as a hint, e.g. "New patient <Kbd>F2</Kbd>".
  const label = comboLabel(combo);
  const hinted = [...root.querySelectorAll("kbd")].find((k) => k.textContent?.trim() === label && visible(k))?.closest<HTMLElement>("button,a");
  if (hinted) {
    if (!(hinted as HTMLButtonElement).disabled) hinted.click();
    return;
  }

  // 2. F3: the search box.
  if (combo === "F3") {
    const search = [...root.querySelectorAll<HTMLInputElement>('input[type="search"],input[aria-label^="Search" i],input[placeholder^="Search" i]')].find(visible);
    search?.focus();
    search?.select();
    return;
  }

  // 3. Ctrl+S / F10: submit the form being typed in, or the only form on the screen.
  if (isSave) {
    const active = document.activeElement as HTMLElement | null;
    let form = root.tagName === "FORM" ? (root as HTMLFormElement) : active && root.contains(active) ? active.closest("form") : null;
    if (!form) {
      const forms = [...root.querySelectorAll("form")].filter(visible);
      if (forms.length === 1) form = forms[0];
    }
    // A disabled submit button means it is already saving (or cannot be saved yet).
    if (form && !form.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled) form.requestSubmit();
  }
}

/**
 * Marg-style hotkeys, e.g. { F2: newBill, "ctrl+s": save, F10: save }.
 * Function keys and ctrl/alt combos work while typing; plain characters do not.
 * Without a binding, F1 shows the shortcut list, F2 etc. press the button showing that key,
 * F3 focuses the search box and Ctrl+S / F10 submit the form.
 */
export function useHotkeys(bindings: Bindings, enabled = true) {
  const ref = useRef(bindings);
  useEffect(() => {
    ref.current = bindings;
  });
  useEffect(() => {
    if (!enabled) return;
    installHotkeys();
    const scope: Scope = { seq: ++hotkeys.seq, ref };
    hotkeys.scopes.add(scope);
    return () => {
      hotkeys.scopes.delete(scope);
    };
  }, [enabled]);
}

/**
 * Marks a modal layer: while open, keys registered by the screens behind it are ignored.
 * A layout effect runs before the (passive) useHotkeys effects of the modal's own content,
 * so the content registers above the layer.
 */
export function useHotkeyLayer(open: boolean) {
  useLayoutEffect(() => {
    if (!open) return;
    installHotkeys();
    const seq = ++hotkeys.seq;
    hotkeys.layers.push(seq);
    return () => {
      hotkeys.layers = hotkeys.layers.filter((l) => l !== seq);
    };
  }, [open]);
}

/** Installs the app-wide defaults (F1, F2 hints, F3, Ctrl+S / F10) on screens that register no keys. */
export function useGlobalHotkeys() {
  useEffect(installHotkeys, []);
}

export function Kbd({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <kbd className={cx("rounded border border-current/25 bg-black/5 px-1 py-px font-mono text-[10px] font-medium leading-none opacity-80", className)}>
      {children}
    </kbd>
  );
}
