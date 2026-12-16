import { Schema, model, type InferSchemaType } from "mongoose";

const transactionBreakdownSchema = new Schema(
  {
    llm: { type: Number, min: 0, default: 0 },
    stt: { type: Number, min: 0, default: 0 },
    tts: { type: Number, min: 0, default: 0 },
    telephony: { type: Number, min: 0, default: 0 },
    providerCost: { type: Number, min: 0, default: 0 },
    platformFee: { type: Number, min: 0, default: 0 },
    customerCost: { type: Number, min: 0, default: 0 },
    wholesaleCost: { type: Number, min: 0, default: 0 },
    partnerMargin: { type: Number, default: 0 },
    markupMultiplier: { type: Number, min: 1, default: 1 },
    fxRate: { type: Number, min: 0, default: 1 },
    sourceCurrency: { type: String, trim: true, uppercase: true, default: "USD" },
    billingCurrency: { type: String, trim: true, uppercase: true, default: "USD" },
    pricingMode: { type: String, trim: true, default: "platform" },
    planKey: { type: String, trim: true, default: "" },
    planVersion: { type: Number, min: 0, default: 0 },
    total: { type: Number, min: 0, default: 0 },
  },
  { _id: false },
);

const billingTransactionSchema = new Schema(
  {
    orgId: { type: String, required: true, index: true },
    type: {
      type: String,
      enum: ["topup", "deduction", "refund", "auto_reload"],
      required: true,
      index: true,
    },
    category: {
      type: String,
      enum: ["payment", "call", "adjustment", "auto_reload", "phone_number", "plan", "concurrency"],
      required: true,
      index: true,
    },
    amountCredits: { type: Number, required: true },
    currency: { type: String, trim: true, uppercase: true, default: "USD" },
    description: { type: String, trim: true, default: "" },
    callId: { type: String, trim: true, default: "", index: true },
    // New call deductions use one unique retry claim. It is sparse so legacy
    // ledger rows can remain untouched while deployments build the index.
    deductionKey: { type: String, trim: true, unique: true, sparse: true, select: false },
    paymentClaimKey: { type: String, trim: true, unique: true, sparse: true, select: false },
    razorpayOrderId: { type: String, trim: true, default: "", index: true },
    razorpayPaymentId: { type: String, trim: true, unique: true, sparse: true },
    balanceAfterCredits: { type: Number, default: 0 },
    breakdown: { type: transactionBreakdownSchema, default: () => ({}) },
    metadata: { type: Schema.Types.Mixed, default: () => ({}) },
  },
  { timestamps: true },
);

billingTransactionSchema.index({ orgId: 1, createdAt: -1 });
billingTransactionSchema.index({ orgId: 1, type: 1, createdAt: -1 });
billingTransactionSchema.index({ orgId: 1, callId: 1, type: 1 });

export type BillingTransaction = InferSchemaType<typeof billingTransactionSchema>;
export const BillingTransactionModel = model<BillingTransaction>(
  "BillingTransaction",
  billingTransactionSchema,
);

