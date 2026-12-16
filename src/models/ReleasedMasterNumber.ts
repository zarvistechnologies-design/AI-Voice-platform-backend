import { Schema, model, type InferSchemaType } from "mongoose";

const releasedMasterNumberSchema = new Schema(
  {
    number: {
      type: String,
      required: true,
      unique: true,
      trim: true,
      validate: {
        validator: (value: string) => /^\+[1-9]\d{7,14}$/.test(value),
        message: "Phone number must use canonical E.164 format.",
      },
    },
    providerNumberId: { type: String, trim: true, default: "" },
    country: { type: String, trim: true, uppercase: true, default: "IN", index: true },
    region: { type: String, trim: true, default: "India" },
    setupFee: { type: Number, min: 0, default: 0 },
    monthlyFee: { type: Number, min: 0, default: 0 },
    currency: { type: String, trim: true, uppercase: true, default: "INR" },
    status: {
      type: String,
      enum: ["available", "assigning"],
      default: "available",
      index: true,
    },
    releasedFromOrgId: { type: String, trim: true, default: "" },
    releasedReason: { type: String, trim: true, default: "unpaid_7d_grace_expired" },
    releasedAt: { type: Date, default: () => new Date(), index: true },
    assignLockToken: { type: String, trim: true, default: "" },
    assignLockExpiresAt: { type: Date, default: null },
  },
  { timestamps: true },
);

releasedMasterNumberSchema.index({ status: 1, country: 1, releasedAt: -1 });

export type ReleasedMasterNumber = InferSchemaType<typeof releasedMasterNumberSchema>;
export const ReleasedMasterNumberModel = model<ReleasedMasterNumber>(
  "ReleasedMasterNumber",
  releasedMasterNumberSchema,
);
