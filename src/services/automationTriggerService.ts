import { Types } from "mongoose";
import { AutomationModel, AutomationRunModel } from "../models/Automation.js";
import { CampaignLeadModel } from "../models/CampaignLead.js";
import { CallDetailRecordModel } from "../models/CallDetailRecord.js";
import { ContactSuppressionModel } from "../models/ContactSuppression.js";
import { NativeAppointmentModel } from "../models/NativeAppointment.js";
import { normalizeAutomationGraph } from "./automationDefinitionService.js";
import { extractCallAutomationContext } from "./automationRuntimeService.js";
import { normalizeFollowUpPhone } from "./followUpSchedulerService.js";
import { zonedClockParts } from "../utils/zonedTime.js";

let processing = false;
const activeStatuses = ["queued", "running", "waiting"];
const phonePattern = /^\+[1-9]\d{7,14}$/;

function callContactName(call: InstanceType<typeof CallDetailRecordModel>) {
  const structured = (call.structuredOutput && typeof call.structuredOutput === "object")
    ? (call.structuredOutput as Record<string, unknown>)
    : null;
  const meta = (call.metadata && typeof call.metadata === "object")
    ? (call.metadata as Record<string, unknown>)
    : null;
  return String(
    structured?.caller_name
    ?? structured?.name
    ?? meta?.LeadName
    ?? meta?.ContactName
    ?? call.callbackDetails?.callerName
    ?? "",
  ).trim().slice(0, 120);
}

// The cursor is advanced only after the run is durably inserted (or the source
// is known to be ineligible). Replays are harmless because eventId is unique.
export async function processAutomationTriggers(limitPerFlow = 25) {
  if (processing) return;
  processing = true;
  try {
    const flows = AutomationModel.find({ status: "live", published: { $ne: null } }).cursor();
    for await (const flow of flows) {
      try {
        const graph = normalizeAutomationGraph(flow.published as Parameters<typeof normalizeAutomationGraph>[0]);
        const trigger = graph.nodes.find((node) => node.type === "trigger");
        if (!trigger || !["contact_added", "missed_call", "call_completed", "booking_confirmed"].includes(trigger.config.event)) continue;
        const cursor = String(flow.triggerCursor ?? "");
        const after = flow.publishedAt ?? flow.createdAt;
        const event = trigger.config.event;
        if (event === "booking_confirmed") {
          const bookings = await NativeAppointmentModel.find({
            ownerId: flow.ownerId,
            status: "booked",
            createdAt: { $gte: after },
            ...(trigger.config.agentId && trigger.config.agentId !== "all" ? { agentId: trigger.config.agentId } : {}),
            ...(cursor && Types.ObjectId.isValid(cursor) ? { _id: { $gt: new Types.ObjectId(cursor) } } : {}),
          }).sort({ _id: 1 }).limit(limitPerFlow);
          for (const booking of bookings) {
            const tz = booking.timezone || "Asia/Kolkata";
            const phone = normalizeFollowUpPhone(booking.patientPhone, "", tz);
            const nextCursor = String(booking._id);
            if (phone && trigger.config.consentConfirmed === "true" && !await ContactSuppressionModel.exists({ ownerId: flow.ownerId, phone })) {
              if (!await AutomationModel.exists({ _id: flow._id, status: "live", publishedVersion: flow.publishedVersion })) break;
              if (await AutomationRunModel.countDocuments({ ownerId: flow.ownerId, status: { $in: activeStatuses } }) >= 2000) break;
              const local = zonedClockParts(booking.startAt, tz);
              const bookingDate = `${local.year}-${local.month}-${local.day}`;
              const bookingTimeText = `${local.hour}:${local.minute}`;
              await AutomationRunModel.findOneAndUpdate(
                { automationId: flow._id, eventId: `booking:${String(booking._id)}` },
                {
                  $setOnInsert: {
                    ownerId: flow.ownerId,
                    automationId: flow._id,
                    version: flow.publishedVersion,
                    graph,
                    eventId: `booking:${String(booking._id)}`,
                    contactName: booking.patientName || "Customer",
                    contactPhone: phone,
                    status: "queued",
                    currentNodeId: trigger.id,
                    context: {
                      consentConfirmed: true,
                      source: "booking_confirmed",
                      sourceId: String(booking._id),
                      agentId: String(booking.agentId),
                      bookingAt: booking.startAt.toISOString(),
                      bookingDate,
                      bookingTime: bookingTimeText,
                      appointmentSlot: booking.startAt.toISOString(),
                      serviceLabel: booking.appointmentType || "Consultation",
                      providerName: booking.provider,
                      bookingReference: booking.bookingReference,
                      bookingFollowUp: true,
                    },
                  },
                },
                { upsert: true, new: true },
              );
            }
            await AutomationModel.updateOne(
              { _id: flow._id, status: "live", publishedVersion: flow.publishedVersion },
              { $max: { triggerCursor: nextCursor } },
            );
          }
          continue;
        }
        const isLead = event === "contact_added";
        const isCallCompleted = event === "call_completed";
        const cursorFilter = cursor
          ? {
              $or: [
                { terminalFinalizedAt: { $gt: new Date(cursor.slice(0, 24)) } },
                { terminalFinalizedAt: new Date(cursor.slice(0, 24)), _id: { $gt: new Types.ObjectId(cursor.slice(25)) } },
              ],
            }
          : {};
        const callDirectionFilter = trigger.config.callDirection === "inbound"
          ? "inbound"
          : trigger.config.callDirection === "outbound"
            ? "outbound"
            : { $in: ["inbound", "outbound"] };

        const source = isLead
          ? await CampaignLeadModel.find({
              ownerId: flow.ownerId,
              ...(trigger.config.campaignId === "all" ? {} : { campaignId: trigger.config.campaignId }),
              createdAt: { $gte: after },
              ...(cursor ? { _id: { $gt: new Types.ObjectId(cursor) } } : {}),
            }).sort({ _id: 1 }).limit(limitPerFlow)
          : isCallCompleted
            ? await CallDetailRecordModel.find({
                ownerId: flow.ownerId,
                direction: callDirectionFilter,
                status: "completed",
                terminalFinalizedAt: { $gte: after },
                ...(trigger.config.agentId && trigger.config.agentId !== "all" ? { agentId: trigger.config.agentId } : {}),
                ...(trigger.config.phoneNumberId && trigger.config.phoneNumberId !== "all" ? { phoneNumberId: trigger.config.phoneNumberId } : {}),
                ...(trigger.config.campaignId && trigger.config.campaignId !== "all" ? { campaignId: trigger.config.campaignId } : {}),
                ...cursorFilter,
              }).sort({ terminalFinalizedAt: 1, _id: 1 }).limit(limitPerFlow)
            : await CallDetailRecordModel.find({
                ownerId: flow.ownerId, direction: "inbound", phoneNumberId: trigger.config.phoneNumberId,
                terminalFinalizedAt: { $gte: after },
                ...cursorFilter,
              }).sort({ terminalFinalizedAt: 1, _id: 1 }).limit(limitPerFlow);
        for (const item of source) {
          const call = !isLead ? item as InstanceType<typeof CallDetailRecordModel> : null;
          const lead = isLead ? item as InstanceType<typeof CampaignLeadModel> : null;
          const nextCursor = lead ? String(lead._id) : `${call!.terminalFinalizedAt!.toISOString()}|${String(call!._id)}`;
          const callMeta = (call?.metadata && typeof call.metadata === "object")
            ? (call.metadata as Record<string, unknown>)
            : null;
          const phone = lead
            ? lead.phone
            : isCallCompleted
              ? (call?.direction === "outbound" ? (call?.calledNumber ?? "") : (call?.callerNumber ?? ""))
              : (call?.callerNumber ?? "");
          const eligible = Boolean(phonePattern.test(phone)
            && (lead
              ? lead.automationConsentConfirmed && lead.status !== "suppressed"
              : isCallCompleted
                ? trigger.config.consentConfirmed === "true"
                  && call?.status === "completed"
                  && !callMeta?.automationRunId
                : trigger.config.consentConfirmed === "true"
                  && ["completed", "failed", "cancelled"].includes(call?.status ?? "")
                  && !(call?.transcript ?? []).some((turn) => turn.role === "user" && turn.text?.trim())
                  && (!call?.startedAt || Number(call.durationSeconds ?? 0) <= 10 || call.status === "failed")));
          if (eligible && !await ContactSuppressionModel.exists({ ownerId: flow.ownerId, phone })) {
            if (!await AutomationModel.exists({ _id: flow._id, status: "live", publishedVersion: flow.publishedVersion })) break;
            if (await AutomationRunModel.exists({ ownerId: flow.ownerId, automationId: flow._id, contactPhone: phone, status: { $in: activeStatuses } })) break;
            if (await AutomationRunModel.countDocuments({ ownerId: flow.ownerId, status: { $in: activeStatuses } }) >= 2000) break;
            const eventId = isLead
              ? `lead:${String(item._id)}`
              : isCallCompleted
                ? `call_completed:${String(item._id)}`
                : `missed:${String(item._id)}`;
            const callContext = isCallCompleted && call ? extractCallAutomationContext(call) : {};
            const sourceLabel = isLead
              ? "campaign_lead"
              : isCallCompleted
                ? (call?.direction === "outbound" ? (call?.campaignId ? "campaign_call_completed" : "outbound_call_completed") : "inbound_call_completed")
                : "inbound_missed_call";
            await AutomationRunModel.findOneAndUpdate(
              { automationId: flow._id, eventId },
              { $setOnInsert: {
                ownerId: flow.ownerId, automationId: flow._id, version: flow.publishedVersion,
                graph, eventId, contactName: lead?.name ?? (call ? callContactName(call) : ""), contactPhone: phone,
                status: "queued", currentNodeId: trigger.id,
                context: {
                  consentConfirmed: true,
                  source: sourceLabel,
                  sourceId: String(item._id),
                  ...(isCallCompleted && call ? {
                    callDirection: call.direction,
                    agentId: String(call.agentId ?? ""),
                    ...(call.campaignId ? { campaignId: String(call.campaignId) } : {}),
                  } : {}),
                  ...callContext,
                },
              } },
              { upsert: true, new: true },
            );
          }
          await AutomationModel.updateOne(
            { _id: flow._id, status: "live", publishedVersion: flow.publishedVersion },
            { $max: { triggerCursor: nextCursor } },
          );
        }
      } catch (error) {
        console.error("Automation trigger scan failed.", { automationId: String(flow._id), error });
      }
    }
  } finally { processing = false; }
}
