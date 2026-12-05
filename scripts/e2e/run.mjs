#!/usr/bin/env node
/**
 * End-to-end suite for the whole app, run over HTTP against a live server.
 *
 * Run it against a server on a throwaway database, never the real one: it creates,
 * edits and deletes records and locks a test account out.
 *
 *   MONGODB_URI=mongodb://127.0.0.1:27017/medicare_erp_e2e  npm run create-super-admin / create-demo-admins / seed-demo
 *   MONGODB_URI=… npx next start -p 3100
 *   SA_EMAIL=… SA_PASSWORD=… node scripts/e2e/run.mjs        (ONLY=pharmacy,lab to run some sections)
 */
import { APP, Client, RUN, check, daysFrom, must, results, section, summary, today } from "./lib.mjs";
import { MODULES } from "./registry.mjs";
import { workflows } from "./workflows.mjs";

const SA_EMAIL = process.env.SA_EMAIL ?? "sa@e2e.local";
const SA_PASSWORD = process.env.SA_PASSWORD ?? "E2eSuper@2026";
const DEMO_PASSWORD = "Medicare@123";

console.log(`App ${APP}, run ${RUN}`);
const sa = await Client.login(SA_EMAIL, SA_PASSWORD, "super admin");
const ctx = { sa, created: {} };

/* ============================ auth & sessions ============================ */

await section("Auth & sessions", async () => {
  const anon = new Client();
  let r = await anon.get("/api/auth/me");
  check(r.status === 401, "anonymous /api/auth/me is 401", `${r.status}`);
  r = await anon.get("/api/patients");
  check(r.status === 401, "anonymous API call is 401", `${r.status}`);
  r = await anon.get("/patients", { raw: true });
  check([307, 308].includes(r.status) && r.headers.get("location")?.includes("/login"), "anonymous page visit redirects to /login", `${r.status} ${r.headers.get("location")}`);
  r = await anon.post("/api/auth/login", { email: "nobody@e2e.local", password: "whatever1" });
  check(r.status === 401, "unknown email is rejected with 401", `${r.status}`);
  r = await anon.post("/api/auth/login", { email: "not-an-email", password: "" });
  check(r.status === 422, "malformed login is 422", `${r.status}`);

  r = await sa.get("/api/auth/me");
  check(r.ok && r.data.role === "super_admin", "super admin session works", r.data?.role);

  // Throwaway admin for password change, lockout and deactivation.
  const email = `e2e-auth-${RUN}@e2e.local`.toLowerCase();
  r = await sa.post("/api/admins", { name: "No Phone", email: `nophone-${RUN}@e2e.local`.toLowerCase(), password: "Start@1234", modules: ["patients"] });
  check(r.status === 422 && r.error.includes("phone"), "admin without a phone number is rejected", `${r.status}`);
  r = await sa.post("/api/admins", { name: "E2E Auth Tester", email, phone: "9876543210", password: "Start@1234", modules: ["patients"] });
  check(r.status === 201 || r.ok, "super admin creates an admin", r.error);
  const adminId = r.data?.id;
  r = await sa.post("/api/admins", { name: "Dup", email, password: "Start@1234", modules: [] });
  check(r.status === 409 || r.status === 422, "duplicate admin email is rejected", `${r.status} ${r.error}`);
  r = await sa.post("/api/admins", { name: "Weak", email: `weak-${RUN}@e2e.local`.toLowerCase(), password: "short", modules: [] });
  check(r.status === 422, "weak password is rejected", `${r.status}`);

  const a = await Client.login(email, "Start@1234");
  r = await a.get("/api/auth/me");
  check(r.ok && r.data.modules?.includes("patients"), "new admin signs in with allocated module", JSON.stringify(r.data?.modules));
  const other = await Client.login(email, "Start@1234", "second session");

  r = await a.post("/api/auth/password", { currentPassword: "wrong", newPassword: "Next@12345" });
  check(r.status === 422, "password change with wrong current password is refused", `${r.status}`);
  r = await a.post("/api/auth/password", { currentPassword: "Start@1234", newPassword: "Next@12345" });
  check(r.ok, "admin changes own password", r.error);
  r = await a.get("/api/auth/me");
  check(r.ok, "the changing session stays signed in", `${r.status}`);
  r = await other.get("/api/auth/me");
  check(r.status === 401, "other sessions are signed out after a password change", `${r.status}`);

  // Module allocation change applies immediately.
  r = await a.get("/api/pharmacy/sales");
  check(r.status === 403, "unallocated module is 403", `${r.status}`);
  r = await sa.patch(`/api/admins/${adminId}`, { modules: ["patients", "pharmacy"] });
  check(r.ok, "super admin allocates another module", r.error);
  r = await a.get("/api/pharmacy/sales");
  check(r.ok, "newly allocated module works without signing in again", `${r.status} ${r.error}`);

  // Deactivation ends the session and blocks sign-in.
  r = await sa.patch(`/api/admins/${adminId}`, { active: false });
  check(r.ok, "super admin deactivates the admin", r.error);
  r = await a.get("/api/auth/me");
  check(r.status === 401 || r.status === 403, "deactivated admin's session stops working", `${r.status}`);
  r = await new Client().post("/api/auth/login", { email, password: "Next@12345" });
  check(r.status === 403, "deactivated admin cannot sign in", `${r.status} ${r.error}`);
  r = await sa.patch(`/api/admins/${adminId}`, { active: true });
  check(r.ok, "reactivated", r.error);

  // Admin password reset by super admin.
  r = await sa.post(`/api/admins/${adminId}/password`, { password: "Reset@12345" });
  check(r.ok, "super admin resets the admin's password", r.error);
  r = await new Client().post("/api/auth/login", { email, password: "Reset@12345" });
  check(r.ok, "admin signs in with the reset password", `${r.status} ${r.error}`);

  // Lockout after 5 failures.
  const bad = new Client();
  for (let i = 0; i < 5; i++) await bad.post("/api/auth/login", { email, password: "Wrong@0000" });
  r = await bad.post("/api/auth/login", { email, password: "Reset@12345" });
  check(r.status === 423, "account locks after 5 failed sign-ins (correct password refused)", `${r.status} ${r.error}`);

  r = await sa.get("/api/activity?limit=50");
  const acts = r.data ?? [];
  check(r.ok && acts.some((x) => x.action === "login_failed"), "failed sign-ins appear in the activity log", `${r.status}`);

  // Logout.
  const l = await Client.login("patients@medicare.local", DEMO_PASSWORD);
  r = await l.post("/api/auth/logout");
  check(r.ok, "logout succeeds", r.error);
  r = await l.get("/api/auth/me");
  check(r.status === 401, "after logout the cookie is gone", `${r.status}`);
});

/* ============================ access control ============================ */

/** One read endpoint per module, used to probe permissions. */
const PROBE = {
  patients: "/api/patients", opd_ipd: "/api/m/opd_ipd/visits", ot: "/api/m/ot/theatres", icu: "/api/m/icu/beds",
  operations: "/api/m/operations/cases", doctors: "/api/m/doctors/doctors", clinic: "/api/m/clinic/tokens",
  nursing: "/api/m/nursing/roster", laboratory: "/api/laboratory/orders", inventory: "/api/inventory/stock",
  billing: "/api/billing/bills", hr: "/api/m/hr/staff", insurance: "/api/insurance/claims", ambulance: "/api/ambulance/board",
  blood_bank: "/api/blood-bank/stock", pharmacy: "/api/pharmacy/sales", marketing: "/api/marketing/overview",
  accounts: "/api/accounts/vouchers", reports: "/api/reports/daybook", abdm: "/api/abdm/consent-requests",
};
const DEMO = {
  patients: ["patients"], opd: ["opd_ipd"], ot: ["ot"], icu: ["icu"], surgery: ["operations"], doctors: ["doctors"],
  clinic: ["clinic", "patients"], nursing: ["nursing"], lab: ["laboratory"], inventory: ["inventory"], billing: ["billing"],
  hr: ["hr"], insurance: ["insurance"], ambulance: ["ambulance"], bloodbank: ["blood_bank"], pharmacy: ["pharmacy"],
  marketing: ["marketing"], accounts: ["accounts"], reports: ["reports"], abdm: ["abdm"],
  frontdesk: ["patients", "opd_ipd", "doctors", "billing"], store: ["pharmacy", "inventory", "reports"],
};

await section("Access control matrix (22 demo admins × 20 modules)", async () => {
  for (const [m, path] of Object.entries(PROBE)) {
    const r = await sa.get(path);
    check(r.ok, `super admin reads ${m}`, r.ok ? "" : `${r.status} ${r.error}`);
  }
  for (const [login, mods] of Object.entries(DEMO)) {
    const c = await Client.login(`${login}@medicare.local`, DEMO_PASSWORD);
    const wrong = [];
    for (const [m, path] of Object.entries(PROBE)) {
      const r = await c.get(path);
      const expect = mods.includes(m);
      if (expect ? !r.ok : r.status !== 403) wrong.push(`${m}:${r.status}${expect ? " " + r.error : ""}`);
    }
    for (const path of ["/api/admins", "/api/activity", "/api/monitoring", "/api/abdm/config"]) {
      const r = await c.get(path);
      if (r.status !== 403) wrong.push(`${path}:${r.status}`);
    }
    check(wrong.length === 0, `${login}@ sees exactly ${mods.join(", ")} (and no super-admin APIs)`, wrong.join("; "));
  }
  // Writes are checked too, not only reads.
  const lab = await Client.login("lab@medicare.local", DEMO_PASSWORD);
  let r = await lab.post("/api/patients", { fullName: "Should Not Exist" });
  check(r.status === 403, "an admin cannot write to an unallocated module", `${r.status}`);
  r = await lab.post("/api/m/hr/staff", {});
  check(r.status === 403, "generic API write to an unallocated module is 403", `${r.status}`);
  r = await lab.post("/api/admins", { name: "x", email: "x@y.zz", password: "Abc@12345", modules: [] });
  check(r.status === 403, "an admin cannot create admins", `${r.status}`);
});

/* ============================ generic CRUD ============================ */

const refCache = new Map();
/** Picks an id for a ref field: preferably a record this run created, else an existing one matching refFilter. */
async function refId(field, exclude = []) {
  const [mod, res] = field.ref.split(".");
  const key = `${field.ref}|${JSON.stringify(field.refFilter ?? {})}`;
  const mine = (ctx.created[field.ref] ?? []).filter((r) => Object.entries(field.refFilter ?? {}).every(([k, v]) => String(v).split("|").includes(String(r[k]))));
  const freeMine = mine.find((r) => !exclude.includes(r.id));
  if (freeMine) return freeMine.id;
  if (!refCache.has(key)) {
  const filters = Object.entries(field.refFilter ?? {}).map(([k, v]) => `&${k}=${encodeURIComponent(String(v).split("|")[0])}`).join("");
    const r = await sa.get(`/api/m/${mod}/${res}?limit=10${filters}`);
    refCache.set(key, (r.data ?? []).map((x) => x.id));
  }
  return refCache.get(key).find((id) => !exclude.includes(id)) ?? null;
}

const letters = (n) => Array.from({ length: n }, () => String.fromCharCode(65 + Math.floor(Math.random() * 26))).join("");
/** Values that business rules need in a particular shape. */
const OVERRIDES = {
  pan: () => `${letters(5)}${String(1000 + Math.floor(Math.random() * 8999))}${letters(1)}`,
  gstin: () => "27AAPFU0939F1ZV",
  ifsc: () => "SBIN0001234",
  aadhaarLast4: () => "1234",
  bp: () => "120/80",
  biometricId: () => `E2E${RUN}${letters(2)}`,
  "blood_bank.units.component": () => "Packed RBC",
  "inventory.categories.code": () => letters(4),
  "inventory.supplier_payments.billRef": () => undefined,
  "nursing.roster.date": () => daysFrom(45),
  "blood_bank.units.donor": () => undefined,
  "blood_bank.units.bloodGroup": () => "O-",
  "blood_bank.units.screening": () => "Passed",
  "blood_bank.units.expiryDate": () => daysFrom(30),
};

/** Resources that others in the same module point at go first (clinics before tokens, bags before issues). */
function ordered(mod) {
  const out = [];
  const visit = (r, seen = new Set()) => {
    if (out.includes(r) || seen.has(r)) return;
    seen.add(r);
    for (const f of r.fields) {
      if (!f.ref || f.readOnly) continue;
      const [m, k] = f.ref.split(".");
      const dep = m === mod.key && mod.resources.find((x) => x.key === k);
      if (dep && dep !== r) visit(dep, seen);
    }
    out.push(r);
  };
  mod.resources.forEach((r) => visit(r));
  return out;
}

let seq = 0;
async function sampleValue(mod, resource, f, body) {
  const ov = OVERRIDES[`${mod.key}.${resource.key}.${f.name}`] ?? OVERRIDES[f.name];
  if (ov) return ov();
  if (f.default !== undefined && f.default !== "today" && f.type !== "ref") return f.default;
  const uniq = resource.unique?.includes(f.name) || /code|number|no$|^name$|email/i.test(f.name);
  switch (f.type) {
    case "text":
    case "textarea": {
      const s = uniq ? `E2E${RUN}${++seq}` : `E2E ${f.label} ${RUN}`;
      return s.slice(0, f.maxLength ?? 200);
    }
    case "number": {
      const lo = f.min ?? 0;
      const hi = f.max ?? Infinity;
      return Math.min(hi, Math.max(lo, f.name.match(/rate|price|amount|fee|salary|basic|charge|mrp|cost/i) ? 100 : 1));
    }
    case "date": return today();
    case "datetime": return new Date(Date.now() - 3600_000).toISOString();
    case "time": return "10:00";
    case "select": return f.default ?? f.options[0];
    case "multiselect": return f.options[0];
    case "email": return `e2e.${RUN.toLowerCase()}.${++seq}@e2e.local`;
    case "tel": return `98${String(Date.now()).slice(-6)}${String(++seq % 100).padStart(2, "0")}`;
    case "ref": return refId(f, Object.values(body).flat().filter((x) => typeof x === "string"));
    case "multiref": { const id = await refId(f); return id ? [id] : []; }
    default: return undefined;
  }
}

await section("Generic CRUD over every registry resource", async () => {
  const done = [];
  for (const mod of MODULES) {
    for (const resource of ordered(mod)) {
      const name = `${mod.key}.${resource.key}`;
      const base = mod.key === "patients" ? "/api/patients" : `/api/m/${mod.key}/${resource.key}`;
      let r = await sa.get(`${base}?limit=5`);
      check(r.ok && Array.isArray(r.data), `${name}: list`, r.ok ? `${r.body?.pagination?.total ?? r.data.length} rows` : `${r.status} ${r.error}`);
      if (resource.readOnly) {
        r = await sa.post(base, {});
        check(r.status === 405, `${name}: read-only resource refuses writes`, `${r.status}`);
        continue;
      }
      const body = {};
      for (const f of resource.fields) {
        if (f.readOnly || f.type === "image") continue;
        const v = await sampleValue(mod, resource, f, body);
        if (v !== undefined && v !== null) body[f.name] = v;
      }
      if (mod.key === "patients") Object.assign(body, { dateOfBirth: "1990-05-05", fullName: `E2E Patient ${RUN}` });
      r = await sa.post(base, body);
      if (name === "hr.leave_policies") {
        check(r.status === 409, `${name}: one policy per leave type (all seeded, so 409)`, `${r.status} ${r.error}`);
        continue;
      }
      if (!check(r.status === 201 && r.data?.id, `${name}: create`, r.ok ? r.data?.code ?? "" : `${r.status} ${r.error}`)) continue;
      const rec = r.data;
      const flat = { ...body, id: rec.id };
      (ctx.created[name] ??= []).push(flat);
      done.push({ name, base, id: rec.id, resource });

      r = await sa.get(`${base}/${rec.id}`);
      check(r.ok && (r.data?.id ?? r.data?.patient?.id ?? r.data?.record?.id) !== undefined, `${name}: read back`, r.ok ? "" : `${r.status} ${r.error}`);

      // Update a free-text field (or a number) and see it stick.
      const formatted = (f) => OVERRIDES[f.name] || OVERRIDES[`${mod.key}.${resource.key}.${f.name}`];
      const tf = resource.fields.find((f) => !f.readOnly && !formatted(f) && (f.type === "textarea" || (f.type === "text" && !f.required && !resource.unique?.includes(f.name))));
      let edited = null;
      if (tf) {
        const nv = `E2E edited ${RUN}`.slice(0, tf.maxLength ?? 200);
        r = await sa.patch(`${base}/${rec.id}`, { [tf.name]: nv });
        const again = await sa.get(`${base}/${rec.id}`);
        const got = again.data?.[tf.name] ?? again.data?.patient?.[tf.name];
        if (r.ok) edited = { [tf.name]: nv };
        check(r.ok && got === nv, `${name}: update ${tf.name}`, r.ok ? (got === nv ? "" : `read back ${JSON.stringify(got)}`) : `${r.status} ${r.error}`);
      }
      // Required field cannot be blanked.
      const req = resource.fields.find((f) => f.required && !f.readOnly && f.type !== "select" && !f.default);
      if (req) {
        r = await sa.patch(`${base}/${rec.id}`, { [req.name]: "" });
        check(r.status === 422, `${name}: blanking required ${req.name} is 422`, `${r.status}`);
      }
      // Search finds it.
      const sf = resource.fields.find((f) => f.search && typeof body[f.name] === "string");
      if (sf || resource.codePrefix) {
        const term = sf ? (edited?.[sf.name] ?? body[sf.name]) : rec.code;
        if (term) {
          r = await sa.get(`${base}?search=${encodeURIComponent(String(term).slice(0, 30))}&limit=50`);
          check(r.ok && r.data.some((x) => x.id === rec.id), `${name}: search finds the record`, r.ok ? "" : `${r.status} ${r.error}`);
        }
      }
      // Lookup (reference pickers).
      if (resource.lookup) {
        r = await sa.get(`/api/lookup/${mod.key}/${resource.key}?q=`);
        check(r.ok && Array.isArray(r.data), `${name}: lookup`, r.ok ? "" : `${r.status} ${r.error}`);
      }
    }
  }
  // Empty body is rejected with field errors, not a crash.
  const r = await sa.post("/api/m/opd_ipd/visits", {});
  check(r.status === 422 && r.body?.error?.fields?.patient, "missing required fields give 422 with field errors", `${r.status}`);
  const bad = await sa.get("/api/m/nope/nothing");
  check(bad.status === 404, "unknown module/resource is 404", `${bad.status}`);
  const badId = await sa.get("/api/m/opd_ipd/visits/123");
  check(badId.status === 404 || badId.status === 422, "malformed id is 404/422, not 500", `${badId.status}`);
  ctx.genericDone = done;
});

/* ============================ bespoke workflows ============================ */

await workflows(ctx);

/* ============================ cleanup of generic records (tests delete) ============================ */

await section("Generic delete (reverse order) and delete guards", async () => {
  const done = [...(ctx.genericDone ?? [])].reverse();
  for (const { name, base, id } of done) {
    const r = await sa.del(`${base}/${id}`);
    if (r.ok) {
      const g = await sa.get(`${base}/${id}`);
      check(g.status === 404, `${name}: delete`, g.status === 404 ? "" : `still readable: ${g.status}`);
    } else {
      // A 409 means the record is referenced by something a workflow created; that is the guard working.
      check(r.status === 409, `${name}: delete (or refused because still referenced)`, `${r.status} ${r.error}`);
    }
  }
});

/* ============================ read-only endpoints ============================ */

await section("Reports & dashboards (all GET endpoints)", async () => {
  const from = daysFrom(-60), to = today();
  const paths = [
    "/api/monitoring", "/api/activity?limit=5", "/api/patients/summary", "/api/clinic/today", "/api/marketing/overview",
    "/api/blood-bank/stock", "/api/ambulance/board", "/api/ambulance/reports", `/api/ambulance/reports?from=${from}&to=${to}`,
    "/api/hr/leave-balances", "/api/hr/reports", `/api/hr/attendance?date=${today()}`, "/api/hr/payroll", "/api/hr/biometric/devices", "/api/hr/biometric/punches",
    "/api/insurance/reports", "/api/insurance/preauths", "/api/insurance/claims",
    "/api/inventory/stock", "/api/inventory/reorder", "/api/inventory/dues", "/api/inventory/context", "/api/inventory/items/search?q=a",
    "/api/laboratory/analytics", "/api/laboratory/catalog", "/api/laboratory/samples", "/api/laboratory/orders",
    "/api/billing/catalog", "/api/billing/receipts", "/api/billing/shifts", "/api/billing/shifts/current", "/api/billing/closing", "/api/billing/recon", "/api/billing/print-settings",
    "/api/pharmacy/stock?q=", "/api/pharmacy/purchases", "/api/pharmacy/sales",
    `/api/reports/daybook?date=${today()}`, `/api/reports/sales-register?from=${from}&to=${to}`, "/api/reports/stock", "/api/reports/stock?status=low", "/api/reports/expiry?days=90", "/api/reports/outstanding",
    "/api/accounts/settings", "/api/accounts/vouchers",
    "/api/abdm/status", "/api/abdm/config", "/api/abdm/hip", "/api/abdm/messages", "/api/abdm/shares", "/api/abdm/consent-requests",
    "/api/payments/razorpay/config", "/api/payments/razorpay/overview", "/api/payments/razorpay/transactions", "/api/payments/razorpay/account",
    "/api/licence", "/api/branding/logo", "/api/admins", "/api/assistant", "/api/ai",
  ];
  for (const p of paths) {
    const r = await sa.get(p);
    const ok = r.ok || (p === "/api/branding/logo" && [200, 204, 404].includes(r.status));
    check(ok, `GET ${p}`, ok ? "" : `${r.status} ${r.error}`);
  }
  const item = (await sa.get("/api/m/inventory/items?limit=1")).data?.[0]?.id;
  const ledger = (await sa.get("/api/m/accounts/ledgers?limit=1")).data?.[0]?.id;
  const month = today().slice(0, 7);
  const extra = [
    ...["summary", "dues", "dues?party=payer", "ipd", "refunds", "doctor-fees", `closing?date=${today()}`, "recon"].map((x) => `/api/billing/reports/${x}`),
    ...["valuation", `ledger?item=${item}`, "expiry?days=90", "consumption", "purchases", "non-moving?days=90"].map((x) => `/api/inventory/reports/${x}`),
    ...["trial", "pl", "cashbank", "bs", "outstanding", `ledger?ledger=${ledger}`, `gstr1?month=${month}`, `gstr3b?month=${month}`, `itc?month=${month}`].map((x) => `/api/accounts/reports/${x}`),
    ...["requisition", "po", "grn", "purchase_return", "opening", "transfer", "issue", "patient_issue", "return", "write_off", "adjustment", "verification", "reservation"].map((t) => `/api/inventory/docs?type=${t}`),
  ];
  for (const p of extra) {
    const q = p.includes("?") ? "&" : "?";
    const r = await sa.get(`${p}${p.includes("from=") ? "" : `${q}from=${from}&to=${to}`}`);
    check(r.ok, `GET ${p}`, r.ok ? "" : `${r.status} ${r.error}`);
  }
  let r = await sa.get(`/api/accounts/reports/gstr1-json?month=${month}`, { raw: true });
  check((r.status === 200 && r.text.startsWith("{")) || (r.status === 422 && /GSTIN/.test(r.text)), "GSTR-1 JSON download (or a clear 'set the GSTIN' message)", `${r.status}`);
  r = await sa.get("/api/billing/reports/nope");
  check(r.status === 404, "unknown report is 404", `${r.status}`);
});

/* ============================ pages (server render) ============================ */

await section("Every page renders for the super admin", async () => {
  const pick = async (path) => { const d = (await sa.get(path)).data; return (Array.isArray(d) ? d : d?.items ?? d?.rows ?? [])[0]?.id; };
  const ids = {
    patient: await pick("/api/patients?limit=1"),
    voucher: await pick("/api/accounts/vouchers?limit=1"),
    trip: await pick("/api/ambulance/trips?limit=1"),
    bill: await pick("/api/billing/bills?limit=1"),
    payroll: await pick("/api/hr/payroll?limit=1"),
    claim: await pick("/api/insurance/claims?limit=1"),
    preauth: await pick("/api/insurance/preauths?limit=1"),
    invdoc: await pick("/api/inventory/docs?type=grn&limit=1"),
    order: await pick("/api/laboratory/orders?limit=1"),
    purchase: await pick("/api/pharmacy/purchases?limit=1"),
    sale: await pick("/api/pharmacy/sales?limit=1"),
    admin: await pick("/api/admins?limit=1"),
  };
  ctx.pageIds = ids;
  const pages = [
    "/", "/dashboard", "/account", "/patients", "/patients/new", `/patients/${ids.patient}`, "/pharmacy", "/pharmacy/new", "/pharmacy/purchases/new",
    `/pharmacy/purchases/${ids.purchase}`, `/pharmacy/sales/${ids.sale}`, "/reports", "/billing/new", `/billing/bills/${ids.bill}`, `/billing/bills/${ids.bill}/print`,
    "/laboratory/new", `/laboratory/orders/${ids.order}`, `/laboratory/orders/${ids.order}/bill`, `/laboratory/orders/${ids.order}/labels`, `/laboratory/orders/${ids.order}/report`,
    "/inventory/barcodes", "/inventory/docs/new", `/inventory/docs/${ids.invdoc}`, "/insurance/claims/new", `/insurance/claims/${ids.claim}`, "/insurance/preauth/new", `/insurance/preauth/${ids.preauth}`,
    "/ambulance/trips/new", `/ambulance/trips/${ids.trip}`, `/ambulance/trips/${ids.trip}/slip`, "/accounts/vouchers/new", `/accounts/vouchers/${ids.voucher}`, `/accounts/vouchers/${ids.voucher}/edit`,
    ids.payroll && `/hr/payroll/${ids.payroll}`, ids.payroll && `/hr/payroll/${ids.payroll}/payslips`,
    "/super-admin", "/super-admin/abdm", "/super-admin/activity", "/super-admin/admins", `/super-admin/admins/${ids.admin}`, "/super-admin/licence", "/super-admin/payments",
    ...MODULES.filter((m) => !m.custom).map((m) => `/m/${m.key}`),
    ...MODULES.flatMap((m) => [...(m.sections ?? []).map((s) => `/m/${m.key}?tab=${s.key}`), ...m.resources.map((r) => `/m/${m.key}?tab=${r.key}`)]),
  ].filter(Boolean);
  ctx.pages = pages;
  for (const p of pages) {
    const r = await sa.get(p, { raw: true });
    const crashed = /Internal Server Error|Application error: a server-side exception/i.test(r.text) || r.text.includes('"digest"');
    check(r.status === 200 && !crashed, `page ${p}`, r.status === 200 ? (crashed ? "error boundary in HTML" : "") : `${r.status} ${r.headers.get("location") ?? ""}`);
  }
  // Public pages.
  const anon = new Client();
  for (const p of ["/login", "/pricing", "/setup"]) {
    const r = await anon.get(p, { raw: true });
    check(r.status < 500, `public page ${p}`, `${r.status}`);
  }
  // An admin gets turned away from super-admin pages and unallocated modules.
  const ph = await Client.login("pharmacy@medicare.local", DEMO_PASSWORD);
  for (const p of ["/super-admin", "/m/hr", "/patients"]) {
    const r = await ph.get(p, { raw: true });
    check(r.status !== 200 || /not allowed|no access|permission|forbidden|not found|404/i.test(r.text), `pharmacy admin is kept out of ${p}`, `${r.status}`);
  }
});

const failed = summary();
const { writeFileSync } = await import("node:fs");
writeFileSync(process.env.RESULTS_FILE ?? "e2e-results.json", JSON.stringify({ app: APP, run: RUN, at: new Date().toISOString(), pages: ctx.pages ?? [], pageIds: ctx.pageIds, results }, null, 2));
process.exit(failed ? 1 : 0);
