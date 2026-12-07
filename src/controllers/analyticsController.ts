import type { Response } from "express";
import { Types } from "mongoose";

import type { AuthenticatedRequest } from "../middleware/auth.js";
import { CallDetailRecordModel } from "../models/CallDetailRecord.js";
import { cachedDashboardRead } from "../services/dashboardCacheService.js";
import { HttpError } from "../utils/httpError.js";

function ownerId(request: AuthenticatedRequest) {
  if (!request.organization) throw new HttpError(401, "Authentication required.");
  return request.organization.id;
}

function dateRange(request: AuthenticatedRequest) {
  const days = Math.min(365, Math.max(1, Number(request.query.days) || 30));
  const to = typeof request.query.to === "string" ? new Date(request.query.to) : new Date();
  const from =
    typeof request.query.from === "string"
      ? new Date(request.query.from)
      : new Date(to.getTime() - (days - 1) * 24 * 60 * 60 * 1000);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) {
    throw new HttpError(400, "Analytics dates must be valid ISO dates.");
  }
  from.setHours(0, 0, 0, 0);
  to.setHours(23, 59, 59, 999);
  return { from, to };
}

export async function analyticsOverview(request: AuthenticatedRequest, response: Response) {
  const orgId = ownerId(request);
  const { from, to } = dateRange(request);
  const match: Record<string, unknown> = {
    ownerId: orgId,
    createdAt: { $gte: from, $lte: to },
  };
  let agentKey = "all";
  if (typeof request.query.agentId === "string" && request.query.agentId) {
    if (!Types.ObjectId.isValid(request.query.agentId)) throw new HttpError(400, "Invalid agent ID.");
    match.agentId = new Types.ObjectId(request.query.agentId);
    agentKey = request.query.agentId;
  }

  const days = Math.min(365, Math.max(1, Number(request.query.days) || 30));
  const fromDay = from.toISOString().slice(0, 10);
  const toDay = to.toISOString().slice(0, 10);
  const resource = `analytics:overview:${days}:${agentKey}:${fromDay}:${toDay}`;

  const payload = await cachedDashboardRead(orgId, resource, async () => {
    // A single indexed scan feeds every aggregation branch.
    const [facets] = await CallDetailRecordModel.aggregate([
    { $match: match },
    { $project: {
      agentId: 1,
      createdAt: 1,
      status: 1,
      direction: 1,
      durationSeconds: 1,
      avgResponseLatencyMs: 1,
      llmTokens: 1,
      sttSeconds: 1,
      ttsCharacters: 1,
      llmProvider: 1,
      sttProvider: 1,
      ttsProvider: 1,
      sentimentLabel: 1,
      "costBreakdown.total": 1,
      "costBreakdown.llm": 1,
      "costBreakdown.stt": 1,
      "costBreakdown.tts": 1,
      "costBreakdown.telephony": 1,
      "costBreakdown.platformFee": 1,
    } },
    { $facet: {
      summaryRows: [
        {
          $group: {
            _id: null,
            totalCalls: { $sum: 1 },
            completedCalls: { $sum: { $cond: [{ $eq: ["$status", "completed"] }, 1, 0] } },
            failedCalls: { $sum: { $cond: [{ $eq: ["$status", "failed"] }, 1, 0] } },
            activeCalls: { $sum: { $cond: [{ $eq: ["$status", "active"] }, 1, 0] } },
            totalDurationSeconds: { $sum: "$durationSeconds" },
            averageDurationSeconds: { $avg: "$durationSeconds" },
            averageLatencyMs: { $avg: "$avgResponseLatencyMs" },
            llmTokens: { $sum: "$llmTokens" },
            sttSeconds: { $sum: "$sttSeconds" },
            ttsCharacters: { $sum: "$ttsCharacters" },
            totalCost: { $sum: "$costBreakdown.total" },
            llmCost: { $sum: "$costBreakdown.llm" },
            sttCost: { $sum: "$costBreakdown.stt" },
            ttsCost: { $sum: "$costBreakdown.tts" },
            telephonyCost: { $sum: "$costBreakdown.telephony" },
            platformCost: { $sum: "$costBreakdown.platformFee" },
          },
        },
      ],
      timeSeries: [
        {
          $group: {
            _id: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt" } },
            calls: { $sum: 1 },
            completed: { $sum: { $cond: [{ $eq: ["$status", "completed"] }, 1, 0] } },
            durationSeconds: { $sum: "$durationSeconds" },
            cost: { $sum: "$costBreakdown.total" },
          },
        },
        { $sort: { _id: 1 } },
      ],
      statusBreakdown: [
        { $group: { _id: "$status", value: { $sum: 1 } } },
        { $sort: { value: -1 } },
      ],
      directionBreakdown: [
        { $group: { _id: "$direction", value: { $sum: 1 } } },
        { $sort: { value: -1 } },
      ],
      sentimentBreakdown: [
        { $match: { sentimentLabel: { $in: ["positive", "neutral", "negative"] } } },
        { $group: { _id: "$sentimentLabel", value: { $sum: 1 } } },
      ],
      hourlyActivity: [
        { $group: {
          _id: { $hour: "$createdAt" },
          calls: { $sum: 1 },
          completed: { $sum: { $cond: [{ $eq: ["$status", "completed"] }, 1, 0] } },
        } },
      ],
      durationBreakdown: [
        { $group: {
          _id: { $switch: {
            branches: [
              { case: { $lt: ["$durationSeconds", 30] }, then: "Under 30s" },
              { case: { $lt: ["$durationSeconds", 60] }, then: "30–60s" },
              { case: { $lt: ["$durationSeconds", 180] }, then: "1–3m" },
              { case: { $lt: ["$durationSeconds", 300] }, then: "3–5m" },
              { case: { $lt: ["$durationSeconds", 900] }, then: "5–15m" },
            ],
            default: "15m+",
          } },
          value: { $sum: 1 },
        } },
      ],
      activeAgents: [
        { $match: { status: "active", agentId: { $ne: null } } },
        { $group: { _id: "$agentId" } },
      ],
      agentPerformance: [
        {
          $group: {
            _id: "$agentId",
            calls: { $sum: 1 },
            completed: { $sum: { $cond: [{ $eq: ["$status", "completed"] }, 1, 0] } },
            durationSeconds: { $sum: "$durationSeconds" },
            averageLatencyMs: { $avg: "$avgResponseLatencyMs" },
          },
        },
        { $sort: { calls: -1 } },
        { $limit: 20 },
        {
          $lookup: {
            from: "voiceagents",
            localField: "_id",
            foreignField: "_id",
            as: "agent",
          },
        },
        { $unwind: { path: "$agent", preserveNullAndEmptyArrays: true } },
        {
          $project: {
            _id: 0,
            agentId: "$_id",
            name: { $ifNull: ["$agent.name", "Deleted agent"] },
            calls: 1,
            completed: 1,
            durationSeconds: 1,
            averageLatencyMs: { $round: [{ $ifNull: ["$averageLatencyMs", 0] }, 0] },
          },
        },
      ],
      providerUsage: [
        {
          $group: {
            _id: {
              llm: "$llmProvider",
              stt: "$sttProvider",
              tts: "$ttsProvider",
            },
            calls: { $sum: 1 },
            llmTokens: { $sum: "$llmTokens" },
            sttSeconds: { $sum: "$sttSeconds" },
            ttsCharacters: { $sum: "$ttsCharacters" },
          },
        },
        { $sort: { calls: -1 } },
      ],
    } },
  ]);
    const { summaryRows, timeSeries, statusBreakdown, directionBreakdown, sentimentBreakdown, hourlyActivity, durationBreakdown, activeAgents, agentPerformance, providerUsage } = facets;
    const hourly = new Map<number, { calls: number; completed: number }>(
      hourlyActivity.map((row: { _id: number; calls: number; completed: number }) => [row._id, row]),
    );

    const raw = summaryRows[0] ?? {};
    const totalCalls = raw.totalCalls ?? 0;
    return {
      range: { from, to },
      summary: {
        totalCalls,
        completedCalls: raw.completedCalls ?? 0,
        failedCalls: raw.failedCalls ?? 0,
        activeCalls: raw.activeCalls ?? 0,
        completionRate: totalCalls ? Math.round(((raw.completedCalls ?? 0) / totalCalls) * 1000) / 10 : 0,
        totalDurationSeconds: raw.totalDurationSeconds ?? 0,
        averageDurationSeconds: Math.round(raw.averageDurationSeconds ?? 0),
        averageLatencyMs: Math.round(raw.averageLatencyMs ?? 0),
        llmTokens: raw.llmTokens ?? 0,
        sttSeconds: Math.round((raw.sttSeconds ?? 0) * 100) / 100,
        ttsCharacters: raw.ttsCharacters ?? 0,
        totalCost: raw.totalCost ?? 0,
        costBreakdown: {
          llm: raw.llmCost ?? 0,
          stt: raw.sttCost ?? 0,
          tts: raw.ttsCost ?? 0,
          telephony: raw.telephonyCost ?? 0,
          platform: raw.platformCost ?? 0,
        },
      },
      timeSeries: timeSeries.map((item: { _id: string; calls: number; completed: number; durationSeconds: number; cost: number }) => ({ date: item._id, calls: item.calls, completed: item.completed, durationSeconds: item.durationSeconds, cost: item.cost })),
      statusBreakdown: statusBreakdown.map((item: { _id: string; value: number }) => ({ label: item._id, value: item.value })),
      directionBreakdown: directionBreakdown.map((item: { _id: string; value: number }) => ({ label: item._id, value: item.value })),
      sentimentBreakdown: sentimentBreakdown.map((item: { _id: string; value: number }) => ({ label: item._id, value: item.value })),
      hourlyActivity: Array.from({ length: 24 }, (_, hour) => ({
        hour,
        calls: hourly.get(hour)?.calls ?? 0,
        completed: hourly.get(hour)?.completed ?? 0,
      })),
      durationBreakdown: durationBreakdown.map((item: { _id: string; value: number }) => ({ label: item._id, value: item.value })),
      activeAgentIds: activeAgents.map((item: { _id: Types.ObjectId }) => String(item._id)),
      agentPerformance,
      providerUsage: providerUsage.map((item: { _id: { llm: string; stt: string; tts: string }; calls: number; llmTokens: number; sttSeconds: number; ttsCharacters: number }) => ({ providers: item._id, calls: item.calls, llmTokens: item.llmTokens, sttSeconds: item.sttSeconds, ttsCharacters: item.ttsCharacters })),
    };
  });
  response.json(payload);
}
