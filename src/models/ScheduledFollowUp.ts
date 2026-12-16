import { Schema, model, type InferSchemaType } from "mongoose";

const scheduledFollowUpSchema = new Schema(
  {
    ownerId: { type: String, required: true, index: true },
    agentId: { type: Schema.Types.ObjectId, ref: "VoiceAgent", required: true, index: true },
    targetAgentId: { type: Schema.Types.ObjectId, ref: "VoiceAgent", required: true, index: true },
    sourceType: {
      type: String,
      enum: ["native_appointment", "call_extraction", "workflow_record", "webhook", "manual"],
      required: true,
    },
    sourceId: { type: String, required: true, trim: true, maxlength: 160 },
    dedupeKey: { type: String, trim: true, maxlength: 240, default: "" },
    customerName: { type: String, required: true, trim: true, maxlength: 160 },
    customerPhone: { type: String, required: true, trim: true, maxlength: 40 },
    serviceLabel: { type: String, trim: true, maxlength: 200, default: "Service Booking" },
    providerName: { type: String, trim: true, maxlength: 160, default: "" },
    bookingReference: { type: String, trim: true, maxlength: 120, default: "" },
    bookingDate: { type: String, required: true, trim: true, maxlength: 10, index: true },
    bookingAt: { type: Date, required: true, index: true },
    bookingTimeText: { type: String, trim: true, maxlength: 60, default: "" },
    timezone: { type: String, required: true, trim: true, maxlength: 100, default: "Asia/Kolkata" },
    scheduleMode: {
      type: String,
      enum: ["booking_day_time", "minutes_before", "days_after"],
      default: "booking_day_time",
    },
    followUpAt: { type: Date, required: true, index: true },
    goalPrompt: { type: String, trim: true, maxlength: 1000, default: "" },
    status: {
      type: String,
      enum: ["scheduled", "calling", "completed", "skipped", "failed", "cancelled"],
      default: "scheduled",
      index: true,
    },
    attemptCount: { type: Number, min: 0, default: 0 },
    maxAttempts: { type: Number, min: 1, max: 4, default: 2 },
    retryDelayMinutes: { type: Number, min: 5, max: 180, default: 20 },
    callId: { type: String, trim: true, default: "" },
    error: { type: String, trim: true, maxlength: 1000, default: "" },
    leaseUntil: { type: Date, default: null },
    attemptedAt: { type: Date, default: null },
    completedAt: { type: Date, default: null },
  },
  { timestamps: true },
);

scheduledFollowUpSchema.index(
  { dedupeKey: 1 },
  { unique: true, partialFilterExpression: { dedupeKey: { $type: "string", $gt: "" } } },
);
scheduledFollowUpSchema.index({ ownerId: 1, agentId: 1, followUpAt: -1 });
scheduledFollowUpSchema.index({ status: 1, followUpAt: 1 });

export type ScheduledFollowUp = InferSchemaType<typeof scheduledFollowUpSchema>;
export const ScheduledFollowUpModel = model<ScheduledFollowUp>("ScheduledFollowUp", scheduledFollowUpSchema);
