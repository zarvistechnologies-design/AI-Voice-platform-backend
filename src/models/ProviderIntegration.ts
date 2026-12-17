import { Schema, model, type InferSchemaType } from "mongoose";

const providerIntegrationSchema = new Schema(
  {
    ownerId: { type: String, required: true, index: true },
    provider: { type: String, required: true, enum: ["vobiz", "hubspot", "calendly", "slack", "razorpay_api", "razorpay_oauth", "shopify", "woocommerce", "custom_ecommerce", "asana", "clickup", "linear", "freshsales", "highlevel", "zoho", "salesforce", "google", "digitalbot", "whatsapp"] },
    accountId: { type: String, required: true, trim: true },
    secretEncrypted: { type: String, required: true, select: false },
    status: { type: String, enum: ["connected", "error"], default: "connected" },
    lastVerifiedAt: { type: Date, required: true },
    metadata: { type: Schema.Types.Mixed, default: {} },
  },
  { timestamps: true },
);

providerIntegrationSchema.index(
  { ownerId: 1, provider: 1, accountId: 1 },
  {
    name: "ownerId_1_provider_1_whatsapp_accountId_1",
    unique: true,
    partialFilterExpression: { provider: "whatsapp" },
  },
);

export type ProviderIntegration = InferSchemaType<typeof providerIntegrationSchema>;
export const ProviderIntegrationModel = model<ProviderIntegration>(
  "ProviderIntegration",
  providerIntegrationSchema,
);
