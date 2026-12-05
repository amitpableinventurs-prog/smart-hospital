#!/usr/bin/env node
/**
 * Browser pass: drives headless Chrome over the DevTools protocol (no extra packages).
 * Signs in through the login form, opens every page the API suite listed, and records
 * uncaught exceptions, console errors, failed requests and error screens; then registers
 * a patient through the form and checks a restricted admin's menu.
 *
 *   node scripts/e2e/browser.mjs  (after run.mjs, which writes the page list to RESULTS_FILE)
 */
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { APP, Client, check, results, section, summary } from "./lib.mjs";

const CHROME = process.env.CHROME ?? "C:/Program Files/Google/Chrome/Application/chrome.exe";
const PORT = 9333;
const SA_EMAIL = process.env.SA_EMAIL ?? "sa@e2e.local";
const SA_PASSWORD = process.env.SA_PASSWORD ?? "E2eSuper@2026";
const pages = JSON.parse(readFileSync(process.env.RESULTS_FILE ?? "e2e-results.json", "utf8")).pages;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const profile = mkdtempSync(path.join(process.env.PROFILE_DIR ?? tmpdir(), "e2e-chrome-"));
const chrome = spawn(CHROME, ["--headless=new", `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--window-size=1440,900", "about:blank"], { stdio: "ignore" });
let target;
for (let i = 0; i < 50 && !target; i++) {
  await sleep(200);
  target = await fetch(`http://127.0.0.1:${PORT}/json/list`).then((r) => r.json()).then((l) => l.find((t) => t.type === "page")).catch(() => null);
}
if (!target) throw new Error("Chrome did not start");

/* ---------- minimal CDP client ---------- */
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
let nextId = 0;
const pending = new Map();
const listeners = [];
ws.onmessage = (m) => {
  const msg = JSON.parse(m.data);
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id);
    pending.delete(msg.id);
    msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
  } else if (msg.method) for (const l of listeners) l(msg);
};
const send = (method, params = {}) => new Promise((resolve, reject) => { const id = ++nextId; pending.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params })); });
const on = (fn) => listeners.push(fn);
const evaluate = async (expression) => (await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })).result?.value;

await Promise.all(["Page.enable", "Runtime.enable", "Log.enable", "Network.enable"].map((m) => send(m)));

/* ---------- per-page problem collection ---------- */
let problems = [];
const inflight = new Set();
let lastActivity = Date.now();
const origin = new URL(APP).origin;
const reqUrls = new Map();
on((m) => {
  const p = m.params;
  if (m.method === "Runtime.exceptionThrown") problems.push(`exception: ${p.exceptionDetails?.exception?.description?.split("\n")[0] ?? p.exceptionDetails?.text}`);
  if (m.method === "Runtime.consoleAPICalled" && p.type === "error") problems.push(`console.error: ${p.args.map((a) => a.value ?? a.description ?? "").join(" ").slice(0, 300)}`);
  if (m.method === "Log.entryAdded" && p.entry.level === "error" && !/favicon/.test(p.entry.url ?? "")) problems.push(`log: ${p.entry.text.slice(0, 200)} ${p.entry.url ?? ""}`);
  if (m.method === "Network.requestWillBeSent") { inflight.add(p.requestId); lastActivity = Date.now(); reqUrls.set(p.requestId, p.request.url); }
  if (m.method === "Network.loadingFinished" || m.method === "Network.loadingFailed") { inflight.delete(p.requestId); lastActivity = Date.now(); }
  if (m.method === "Network.loadingFailed" && !p.canceled && reqUrls.get(p.requestId)?.startsWith(origin)) problems.push(`request failed: ${reqUrls.get(p.requestId)} ${p.errorText}`);
  if (m.method === "Network.responseReceived" && p.response.url.startsWith(`${origin}/api/`) && p.response.status >= 500) problems.push(`HTTP ${p.response.status} ${p.response.url.replace(origin, "")}`);
});

async function settle(max = 12000) {
  const t0 = Date.now();
  await sleep(300);
  while (Date.now() - t0 < max) {
    if (inflight.size === 0 && Date.now() - lastActivity > 700) return;
    await sleep(150);
  }
}
async function goto(url) {
  problems = [];
  inflight.clear();
  const loaded = new Promise((r) => { const f = (m) => { if (m.method === "Page.loadEventFired") { listeners.splice(listeners.indexOf(f), 1); r(); } }; listeners.push(f); });
  await send("Page.navigate", { url: APP + url });
  await Promise.race([loaded, sleep(20000)]);
  await settle();
}
/** React attaches its props to DOM nodes on hydration; interacting earlier would hit the bare HTML form. */
async function hydrated(selector) {
  for (let i = 0; i < 80; i++) {
    if (await evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); return !!el && Object.keys(el).some((k) => k.startsWith("__reactProps")); })()`)) return true;
    await sleep(150);
  }
  return false;
}
const bodyText = () => evaluate("document.body ? document.body.innerText : ''");
const setValue = (selector, value) => evaluate(`(() => {
  const el = document.querySelector(${JSON.stringify(selector)});
  if (!el) return false;
  const proto = el.tagName === "SELECT" ? HTMLSelectElement.prototype : el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value").set.call(el, ${JSON.stringify(value)});
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
  return true;
})()`);
const ERROR_SCREEN = /Application error|Unhandled Runtime Error|Something went wrong|This page couldn.t load|Internal Server Error/i;

/* ---------- 1. sign in through the form ---------- */
await section("Browser: sign-in form", async () => {
  await goto("/login");
  check(await evaluate("!!document.querySelector('#email') && !!document.querySelector('#password')"), "login form rendered", "");
  check(await hydrated("#email"), "login form hydrated", "");
  await setValue("#email", SA_EMAIL);
  await setValue("#password", "wrong-password-1");
  await evaluate("document.querySelector('button[type=submit]').click()");
  await settle();
  const t = await bodyText();
  check(/invalid email or password/i.test(t) && (await evaluate("location.pathname")) === "/login", "wrong password shows an error and stays on /login", "");
  problems = problems.filter((x) => !/401 \(Unauthorized\).*\/api\/auth\/login/.test(x));
  await setValue("#password", SA_PASSWORD);
  await evaluate("document.querySelector('button[type=submit]').click()");
  for (let i = 0; i < 40 && (await evaluate("location.pathname")) === "/login"; i++) await sleep(250);
  await settle();
  const where = await evaluate("location.pathname");
  check(where.startsWith("/super-admin"), "super admin lands on /super-admin", where);
  check(problems.length === 0, "no browser errors during sign-in", problems.join(" | "));
});

/* ---------- 2. every page ---------- */
await section("Browser: every page loads without client-side errors", async () => {
  for (const p of pages) {
    await goto(p);
    const text = await bodyText();
    const where = await evaluate("location.pathname + location.search");
    const bad = [...problems];
    if (ERROR_SCREEN.test(text)) bad.push(`error screen: "${text.match(ERROR_SCREEN)[0]}"`);
    if (where.startsWith("/login")) bad.push("bounced to /login");
    if ((text ?? "").trim().length < 40) bad.push("blank page");
    check(bad.length === 0, `browser ${p}`, [...new Set(bad)].join(" | "));
  }
});

/* ---------- 3. register a patient through the UI ---------- */
await section("Browser: register a patient through the form", async () => {
  await goto("/patients/new");
  await hydrated('[id$="-fullName"]');
  const name = `E2E UI Patient ${Date.now().toString(36)}`;
  const mob = `9${String(Date.now()).slice(-9)}`;
  const ok = [
    await setValue('[id$="-fullName"]', name),
    await setValue('[id$="-dateOfBirth"]', "1992-07-21"),
    await setValue('[id$="-gender"]', "Female"),
    await setValue('[id$="-mobile"]', mob),
    await setValue('[id$="-address"]', "21 UI Street, Pune"),
  ].every(Boolean);
  check(ok, "form fields found and filled", "");
  await evaluate("[...document.querySelectorAll('button[type=submit]')].find(b => /Register/.test(b.textContent)).click()");
  for (let i = 0; i < 40 && (await evaluate("location.pathname")) === "/patients/new"; i++) await sleep(250);
  await settle();
  const where = await evaluate("location.pathname");
  check(/^\/patients\/[a-f0-9]{24}$/.test(where), "redirected to the new patient's page", where);
  const t = await bodyText();
  check(t.includes(name), "patient page shows the name", "");
  const sa = await Client.login(SA_EMAIL, SA_PASSWORD);
  const r = await sa.get(`/api/patients?search=${encodeURIComponent(mob)}`);
  check(r.ok && r.data.some((x) => x.fullName === name), "patient is in the database", `${r.data?.length}`);
  check(problems.length === 0, "no browser errors while registering", problems.join(" | "));

  // Client-side validation stops an empty submit before it reaches the server.
  await goto("/patients/new");
  await hydrated('[id$="-fullName"]');
  await evaluate("[...document.querySelectorAll('button[type=submit]')].find(b => /Register/.test(b.textContent)).click()");
  await settle();
  check((await evaluate("location.pathname")) === "/patients/new" && /required/i.test(await bodyText()), "empty form shows required-field errors", "");
});

/* ---------- 4. a restricted admin's menu ---------- */
await section("Browser: restricted admin sees only their modules", async () => {
  await send("Network.clearBrowserCookies");
  await goto("/login");
  await hydrated("#email");
  await setValue("#email", "pharmacy@medicare.local");
  await setValue("#password", "Medicare@123");
  await evaluate("document.querySelector('button[type=submit]').click()");
  for (let i = 0; i < 40 && (await evaluate("location.pathname")) === "/login"; i++) await sleep(250);
  await settle();
  const links = await evaluate("[...document.querySelectorAll('nav a, aside a')].map(a => a.getAttribute('href'))");
  const hrefs = [...new Set(links ?? [])];
  check(hrefs.some((h) => h?.startsWith("/pharmacy")), "menu has Pharmacy", hrefs.join(" "));
  check(!hrefs.some((h) => /^\/(super-admin|patients|m\/hr|billing|laboratory)/.test(h ?? "")), "menu has no other modules or super-admin links", hrefs.filter((h) => !/pharmacy|dashboard|account|^\/$/.test(h ?? "")).join(" "));
  await goto("/m/hr");
  check(!/Staff|Employee/i.test((await bodyText()).slice(0, 2000)) || /not (allowed|assigned)|access/i.test(await bodyText()), "opening /m/hr directly is denied", (await bodyText()).slice(0, 120).replace(/\s+/g, " "));
});

ws.close();
chrome.kill();
await sleep(500);
try { rmSync(profile, { recursive: true, force: true }); } catch { /* Chrome may still hold files */ }
const failed = summary();
process.exit(failed ? 1 : 0);
void results;
