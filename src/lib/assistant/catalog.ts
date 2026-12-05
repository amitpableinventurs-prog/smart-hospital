import "server-only";
import { MODULES, getResource, moduleHref, type FieldDef, type ModuleKey } from "@/lib/modules";
import type { SessionUser } from "@/lib/session";

/**
 * What the AI assistant may call. The assistant never touches the database:
 * it calls these HTTP endpoints with the signed-in user's session, so every
 * module, role and licence check of the endpoint itself still applies.
 * Anything not listed here (sign-in, passwords, licences, the Control Panel,
 * gateway credentials, ABDM callbacks…) is refused before a request is made.
 */

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface Endpoint {
  method: HttpMethod;
  /** Path with {placeholders} for ids and report names. */
  path: string;
  /** Module the caller must be assigned to; omitted = any signed-in user. */
  module?: ModuleKey;
  superAdmin?: boolean;
  summary: string;
}

const ID = "{id}";

/** Bespoke endpoints (the generic /api/m/… resource API is added per module from the registry). */
export const ENDPOINTS: Endpoint[] = [
  /* ---------- Patients ---------- */
  { method: "GET", path: "/api/patients", module: "patients", summary: "List/search patients: ?search=&type=OPD|IPD&page=&limit=" },
  { method: "POST", path: "/api/patients", module: "patients", summary: "Register a patient (fields: describe_resource patients.patients)" },
  { method: "GET", path: `/api/patients/${ID}`, module: "patients", summary: "One patient" },
  { method: "PATCH", path: `/api/patients/${ID}`, module: "patients", summary: "Update a patient (only the changed fields)" },
  { method: "DELETE", path: `/api/patients/${ID}`, module: "patients", summary: "Delete a patient" },
  { method: "GET", path: `/api/patients/${ID}/related`, module: "patients", summary: "Visits, appointments, lab orders, bills etc. of one patient" },
  { method: "GET", path: "/api/patients/summary", module: "patients", summary: "Patient counts (totals, OPD/IPD, new today)" },

  /* ---------- Billing ---------- */
  { method: "GET", path: "/api/billing/bills", module: "billing", summary: "Bills: ?search=&status=&billType=OPD|IPD|Emergency|Day Care&paymentStatus=&payerType=&patient=(id)&due=1&from=&to=&page=" },
  {
    method: "POST",
    path: "/api/billing/bills",
    module: "billing",
    summary:
      "Open a bill: { patient, billType, visit?, admission?, doctor?, payerType?: Self|Corporate|Insurance, ratePlan?, discount?, discountReason?, finalize?: bool, " +
      "lines: [{ kind: 'service', service(id), qty?, rate?, discountPct?, doctor?, detail? } | { kind: 'package', package(id), qty? } | { kind: 'doctor', doctor(id), feeType, rate? } | { kind: 'manual', name, category, rate, gstRate?, qty? }], " +
      "payment?: { kind: 'Payment'|'Advance', splits: [{ mode: Cash|Card|UPI|Bank Transfer|Cheque, amount, reference? }] } }. Find ids with GET /api/billing/catalog.",
  },
  { method: "GET", path: `/api/billing/bills/${ID}`, module: "billing", summary: "One bill with lines and receipts" },
  { method: "PATCH", path: `/api/billing/bills/${ID}`, module: "billing", summary: "Bill header: { notes?, doctor?, department?, payerType?, ratePlan?, discount?, discountReason?, discountApprovedBy? }" },
  { method: "POST", path: `/api/billing/bills/${ID}/action`, module: "billing", summary: "{ action: add-lines (lines[]) | update-line | cancel-line | receipt ({ kind, splits[] }) | finalize | reopen | cancel (reason), … }" },
  { method: "GET", path: "/api/billing/catalog", module: "billing", summary: "Priced services & packages: ?q=&category=&plan=General · or one doctor's fees: ?doctor=(id)" },
  { method: "GET", path: "/api/billing/closing", module: "billing", summary: "A day's collections by mode, cashier, department: ?date=YYYY-MM-DD" },
  { method: "POST", path: "/api/billing/closing", module: "billing", summary: "Close the day's cash: { date?, cashDeposited?, depositReference?, notes? }" },
  { method: "POST", path: "/api/billing/closing/reopen", module: "billing", superAdmin: true, summary: "Reopen a closed day: { date, reason }" },
  { method: "GET", path: "/api/billing/patient-context", module: "billing", summary: "Recent visits, admissions, open bills and dues of a patient: ?patient=(id)" },
  { method: "GET", path: "/api/billing/print-settings", module: "billing", summary: "Bill print template settings" },
  { method: "GET", path: "/api/billing/receipts", module: "billing", summary: "Receipt register: ?kind=&mode=&shift=&search=&from=&to=&page=" },
  { method: "GET", path: "/api/billing/recon", module: "billing", summary: "Non-cash payments to reconcile: ?status=Pending|Reconciled|Bounced&mode=&from=&to=&page=" },
  { method: "POST", path: "/api/billing/recon", module: "billing", summary: "{ bill, receipt, split, status: Reconciled|Bounced|Pending, note? }" },
  { method: "GET", path: "/api/billing/reports/{report}", module: "billing", summary: "report = summary?from=&to= · dues?party=patient|payer&running=1 · ipd · refunds · doctor-fees?from=&to= · closing?date= · recon?status=&mode=" },
  { method: "GET", path: "/api/billing/shifts", module: "billing", summary: "Cashier shifts: ?status=&from=&to=&page=" },
  { method: "POST", path: "/api/billing/shifts", module: "billing", summary: "Open my cashier shift: { counter?, openingCash }" },
  { method: "GET", path: "/api/billing/shifts/current", module: "billing", summary: "My open shift with live totals (or null)" },
  { method: "GET", path: `/api/billing/shifts/${ID}`, module: "billing", summary: "One shift" },
  { method: "POST", path: `/api/billing/shifts/${ID}/close`, module: "billing", summary: "Close a shift: { countedCash, notes?, handoverTo? }" },

  /* ---------- Laboratory ---------- */
  { method: "GET", path: "/api/laboratory/orders", module: "laboratory", summary: "Lab orders: ?search=&status=&source=OPD|IPD|Walk-in&priority=&paymentStatus=&from=&to=&patient=(id)&page=" },
  { method: "POST", path: "/api/laboratory/orders", module: "laboratory", summary: "Book tests: { patient, source: OPD|IPD|Walk-in, visit?, admission?, doctor?, priority?: Routine|Urgent|STAT, ratePlan?, tests: [ids], profiles: [ids], discount?, payment? }. Ids from GET /api/laboratory/catalog." },
  { method: "GET", path: `/api/laboratory/orders/${ID}`, module: "laboratory", summary: "One lab order with items, samples, results and payments" },
  { method: "POST", path: `/api/laboratory/orders/${ID}/cancel`, module: "laboratory", summary: "Cancel the whole order: { reason }" },
  { method: "POST", path: `/api/laboratory/orders/${ID}/items/{itemId}`, module: "laboratory", summary: "{ action: process | sendout ({ lab?, reference? }) | results ({ results: [{ key, value }], reportText?, remarks? }) | verify | approve ({ pathologist }) | reopen | cancel ({ reason }) }" },
  { method: "POST", path: `/api/laboratory/orders/${ID}/payments`, module: "laboratory", summary: "{ kind: Payment|Refund, amount, mode, reference? }" },
  { method: "POST", path: `/api/laboratory/orders/${ID}/samples/{sampleId}`, module: "laboratory", summary: "{ action: collect | receive | reject, reason?, note? }" },
  { method: "POST", path: `/api/laboratory/orders/${ID}/share`, module: "laboratory", summary: "Create the report link and log who it went to: { to, channel, recipient? }" },
  { method: "DELETE", path: `/api/laboratory/orders/${ID}/share`, module: "laboratory", summary: "Revoke the report link" },
  { method: "GET", path: "/api/laboratory/catalog", module: "laboratory", summary: "Tests & profiles priced for a rate plan: ?q=&plan=General" },
  { method: "GET", path: "/api/laboratory/samples", module: "laboratory", summary: "Sample worklist: ?status=Pending&search=&page=" },
  { method: "GET", path: "/api/laboratory/patient-context", module: "laboratory", summary: "Patient summary, recent visits and admissions: ?patient=(id)" },
  { method: "GET", path: "/api/laboratory/analytics", module: "laboratory", summary: "Lab analytics: ?from=&to=" },

  /* ---------- Pharmacy ---------- */
  { method: "GET", path: "/api/pharmacy/sales", module: "pharmacy", summary: "Pharmacy bills: ?search=&from=&to=&status=Paid|Partially Paid|Unpaid|Cancelled&patient=(id)&page=" },
  { method: "POST", path: "/api/pharmacy/sales", module: "pharmacy", summary: "New pharmacy bill: { patient?, doctor?, customerName?, customerPhone?, billDate?, paymentMode: Cash|Card|UPI|Bank Transfer|Credit, paidAmount?, notes?, items: [{ batch(id), qty, discountPct? }] }. Batch ids from GET /api/pharmacy/stock?q=" },
  { method: "GET", path: `/api/pharmacy/sales/${ID}`, module: "pharmacy", summary: "One pharmacy bill" },
  { method: "PATCH", path: `/api/pharmacy/sales/${ID}`, module: "pharmacy", summary: "Receive a payment on a credit bill: { amount, paymentMode }" },
  { method: "POST", path: `/api/pharmacy/sales/${ID}/cancel`, module: "pharmacy", summary: "Cancel a bill and return stock: { reason }" },
  { method: "GET", path: "/api/pharmacy/purchases", module: "pharmacy", summary: "Purchase entries: ?search=&from=&to=&status=&page=" },
  { method: "POST", path: "/api/pharmacy/purchases", module: "pharmacy", summary: "Purchase entry: { supplier, supplierInvoiceNo, invoiceDate, items: [{ item, batchNo, expiryDate, quantity, purchaseRate, mrp, gstRate }], notes? }" },
  { method: "GET", path: `/api/pharmacy/purchases/${ID}`, module: "pharmacy", summary: "One purchase entry" },
  { method: "POST", path: `/api/pharmacy/purchases/${ID}/cancel`, module: "pharmacy", summary: "Reverse a purchase (stock must still be on hand): { reason }" },
  { method: "GET", path: "/api/pharmacy/stock", module: "pharmacy", summary: "Item + batch search with stock, FEFO order: ?q=" },

  /* ---------- Inventory ---------- */
  { method: "GET", path: "/api/inventory/stock", module: "inventory", summary: "Store-wise stock: ?store=&search=&category=&flag=low|expiring|over|reserved" },
  { method: "GET", path: "/api/inventory/reorder", module: "inventory", summary: "Items at or below reorder / minimum level" },
  { method: "GET", path: "/api/inventory/items/search", module: "inventory", summary: "Item lookup with stock in a store: ?q=&store=" },
  { method: "GET", path: "/api/inventory/context", module: "inventory", summary: "Default stores" },
  { method: "GET", path: "/api/inventory/docs", module: "inventory", summary: "Stock documents: ?type=requisition|po|grn|purchase_return|opening|transfer|issue|patient_issue|return|write_off|adjustment|reservation|verification&search=&status=&store=&supplier=&from=&to=&page=" },
  { method: "POST", path: "/api/inventory/docs", module: "inventory", summary: "Create a stock document: { type, ...header, lines: [...] } — read a similar existing document first to copy its shape" },
  { method: "GET", path: `/api/inventory/docs/${ID}`, module: "inventory", summary: "One stock document" },
  { method: "POST", path: `/api/inventory/docs/${ID}/action`, module: "inventory", summary: "{ action: approve | reject | close | cancel | release | count | post, reason?, counts?, confirmUncounted? }" },
  { method: "GET", path: "/api/inventory/dues", module: "inventory", summary: "Supplier bills with balances: ?supplier=&status=open" },
  { method: "GET", path: "/api/inventory/reports/{report}", module: "inventory", summary: "report = valuation · ledger?item=&store=&from=&to= · expiry?days= · consumption?from=&to= · purchases?from=&to= · non-moving?days=" },

  /* ---------- HR ---------- */
  { method: "GET", path: "/api/hr/attendance", module: "hr", summary: "Day's attendance register: ?date=YYYY-MM-DD&department=&category=&search=" },
  { method: "POST", path: "/api/hr/attendance", module: "hr", summary: "Mark attendance: { date, entries: [{ staff(id), status: Present|Absent|Half Day|On Duty|Week Off|Holiday|Leave, inTime?, outTime?, overtimeHours?, remarks? }] }" },
  { method: "GET", path: "/api/hr/leave-balances", module: "hr", summary: "?year=&department=&search=" },
  { method: "GET", path: "/api/hr/payroll", module: "hr", summary: "Payroll runs" },
  { method: "POST", path: "/api/hr/payroll", module: "hr", summary: "Prepare/regenerate a month's draft: { month: 'YYYY-MM', unmarkedAsPresent? }" },
  { method: "GET", path: `/api/hr/payroll/${ID}`, module: "hr", summary: "One payroll run with payslips" },
  { method: "DELETE", path: `/api/hr/payroll/${ID}`, module: "hr", summary: "Delete a draft payroll run" },
  { method: "POST", path: `/api/hr/payroll/${ID}/action`, module: "hr", summary: "{ action: adjust | finalise | reopen | pay, … }" },
  { method: "GET", path: "/api/hr/reports", module: "hr", summary: "HR reports: ?from=&to=" },
  { method: "GET", path: "/api/hr/biometric/devices", module: "hr", summary: "Biometric machines and today's punch counts" },
  { method: "GET", path: "/api/hr/biometric/punches", module: "hr", summary: "Punch log: ?date=&search=&filter=unmatched|not-applied&page=" },
  { method: "POST", path: "/api/hr/biometric/punches", module: "hr", summary: "{ action: 'reprocess', from, to } — match and apply punches again" },

  /* ---------- Insurance ---------- */
  { method: "GET", path: "/api/insurance/claims", module: "insurance", summary: "Claims: ?search=&status=&provider=&page=" },
  { method: "POST", path: "/api/insurance/claims", module: "insurance", summary: "{ bill } or { patient, policy, claimType, claimAmount, diagnosis, admissionDate?, dischargeDate?, remarks? }" },
  { method: "GET", path: `/api/insurance/claims/${ID}`, module: "insurance", summary: "One claim" },
  { method: "POST", path: `/api/insurance/claims/${ID}/action`, module: "insurance", summary: "{ action: document | add-document | submit | review | query | respond | approve | settle | reject | cancel | note, … }" },
  { method: "GET", path: "/api/insurance/preauths", module: "insurance", summary: "Pre-authorisations: ?search=&status=&insurer=&page=" },
  { method: "POST", path: "/api/insurance/preauths", module: "insurance", summary: "New cashless pre-authorisation (submit: true sends it at once)" },
  { method: "GET", path: `/api/insurance/preauths/${ID}`, module: "insurance", summary: "One pre-authorisation" },
  { method: "POST", path: `/api/insurance/preauths/${ID}/action`, module: "insurance", summary: "{ action: submit | update | query | respond | approve | reject | enhance | decide-enhancement | link-admission | sync-bill | cancel, … }" },
  { method: "GET", path: "/api/insurance/patient-cover", module: "insurance", summary: "Policies, admissions and insurance bills of a patient: ?patient=(id)" },
  { method: "GET", path: "/api/insurance/reports", module: "insurance", summary: "?from=&to=" },

  /* ---------- Ambulance ---------- */
  { method: "GET", path: "/api/ambulance/board", module: "ambulance", summary: "Open calls, fleet status, crew availability" },
  { method: "GET", path: "/api/ambulance/trips", module: "ambulance", summary: "Trips: ?search=&status=&tripType=&paymentStatus=&vehicle=&patient=&from=&to=&page=" },
  { method: "POST", path: "/api/ambulance/trips", module: "ambulance", summary: "Log a call: { tripType, priority?, callerName?, callerPhone, pickupLocation, pickupLandmark?, dropLocation?, toHospital?, patient?, patientName?, patientAge?, patientGender?, condition?, notes?, dispatch?: { vehicle, driver, crew, odometerStart? } }" },
  { method: "GET", path: `/api/ambulance/trips/${ID}`, module: "ambulance", summary: "One trip" },
  { method: "POST", path: `/api/ambulance/trips/${ID}/action`, module: "ambulance", summary: "{ action: dispatch | on-scene | transport | arrive | complete | pay | update | cancel, … }" },
  { method: "GET", path: "/api/ambulance/reports", module: "ambulance", summary: "?from=&to=" },

  /* ---------- Accounts ---------- */
  { method: "GET", path: "/api/accounts/vouchers", module: "accounts", summary: "Day book: ?type=&origin=manual|auto&status=&from=&to=&ledger=&search=&page=" },
  { method: "POST", path: "/api/accounts/vouchers", module: "accounts", summary: "Manual voucher: { type, date, narration?, refNo?, entries: [{ ledger, dr?, cr?, note? }] }" },
  { method: "GET", path: `/api/accounts/vouchers/${ID}`, module: "accounts", summary: "One voucher" },
  { method: "PUT", path: `/api/accounts/vouchers/${ID}`, module: "accounts", summary: "Edit a manual voucher: { date, narration?, refNo?, entries }" },
  { method: "POST", path: `/api/accounts/vouchers/${ID}/cancel`, module: "accounts", summary: "{ reason } — manual vouchers only" },
  { method: "POST", path: "/api/accounts/post", module: "accounts", summary: "Post pending changes from other modules into the books" },
  { method: "GET", path: "/api/accounts/reports/{report}", module: "accounts", summary: "report = trial|pl|cashbank?from=&to= · bs|outstanding?to= · ledger?ledger=&from=&to= · gstr1|gstr3b|itc?month=YYYY-MM" },
  { method: "GET", path: "/api/accounts/settings", module: "accounts", summary: "Payment-mode ledgers and books start date" },

  /* ---------- Other modules ---------- */
  { method: "GET", path: "/api/blood-bank/stock", module: "blood_bank", summary: "Available bags by group × component, near-expiry and pending demand" },
  { method: "GET", path: "/api/clinic/today", module: "clinic", summary: "Today's queue and collection per clinic" },
  { method: "GET", path: "/api/marketing/overview", module: "marketing", summary: "Funnel, sources, campaigns, referrals, follow-ups due, feedback: ?from=&to=" },
  { method: "GET", path: "/api/reports/{report}", module: "reports", summary: "report = daybook?date= · sales-register?from=&to= · stock?search=&status=low · expiry?days=90 · outstanding" },

  /* ---------- ABDM ---------- */
  { method: "GET", path: "/api/abdm/status", summary: "Whether ABDM is switched on (any signed-in user)" },
  { method: "GET", path: "/api/abdm/shares", module: "abdm", summary: "Scan & Share queue: ?date=YYYY-MM-DD" },
  { method: "GET", path: `/api/abdm/shares/${ID}`, module: "abdm", summary: "One Scan & Share entry" },
  { method: "POST", path: `/api/abdm/shares/${ID}`, module: "abdm", summary: "{ action: 'match', patient } | { action: 'dismiss' }" },
  { method: "GET", path: `/api/abdm/patients/${ID}`, module: "abdm", summary: "A patient's ABHA link and linked records" },
  { method: "GET", path: "/api/abdm/consent-requests", module: "abdm", summary: "Record requests sent to patients" },
  { method: "GET", path: `/api/abdm/consent-requests/${ID}`, module: "abdm", summary: "One consent request with received records" },
  { method: "GET", path: "/api/abdm/hip", module: "abdm", summary: "Consents other facilities hold for our records" },
  { method: "GET", path: "/api/abdm/messages", module: "abdm", summary: "Gateway activity log" },

  /* ---------- Payments ---------- */
  { method: "GET", path: "/api/payments/razorpay/transactions", summary: "Online payments: ?kind=&id=&status=(or attention)&q=&page=" },
  { method: "POST", path: `/api/payments/razorpay/transactions/${ID}/sync`, summary: "Re-check an online payment with Razorpay" },

  /* ---------- Super admin (read-only) ---------- */
  { method: "GET", path: "/api/monitoring", superAdmin: true, summary: "Monitoring overview: users online, record counts, activity" },
  { method: "GET", path: "/api/activity", superAdmin: true, summary: "Audit trail: ?actor=(id)&module=&action=&from=&to=&search=&page=" },
  { method: "GET", path: "/api/admins", superAdmin: true, summary: "Admins with module allocation: ?search=&status=&module=" },
  { method: "GET", path: `/api/admins/${ID}`, superAdmin: true, summary: "One admin with activity breakdown" },
  { method: "GET", path: "/api/payments/razorpay/overview", superAdmin: true, summary: "Razorpay accounts and payments needing attention" },
];

function allowed(user: SessionUser, e: { module?: string; superAdmin?: boolean }) {
  if (e.superAdmin && user.role !== "super_admin") return false;
  return !e.module || (user.modules as string[]).includes(e.module);
}

const SEGMENT = "[A-Za-z0-9_.-]+";

function patternRegex(path: string) {
  const re = path.replace(/[.*+?^$()|[\]\\]/g, "\\$&").replace(/\{[a-zA-Z]+\}/g, SEGMENT);
  return new RegExp(`^${re}$`);
}

const COMPILED = ENDPOINTS.map((e) => ({ ...e, re: patternRegex(e.path) }));

/**
 * Checks a request against the allowlist. Returns an error message to hand
 * back to the model, or null when the call may go ahead.
 */
export function checkCall(user: SessionUser, method: HttpMethod, pathname: string): string | null {
  if (!pathname.startsWith("/api/") || pathname.includes("..") || pathname.includes("//")) return "Path must be an /api/ endpoint.";

  // Generic resource API driven by the module registry.
  const generic = pathname.match(/^\/api\/(m|lookup)\/([a-z_]+)\/([a-z_]+)(?:\/([A-Za-z0-9]+))?$/);
  if (generic) {
    const [, kind, mod, res, id] = generic;
    const resource = getResource(mod, res);
    if (!resource) return `Unknown resource ${mod}.${res}. Use the catalog in your instructions.`;
    if (!(user.modules as string[]).includes(mod)) return `The user is not assigned to the ${mod} module.`;
    if (kind === "lookup") return method === "GET" && !id ? null : "Lookup only supports GET without an id.";
    if (!id && method !== "GET" && method !== "POST") return "Use GET or POST on the collection, and GET/PATCH/DELETE with an id.";
    if (id && method === "POST") return "Use PATCH to update a record.";
    if (method !== "GET" && resource.readOnly) return `${resource.label} are maintained automatically and cannot be changed directly.`;
    return null;
  }

  const match = COMPILED.filter((e) => e.re.test(pathname));
  if (!match.length) return "This endpoint is not available to the assistant.";
  const exact = match.find((e) => e.method === method);
  if (!exact) return `${method} is not available on this endpoint. Allowed: ${match.map((e) => e.method).join(", ")}.`;
  if (!allowed(user, exact)) return exact.superAdmin ? "Only the super admin can use this endpoint." : `The user is not assigned to the ${exact.module} module.`;
  return null;
}

/** Compact field definitions of one registry resource, for building filters and request bodies. */
export function describeResource(user: SessionUser, key: string) {
  const [mod, res] = key.split(".");
  const resource = getResource(mod, res);
  if (!resource) return { error: `Unknown resource ${key}` };
  if (!(user.modules as string[]).includes(mod)) return { error: `The user is not assigned to the ${mod} module.` };
  const field = (f: FieldDef) => ({
    name: f.name,
    label: f.label,
    type: f.type,
    ...(f.required ? { required: true } : {}),
    ...(f.readOnly ? { readOnly: true } : {}),
    ...(f.options ? { options: f.options } : {}),
    ...(f.ref ? { ref: f.ref } : {}),
    ...(f.min !== undefined ? { min: f.min } : {}),
    ...(f.max !== undefined ? { max: f.max } : {}),
    ...(f.search ? { searchable: true } : {}),
    ...(f.hint ? { hint: f.hint } : {}),
  });
  return {
    resource: key,
    label: resource.label,
    endpoint: `/api/m/${mod}/${res}`,
    readOnly: Boolean(resource.readOnly),
    ...(resource.codePrefix ? { code: `auto-generated (${resource.codePrefix}-…)` } : {}),
    statusField: resource.statusField,
    lookup: resource.lookup ? `/api/lookup/${mod}/${res}?q=` : undefined,
    fields: resource.fields.map(field),
  };
}

function pageLink(mod: ModuleKey, tab?: string) {
  const base = moduleHref(mod);
  return tab && base.startsWith("/m/") ? `${base}?tab=${tab}` : base;
}

/** The part of the system prompt listing what this user can reach. */
export function catalogText(user: SessionUser): string {
  const lines: string[] = [];
  for (const mod of MODULES) {
    if (!(user.modules as string[]).includes(mod.key)) continue;
    lines.push(`\n## ${mod.label} (module "${mod.key}", page ${pageLink(mod.key)}) — ${mod.description}`);
    if (mod.resources.length) {
      const res = mod.resources.map((r) => `${mod.key}.${r.key} "${r.label}"${r.readOnly ? " [read-only]" : ""}`).join("; ");
      lines.push(`Generic resources: ${res}`);
    }
    for (const e of ENDPOINTS) if (e.module === mod.key && allowed(user, e)) lines.push(`- ${e.method} ${e.path} — ${e.summary}`);
  }
  const general = ENDPOINTS.filter((e) => !e.module && allowed(user, e));
  if (general.length) {
    lines.push(`\n## General${user.role === "super_admin" ? " & super admin" : ""}`);
    for (const e of general) lines.push(`- ${e.method} ${e.path} — ${e.summary}`);
  }
  return lines.join("\n");
}
