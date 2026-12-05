import "server-only";
import { Schema, type InferSchemaType, type Model } from "mongoose";
import { defineModel } from "./define";

/**
 * Payment gateway accounts (Razorpay or Cashfree). Per provider, one hospital-wide account
 * (scope "hospital", no user) plus at most one per admin (scope "user"); of one owner's
 * accounts only one is switched on at a time. Online payments an admin collects go to their
 * own account, falling back to the hospital account when it is shared.
 * keyId is the Razorpay Key ID or the Cashfree App ID. The secret is stored AES-GCM
 * encrypted (see lib/razorpay.ts) and never leaves the server.
 */
export const GATEWAY_PROVIDERS = ["razorpay", "cashfree"] as const;
export type GatewayProvider = (typeof GATEWAY_PROVIDERS)[number];

const GatewayAccountSchema = new Schema(
  {
    scope: { type: String, enum: ["hospital", "user"], required: true },
    user: { type: Schema.Types.ObjectId, ref: "User" },
    provider: { type: String, enum: GATEWAY_PROVIDERS, default: "razorpay" },
    keyId: { type: String, required: true },
    secretEnc: { type: String, required: true, select: false },
    secretLast4: String,
    mode: { type: String, enum: ["test", "live"], required: true },
    /** Shown as the business name in the checkout. */
    displayName: { type: String, trim: true, maxlength: 80 },
    enabled: { type: Boolean, default: true },
    /** Hospital account only: admins without their own account may collect into it. */
    shared: { type: Boolean, default: true },
    verifiedAt: Date,
    updatedByName: String,
  },
  { timestamps: true, collection: "payment_gateway_accounts" }
);
// Replaces the older { scope, user } unique index (one Razorpay account per owner); see ensureGatewayIndexes().
GatewayAccountSchema.index({ scope: 1, user: 1, provider: 1 }, { unique: true, name: "scope_user_provider" });

export const GATEWAY_TXN_STATUSES = ["Created", "Applying", "Applied", "Unapplied", "Failed"] as const;
export const PAY_TARGETS = ["lab_order", "pharmacy_sale", "ambulance_trip"] as const;
export type PayTargetKind = (typeof PAY_TARGETS)[number];

/** One gateway order (Razorpay or Cashfree) raised against a hospital record, and what became of it. */
const GatewayTxnSchema = new Schema(
  {
    provider: { type: String, enum: GATEWAY_PROVIDERS, default: "razorpay" },
    account: { type: Schema.Types.ObjectId, ref: "GatewayAccount", required: true },
    accountScope: { type: String, enum: ["hospital", "user"] },
    accountLabel: String,
    keyId: String,
    mode: { type: String, enum: ["test", "live"] },
    targetKind: { type: String, enum: PAY_TARGETS, required: true },
    targetId: { type: Schema.Types.ObjectId, required: true },
    targetCode: String,
    module: String,
    payerName: String,
    amount: { type: Number, required: true },
    currency: { type: String, default: "INR" },
    orderId: { type: String, required: true, unique: true },
    paymentId: String,
    method: String,
    status: { type: String, enum: GATEWAY_TXN_STATUSES, default: "Created" },
    error: String,
    appliedAt: Date,
    createdBy: { type: Schema.Types.ObjectId, ref: "User" },
    createdByName: String,
  },
  { timestamps: true, collection: "payment_gateway_transactions" }
);
GatewayTxnSchema.index({ targetKind: 1, targetId: 1, createdAt: -1 });
GatewayTxnSchema.index({ account: 1, createdAt: -1 });
GatewayTxnSchema.index({ createdBy: 1, createdAt: -1 });

export const GatewayAccount = defineModel("GatewayAccount", GatewayAccountSchema) as Model<InferSchemaType<typeof GatewayAccountSchema>>;
export const GatewayTxn = defineModel("GatewayTxn", GatewayTxnSchema) as Model<InferSchemaType<typeof GatewayTxnSchema>>;

/**
 * One-off: installs before Cashfree allowed one account per owner; their unique { scope, user }
 * index would refuse a Cashfree account next to a Razorpay one. Drops it and builds the new one.
 */
let indexesChecked = false;
export async function ensureGatewayIndexes() {
  if (indexesChecked) return;
  const indexes = await GatewayAccount.collection.indexes().catch(() => []);
  if (indexes.some((i) => i.name === "scope_1_user_1")) await GatewayAccount.collection.dropIndex("scope_1_user_1").catch(() => {});
  await GatewayAccount.syncIndexes().catch(() => {});
  indexesChecked = true;
}
