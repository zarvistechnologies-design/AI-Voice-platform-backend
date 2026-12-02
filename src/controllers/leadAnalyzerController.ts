import type { Response } from "express";
import { isValidObjectId, Types } from "mongoose";

import type { AuthenticatedRequest } from "../middleware/auth.js";
import { CallDetailRecordModel } from "../models/CallDetailRecord.js";
import { VoiceAgentModel } from "../models/VoiceAgent.js";
import {
  analyzeAgentCalls,
  DEFAULT_LEAD_ANALYZER_PROMPT,
} from "../services/leadAnalyzerService.js";
import { HttpError } from "../utils/httpError.js";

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
  calls: Array<{ leadAnalysis?: { extractedDetails?: unknown } | null }>,
): string[] {
  const counts = new Map<string, number>();
  for (const call of calls) {
    const details = call.leadAnalysis?.extractedDetails;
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

export async function getLeadAnalyzer(request: AuthenticatedRequest, response: Response) {
  const orgId = ownerId(request);
  const agents = await VoiceAgentModel.find({ ownerId: orgId })
    .sort({ updatedAt: -1 })
    .select("_id name status leadAnalyzer")
    .lean();

  const requestedAgentId = typeof request.query.agentId === "string"
    ? request.query.agentId.trim()
    : "";
  if (requestedAgentId && !isValidObjectId(requestedAgentId)) {
    throw new HttpError(400, "Invalid agentId.");
  }

  const selectedAgent = requestedAgentId
    ? agents.find((item) => String(item._id) === requestedAgentId) ?? null
    : agents[0] ?? null;

  if (requestedAgentId && !selectedAgent) {
    throw new HttpError(404, "Voice agent not found.");
  }

  if (!selectedAgent) {
    response.json({
      defaultPrompt: DEFAULT_LEAD_ANALYZER_PROMPT,
      agents: [],
      selectedAgent: null,
      counts: { total: 0, analyzed: 0, hot: 0, warm: 0, cold: 0, unanalyzed: 0 },
      dynamicColumns: [],
      leads: [],
      page: 1,
      limit: 25,
      total: 0,
    });
    return;
  }

  const baseMatch: Record<string, unknown> = {
    ownerId: orgId,
    agentId: new Types.ObjectId(String(selectedAgent._id)),
    "transcript.0": { $exists: true },
  };

  const countRows = await CallDetailRecordModel.aggregate<{ _id: string; count: number }>([
    { $match: baseMatch },
    {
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
    },
  ]);

  const counts = { total: 0, analyzed: 0, hot: 0, warm: 0, cold: 0, unanalyzed: 0 };
  for (const row of countRows) {
    counts.total += row.count;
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

  const filterMatch: Record<string, unknown> = { ...baseMatch };
  const temperature = typeof request.query.temperature === "string"
    ? request.query.temperature.trim().toLowerCase()
    : "";
  if (temperature === "hot" || temperature === "warm" || temperature === "cold") {
    filterMatch["leadAnalysis.status"] = "completed";
    filterMatch["leadAnalysis.temperature"] = temperature;
  } else if (temperature === "unanalyzed") {
    filterMatch["leadAnalysis.status"] = { $ne: "completed" };
  }

  const search = typeof request.query.search === "string" ? request.query.search.trim() : "";
  if (search) {
    const pattern = new RegExp(escapeRegex(search), "i");
    filterMatch.$or = [
      { callerNumber: pattern },
      { calledNumber: pattern },
      { "leadAnalysis.summary": pattern },
      { "leadAnalysis.reason": pattern },
    ];
  }

  const page = Math.max(1, Number(request.query.page ?? 1) || 1);
  const limit = Math.min(100, Math.max(1, Number(request.query.limit ?? 25) || 25));

  const [leads, total, columnSample] = await Promise.all([
    CallDetailRecordModel.find(filterMatch)
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .select(
        "_id direction status callerNumber calledNumber durationSeconds startedAt endedAt createdAt leadAnalysis transcript",
      )
      .lean(),
    CallDetailRecordModel.countDocuments(filterMatch),
    CallDetailRecordModel.find({
      ...baseMatch,
      "leadAnalysis.status": "completed",
    })
      .sort({ createdAt: -1 })
      .limit(100)
      .select("leadAnalysis.extractedDetails")
      .lean(),
  ]);

  const dynamicColumns = collectDynamicColumns(columnSample);

  response.json({
    defaultPrompt: DEFAULT_LEAD_ANALYZER_PROMPT,
    agents: agents.map((item) => ({
      _id: String(item._id),
      name: item.name,
      status: item.status,
      leadAnalyzer: {
        enabled: item.leadAnalyzer?.enabled !== false,
        systemPrompt: item.leadAnalyzer?.systemPrompt ?? "",
      },
    })),
    selectedAgent: {
      _id: String(selectedAgent._id),
      name: selectedAgent.name,
      status: selectedAgent.status,
      leadAnalyzer: {
        enabled: selectedAgent.leadAnalyzer?.enabled !== false,
        systemPrompt: selectedAgent.leadAnalyzer?.systemPrompt ?? "",
      },
    },
    counts,
    dynamicColumns,
    leads: leads.map((call) => ({
      _id: String(call._id),
      direction: call.direction,
      status: call.status,
      callerNumber: call.callerNumber ?? "",
      calledNumber: call.calledNumber ?? "",
      durationSeconds: call.durationSeconds ?? 0,
      startedAt: call.startedAt ?? null,
      endedAt: call.endedAt ?? null,
      createdAt: call.createdAt,
      leadAnalysis: call.leadAnalysis ?? null,
      transcript: Array.isArray(call.transcript) ? call.transcript : [],
    })),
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
  if (!isValidObjectId(agentId)) {
    throw new HttpError(400, "Valid agentId is required.");
  }
  const systemPrompt =
    typeof request.body?.systemPrompt === "string"
      ? request.body.systemPrompt.trim().slice(0, 8000)
      : "";
  const enabled =
    typeof request.body?.enabled === "boolean" ? request.body.enabled : true;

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
  if (!isValidObjectId(agentId)) {
    throw new HttpError(400, "Valid agentId is required.");
  }

  const hasPromptUpdate = typeof request.body?.systemPrompt === "string";
  const systemPrompt = hasPromptUpdate
    ? String(request.body.systemPrompt).trim().slice(0, 8000)
    : undefined;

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

  const callId = typeof request.body?.callId === "string" ? request.body.callId.trim() : "";
  if (callId && !isValidObjectId(callId)) {
    throw new HttpError(400, "Invalid callId.");
  }

  const result = await analyzeAgentCalls(orgId, agentId, {
    systemPrompt,
    reanalyzeAll: Boolean(request.body?.reanalyzeAll),
    callId: callId || undefined,
    limit: typeof request.body?.limit === "number" ? request.body.limit : 100,
  });

  response.json(result);
}
