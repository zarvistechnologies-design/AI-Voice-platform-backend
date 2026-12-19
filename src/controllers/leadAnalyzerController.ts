import type { Response } from "express";
import { isValidObjectId, Types } from "mongoose";

import type { AuthenticatedRequest } from "../middleware/auth.js";
import { CallDetailRecordModel } from "../models/CallDetailRecord.js";
import { VoiceAgentModel } from "../models/VoiceAgent.js";
import {
  WhatsAppAgentConfigModel,
  WhatsAppAppointmentReminderModel,
  WhatsAppConversationModel,
  WhatsAppCustomAgentModel,
  WhatsAppFlowModel,
  WhatsAppMessageModel,
} from "../models/WhatsAppEntities.js";
import {
  analyzeAgentCalls,
  analyzeWhatsAppConversations,
  buildWhatsAppConversationContextPack,
  DEFAULT_LEAD_ANALYZER_PROMPT,
  DEFAULT_WHATSAPP_LEAD_ANALYZER_PROMPT,
} from "../services/leadAnalyzerService.js";
import { HttpError } from "../utils/httpError.js";

type LeadChannelFilter = "all" | "voice" | "whatsapp";

function ownerId(request: AuthenticatedRequest) {
  if (!request.user || !request.organization) {
    throw new HttpError(401, "Authentication required.");
  }
  return request.organization.id;
}

function escapeRegex(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function collectDynamicColumns(
  records: Array<{ leadAnalysis?: { extractedDetails?: unknown } | null }>,
): string[] {
  const counts = new Map<string, number>();
  for (const rec of records) {
    const details = rec.leadAnalysis?.extractedDetails;
    if (!details || typeof details !== "object" || Array.isArray(details)) continue;
    for (const [key, value] of Object.entries(details as Record<string, unknown>)) {
      if (value === null || value === undefined || value === "") continue;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([key]) => key)
    .slice(0, 16);
}

function normalizeChannel(raw: unknown, agentId: string): LeadChannelFilter {
  const val = String(raw ?? "").trim().toLowerCase();
  if (val === "voice" || val === "whatsapp" || val === "all") return val;
  if (agentId === "whatsapp:all") return "whatsapp";
  return "all";
}

function applyTemperatureFilter(match: Record<string, unknown>, temperature: string) {
  if (temperature === "hot" || temperature === "warm" || temperature === "cold") {
    match["leadAnalysis.status"] = "completed";
    match["leadAnalysis.temperature"] = temperature;
  } else if (temperature === "unanalyzed") {
    match["leadAnalysis.status"] = { $ne: "completed" };
  }
}

function tallyAggregationRows(
  rows: Array<{ _id: string; count: number }>,
  counts: { total: number; analyzed: number; hot: number; warm: number; cold: number; unanalyzed: number },
) {
  let subTotal = 0;
  for (const row of rows) {
    counts.total += row.count;
    subTotal += row.count;
    if (row._id === "hot") {
      counts.hot += row.count;
      counts.analyzed += row.count;
    } else if (row._id === "warm") {
      counts.warm += row.count;
      counts.analyzed += row.count;
    } else if (row._id === "cold") {
      counts.cold += row.count;
      counts.analyzed += row.count;
    } else {
      counts.unanalyzed += row.count;
    }
  }
  return subTotal;
}

async function buildEligibleWhatsAppBaseMatch(orgId: string): Promise<Record<string, unknown>> {
  const [inboundConvIds, reminderConvIds] = await Promise.all([
    WhatsAppMessageModel.distinct("conversationId", { ownerId: orgId, direction: "inbound" }),
    WhatsAppAppointmentReminderModel.distinct("conversationId", { ownerId: orgId }),
  ]);
  const eligibleIds = Array.from(new Set([...inboundConvIds, ...reminderConvIds].filter(Boolean)));
  return {
    ownerId: orgId,
    $or: [
      ...(eligibleIds.length ? [{ _id: { $in: eligibleIds } }] : []),
      { activeFlowId: { $nin: ["", null] } },
      { "leadAnalysis.status": "completed" },
    ],
  };
}

export async function getLeadAnalyzer(request: AuthenticatedRequest, response: Response) {
  const orgId = ownerId(request);
  const [voiceAgents, waConfig, waCustomAgents, waFlows] = await Promise.all([
    VoiceAgentModel.find({ ownerId: orgId })
      .sort({ updatedAt: -1 })
      .select("_id name status leadAnalyzer")
      .lean(),
    WhatsAppAgentConfigModel.findOne({ ownerId: orgId })
      .select("name leadAnalyzer")
      .lean(),
    WhatsAppCustomAgentModel.find({ ownerId: orgId }).select("_id name").lean(),
    WhatsAppFlowModel.find({ ownerId: orgId }).select("_id name").lean(),
  ]);

  const voiceAgentNameMap = new Map(voiceAgents.map((a) => [String(a._id), a.name]));
  const waAgentNameMap = new Map(waCustomAgents.map((a) => [String(a._id), a.name]));
  const waFlowNameMap = new Map(waFlows.map((f) => [String(f._id), f.name]));

  const requestedAgentId = typeof request.query.agentId === "string"
    ? request.query.agentId.trim()
    : "";
  const channel = normalizeChannel(request.query.channel, requestedAgentId);

  const isSpecialAgent = requestedAgentId === "" || requestedAgentId === "all" || requestedAgentId === "whatsapp:all";
  if (requestedAgentId && !isSpecialAgent && !isValidObjectId(requestedAgentId)) {
    throw new HttpError(400, "Invalid agentId.");
  }

  const matchedVoiceAgent = requestedAgentId && !isSpecialAgent
    ? voiceAgents.find((item) => String(item._id) === requestedAgentId) ?? null
    : null;
  if (requestedAgentId && !isSpecialAgent && !matchedVoiceAgent) {
    throw new HttpError(404, "Voice agent not found.");
  }

  const whatsappVirtualAgent = {
    _id: "whatsapp:all",
    name: "WhatsApp — Bots, Flows & Appointments",
    status: "live",
    channel: "whatsapp" as const,
    leadAnalyzer: {
      enabled: waConfig?.leadAnalyzer?.enabled !== false,
      systemPrompt: waConfig?.leadAnalyzer?.systemPrompt ?? "",
    },
  };

  const allChannelsVirtualAgent = {
    _id: "all",
    name: "All Channels (Voice + WhatsApp)",
    status: "live",
    channel: "all" as const,
    leadAnalyzer: {
      enabled: true,
      systemPrompt: waConfig?.leadAnalyzer?.systemPrompt ?? "",
    },
  };

  const serializedVoiceAgents = voiceAgents.map((item) => ({
    _id: String(item._id),
    name: item.name,
    status: item.status,
    channel: "voice" as const,
    leadAnalyzer: {
      enabled: item.leadAnalyzer?.enabled !== false,
      systemPrompt: item.leadAnalyzer?.systemPrompt ?? "",
    },
  }));

  const selectedAgent =
    channel === "whatsapp" || requestedAgentId === "whatsapp:all"
      ? whatsappVirtualAgent
      : matchedVoiceAgent
        ? {
            _id: String(matchedVoiceAgent._id),
            name: matchedVoiceAgent.name,
            status: matchedVoiceAgent.status,
            channel: "voice" as const,
            leadAnalyzer: {
              enabled: matchedVoiceAgent.leadAnalyzer?.enabled !== false,
              systemPrompt: matchedVoiceAgent.leadAnalyzer?.systemPrompt ?? "",
            },
          }
        : channel === "all"
          ? allChannelsVirtualAgent
          : serializedVoiceAgents[0] ?? whatsappVirtualAgent;

  const includeVoice = channel !== "whatsapp";
  const includeWhatsApp = channel !== "voice" && !matchedVoiceAgent;

  const temperature = typeof request.query.temperature === "string"
    ? request.query.temperature.trim().toLowerCase()
    : "";
  const search = typeof request.query.search === "string" ? request.query.search.trim() : "";
  const page = Math.max(1, Number(request.query.page ?? 1) || 1);
  const limit = Math.min(100, Math.max(1, Number(request.query.limit ?? 25) || 25));

  const voiceAgentFilterId = matchedVoiceAgent
    ? new Types.ObjectId(String(matchedVoiceAgent._id))
    : channel === "voice" && selectedAgent?.channel === "voice" && isValidObjectId(selectedAgent._id)
      ? new Types.ObjectId(selectedAgent._id)
      : null;

  const voiceBaseMatch: Record<string, unknown> = {
    ownerId: orgId,
    "transcript.0": { $exists: true },
    ...(voiceAgentFilterId ? { agentId: voiceAgentFilterId } : {}),
  };

  const waBaseMatch = await buildEligibleWhatsAppBaseMatch(orgId);

  const countGroupStage = {
    $group: {
      _id: {
        $cond: [
          { $eq: ["$leadAnalysis.status", "completed"] },
          { $ifNull: ["$leadAnalysis.temperature", "cold"] },
          "unanalyzed",
        ],
      },
      count: { $sum: 1 },
    },
  };

  const [voiceCountRows, waCountRows] = await Promise.all([
    includeVoice
      ? CallDetailRecordModel.aggregate<{ _id: string; count: number }>([
          { $match: voiceBaseMatch },
          countGroupStage,
        ])
      : Promise.resolve([]),
    includeWhatsApp
      ? WhatsAppConversationModel.aggregate<{ _id: string; count: number }>([
          { $match: waBaseMatch },
          countGroupStage,
        ])
      : Promise.resolve([]),
  ]);

  const counts = { total: 0, analyzed: 0, hot: 0, warm: 0, cold: 0, unanalyzed: 0 };
  const voiceTotal = tallyAggregationRows(voiceCountRows, counts);
  const whatsappTotal = tallyAggregationRows(waCountRows, counts);

  // Filtered queries for rows & total
  const voiceFilterMatch: Record<string, unknown> = { ...voiceBaseMatch };
  applyTemperatureFilter(voiceFilterMatch, temperature);

  const waFilterConditions: Record<string, unknown>[] = [waBaseMatch];
  const waTempMatch: Record<string, unknown> = {};
  applyTemperatureFilter(waTempMatch, temperature);
  if (Object.keys(waTempMatch).length) waFilterConditions.push(waTempMatch);

  if (search) {
    const pattern = new RegExp(escapeRegex(search), "i");
    voiceFilterMatch.$or = [
      { callerNumber: pattern },
      { calledNumber: pattern },
      { "leadAnalysis.summary": pattern },
      { "leadAnalysis.reason": pattern },
    ];
    waFilterConditions.push({
      $or: [
        { contactPhone: pattern },
        { contactName: pattern },
        { lastMessageText: pattern },
        { "leadAnalysis.summary": pattern },
        { "leadAnalysis.reason": pattern },
        { "activeFlowContext.patient_name": pattern },
        { "activeFlowContext.adHeadline": pattern },
      ],
    });
  }
  const waFilterMatch = waFilterConditions.length === 1 ? waFilterConditions[0] : { $and: waFilterConditions };

  const fetchWindow = channel === "all" ? page * limit : limit;
  const skipAmount = channel === "all" ? 0 : (page - 1) * limit;

  const [voiceDocs, voiceFilteredCount, voiceColsSample, waDocs, waFilteredCount, waColsSample] = await Promise.all([
    includeVoice
      ? CallDetailRecordModel.find(voiceFilterMatch)
          .sort({ createdAt: -1 })
          .skip(skipAmount)
          .limit(fetchWindow)
          .select("_id agentId direction status callerNumber calledNumber durationSeconds startedAt endedAt createdAt leadAnalysis transcript")
          .lean()
      : Promise.resolve([]),
    includeVoice ? CallDetailRecordModel.countDocuments(voiceFilterMatch) : Promise.resolve(0),
    includeVoice
      ? CallDetailRecordModel.find({ ...voiceBaseMatch, "leadAnalysis.status": "completed" })
          .sort({ createdAt: -1 })
          .limit(60)
          .select("leadAnalysis.extractedDetails")
          .lean()
      : Promise.resolve([]),
    includeWhatsApp
      ? WhatsAppConversationModel.find(waFilterMatch)
          .sort({ lastMessageTimestamp: -1, createdAt: -1 })
          .skip(skipAmount)
          .limit(fetchWindow)
          .select("_id contactPhone contactName recipientPhoneNumberId recipientDisplayPhone lastMessageText lastMessageTimestamp status mode assignedAgentId activeFlowId activeFlowContext tags leadAnalysis createdAt updatedAt")
          .lean()
      : Promise.resolve([]),
    includeWhatsApp ? WhatsAppConversationModel.countDocuments(waFilterMatch) : Promise.resolve(0),
    includeWhatsApp
      ? WhatsAppConversationModel.find({ ...waBaseMatch, "leadAnalysis.status": "completed" })
          .sort({ lastMessageTimestamp: -1 })
          .limit(60)
          .select("leadAnalysis.extractedDetails")
          .lean()
      : Promise.resolve([]),
  ]);

  type UnifiedRow = {
    _id: string;
    channel: "voice" | "whatsapp";
    channelLabel: string;
    agentName: string;
    contactName: string;
    direction: string;
    status: string;
    callerNumber: string;
    calledNumber: string;
    durationSeconds: number;
    messageCount?: number;
    startedAt: Date | string | null;
    endedAt: Date | string | null;
    createdAt: Date | string;
    leadAnalysis: unknown;
    transcript: Array<{ role: string; text: string; timestamp?: Date | string }>;
  };

  const voiceRows: UnifiedRow[] = voiceDocs.map((call) => ({
    _id: String(call._id),
    channel: "voice",
    channelLabel: call.direction === "outbound" ? "Voice Outbound" : call.direction === "web" ? "Web Voice" : "Voice Inbound",
    agentName: voiceAgentNameMap.get(String(call.agentId)) || "Voice Agent",
    contactName: "",
    direction: call.direction,
    status: call.status,
    callerNumber: call.callerNumber ?? "",
    calledNumber: call.calledNumber ?? "",
    durationSeconds: call.durationSeconds ?? 0,
    messageCount: undefined,
    startedAt: call.startedAt ?? null,
    endedAt: call.endedAt ?? null,
    createdAt: call.createdAt,
    leadAnalysis: call.leadAnalysis ?? null,
    transcript: Array.isArray(call.transcript) ? call.transcript : [],
  }));

  // When merging Voice + WhatsApp, merge & paginate timestamps BEFORE loading heavy message histories
  const mergedShells = [
    ...voiceRows.map((row) => ({
      kind: "voice" as const,
      sortMs: new Date(row.startedAt || row.createdAt).getTime(),
      voiceRow: row as UnifiedRow,
    })),
    ...waDocs.map((conv) => ({
      kind: "whatsapp" as const,
      sortMs: new Date(conv.lastMessageTimestamp || conv.createdAt).getTime(),
      waDoc: conv,
    })),
  ].sort((a, b) => b.sortMs - a.sortMs);

  const pageSlice = channel === "all"
    ? mergedShells.slice((page - 1) * limit, page * limit)
    : mergedShells;

  const finalLeads: UnifiedRow[] = await Promise.all(
    pageSlice.map(async (item) => {
      if (item.kind === "voice") return item.voiceRow;
      const conv = item.waDoc;
      const pack = await buildWhatsAppConversationContextPack(orgId, conv);
      const sourceName =
        (conv.activeFlowId && waFlowNameMap.get(conv.activeFlowId)) ||
        (conv.assignedAgentId && waAgentNameMap.get(conv.assignedAgentId)) ||
        "WhatsApp";
      const displayLeadName =
        String(pack.deterministicDetails.caller_name || conv.leadAnalysis?.extractedDetails?.caller_name || conv.contactName || "").trim();
      const ts = conv.lastMessageTimestamp || conv.createdAt;
      return {
        _id: String(conv._id),
        channel: "whatsapp" as const,
        channelLabel: pack.channelLabel,
        agentName: sourceName,
        contactName: displayLeadName && !/^(customer|whatsapp customer)$/i.test(displayLeadName) ? displayLeadName : "",
        direction: "inbound" as const,
        status: pack.hasAppointment ? "appointment_booked" : conv.status || "open",
        callerNumber: conv.contactPhone ?? "",
        calledNumber: conv.recipientDisplayPhone || conv.recipientPhoneNumberId || "WhatsApp",
        durationSeconds: 0,
        messageCount: pack.messageCount,
        startedAt: ts,
        endedAt: conv.updatedAt ?? ts,
        createdAt: ts,
        leadAnalysis: conv.leadAnalysis ?? null,
        transcript: pack.transcript,
      };
    }),
  );

  const dynamicColumns = collectDynamicColumns([...voiceColsSample, ...waColsSample]);
  const total = voiceFilteredCount + waFilteredCount;

  response.json({
    defaultPrompt: channel === "whatsapp" ? DEFAULT_WHATSAPP_LEAD_ANALYZER_PROMPT : DEFAULT_LEAD_ANALYZER_PROMPT,
    channel,
    channelCounts: {
      all: voiceTotal + whatsappTotal,
      voice: voiceTotal,
      whatsapp: whatsappTotal,
    },
    agents: [
      allChannelsVirtualAgent,
      ...serializedVoiceAgents,
      whatsappVirtualAgent,
    ],
    selectedAgent,
    counts,
    dynamicColumns,
    leads: finalLeads,
    page,
    limit,
    total,
  });
}

export async function updateLeadAnalyzerPrompt(
  request: AuthenticatedRequest,
  response: Response,
) {
  const orgId = ownerId(request);
  const agentId = typeof request.body?.agentId === "string" ? request.body.agentId.trim() : "";
  const channel = typeof request.body?.channel === "string" ? request.body.channel.trim().toLowerCase() : "";
  const systemPrompt =
    typeof request.body?.systemPrompt === "string"
      ? request.body.systemPrompt.trim().slice(0, 8000)
      : "";
  const enabled =
    typeof request.body?.enabled === "boolean" ? request.body.enabled : true;

  if (agentId === "whatsapp:all" || agentId === "all" || channel === "whatsapp") {
    const updatedWa = await WhatsAppAgentConfigModel.findOneAndUpdate(
      { ownerId: orgId },
      {
        $set: { leadAnalyzer: { enabled, systemPrompt } },
        $setOnInsert: { ownerId: orgId, name: "Vozon WhatsApp Assistant" },
      },
      { new: true, upsert: true },
    ).lean();

    response.json({
      agent: {
        _id: agentId === "all" ? "all" : "whatsapp:all",
        name: agentId === "all" ? "All Channels (Voice + WhatsApp)" : "WhatsApp — Bots, Flows & Appointments",
        status: "live",
        channel: agentId === "all" ? "all" : "whatsapp",
        leadAnalyzer: {
          enabled: updatedWa?.leadAnalyzer?.enabled !== false,
          systemPrompt: updatedWa?.leadAnalyzer?.systemPrompt ?? "",
        },
      },
    });
    return;
  }

  if (!isValidObjectId(agentId)) {
    throw new HttpError(400, "Valid agentId is required.");
  }

  const updated = await VoiceAgentModel.findOneAndUpdate(
    { _id: agentId, ownerId: orgId },
    {
      $set: {
        leadAnalyzer: {
          enabled,
          systemPrompt,
        },
      },
    },
    { new: true, runValidators: true },
  )
    .select("_id name status leadAnalyzer")
    .lean();

  if (!updated) {
    throw new HttpError(404, "Voice agent not found.");
  }

  response.json({
    agent: {
      _id: String(updated._id),
      name: updated.name,
      status: updated.status,
      channel: "voice",
      leadAnalyzer: {
        enabled: updated.leadAnalyzer?.enabled !== false,
        systemPrompt: updated.leadAnalyzer?.systemPrompt ?? "",
      },
    },
  });
}

export async function runLeadAnalyzer(
  request: AuthenticatedRequest,
  response: Response,
) {
  const orgId = ownerId(request);
  const agentId = typeof request.body?.agentId === "string" ? request.body.agentId.trim() : "";
  const channel = typeof request.body?.channel === "string" ? request.body.channel.trim().toLowerCase() : "";

  const hasPromptUpdate = typeof request.body?.systemPrompt === "string";
  const systemPrompt = hasPromptUpdate
    ? String(request.body.systemPrompt).trim().slice(0, 8000)
    : undefined;
  const reanalyzeAll = Boolean(request.body?.reanalyzeAll);
  const callId = typeof request.body?.callId === "string" ? request.body.callId.trim() : "";
  const limit = typeof request.body?.limit === "number" ? request.body.limit : 100;

  if (callId && !isValidObjectId(callId)) {
    throw new HttpError(400, "Invalid lead ID.");
  }

  // Single WhatsApp lead re-score
  if (callId && (channel === "whatsapp" || agentId === "whatsapp:all")) {
    const waRes = await analyzeWhatsAppConversations(orgId, {
      systemPrompt,
      reanalyzeAll: true,
      conversationId: callId,
      limit: 1,
    });
    response.json(waRes);
    return;
  }

  // Pure WhatsApp batch analysis
  if (channel === "whatsapp" || agentId === "whatsapp:all") {
    if (hasPromptUpdate) {
      await WhatsAppAgentConfigModel.findOneAndUpdate(
        { ownerId: orgId },
        {
          $set: { "leadAnalyzer.enabled": true, "leadAnalyzer.systemPrompt": systemPrompt },
          $setOnInsert: { ownerId: orgId, name: "Vozon WhatsApp Assistant" },
        },
        { upsert: true },
      );
    }
    const waRes = await analyzeWhatsAppConversations(orgId, { systemPrompt, reanalyzeAll, limit });
    response.json(waRes);
    return;
  }

  // Single Voice call re-score or specific Voice Agent
  if (agentId && agentId !== "all") {
    if (!isValidObjectId(agentId)) {
      throw new HttpError(400, "Valid agentId is required.");
    }
    if (hasPromptUpdate) {
      await VoiceAgentModel.updateOne(
        { _id: agentId, ownerId: orgId },
        {
          $set: {
            "leadAnalyzer.enabled": true,
            "leadAnalyzer.systemPrompt": systemPrompt,
          },
        },
      );
    }
    const voiceRes = await analyzeAgentCalls(orgId, agentId, {
      systemPrompt,
      reanalyzeAll,
      callId: callId || undefined,
      limit,
    });
    response.json(voiceRes);
    return;
  }

  // All Channels / All Voice Agents (+ WhatsApp when channel !== "voice")
  if (hasPromptUpdate && channel !== "voice") {
    await WhatsAppAgentConfigModel.findOneAndUpdate(
      { ownerId: orgId },
      {
        $set: { "leadAnalyzer.enabled": true, "leadAnalyzer.systemPrompt": systemPrompt },
        $setOnInsert: { ownerId: orgId, name: "Vozon WhatsApp Assistant" },
      },
      { upsert: true },
    );
  }

  const voiceAgents = await VoiceAgentModel.find({ ownerId: orgId }).select("_id").lean();
  let analyzedCount = 0;
  let failedCount = 0;
  let totalMatched = 0;

  for (const va of voiceAgents) {
    const r = await analyzeAgentCalls(orgId, String(va._id), {
      systemPrompt: channel === "voice" ? systemPrompt : undefined,
      reanalyzeAll,
      limit,
    });
    analyzedCount += r.analyzedCount;
    failedCount += r.failedCount;
    totalMatched += r.totalMatched;
  }

  if (channel !== "voice") {
    const waRes = await analyzeWhatsAppConversations(orgId, {
      systemPrompt,
      reanalyzeAll,
      limit,
    });
    analyzedCount += waRes.analyzedCount;
    failedCount += waRes.failedCount;
    totalMatched += waRes.totalMatched;
  }

  response.json({
    agentId: agentId || "all",
    analyzedCount,
    failedCount,
    totalMatched,
  });
}
