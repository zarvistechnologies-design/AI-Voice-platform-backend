import { env } from "../config/env.js";
import { CallDetailRecordModel } from "../models/CallDetailRecord.js";
import { CampaignLeadModel } from "../models/CampaignLead.js";
import { VoiceAgentModel } from "../models/VoiceAgent.js";
import {
  normalizeGeminiRealtimeModel,
  normalizeOpenAIRealtimeModel,
} from "./modelCatalog.js";
import { calculateCallCost } from "./modelPricingService.js";
import {
  analyzeCallLead,
  DEFAULT_LEAD_ANALYZER_PROMPT,
  requestAnalysisJson,
} from "./leadAnalyzerService.js";
import { syncBookingFollowUpFromCall } from "./followUpSchedulerService.js";

function rounded(value: number) {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function normalizeRealtimeModel(provider: string, model: string) {
  if (provider === "gemini") return normalizeGeminiRealtimeModel(model);
  if (provider === "openai") return normalizeOpenAIRealtimeModel(model);
  return model;
}

function localAnalysis(transcript: string) {
  const text = transcript.toLowerCase();
  const positive = ["thank", "great", "helpful", "perfect", "yes", "resolved", "excellent"].filter((word) => text.includes(word)).length;
  const negative = ["angry", "bad", "problem", "cancel", "frustrated", "no", "failed", "complaint"].filter((word) => text.includes(word)).length;
  const score = Math.max(-1, Math.min(1, (positive - negative) / Math.max(2, positive + negative)));
  const tags = [
    ...(text.includes("appointment") || text.includes("book") ? ["appointment"] : []),
    ...(text.includes("price") || text.includes("cost") || text.includes("billing") ? ["billing"] : []),
    ...(text.includes("support") || text.includes("problem") ? ["support"] : []),
    ...(text.includes("cancel") ? ["cancellation"] : []),
  ];
  return {
    score: Math.round(score * 100) / 100,
    label: score > 0.2 ? "positive" : score < -0.2 ? "negative" : "neutral",
    tags,
  } as const;
}

async function aiAnalysis(transcript: string) {
  if (!env.enablePostCallAiAnalysis || (!env.googleApiKey && !env.openaiApiKey)) return null;
  const parsed = (await requestAnalysisJson(
    "Return JSON only with sentimentScore from -1 to 1, sentimentLabel positive|neutral|negative, and tags as a short string array.",
    transcript.slice(0, 30000),
  )) as {
    sentimentScore?: number;
    sentimentLabel?: "positive" | "neutral" | "negative";
    tags?: string[];
  } | null;
  if (!parsed || !Number.isFinite(parsed.sentimentScore) || !parsed.sentimentLabel) return null;
  return {
    score: Math.max(-1, Math.min(1, Number(parsed.sentimentScore))),
    label: parsed.sentimentLabel,
    tags: Array.isArray(parsed.tags) ? parsed.tags.map(String).slice(0, 10) : [],
  };
}

type ExtractionField = {
  key: string;
  label: string;
  type: "string" | "number" | "boolean" | "date" | "enum";
  description?: string;
  required?: boolean;
  options?: string[];
};

function firstMatch(text: string, patterns: RegExp[]) {
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match?.[1]) return match[1].trim().slice(0, 240);
  }
  return "";
}

export function inferOutcome(text: string, options: string[] = []) {
  const normalized = text.toLowerCase();
  const candidates = [
    [/(not interested|do not call|don't call|stop calling|unsubscribe|opt out|interested nahi|dilchaspi nahi|call mat|dubara call (?:mat|nahi)|दिलचस्पी नहीं|फोन मत|कॉल मत)/, "not_interested"],
    [/(booking failed|appointment failed|could not book|unable to book)/, "follow_up"],
    [/(voicemail|missed|no answer|not available)/, "missed"],
    [/(call back|follow up|later|tomorrow|next week|kal baat|baad mein|baad me|phir call|कल बात|बाद में|फिर कॉल)/, "follow_up"],
    [/(book|appointment|schedule|interested|qualified|demo|meeting)/, "qualified"],
    [/(resolved|done|thank|perfect|completed)/, "resolved"],
  ] as const;
  const inferred = candidates.find(([pattern]) => pattern.test(normalized))?.[1] ?? "";
  if (!inferred) return null;
  return options.length && !options.includes(inferred) ? null : inferred;
}

export function normalizedCampaignOutcome(input: {
  structuredOutput: unknown;
  tags: string[];
  transcript?: string;
  callbackRequested?: boolean;
  voicemailDetected: boolean;
  status: string;
  endReason: string;
}) {
  if (
    input.tags.some((tag) => /opt.?out|do.?not.?call|unsubscribe/i.test(tag)) ||
    /opt.?out|do.?not.?call|unsubscribe/i.test(input.endReason)
  ) {
    return "not_interested" as const;
  }
  if (input.callbackRequested) return "follow_up" as const;
  if (input.voicemailDetected || input.tags.includes("voicemail")) return "missed" as const;
  const structured =
    input.structuredOutput && typeof input.structuredOutput === "object" && !Array.isArray(input.structuredOutput)
      ? input.structuredOutput as Record<string, unknown>
      : {};
  const raw = String(structured.outcome ?? structured.disposition ?? structured.result ?? "")
    .trim()
    .toLowerCase()
    .replaceAll("-", "_")
    .replaceAll(" ", "_");
  if (["qualified", "booked", "appointment_booked", "interested", "meeting_booked"].includes(raw)) {
    return "qualified" as const;
  }
  if (["follow_up", "callback", "needs_callback", "call_back"].includes(raw)) {
    return "follow_up" as const;
  }
  if (["resolved", "completed", "success", "successful"].includes(raw)) return "resolved" as const;
  if (["missed", "voicemail", "no_answer", "unanswered"].includes(raw)) return "missed" as const;
  if (["not_interested", "declined", "rejected", "do_not_call", "opted_out"].includes(raw)) {
    return "not_interested" as const;
  }
  if (input.status === "failed" && /not.?answered|no.?answer|voicemail/i.test(input.endReason)) {
    return "missed" as const;
  }
  const inferred = inferOutcome(input.transcript ?? "");
  if (inferred) return inferred;
  return "unknown" as const;
}

export function campaignOutcomeCitation(
  transcript: Array<{ itemId?: string; role?: string; text?: string }>,
  outcome: ReturnType<typeof normalizedCampaignOutcome>,
) {
  if (outcome === "unknown" || outcome === "missed") return { quote: "", itemId: "" };
  const userItems = transcript.filter((item) => item.role === "user" && String(item.text ?? "").trim());
  const match = [...userItems].reverse().find((item) => inferOutcome(String(item.text ?? "")) === outcome);
  if (!match) return { quote: "", itemId: "" };
  return {
    quote: String(match.text ?? "").trim().slice(0, 1000),
    itemId: String(match.itemId ?? "").trim().slice(0, 200),
  };
}

export async function backfillCampaignOutcomes(
  campaignId: unknown,
  ownerId: string,
  limit = 500,
  completedOnly = false,
) {
  const leads = await CampaignLeadModel.find({
    campaignId,
    ownerId,
    ...(completedOnly ? { status: "completed" } : {}),
    outcomeEvidence: { $nin: ["system_confirmed", "human_reviewed"] },
    $or: [{ outcome: "unknown" }, { outcome: { $exists: false } }],
  })
    .sort(completedOnly ? { updatedAt: -1 } : { row: 1 })
    .limit(Math.max(1, Math.min(1000, limit)))
    .select("_id")
    .lean();
  if (!leads.length) return 0;

  const calls = await CallDetailRecordModel.find({
    campaignId,
    ownerId,
    campaignLeadId: { $in: leads.map((lead) => lead._id) },
    status: { $in: ["completed", "failed", "cancelled"] },
  })
    .sort({ createdAt: -1 })
    .select(
      "_id campaignLeadId status endReason tags voicemailDetected structuredOutput callbackRequested transcript",
    )
    .lean();
  const latestByLead = new Map<string, (typeof calls)[number]>();
  for (const call of calls) {
    const key = String(call.campaignLeadId ?? "");
    if (key && !latestByLead.has(key)) latestByLead.set(key, call);
  }

  const operations = leads.flatMap((lead) => {
    const call = latestByLead.get(String(lead._id));
    if (!call) return [];
    const outcome = normalizedCampaignOutcome({
      structuredOutput: call.structuredOutput,
      tags: call.tags ?? [],
      transcript: (call.transcript ?? [])
        .filter((item) => item.role === "user")
        .map((item) => item.text)
        .join("\n"),
      callbackRequested: call.callbackRequested,
      voicemailDetected: call.voicemailDetected,
      status: call.status,
      endReason: call.endReason,
    });
    if (outcome === "unknown") return [];
    const citation = campaignOutcomeCitation(call.transcript ?? [], outcome);
    return [{
      updateOne: {
        filter: {
          _id: lead._id,
          ownerId,
          outcomeEvidence: { $nin: ["system_confirmed", "human_reviewed"] },
          $or: [{ outcome: "unknown" }, { outcome: { $exists: false } }],
        },
        update: {
          $set: {
            outcome,
            outcomeEvidence: "inferred" as const,
            outcomeCallId: call._id,
            outcomeUpdatedAt: new Date(),
            outcomeEvidenceQuote: citation.quote,
            outcomeEvidenceItemId: citation.itemId,
          },
        },
      },
    }];
  });
  if (!operations.length) return 0;
  const result = await CampaignLeadModel.bulkWrite(operations, { ordered: false });
  return result.modifiedCount;
}

const NEUTRAL_ENUM_OPTION_PRIORITY: ReadonlyArray<RegExp> = [
  /^not asked$/i,
  /^not mentioned$/i,
  /^no response$/i,
  /^missed$/i,
  /^unknown$/i,
  /^not stated$/i,
  /^not decided$/i,
  /^(?:none|n\/a|unspecified|not available|not applicable)$/i,
];

const NEUTRAL_ENUM_OPTION_PATTERN =
  /^(?:no response|not asked|not mentioned|not decided|not stated|not available|not applicable|unspecified|unknown|none|n\/a|missed)$/i;

export function extractCallerTranscript(transcript: string): string {
  const lines = transcript.split(/\r?\n/);
  const hasRolePrefixes = lines.some((line) => /^(?:user|assistant|system)\s*:/i.test(line.trim()));
  if (!hasRolePrefixes) {
    return transcript.replace(/\s+/g, " ").trim();
  }
  const callerLines: string[] = [];
  let activeRole: "user" | "assistant" | "system" | "unknown" = "unknown";
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^user\s*:/i.test(line)) {
      activeRole = "user";
      const content = line.replace(/^user\s*:\s*/i, "").trim();
      if (content) callerLines.push(content);
      continue;
    }
    if (/^(?:assistant|system)\s*:/i.test(line)) {
      activeRole = /^assistant\s*:/i.test(line) ? "assistant" : "system";
      continue;
    }
    if (activeRole === "user") {
      callerLines.push(line);
    }
  }
  return callerLines.join(" ").replace(/\s+/g, " ").trim();
}

export function neutralEnumFallback(options: string[] = []): string | null {
  for (const priorityPattern of NEUTRAL_ENUM_OPTION_PRIORITY) {
    const match = options.find((option) => priorityPattern.test(String(option ?? "").trim()));
    if (match) return match;
  }
  for (const option of options) {
    const lower = String(option ?? "").trim().toLowerCase();
    if (
      lower.includes("not asked") ||
      lower.includes("not mentioned") ||
      lower.includes("no response") ||
      lower.includes("not decided") ||
      lower === "unknown"
    ) {
      return option;
    }
  }
  return null;
}

function escapeRegex(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function matchEnumOptionFromCallerText(callerLower: string, options: string[] = []): string | null {
  if (!callerLower || !options.length) return null;
  const nonNeutralCandidates = options
    .map((option) => String(option ?? "").trim())
    .filter((option) => option && !NEUTRAL_ENUM_OPTION_PATTERN.test(option))
    .sort((a, b) => b.length - a.length);

  for (const option of nonNeutralCandidates) {
    const phrase = option.toLowerCase().replaceAll("_", " ").replace(/\s+/g, " ").trim();
    if (!phrase || phrase.length < 2) continue;
    const pattern = new RegExp(`\\b${escapeRegex(phrase)}\\b`, "i");
    if (pattern.test(callerLower)) {
      return option;
    }
  }
  return null;
}

function inferPriority(text: string, options: string[] = []) {
  const normalized = text.toLowerCase();
  const value =
    /(urgent|emergency|immediately|as soon as possible|asap)/.test(normalized)
      ? "urgent"
      : /(problem|complaint|angry|cancel|failed)/.test(normalized)
        ? "high"
        : !normalized.trim() || /(later|whenever|low priority|not interested|no thanks|okay)/.test(normalized)
          ? "low"
          : "low";
  if (!options.length) return value;
  if (options.includes(value)) return value;
  return neutralEnumFallback(options);
}

export function localStructuredOutput(
  transcript: string,
  fields: ExtractionField[],
  call: { callerNumber?: string; calledNumber?: string; status?: string; durationSeconds?: number },
) {
  // Ground regex fallback strictly on human caller turns so assistant pitch lines
  // (e.g. "क्या आप interested हैं?", "personal ya business") never taint extracted fields.
  const callerText = extractCallerTranscript(transcript);
  const callerLower = callerText.toLowerCase();
  const output: Record<string, unknown> = {};
  const email = firstMatch(callerText, [/\b([A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,})\b/i]);
  const phone = firstMatch(callerText, [/(\+?\d[\d\s().-]{7,}\d)/]) || call.callerNumber || "";
  const date = firstMatch(callerText, [
    /\b(today|tomorrow|next (?:monday|tuesday|wednesday|thursday|friday|saturday|sunday))\b/i,
    /\b(\d{1,2}[/-]\d{1,2}(?:[/-]\d{2,4})?)\b/,
  ]);

  for (const field of fields) {
    const key = field.key.toLowerCase();
    if (key.includes("outcome")) {
      const inferred = inferOutcome(callerLower, field.options);
      output[field.key] = inferred ?? (!callerText && field.options?.includes("missed") ? "missed" : neutralEnumFallback(field.options));
    } else if (key.includes("priority") || key.includes("urgency")) {
      output[field.key] = inferPriority(callerLower, field.options);
    } else if (key.includes("caller") && key.includes("name")) {
      output[field.key] = firstMatch(callerText, [
        /\bmy name is ([A-Za-z][A-Za-z\s.'-]{1,80})/i,
        /\bthis is ([A-Za-z][A-Za-z\s.'-]{1,80})/i,
        /\bi am ([A-Za-z][A-Za-z\s.'-]{1,80})/i,
      ]);
    } else if (key.includes("intent") || key.includes("reason")) {
      output[field.key] =
        callerLower.includes("appointment") || callerLower.includes("book")
          ? "appointment"
          : callerLower.includes("price") || callerLower.includes("cost")
            ? "pricing"
            : callerLower.includes("support") || callerLower.includes("problem")
              ? "support"
              : callerLower.includes("cancel")
                ? "cancellation"
                : "";
    } else if (key.includes("next")) {
      output[field.key] =
        callerLower.includes("call back") || callerLower.includes("follow up")
          ? "follow_up"
          : callerLower.includes("book") || callerLower.includes("appointment")
            ? "schedule_appointment"
            : callerLower.includes("email")
              ? "send_email"
              : "";
    } else if (key.includes("email")) {
      output[field.key] = email;
    } else if (key.includes("phone")) {
      output[field.key] = phone;
    } else if (field.type === "date" || key.includes("date") || key.includes("time")) {
      output[field.key] = date;
    } else if (field.type === "number") {
      const value = firstMatch(callerText, [/\b(\d+(?:\.\d+)?)\b/]);
      output[field.key] = value ? Number(value) : null;
    } else if (field.type === "boolean") {
      if (/\b(yes|confirmed|agree|agreed|haan|ha)\b/i.test(callerText)) {
        output[field.key] = true;
      } else if (/\b(no|not|never|decline|declined|refuse|refused|nahi)\b/i.test(callerText)) {
        output[field.key] = false;
      } else {
        output[field.key] = null;
      }
    } else if (field.type === "enum" && field.options?.length) {
      output[field.key] =
        matchEnumOptionFromCallerText(callerLower, field.options) ?? neutralEnumFallback(field.options);
    } else if (key.includes("location") || key.includes("city") || key.includes("area")) {
      output[field.key] = firstMatch(callerText, [
        /\b(?:in|at|around|for)\s+([A-Za-z0-9\s,.-]{2,40})(?:\s+city|\s+area|[;.]|$)/i,
        /\b(?:location|place|city|area)(?:\s+is|\s*:\s*|\s+in)?\s+([A-Za-z0-9\s,.-]{2,40})/i,
      ]);
    } else if (key.includes("budget") || key.includes("price") || key.includes("cost")) {
      output[field.key] = firstMatch(callerText, [
        /\b(?:budget|price|range)(?:\s+of|\s+is|\s*:\s*|\s*~)?\s*([₹$€£A-Za-z0-9\s,.-]{2,30})/i,
        /\b(\d+(?:\.\d+)?\s*(?:crore|cr|lakh|lac|k|million|thousand))/i,
      ]);
    } else if (key.includes("visit") || key.includes("reservation") || key.includes("stay") || key.includes("appointment")) {
      output[field.key] = date;
    } else {
      output[field.key] = "";
    }
  }

  return output;
}

export function normalizeStructuredOutput(
  raw: Record<string, unknown>,
  fields: ExtractionField[],
): Record<string, unknown> {
  const normalized: Record<string, unknown> = {};
  for (const field of fields) {
    const val = raw[field.key];
    if (field.type === "enum" && field.options?.length) {
      if (typeof val === "string") {
        const trimmed = val.trim();
        const exact = field.options.find(
          (option) => option.trim().toLowerCase() === trimmed.toLowerCase(),
        );
        if (exact) {
          normalized[field.key] = exact;
          continue;
        }
      }
      normalized[field.key] = neutralEnumFallback(field.options);
      continue;
    }
    if (field.type === "boolean") {
      if (typeof val === "boolean") {
        normalized[field.key] = val;
      } else if (typeof val === "string") {
        const lower = val.trim().toLowerCase();
        normalized[field.key] = lower === "true" || lower === "yes" ? true : lower === "false" || lower === "no" ? false : null;
      } else {
        normalized[field.key] = null;
      }
      continue;
    }
    if (field.type === "number") {
      if (val === null || val === undefined || val === "") {
        normalized[field.key] = null;
      } else {
        const num = Number(val);
        normalized[field.key] = Number.isFinite(num) ? num : null;
      }
      continue;
    }
    if (val === null || val === undefined) {
      normalized[field.key] = "";
    } else {
      const str = String(val).trim();
      normalized[field.key] = /^(null|none|n\/a|unknown)$/i.test(str) ? "" : str.slice(0, 1000);
    }
  }
  return normalized;
}

export async function aiStructuredOutput(transcript: string, fields: ExtractionField[]) {
  if ((!env.googleApiKey && !env.openaiApiKey) || fields.length === 0) return null;
  if (process.env.DISABLE_POST_CALL_AI_ANALYSIS === "true") return null;
  const systemPrompt = [
    "You are a strict, high-precision factual data extraction engine for telephone call transcripts.",
    "Your absolute priority is 100% FACTUAL ACCURACY. Output valid JSON only.",
    "",
    "MANDATORY EXTRACTION RULES (Must be strictly followed):",
    "1. CALLER GROUNDING & SHORT CALLS: Extract ONLY data that the human CALLER explicitly, unambiguously, and affirmatively stated or confirmed during the call. Minimal acknowledgments ('Okay', 'Hello', 'Hmm', 'Yes speak') or isolated unclear words/numbers do NOT indicate interest, priority, or caller intent — leave `intent` null/empty and do not mark as 'follow_up' or 'qualified' when no real two-way conversation occurred.",
    "2. NO ASSISTANT CONTAMINATION: Never copy product names, offers, options, examples, or suggestions mentioned ONLY by the AI assistant (for example in an outbound pitch) into `intent`, `use_of_fund`, or any other field unless the human caller explicitly stated or confirmed them.",
    "3. FIELD DESCRIPTIONS & ZERO GUESSWORK: Follow each field's `description` rules strictly. If a field was not explicitly stated by the caller, or was vague, or was declined, NEVER guess or pick affirmative/default options. If an enum field includes an explicit unknown/negative option (e.g. 'Not asked', 'Not mentioned', 'No Response', 'missed', 'Not decided'), use that matching option; otherwise output null.",
    "4. HUMAN CALLER NAME: Extract the human caller's actual name ONLY if the caller gave their personal name. Never extract the name of the assistant, receptionist, clinic, or doctor as the caller name.",
    "5. CONCRETE SPECIFICITY: Avoid vague conversational words like 'interested', 'maybe', 'later', 'soon', 'sometime'. Output exact, specific details (e.g. '₹2.5 Crore', 'Bandra West', 'Root Canal', '2026-09-26 11:30 AM').",
    "6. DATA TYPES & FORMATTING:",
    "   - string: Concise, clean text without conversational filler words or quotes (empty string or null if not stated).",
    "   - number: Pure numeric values only (e.g. 2500000).",
    "   - boolean: true ONLY if caller explicitly agreed/confirmed; false if caller explicitly declined; null if not discussed.",
    "   - enum: Must strictly match one of the allowed options. Follow the field description; if caller intent was not expressed, choose the appropriate unknown/no-response option from options (if provided) or null.",
    "7. OUTCOMES:",
    "   - 'qualified': Caller explicitly met required criteria and committed to next step or appointment.",
    "   - 'follow_up': Caller explicitly asked for a callback, requested time to think, or needs human staff follow-up.",
    "   - 'resolved': Caller's inquiry was fully answered with no further action required.",
    "   - 'not_interested': Caller declined, refused, or stated they do not want the service.",
    "   - 'missed': Call was hung up, silent, voicemail, or ended before any meaningful customer conversation took place (including calls with only greetings or 1-2 unclear words).",
  ].join("\n");

  const parsed = await requestAnalysisJson(
    systemPrompt,
    JSON.stringify({
      fields: fields.map((field) => ({
        key: field.key,
        type: field.type,
        description: field.description || field.label,
        options: field.options ?? [],
        required: Boolean(field.required),
      })),
      transcript: transcript.slice(0, 30000),
    }),
  );
  return parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? normalizeStructuredOutput(parsed as Record<string, unknown>, fields)
    : null;
}

function usageRecords(value: unknown) {
  return Array.isArray(value)
    ? value.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object" && !Array.isArray(item))
    : [];
}

function positiveUsageNumber(value: unknown) {
  const number = Number(value ?? 0);
  return Number.isFinite(number) && number > 0 ? number : 0;
}

function hasRealtimeAudioUsage(modelUsage: Record<string, unknown>[], llmProvider: string, llmModel: string) {
  const configuredModel = `${llmProvider}:${llmModel}`.toLowerCase();
  return (
    configuredModel.includes("realtime") ||
    configuredModel.includes("live") ||
    modelUsage.some((item) =>
      item.type === "llm_usage" &&
      (positiveUsageNumber(item.inputAudioTokens) > 0 || positiveUsageNumber(item.outputAudioTokens) > 0),
    )
  );
}

function reportedSttAudioSeconds(modelUsage: Record<string, unknown>[]) {
  return modelUsage
    .filter((item) => item.type === "stt_usage")
    .reduce((sum, item) => sum + positiveUsageNumber(item.audioDurationMs) / 1000, 0);
}

export function fallbackDurationSeconds(call: { durationSeconds?: number; startedAt?: Date | null; endedAt?: Date | null }) {
  if (call.durationSeconds && call.durationSeconds > 0) return call.durationSeconds;
  // createdAt is when dialing/setup began, not when the customer answered.
  // Falling back to it turns an unanswered SIP timeout into fake talk time.
  if (!call.startedAt) return 0;
  const end = call.endedAt ?? new Date();
  return Math.max(0, Math.round((end.getTime() - call.startedAt.getTime()) / 1000));
}

export async function finalizeCallIntelligence(
  roomName: string,
  options: { terminalDataRevision?: number; terminalFinalizationToken?: string } = {},
) {
  const ownershipFilter = typeof options.terminalDataRevision === "number"
    ? {
        terminalDataRevision: options.terminalDataRevision,
        terminalFinalizationStatus: "processing",
        terminalFinalizationToken: options.terminalFinalizationToken ?? "",
      }
    : {};
  const call = await CallDetailRecordModel.findOne({
    livekitRoomName: roomName,
    ...ownershipFilter,
  });
  if (!call) return null;
  const modelUsage = usageRecords(call.modelUsage);
  const billableDurationSeconds = fallbackDurationSeconds(call);
  if (call.durationSeconds <= 0 && billableDurationSeconds > 0) {
    call.durationSeconds = billableDurationSeconds;
  }
  const sttSecondsFromUsage = reportedSttAudioSeconds(modelUsage);
  const shouldEstimateSttSeconds =
    call.sttSeconds <= 0 &&
    sttSecondsFromUsage <= 0 &&
    billableDurationSeconds > 0 &&
    Boolean(call.sttProvider && call.sttModel) &&
    !hasRealtimeAudioUsage(modelUsage, call.llmProvider, call.llmModel);
  const billableSttSeconds = shouldEstimateSttSeconds ? billableDurationSeconds : call.sttSeconds;
  if (shouldEstimateSttSeconds) {
    call.sttSeconds = billableSttSeconds;
    modelUsage.push({
      type: "stt_usage",
      provider: call.sttProvider,
      model: call.sttModel,
      audioDurationMs: Math.round(billableSttSeconds * 1000),
      estimated: true,
      note: "Estimated from call duration because provider did not report STT audio usage.",
    });
    call.modelUsage = modelUsage;
  }
  // For realtime calls, the SDK may overwrite llmModel with the underlying model name
  // (e.g. "gpt-4.1") during recordCallUsage. Use realtimeModel/realtimeProvider and the
  // isRealtime flag so calculateCallCost re-prices every usage item at the configured
  // realtime model. Pipeline calls also store realtimeModel as configuration history,
  // so that field alone must never switch billing/display into realtime mode.
  const isRealtimeCall =
    call.pipelineMode === "realtime" ||
    hasRealtimeAudioUsage(modelUsage, call.llmProvider, call.llmModel);
  const billingLlmProvider = isRealtimeCall ? (call.realtimeProvider || call.llmProvider) : call.llmProvider;
  const billingLlmModel = isRealtimeCall
    ? normalizeRealtimeModel(billingLlmProvider, call.realtimeModel || call.llmModel)
    : call.llmModel;

  call.costBreakdown = calculateCallCost({
    llmProvider: billingLlmProvider,
    llmModel: billingLlmModel,
    llmInputTokens: call.llmInputTokens,
    llmOutputTokens: call.llmOutputTokens,
    llmTokens: call.llmTokens,
    sttProvider: call.sttProvider,
    sttModel: call.sttModel,
    sttLanguage: call.language,
    sttSeconds: billableSttSeconds,
    sttInputTokens: call.sttInputTokens,
    sttOutputTokens: call.sttOutputTokens,
    ttsProvider: call.ttsProvider,
    ttsModel: call.ttsModel,
    ttsVoice: call.ttsVoice,
    ttsCharacters: call.ttsCharacters,
    ttsAudioSeconds: call.ttsAudioSeconds,
    ttsInputTokens: call.ttsInputTokens,
    ttsOutputTokens: call.ttsOutputTokens,
    durationSeconds: billableDurationSeconds,
    modelUsage,
    isRealtime: isRealtimeCall,
  });

  const transcript = call.transcript.map((item) => `${item.role}: ${item.text}`).join("\n");
  const callerTranscript = call.transcript
    .filter((item) => item.role === "user")
    .map((item) => item.text)
    .join("\n");
  if (call.transcript.length) {
    const analysis = (await aiAnalysis(transcript)) ?? localAnalysis(transcript);
    call.sentimentScore = analysis.score;
    call.sentimentLabel = analysis.label;
    call.tags = [...new Set([...call.tags, ...analysis.tags])];

    const agent = await VoiceAgentModel.findById(call.agentId).select("analysisPlan leadAnalyzer");
    const fields = (agent?.analysisPlan?.fields ?? []) as ExtractionField[];
    if (agent?.analysisPlan?.enabled && fields.length) {
      call.structuredOutputStatus = "pending";
      try {
        const existingStructuredOutput =
          call.structuredOutput && typeof call.structuredOutput === "object" && !Array.isArray(call.structuredOutput)
            ? (call.structuredOutput as Record<string, unknown>)
            : {};
        const extractedStructuredOutput =
          (await aiStructuredOutput(transcript, fields)) ??
          localStructuredOutput(transcript, fields, {
            callerNumber: call.callerNumber,
            calledNumber: call.calledNumber,
            status: call.status,
            durationSeconds: call.durationSeconds,
          });
        const mergedOutput: Record<string, unknown> = { ...extractedStructuredOutput };
        for (const [k, v] of Object.entries(existingStructuredOutput)) {
          if (v !== "" && v !== null && v !== undefined) {
            mergedOutput[k] = v;
          }
        }
        call.structuredOutput = mergedOutput;
        call.structuredOutputStatus = "completed";
        call.structuredOutputError = "";
      } catch (error) {
        call.structuredOutputStatus = "failed";
        call.structuredOutputError = error instanceof Error ? error.message : String(error);
      }
    } else {
      call.structuredOutputStatus = "skipped";
    }

    if (agent?.leadAnalyzer?.enabled !== false) {
      const effectiveLeadPrompt =
        agent?.leadAnalyzer?.systemPrompt?.trim() || DEFAULT_LEAD_ANALYZER_PROMPT;
      try {
        const leadResult = await analyzeCallLead(transcript, effectiveLeadPrompt);
        call.set("leadAnalysis", {
          temperature: leadResult.temperature,
          score: leadResult.score,
          summary: leadResult.summary,
          reason: leadResult.reason,
          extractedDetails: leadResult.extractedDetails,
          promptSnapshot: effectiveLeadPrompt.slice(0, 1000),
          status: "completed",
          error: "",
          analyzedAt: new Date(),
        });
      } catch (leadError) {
        call.set("leadAnalysis", {
          temperature: "",
          summary: "",
          reason: "",
          extractedDetails: {},
          promptSnapshot: effectiveLeadPrompt.slice(0, 1000),
          status: "failed",
          error: leadError instanceof Error ? leadError.message : String(leadError),
          analyzedAt: new Date(),
        });
      }
    } else {
      call.set("leadAnalysis.status", "skipped");
    }
  } else {
    call.structuredOutputStatus = "skipped";
    call.set("leadAnalysis.status", "skipped");
  }
  const intelligence: Record<string, unknown> = {
    durationSeconds: call.durationSeconds,
    sttSeconds: call.sttSeconds,
    modelUsage: call.modelUsage,
    costBreakdown: call.costBreakdown,
    tags: call.tags,
    structuredOutput: call.structuredOutput,
    structuredOutputStatus: call.structuredOutputStatus,
    structuredOutputError: call.structuredOutputError,
    leadAnalysis: call.leadAnalysis,
  };
  if (typeof call.sentimentScore === "number") intelligence.sentimentScore = call.sentimentScore;
  if (call.sentimentLabel) intelligence.sentimentLabel = call.sentimentLabel;

  const persisted = await CallDetailRecordModel.updateOne(
    { _id: call._id, ...ownershipFilter },
    { $set: intelligence },
    { runValidators: true },
  );
  if (persisted.matchedCount !== 1) return null;
  await syncBookingFollowUpFromCall(String(call._id)).catch((err) => {
    console.warn("Auto follow-up sync from call failed:", err instanceof Error ? err.message : err);
  });
  if (call.campaignLeadId) {
    const outcome = normalizedCampaignOutcome({
      structuredOutput: call.structuredOutput,
      tags: call.tags,
      transcript: callerTranscript,
      callbackRequested: call.callbackRequested,
      voicemailDetected: call.voicemailDetected,
      status: call.status,
      endReason: call.endReason,
    });
    const citation = campaignOutcomeCitation(call.transcript, outcome);
    await CampaignLeadModel.updateOne(
      {
        _id: call.campaignLeadId,
        ownerId: call.ownerId,
        outcomeEvidence: { $nin: ["system_confirmed", "human_reviewed"] },
        ...(outcome === "unknown"
          ? { $or: [{ outcome: "unknown" }, { outcome: { $exists: false } }] }
          : {}),
      },
      {
        $set: {
          outcome,
          outcomeEvidence: outcome === "unknown" ? "unknown" : "inferred",
          outcomeCallId: call._id,
          outcomeUpdatedAt: new Date(),
          outcomeEvidenceQuote: citation.quote,
          outcomeEvidenceItemId: citation.itemId,
        },
      },
    );
  }
  return CallDetailRecordModel.findById(call._id);
}
