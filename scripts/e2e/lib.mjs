/** Shared helpers for the end-to-end suite: an HTTP client with a cookie jar, and PASS/FAIL bookkeeping. */

export const APP = (process.env.APP_URL ?? "http://localhost:3100").replace(/\/+$/, "");
export const RUN = Date.now().toString(36).slice(-5).toUpperCase();
export const today = () => new Date().toISOString().slice(0, 10);
export const daysFrom = (n, base = new Date()) => new Date(base.getTime() + n * 86400_000).toISOString().slice(0, 10);

export const results = [];
let current = "";

export function check(ok, label, detail = "") {
  results.push({ section: current, ok: !!ok, label, detail: typeof detail === "string" ? detail : JSON.stringify(detail) });
  const d = typeof detail === "string" ? detail : JSON.stringify(detail);
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${label}${d ? `  (${d.slice(0, 400)})` : ""}`);
  return !!ok;
}

/** Runs a section; an exception inside it is recorded as one failure and the suite moves on. */
export async function section(name, fn) {
  const only = process.env.ONLY?.split(",").map((s) => s.trim()).filter(Boolean);
  if (only?.length && !only.some((o) => name.toLowerCase().includes(o.toLowerCase()))) return;
  current = name;
  console.log(`\n▶ ${name}`);
  try {
    await fn();
  } catch (e) {
    check(false, `section crashed: ${e.message}`, e.stack?.split("\n").slice(1, 3).join(" | ") ?? "");
  }
}

/** A signed-in (or anonymous) client. Every call resolves to { status, body, ok, data, error }. */
export class Client {
  constructor(name = "anon") {
    this.name = name;
    this.cookie = "";
  }
  async req(method, path, body, { raw = false, headers = {} } = {}) {
    const res = await fetch(APP + path, {
      method,
      redirect: "manual",
      headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(this.cookie ? { cookie: this.cookie } : {}), ...headers },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const set = res.headers.getSetCookie?.() ?? [];
    for (const c of set) {
      const [pair] = c.split(";");
      const [k, v] = pair.split("=");
      if (k === "mc_session") this.cookie = v ? `mc_session=${v}` : "";
    }
    if (raw) return { status: res.status, headers: res.headers, text: await res.text() };
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* not JSON */
    }
    return {
      status: res.status,
      body: json,
      text,
      ok: res.ok && json?.success !== false,
      data: json?.data,
      error: json?.error ? `${json.error.message}${json.error.fields ? " " + JSON.stringify(json.error.fields) : ""}` : res.ok ? "" : text.slice(0, 300),
    };
  }
  get(p, o) { return this.req("GET", p, undefined, o); }
  post(p, b = {}, o) { return this.req("POST", p, b, o); }
  patch(p, b = {}, o) { return this.req("PATCH", p, b, o); }
  put(p, b = {}, o) { return this.req("PUT", p, b, o); }
  del(p, o) { return this.req("DELETE", p, undefined, o); }

  static async login(email, password, name = email) {
    const c = new Client(name);
    const r = await c.post("/api/auth/login", { email, password });
    if (!r.ok) throw new Error(`login ${email} failed: ${r.status} ${r.error}`);
    return c;
  }
}

/** Throws with the server's message when a call did not succeed, so a broken precondition stops its section. */
export function must(r, what) {
  if (!r.ok) throw new Error(`${what}: HTTP ${r.status} ${r.error}`);
  return r.data;
}

export function summary() {
  const failed = results.filter((r) => !r.ok);
  const bySection = new Map();
  for (const r of results) {
    const s = bySection.get(r.section) ?? { pass: 0, fail: 0 };
    r.ok ? s.pass++ : s.fail++;
    bySection.set(r.section, s);
  }
  console.log("\n================ SUMMARY ================");
  for (const [s, v] of bySection) console.log(`${v.fail ? "✗" : "✓"} ${s.padEnd(48)} ${v.pass} passed${v.fail ? `, ${v.fail} FAILED` : ""}`);
  console.log(`\nTotal: ${results.length} checks, ${results.length - failed.length} passed, ${failed.length} failed`);
  if (failed.length) {
    console.log("\nFailures:");
    for (const f of failed) console.log(`  [${f.section}] ${f.label}${f.detail ? ` — ${f.detail.slice(0, 500)}` : ""}`);
  }
  return failed.length;
}
