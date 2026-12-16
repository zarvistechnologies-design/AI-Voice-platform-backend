import { Schema, model, type InferSchemaType } from "mongoose";

const phoneNumberSchema = new Schema(
  {
    ownerId: { type: String, required: true, index: true },
    number: {
      type: String,
      required: true,
      trim: true,
      validate: {
        validator: (value: string) => /^\+[1-9]\d{7,14}$/.test(value),
        message: "Phone number must use canonical E.164 format.",
      },
    },
    label: { type: String, required: true, trim: true, maxlength: 120 },
    direction: {
      type: String,
      enum: ["Inbound", "Outbound", "Both"],
      default: "Both",
    },
    region: { type: String, trim: true, default: "United States" },
    agentId: {
      type: Schema.Types.ObjectId,
      ref: "VoiceAgent",
      default: null,
      required(this: { status?: string }) {
        return this.status === "Ready";
      },
    },
    inboundTrunkId: { type: String, trim: true, default: "" },
    outboundTrunkId: { type: String, trim: true, default: "" },
    dispatchRuleId: { type: String, trim: true, default: "" },
    provider: { type: String, trim: true, default: "Vobiz" },
    providerNumberId: { type: String, trim: true, default: "" },
    vobizSource: {
      type: String,
      enum: ["", "byo", "master"],
      default: "",
    },
    setupFee: { type: Number, min: 0, default: 0 },
    sipConfig: {
      type: new Schema(
        {
          terminationUri: { type: String, trim: true, default: "" },
          authUsername: { type: String, trim: true, default: "" },
          authPasswordEncrypted: { type: String, default: "", select: false },
          inboundSipUri: { type: String, trim: true, default: "" },
          transport: { type: String, trim: true, default: "" },
          outboundDialFormat: {
            type: String,
            enum: ["", "e164", "strip_plus", "national_10"],
            default: "",
          },
          outboundCountryCode: { type: String, trim: true, default: "" },
          outboundFromNumber: { type: String, trim: true, default: "" },
        },
        { _id: false },
      ),
      default: undefined,
    },
    monthlyFee: { type: Number, min: 0, default: 0 },
    currency: { type: String, trim: true, default: "INR" },
    billingStatus: {
      type: String,
      enum: ["active", "grace_period"],
      default: "active",
      index: true,
    },
    lastBilledAt: { type: Date, default: null },
    nextBillingAt: { type: Date, default: null, index: true },
    graceEndsAt: { type: Date, default: null, index: true },
    status: {
      type: String,
      enum: ["Ready", "Pending", "Needs setup"],
      default: "Pending",
    },
    lifecycle: {
      type: String,
      enum: ["active", "deleting"],
      default: "active",
    },
    // Updated inside the call-start transaction. This short write fence makes
    // an outbound CDR creation serialize with an exclusive phone mutation
    // without preventing multiple calls from running concurrently afterward.
    callStartFence: { type: String, default: "", select: false },
    mutationToken: { type: String, default: "", select: false },
    mutationExpiresAt: { type: Date, default: null, select: false },
  },
  { timestamps: true },
);

phoneNumberSchema.index({ ownerId: 1, number: 1 }, { unique: true });
phoneNumberSchema.index({ number: 1 }, { unique: true });
phoneNumberSchema.index({ ownerId: 1, agentId: 1, status: 1 });
phoneNumberSchema.index({ ownerId: 1, createdAt: -1 });

export type PhoneNumber = InferSchemaType<typeof phoneNumberSchema>;
export const PhoneNumberModel = model<PhoneNumber>("PhoneNumber", phoneNumberSchema);
