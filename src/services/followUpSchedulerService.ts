import { isValidObjectId } from "mongoose";

import { CallDetailRecordModel } from "../models/CallDetailRecord.js";
import { ContactSuppressionModel } from "../models/ContactSuppression.js";
import { NativeAppointmentModel } from "../models/NativeAppointment.js";
import { NativeWorkflowRecordModel } from "../models/NativeWorkflowRecord.js";
import { PhoneNumberModel } from "../models/PhoneNumber.js";
import { ScheduledFollowUpModel } from "../models/ScheduledFollowUp.js";
import { VoiceAgentModel, type VoiceAgentDocument } from "../models/VoiceAgent.js";
import { normalizeE164 } from "../utils/phoneNumber.js";
import { addIsoDays, resolveZonedDate, safeIanaTimezone, zonedClockParts } from "../utils/zonedTime.js";
import { assertCallCapacity } from "./billingService.js";
import { campaignLocalClock } from "./campaignService.js";
import { startOutboundCall } from "./livekitService.js";
import { acquirePhoneNumberCallAdmission } from "./phoneNumberCallAdmissionService.js";

const dueLeaseMs = 4 * 60_000;
let followUpWorkerRunning = false;

export type AutoFollowUpConfig = {
  enabled: boolean;
  triggerOn: "confirmed_booking" | "hot_or_booking";
  scheduleMode: "booking_day_time" | "minutes_before" | "days_after";
  reminderTime: string;
  offsetValue: number;
  timezone: string;
  targetAgentId: string;
  goalPrompt: string;
  maxRetries: number;
  retryDelayMinutes: number;
};

export type ScheduleBookingFollowUpInput = {
  ownerId: string;
  agentId: string;
  sourceType: "native_appointment" | "call_extraction" | "workflow_record" | "webhook" | "manual";
  sourceId: string;
  customerName: string;
  customerPhone: string;
  serviceLabel?: string;
  providerName?: string;
  bookingReference?: string;
  bookingAt: Date;
  timezone?: string;
  bookingTimeText?: string;
  sourceCallId?: string;
  forceEnable?: boolean;
};

const monthIndex: Record<string, number> = {
  jan: 1, january: 1,
  feb: 2, february: 2,
  mar: 3, march: 3,
  apr: 4, april: 4,
  may: 5,
  jun: 6, june: 6,
  jul: 7, july: 7,
  aug: 8, august: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10,
  nov: 11, november: 11,
  dec: 12, december: 12,
};

function cleanText(value: unknown, max = 200) {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

export function normalizeAutoFollowUpConfig(raw: unknown, fallbackTimezone = "Asia/Kolkata"): AutoFollowUpConfig {
  const input = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const rawTime = cleanText(input.reminderTime, 10);
  const reminderTime = /^([01]\d|2[0-3]):[0-5]\d$/.test(rawTime) ? rawTime : "08:00";
  const triggerOn = input.triggerOn === "hot_or_booking" ? "hot_or_booking" : "confirmed_booking";
  const scheduleMode =
    input.scheduleMode === "minutes_before" || input.scheduleMode === "days_after"
      ? input.scheduleMode
      : "booking_day_time";
  const rawOffset = Number(input.offsetValue);
  const offsetValue = Number.isFinite(rawOffset) ? Math.max(0, Math.min(43200, Math.round(rawOffset))) : 60;
  const rawRetries = Number(input.maxRetries);
  const maxRetries = Number.isFinite(rawRetries) ? Math.max(0, Math.min(3, Math.round(rawRetries))) : 1;
  const rawDelay = Number(input.retryDelayMinutes);
  const retryDelayMinutes = Number.isFinite(rawDelay) ? Math.max(5, Math.min(180, Math.round(rawDelay))) : 20;
  return {
    enabled: input.enabled === true,
    triggerOn,
    scheduleMode,
    reminderTime,
    offsetValue,
    timezone: safeIanaTimezone(input.timezone, fallbackTimezone),
    targetAgentId: cleanText(input.targetAgentId, 80),
    goalPrompt: cleanText(input.goalPrompt, 1000),
    maxRetries,
    retryDelayMinutes,
  };
}

/**
 * Normalizes international or local 10-digit numbers using the outbound caller ID country code or timezone.
 */
export function normalizeFollowUpPhone(rawPhone: unknown, fromNumber = "", timezone = "Asia/Kolkata"): string {
  const raw = typeof rawPhone === "string" ? rawPhone.trim() : "";
  if (!raw) return "";
  const direct = normalizeE164(raw);
  if (direct) return direct;

  const digits = raw.replace(/\D/g, "");
  const countryCode = fromNumber.startsWith("+91")
    ? "91"
    : fromNumber.startsWith("+1")
      ? "1"
      : timezone.toLowerCase().includes("kolkata") || timezone.toLowerCase().includes("calcutta")
        ? "91"
        : "";
  if (!countryCode) return "";

  if (digits.length === 10) return normalizeE164(`+${countryCode}${digits}`);
  if (digits.length === 11 && digits.startsWith("0")) return normalizeE164(`+${countryCode}${digits.slice(1)}`);
  if (digits.length === countryCode.length + 10 && digits.startsWith(countryCode)) return normalizeE164(`+${digits}`);
  return "";
}

/**
 * Parses explicit ISO dates, relative date words (today/tomorrow/कल/परसों), and D-Mon formats in the caller's timezone.
 */
export function resolveNaturalBookingDate(rawDate: unknown, referenceAt: Date, timezone: string): string {
  const raw = cleanText(rawDate, 120);
  if (!raw) return "";
  const isoMatch = /\b(\d{4})-(\d{2})-(\d{2})\b/.exec(raw);
  if (isoMatch) return `${isoMatch[1]}-${isoMatch[2]}-${isoMatch[3]}`;

  const parts = zonedClockParts(referenceAt, timezone);
  const baseIso = `${parts.year}-${parts.month}-${parts.day}`;
  const lower = raw.toLowerCase();
  if (/\b(?:day after tomorrow)\b|परसों/.test(lower)) return addIsoDays(baseIso, 2);
  if (/\b(?:tomorrow)\b|कल/.test(lower)) return addIsoDays(baseIso, 1);
  if (/\b(?:today)\b|आज/.test(lower)) return baseIso;

  const dmyMatch = /\b(\d{1,2})[/-](\d{1,2})(?:[/-](\d{2,4}))?\b/.exec(raw);
  if (dmyMatch) {
    const dd = dmyMatch[1].padStart(2, "0");
    const mm = dmyMatch[2].padStart(2, "0");
    const yyyy = dmyMatch[3]
      ? dmyMatch[3].length === 2 ? `20${dmyMatch[3]}` : dmyMatch[3]
      : parts.year;
    if (+mm >= 1 && +mm <= 12 && +dd >= 1 && +dd <= 31) {
      const candidate = `${yyyy}-${mm}-${dd}`;
      return candidate < baseIso && !dmyMatch[3] ? `${Number(yyyy) + 1}-${mm}-${dd}` : candidate;
    }
  }

  const textMonthMatch = /\b(\d{1,2})\s+([a-zA-Z]+)(?:\s+(\d{4}))?\b/.exec(raw)
    || /\b([a-zA-Z]+)\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?\b/.exec(raw);
  if (textMonthMatch) {
    const firstIsNum = /^\d+$/.test(textMonthMatch[1]);
    const dayNum = Number(firstIsNum ? textMonthMatch[1] : textMonthMatch[2]);
    const monthName = (firstIsNum ? textMonthMatch[2] : textMonthMatch[1]).toLowerCase();
    const monthNum = monthIndex[monthName];
    if (monthNum && dayNum >= 1 && dayNum <= 31) {
      const year = textMonthMatch[3] || parts.year;
      const candidate = `${year}-${String(monthNum).padStart(2, "0")}-${String(dayNum).padStart(2, "0")}`;
      return candidate < baseIso && !textMonthMatch[3] ? `${Number(year) + 1}-${candidate.slice(5)}` : candidate;
    }
  }

  return "";
}

export function parseClock24h(rawTime: unknown): string {
  const raw = cleanText(rawTime, 80);
  if (!raw) return "";
  const match = /\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/i.exec(raw);
  if (!match) return "";
  let hour = Number(match[1]);
  const minute = Number(match[2] ?? "0");
  const meridiem = (match[3] ?? "").toLowerCase();
  if (!Number.isInteger(hour) || !Number.isInteger(minute) || minute < 0 || minute > 59) return "";
  if (meridiem === "pm" && hour < 12) hour += 12;
  else if (meridiem === "am" && hour === 12) hour = 0;
  else if (!meridiem && hour >= 1 && hour <= 7 && /शाम|evening|afternoon|दोपहर/i.test(raw)) hour += 12;
  if (hour < 0 || hour > 23) return "";
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

export function computeFollowUpTarget(
  bookingAt: Date,
  timezone: string,
  config: Pick<AutoFollowUpConfig, "scheduleMode" | "reminderTime" | "offsetValue">,
  now = new Date(),
): {
  bookingDate: string;
  followUpAt: Date;
  status: "scheduled" | "skipped";
  skipReason: string;
} {
  const tz = safeIanaTimezone(timezone, "Asia/Kolkata");
  const local = zonedClockParts(bookingAt, tz);
  const bookingDate = `${local.year}-${local.month}-${local.day}`;

  if (config.scheduleMode === "minutes_before") {
    const mins = Math.max(5, config.offsetValue || 60);
    const followUpAt = new Date(bookingAt.getTime() - mins * 60_000);
    if (bookingAt.getTime() <= now.getTime()) {
      return { bookingDate, followUpAt, status: "skipped", skipReason: "Booking time is already in the past." };
    }
    if (followUpAt.getTime() <= now.getTime()) {
      return { bookingDate, followUpAt, status: "skipped", skipReason: `Booked inside the ${mins}-minute pre-booking window.` };
    }
    return { bookingDate, followUpAt, status: "scheduled", skipReason: "" };
  }

  if (config.scheduleMode === "days_after") {
    const days = Math.max(1, config.offsetValue || 1);
    const targetDate = addIsoDays(bookingDate, days);
    const followUpAt = resolveZonedDate(targetDate, config.reminderTime || "10:00", tz)
      ?? new Date(bookingAt.getTime() + days * 24 * 60 * 60_000);
    if (followUpAt.getTime() <= now.getTime()) {
      return { bookingDate, followUpAt, status: "skipped", skipReason: "Post-booking follow-up window already passed." };
    }
    return { bookingDate, followUpAt, status: "scheduled", skipReason: "" };
  }

  // Default: "booking_day_time" (e.g., 08:00 AM on the date of the appointment/booking)
  const reminderTime = /^([01]\d|2[0-3]):[0-5]\d$/.test(config.reminderTime) ? config.reminderTime : "08:00";
  const followUpAt = resolveZonedDate(bookingDate, reminderTime, tz) ?? bookingAt;
  if (bookingAt.getTime() <= now.getTime()) {
    return { bookingDate, followUpAt, status: "skipped", skipReason: "Booking time has already passed." };
  }
  if (followUpAt.getTime() <= now.getTime()) {
    return {
      bookingDate,
      followUpAt,
      status: "skipped",
      skipReason: `Booked on the same day after ${reminderTime} reminder window.`,
    };
  }
  return { bookingDate, followUpAt, status: "scheduled", skipReason: "" };
}

function formatBookingTimeDisplay(bookingAt: Date, timezone: string, explicitText = ""): string {
  if (explicitText.trim()) return explicitText.trim();
  return new Intl.DateTimeFormat("en-IN", {
    timeZone: safeIanaTimezone(timezone),
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  }).format(bookingAt);
}

/**
 * Schedules or skips a booking follow-up call based on the source agent's Auto Follow-Up settings.
 */
export async function scheduleBookingFollowUp(input: ScheduleBookingFollowUpInput) {
  if (!isValidObjectId(input.agentId) || Number.isNaN(input.bookingAt.getTime())) return null;
  const sourceAgent = await VoiceAgentModel.findOne({ _id: input.agentId, ownerId: input.ownerId })
    .select("autoFollowUp nativeAppointments")
    .lean();
  if (!sourceAgent) return null;

  const fallbackTz = sourceAgent.nativeAppointments?.timezone || "Asia/Kolkata";
  const config = normalizeAutoFollowUpConfig(sourceAgent.autoFollowUp, fallbackTz);
  if (!config.enabled && !input.forceEnable) return null;

  const tz = safeIanaTimezone(input.timezone || config.timezone, "Asia/Kolkata");
  const targetAgentId = isValidObjectId(config.targetAgentId) ? config.targetAgentId : input.agentId;

  const targetPhoneRecord = await PhoneNumberModel.findOne({
    ownerId: input.ownerId,
    agentId: targetAgentId,
    direction: { $in: ["Outbound", "Both"] },
    status: "Ready",
    lifecycle: { $ne: "deleting" },
  })
    .select("number")
    .lean();

  let normalizedPhone = normalizeFollowUpPhone(input.customerPhone, targetPhoneRecord?.number || "", tz);
  if (!normalizedPhone && input.sourceCallId && isValidObjectId(input.sourceCallId)) {
    const call = await CallDetailRecordModel.findOne({ _id: input.sourceCallId, ownerId: input.ownerId })
      .select("direction callerNumber calledNumber")
      .lean();
    if (call) {
      const fallbackRaw = call.direction === "outbound" ? call.calledNumber : call.callerNumber;
      normalizedPhone = normalizeFollowUpPhone(fallbackRaw, targetPhoneRecord?.number || "", tz);
    }
  }

  const now = new Date();
  const computed = computeFollowUpTarget(input.bookingAt, tz, config, now);
  const status = !normalizedPhone ? "failed" : computed.status;
  const error = !normalizedPhone
    ? `Valid phone number with country code missing ("${cleanText(input.customerPhone, 30)}").`
    : computed.skipReason;
  const dedupeKey = `${input.ownerId}|${input.agentId}|${input.sourceType}:${input.sourceId}`;

  return await ScheduledFollowUpModel.findOneAndUpdate(
    { dedupeKey },
    {
      $setOnInsert: {
        ownerId: input.ownerId,
        agentId: input.agentId,
        targetAgentId,
        sourceType: input.sourceType,
        sourceId: input.sourceId,
        dedupeKey,
      },
      $set: {
        customerName: cleanText(input.customerName, 160) || "Customer",
        customerPhone: normalizedPhone || cleanText(input.customerPhone, 40),
        serviceLabel: cleanText(input.serviceLabel, 200) || "Service Booking",
        providerName: cleanText(input.providerName, 160),
        bookingReference: cleanText(input.bookingReference, 120),
        bookingDate: computed.bookingDate,
        bookingAt: input.bookingAt,
        bookingTimeText: formatBookingTimeDisplay(input.bookingAt, tz, input.bookingTimeText),
        timezone: tz,
        scheduleMode: config.scheduleMode,
        followUpAt: computed.followUpAt,
        goalPrompt: config.goalPrompt,
        maxAttempts: Math.max(1, config.maxRetries + 1),
        retryDelayMinutes: config.retryDelayMinutes,
        status,
        error,
      },
    },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  );
}

export async function cancelBookingFollowUpsBySource(
  ownerId: string,
  sourceType: ScheduleBookingFollowUpInput["sourceType"],
  sourceId: string,
  reason = "Source booking was cancelled.",
) {
  await ScheduledFollowUpModel.updateMany(
    { ownerId, sourceType, sourceId, status: { $in: ["scheduled", "calling"] } },
    { $set: { status: "cancelled", error: reason, leaseUntil: null } },
  );
}

/**
 * Inspects a finalized CallDetailRecord and auto-schedules a follow-up when a booking or hot commitment is confirmed.
 */
export async function syncBookingFollowUpFromCall(callId: string) {
  if (!isValidObjectId(callId)) return null;
  const call = await CallDetailRecordModel.findById(callId)
    .select("ownerId agentId direction callerNumber calledNumber status createdAt metadata structuredOutput leadAnalysis tags callbackDetails")
    .lean();
  if (!call || call.status !== "completed" || call.direction === "web") return null;

  const agent = await VoiceAgentModel.findOne({ _id: call.agentId, ownerId: call.ownerId })
    .select("autoFollowUp nativeAppointments")
    .lean();
  if (!agent) return null;
  const config = normalizeAutoFollowUpConfig(agent.autoFollowUp, agent.nativeAppointments?.timezone || "Asia/Kolkata");
  if (!config.enabled) return null;

  // Avoid creating a duplicate call_extraction item if an authoritative NativeAppointment or NativeWorkflowRecord already exists for this call.
  const [hasNativeAppt, hasWorkflowRecord] = await Promise.all([
    NativeAppointmentModel.exists({ ownerId: call.ownerId, callId: String(call._id) }),
    NativeWorkflowRecordModel.exists({ ownerId: call.ownerId, callId: String(call._id) }),
  ]);
  if (hasNativeAppt || hasWorkflowRecord) return null;

  const structured = (call.structuredOutput && typeof call.structuredOutput === "object"
    ? call.structuredOutput
    : {}) as Record<string, unknown>;
  const extracted = (call.leadAnalysis?.extractedDetails && typeof call.leadAnalysis.extractedDetails === "object"
    ? call.leadAnalysis.extractedDetails
    : {}) as Record<string, unknown>;
  const meta = (call.metadata && typeof call.metadata === "object" ? call.metadata : {}) as Record<string, unknown>;

  const hasExplicitBookingFlag =
    structured.appointment_booked === true
    || structured.booking_confirmed === true
    || structured.service_booked === true
    || extracted.appointment_booked === true
    || extracted.booking_confirmed === true
    || Boolean(cleanText(extracted.booked_appointment_time || extracted.booked_date || structured.appointment_date || structured.booking_date));

  const allowHotFallback =
    config.triggerOn === "hot_or_booking"
    && (call.leadAnalysis?.temperature === "hot" || structured.outcome === "qualified");

  if (!hasExplicitBookingFlag && !allowHotFallback) return null;

  const rawDateCandidate =
    structured.appointment_date
    || structured.booking_date
    || structured.visit_date
    || extracted.appointment_date
    || extracted.booked_appointment_date
    || extracted.booked_appointment_time
    || extracted.requested_appointment_time
    || extracted.preferred_appointment_date
    || extracted.desired_date
    || extracted.timeline;

  const isoDate = resolveNaturalBookingDate(rawDateCandidate, call.createdAt ?? new Date(), config.timezone);
  if (!isoDate) return null;

  const rawTimeCandidate =
    structured.appointment_time
    || structured.booking_time
    || extracted.appointment_time
    || extracted.booked_appointment_time
    || extracted.preferred_time
    || extracted.desired_time;
  const clock = parseClock24h(rawTimeCandidate) || "10:00";
  const bookingAt = resolveZonedDate(isoDate, clock, config.timezone);
  if (!bookingAt) return null;

  const rawPhone =
    cleanText(extracted.phone_number || extracted.mobile_number || structured.phone, 40)
    || (call.direction === "outbound" ? call.calledNumber : call.callerNumber);
  const customerName =
    cleanText(
      structured.caller_name
      || extracted.caller_name
      || extracted.patient_name
      || extracted.customer_name
      || meta.LeadName
      || meta.ContactName
      || call.callbackDetails?.callerName,
      160,
    ) || "Customer";

  const providerName = cleanText(
    extracted.booked_doctor || extracted.preferred_doctor || extracted.provider || structured.provider,
    160,
  );
  const serviceLabel = cleanText(
    structured.service_name || structured.intent || extracted.service || extracted.issue || extracted.caller_intent || "Booked Service",
    200,
  );

  return await scheduleBookingFollowUp({
    ownerId: call.ownerId,
    agentId: String(call.agentId),
    sourceType: "call_extraction",
    sourceId: String(call._id),
    customerName,
    customerPhone: rawPhone,
    serviceLabel,
    providerName,
    bookingAt,
    timezone: config.timezone,
    bookingTimeText: cleanText(rawTimeCandidate, 60),
    sourceCallId: String(call._id),
  });
}

async function reconcileCallingFollowUps(now: Date) {
  const active = await ScheduledFollowUpModel.find({ status: "calling" })
    .select("_id ownerId bookingAt scheduleMode attemptCount maxAttempts retryDelayMinutes callId attemptedAt")
    .limit(40)
    .lean();
  for (const item of active) {
    if (!item.callId) {
      if (item.attemptedAt && now.getTime() - item.attemptedAt.getTime() > 15 * 60_000) {
        await ScheduledFollowUpModel.updateOne(
          { _id: item._id, status: "calling" },
          { $set: { status: "failed", error: "Call did not register a call record.", leaseUntil: null } },
        );
      }
      continue;
    }
    const call = await CallDetailRecordModel.findById(item.callId)
      .select("status endedAt endReason errorMessage")
      .lean();
    if (!call) continue;
    if (call.status === "completed") {
      await ScheduledFollowUpModel.updateOne(
        { _id: item._id, status: "calling", callId: item.callId },
        { $set: { status: "completed", completedAt: call.endedAt ?? now, error: "", leaseUntil: null } },
      );
      continue;
    }
    if (call.status === "failed" || call.status === "cancelled") {
      const canRetry =
        (item.attemptCount ?? 1) < (item.maxAttempts ?? 1)
        && ((item.scheduleMode !== "booking_day_time" && item.scheduleMode !== "minutes_before")
          || item.bookingAt.getTime() > now.getTime() + (item.retryDelayMinutes ?? 20) * 60_000);
      if (canRetry) {
        const nextTry = new Date(now.getTime() + (item.retryDelayMinutes ?? 20) * 60_000);
        await ScheduledFollowUpModel.updateOne(
          { _id: item._id, status: "calling", callId: item.callId },
          {
            $set: {
              status: "scheduled",
              followUpAt: nextTry,
              error: `Retrying (${call.endReason || call.status})`,
              leaseUntil: null,
            },
          },
        );
      } else {
        await ScheduledFollowUpModel.updateOne(
          { _id: item._id, status: "calling", callId: item.callId },
          {
            $set: {
              status: "failed",
              error: call.errorMessage || call.endReason || `Outbound follow-up ${call.status}.`,
              leaseUntil: null,
            },
          },
        );
      }
    }
  }
}

function buildFollowUpGoal(item: {
  goalPrompt?: string;
  customerName: string;
  serviceLabel?: string;
  providerName?: string;
  bookingDate: string;
  bookingTimeText?: string;
  bookingReference?: string;
}) {
  if (item.goalPrompt?.trim()) return item.goalPrompt.trim();
  const details = [
    item.serviceLabel ? `Service: ${item.serviceLabel}` : "",
    item.providerName ? `With: ${item.providerName}` : "",
    `Date: ${item.bookingDate}`,
    item.bookingTimeText ? `Time: ${item.bookingTimeText}` : "",
    item.bookingReference ? `Ref: ${item.bookingReference}` : "",
  ]
    .filter(Boolean)
    .join(" | ");
  return `Appointment / service follow-up reminder for ${item.customerName}. ${details}. Confirm attendance or help reschedule.`;
}

async function processSingleDueFollowUp(itemId: string, now: Date) {
  const leased = await ScheduledFollowUpModel.findOneAndUpdate(
    {
      _id: itemId,
      status: "scheduled",
      followUpAt: { $lte: now },
      $or: [{ leaseUntil: null }, { leaseUntil: { $lte: now } }],
    },
    { $set: { leaseUntil: new Date(now.getTime() + dueLeaseMs) } },
    { new: true },
  );
  if (!leased) return;

  try {
    if ((leased.scheduleMode === "booking_day_time" || leased.scheduleMode === "minutes_before")
      && leased.bookingAt.getTime() <= now.getTime()) {
      await ScheduledFollowUpModel.updateOne(
        { _id: leased._id, status: "scheduled" },
        { $set: { status: "skipped", error: "Booking start time already passed.", leaseUntil: null } },
      );
      return;
    }

    const agent = (await VoiceAgentModel.findOne({ _id: leased.targetAgentId, ownerId: leased.ownerId })) as VoiceAgentDocument | null;
    if (!agent || agent.status === "Paused") {
      await ScheduledFollowUpModel.updateOne(
        { _id: leased._id, status: "scheduled" },
        { $set: { status: "skipped", error: "Configured voice agent is paused or unavailable.", leaseUntil: null } },
      );
      return;
    }

    // Verify local date hasn't jumped ahead past bookingDate when scheduleMode === "booking_day_time".
    const tz = safeIanaTimezone(leased.timezone, "Asia/Kolkata");
    const nowClock = campaignLocalClock(tz, now);
    if (leased.scheduleMode === "booking_day_time" && nowClock.date > leased.bookingDate) {
      await ScheduledFollowUpModel.updateOne(
        { _id: leased._id, status: "scheduled" },
        { $set: { status: "skipped", error: `Follow-up date (${leased.bookingDate}) has already passed.`, leaseUntil: null } },
      );
      return;
    }

    const phone = await PhoneNumberModel.findOne({
      ownerId: leased.ownerId,
      agentId: agent._id,
      direction: { $in: ["Outbound", "Both"] },
      status: "Ready",
      lifecycle: { $ne: "deleting" },
    }).sort({ updatedAt: -1 });
    if (!phone) {
      await ScheduledFollowUpModel.updateOne(
        { _id: leased._id, status: "scheduled" },
        { $set: { status: "failed", error: "No Ready Outbound or Both phone number is assigned to this agent.", leaseUntil: null } },
      );
      return;
    }

    const destination = normalizeFollowUpPhone(leased.customerPhone, phone.number, tz);
    if (!destination) {
      await ScheduledFollowUpModel.updateOne(
        { _id: leased._id, status: "scheduled" },
        { $set: { status: "failed", error: `Invalid destination phone "${leased.customerPhone}".`, leaseUntil: null } },
      );
      return;
    }

    const duplicateSent = await ScheduledFollowUpModel.exists({
      _id: { $ne: leased._id },
      ownerId: leased.ownerId,
      targetAgentId: agent._id,
      bookingDate: leased.bookingDate,
      customerPhone: { $in: [destination, leased.customerPhone] },
      customerName: leased.customerName,
      status: { $in: ["calling", "completed"] },
    });
    if (duplicateSent) {
      await ScheduledFollowUpModel.updateOne(
        { _id: leased._id, status: "scheduled" },
        { $set: { status: "skipped", error: "Follow-up call already placed for this customer on the same booking date.", leaseUntil: null } },
      );
      return;
    }

    const suppressed = await ContactSuppressionModel.exists({
      ownerId: leased.ownerId,
      phone: { $in: [destination, leased.customerPhone] },
    });
    if (suppressed) {
      await ScheduledFollowUpModel.updateOne(
        { _id: leased._id, status: "scheduled" },
        { $set: { status: "skipped", error: "Customer opted out (do-not-call list).", leaseUntil: null } },
      );
      return;
    }

    await assertCallCapacity(leased.ownerId);
    let admission: Awaited<ReturnType<typeof acquirePhoneNumberCallAdmission>>;
    try {
      admission = await acquirePhoneNumberCallAdmission(leased.ownerId, phone.id);
    } catch (admErr) {
      const msg = admErr instanceof Error ? admErr.message : "";
      const code = admErr && typeof admErr === "object" && "statusCode" in admErr
        ? Number((admErr as { statusCode?: number }).statusCode)
        : 0;
      if (code === 429 || /concurrent|capacity|busy|limit|admission/i.test(msg)) {
        await ScheduledFollowUpModel.updateOne(
          { _id: leased._id, status: "scheduled" },
          { $set: { followUpAt: new Date(Date.now() + 45_000), leaseUntil: null } },
        );
        return;
      }
      throw admErr;
    }

    let callId = "";
    try {
      const goal = buildFollowUpGoal(leased);
      const started = await startOutboundCall(agent, leased.ownerId, destination, phone.number, {
        phoneNumberId: phone.id,
        callAdmission: admission,
        telephonyProvider: phone.provider,
        outboundTrunkId: phone.outboundTrunkId,
        metadata: {
          LeadName: leased.customerName,
          ContactName: leased.customerName,
          BookingFollowUp: "true",
          AppointmentReminder: "true",
          CallPurpose: "booking_followup",
          BookingDate: leased.bookingDate,
          BookingTime: leased.bookingTimeText || "",
          ServiceLabel: leased.serviceLabel || "",
          ProviderName: leased.providerName || "",
          BookingReference: leased.bookingReference || "",
          CampaignName: "Booking Follow-Up Reminder",
          CampaignGoal: goal,
        },
        onCallCreated: async (createdId) => {
          callId = createdId;
          await ScheduledFollowUpModel.updateOne(
            { _id: leased._id },
            { $set: { callId: createdId } },
          );
        },
      });
      callId = started.callId;
    } finally {
      await admission.release().catch(() => undefined);
    }

    await ScheduledFollowUpModel.updateOne(
      { _id: leased._id },
      {
        $set: {
          status: "calling",
          callId,
          customerPhone: destination,
          attemptCount: (leased.attemptCount ?? 0) + 1,
          attemptedAt: new Date(),
          error: "",
          leaseUntil: null,
        },
      },
    );
  } catch (error) {
    const message = error instanceof Error ? error.message.slice(0, 500) : "Follow-up call dispatch failed.";
    await ScheduledFollowUpModel.updateOne(
      { _id: leased._id, status: "scheduled" },
      { $set: { status: "failed", error: message, leaseUntil: null } },
    );
  }
}

export async function processDueBookingFollowUps(now = new Date()) {
  if (followUpWorkerRunning) return;
  followUpWorkerRunning = true;
  try {
    await reconcileCallingFollowUps(now);
    const dueItems = await ScheduledFollowUpModel.find({
      status: "scheduled",
      followUpAt: { $lte: now },
      $or: [{ leaseUntil: null }, { leaseUntil: { $lte: now } }],
    })
      .sort({ followUpAt: 1 })
      .limit(20)
      .select("_id")
      .lean();
    for (const item of dueItems) {
      await processSingleDueFollowUp(String(item._id), new Date());
    }
  } finally {
    followUpWorkerRunning = false;
  }
}
