import "server-only";
import nodemailer, { type Transporter } from "nodemailer";
import { orgInfo } from "./org";

/**
 * Outgoing email over SMTP, configured in .env.local:
 *   SMTP_HOST, SMTP_PORT (default 587), SMTP_SECURE (1 for port 465),
 *   SMTP_USER, SMTP_PASS, SMTP_FROM (default SMTP_USER).
 * Without SMTP_HOST nothing is sent and callers are told so; nothing fails because of email.
 */

declare global {
  var __mailer: { key: string; transport: Transporter } | undefined;
}

export function mailConfigured() {
  return Boolean(process.env.SMTP_HOST);
}

function transport() {
  const port = Number(process.env.SMTP_PORT) || 587;
  const secure = process.env.SMTP_SECURE === "1" || port === 465;
  const key = `${process.env.SMTP_HOST}:${port}:${secure}:${process.env.SMTP_USER ?? ""}`;
  if (globalThis.__mailer?.key === key) return globalThis.__mailer.transport;
  const t = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port,
    secure,
    auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS ?? "" } : undefined,
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 15_000,
  });
  globalThis.__mailer = { key, transport: t };
  return t;
}

export type MailResult = { sent: true } | { sent: false; reason: string };

export async function sendMail(msg: { to: string; subject: string; text: string; html: string }): Promise<MailResult> {
  if (!mailConfigured()) return { sent: false, reason: "Email is not set up on the server (SMTP)" };
  const name = orgInfo().name;
  const from = process.env.SMTP_FROM || process.env.SMTP_USER || "";
  try {
    await transport().sendMail({ from: from.includes("<") ? from : `"${name}" <${from}>`, ...msg });
    return { sent: true };
  } catch (err) {
    console.error("[mail] sending failed:", (err as Error).message);
    return { sent: false, reason: "The email could not be sent. Check the SMTP settings." };
  }
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** Sign-in details for a new admin, or a password set for them by the super admin. */
export function loginDetailsMail(o: { kind: "created" | "reset"; name: string; email: string; password: string; signInUrl: string }) {
  const org = orgInfo().name;
  const subject = o.kind === "created" ? `Your ${org} account` : `Your ${org} password was reset`;
  const intro = o.kind === "created" ? `An account has been created for you on ${org}.` : `Your password on ${org} has been reset by the administrator.`;
  const text = [
    `Hello ${o.name},`,
    "",
    intro,
    "",
    `Sign in at: ${o.signInUrl}`,
    `Email: ${o.email}`,
    `Password: ${o.password}`,
    "",
    "Please change this password after signing in (Account → Change password), and do not share it.",
  ].join("\n");
  const html = `<div style="font-family:Arial,sans-serif;font-size:14px;color:#0f172a">
<p>Hello ${esc(o.name)},</p>
<p>${esc(intro)}</p>
<table style="border-collapse:collapse;margin:12px 0">
<tr><td style="padding:4px 12px 4px 0;color:#64748b">Sign in at</td><td><a href="${esc(o.signInUrl)}">${esc(o.signInUrl)}</a></td></tr>
<tr><td style="padding:4px 12px 4px 0;color:#64748b">Email</td><td>${esc(o.email)}</td></tr>
<tr><td style="padding:4px 12px 4px 0;color:#64748b">Password</td><td style="font-family:monospace;font-size:15px"><b>${esc(o.password)}</b></td></tr>
</table>
<p>Please change this password after signing in (Account → Change password), and do not share it.</p>
</div>`;
  return { to: o.email, subject, text, html };
}

/** Notice after a user changed their own password (the password itself is not sent: they chose it). */
export function passwordChangedMail(o: { name: string; email: string; at: Date }) {
  const org = orgInfo().name;
  const when = o.at.toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" });
  const text = `Hello ${o.name},\n\nThe password of your ${org} account (${o.email}) was changed on ${when}. Other devices were signed out.\n\nIf you did not do this, contact the administrator straight away.`;
  const html = `<div style="font-family:Arial,sans-serif;font-size:14px;color:#0f172a"><p>Hello ${esc(o.name)},</p><p>The password of your ${esc(org)} account (${esc(o.email)}) was changed on ${esc(when)}. Other devices were signed out.</p><p>If you did not do this, contact the administrator straight away.</p></div>`;
  return { to: o.email, subject: `Your ${org} password was changed`, text, html };
}

/** The address users open to sign in, from the request (works on the LAN address too). */
export function signInUrl(req: Request) {
  const fixed = process.env.APP_URL?.replace(/\/+$/, "");
  if (fixed) return `${fixed}/login`;
  const url = new URL(req.url);
  const proto = req.headers.get("x-forwarded-proto")?.split(",")[0].trim() || url.protocol.replace(":", "");
  const host = req.headers.get("x-forwarded-host") || req.headers.get("host") || url.host;
  return `${proto}://${host}/login`;
}
