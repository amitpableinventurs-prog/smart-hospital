"use client";

import { CreditCard, RefreshCw } from "lucide-react";
import { useState } from "react";
import { ApiClientError, api } from "@/lib/client";
import { formatDateTime, formatMoney } from "@/lib/format";
import { useApiQuery } from "@/lib/useApi";
import { Alert, Badge, Button, Field, Modal, cx, errorRing, inputClass, statusTone } from "../ui";

export type PayTargetKind = "lab_order" | "pharmacy_sale" | "ambulance_trip";

export type GatewayProviderKey = "razorpay" | "cashfree";
const PROVIDER_LABEL: Record<GatewayProviderKey, string> = { razorpay: "Razorpay", cashfree: "Cashfree" };
export const providerLabel = (p?: GatewayProviderKey | null) => PROVIDER_LABEL[p ?? "razorpay"] ?? "Razorpay";

export interface GatewayConfig {
  enabled: boolean;
  provider: GatewayProviderKey | null;
  source: "hospital" | "user" | null;
  label: string | null;
  keyId: string | null;
  mode: "test" | "live" | null;
}

export interface GatewayTxn {
  id: string;
  provider?: GatewayProviderKey;
  account: string;
  accountScope: "hospital" | "user" | null;
  keyId: string | null;
  mode: "test" | "live" | null;
  target: { kind: PayTargetKind; label: string; id: string; code: string; href: string | null };
  module: string | null;
  payerName: string | null;
  amount: number;
  orderId: string;
  paymentId: string | null;
  method: string | null;
  status: "Created" | "Applying" | "Applied" | "Unapplied" | "Failed";
  error: string | null;
  createdByName: string | null;
  createdAt: string | null;
  appliedAt: string | null;
}

export const TXN_STATUS_LABEL: Record<GatewayTxn["status"], string> = {
  Created: "Not completed",
  Applying: "Recording…",
  Applied: "Paid",
  Unapplied: "Paid · not recorded",
  Failed: "Failed",
};

/** Whether the signed-in user can collect online, and into which account. */
export function useGateway() {
  return useApiQuery<GatewayConfig>("/api/payments/razorpay/config").data;
}

/* ======================= checkout ======================= */

interface CheckoutOrder {
  provider: "razorpay";
  txnId: string;
  keyId: string;
  orderId: string;
  amount: number;
  currency: string;
  name: string;
  description: string;
  prefill: { name: string; contact: string };
}
interface CashfreeOrder {
  provider: "cashfree";
  txnId: string;
  orderId: string;
  paymentSessionId: string;
  environment: "sandbox" | "production";
}
interface CashfreeResult {
  error?: { message?: string; code?: string };
  paymentDetails?: { paymentMessage?: string };
}
interface CashfreeInstance {
  checkout(options: { paymentSessionId: string; redirectTarget: "_modal" | "_self" | "_blank" }): Promise<CashfreeResult>;
}
interface CheckoutResponse {
  razorpay_order_id: string;
  razorpay_payment_id: string;
  razorpay_signature: string;
}
interface RazorpayInstance {
  open(): void;
  on(event: string, cb: (r: unknown) => void): void;
}
declare global {
  interface Window {
    Razorpay?: new (options: Record<string, unknown>) => RazorpayInstance;
    Cashfree?: (options: { mode: "sandbox" | "production" }) => CashfreeInstance;
  }
}

export class CheckoutClosed extends Error {
  constructor() {
    super("Payment window closed — nothing was charged.");
  }
}

const loaders = new Map<string, Promise<void>>();
function loadScript(src: string, name: string, ready: () => boolean) {
  if (ready()) return Promise.resolve();
  let p = loaders.get(src);
  if (!p) {
    p = new Promise<void>((resolve, reject) => {
      const s = document.createElement("script");
      s.src = src;
      s.async = true;
      s.onload = () => resolve();
      s.onerror = () => {
        loaders.delete(src);
        s.remove();
        reject(new Error(`Could not load ${name} checkout. Check the internet connection.`));
      };
      document.body.appendChild(s);
    });
    loaders.set(src, p);
  }
  return p;
}

export function loadCheckout() {
  return loadScript("https://checkout.razorpay.com/v1/checkout.js", "Razorpay", () => !!window.Razorpay);
}

/**
 * Cashfree: open the checkout modal from the order's payment session, then have the server ask
 * Cashfree whether the order was paid (the browser's result is not trusted) and record it.
 */
async function payWithCashfree(o: CashfreeOrder): Promise<GatewayTxn> {
  await loadScript("https://sdk.cashfree.com/js/v3/cashfree.js", "Cashfree", () => !!window.Cashfree);
  const result = await window.Cashfree!({ mode: o.environment }).checkout({ paymentSessionId: o.paymentSessionId, redirectTarget: "_modal" });
  const { data } = await api<GatewayTxn>("/api/payments/razorpay/verify", { method: "POST", body: { txnId: o.txnId } });
  if (data.status === "Applied") return data;
  if (data.status === "Unapplied") throw new Error(data.error ?? "The payment was received but could not be recorded on the bill.");
  if (data.status === "Failed") throw new Error(`Cashfree reports this payment failed${data.error ? `: ${data.error}` : ""}.`);
  if (result?.error) throw new CheckoutClosed();
  throw new Error("Cashfree has not confirmed the payment yet. Use Check below in a moment.");
}

/** Raise an order, open the gateway's checkout, and have the server verify and record the payment. */
async function payOnline(kind: PayTargetKind, id: string, amount: number, phone: string): Promise<GatewayTxn> {
  const { data: order } = await api<CheckoutOrder | CashfreeOrder>("/api/payments/razorpay/orders", { method: "POST", body: { kind, id, amount, ...(phone ? { phone } : {}) } });
  if (order.provider === "cashfree") return payWithCashfree(order);
  const o = order;
  await loadCheckout();
  const response = await new Promise<CheckoutResponse>((resolve, reject) => {
    const rz = new window.Razorpay!({
      key: o.keyId,
      amount: o.amount,
      currency: o.currency,
      order_id: o.orderId,
      name: o.name,
      description: o.description,
      prefill: o.prefill,
      theme: { color: "#16759a" },
      handler: resolve,
      modal: { ondismiss: () => reject(new CheckoutClosed()), confirm_close: true },
    });
    rz.open();
  });
  const { data } = await api<GatewayTxn>("/api/payments/razorpay/verify", { method: "POST", body: { txnId: o.txnId, ...response } });
  return data;
}

/* ======================= UI ======================= */

export function GatewayBadge({ mode }: { mode: "test" | "live" | null }) {
  if (!mode) return null;
  return <Badge tone={mode === "live" ? "green" : "amber"}>{mode === "live" ? "Live" : "Test mode"}</Badge>;
}

/** "Pay online" button for a payable record; hidden when no gateway account applies to this login. */
export function PayOnlineButton({ kind, id, due, onPaid, className }: { kind: PayTargetKind; id: string; due: number; onPaid: () => void; className?: string }) {
  const gateway = useGateway();
  const [open, setOpen] = useState(false);
  if (!gateway?.enabled || !(due > 0)) return null;
  return (
    <>
      <Button variant="secondary" className={className} onClick={() => setOpen(true)}><CreditCard className="size-4" /> Pay online</Button>
      {open && <OnlinePaymentModal kind={kind} id={id} due={due} gateway={gateway} onClose={() => setOpen(false)} onPaid={() => { setOpen(false); onPaid(); }} />}
    </>
  );
}

function OnlinePaymentModal({ kind, id, due, gateway, onClose, onPaid }: { kind: PayTargetKind; id: string; due: number; gateway: GatewayConfig; onClose: () => void; onPaid: () => void }) {
  const [amount, setAmount] = useState(String(due));
  const [phone, setPhone] = useState("");
  const [phoneError, setPhoneError] = useState<string | null>(null);
  const name = providerLabel(gateway.provider);
  const isCashfree = gateway.provider === "cashfree";
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const history = useApiQuery<GatewayTxn[]>(`/api/payments/razorpay/transactions?kind=${kind}&id=${id}&limit=5`);

  async function pay() {
    setError(null);
    setNotice(null);
    const value = Number(amount);
    if (!(value >= 1 && value <= due)) return setError(`Enter an amount between 1 and ${due}`);
    const digits = phone.replace(/\D/g, "");
    if (isCashfree && digits && digits.slice(-10).length !== 10) return setPhoneError("Enter a 10-digit mobile number");
    setPhoneError(null);
    setBusy("pay");
    try {
      await payOnline(kind, id, value, digits);
      onPaid();
    } catch (e) {
      if (e instanceof CheckoutClosed) setNotice(e.message);
      else if (e instanceof ApiClientError && e.fields?.phone) setPhoneError(e.fields.phone);
      else setError(e instanceof ApiClientError && e.fields ? Object.values(e.fields)[0] : (e as Error).message);
      history.reload();
    } finally {
      setBusy(null);
    }
  }

  async function sync(txn: GatewayTxn) {
    setError(null);
    setNotice(null);
    setBusy(txn.id);
    try {
      const { data } = await api<GatewayTxn>(`/api/payments/razorpay/transactions/${txn.id}/sync`, { method: "POST" });
      if (data.status === "Applied") return onPaid();
      setNotice(data.status === "Failed" ? `${providerLabel(txn.provider)} reports this payment failed${data.error ? `: ${data.error}` : ""}.` : `${providerLabel(txn.provider)} has no completed payment for this order yet.`);
      history.reload();
    } catch (e) {
      setError((e as Error).message);
      history.reload();
    } finally {
      setBusy(null);
    }
  }

  const pending = (history.data ?? []).filter((t) => t.status !== "Applied");
  return (
    <Modal open onClose={onClose} size="md" title={`Collect online with ${name}`} description={`Balance due ${formatMoney(due)}`}
      footer={<><Button variant="secondary" onClick={onClose} disabled={busy === "pay"}>Close</Button><Button loading={busy === "pay"} onClick={pay}><CreditCard className="size-4" /> Open {name} checkout</Button></>}>
      <div className="space-y-4">
        {error && <Alert>{error}</Alert>}
        {notice && <Alert tone="amber">{notice}</Alert>}
        <div className="flex flex-wrap items-center gap-2 rounded-lg bg-slate-50 px-3 py-2 text-sm text-slate-600">
          Collected into <strong className="text-slate-900">{gateway.label}</strong>
          <span className="font-mono text-xs text-slate-500">{gateway.keyId}</span>
          <GatewayBadge mode={gateway.mode} />
        </div>
        <Field label="Amount" htmlFor="rzp-amount" required hint={`The patient pays by UPI, card or net banking in the ${name} window. The payment is recorded automatically once ${name} confirms it.`}>
          <input id="rzp-amount" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value.replace(/[^0-9.]/g, ""))} className={inputClass} />
        </Field>
        {isCashfree && (
          <Field label="Patient mobile" htmlFor="cf-phone" error={phoneError ?? undefined} hint="Cashfree needs a mobile number. Leave blank to use the one on the patient's record.">
            <input id="cf-phone" type="tel" inputMode="numeric" maxLength={14} value={phone} onChange={(e) => { setPhone(e.target.value.replace(/[^0-9+ ]/g, "")); setPhoneError(null); }} className={cx(inputClass, errorRing(phoneError ?? undefined))} />
          </Field>
        )}
        {pending.length > 0 && (
          <div>
            <p className="mb-1.5 text-xs font-medium text-slate-500">Earlier online attempts</p>
            <ul className="divide-y divide-slate-100 rounded-lg ring-1 ring-slate-200">
              {pending.map((t) => (
                <li key={t.id} className="flex items-center gap-3 px-3 py-2 text-sm">
                  <div className="min-w-0 flex-1">
                    <p className="text-slate-800">{formatMoney(t.amount)} <Badge tone={t.status === "Unapplied" ? "red" : statusTone(TXN_STATUS_LABEL[t.status])}>{TXN_STATUS_LABEL[t.status]}</Badge></p>
                    <p className="truncate text-xs text-slate-500">{formatDateTime(t.createdAt)} · {t.createdByName}{t.error ? ` · ${t.error}` : ""}</p>
                  </div>
                  <Button variant="secondary" loading={busy === t.id} disabled={!!busy && busy !== t.id} onClick={() => sync(t)} title={`Ask ${providerLabel(t.provider)} whether this order was paid`}>
                    <RefreshCw className="size-3.5" /> Check
                  </Button>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </Modal>
  );
}
