"use client";

import { createContext, useContext, useEffect, useState, type ReactNode } from "react";

/**
 * Standard print layout for report screens.
 *
 * A report registers what it is with <PrintInfo title subtitle />. While one is
 * registered, printing the page (Print button, Ctrl+P or the browser menu)
 * produces a formal A4 report: the hospital letterhead, the report title and
 * period, the content with clean bordered tables, signature lines, and on every
 * page a running footer with "printed by / on" and "Page x of y". On screen
 * nothing changes. Purpose-built documents (bills, lab reports, payslips…)
 * keep their own layouts and do not use this.
 */

export interface Letterhead {
  name: string;
  address: string;
  phone: string;
  email: string;
  website: string;
  gstin: string;
  /** Same-origin URL of the logo, or null. */
  logo: string | null;
}

export interface PrintJob {
  title: string;
  /** Period, filters or scope, e.g. "01 Dec 2026 – 04 Dec 2026 · Main Store". */
  subtitle?: string;
  /** Signature boxes at the end, e.g. ["Prepared by", "Checked by", "Authorised signatory"]. */
  signatures?: string[];
}

interface PrintContextValue {
  letterhead: Letterhead;
  userName: string;
  job: PrintJob | null;
  setJob: (job: PrintJob | null) => void;
}

const PrintContext = createContext<PrintContextValue | null>(null);

export function PrintProvider({ letterhead, userName, children }: { letterhead: Letterhead; userName: string; children: ReactNode }) {
  const [job, setJob] = useState<PrintJob | null>(null);
  return <PrintContext.Provider value={{ letterhead, userName, job, setJob }}>{children}</PrintContext.Provider>;
}

export function usePrintJob() {
  return useContext(PrintContext)?.job ?? null;
}

/** Registers the report on screen for printing. Renders nothing. */
export function PrintInfo({ title, subtitle, signatures }: PrintJob) {
  const set = useContext(PrintContext)?.setJob;
  const sig = signatures?.join("|");
  useEffect(() => {
    if (!set) return;
    set({ title, subtitle, signatures: sig ? sig.split("|") : undefined });
    return () => set(null);
  }, [set, title, subtitle, sig]);
  return null;
}

/** "01 Dec 2026 – 04 Dec 2026" (or one date when both are the same). */
export function periodLabel(from?: string | null, to?: string | null) {
  const f = (d?: string | null) => (d ? new Date(`${d.slice(0, 10)}T00:00:00`).toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" }) : "");
  if (from && to) return from.slice(0, 10) === to.slice(0, 10) ? f(from) : `${f(from)} – ${f(to)}`;
  if (to) return `As on ${f(to)}`;
  if (from) return `From ${f(from)}`;
  return "";
}

/** Escapes text for a CSS string literal (used in @page margin boxes). */
function cssString(s: string) {
  return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/[\r\n]+/g, " ")}"`;
}

function stamp(d: Date) {
  return d.toLocaleString("en-IN", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
}

/** Letterhead and title block, shown only when printing. */
function PrintHeader({ job, letterhead: h, printedAt }: { job: PrintJob; letterhead: Letterhead; printedAt: string }) {
  const contact = [h.phone && `Ph: ${h.phone}`, h.email, h.website].filter(Boolean).join("  ·  ");
  return (
    <div className="print-report-header hidden print:block">
      <div className="flex items-center gap-4 border-b-2 border-slate-800 pb-3">
        {/* eslint-disable-next-line @next/next/no-img-element -- printed letterhead logo, same-origin */}
        {h.logo && <img src={h.logo} alt="" className="h-14 w-auto max-w-40 object-contain" />}
        <div className="min-w-0 flex-1">
          <p className="text-[17pt] font-bold leading-tight tracking-tight text-slate-900">{h.name}</p>
          {h.address && <p className="mt-0.5 text-[8.5pt] leading-snug text-slate-600">{h.address}</p>}
          {contact && <p className="text-[8.5pt] leading-snug text-slate-600">{contact}</p>}
        </div>
        {h.gstin && (
          <p className="self-start text-right text-[8pt] text-slate-600">
            GSTIN
            <br />
            <span className="font-semibold text-slate-900">{h.gstin}</span>
          </p>
        )}
      </div>
      <div className="mb-4 mt-3 flex items-end justify-between gap-4 border-b border-slate-300 pb-2">
        <div>
          <p className="text-[13pt] font-bold uppercase tracking-wide text-slate-900">{job.title}</p>
          {job.subtitle && <p className="text-[9pt] text-slate-600">{job.subtitle}</p>}
        </div>
        <p className="shrink-0 text-right text-[8pt] text-slate-500">Generated on {printedAt}</p>
      </div>
    </div>
  );
}

function PrintFooter({ job, userName, printedAt }: { job: PrintJob; userName: string; printedAt: string }) {
  return (
    <div className="print-report-footer hidden print:block">
      {job.signatures?.length ? (
        <div className="mt-12 grid gap-8" style={{ gridTemplateColumns: `repeat(${job.signatures.length}, minmax(0, 1fr))` }}>
          {job.signatures.map((s) => (
            <div key={s} className="border-t border-slate-500 pt-1 text-center text-[8.5pt] text-slate-700">
              {s}
            </div>
          ))}
        </div>
      ) : null}
      <p className="mt-6 text-center text-[8pt] tracking-[0.2em] text-slate-400">— END OF REPORT —</p>
      <p className="mt-1 text-center text-[7.5pt] text-slate-400">
        Computer-generated report · printed by {userName} on {printedAt}
      </p>
    </div>
  );
}

/**
 * Wraps the page content in the app shell. When a report is registered it adds
 * the print-only header and footer and switches on the report print styles.
 */
export function PrintFrame({ className, children }: { className?: string; children: ReactNode }) {
  const ctx = useContext(PrintContext);
  const job = ctx?.job ?? null;
  const [printedAt, setPrintedAt] = useState("");

  useEffect(() => {
    if (!job) return;
    const update = () => setPrintedAt(stamp(new Date()));
    update();
    window.addEventListener("beforeprint", update);
    return () => window.removeEventListener("beforeprint", update);
  }, [job]);

  if (!ctx || !job) return <main className={className}>{children}</main>;
  const running = `${ctx.letterhead.name} · ${job.title}`;
  return (
    <main className={className} data-print-report="">
      {/* Running header and page numbers on every printed page (Chromium / Edge / Chrome). */}
      <style>{`@media print {
  @page report { @bottom-left { content: ${cssString(running)}; } @bottom-right { content: "Page " counter(page) " of " counter(pages); } }
}`}</style>
      <PrintHeader job={job} letterhead={ctx.letterhead} printedAt={printedAt} />
      {children}
      <PrintFooter job={job} userName={ctx.userName} printedAt={printedAt} />
    </main>
  );
}
