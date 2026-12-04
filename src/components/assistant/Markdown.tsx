"use client";

import Link from "next/link";
import { Fragment, type ReactNode } from "react";

/**
 * Small Markdown renderer for assistant replies: headings, paragraphs, lists,
 * tables, code, bold/italic and links. Builds React elements only (no HTML
 * injection); internal links use client-side navigation.
 */

const INLINE = /(\*\*[^*\n]+\*\*|`[^`\n]+`|\[[^\]\n]+\]\([^)\s]+\)|(?<![\w*])\*[^*\s][^*\n]*\*(?![\w*]))/g;

function inline(text: string, onNavigate?: () => void): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  for (const m of text.matchAll(INLINE)) {
    const tok = m[0];
    const at = m.index ?? 0;
    if (at > last) out.push(text.slice(last, at));
    const key = `${at}`;
    if (tok.startsWith("**")) out.push(<strong key={key} className="font-semibold text-slate-900">{tok.slice(2, -2)}</strong>);
    else if (tok.startsWith("`")) out.push(<code key={key} className="rounded bg-slate-100 px-1 py-0.5 font-mono text-[0.85em] text-slate-800">{tok.slice(1, -1)}</code>);
    else if (tok.startsWith("[")) {
      const [, label, href] = tok.match(/^\[([^\]]+)\]\(([^)\s]+)\)$/) ?? [];
      if (href?.startsWith("/") && !href.startsWith("//")) {
        out.push(<Link key={key} href={href} onClick={onNavigate} className="font-medium text-brand-700 underline decoration-brand-300 underline-offset-2 hover:text-brand-800">{label}</Link>);
      } else if (href && /^https?:\/\//.test(href)) {
        out.push(<a key={key} href={href} target="_blank" rel="noopener noreferrer" className="font-medium text-brand-700 underline decoration-brand-300 underline-offset-2">{label}</a>);
      } else out.push(label ?? tok);
    } else out.push(<em key={key}>{tok.slice(1, -1)}</em>);
    last = at + tok.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

const cells = (row: string) => row.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
const isTableSep = (row: string) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(row);

export function Markdown({ text, onNavigate }: { text: string; onNavigate?: () => void }) {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const blocks: ReactNode[] = [];
  let i = 0;
  const ui = (s: string) => inline(s, onNavigate);

  while (i < lines.length) {
    const line = lines[i];
    const key = `b${i}`;

    if (/^\s*```/.test(line)) {
      const code: string[] = [];
      i++;
      while (i < lines.length && !/^\s*```/.test(lines[i])) code.push(lines[i++]);
      i++;
      blocks.push(<pre key={key} className="overflow-x-auto rounded-lg bg-slate-900 p-3 font-mono text-xs leading-relaxed text-slate-100">{code.join("\n")}</pre>);
      continue;
    }

    const heading = line.match(/^(#{1,4})\s+(.*)$/);
    if (heading) {
      blocks.push(<p key={key} className={heading[1].length <= 2 ? "text-[0.95rem] font-semibold text-slate-900" : "font-semibold text-slate-900"}>{ui(heading[2])}</p>);
      i++;
      continue;
    }

    if (line.includes("|") && i + 1 < lines.length && isTableSep(lines[i + 1])) {
      const head = cells(line);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && lines[i].includes("|") && lines[i].trim()) rows.push(cells(lines[i++]));
      blocks.push(
        <div key={key} className="overflow-x-auto rounded-lg ring-1 ring-slate-200">
          <table className="min-w-full text-xs">
            <thead className="bg-slate-50">
              <tr>{head.map((h, j) => <th key={j} className="whitespace-nowrap px-2.5 py-1.5 text-left font-semibold text-slate-700">{ui(h)}</th>)}</tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {rows.map((r, ri) => (
                <tr key={ri}>{head.map((_, j) => <td key={j} className="px-2.5 py-1.5 align-top text-slate-700">{ui(r[j] ?? "")}</td>)}</tr>
              ))}
            </tbody>
          </table>
        </div>
      );
      continue;
    }

    const bullet = /^\s*[-*•]\s+/;
    const numbered = /^\s*\d+[.)]\s+/;
    if (bullet.test(line) || numbered.test(line)) {
      const ordered = numbered.test(line);
      const re = ordered ? numbered : bullet;
      const items: string[] = [];
      while (i < lines.length && re.test(lines[i])) items.push(lines[i++].replace(re, ""));
      const Tag = ordered ? "ol" : "ul";
      blocks.push(
        <Tag key={key} className={ordered ? "list-decimal space-y-0.5 pl-5" : "list-disc space-y-0.5 pl-5 marker:text-slate-400"}>
          {items.map((it, j) => <li key={j}>{ui(it)}</li>)}
        </Tag>
      );
      continue;
    }

    if (!line.trim()) {
      i++;
      continue;
    }

    const para: string[] = [];
    while (i < lines.length && lines[i].trim() && !/^\s*(```|#{1,4}\s|[-*•]\s|\d+[.)]\s)/.test(lines[i]) && !(lines[i].includes("|") && isTableSep(lines[i + 1] ?? ""))) para.push(lines[i++]);
    blocks.push(
      <p key={key}>
        {para.map((p, j) => (
          <Fragment key={j}>
            {j > 0 && <br />}
            {ui(p)}
          </Fragment>
        ))}
      </p>
    );
  }
  return <div className="space-y-2 break-words">{blocks}</div>;
}
