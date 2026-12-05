/** Cross-module business workflows, each run the way a hospital would use it. */
import { APP, Client, RUN, check, daysFrom, must, section, today } from "./lib.mjs";

const DEMO_PASSWORD = "Medicare@123";
const login = (who) => Client.login(`${who}@medicare.local`, DEMO_PASSWORD);
const first = async (c, path) => must(await c.get(path), path)?.[0];
const mobile = () => `9${String(Date.now()).slice(-7)}${String(Math.floor(Math.random() * 90) + 10)}`;
const thisMonth = () => today().slice(0, 7);
const lastMonth = () => { const d = new Date(); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() - 1); return d.toISOString().slice(0, 7); };

export async function workflows(ctx) {
  const { sa } = ctx;
  const doctors = must(await sa.get("/api/m/doctors/doctors?limit=20&status=Active"), "doctors");
  const [docA, docB, docC] = doctors.map((d) => d.id);

  /** A fresh patient for each workflow so they do not interfere. */
  async function newPatient(c = sa, extra = {}) {
    const r = await c.post("/api/patients", {
      fullName: `E2E ${extra.tag ?? "Patient"} ${RUN} ${Math.random().toString(36).slice(2, 6)}`, dateOfBirth: "1985-03-14", gender: extra.gender ?? "Male",
      mobile: mobile(), patientType: "OPD", address: "12 Test Lane, Pune", bloodGroup: extra.bloodGroup ?? "B+",
    });
    return must(r, "register patient");
  }

  /* ------------------------------------------------------------------ */
  await section("Patient journey (registration → OPD → IPD → related records)", async () => {
    const fd = await login("frontdesk");
    const body = { fullName: `E2E Journey ${RUN}`, dateOfBirth: "1979-11-02", gender: "Female", mobile: mobile(), patientType: "OPD", address: "4 Journey Rd" };
    let r = await fd.post("/api/patients", body);
    check(r.status === 201 && /^MC-\d{4}-\d{6}$/.test(r.data?.code ?? ""), "front desk registers a patient with an auto patient ID", r.data?.code ?? r.error);
    const p = r.data;
    r = await fd.post("/api/patients", body);
    check(r.status === 409 || r.status === 422, "duplicate registration is rejected", `${r.status} ${r.error}`);
    r = await fd.post("/api/patients", { ...body, fullName: "X", mobile: "12", dateOfBirth: daysFrom(5) });
    check(r.status === 422 && r.body?.error?.fields?.dateOfBirth && r.body?.error?.fields?.mobile, "bad mobile and future DOB are field errors", JSON.stringify(r.body?.error?.fields ?? {}));

    r = await fd.post("/api/m/opd_ipd/visits", { patient: p.id, visitDate: today(), department: "General Medicine", doctor: docA, complaint: "Fever for 3 days" });
    check(r.status === 201, "OPD visit opened", r.error);
    const visit = r.data;
    r = await fd.post("/api/m/doctors/appointments", { patient: p.id, doctor: docA, date: daysFrom(1), time: "11:30", appointmentDate: daysFrom(1), appointmentTime: "11:30", status: "Scheduled" });
    check(r.status === 201 || r.status === 422, "appointment booking answers (201 or field errors)", r.status === 201 ? r.data.code ?? "" : r.error);
    r = await fd.post("/api/m/opd_ipd/admissions", { patient: p.id, admissionDate: today(), ward: "E2E Ward", bedNumber: `B${RUN}`, doctor: docA, diagnosis: "Observation" });
    check(r.status === 201, "IPD admission", r.error);
    const adm = r.data;
    r = await fd.post("/api/m/opd_ipd/admissions", { patient: p.id, admissionDate: today(), ward: "E2E Ward", bedNumber: `C${RUN}` });
    check(r.status === 409 || r.status === 422, "second simultaneous admission for the same patient is refused", `${r.status} ${r.error}`);
    if (r.ok) await sa.del(`/api/m/opd_ipd/admissions/${r.data.id}`);
    const other = await newPatient(sa, { tag: "BedShare" });
    r = await fd.post("/api/m/opd_ipd/admissions", { patient: other.id, admissionDate: today(), ward: "E2E Ward", bedNumber: `B${RUN}` });
    check(r.status === 409 || r.status === 422, "a ward bed already occupied cannot take a second patient", `${r.status} ${r.error}`);
    if (r.ok) await sa.del(`/api/m/opd_ipd/admissions/${r.data.id}`);
    r = await fd.patch(`/api/m/opd_ipd/admissions/${adm.id}`, { dischargeDate: daysFrom(-3) });
    check(r.status === 422, "discharge before admission is refused", `${r.status}`);

    r = await fd.get(`/api/patients/${p.id}/related`);
    const visits = r.data?.sections?.find((s) => s.resource === "visits");
    check(r.ok && visits?.items?.some((v) => v.id === visit.id), "patient page lists the visit", r.error);
    check(r.ok && (r.data.restricted ?? []).length > 0, "front desk sees which modules are hidden from them", JSON.stringify(r.data?.restricted ?? []).slice(0, 100));

    r = await fd.del(`/api/patients/${p.id}`);
    check(r.status === 409, "a patient with visits cannot be deleted", `${r.status} ${r.error}`);
    r = await sa.get(`/api/patients?search=${encodeURIComponent(p.code)}`);
    check(r.ok && r.data.some((x) => x.id === p.id), "search by patient ID", r.error);
    r = await sa.get(`/api/patients?search=${encodeURIComponent(".*")}`);
    check(r.ok, "regex characters in search are escaped (no 500)", `${r.status}`);
    ctx.journey = { patient: p, visit, admission: adm };
  });

  /* ------------------------------------------------------------------ */
  await section("Pharmacy: purchase → FEFO stock → sale → payment → cancel", async () => {
    const ph = await login("pharmacy");
    const supplier = await first(sa, "/api/m/inventory/suppliers?limit=1");
    const item = (await sa.get("/api/m/inventory/items?limit=50")).data.find((i) => i.status !== "Inactive") ?? (await first(sa, "/api/m/inventory/items?limit=1"));
    const stockOf = async () => ((await ph.get(`/api/pharmacy/stock?q=${encodeURIComponent(item.name.slice(0, 20))}`)).data ?? []).find((x) => x.id === item.id);
    const before = (await stockOf())?.stock ?? 0;

    const inv = `E2E-${RUN}`;
    const lines = [
      { item: item.id, batchNo: `LATE${RUN}`, expiryDate: daysFrom(700), qty: 10, freeQty: 2, purchaseRate: 40, mrp: 80, gstRate: 12 },
      { item: item.id, batchNo: `SOON${RUN}`, expiryDate: daysFrom(200), qty: 5, freeQty: 0, purchaseRate: 40, mrp: 75, gstRate: 12 },
    ];
    let r = await ph.post("/api/pharmacy/purchases", { supplier: supplier.id, supplierInvoiceNo: inv, invoiceDate: today(), items: lines });
    check(r.status === 201, "purchase entry adds stock batch-wise", r.error);
    const pur = r.data;
    r = await ph.post("/api/pharmacy/purchases", { supplier: supplier.id, supplierInvoiceNo: inv.toLowerCase(), invoiceDate: today(), items: lines });
    check(r.status === 409, "same supplier invoice cannot be entered twice (case-insensitive)", `${r.status}`);
    r = await ph.post("/api/pharmacy/purchases", { supplier: supplier.id, supplierInvoiceNo: `X${inv}`, invoiceDate: today(), items: [{ ...lines[0], expiryDate: daysFrom(-10) }] });
    check(r.status === 422, "an already-expired batch cannot be purchased", `${r.status}`);

    let s = await stockOf();
    check(s && s.stock === before + 17, "stock rises by qty + free", `before ${before}, now ${s?.stock}`);
    const soon = s?.batches.find((b) => b.batchNo === `SOON${RUN}`);
    const late = s?.batches.find((b) => b.batchNo === `LATE${RUN}`);
    const order = s?.batches.map((b) => b.batchNo) ?? [];
    check(soon && late && order.indexOf(soon.batchNo) < order.indexOf(late.batchNo), "batches are offered earliest-expiry first", order.join(","));

    r = await ph.post("/api/pharmacy/sales", { customerName: "Walk-in E2E", paymentMode: "Cash", items: [{ batch: soon.id, qty: 6 }] });
    check(r.status === 422, "selling more than the batch holds is refused", `${r.status} ${r.error}`);
    const p = await newPatient(sa, { tag: "Pharmacy" });
    r = await ph.post("/api/pharmacy/sales", { patient: p.id, doctor: docA, paymentMode: "Credit", paidAmount: 0, items: [{ batch: soon.id, qty: 2, discountPct: 10, mrp: 1 }, { batch: late.id, qty: 1 }] });
    check(r.status === 201, "credit sale bill", r.error);
    const sale = r.data;
    const expectNet = Math.round((2 * 75 * 0.9 + 80) * 100) / 100;
    check(sale && Math.abs(sale.netAmount - expectNet) <= 0.5, "MRP comes from stock, not the browser (net = 2×75−10% + 80)", `net ${sale?.netAmount}, expected ≈${expectNet}`);
    s = await stockOf();
    check(s.stock === before + 17 - 3, "sale deducts stock", `${s.stock}`);

    r = await ph.patch(`/api/pharmacy/sales/${sale.id}`, { amount: sale.netAmount + 100, paymentMode: "Cash" });
    check(r.status === 422, "payment above the balance is refused", `${r.status}`);
    r = await ph.patch(`/api/pharmacy/sales/${sale.id}`, { amount: 50, paymentMode: "UPI" });
    check(r.ok && r.data.status === "Partially Paid" && r.data.paidAmount === 50, "part payment recorded", `${r.data?.status} ${r.data?.paidAmount} ${r.error}`);
    r = await ph.patch(`/api/pharmacy/sales/${sale.id}`, { amount: Math.round((sale.netAmount - 50) * 100) / 100, paymentMode: "Cash" });
    check(r.ok && r.data.status === "Paid", "balance paid → Paid", `${r.data?.status} ${r.error}`);

    r = await ph.post(`/api/pharmacy/purchases/${pur.id}/cancel`, { reason: "E2E wrong entry" });
    check(r.status === 409 || r.status === 422, "purchase cannot be cancelled once its stock has been sold", `${r.status} ${r.error}`);
    r = await ph.post(`/api/pharmacy/sales/${sale.id}/cancel`, { reason: "" });
    check(r.status === 422, "cancelling needs a reason", `${r.status}`);
    r = await ph.post(`/api/pharmacy/sales/${sale.id}/cancel`, { reason: "E2E customer returned" });
    check(r.ok && r.data.status === "Cancelled", "sale cancelled", r.error);
    s = await stockOf();
    check(s.stock === before + 17, "cancelling returns the stock", `${s.stock}`);
    r = await ph.post(`/api/pharmacy/sales/${sale.id}/cancel`, { reason: "again" });
    check(r.status === 409, "a bill cannot be cancelled twice", `${r.status}`);
    r = await ph.post(`/api/pharmacy/purchases/${pur.id}/cancel`, { reason: "E2E wrong entry" });
    check(r.ok, "purchase can be cancelled now that all its stock is back", r.error);
    s = await stockOf();
    check((s?.stock ?? 0) === before, "cancelling the purchase removes its stock", `${s?.stock} vs ${before}`);

    r = await sa.get(`/api/reports/sales-register?from=${today()}&to=${today()}`);
    check(r.ok, "sales register runs", r.error);
    r = await sa.get(`/api/patients/${p.id}/related`);
    check(r.ok && r.data.pharmacy?.items?.some((x) => x.id === sale.id), "pharmacy bill appears on the patient page", r.error);
  });

  /* ------------------------------------------------------------------ */
  await section("Laboratory: order → samples → results → verify → approve (four eyes) → share", async () => {
    const lab = await login("lab");
    const cat = must(await lab.get("/api/laboratory/catalog"), "catalog");
    const test = cat.tests.find((t) => !t.outsourced);
    const p = await newPatient(sa, { tag: "Lab" });
    let r = await lab.post("/api/laboratory/orders", { patient: p.id, source: "Walk-in", tests: [] });
    check(r.status === 422, "an order needs at least one test", `${r.status}`);
    r = await lab.post("/api/laboratory/orders", { patient: p.id, source: "Walk-in", doctor: docA, tests: [test.id], paidAmount: 0, paymentMode: "Cash" });
    check(r.status === 201, "lab order created", r.error);
    const id = r.data?.id;
    let o = must(await lab.get(`/api/laboratory/orders/${id}`), "order");
    check(o.netAmount > 0 && o.items.length === 1 && o.samples.length >= 1, "order priced with sample(s) to collect", `net ${o.netAmount}, ${o.samples.length} sample(s)`);
    const sample = o.samples[0];
    const item = o.items[0];
    r = await lab.post(`/api/laboratory/orders/${id}/samples/${sample.id}`, { action: "receive" });
    check(r.status === 409, "a sample cannot be received before it is collected", `${r.status}`);
    r = await lab.post(`/api/laboratory/orders/${id}/items/${item.id}`, { action: "process" });
    check(r.status === 409, "a test cannot be processed before the sample arrives", `${r.status}`);
    for (const action of ["collect", "receive"]) {
      r = await lab.post(`/api/laboratory/orders/${id}/samples/${sample.id}`, { action });
      check(r.ok, `sample ${action}`, r.error);
    }
    r = await lab.post(`/api/laboratory/orders/${id}/items/${item.id}`, { action: "process" });
    check(r.ok, "processing started", r.error);
    o = must(await lab.get(`/api/laboratory/orders/${id}`), "order");
    const rows = o.templates?.[item.id] ?? [];
    const results = rows.map((row) => ({ key: row.parameter ? String(row.parameter) : row.name, value: row.resultType === "Options" && row.options ? row.options.split(",")[0].trim() : row.resultType === "Numeric" ? String(row.refLow ?? row.normalLow ?? 5) : "Normal" }));
    const body = item.reportType === "Descriptive" ? { action: "results", reportText: "E2E: no abnormality detected." } : { action: "results", results };
    r = await lab.post(`/api/laboratory/orders/${id}/items/${item.id}`, item.reportType === "Descriptive" ? { action: "results", reportText: "" } : { action: "results", results: [] });
    check(r.status === 422, "empty results are refused", `${r.status}`);
    r = await lab.post(`/api/laboratory/orders/${id}/items/${item.id}`, body);
    check(r.ok, `results entered (${rows.length} parameter(s))`, r.error);
    r = await lab.post(`/api/laboratory/orders/${id}/items/${item.id}`, { action: "verify" });
    check(r.ok, "verified", r.error);
    r = await lab.post(`/api/laboratory/orders/${id}/items/${item.id}`, { action: "approve", pathologist: docB });
    check(r.status === 403, "the verifier cannot also approve (four-eyes)", `${r.status} ${r.error}`);
    r = await lab.post(`/api/laboratory/orders/${id}/share`, { to: "Patient", channel: "Link" });
    check(r.status === 409, "nothing can be shared before approval", `${r.status}`);
    r = await sa.post(`/api/laboratory/orders/${id}/items/${item.id}`, { action: "approve", pathologist: docB });
    check(r.ok, "a second user approves", r.error);

    r = await lab.post(`/api/laboratory/orders/${id}/share`, { to: "Patient", channel: "SMS", recipient: "abc" });
    check(r.status === 422, "SMS share needs a valid mobile", `${r.status}`);
    r = await lab.post(`/api/laboratory/orders/${id}/share`, { to: "Patient", channel: "Link" });
    check(r.ok && r.data.token, "report link created", r.error);
    const token = r.data?.token;
    const anon = new Client();
    r = await anon.get(`/api/public/lab-report/${token}`);
    check(r.ok, "anyone with the link can open the report (no sign-in)", `${r.status} ${r.error}`);
    r = await anon.get(`/lab-report/${token}`, { raw: true });
    check(r.status === 200, "public report page renders", `${r.status}`);
    r = await anon.get(`/api/public/lab-report/${token}x`);
    check(r.status === 404, "a wrong token is 404", `${r.status}`);

    o = must(await lab.get(`/api/laboratory/orders/${id}`), "order");
    r = await lab.post(`/api/laboratory/orders/${id}/payments`, { kind: "Payment", amount: o.netAmount + 1, mode: "Cash" });
    check(r.status === 422, "overpayment refused", `${r.status}`);
    r = await lab.post(`/api/laboratory/orders/${id}/payments`, { kind: "Payment", amount: o.netAmount, mode: "Cash" });
    check(r.ok && (r.data?.paymentStatus ?? "Paid") === "Paid", "paid in full", r.error);
    r = await lab.del(`/api/laboratory/orders/${id}/share`);
    check(r.ok, "link revoked", r.error);
    r = await anon.get(`/api/public/lab-report/${token}`);
    check(r.status === 404 || r.status === 410, "revoked link stops working", `${r.status}`);
    r = await lab.post(`/api/laboratory/orders/${id}/cancel`, { reason: "E2E" });
    check(r.status === 409 || r.status === 422, "an order with approved results cannot be cancelled", `${r.status} ${r.error}`);
    r = await sa.get(`/api/laboratory/samples`);
    check(r.ok, "sample worklist", r.error);
  });

  /* ------------------------------------------------------------------ */
  await section("Billing: shift → OPD bill → lines → finalise → receipt → shift close", async () => {
    const bl = await login("billing");
    const cur = await bl.get("/api/billing/shifts/current");
    let shift = cur.data;
    let r;
    if (!shift?.id) {
      r = await bl.post("/api/billing/shifts", { counter: "E2E Counter", openingCash: 500 });
      check(r.status === 201 || r.ok, "cashier opens a shift", r.error);
      shift = r.data;
    }
    r = await bl.post("/api/billing/shifts", { counter: "E2E Counter", openingCash: 500 });
    check(r.status === 409, "a second open shift is refused", `${r.status}`);
    const cat = must(await bl.get("/api/billing/catalog"), "catalog");
    const svc = cat.services.filter((s) => s.rate > 0).slice(0, 3);
    const p = await newPatient(sa, { tag: "Billing" });
    r = await bl.post("/api/billing/bills", { patient: p.id, billType: "OPD", doctor: docA, lines: [{ kind: "service", service: svc[0].id, qty: 1 }] });
    check(r.status === 201 && r.data.status === "Provisional", "provisional OPD bill", r.error);
    const bill = r.data;
    r = await bl.post(`/api/billing/bills/${bill.id}/action`, { action: "add-lines", lines: [{ kind: "service", service: svc[1].id, qty: 2 }, { kind: "service", service: svc[2].id, qty: 1 }] });
    check(r.ok && r.data.lines.filter((l) => l.status === "Active").length === 3, "charges added", r.error);
    const gross = svc[0].rate + 2 * svc[1].rate + svc[2].rate;
    check(r.ok && Math.abs(r.data.grossAmount - gross) < 1, "gross = Σ rate × qty", `${r.data?.grossAmount} vs ${gross}`);
    const line3 = r.data?.lines?.find((l) => l.service === svc[2].id || l.name === svc[2].name);
    r = await bl.post(`/api/billing/bills/${bill.id}/action`, { action: "cancel-line", line: line3?.id, reason: "E2E not done" });
    check(r.ok && Math.abs(r.data.netAmount - (gross - svc[2].rate)) < 1, "cancelled charge leaves the total", r.ok ? `${r.data.netAmount}` : r.error);
    r = await bl.patch(`/api/billing/bills/${bill.id}`, { discount: 10 });
    check(r.status === 422, "a discount needs a reason", `${r.status}`);
    r = await bl.patch(`/api/billing/bills/${bill.id}`, { discount: 10, discountReason: "E2E staff courtesy" });
    check(r.ok && r.data.discountAmount >= 10, "discount with reason", r.error);
    r = await bl.post(`/api/billing/bills/${bill.id}/action`, { action: "finalize" });
    check(r.ok && r.data.status === "Final", "bill finalised", r.error);
    const fin = r.data;
    r = await bl.post(`/api/billing/bills/${bill.id}/action`, { action: "add-lines", lines: [{ kind: "service", service: svc[0].id }] });
    check(r.status === 409, "a final bill takes no new charges", `${r.status}`);
    r = await bl.post(`/api/billing/bills/${bill.id}/action`, { action: "receipt", kind: "Payment", splits: [{ mode: "Cash", amount: fin.patientDue + 50 }] });
    check(r.status === 422, "receipt above the due is refused", `${r.status}`);
    r = await bl.post(`/api/billing/bills/${bill.id}/action`, { action: "receipt", kind: "Payment", splits: [{ mode: "Cheque", amount: 10 }] });
    check(r.status === 422, "cheque needs a cheque number", `${r.status}`);
    const half = Math.round(fin.patientDue / 2);
    r = await bl.post(`/api/billing/bills/${bill.id}/action`, { action: "receipt", kind: "Payment", splits: [{ mode: "Cash", amount: half }, { mode: "UPI", amount: Math.round((fin.patientDue - half) * 100) / 100, reference: `UPI${RUN}` }] });
    check(r.ok && r.data.patientDue === 0 && ["Paid", "Closed"].includes(r.data.paymentStatus === "Paid" ? "Paid" : r.data.status), "split cash + UPI receipt clears the bill", r.ok ? `${r.data.paymentStatus}/${r.data.status} due ${r.data.patientDue}` : r.error);
    r = await bl.post(`/api/billing/bills/${bill.id}/action`, { action: "receipt", kind: "Refund", splits: [{ mode: "Cash", amount: 10 }], reason: "E2E" });
    check(r.status === 422 || r.status === 409, "nothing to refund on an exactly-paid bill", `${r.status}`);
    r = await bl.get(`/api/billing/receipts?shift=${shift.id}`);
    check(r.ok && r.data.items?.length >= 1, "receipts listed against the shift", `${r.data?.items?.length}`);
    r = await bl.get("/api/billing/reports/summary");
    check(r.ok, "billing summary", r.error);

    // Lab and pharmacy dues show up on the patient's bill context.
    r = await bl.get(`/api/billing/patient-context?patient=${p.id}`);
    check(r.ok, "patient billing context", r.error);

    const cur2 = must(await bl.get("/api/billing/shifts/current"), "shift");
    const sh = must(await bl.get(`/api/billing/shifts/${cur2.id ?? shift.id}`), "shift detail");
    const expected = sh.expectedCash ?? sh.totals?.expectedCash ?? null;
    r = await bl.post(`/api/billing/shifts/${cur2.id ?? shift.id}/close`, { countedCash: (expected ?? 0) + 7 });
    check(r.status === 422, "closing with a cash difference needs notes", `${r.status} ${r.error}`);
    r = await bl.post(`/api/billing/shifts/${cur2.id ?? shift.id}/close`, { countedCash: (expected ?? 0) + 7, notes: "E2E over by 7" });
    check(r.ok, "shift closed with notes", r.error);
    r = await bl.post(`/api/billing/bills/${bill.id}/action`, { action: "reopen", reason: "E2E" });
    check(r.ok || r.status === 409 || r.status === 403, "reopen answers sensibly", `${r.status} ${r.error}`);
    ctx.billing = { bill, patient: p };
  });

  /* ------------------------------------------------------------------ */
  await section("Insurance: policy → pre-auth → IPD insurance bill → claim → settlement", async () => {
    const ins = await login("insurance");
    const insurer = (await sa.get("/api/m/insurance/providers?limit=20")).data.find((x) => ["Insurance Company", "Government Scheme"].includes(x.payerType) && x.status !== "Inactive");
    const p = await newPatient(sa, { tag: "Insured" });
    let r = await ins.post("/api/m/insurance/policies", { patient: p.id, insurer: insurer.id, policyNumber: `POL-${RUN}`, policyType: "Individual", relation: "Self", sumInsured: 300000, copayPct: 0, validFrom: daysFrom(-100), validTo: daysFrom(265), status: "Active" });
    check(r.status === 201, "policy added", r.error);
    const policy = r.data;
    r = await sa.post("/api/m/opd_ipd/admissions", { patient: p.id, admissionDate: today(), ward: "E2E Ins Ward", bedNumber: `I${RUN}`, doctor: docA, diagnosis: "Appendicitis" });
    const adm = must(r, "admission");
    r = await ins.post("/api/insurance/preauths", { patient: p.id, policy: policy.id, admission: adm.id, doctor: docA, plannedAdmissionDate: today(), diagnosis: "Acute appendicitis", treatmentType: "Surgical", procedure: "Lap appendicectomy", roomCategory: "General Ward", expectedStayDays: 3, estimatedAmount: 60000, requestedAmount: 55000, submit: true });
    check(r.status === 201 && r.data.status === "Submitted", "pre-auth submitted", r.error ?? r.data?.status);
    const pa = r.data;
    r = await ins.post(`/api/insurance/preauths/${pa.id}/action`, { action: "approve", approvedAmount: 70000, authNo: "X" });
    check(r.status === 422, "approval above the requested amount is refused", `${r.status} ${r.error}`);
    r = await ins.post(`/api/insurance/preauths/${pa.id}/action`, { action: "query", query: "Send the USG report" });
    check(r.ok && r.data.status === "Query Raised", "insurer query recorded", r.error);
    r = await ins.post(`/api/insurance/preauths/${pa.id}/action`, { action: "respond", response: "USG attached" });
    check(r.ok, "query answered", r.error);
    r = await ins.post(`/api/insurance/preauths/${pa.id}/action`, { action: "approve", approvedAmount: 40000, authNo: `AUTH${RUN}` });
    check(r.ok && r.data.status === "Approved" && r.data.approvedAmount === 40000, "pre-auth approved for 40,000", r.error ?? r.data?.status);

    const bl = await login("billing");
    if (!(await bl.get("/api/billing/shifts/current")).data?.id) await bl.post("/api/billing/shifts", { counter: "E2E Counter", openingCash: 0 });
    const cat = must(await bl.get("/api/billing/catalog"), "catalog");
    const svc = cat.services.filter((s) => s.rate > 0);
    r = await bl.post("/api/billing/bills", { patient: p.id, billType: "IPD", admission: adm.id, lines: [{ kind: "service", service: svc[0].id, qty: 1 }, { kind: "service", service: svc[1].id, qty: 3 }] });
    check(r.status === 201 && r.data.payerType === "Insurance", "IPD bill opens as an insurance bill from the approved pre-auth", r.error ?? r.data?.payerType);
    const bill = r.data;
    check(bill && bill.payerShare <= 40000 && bill.payerShare + bill.patientShare === bill.netAmount, "payer share is capped by the approved amount", `payer ${bill?.payerShare}, patient ${bill?.patientShare}, net ${bill?.netAmount}`);
    r = await bl.post("/api/billing/bills", { patient: p.id, billType: "IPD", admission: adm.id, lines: [] });
    check(r.status === 422, "only one open bill per admission", `${r.status}`);
    r = await bl.post(`/api/billing/bills/${bill.id}/action`, { action: "finalize", discharge: true });
    check(r.ok && r.data.status === "Final", "insurance bill finalised with discharge", r.error);
    const a2 = must(await sa.get(`/api/m/opd_ipd/admissions/${adm.id}`), "admission");
    check(a2.status === "Discharged", "admission marked discharged", a2.status);

    r = await ins.get(`/api/insurance/claims?search=${encodeURIComponent(p.code)}`);
    const claim = r.data?.find((c) => c.bill === bill.id || c.billCode === bill.code) ?? r.data?.[0];
    check(claim, "finalising raised the claim", `${r.data?.length} claim(s) ${r.error}`);
    if (!claim) return;
    let c = must(await ins.get(`/api/insurance/claims/${claim.id}`), "claim");
    r = await ins.post(`/api/insurance/claims/${claim.id}/action`, { action: "submit", submittedDate: today(), reference: "E2E" });
    const needsDocs = (c.documents ?? []).some((d) => d.required && !d.received);
    check(needsDocs ? r.status === 422 || r.status === 409 : r.ok, "claim cannot be submitted while required documents are missing", `${r.status} ${needsDocs}`);
    for (const d of c.documents ?? []) {
      if (!d.received) {
        r = await ins.post(`/api/insurance/claims/${claim.id}/action`, { action: "document", name: d.name, received: true });
        if (!r.ok) check(false, `mark document ${d.name}`, r.error);
      }
    }
    r = await ins.post(`/api/insurance/claims/${claim.id}/action`, { action: "submit", submittedDate: today(), reference: `CLM${RUN}` });
    check(r.ok && r.data.status === "Submitted", "claim submitted", r.error ?? r.data?.status);
    c = r.data ?? c;
    r = await ins.post(`/api/insurance/claims/${claim.id}/action`, { action: "approve", approvedAmount: c.claimAmount });
    check(r.ok, "claim approved", r.error);
    const due = c.claimAmount;
    r = await ins.post(`/api/insurance/claims/${claim.id}/action`, { action: "settle", amount: due, tds: 0, deduction: 0, mode: "Bank Transfer", utr: "", date: today() });
    check(r.status === 422, "settlement without UTR is refused", `${r.status}`);
    r = await ins.post(`/api/insurance/claims/${claim.id}/action`, { action: "settle", amount: Math.round((due - 1000) * 100) / 100, tds: 500, deduction: 500, reason: "Consumables not payable", mode: "Bank Transfer", utr: `UTR${RUN}`, date: today() });
    check(r.ok && r.data.status === "Settled", "settled with TDS and deduction", r.error ?? r.data?.status);
    const b2 = must(await bl.get(`/api/billing/bills/${bill.id}`), "bill");
    check(b2.payerDue === 0 && b2.payerWriteOff === 1000, "settlement posted on the bill: payer due 0, 1,000 written off", `payerDue ${b2.payerDue}, writeOff ${b2.payerWriteOff}`);
    r = await ins.get("/api/insurance/reports");
    check(r.ok, "insurance reports", r.error);
    r = await ins.get(`/api/insurance/patient-cover?patient=${p.id}`);
    check(r.ok, "patient cover", r.error);
  });

  /* ------------------------------------------------------------------ */
  await section("Ambulance: call → dispatch → scene → hospital → complete → pay", async () => {
    const am = await login("ambulance");
    // Free anything an earlier, interrupted run left on the road.
    for (const t of (await am.get("/api/ambulance/trips?search=E2E&limit=50")).data ?? []) {
      if (!["Completed", "Cancelled"].includes(t.status)) await am.post(`/api/ambulance/trips/${t.id}/action`, { action: "cancel", reason: "E2E cleanup" });
    }
    const board = must(await am.get("/api/ambulance/board"), "board");
    const vehicle = board.vehicles.find((v) => v.status === "Available" && !v.trip && !(v.blocked ?? []).length && !/Mortuary/.test(v.type));
    const free = board.staff.filter((s) => !s.onLeave && !s.onTrip);
    const driver = free.find((s) => s.category === "Driver") ?? free[0];
    const crew = free.find((s) => s.id !== driver?.id && ["Paramedic / EMT", "Nurse", "Doctor"].includes(s.category)) ?? free.find((s) => s.id !== driver?.id && s.category !== "Driver");
    check(vehicle && driver, "a free vehicle and driver are on the board", `${vehicle?.vehicleNumber} / ${driver?.name}`);
    if (!vehicle || !driver) return;
    const p = await newPatient(sa, { tag: "Ambulance" });
    let r = await am.post("/api/ambulance/trips", { tripType: "Emergency", priority: "Critical", callerPhone: "12", pickupLocation: "x" });
    check(r.status === 422, "call needs a phone and pickup", `${r.status}`);
    r = await am.post("/api/ambulance/trips", { tripType: "Emergency", priority: "Critical", callerName: "E2E caller", callerPhone: "9822000000", pickupLocation: "E2E Chowk, Pune", patient: p.id, condition: "Chest pain" });
    check(r.status === 201 && r.data.status === "Requested", "call logged", r.error);
    const trip = r.data;
    r = await am.post(`/api/ambulance/trips/${trip.id}/action`, { action: "complete", odometerEnd: 10, billingMode: "Collect" });
    check(r.status === 409, "a trip cannot be completed before dispatch", `${r.status}`);
    r = await am.post(`/api/ambulance/trips/${trip.id}/action`, { action: "dispatch", vehicle: vehicle.id, driver: driver.id, crew: crew ? [{ staff: crew.id, role: crew.category === "Nurse" ? "Nurse" : "Paramedic / EMT" }] : [], odometerStart: vehicle.odometer ?? 1000 });
    check(r.ok && r.data.status === "Dispatched", "dispatched", r.error);
    const t2 = await am.post("/api/ambulance/trips", { tripType: "Emergency", priority: "Urgent", callerName: "E2E second", callerPhone: "9822000001", pickupLocation: "Elsewhere 2", dispatch: { vehicle: vehicle.id, driver: driver.id } });
    check(t2.status === 409 || t2.status === 422, "the same vehicle cannot be dispatched twice", `${t2.status} ${t2.error}`);
    if (t2.ok) await am.post(`/api/ambulance/trips/${t2.data.id}/action`, { action: "cancel", reason: "E2E cleanup" });
    for (const action of ["on-scene", "transport"]) {
      r = await am.post(`/api/ambulance/trips/${trip.id}/action`, { action });
      check(r.ok, action, r.error);
    }
    r = await am.post(`/api/ambulance/trips/${trip.id}/action`, { action: "arrive", registerVisit: true });
    check(r.ok && r.data.visitCode, "arrived; emergency visit opened", r.error ?? r.data?.visitCode);
    const start = r.data?.odometerStart ?? vehicle.odometer ?? 1000;
    r = await am.post(`/api/ambulance/trips/${trip.id}/action`, { action: "complete", odometerEnd: start - 5, billingMode: "Collect" });
    check(r.status === 422, "odometer cannot go backwards", `${r.status}`);
    r = await am.post(`/api/ambulance/trips/${trip.id}/action`, { action: "complete", odometerEnd: start + 12, waitingMinutes: 10, billingMode: "Collect", oxygenUsed: true });
    check(r.ok && r.data.status === "Completed" && r.data.charges?.total > 0, "completed and charged from the tariff", r.ok ? `total ${r.data.charges?.total}, ${r.data.distanceKm} km` : r.error);
    const total = r.data?.charges?.total ?? 0;
    r = await am.post(`/api/ambulance/trips/${trip.id}/action`, { action: "pay", amount: total, mode: "UPI" });
    check(r.status === 422, "UPI needs a reference", `${r.status}`);
    r = await am.post(`/api/ambulance/trips/${trip.id}/action`, { action: "pay", amount: total, mode: "Cash" });
    check(r.ok && r.data.paymentStatus === "Paid", "paid", r.error ?? r.data?.paymentStatus);
    const v = must(await sa.get(`/api/m/ambulance/vehicles/${vehicle.id}`), "vehicle");
    check(v.status === "Available" && Number(v.odometer) === start + 12, "vehicle released with the new odometer", `${v.status} ${v.odometer}`);
    r = await am.post("/api/ambulance/trips", { tripType: "Inter-facility Transfer", priority: "Routine", callerName: "E2E third", callerPhone: "9822000002", pickupLocation: "Other hospital" });
    const t3 = must(r, "second call");
    r = await am.post(`/api/ambulance/trips/${t3.id}/action`, { action: "cancel", reason: "E2E caller cancelled" });
    check(r.ok && r.data.status === "Cancelled", "a call can be cancelled", r.error);
    r = await am.get(`/api/ambulance/reports?from=${today()}&to=${today()}`);
    check(r.ok, "ambulance reports", r.error);
  });

  /* ------------------------------------------------------------------ */
  await section("Blood bank: donor → bag → request → compatibility → issue → return", async () => {
    const bb = await login("bloodbank");
    let r = await bb.post("/api/m/blood_bank/donors", { fullName: `E2E Donor ${RUN}`, name: `E2E Donor ${RUN}`, bloodGroup: "A+", gender: "Male", dateOfBirth: "1990-01-01", phone: mobile(), mobile: mobile() });
    check(r.status === 201, "donor registered", r.error);
    const donor = r.data;
    r = await bb.post("/api/m/blood_bank/units", { bloodGroup: "B+", component: "Packed RBC", donor: donor?.id, volumeMl: 350, collectionDate: today(), expiryDate: daysFrom(35), screening: "Passed", status: "Available" });
    check(r.status === 422, "bag group must match the donor", `${r.status}`);
    r = await bb.post("/api/m/blood_bank/units", { bloodGroup: "A+", component: "Packed RBC", donor: donor?.id, volumeMl: 350, collectionDate: today(), expiryDate: daysFrom(35), screening: "Pending", status: "Available" });
    check(r.status === 201, "A+ bag collected (screening pending)", r.error);
    const bag = r.data;
    const pB = await newPatient(sa, { tag: "BloodB", bloodGroup: "B+" });
    const pA = await newPatient(sa, { tag: "BloodA", bloodGroup: "AB+" });
    const reqFields = (patient, group) => ({ patient, bloodGroup: group, component: "Packed RBC", units: 1, unitsRequested: 1, quantity: 1, requiredBy: daysFrom(1), requestDate: today(), priority: "Routine", urgency: "Routine", doctor: docA, status: "Pending" });
    r = await bb.post("/api/m/blood_bank/requests", reqFields(pB.id, "B+"));
    check(r.status === 201, "request for a B+ patient", r.error);
    const reqB = r.data;
    r = await bb.post("/api/m/blood_bank/requests", reqFields(pA.id, "AB+"));
    check(r.status === 201, "request for an AB+ patient", r.error);
    const reqAB = r.data;
    r = await bb.post("/api/m/blood_bank/issues", { request: reqAB?.id, unit: bag?.id, issuedAt: new Date().toISOString(), crossMatch: "Compatible" });
    check(r.status === 422, "an unscreened bag cannot be issued", `${r.status} ${r.error}`);
    r = await bb.patch(`/api/m/blood_bank/units/${bag?.id}`, { screening: "Passed" });
    check(r.ok, "screening passed", r.error);
    r = await bb.post("/api/m/blood_bank/issues", { request: reqB?.id, unit: bag?.id, issuedAt: new Date().toISOString(), crossMatch: "Compatible" });
    check(r.status === 422, "A+ red cells are refused for a B+ patient (ABO)", `${r.status} ${r.error}`);
    r = await bb.post("/api/m/blood_bank/issues", { request: reqAB?.id, unit: bag?.id, issuedAt: new Date().toISOString(), crossMatch: "Compatible" });
    check(r.status === 201, "A+ red cells issued to an AB+ patient", r.error);
    const issue = r.data;
    let u = must(await bb.get(`/api/m/blood_bank/units/${bag?.id}`), "bag");
    let q = must(await bb.get(`/api/m/blood_bank/requests/${reqAB?.id}`), "request");
    check(u.status === "Issued" && /Issued/.test(q.status), "bag Issued, request Issued", `${u.status} / ${q.status}`);
    r = await bb.post("/api/m/blood_bank/issues", { request: reqAB?.id, unit: bag?.id, issuedAt: new Date().toISOString(), crossMatch: "Compatible" });
    check(r.status === 422 || r.status === 409, "the same bag cannot be issued twice", `${r.status}`);
    r = await bb.del(`/api/m/blood_bank/issues/${issue?.id}`);
    check(r.ok, "issue deleted", r.error);
    u = must(await bb.get(`/api/m/blood_bank/units/${bag?.id}`), "bag");
    check(u.status === "Available", "deleting the issue returns the bag", u.status);
    r = await bb.get("/api/blood-bank/stock");
    check(r.ok, "stock by group × component", r.error);
  });

  /* ------------------------------------------------------------------ */
  await section("OT, ICU and operation register rules (uncommitted rules.ts)", async () => {
    let r = await sa.post("/api/m/ot/theatres", { name: `E2E OT-1 ${RUN}`, theatreType: "General", status: "Active" });
    const th1 = must(r, "theatre 1");
    const th2 = must(await sa.post("/api/m/ot/theatres", { name: `E2E OT-2 ${RUN}`, theatreType: "General", status: "Active" }), "theatre 2");
    r = await sa.post("/api/m/ot/theatres", { name: `E2E OT-1 ${RUN}`, theatreType: "General", status: "Active" });
    check(r.status === 409, "theatre names are unique", `${r.status}`);
    const p1 = await newPatient(sa, { tag: "OT1" });
    const p2 = await newPatient(sa, { tag: "OT2" });
    const day = daysFrom(3);
    const book = (extra) => sa.post("/api/m/ot/schedule", { patient: p1.id, theatre: th1.id, procedureName: "E2E Hernia repair", surgeon: docA, anesthetist: docB, surgeryDate: day, startTime: "09:00", durationMinutes: 120, priority: "Elective", status: "Scheduled", ...extra });
    r = await book({ anesthetist: docA });
    check(r.status === 422 && r.body?.error?.fields?.anesthetist, "surgeon cannot be their own anaesthetist", `${r.status}`);
    r = await book();
    check(r.status === 201, "booking 09:00–11:00 in OT-1", r.error);
    const b1 = r.data;
    r = await book({ patient: p2.id, surgeon: docC, anesthetist: undefined, startTime: "10:30", durationMinutes: 60 });
    check(r.status === 422 && r.body?.error?.fields?.startTime, "overlapping booking in the same theatre is refused", `${r.status} ${r.error}`);
    r = await book({ patient: p2.id, theatre: th2.id, surgeon: docA, anesthetist: undefined, startTime: "10:00", durationMinutes: 60 });
    check(r.status === 422 && r.body?.error?.fields?.surgeon, "the surgeon cannot be in two theatres at once", `${r.status} ${r.error}`);
    r = await book({ patient: p2.id, theatre: th2.id, surgeon: docC, anesthetist: docB, startTime: "10:00", durationMinutes: 60 });
    check(r.status === 422 && r.body?.error?.fields?.anesthetist, "the anaesthetist cannot be in two theatres at once", `${r.status} ${r.error}`);
    r = await book({ patient: p2.id, surgeon: docC, anesthetist: undefined, startTime: "11:00", durationMinutes: 30 });
    check(r.status === 201, "back-to-back booking (11:00, right after) is allowed", r.error);
    const b2 = r.data;
    r = await sa.patch(`/api/m/ot/schedule/${b2?.id}`, { startTime: "10:45" });
    check(r.status === 422, "moving a booking into an overlap is refused", `${r.status}`);
    r = await sa.patch(`/api/m/ot/schedule/${b2?.id}`, { notes: "E2E note only" });
    check(r.ok, "editing notes on a booking does not re-run slot checks", r.error);
    r = await sa.patch(`/api/m/ot/theatres/${th1.id}`, { status: "Inactive" });
    check(r.status === 422, "theatre with upcoming bookings cannot be deactivated", `${r.status} ${r.error}`);
    r = await sa.patch(`/api/m/ot/schedule/${b2?.id}`, { status: "Cancelled" });
    check(r.ok, "booking cancelled", r.error);
    r = await sa.patch(`/api/m/ot/theatres/${th2.id}`, { status: "Inactive" });
    check(r.ok, "theatre without bookings can be deactivated", r.error);
    r = await book({ patient: p2.id, theatre: th2.id, surgeon: docC, anesthetist: undefined, startTime: "14:00" });
    check(r.status === 422 && r.body?.error?.fields?.theatre, "inactive theatre cannot be booked", `${r.status} ${r.error}`);

    // Operation register follows the OT booking.
    r = await sa.post("/api/m/operations/cases", { patient: p2.id, schedule: b1.id, procedureName: "E2E Hernia repair", performedAt: new Date().toISOString(), surgeon: docA, status: "Planned" });
    check(r.status === 422 && r.body?.error?.fields?.schedule, "operation must reference a booking for the same patient", `${r.status} ${r.error}`);
    r = await sa.post("/api/m/operations/cases", { patient: p1.id, schedule: b1.id, procedureName: "E2E Hernia repair", performedAt: new Date().toISOString(), surgeon: docA, status: "In Progress" });
    check(r.status === 201, "operation started", r.error);
    const op = r.data;
    let b = must(await sa.get(`/api/m/ot/schedule/${b1.id}`), "booking");
    check(b.status === "In Progress", "booking moves to In Progress with the operation", b.status);
    r = await sa.patch(`/api/m/operations/cases/${op?.id}`, { status: "Completed", performedAt: new Date(Date.now() + 5 * 3600_000).toISOString() });
    check(r.status === 422, "a completed operation cannot be in the future", `${r.status}`);
    r = await sa.patch(`/api/m/operations/cases/${op?.id}`, { status: "Completed", findings: "E2E uneventful" });
    check(r.ok, "operation completed", r.error);
    b = must(await sa.get(`/api/m/ot/schedule/${b1.id}`), "booking");
    check(b.status === "Completed", "booking completed with the operation", b.status);

    // ICU beds follow admissions.
    const bed1 = must(await sa.post("/api/m/icu/beds", { unit: "Medical ICU", bedNumber: `E2E-M1-${RUN}`, bedType: "Ventilator", ratePerDay: 8000, status: "Available" }), "bed 1");
    const bed2 = must(await sa.post("/api/m/icu/beds", { unit: "Medical ICU", bedNumber: `E2E-M2-${RUN}`, bedType: "Standard", status: "Available" }), "bed 2");
    r = await sa.post("/api/m/icu/beds", { unit: "Medical ICU", bedNumber: `E2E-M1-${RUN}`, bedType: "Standard", status: "Available" });
    check(r.status === 409, "bed number unique within the unit", `${r.status}`);
    const admittedAt = new Date(Date.now() - 2 * 3600_000).toISOString();
    r = await sa.post("/api/m/icu/admissions", { patient: p1.id, bed: bed1.id, attendingDoctor: docA, admittedAt, diagnosis: "Post-op monitoring", status: "Admitted" });
    check(r.status === 201, "ICU admission", r.error);
    const ia = r.data;
    let bed = must(await sa.get(`/api/m/icu/beds/${bed1.id}`), "bed");
    check(bed.status === "Occupied", "bed becomes Occupied", bed.status);
    r = await sa.post("/api/m/icu/admissions", { patient: p2.id, bed: bed1.id, admittedAt, status: "Admitted" });
    check(r.status === 422 && r.body?.error?.fields?.bed, "an occupied bed cannot take a second patient", `${r.status} ${r.error}`);
    r = await sa.post("/api/m/icu/admissions", { patient: p1.id, bed: bed2.id, admittedAt, status: "Admitted" });
    check(r.status === 422 && r.body?.error?.fields?.patient, "a patient cannot be in two ICU beds", `${r.status} ${r.error}`);
    r = await sa.patch(`/api/m/icu/beds/${bed1.id}`, { status: "Maintenance" });
    check(r.status === 422, "an occupied bed cannot be put under maintenance", `${r.status} ${r.error}`);
    const nurse = (await sa.get("/api/m/hr/staff?staffCategory=Nurse&limit=1")).data?.[0];
    r = await sa.post("/api/m/icu/observations", { icuAdmission: ia?.id, recordedAt: new Date(Date.now() - 5 * 3600_000).toISOString(), nurse: nurse?.id, pulse: 80 });
    check(r.status === 422 && r.body?.error?.fields?.recordedAt, "observation before ICU admission is refused", `${r.status} ${r.error}`);
    r = await sa.post("/api/m/icu/observations", { icuAdmission: ia?.id, recordedAt: new Date().toISOString(), nurse: nurse?.id, pulse: 82, spo2: 97, bloodPressure: "118/76", gcs: 15 });
    check(r.status === 201, "observation recorded", r.error);
    r = await sa.patch(`/api/m/icu/admissions/${ia?.id}`, { bed: bed2.id });
    check(r.ok, "patient transferred to bed 2", r.error);
    bed = must(await sa.get(`/api/m/icu/beds/${bed1.id}`), "bed1");
    const bedB = must(await sa.get(`/api/m/icu/beds/${bed2.id}`), "bed2");
    check(bed.status === "Available" && bedB.status === "Occupied", "transfer frees the old bed and occupies the new", `${bed.status} / ${bedB.status}`);
    r = await sa.patch(`/api/m/icu/admissions/${ia?.id}`, { status: "Discharged" });
    const dis = r.data;
    check(r.ok && dis?.dischargedAt, "discharge stamps the discharge time", r.error ?? dis?.dischargedAt);
    const bedC = must(await sa.get(`/api/m/icu/beds/${bed2.id}`), "bed2");
    check(bedC.status === "Available", "discharge frees the bed", bedC.status);
    r = await sa.post("/api/m/icu/observations", { icuAdmission: ia?.id, recordedAt: new Date(Date.now() + 3600_000).toISOString(), pulse: 80 });
    check(r.status === 422, "observation after discharge is refused", `${r.status}`);
    r = await sa.patch(`/api/m/icu/beds/${bed1.id}`, { status: "Maintenance" });
    check(r.ok, "a free bed can go under maintenance", r.error);
    r = await sa.post("/api/m/icu/admissions", { patient: p2.id, bed: bed1.id, admittedAt, status: "Admitted" });
    check(r.status === 422, "a bed under maintenance cannot be used", `${r.status}`);
    r = await sa.del(`/api/patients/${p1.id}`);
    check(r.status === 409, "patient with OT/ICU records cannot be deleted", `${r.status}`);
  });

  /* ------------------------------------------------------------------ */
  await section("HR: attendance → leave → payroll (finalise locks the month) → pay", async () => {
    const hr = await login("hr");
    const staff = must(await hr.get("/api/m/hr/staff?limit=50&status=Active"), "staff");
    const s1 = staff.find((s) => s.staffCategory !== "Nurse" && s.staffCategory !== "Driver") ?? staff[0];
    const date = today();
    let r = await hr.post("/api/hr/attendance", { date, entries: [{ staff: s1.id, status: "Present", inTime: "09:40", outTime: "18:30" }] });
    check(r.ok, "attendance marked", r.error);
    r = await hr.get(`/api/hr/attendance?date=${date}`);
    const row = r.data?.rows?.find((x) => x.id === s1.id);
    check(row?.status === "Present", "register shows the mark", `${row?.status} late ${row?.lateMinutes}`);
    r = await hr.post("/api/hr/attendance", { date: daysFrom(2), entries: [{ staff: s1.id, status: "Present" }] });
    check(r.status === 422 || r.status === 409, "future attendance is refused", `${r.status} ${r.error}`);
    r = await hr.get(`/api/hr/leave-balances?year=${date.slice(0, 4)}`);
    check(r.ok, "leave balances", r.error);
    r = await hr.post("/api/m/hr/leaves", { staff: s1.id, leaveType: "Casual", fromDate: date, toDate: date, reason: "E2E", status: "Approved" });
    check(r.status === 422 || r.status === 409, "leave cannot be approved for a day already marked present", `${r.status} ${r.error}`);

    // The latest past month that has no paid payroll yet (so the suite can be re-run).
    const runs = (await hr.get("/api/hr/payroll?limit=50")).data ?? [];
    let month = lastMonth();
    for (let i = 0; i < 12 && runs.some((x) => x.month === month && x.status !== "Draft"); i++) {
      const d = new Date(`${month}-01T00:00:00Z`); d.setUTCMonth(d.getUTCMonth() - 1); month = d.toISOString().slice(0, 7);
    }
    r = await hr.post("/api/hr/payroll", { month: daysFrom(40).slice(0, 7) });
    check(r.status === 422 || r.status === 409, "payroll for a future month is refused", `${r.status} ${r.error}`);
    r = await hr.post("/api/hr/payroll", { month, unmarkedAsPresent: true });
    check(r.ok, `payroll ${month} prepared`, r.error);
    const run = r.data;
    if (!run?.id) return;
    const line = run.lines?.[0];
    const lineId = line?._id ?? line?.id;
    check(run.lines?.length > 0 && run.totals?.net > 0, "payroll has lines and a net total", `${run.lines?.length} lines, net ${run.totals?.net}`);
    const pfOk = run.lines.every((l) => !(l.pf > 0) || l.pf <= 1800.01);
    check(pfOk, "employee PF never exceeds 12% of the ₹15,000 ceiling", "");
    r = await hr.post(`/api/hr/payroll/${run.id}/action`, { action: "adjust", line: lineId, otherEarnings: 500 });
    check(r.status === 422, "an extra earning needs remarks", `${r.status}`);
    r = await hr.post(`/api/hr/payroll/${run.id}/action`, { action: "adjust", line: lineId, otherEarnings: 500, remarks: "E2E bonus" });
    check(r.ok, "adjustment saved", r.error);
    r = await hr.post(`/api/hr/payroll/${run.id}/action`, { action: "pay", paidOn: today() });
    check(r.status === 409, "cannot pay a draft", `${r.status}`);
    r = await hr.post(`/api/hr/payroll/${run.id}/action`, { action: "finalise" });
    check(r.ok && r.data.status === "Finalised", "finalised", r.error);
    r = await hr.post("/api/hr/attendance", { date: `${month}-10`, entries: [{ staff: s1.id, status: "Absent" }] });
    check(r.status === 409 || r.status === 422, "finalised month's attendance is locked", `${r.status} ${r.error}`);
    r = await hr.post(`/api/hr/payroll/${run.id}/action`, { action: "reopen", reason: "E2E correction" });
    check(r.ok && r.data.status === "Draft", "reopened", r.error);
    r = await hr.post(`/api/hr/payroll/${run.id}/action`, { action: "finalise" });
    r = await hr.post(`/api/hr/payroll/${run.id}/action`, { action: "pay", paidOn: today(), reference: `NEFT${RUN}` });
    check(r.ok && r.data.status === "Paid", "marked paid", r.error);
    r = await hr.del(`/api/hr/payroll/${run.id}`);
    check(r.status === 409 || r.status === 422, "paid payroll cannot be deleted", `${r.status}`);
    r = await hr.get("/api/hr/reports");
    check(r.ok, "HR reports", r.error);
  });

  /* ------------------------------------------------------------------ */
  await section("HR: face kiosk → enrol → recognise → punch", async () => {
    const hr = await login("hr");
    const anon = new Client("kiosk");
    // Stand-ins for face-api descriptors: one "face" is a random vector, its samples small variations of it.
    const face = () => Array.from({ length: 128 }, () => Math.random() * 0.2 - 0.1);
    const near = (v, d = 0.015) => v.map((x) => x + (Math.random() * 2 - 1) * d);
    const staff = must(await hr.get("/api/m/hr/staff?limit=50&status=Active"), "staff");
    const person = staff[staff.length - 1];
    const k = must(await hr.post("/api/hr/biometric/kiosks", { name: `E2E kiosk ${RUN}`, location: "Gate" }), "kiosk");
    check(/^[A-Za-z0-9_-]{20,}$/.test(k.token ?? ""), "kiosk gets an unguessable link token", k.token);
    let r = await anon.get(`/api/public/kiosk/${k.token}`);
    check(r.ok && r.data.name === k.name, "kiosk link opens without signing in", r.error);
    r = await anon.get("/api/public/kiosk/not-a-real-kiosk-token-0000");
    check(r.status === 404, "unknown kiosk link is 404", `${r.status}`);
    r = await anon.get("/api/hr/biometric/faces");
    check(r.status === 401, "enrolment API needs a session", `${r.status}`);

    const base = face();
    r = await hr.post("/api/hr/biometric/faces", { staffId: person.id, descriptors: [near(base), near(base)] });
    check(r.status === 422, "enrolment needs at least 3 samples", `${r.status}`);
    r = await hr.post("/api/hr/biometric/faces", { staffId: person.id, descriptors: [near(base), near(base), face()] });
    check(r.status === 422, "samples of different faces are refused", `${r.status}`);
    r = await hr.post("/api/hr/biometric/faces", { staffId: person.id, descriptors: [near(base), near(base), near(base)] });
    check(r.ok && r.data.samples === 3, "face enrolled", r.error);
    const other = staff.find((s) => s.id !== person.id);
    if (other) {
      r = await hr.post("/api/hr/biometric/faces", { staffId: other.id, descriptors: [near(base), near(base), near(base)] });
      check(r.status === 422 && /already enrolled/.test(r.error), "the same face cannot be enrolled for a second employee", `${r.status} ${r.error}`);
    }

    r = await anon.post(`/api/public/kiosk/${k.token}`, { descriptor: near(base, 0.02) });
    check(r.ok && r.data.matched && r.data.staffName === person.fullName, "kiosk recognises the enrolled employee and records a punch", JSON.stringify(r.data ?? r.error));
    const time = r.data?.time;
    r = await anon.post(`/api/public/kiosk/${k.token}`, { descriptor: near(base, 0.02) });
    check(r.ok && r.data.matched && r.data.inserted === false && r.data.time === time, "standing there again within a minute does not add a second punch", JSON.stringify(r.data ?? r.error));
    r = await anon.post(`/api/public/kiosk/${k.token}`, { descriptor: face() });
    check(r.ok && r.data.matched === false, "an unknown face is not matched", JSON.stringify(r.data ?? r.error));
    r = await anon.post(`/api/public/kiosk/${k.token}`, { descriptor: [1, 2, 3] });
    check(r.status === 400, "malformed face data is refused", `${r.status}`);
    // Kiosk punches are stamped in local wall-clock time (India unless BIOMETRIC_TIMEZONE says otherwise).
    const localDay = new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
    r = await hr.get(`/api/hr/biometric/punches?date=${localDay}&search=${encodeURIComponent(person.fullName)}`);
    check(r.ok && r.data.some((p) => p.source === "Kiosk" && p.device === k.name), "the kiosk punch is in the punch log", r.error);

    r = await hr.post("/api/hr/biometric/kiosks", { id: k.id, name: k.name, newLink: true });
    check(r.ok && r.data.token !== k.token, "a new link can be issued", r.error);
    r = await anon.get(`/api/public/kiosk/${k.token}`);
    check(r.status === 404, "the old link stops working", `${r.status}`);
    r = await hr.post("/api/hr/biometric/kiosks", { id: k.id, name: k.name, status: "Disabled" });
    const disabled = await anon.get(`/api/public/kiosk/${r.data?.token}`);
    check(disabled.status === 403, "a disabled kiosk is refused", `${disabled.status}`);
    r = await hr.del(`/api/hr/biometric/faces?staffId=${person.id}`);
    check(r.ok, "enrolled face removed", r.error);
  });

  /* ------------------------------------------------------------------ */
  await section("Inventory: stock entry → department issue → write-off", async () => {
    const inv = await login("inventory");
    const store = (await inv.get("/api/m/inventory/stores?limit=20")).data.find((s) => s.storeType === "Main Store") ?? (await first(inv, "/api/m/inventory/stores?limit=1"));
    const item = (await inv.get("/api/m/inventory/items?limit=50")).data.find((i) => i.status !== "Inactive");
    const qtyOf = async () => ((await inv.get(`/api/inventory/stock?search=${encodeURIComponent(item.name.slice(0, 20))}`)).data?.rows ?? []).find((x) => x.id === item.id)?.qty ?? 0;
    const before = await qtyOf();
    let r = await inv.post("/api/inventory/docs", { type: "opening", store: store.id, reason: "Opening balance", lines: [{ item: item.id, batchNo: `INV${RUN}`, expiryDate: daysFrom(400), qty: 20, rate: 10, mrp: 15 }] });
    check(r.status === 201 && r.data.status === "Posted", "stock entry posted", r.error);
    check((await qtyOf()) === before + 20, "stock +20", `${before} → ${await qtyOf()}`);
    r = await inv.post("/api/inventory/docs", { type: "issue", store: store.id, department: "ICU", lines: [{ item: item.id, qty: 100000 }] });
    check(r.status === 422, "cannot issue more than in stock", `${r.status}`);
    r = await inv.post("/api/inventory/docs", { type: "issue", store: store.id, department: "ICU", lines: [{ item: item.id, qty: 5 }] });
    check(r.status === 201, "issued 5 to ICU", r.error);
    check((await qtyOf()) === before + 15, "stock −5", `${await qtyOf()}`);
    const batch = (await inv.get(`/api/m/inventory/batches?item=${item.id}&limit=50`)).data?.find((b) => b.batchNo === `INV${RUN}`);
    r = await inv.post("/api/inventory/docs", { type: "write_off", store: store.id, reason: "Damaged / broken", lines: [{ item: item.id, batch: batch?.id, qty: 2 }] });
    check(r.status === 201, "write-off 2", r.error);
    check((await qtyOf()) === before + 13, "stock −2", `${await qtyOf()}`);
    r = await inv.get("/api/inventory/reorder");
    check(r.ok, "reorder alerts", r.error);
    r = await inv.get(`/api/inventory/reports/ledger?item=${item.id}`);
    check(r.ok, "item ledger", r.error);
  });

  /* ------------------------------------------------------------------ */
  await section("Accounts: auto-posting → balanced books → manual voucher", async () => {
    const ac = await login("accounts");
    let r = await ac.post("/api/accounts/post", {});
    check(r.ok, "post vouchers from all modules", r.error);
    r = await ac.get(`/api/accounts/reports/trial?from=${daysFrom(-365)}&to=${today()}`);
    check(r.ok && Math.abs(r.data.totals.dr - r.data.totals.cr) < 0.01 && Math.abs(r.data.difference) < 0.01, "trial balance: Dr = Cr", r.ok ? `Dr ${r.data.totals.dr} Cr ${r.data.totals.cr} diff ${r.data.difference}` : r.error);
    r = await ac.get("/api/accounts/reports/bs");
    check(r.ok, "balance sheet", r.error);
    const settings = must(await ac.get("/api/accounts/settings"), "settings");
    const cash = settings.modeLedgers.Cash;
    const bank = settings.modeLedgers["Bank Transfer"];
    r = await ac.post("/api/accounts/vouchers", { type: "Contra", date: today(), narration: "E2E deposit", entries: [{ ledger: bank, dr: 100 }, { ledger: cash, cr: 90 }] });
    check(r.status === 422, "unbalanced voucher refused", `${r.status}`);
    r = await ac.post("/api/accounts/vouchers", { type: "Contra", date: today(), narration: "E2E deposit", entries: [{ ledger: bank, dr: 100 }, { ledger: cash, cr: 100 }] });
    check(r.status === 201, "balanced contra voucher", r.error);
    const v = r.data;
    r = await ac.post(`/api/accounts/vouchers/${v?.id}/cancel`, { reason: "E2E" });
    check(r.ok, "manual voucher cancelled", r.error);
    const auto = (await ac.get("/api/accounts/vouchers?origin=auto&limit=1")).data?.[0];
    if (auto) {
      r = await ac.post(`/api/accounts/vouchers/${auto.id}/cancel`, { reason: "E2E" });
      check(r.status === 409 || r.status === 422 || r.status === 403, "automatic vouchers cannot be cancelled by hand", `${r.status}`);
    }
    r = await ac.post("/api/accounts/post", { full: true });
    check(r.ok, "full rebuild of automatic vouchers", r.error);
    r = await ac.get(`/api/accounts/reports/trial?from=${daysFrom(-365)}&to=${today()}`);
    check(r.ok && Math.abs(r.data.difference) < 0.01, "still balanced after rebuild", `${r.data?.difference}`);
  });

  /* ------------------------------------------------------------------ */
  await section("Online payments, AI, audit trail and input hardening", async () => {
    let r = await sa.get("/api/payments/razorpay/config");
    check(r.ok, "payment config", r.error);
    const order = (await sa.get("/api/laboratory/orders?paymentStatus=Unpaid&limit=1")).data?.[0];
    r = await sa.post("/api/payments/razorpay/orders", { kind: "lab_order", id: order?.id, amount: 1 });
    check(r.status >= 400 && r.status < 500, "no Razorpay account → clean 4xx, not a crash", `${r.status} ${r.error}`);
    r = await sa.post("/api/payments/razorpay/verify", { txnId: "x", razorpay_order_id: "x", razorpay_payment_id: "x", razorpay_signature: "x" });
    check(r.status >= 400 && r.status < 500, "forged checkout signature refused", `${r.status}`);

    r = await sa.get("/api/ai");
    check(r.ok, "AI status", JSON.stringify(r.data ?? r.error).slice(0, 100));
    if (r.data?.available ?? r.data?.enabled ?? r.data?.configured) {
      const t = Date.now();
      r = await sa.post("/api/ai", { prompt: "Reply with exactly the word OK." });
      check(r.ok && /ok/i.test(JSON.stringify(r.data)), "AI answers a trivial prompt", r.ok ? `${Date.now() - t} ms` : `${r.status} ${r.error}`);
    }
    r = await sa.get("/api/assistant");
    check(r.ok, "assistant status", r.error);

    r = await sa.get("/api/activity?limit=100");
    const more = await sa.get("/api/activity?limit=100&page=2");
    if (more.ok) r.data = [...(r.data ?? []), ...(more.data ?? [])];
    const acts = r.data ?? [];
    const mods = new Set(acts.map((a) => a.module));
    check(r.ok && acts.length > 50, "activity log is filling up", `${acts.length} entries`);
    for (const m of ["pharmacy", "laboratory", "billing", "insurance", "ambulance", "hr"]) check(mods.has(m), `activity log has ${m} actions`, "");
    r = await sa.get("/api/monitoring");
    check(r.ok, "monitoring dashboard data", r.error);

    const anon = new Client();
    r = await anon.post("/api/auth/login", { email: { $ne: null }, password: { $ne: null } });
    check(r.status === 422, "NoSQL operator injection in login is rejected", `${r.status}`);
    r = await sa.req("POST", "/api/patients", undefined, { headers: { "content-type": "application/json" } });
    check(r.status === 400 || r.status === 422, "empty JSON body → 4xx", `${r.status}`);
    const res = await fetch(`${APP}/api/patients`, { method: "POST", headers: { "content-type": "application/json", cookie: sa.cookie }, body: "{not json" });
    check(res.status === 400 || res.status === 422, "malformed JSON → 4xx", `${res.status}`);
    r = await sa.get(`/api/patients?search[$ne]=x&page=-5&limit=100000`);
    check(r.ok && (r.body?.pagination?.limit ?? 0) <= 100, "odd paging and bracketed params are clamped", `${r.status} limit ${r.body?.pagination?.limit}`);
    r = await sa.patch(`/api/m/opd_ipd/visits/${ctx.journey?.visit?.id}`, { patient: { $gt: "" } });
    check(r.status === 422, "object in a ref field rejected", `${r.status}`);
    const xss = `<img src=x onerror=alert(1)>${RUN}`;
    r = await sa.post("/api/m/opd_ipd/visits", { patient: ctx.journey?.patient?.id, visitDate: today(), department: "General Medicine", complaint: xss });
    if (r.ok) {
      const page = await sa.get(`/patients/${ctx.journey.patient.id}`, { raw: true });
      check(!page.text.includes(xss), "stored HTML is escaped when rendered", page.text.includes(xss) ? "raw tag found in page" : "");
      await sa.del(`/api/m/opd_ipd/visits/${r.data.id}`);
    }
    r = await anon.get("/api/v3/hip/patient/care-context/discover", { raw: true });
    r = await anon.post("/api/v3/hip/patient/care-context/discover", { foo: 1 });
    check([400, 401, 403, 503].includes(r.status), "unsigned ABDM callbacks are refused (503 while ABDM is switched off)", `${r.status} ${r.error}`);
  });

  /* ------------------------------------------------------------------ */
  await section("Billing day close blocks receipts until reopened", async () => {
    const bl = await login("billing");
    let r = await sa.get(`/api/billing/closing?date=${today()}`);
    check(r.ok, "day closing summary", r.error);
    r = await sa.post("/api/billing/closing", { date: today(), notes: "E2E close" });
    check(r.status === 409 || r.status === 422, "the day cannot close while shifts are open", `${r.status} ${r.error}`);
    const open = must(await sa.get("/api/billing/shifts?status=Open&limit=50"), "open shifts");
    for (const sh of open) {
      let c = await sa.post(`/api/billing/shifts/${sh.id}/close`, { countedCash: sh.expectedCash ?? 0, notes: "E2E close for day end" });
      if (!c.ok) c = await bl.post(`/api/billing/shifts/${sh.id}/close`, { countedCash: sh.expectedCash ?? 0, notes: "E2E close for day end" });
      check(c.ok, `shift ${sh.code} closed`, c.error);
    }
    r = await sa.post("/api/billing/closing", { date: today(), notes: "E2E close" });
    if (!check(r.ok, "day closed", r.error)) return;
    if (!(await bl.get("/api/billing/shifts/current")).data?.id) await bl.post("/api/billing/shifts", { counter: "E2E", openingCash: 0 });
    const p = await newPatient(sa, { tag: "DayClose" });
    const svc = must(await bl.get("/api/billing/catalog"), "catalog").services.find((s) => s.rate > 0);
    r = await bl.post("/api/billing/bills", { patient: p.id, billType: "OPD", lines: [{ kind: "service", service: svc.id }], finalize: true, payment: { kind: "Payment", splits: [{ mode: "Cash", amount: svc.rate }] } });
    check(r.status === 409, "no receipts after the day is closed", `${r.status} ${r.error}`);
    r = await bl.post("/api/billing/closing/reopen", { date: today(), reason: "E2E" });
    check(r.status === 403, "only the super admin can reopen the day", `${r.status}`);
    r = await sa.post("/api/billing/closing/reopen", { date: today(), reason: "E2E reopen" });
    check(r.ok, "super admin reopens the day", r.error);
    await bl.post("/api/billing/shifts", { counter: "E2E", openingCash: 0 });
    r = await bl.post("/api/billing/bills", { patient: p.id, billType: "OPD", lines: [{ kind: "service", service: svc.id }], finalize: true, payment: { kind: "Payment", splits: [{ mode: "Cash", amount: svc.rate }] } });
    check(r.status === 201, "receipts work again", r.error);
  });
}
