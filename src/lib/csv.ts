"use client";

type Cell = string | number | null | undefined;

/**
 * One CSV cell, written so Excel shows it as it was:
 *  - codes Excel would turn into numbers stay text — leading zeros (HSN 0401,
 *    pin codes) and long digit runs (ABHA, Aadhaar, account numbers) that would
 *    otherwise lose their zeros or show as 1.23E+13, and +91 phone numbers;
 *  - text starting with = + - @ cannot run as a formula (CSV injection), while
 *    real negative numbers such as -150.50 stay numbers.
 */
export function csvCell(v: Cell): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "";
  let s = v;
  if ((/^\d+$/.test(s) && (/^0\d/.test(s) || s.length > 11)) || /^\+\d[\d -]*$/.test(s)) return `="${s}"`;
  if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Download rows as a CSV file that opens cleanly in Excel (UTF-8 BOM, CRLF lines). */
export function downloadCsv(filename: string, headers: string[], rows: Cell[][]) {
  const csv = "﻿" + [headers, ...rows].map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";
  const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename.replace(/[\\/:*?"<>|]+/g, "-");
  a.click();
  URL.revokeObjectURL(url);
}
