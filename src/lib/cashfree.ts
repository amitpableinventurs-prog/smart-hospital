import "server-only";
import { ApiError } from "./api";

/**
 * Cashfree Payment Gateway REST (PG API, version 2023-08-01).
 * Test keys (App ID "TEST…", secret "cfsk_ma_test_…") use the sandbox; live keys the production API.
 * Checkout runs in the browser with the Cashfree JS SDK from a payment_session_id; the server
 * then asks Cashfree for the order's payments, so nothing from the browser is trusted.
 */

const API_VERSION = "2023-08-01";
export const CASHFREE_APP_ID_RE = /^[A-Za-z0-9]{10,80}$/;
export const CASHFREE_SECRET_RE = /^[A-Za-z0-9_]{20,160}$/;

export interface CashfreeCredentials {
  keyId: string;
  secret: string;
}

export function cashfreeMode(appId: string, secret?: string): "test" | "live" {
  return appId.startsWith("TEST") || /_test_/.test(secret ?? "") ? "test" : "live";
}

function base(cred: CashfreeCredentials) {
  return cashfreeMode(cred.keyId, cred.secret) === "test" ? "https://sandbox.cashfree.com/pg" : "https://api.cashfree.com/pg";
}

export async function cashfree<T>(cred: CashfreeCredentials, method: "GET" | "POST", path: string, body?: unknown, opts: { allow404?: boolean } = {}): Promise<T | null> {
  let res: Response;
  try {
    res = await fetch(base(cred) + path, {
      method,
      headers: {
        "x-client-id": cred.keyId,
        "x-client-secret": cred.secret,
        "x-api-version": API_VERSION,
        Accept: "application/json",
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15_000),
      cache: "no-store",
    });
  } catch {
    throw new ApiError(502, "Could not reach Cashfree. Check the internet connection and try again.");
  }
  const json = (await res.json().catch(() => null)) as { message?: string; code?: string } | null;
  if (res.status === 401 || res.status === 403) throw new ApiError(502, "Cashfree rejected the App ID / Secret Key. Update the Cashfree settings.");
  if (res.status === 404 && opts.allow404) return null;
  if (!res.ok) throw new ApiError(502, `Cashfree: ${json?.message ?? `request failed (${res.status})`}`);
  return json as T;
}

/** Checks a key pair: a made-up order is "not found" (404) with good keys, 401 with bad ones. */
export async function verifyCashfreeKeys(cred: CashfreeCredentials) {
  await cashfree(cred, "GET", `/orders/keycheck_${Date.now()}`, undefined, { allow404: true });
}

export interface CfOrder {
  cf_order_id: string | number;
  order_id: string;
  order_amount: number;
  order_currency: string;
  order_status: "ACTIVE" | "PAID" | "EXPIRED" | "TERMINATED" | "TERMINATION_REQUESTED";
  payment_session_id: string;
}

export interface CfPayment {
  cf_payment_id: string | number;
  order_id: string;
  payment_amount: number;
  payment_status: "SUCCESS" | "NOT_ATTEMPTED" | "FAILED" | "USER_DROPPED" | "VOID" | "CANCELLED" | "PENDING";
  payment_group?: string;
  payment_message?: string;
}

export function createCashfreeOrder(cred: CashfreeCredentials, o: { orderId: string; amount: number; customer: { id: string; name?: string; phone: string }; note: string }) {
  return cashfree<CfOrder>(cred, "POST", "/orders", {
    order_id: o.orderId,
    order_amount: o.amount,
    order_currency: "INR",
    customer_details: { customer_id: o.customer.id, customer_name: o.customer.name || undefined, customer_phone: o.customer.phone },
    order_note: o.note.slice(0, 200),
  }) as Promise<CfOrder>;
}

export async function cashfreePayments(cred: CashfreeCredentials, orderId: string) {
  return ((await cashfree<CfPayment[]>(cred, "GET", `/orders/${encodeURIComponent(orderId)}/payments`)) ?? []) as CfPayment[];
}
