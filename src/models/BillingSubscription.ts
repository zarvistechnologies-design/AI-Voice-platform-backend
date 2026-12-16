import { Schema, model, type InferSchemaType } from "mongoose";

const billingSubscriptionSchema = new Schema(
  {
    orgId: { type: Schema.Types.ObjectId, ref: "Organization", required: true, unique: true },
    provider: { type: String, enum: ["internal", "razorpay"], default: "internal" },
    plan: {
      type: String,
      enum: [
        "free",
        "starter",
        "growth",
        "enterprise",
        "calling_starter",
        "calling_growth",
        "calling_business",
        "calling_pack_1500",
        "calling_custom",
      ],
      default: "free",
      index: true,
    },
    billingMode: {
      type: String,
      enum: ["default", "per_minute", "per_call"],
      default: "default",
      index: true,
    },
    dailyCallLimit: { type: Number, min: 0, default: null },
    concurrentCallLimit: { type: Number, min: 0, default: null },
    activeCallSlots: { type: Number, min: 0, default: 0, select: false },
    concurrencyPeriodEnd: { type: Date },
    customPerMinuteInr: { type: Number, min: 0, default: null },
    whatsappPlan: {
      type: String,
      enum: ["", "wa_starter", "wa_growth", "wa_pro"],
      default: "",
    },
    whatsappPlanStatus: {
      type: String,
      enum: ["inactive", "active", "cancelled"],
      default: "inactive",
    },
    whatsappPeriodStart: { type: Date },
    whatsappPeriodEnd: { type: Date },
    assignedByAdmin: { type: Boolean, default: false },
    adminNotes: { type: String, trim: true, default: "", maxlength: 500 },
    status: {
      type: String,
      enum: ["active", "trialing", "past_due", "cancelled", "incomplete"],
      default: "active",
      index: true,
    },
    razorpayCustomerId: { type: String, trim: true, default: "", index: true },
    razorpayPlanId: { type: String, trim: true, default: "", index: true },
    razorpaySubscriptionId: { type: String, trim: true, default: "", index: true },
    currentPeriodStart: { type: Date },
    currentPeriodEnd: { type: Date },
    cancelAtPeriodEnd: { type: Boolean, default: false },
  },
  { timestamps: true },
);

export type BillingSubscription = InferSchemaType<typeof billingSubscriptionSchema>;
export const BillingSubscriptionModel = model<BillingSubscription>(
  "BillingSubscription",
  billingSubscriptionSchema,
);

