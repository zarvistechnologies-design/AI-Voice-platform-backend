import { Types } from "mongoose";
import { env } from "../config/env.js";
import { CallDetailRecordModel } from "../models/CallDetailRecord.js";
import { VoiceAgentModel } from "../models/VoiceAgent.js";
import {
  WhatsAppAgentConfigModel,
  WhatsAppAppointmentReminderModel,
  WhatsAppConversationModel,
  WhatsAppFormSubmissionModel,
  WhatsAppMessageModel,
} from "../models/WhatsAppEntities.js";
import { HttpError } from "../utils/httpError.js";

export type LeadTemperature = "hot" | "warm" | "cold";

export type LeadAnalysisResult = {
  temperature: LeadTemperature;
  score: number;
  summary: string;
  reason: string;
  extractedDetails: Record<string, unknown>;
};

export const DEFAULT_LEAD_ANALYZER_PROMPT = `Analyze this call transcript and classify the caller as a Hot, Warm, or Cold lead:
- Hot Lead (score 75-100): Caller showed strong buying/booking intent, asked for pricing/availability, agreed to a demo/appointment/callback soon, or is ready to move forward.
- Warm Lead (score 40-74): Caller is interested or asking questions, asked to follow up later, wants details on WhatsApp/email, or needs time to decide.
- Cold Lead (score 0-39): Caller is not interested, declined, hung up immediately, wrong number, voicemail, or showed no intent.

Extract any relevant details mentioned by the caller (for example: caller_name, interest, budget, timeline, location, preferred_callback_time, objection, next_step, or any custom details requested). Only extract details actually stated or confirmed by the caller.`;

function clampScore(value: unknown, fallback: number): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.max(0, Math.min(100, Math.round(numeric)));
}

export function normalizeLeadTemperature(value: unknown, scoreHint?: number): LeadTemperature {
  const normalized = String(value ?? "").trim().toLowerCase();
  if (normalized.includes("hot")) return "hot";
  if (normalized.includes("warm")) return "warm";
  if (normalized.includes("cold")) return "cold";
  if (typeof scoreHint === "number") {
    if (scoreHint >= 75) return "hot";
    if (scoreHint >= 40) return "warm";
  }
  return "cold";
}

function cleanDetailKey(key: string): string {
  return key
    .trim()
    .replace(/\s+/g, "_")
    .replace(/[^a-zA-Z0-9_-]/g, "")
    .slice(0, 64);
}

export function sanitizeExtractedDetails(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const cleaned: Record<string, unknown> = {};
  for (const [rawKey, value] of Object.entries(raw as Record<string, unknown>)) {
    const key = cleanDetailKey(rawKey);
    if (!key) continue;
    if (value === null || value === undefined) continue;
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (!trimmed || /^(null|none|n\/a|unknown)$/i.test(trimmed)) continue;
      cleaned[key] = trimmed.slice(0, 500);
      continue;
    }
    if (typeof value === "number" || typeof value === "boolean") {
      cleaned[key] = value;
      continue;
    }
    if (Array.isArray(value)) {
      const items = value
        .map((item) => String(item ?? "").trim())
        .filter(Boolean)
        .slice(0, 12);
      if (items.length) cleaned[key] = items.join(", ");
      continue;
    }
    if (typeof value === "object") {
      const serialized = JSON.stringify(value);
      if (serialized && serialized !== "{}") {
        cleaned[key] = serialized.slice(0, 500);
      }
    }
  }
  return cleaned;
}

export function normalizeLeadAnalysisPayload(raw: unknown): LeadAnalysisResult {
  const record = raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
  const rawScore = Number(record.score);
  const temperature = normalizeLeadTemperature(
    record.temperature ?? record.lead_temperature ?? record.category ?? record.status,
    Number.isFinite(rawScore) ? rawScore : undefined,
  );
  const defaultScore = temperature === "hot" ? 85 : temperature === "warm" ? 55 : 20;
  const score = clampScore(record.score, defaultScore);
  const summary = String(record.summary ?? "").trim().slice(0, 400);
  const reason = String(record.reason ?? record.rationale ?? "").trim().slice(0, 600);

  const reserved = new Set([
    "temperature",
    "lead_temperature",
    "category",
    "status",
    "score",
    "summary",
    "reason",
    "rationale",
    "extractedDetails",
    "extracted_details",
    "details",
  ]);
  const explicitDetails = sanitizeExtractedDetails(
    record.extractedDetails ?? record.extracted_details ?? record.details,
  );
  const topLevelExtras: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (!reserved.has(key)) {
      topLevelExtras[key] = value;
    }
  }

  return {
    temperature,
    score,
    summary,
    reason,
    extractedDetails: {
      ...sanitizeExtractedDetails(topLevelExtras),
      ...explicitDetails,
    },
  };
}

export function localLeadAnalysis(
  transcript: string,
  _systemPrompt = DEFAULT_LEAD_ANALYZER_PROMPT,
): LeadAnalysisResult {
  const text = transcript.replace(/\s+/g, " ").trim();
  const lower = text.toLowerCase();
  const callerLines = transcript
    .split(/\r?\n/)
    .filter((line) => /^user\s*:/i.test(line.trim()))
    .map((line) => line.replace(/^user\s*:\s*/i, "").trim())
    .filter(Boolean);
  const callerText = callerLines.join(" ").trim() || text;
  const callerLower = callerText.toLowerCase();

  const coldSignals = /\b(not interested|no thanks|don't call|do not call|stop calling|wrong number|busy right now|cancel|unsubscribe|hang up)\b/i;
  const hotSignals = /\b(book|schedule|appointment|confirm|interested|price|pricing|cost|quote|demo|buy|purchase|visit|tomorrow|today|sign me up|send payment|let's do it)\b/i;
  const warmSignals = /\b(later|call back|callback|follow up|send details|whatsapp|email|think about|maybe|next week|share brochure|more info)\b/i;

  let temperature: LeadTemperature = "warm";
  let score = 50;
  let reason = "Caller engaged in conversation and may need follow-up.";

  if (!callerText || callerText.length < 8 || coldSignals.test(callerLower)) {
    temperature = "cold";
    score = !callerText || callerText.length < 8 ? 15 : 22;
    reason = !callerText || callerText.length < 8
      ? "Minimal or no caller engagement recorded."
      : "Caller expressed disinterest or declined.";
  } else if (hotSignals.test(callerLower)) {
    temperature = "hot";
    score = 84;
    reason = "Caller showed strong buying or booking intent during the conversation.";
  } else if (warmSignals.test(callerLower)) {
    temperature = "warm";
    score = 58;
    reason = "Caller requested follow-up or additional details before deciding.";
  } else if (callerLines.length >= 3) {
    temperature = "warm";
    score = 52;
  } else {
    temperature = "cold";
    score = 30;
    reason = "Short call without clear qualification or commitment.";
  }

  const extractedDetails: Record<string, unknown> = {};
  const nameMatch = /\b(?:my name is|this is|i am)\s+([A-Za-z][A-Za-z\s.'-]{1,40})/i.exec(callerText);
  if (nameMatch?.[1]) extractedDetails.caller_name = nameMatch[1].trim();
  const emailMatch = /\b([A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,})\b/i.exec(callerText);
  if (emailMatch?.[1]) extractedDetails.email = emailMatch[1].trim();
  const budgetMatch = /\b(\d+(?:\.\d+)?\s*(?:crore|cr|lakh|lac|k|thousand|million|inr|rs|rupees|\$))/i.exec(callerText);
  if (budgetMatch?.[1]) extractedDetails.budget = budgetMatch[1].trim();
  const timelineMatch = /\b(today|tomorrow|this week|next week|next month|next (?:monday|tuesday|wednesday|thursday|friday|saturday|sunday))\b/i.exec(callerText);
  if (timelineMatch?.[1]) extractedDetails.timeline = timelineMatch[1].trim();

  const summary = callerText
    ? `${temperature.toUpperCase()} lead (${callerLines.length || 1} caller turns): ${callerText.slice(0, 140)}${callerText.length > 140 ? "..." : ""}`
    : "No caller transcript available.";

  return {
    temperature,
    score,
    summary,
    reason,
    extractedDetails,
  };
}

export function stripJsonCodeFence(raw: string): string {
  return raw
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
}

export async function requestAnalysisJson(
  systemPrompt: string,
  userContent: string,
): Promise<unknown | null> {
  const configuredModel = env.leadAnalyzerModel || "gemini-2.5-flash-lite";
  const preferGemini = configuredModel.toLowerCase().startsWith("gemini");

  const tryGemini = async (model: string): Promise<unknown | null> => {
    if (!env.googleApiKey) return null;
    try {
      const response = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
        {
          method: "POST",
          signal: AbortSignal.timeout(30_000),
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": env.googleApiKey,
          },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: systemPrompt }] },
            contents: [{ role: "user", parts: [{ text: userContent }] }],
            generationConfig: {
              temperature: 0,
              responseMimeType: "application/json",
            },
          }),
        },
      );
      if (!response.ok) return null;
      const data = (await response.json()) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      };
      const rawText =
        data.candidates?.[0]?.content?.parts
          ?.map((part) => part.text ?? "")
          .join("")
          .trim() ?? "";
      if (!rawText) return null;
      return JSON.parse(stripJsonCodeFence(rawText)) as unknown;
    } catch {
      return null;
    }
  };

  const tryOpenAi = async (model: string): Promise<unknown | null> => {
    if (!env.openaiApiKey) return null;
    try {
      const response = await fetch(`${env.openaiBaseUrl}/chat/completions`, {
        method: "POST",
        signal: AbortSignal.timeout(30_000),
        headers: {
          Authorization: `Bearer ${env.openaiApiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model,
          temperature: 0,
          response_format: { type: "json_object" },
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: userContent },
          ],
        }),
      });
      if (!response.ok) return null;
      const data = (await response.json()) as {
        choices?: { message?: { content?: string } }[];
      };
      const rawText = data.choices?.[0]?.message?.content?.trim() ?? "";
      if (!rawText) return null;
      return JSON.parse(stripJsonCodeFence(rawText)) as unknown;
    } catch {
      return null;
    }
  };

  if (preferGemini) {
    const geminiResult = await tryGemini(configuredModel);
    if (geminiResult !== null) return geminiResult;
    return tryOpenAi("gpt-4.1-nano");
  }

  const openAiResult = await tryOpenAi(configuredModel);
  if (openAiResult !== null) return openAiResult;
  return tryGemini("gemini-2.5-flash-lite");
}

export async function analyzeCallLead(
  transcript: string,
  customSystemPrompt?: string,
): Promise<LeadAnalysisResult> {
  const effectivePrompt = (customSystemPrompt ?? "").trim() || DEFAULT_LEAD_ANALYZER_PROMPT;
  if (!transcript.trim()) {
    return {
      temperature: "cold",
      score: 0,
      summary: "No conversation transcript available.",
      reason: "Call ended without transcript content.",
      extractedDetails: {},
    };
  }

  if (env.googleApiKey || env.openaiApiKey) {
    const instruction = [
      "You are a precision lead qualification and dynamic data extraction engine for call transcripts.",
      "Follow the user's analyzer instructions strictly and output valid JSON only.",
      "",
      "USER ANALYZER SYSTEM PROMPT:",
      effectivePrompt,
      "",
      "REQUIRED JSON OUTPUT SCHEMA:",
      "{",
      '  "temperature": "hot" | "warm" | "cold",',
      '  "score": number (0 to 100),',
      '  "summary": "concise 1-2 sentence summary of the lead and call",',
      '  "reason": "clear explanation of why the lead is hot, warm, or cold",',
      '  "extractedDetails": {',
      '    "<snake_case_field_name>": "exact factual value stated by caller (omit fields not mentioned)"',
      "  }",
      "}",
      "",
      "RULES:",
      "1. Base classification and extractedDetails ONLY on what the human caller actually said or confirmed.",
      "2. extractedDetails keys are NOT fixed: dynamically create clear snake_case keys matching whatever information the user's system prompt asks to extract (and any other key lead facts stated by the caller).",
      "3. Omit or do not invent fields that were not discussed.",
    ].join("\n");

    const parsed = await requestAnalysisJson(instruction, transcript.slice(0, 30_000));
    if (parsed !== null) {
      return normalizeLeadAnalysisPayload(parsed);
    }
  }

  return localLeadAnalysis(transcript, effectivePrompt);
}

export async function analyzeAgentCalls(
  ownerId: string,
  agentId: string,
  options: {
    systemPrompt?: string;
    reanalyzeAll?: boolean;
    callId?: string;
    limit?: number;
  } = {},
) {
  const agent = await VoiceAgentModel.findOne({ _id: agentId, ownerId })
    .select("name leadAnalyzer")
    .lean();
  if (!agent) {
    throw new HttpError(404, "Voice agent not found.");
  }

  const effectivePrompt =
    (options.systemPrompt ?? agent.leadAnalyzer?.systemPrompt ?? "").trim()
    || DEFAULT_LEAD_ANALYZER_PROMPT;

  const query: Record<string, unknown> = {
    ownerId,
    agentId: agent._id,
    "transcript.0": { $exists: true },
  };
  if (options.callId) {
    query._id = options.callId;
  } else if (!options.reanalyzeAll) {
    query["leadAnalysis.status"] = { $nin: ["completed"] };
  }

  const limit = Math.min(200, Math.max(1, Number(options.limit ?? 100)));
  const calls = await CallDetailRecordModel.find(query)
    .sort({ createdAt: -1 })
    .limit(limit)
    .select("_id transcript");

  let analyzedCount = 0;
  let failedCount = 0;
  const concurrency = 4;

  for (let i = 0; i < calls.length; i += concurrency) {
    const batch = calls.slice(i, i + concurrency);
    await Promise.all(
      batch.map(async (call) => {
        const transcript = (call.transcript ?? [])
          .map((item) => `${item.role}: ${item.text}`)
          .join("\n");
        try {
          const result = await analyzeCallLead(transcript, effectivePrompt);
          await CallDetailRecordModel.updateOne(
            { _id: call._id, ownerId },
            {
              $set: {
                leadAnalysis: {
                  temperature: result.temperature,
                  score: result.score,
                  summary: result.summary,
                  reason: result.reason,
                  extractedDetails: result.extractedDetails,
                  promptSnapshot: effectivePrompt.slice(0, 1000),
                  status: "completed",
                  error: "",
                  analyzedAt: new Date(),
                },
              },
            },
          );
          analyzedCount += 1;
        } catch (error) {
          failedCount += 1;
          await CallDetailRecordModel.updateOne(
            { _id: call._id, ownerId },
            {
              $set: {
                "leadAnalysis.status": "failed",
                "leadAnalysis.error": error instanceof Error ? error.message : String(error),
                "leadAnalysis.analyzedAt": new Date(),
              },
            },
          );
        }
      }),
    );
  }

  return {
    agentId: String(agent._id),
    analyzedCount,
    failedCount,
    totalMatched: calls.length,
  };
}

export const DEFAULT_WHATSAPP_LEAD_ANALYZER_PROMPT = `Analyze this WhatsApp conversation (including any flow selections, forms, or booked appointments) and classify the contact as a Hot, Warm, or Cold lead:
- Hot Lead (score 75-100): Contact booked or requested an appointment, confirmed a date/time slot, asked to proceed with purchase/visit/onboarding, or requested a payment link/callback soon.
- Warm Lead (score 40-74): Contact asked about pricing, fees, location, services, or brochures, engaged in multi-turn Q&A, or asked to follow up later.
- Cold Lead (score 0-39): Contact declined, opted out (STOP), is unrelated, or sent only a brief greeting with no follow-up or intent.

Extract any factual details shared or booked (for example: caller_name, interest, appointment_booked, appointment_date, appointment_slot, budget, location, preferred_date, next_step). Only extract details stated or confirmed in the conversation or booking record.`;

function phoneVariantsFor(phone: string): string[] {
  const trimmed = String(phone || "").trim();
  const digits = trimmed.replace(/\D/g, "");
  const list = new Set<string>();
  if (trimmed) list.add(trimmed);
  if (digits) {
    list.add(digits);
    list.add(`+${digits}`);
  }
  return [...list];
}

function formatAppointmentIstDate(dateValue?: Date | string | null): string {
  if (!dateValue) return "";
  try {
    return new Intl.DateTimeFormat("en-IN", {
      timeZone: "Asia/Kolkata",
      dateStyle: "medium",
    }).format(new Date(dateValue));
  } catch {
    return "";
  }
}

export type WhatsAppConversationContextPack = {
  channelLabel: string;
  transcript: Array<{ role: "user" | "assistant"; text: string; timestamp?: string }>;
  analysisInput: string;
  deterministicDetails: Record<string, unknown>;
  messageCount: number;
  hasInbound: boolean;
  hasAppointment: boolean;
  hasForm: boolean;
};

export async function buildWhatsAppConversationContextPack(
  ownerId: string,
  conversation: {
    _id: unknown;
    contactPhone?: string;
    contactName?: string;
    activeFlowId?: string;
    activeFlowContext?: unknown;
    assignedAgentId?: string;
    tags?: string[];
  },
): Promise<WhatsAppConversationContextPack> {
  const convId = new Types.ObjectId(String(conversation._id));
  const phoneVariants = phoneVariantsFor(conversation.contactPhone || "");

  const [msgs, reminders, forms] = await Promise.all([
    WhatsAppMessageModel.find({ ownerId, conversationId: convId })
      .sort({ createdAt: 1 })
      .limit(80)
      .select("direction senderPhone content type createdAt campaignId")
      .lean(),
    WhatsAppAppointmentReminderModel.find({
      ownerId,
      $or: [
        { conversationId: convId },
        ...(phoneVariants.length ? [{ contactPhone: { $in: phoneVariants } }] : []),
      ],
    })
      .sort({ createdAt: -1 })
      .limit(3)
      .lean(),
    phoneVariants.length
      ? WhatsAppFormSubmissionModel.find({ ownerId, contactPhone: { $in: phoneVariants } })
        .sort({ submittedAt: -1 })
        .limit(3)
        .lean()
      : Promise.resolve([]),
  ]);

  const transcript = msgs
    .map((m) => ({
      role: (m.direction === "inbound" ? "user" : "assistant") as "user" | "assistant",
      text: String(m.content || "").trim(),
      timestamp: m.createdAt ? new Date(m.createdAt).toISOString() : undefined,
    }))
    .filter((m) => m.text && m.text !== "[Interactive response]");

  const flowCtx = (conversation.activeFlowContext &&
    typeof conversation.activeFlowContext === "object" &&
    !Array.isArray(conversation.activeFlowContext))
    ? (conversation.activeFlowContext as Record<string, unknown>)
    : {};

  const hasAppointment = reminders.length > 0;
  const hasForm = forms.length > 0;
  const hasAd = Boolean(String(flowCtx.adHeadline || flowCtx.adSourceId || "").trim());
  const usedFlow = Boolean(conversation.activeFlowId) || msgs.some((m) => String(m.senderPhone || "").includes("Flow"));
  const usedChatbot = Boolean(conversation.assignedAgentId) || msgs.some((m) => {
    const sender = String(m.senderPhone || "");
    return m.direction === "outbound" && sender && !sender.includes("Mobile App") && !sender.includes("Flow") && sender !== "Agent";
  });
  const usedAutomation = msgs.some((m) => Boolean(m.campaignId) || String(m.senderPhone || "").includes("Automation"));

  const channelLabel = hasAppointment
    ? "WhatsApp Appointment"
    : hasForm
      ? "WhatsApp Form"
      : hasAd
        ? "WhatsApp Ad"
        : usedFlow
          ? "WhatsApp Flow"
          : usedChatbot
            ? "WhatsApp Chatbot"
            : usedAutomation
              ? "WhatsApp Automation"
              : "WhatsApp Chat";

  const deterministicDetails: Record<string, unknown> = {
    whatsapp_source: channelLabel,
  };

  const flowName = String(flowCtx.patient_name || flowCtx.name || flowCtx.customer_name || "").trim();
  const reminderName = String(reminders[0]?.contactName || "").trim();
  const rawContactName = String(conversation.contactName || "").trim();
  const cleanContactName =
    reminderName ||
    flowName ||
    (rawContactName && !/^(customer|whatsapp customer)$/i.test(rawContactName) ? rawContactName : "");
  if (cleanContactName) deterministicDetails.caller_name = cleanContactName;

  if (reminders[0]) {
    deterministicDetails.appointment_booked = "Yes";
    const istDate = formatAppointmentIstDate(reminders[0].appointmentAt);
    if (istDate) deterministicDetails.appointment_date = istDate;
    if (reminders[0].slotLabel) deterministicDetails.appointment_slot = reminders[0].slotLabel;
  }
  if (flowCtx.adHeadline) {
    deterministicDetails.ad_campaign = String(flowCtx.adHeadline).slice(0, 160);
  }

  const flowFacts: string[] = [];
  for (const [k, v] of Object.entries(flowCtx)) {
    if (!v || k.startsWith("_") || k.endsWith("_id") || k === "adSourceId" || k === "ctwaClid") continue;
    const textVal = String(v).trim();
    if (!textVal || /^(hi|ok)$/i.test(textVal)) continue;
    flowFacts.push(`${k}: ${textVal}`);
  }
  for (const formSub of forms) {
    const dataObj = formSub.data && typeof formSub.data === "object" ? (formSub.data as Record<string, unknown>) : {};
    for (const [k, v] of Object.entries(dataObj)) {
      if (v !== null && v !== undefined && String(v).trim()) {
        flowFacts.push(`form_${k}: ${String(v).trim()}`);
      }
    }
  }

  const contextNotes: string[] = [];
  if (reminders[0]) {
    contextNotes.push(
      `user: [CONFIRMED APPOINTMENT BOOKED] Name: ${cleanContactName || "Customer"}, Date: ${deterministicDetails.appointment_date || reminders[0].appointmentAt}, Slot: ${reminders[0].slotLabel || "Scheduled"}`,
    );
  }
  if (flowFacts.length > 0) {
    contextNotes.push(`user: [WHATSAPP FLOW/FORM INPUTS] ${flowFacts.join(" | ")}`);
  }

  const analysisInput = [
    ...transcript.map((item) => `${item.role}: ${item.text}`),
    ...contextNotes,
  ].join("\n");

  return {
    channelLabel,
    transcript,
    analysisInput,
    deterministicDetails,
    messageCount: msgs.length,
    hasInbound: msgs.some((m) => m.direction === "inbound"),
    hasAppointment,
    hasForm,
  };
}

export async function analyzeSingleWhatsAppConversation(
  ownerId: string,
  conversationId: string,
  customPrompt?: string,
) {
  const conv = await WhatsAppConversationModel.findOne({ _id: conversationId, ownerId }).lean();
  if (!conv) return null;

  const [pack, waConfig] = await Promise.all([
    buildWhatsAppConversationContextPack(ownerId, conv),
    WhatsAppAgentConfigModel.findOne({ ownerId }).select("leadAnalyzer").lean(),
  ]);

  if (!pack.analysisInput.trim() || (!pack.hasInbound && !pack.hasAppointment && !pack.hasForm)) {
    return null;
  }

  const effectivePrompt =
    (customPrompt ?? waConfig?.leadAnalyzer?.systemPrompt ?? "").trim() ||
    DEFAULT_WHATSAPP_LEAD_ANALYZER_PROMPT;

  try {
    const result = await analyzeCallLead(pack.analysisInput, effectivePrompt);
    const mergedDetails = {
      ...result.extractedDetails,
      ...pack.deterministicDetails,
    };
    const finalTemp = pack.hasAppointment && result.temperature !== "hot" ? "hot" : result.temperature;
    const finalScore = pack.hasAppointment && result.score < 85 ? 90 : result.score;

    const leadAnalysis = {
      temperature: finalTemp,
      score: finalScore,
      summary: result.summary,
      reason: pack.hasAppointment && result.temperature !== "hot"
        ? `Confirmed WhatsApp appointment booked (${pack.deterministicDetails.appointment_date || ""} ${pack.deterministicDetails.appointment_slot || ""}).`.trim()
        : result.reason,
      extractedDetails: mergedDetails,
      promptSnapshot: effectivePrompt.slice(0, 1000),
      status: "completed" as const,
      error: "",
      analyzedAt: new Date(),
    };

    await WhatsAppConversationModel.updateOne(
      { _id: conv._id, ownerId },
      { $set: { leadAnalysis } },
    );
    return leadAnalysis;
  } catch (error) {
    await WhatsAppConversationModel.updateOne(
      { _id: conv._id, ownerId },
      {
        $set: {
          "leadAnalysis.status": "failed",
          "leadAnalysis.error": error instanceof Error ? error.message : String(error),
          "leadAnalysis.analyzedAt": new Date(),
        },
      },
    );
    throw error;
  }
}

export async function analyzeWhatsAppConversations(
  ownerId: string,
  options: {
    systemPrompt?: string;
    reanalyzeAll?: boolean;
    conversationId?: string;
    limit?: number;
  } = {},
) {
  const waConfig = await WhatsAppAgentConfigModel.findOne({ ownerId }).select("leadAnalyzer").lean();
  const effectivePrompt =
    (options.systemPrompt ?? waConfig?.leadAnalyzer?.systemPrompt ?? "").trim() ||
    DEFAULT_WHATSAPP_LEAD_ANALYZER_PROMPT;

  const limit = Math.min(200, Math.max(1, Number(options.limit ?? 100)));

  let convQuery: Record<string, unknown>;
  if (options.conversationId) {
    convQuery = { _id: options.conversationId, ownerId };
  } else {
    const [inboundConvIds, reminderConvIds] = await Promise.all([
      WhatsAppMessageModel.distinct("conversationId", { ownerId, direction: "inbound" }),
      WhatsAppAppointmentReminderModel.distinct("conversationId", { ownerId }),
    ]);
    const eligibleIds = Array.from(new Set([...inboundConvIds, ...reminderConvIds].filter(Boolean)));
    convQuery = {
      ownerId,
      $or: [
        ...(eligibleIds.length ? [{ _id: { $in: eligibleIds } }] : []),
        { activeFlowId: { $nin: ["", null] } },
      ],
      ...(options.reanalyzeAll ? {} : { "leadAnalysis.status": { $ne: "completed" } }),
    };
  }

  const conversations = await WhatsAppConversationModel.find(convQuery)
    .sort({ lastMessageTimestamp: -1 })
    .limit(limit)
    .select("_id")
    .lean();

  let analyzedCount = 0;
  let failedCount = 0;
  const concurrency = 4;

  for (let i = 0; i < conversations.length; i += concurrency) {
    const batch = conversations.slice(i, i + concurrency);
    await Promise.all(
      batch.map(async (conv) => {
        try {
          const res = await analyzeSingleWhatsAppConversation(ownerId, String(conv._id), effectivePrompt);
          if (res) analyzedCount += 1;
        } catch {
          failedCount += 1;
        }
      }),
    );
  }

  return {
    agentId: "whatsapp:all",
    analyzedCount,
    failedCount,
    totalMatched: conversations.length,
  };
}
