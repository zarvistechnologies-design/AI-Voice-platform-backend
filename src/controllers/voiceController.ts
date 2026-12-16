import { randomUUID } from "node:crypto";
import type { Request, Response } from "express";
import { isValidObjectId, startSession, type ClientSession } from "mongoose";
import { SIPTransport } from "@livekit/protocol";

import { env } from "../config/env.js";
import type { AuthenticatedRequest } from "../middleware/auth.js";
import {
  assertWhiteLabelAgentModelAccess,
  assertWhiteLabelPublicCallCapacity,
  type WhiteLabelEntitledRequest,
} from "../middleware/whiteLabelEntitlements.js";
import { OrganizationModel } from "../models/Organization.js";
import { PhoneNumberModel } from "../models/PhoneNumber.js";
import { ReleasedMasterNumberModel } from "../models/ReleasedMasterNumber.js";
import { WhiteLabelSubscriptionModel } from "../models/WhiteLabelSubscription.js";
import {
  providerModels,
  voiceAgentLimits,
  VoiceAgentModel,
  type VoiceAgentDocument,
} from "../models/VoiceAgent.js";
import {
  configureVobizLiveKitOutbound,
  createInboundRoute,
  finalizeInboundRoute,
  getAgentDispatchHealth,
  getAgentRuntimeSnapshot,
  createWebCallToken,
  livekitConfiguration,
  removeInboundRoute,
  removePhoneNumberRouting,
  reconcileOpenCallRecordsForAgent,
  rollbackInboundRoute,
  outboundTrunkIdForProvider,
  startOutboundCall,
  ensureLiveKitOutboundTrunk,
  inferredLiveKitSipUri,
} from "../services/livekitService.js";
import {
  connectVobiz,
  disconnectVobiz,
  getMasterVobizConfig,
  getVobizCredentials,
  getVobizIntegration,
  resolveVobizCredentialsForOrg,
} from "../services/integrationService.js";
import {
  deductWalletForPhoneNumber,
  ensureCreditWallet,
  refundWalletForPhoneNumber,
} from "../services/billingService.js";
import {
  configureVobizLiveKitInbound,
  findVobizOwnedNumber,
  findVobizOwnedNumberWithAccount,
  listVobizInventory,
  listVobizOwnedNumbers,
  purchaseVobizNumber,
  unassignVobizNumberFromTrunk,
  VobizPurchaseUnconfirmedError,
  type VobizCredentials,
  type VobizNumber,
} from "../services/vobizService.js";
import {
  ensureExotelNumberMappedToTrunk,
  ensurePlivoNumberRouting,
  ensureTwilioNumberRouting,
  verifyExotelNumber,
  verifyPlivoNumber,
  verifyTwilioNumber,
} from "../services/telephonyProviderService.js";
import { HttpError } from "../utils/httpError.js";
import { normalizeE164 } from "../utils/phoneNumber.js";
import { decryptSecret, encryptSecret } from "../utils/secretCrypto.js";
import { assertCallCapacity } from "../services/billingService.js";
import { CallDetailRecordModel } from "../models/CallDetailRecord.js";
import { recordAuditLog } from "../services/auditLogService.js";
import { executeWebhookTool, objectArgs } from "../services/agentToolService.js";
import {
  removeDigitalBotManagedTools,
  stripDigitalBotAppointmentInstruction,
} from "../services/digitalBotToolPolicy.js";
import { AgentCampaignSlotModel } from "../models/AgentCampaignSlot.js";
import { NativeAppointmentModel } from "../models/NativeAppointment.js";
import { NativeWorkflowRecordModel } from "../models/NativeWorkflowRecord.js";
import { ScheduledFollowUpModel } from "../models/ScheduledFollowUp.js";
import {
  normalizeAutoFollowUpConfig,
  parseClock24h,
  resolveNaturalBookingDate,
  scheduleBookingFollowUp,
} from "../services/followUpSchedulerService.js";
import { resolveZonedDate, safeIanaTimezone } from "../utils/zonedTime.js";
import { cloneAgentKnowledge, deleteAgentKnowledge } from "../services/knowledgeService.js";
import { missingPricingForStack } from "../services/modelPricingService.js";
import { effectiveCallLanguage, organizationCallCapacity } from "../services/callRecordService.js";
import { razorpayConfigured } from "../services/razorpayService.js";
import {
  CONCURRENCY_SLOT_PRICE_INR,
  DEFAULT_FREE_CONCURRENCY,
  publicConcurrencyPacks,
} from "../config/planCatalog.js";
import { googleSpreadsheetId, createGoogleSpreadsheet } from "../services/googleWorkspaceService.js";
import { strictAutomaticLanguageSwitchingError } from "../services/languageSwitchingService.js";
import {
  ensureElevenLabsVoiceInstalled,
  normalizeGeminiRealtimeModel,
  normalizeOpenAIRealtimeModel,
} from "../services/modelCatalog.js";
import {
  cachedDashboardRead,
  invalidateDashboardCache,
} from "../services/dashboardCacheService.js";
import {
  phoneNumberConflictError,
  releasePhoneNumberOwnership,
  reservePhoneNumber,
  type PhoneNumberReservationLease,
} from "../services/phoneNumberReservationService.js";
import {
  acquirePhoneNumberMutation,
  adoptPhoneNumberMutation,
  phoneNumberMutationLeaseExpiry,
} from "../services/phoneNumberMutationService.js";
import { acquirePhoneNumberCallAdmission } from "../services/phoneNumberCallAdmissionService.js";
import {
  inferCountryFromPhone,
  NUMBER_RENEWAL_PERIOD_MS,
  putMasterNumberInReleasedPool,
} from "../services/phoneNumberLifecycleService.js";
import {
  assertAgentModelsAllowed,
  defaultAgentModelStack,
  filterModelCatalogForAccess,
  normalizeAgentModels,
  type WhiteLabelModelAccess,
} from "../services/whiteLabelModelAccessService.js";
import { assertGuidedIntegrationReady, buildGuidedAgent, guidedAgentTemplates, type GuidedIntegrationMode } from "../services/guidedAgentTemplates.js";
import { assertManagedSetupReady, guidedAgentProvisioning } from "../services/guidedAgentProvisioningService.js";
import { CustomVoiceModel } from "../models/CustomVoice.js";

const agentTemplates = {
  support: { name: "Customer Support", team: "Support", prompt: "You are a calm customer support specialist. Diagnose the caller's issue, explain each next step clearly, and escalate when needed.", firstMessage: "Hello, you have reached support. How can I help today?" },
  appointments: { name: "Appointment Scheduler", team: "Scheduling", prompt: "You schedule appointments efficiently. Ask for the caller's preferred time, use Calendly tools when available, and confirm all details.", firstMessage: "Hello, I can help schedule your appointment. What day works best?" },
  leads: { name: "Lead Qualifier", team: "Sales", prompt: "You qualify inbound leads conversationally. Learn their needs, timeline, budget, and decision process, then summarize the opportunity.", firstMessage: "Hello, thanks for your interest. May I ask a few quick questions about what you need?" },
  faq: { name: "FAQ Assistant", team: "Information", prompt: "Answer questions using only the approved knowledge documents. If the answer is not available, offer a human handoff.", firstMessage: "Hello, what can I help you find today?" },
} as const;

function ownerId(request: AuthenticatedRequest) {
  if (!request.user || !request.organization) {
    throw new HttpError(401, "Authentication required.");
  }
  return request.organization.id;
}

function requestModelAccess(request: AuthenticatedRequest) {
  return (request as WhiteLabelEntitledRequest).whiteLabelSubscription?.modelAccess;
}

function filterVoiceConfigForRequest<T extends { modelCatalog: unknown }>(
  request: AuthenticatedRequest,
  configuration: T,
) {
  const access = requestModelAccess(request);
  return access
    ? { ...configuration, modelCatalog: filterModelCatalogForAccess(configuration.modelCatalog, access) }
    : configuration;
}

function assertAgentPricingReady(agent: VoiceAgentDocument) {
  const missing = missingPricingForStack({
    pipelineMode: agent.pipelineMode,
    realtimeProvider: agent.realtimeProvider,
    realtimeModel: agent.realtimeModel,
    llmProvider: agent.llmProvider,
    llmModel: agent.llmModel,
    sttProvider: agent.sttProvider,
    sttModel: agent.sttModel,
    ttsProvider: agent.ttsProvider,
    ttsModel: agent.ttsModel,
    language: effectiveCallLanguage(agent),
  });
  if (!missing.length) return;
  throw new HttpError(
    409,
    `Exact pricing is missing for ${missing.map((item) => `${item.provider}/${item.model}`).join(", ")}. Choose a priced model or add an exact MODEL_PRICING_OVERRIDES_JSON entry.`,
  );
}

function assertStrictAutomaticLanguageSwitchingReady(agent: VoiceAgentDocument) {
  if (!agent.multilingualEnabled || !agent.languageSwitchingEnabled) return;
  const message = strictAutomaticLanguageSwitchingError(agent);
  if (message) throw new HttpError(400, message);
}

function agentAuditSnapshot(agent: VoiceAgentDocument) {
  return {
    id: agent.id,
    name: agent.name,
    team: agent.team,
    status: agent.status,
    phone: agent.phone,
    language: agent.language,
    multilingualEnabled: agent.multilingualEnabled,
    languageSwitchingEnabled: agent.languageSwitchingEnabled,
    supportedLanguages: agent.supportedLanguages,
    pipelineMode: agent.pipelineMode,
    realtimeProvider: agent.realtimeProvider,
    llmProvider: agent.llmProvider,
    sttProvider: agent.sttProvider,
    ttsProvider: agent.ttsProvider,
    maxConcurrentCalls: agent.maxConcurrentCalls,
    businessHoursEnabled: agent.businessHoursEnabled,
    version: agent.version,
  };
}

function phoneAuditSnapshot(phone: unknown) {
  const raw = phone && typeof phone === "object" && "toObject" in phone
    ? (phone as { toObject(): Record<string, unknown> }).toObject()
    : phone as Record<string, unknown> | null;
  if (!raw) return {};
  const agent = raw.agentId && typeof raw.agentId === "object"
    ? raw.agentId as Record<string, unknown>
    : null;
  return {
    id: String(raw._id ?? ""),
    number: raw.number,
    label: raw.label,
    direction: raw.direction,
    status: raw.status,
    provider: raw.provider,
    agentId: agent?._id ? String(agent._id) : String(raw.agentId ?? ""),
  };
}

function cleanText(value: unknown, fallback = "") {
  const text = typeof value === "string" ? value.trim() : "";
  return text || fallback;
}

function cleanLanguageList(value: unknown) {
  return Array.isArray(value)
    ? [...new Set(value.map((item) => cleanText(item)).filter((item) => item && item !== "Multilingual"))]
    : [];
}

function primaryLanguageFromInput(languageValue: unknown, supportedLanguagesValue: unknown, fallback = "English") {
  const language = cleanText(languageValue, fallback);
  if (language && language !== "Multilingual") return language;
  return cleanLanguageList(supportedLanguagesValue)[0] || fallback;
}

function normalizedSupportedLanguages(primaryLanguage: string, supportedLanguagesValue: unknown) {
  const configured = cleanLanguageList(supportedLanguagesValue).slice(0, 12);
  const primary = primaryLanguage || configured[0] || "English";
  return [
    primary,
    ...configured.filter((value) => value !== primary),
  ].slice(0, 12);
}

function safeTimezone(value: unknown, fallback = "UTC") {
  const timezone = cleanText(value, fallback);
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone }).format(new Date());
    return timezone;
  } catch {
    return fallback;
  }
}

function normalizeDomain(value: unknown) {
  const raw = cleanText(value).toLowerCase().replace(/\/+$/g, "");
  if (!raw) return "";
  try {
    const parsed = new URL(raw.includes("://") ? raw : `https://${raw}`);
    return parsed.host.replace(/^www\./, "");
  } catch {
    return raw.replace(/^https?:\/\//, "").replace(/^www\./, "").split("/")[0];
  }
}

function originFromRequest(request: Request) {
  const body = request.body as Record<string, unknown> | undefined;
  const fromBody = cleanText(body?.parentOrigin ?? body?.origin);
  const fromQuery = cleanText(request.query.parentOrigin ?? request.query.origin);
  const fromHeader = cleanText(request.get("origin")) || cleanText(request.get("referer"));
  return fromBody || fromQuery || fromHeader;
}

function widgetMetadata(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([key]) => /^[a-zA-Z][a-zA-Z0-9_]{0,79}$/.test(key))
      .map(([key, item]) => [key, typeof item === "string" ? item.slice(0, 500) : item])
      .slice(0, 50),
  );
}

function requireE164(value: unknown) {
  const number = normalizeE164(value);
  if (!number) {
    throw new HttpError(
      400,
      "Include the destination country code, for example +12525550123 or +919876543210.",
    );
  }
  return number;
}

function phoneDirection(value: unknown): "Inbound" | "Outbound" | "Both" {
  return value === "Inbound" || value === "Outbound" || value === "Both" ? value : "Both";
}

function telephonyProvider(value: unknown): "Twilio" | "Exotel" | "Vobiz" | "Plivo" | "SIP" {
  const provider = cleanText(value, "Vobiz").toLowerCase();
  if (provider === "twilio") return "Twilio";
  if (provider === "exotel") return "Exotel";
  if (provider === "vobiz") return "Vobiz";
  if (provider === "plivo" || provider === "plivio") return "Plivo";
  if (provider === "sip" || provider === "custom sip" || provider === "custom_sip" || provider === "byoc") return "SIP";
  throw new HttpError(400, "Choose Twilio, Exotel, Plivo, Vobiz, or Custom SIP as the telephony provider.");
}

async function runMongoTransaction<T>(work: (session: ClientSession) => Promise<T>) {
  const session = await startSession();
  try {
    const result = await session.withTransaction(() => work(session));
    if (result === null || result === undefined) {
      throw new Error("MongoDB transaction completed without a result.");
    }
    return result;
  } finally {
    await session.endSession();
  }
}

async function markPhoneRouteNeedsSetup(
  phoneMutation: Awaited<ReturnType<typeof acquirePhoneNumberMutation>>,
  event: string,
) {
  try {
    await phoneMutation.updateLocked({
      $set: {
        status: "Needs setup",
        inboundTrunkId: "",
        dispatchRuleId: "",
      },
    });
    return true;
  } catch (error) {
    console.error(JSON.stringify({
      event,
      phoneNumberId: phoneMutation.phone.id,
      error: error instanceof Error ? error.message : String(error),
    }));
    return false;
  }
}

function recoveredVobizNumber(value: Record<string, unknown> | null, e164: string) {
  if (!value || value.e164 !== e164 || typeof value.id !== "string") return null;
  return value as VobizNumber;
}

function isDuplicateKeyError(error: unknown) {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === 11000);
}

async function rethrowPhoneNumberWriteError(error: unknown, userId: string, number: string): Promise<never> {
  if (isDuplicateKeyError(error)) throw await phoneNumberConflictError(userId, number);
  throw error;
}

async function recordPostCommitAudit(
  request: AuthenticatedRequest,
  input: Parameters<typeof recordAuditLog>[1],
) {
  try {
    await recordAuditLog(request, input);
  } catch (error) {
    // The primary mutation has already committed. Report success truthfully
    // and surface the audit failure to production logs for repair/alerting.
    console.error(JSON.stringify({
      event: "post-commit-audit-write-failed",
      action: input.action,
      resource: input.resource,
      resourceId: input.resourceId ?? "",
      error: error instanceof Error ? error.message : String(error),
    }));
  }
}

function validateAgentText(field: "prompt" | "firstMessage", value: string) {
  const limit = voiceAgentLimits[field];
  if (value.length > limit) {
    throw new HttpError(
      400,
      `${field === "prompt" ? "Prompt" : "First message"} must be ${limit.toLocaleString("en-US")} characters or fewer.`,
    );
  }
  return value;
}

function isHttpUrl(value: string) {
  try {
    return ["http:", "https:"].includes(new URL(value).protocol);
  } catch {
    return false;
  }
}

function optionalUrl(value: unknown) {
  const normalized = cleanText(value);
  if (normalized && !isHttpUrl(normalized)) throw new HttpError(400, "Webhook URLs must use HTTP or HTTPS.");
  return normalized;
}

const toolNamePattern = /^[a-zA-Z][a-zA-Z0-9_]{1,79}$/;
const keyNamePattern = /^[a-zA-Z][a-zA-Z0-9_]{0,79}$/;
const headerNamePattern = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const blockedToolHeaders = new Set(["connection", "content-length", "host", "transfer-encoding"]);
const toolMethods = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
const toolParameterTypes = ["string", "number", "boolean", "object"] as const;
const maxToolParameters = 50;
const analysisFieldTypes = ["string", "number", "boolean", "date", "enum"] as const;
const firstMessageModes = ["assistant-speaks-first", "user-speaks-first", "model-generated"] as const;

function sanitizeToolHeaders(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > 30) throw new HttpError(400, "A tool can have at most 30 headers.");
  return Object.fromEntries(
    entries.flatMap(([rawKey, rawValue]) => {
      const key = rawKey.trim();
      if (!key) return [];
      if (!headerNamePattern.test(key)) {
        throw new HttpError(400, "Tool header names must be valid HTTP header names.");
      }
      if (blockedToolHeaders.has(key.toLowerCase())) {
        throw new HttpError(400, `Tool header ${key} cannot be set manually.`);
      }
      const value = cleanText(rawValue).slice(0, 1000);
      return value ? [[key, value]] : [];
    }),
  );
}

function sanitizeToolParameter(raw: unknown) {
  const parameter = raw as Record<string, unknown>;
  const id = cleanText(parameter._id);
  const name = cleanText(parameter.name);
  if (!keyNamePattern.test(name)) {
    throw new HttpError(400, "Tool parameter names must start with a letter and contain only letters, numbers, and underscores.");
  }
  const type = toolParameterTypes.includes(parameter.type as typeof toolParameterTypes[number])
    ? parameter.type as typeof toolParameterTypes[number]
    : "string";
  return {
    ...(isValidObjectId(id) ? { _id: id } : {}),
    name,
    type,
    description: cleanText(parameter.description).slice(0, 500),
    required: parameter.required === true,
  };
}

function sanitizeTool(raw: unknown) {
  const tool = raw as Record<string, unknown>;
  const id = cleanText(tool._id);
  const name = cleanText(tool.name);
  const url = cleanText(tool.url || tool.webhook);
  if (!toolNamePattern.test(name)) {
    throw new HttpError(400, "Tool names must contain only letters, numbers, and underscores.");
  }
  if (!isHttpUrl(url)) throw new HttpError(400, `Tool ${name} needs a valid HTTP or HTTPS URL.`);
  const method = toolMethods.includes(tool.method as typeof toolMethods[number])
    ? tool.method as typeof toolMethods[number]
    : "POST";
  const rawParameters = Array.isArray(tool.parameters) ? tool.parameters : tool.params;
  const parameters = Array.isArray(rawParameters)
    ? rawParameters.slice(0, maxToolParameters).map(sanitizeToolParameter)
    : [];
  if (Array.isArray(rawParameters) && rawParameters.length > maxToolParameters) {
    throw new HttpError(400, `Tool ${name} can have at most ${maxToolParameters} parameters.`);
  }
  const messages = Array.isArray(tool.messages)
    ? tool.messages.map((message) => cleanText(message).slice(0, 500)).filter(Boolean).slice(0, 5)
    : [];
  return {
    ...(isValidObjectId(id) ? { _id: id } : {}),
    name,
    description: cleanText(tool.description).slice(0, 500),
    method,
    url,
    headers: sanitizeToolHeaders(tool.headers || tool.header),
    timeoutSeconds: Math.min(30, Math.max(1, Number(tool.timeoutSeconds ?? tool.timeout) || 8)),
    enabled: tool.enabled !== false,
    parameters,
    runAfterCall: tool.triggerOnCallerIntent === "whatsapp_details" ? false : tool.runAfterCall === true || tool.run_after_call === true,
    triggerOnCallerIntent: tool.triggerOnCallerIntent === "whatsapp_details" ? "whatsapp_details" : "",
    executeAfterMessage: tool.executeAfterMessage === true || tool.execute_after_message === true,
    excludeSessionId: tool.excludeSessionId === false || tool.exclude_session_id === false ? false : true,
    messages,
  };
}

function sanitizeAnalysisField(raw: unknown) {
  const field = raw as Record<string, unknown>;
  const id = cleanText(field._id);
  const key = cleanText(field.key);
  const label = cleanText(field.label, key);
  if (!keyNamePattern.test(key)) {
    throw new HttpError(400, "Analysis field keys must start with a letter and contain only letters, numbers, and underscores.");
  }
  if (!label) throw new HttpError(400, "Analysis fields need a label.");
  const type = analysisFieldTypes.includes(field.type as typeof analysisFieldTypes[number])
    ? field.type as typeof analysisFieldTypes[number]
    : "string";
  const options = Array.isArray(field.options)
    ? [...new Set(field.options.map((option) => cleanText(option)).filter(Boolean))]
        .slice(0, 30)
        .map((option) => option.slice(0, 80))
    : [];
  return {
    ...(isValidObjectId(id) ? { _id: id } : {}),
    key,
    label: label.slice(0, 120),
    type,
    description: cleanText(field.description).slice(0, 500),
    required: field.required === true,
    options,
  };
}

function sanitizeDtmf(value: unknown) {
  const normalized = cleanText(value).replace(/\s+/g, "");
  if (normalized && !/^[0-9*#wWpP,]+$/.test(normalized)) {
    throw new HttpError(400, "DTMF sequence can only contain digits, *, #, commas, and w/p pause characters.");
  }
  return normalized.slice(0, 80);
}

async function applyAdvancedAgentSettings(agent: VoiceAgentDocument, body: Record<string, unknown>) {
  for (const [field, min, max] of [["maxConcurrentCalls", 1, 100], ["voiceSpeed", 0.5, 2], ["voicePitch", -10, 10]] as const) {
    if (typeof body[field] === "number") agent.set(field, Math.min(max, Math.max(min, body[field])));
  }
  if (firstMessageModes.includes(body.firstMessageMode as typeof firstMessageModes[number])) {
    const mode = body.firstMessageMode as typeof firstMessageModes[number];
    agent.set("firstMessageMode", mode);
    agent.set("behavior.userStartsFirst", mode === "user-speaks-first");
  }
  if (["low", "medium", "high"].includes(String(body.interruptionSensitivity))) agent.set("interruptionSensitivity", body.interruptionSensitivity);
  if (["none", "office", "cafe", "street"].includes(String(body.backgroundNoise))) agent.set("backgroundNoise", body.backgroundNoise);
  if (typeof body.callbackEmail === "string") agent.callbackEmail = body.callbackEmail.trim();
  if (typeof body.multilingualEnabled === "boolean") {
    agent.multilingualEnabled = body.multilingualEnabled;
  }
  if (typeof body.languageSwitchingEnabled === "boolean") {
    agent.languageSwitchingEnabled = body.multilingualEnabled !== false && body.languageSwitchingEnabled;
  }
  if (!agent.multilingualEnabled) agent.languageSwitchingEnabled = false;
  if (agent.multilingualEnabled) {
    const supportedSource = Array.isArray(body.supportedLanguages)
      ? body.supportedLanguages
      : agent.supportedLanguages;
    const existingPrimary = agent.language && agent.language !== "Multilingual"
      ? agent.language
      : agent.supportedLanguages.find((value) => value && value !== "Multilingual") || "English";
    const primaryLanguage = primaryLanguageFromInput(body.language, supportedSource, existingPrimary);
    agent.language = primaryLanguage;
    agent.supportedLanguages = normalizedSupportedLanguages(primaryLanguage, supportedSource);
  } else if (Array.isArray(body.supportedLanguages)) {
    agent.supportedLanguages = normalizedSupportedLanguages(agent.language, body.supportedLanguages);
  }
  if (typeof body.businessHoursEnabled === "boolean") agent.businessHoursEnabled = body.businessHoursEnabled;
  if (typeof body.businessHours === "object" && body.businessHours) {
    const hours = body.businessHours as Record<string, unknown>;
    if (typeof hours.timezone === "string") agent.set("businessHours.timezone", safeTimezone(hours.timezone));
    if (Array.isArray(hours.schedule)) {
      agent.set("businessHours.schedule", hours.schedule.map((raw) => {
        const item = raw as Record<string, unknown>;
        return {
          day: ["sun", "mon", "tue", "wed", "thu", "fri", "sat"].includes(String(item.day)) ? item.day : "mon",
          enabled: item.enabled !== false,
          start: /^\d{2}:\d{2}$/.test(String(item.start)) ? item.start : "09:00",
          end: /^\d{2}:\d{2}$/.test(String(item.end)) ? item.end : "17:00",
        };
      }).slice(0, 7));
    }
  }
  const behavior = typeof body.behavior === "object" && body.behavior ? body.behavior as Record<string, unknown> : {};
  const booleanBehavior = [
    "interruptions",
    "userStartsFirst",
    "autoFillResponses",
    "agentCanTerminate",
    "voicemailHandling",
    "dtmfDial",
  ] as const;
  for (const field of booleanBehavior) {
    if (typeof behavior[field] === "boolean") agent.set(`behavior.${field}`, behavior[field]);
  }
  if (typeof body.firstMessageMode !== "string" && typeof behavior.userStartsFirst === "boolean") {
    agent.set("firstMessageMode", behavior.userStartsFirst ? "user-speaks-first" : "assistant-speaks-first");
  }
  const numberBehavior = {
    responseDelayMs: [0, 5000],
    maxCallDurationSeconds: [30, 7200],
    maxIdleSeconds: [5, 600],
  } as const;
  for (const [field, [min, max]] of Object.entries(numberBehavior)) {
    const value = behavior[field];
    if (typeof value === "number") agent.set(`behavior.${field}`, Math.min(max, Math.max(min, value)));
  }
  for (const field of ["transferPhone", "transferMessage", "timezone", "voicemailMessage"] as const) {
    if (typeof behavior[field] === "string") {
      agent.set(`behavior.${field}`, field === "timezone" ? safeTimezone(behavior[field]) : behavior[field].trim());
    }
  }
  if (["leave-message", "hangup"].includes(String(behavior.voicemailAction))) {
    agent.set("behavior.voicemailAction", behavior.voicemailAction);
  }
  if (["fast", "balanced", "patient"].includes(String(behavior.endpointingMode))) {
    agent.set("behavior.endpointingMode", behavior.endpointingMode);
  }
  if ("dtmfSequence" in behavior) agent.set("behavior.dtmfSequence", sanitizeDtmf(behavior.dtmfSequence));

  const callSettings =
    typeof body.callSettings === "object" && body.callSettings
      ? body.callSettings as Record<string, unknown>
      : {};
  for (const field of ["recordingEnabled", "doNotCallDetection", "sessionContinuation", "memoryEnabled"] as const) {
    if (typeof callSettings[field] === "boolean") agent.set(`callSettings.${field}`, callSettings[field]);
  }

  if (Array.isArray(body.tools)) {
    if (body.tools.length > 20) throw new HttpError(400, "An agent can have at most 20 tools.");
    const existingManagedByById = new Map(
      agent.tools
        .map((tool) => {
          const id = String((tool as typeof tool & { _id?: unknown })._id ?? "");
          return id && tool.managedBy ? [id, tool.managedBy] as const : null;
        })
        .filter((item): item is readonly [string, string] => Boolean(item)),
    );
    const nativeManagedTools = agent.tools.filter((tool) => tool.managedBy === "vozon").map((tool) => tool.toObject());
    const sanitizedTools = body.tools.map((rawTool) => {
      const tool = sanitizeTool(rawTool);
      const existingManagedBy = "_id" in tool && typeof tool._id === "string"
        ? existingManagedByById.get(tool._id)
        : "";
      return existingManagedBy ? { ...tool, managedBy: existingManagedBy } : tool;
    }).filter((tool) => !("managedBy" in tool) || tool.managedBy !== "vozon");
    agent.set("tools", [...nativeManagedTools, ...sanitizedTools]);
  }

  if (Array.isArray(body.knowledgeDocuments)) {
    if (body.knowledgeDocuments.length > 20) throw new HttpError(400, "An agent can have at most 20 knowledge documents.");
    agent.set(
      "knowledgeDocuments",
      body.knowledgeDocuments.map((raw) => {
        const document = raw as Record<string, unknown>;
        const id = cleanText(document._id);
        const name = cleanText(document.name);
        const content = cleanText(document.content);
        if (!name || !content) throw new HttpError(400, "Knowledge documents need a name and content.");
        return {
          ...(isValidObjectId(id) ? { _id: id } : {}),
          name,
          content,
          status: document.status === "disabled" ? "disabled" : "ready",
        };
      }),
    );
  }

  if (Array.isArray(body.dynamicVariables)) {
    agent.set(
      "dynamicVariables",
      [...new Set(body.dynamicVariables.map((value) => cleanText(value)).filter((value) => /^[a-zA-Z][a-zA-Z0-9_]{0,79}$/.test(value)))].slice(0, 50),
    );
  }
  if ("prefetchWebhook" in body) agent.prefetchWebhook = optionalUrl(body.prefetchWebhook);
  if ("endOfCallWebhook" in body) agent.endOfCallWebhook = optionalUrl(body.endOfCallWebhook);
  if (body.autoFollowUp && typeof body.autoFollowUp === "object") {
    const config = body.autoFollowUp as Record<string, unknown>;
    const normalized = normalizeAutoFollowUpConfig(
      config,
      agent.nativeAppointments?.timezone || "Asia/Kolkata",
    );
    if (normalized.targetAgentId) {
      if (!isValidObjectId(normalized.targetAgentId)) {
        throw new HttpError(400, "Choose a valid follow-up voice agent.");
      }
      const targetExists = await VoiceAgentModel.exists({
        _id: normalized.targetAgentId,
        ownerId: agent.ownerId,
      });
      if (!targetExists) {
        throw new HttpError(404, "Selected follow-up voice agent was not found.");
      }
    }
    if (typeof config.reminderTime === "string" && config.reminderTime.trim()
      && !/^([01]\d|2[0-3]):[0-5]\d$/.test(config.reminderTime.trim())) {
      throw new HttpError(400, "Follow-up reminder time must use HH:mm format (for example 08:00).");
    }
    agent.set("autoFollowUp", normalized);
  }
  if (body.googleCalendar && typeof body.googleCalendar === "object") {
    const config = body.googleCalendar as Record<string, unknown>;
    agent.set("googleCalendar.enabled", config.enabled === true);
    if (typeof config.calendarId === "string") agent.set("googleCalendar.calendarId", config.calendarId.trim());
    if (typeof config.calendarName === "string") agent.set("googleCalendar.calendarName", config.calendarName.trim());
    if (typeof config.timezone === "string") agent.set("googleCalendar.timezone", safeTimezone(config.timezone, "Asia/Kolkata"));
    if (typeof config.appointmentDurationMinutes === "number") {
      agent.set("googleCalendar.appointmentDurationMinutes", Math.min(480, Math.max(5, Math.round(config.appointmentDurationMinutes))));
    }
    if (config.enabled === true && !cleanText(config.calendarId)) throw new HttpError(400, "Choose a Google Calendar before enabling it.");
  }
  if (body.googleSheets && typeof body.googleSheets === "object") {
    const config = body.googleSheets as Record<string, unknown>;
    agent.set("googleSheets.enabled", config.enabled === true);
    if (typeof config.spreadsheetId === "string") {
      agent.set("googleSheets.spreadsheetId", googleSpreadsheetId(config.spreadsheetId));
    }
    for (const field of ["spreadsheetName", "sheetName"] as const) {
      if (typeof config[field] === "string") agent.set(`googleSheets.${field}`, config[field].trim());
    }
    const spreadsheetId = googleSpreadsheetId(cleanText(config.spreadsheetId));
    if (config.enabled === true && (!spreadsheetId || !cleanText(config.sheetName))) {
      throw new HttpError(400, "Choose a Google spreadsheet and sheet tab before enabling it.");
    }
    if (config.enabled === true && !/^[A-Za-z0-9_-]{10,}$/.test(spreadsheetId)) {
      throw new HttpError(400, "Enter a valid Google Sheet link or spreadsheet ID.");
    }
  }

  const analysisPlan =
    typeof body.analysisPlan === "object" && body.analysisPlan
      ? body.analysisPlan as Record<string, unknown>
      : {};
  if (typeof analysisPlan.enabled === "boolean") agent.set("analysisPlan.enabled", analysisPlan.enabled);
  if (Array.isArray(analysisPlan.fields)) {
    if (analysisPlan.fields.length > 20) throw new HttpError(400, "An analysis plan can have at most 20 fields.");
    agent.set("analysisPlan.fields", analysisPlan.fields.map(sanitizeAnalysisField));
  }

  const widget = typeof body.widget === "object" && body.widget ? body.widget as Record<string, unknown> : {};
  if (typeof widget.enabled === "boolean") agent.set("widget.enabled", widget.enabled);
  for (const field of ["publicKey", "buttonText", "accentColor"] as const) {
    if (typeof widget[field] === "string") agent.set(`widget.${field}`, widget[field].trim());
  }
  if (Array.isArray(widget.allowedDomains)) {
    agent.set("widget.allowedDomains", widget.allowedDomains.map((value) => cleanText(value)).filter(Boolean).slice(0, 20));
  }
  if (["light", "dark", "auto"].includes(String(widget.theme))) agent.set("widget.theme", widget.theme);
  if (["bottom-right", "bottom-left", "inline"].includes(String(widget.position))) agent.set("widget.position", widget.position);
}

async function findAgent(request: AuthenticatedRequest) {
  const agentId = request.params.agentId ?? request.body?.agentId;
  if (!isValidObjectId(agentId)) {
    throw new HttpError(404, "Voice agent not found.");
  }
  const agent = await VoiceAgentModel.findOne({
    _id: agentId,
    ownerId: ownerId(request),
  });
  if (!agent) {
    throw new HttpError(404, "Voice agent not found.");
  }
  return agent;
}

async function assertAgentAvailable(agent: VoiceAgentDocument, allowDraft: boolean) {
  if (agent.status === "Paused") throw new HttpError(409, "This agent is paused.");
  if (!allowDraft && agent.status !== "Live") throw new HttpError(409, "Set this agent to Live before handling phone calls.");
  assertAgentPricingReady(agent);
  if (agent.businessHoursEnabled && agent.businessHours?.schedule?.length) {
    const timezone = safeTimezone(agent.businessHours.timezone);
    const formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    const parts = Object.fromEntries(formatter.formatToParts(new Date()).map((part) => [part.type, part.value]));
    const day = String(parts.weekday ?? "").toLowerCase().slice(0, 3);
    const time = `${parts.hour}:${parts.minute}`;
    const schedule = agent.businessHours.schedule.find((item) => item.day === day);
    if (!schedule?.enabled || time < schedule.start || time > schedule.end) {
      throw new HttpError(409, "This agent is outside its configured business hours.");
    }
  }
  await reconcileOpenCallRecordsForAgent(agent);
  const [activeNonCampaignCalls, campaignSlots] = await Promise.all([
    CallDetailRecordModel.countDocuments({
      ownerId: agent.ownerId,
      agentId: agent._id,
      $or: [{ campaignId: null }, { campaignId: { $exists: false } }],
      status: { $in: ["initiated", "ringing", "active"] },
    }),
    AgentCampaignSlotModel.countDocuments({ agentId: agent._id, leasedUntil: { $gt: new Date() } }),
  ]);
  const active = activeNonCampaignCalls + campaignSlots;
  if (active >= agent.maxConcurrentCalls) {
    throw new HttpError(429, `This agent has reached its ${agent.maxConcurrentCalls} concurrent call limit.`);
  }
}

async function findPublicWidgetAgent(request: Request) {
  const agentId = cleanText(request.params.agentId ?? request.body?.agentId);
  const publicKey = cleanText(request.query.k ?? request.query.key ?? request.body?.publicKey);
  if (!isValidObjectId(agentId)) throw new HttpError(400, "Valid agentId is required.");
  if (!publicKey) throw new HttpError(401, "Widget public key is required.");

  const agent = await VoiceAgentModel.findById(agentId);
  if (!agent || !agent.widget?.enabled) {
    throw new HttpError(404, "Widget is not available.");
  }
  if (!agent.widget.publicKey || agent.widget.publicKey !== publicKey) {
    throw new HttpError(401, "Invalid widget key.");
  }
  const organization = await OrganizationModel.findById(agent.ownerId)
    .select("lifecycleStatus")
    .lean();
  if (!organization || organization.lifecycleStatus === "suspended" || organization.lifecycleStatus === "archived") {
    throw new HttpError(403, "This workspace is not active.");
  }

  const requestDomain = normalizeDomain(originFromRequest(request));
  const allowedDomains = (agent.widget.allowedDomains ?? []).map(normalizeDomain).filter(Boolean);
  if (allowedDomains.length && (!requestDomain || !allowedDomains.includes(requestDomain))) {
    throw new HttpError(403, "This domain is not allowed for this widget.");
  }

  return { agent, requestDomain };
}

export async function getPublicWidgetAgent(request: Request, response: Response) {
  const { agent } = await findPublicWidgetAgent(request);
  await assertAgentAvailable(agent, false);
  const widget = agent.widget!;
  response.json({
    agent: {
      id: agent.id,
      name: agent.name,
      enabled: widget.enabled,
      theme: widget.theme,
      position: widget.position,
      buttonText: widget.buttonText,
      accentColor: widget.accentColor,
    },
  });
}

export async function createPublicWidgetToken(request: Request, response: Response) {
  const { agent, requestDomain } = await findPublicWidgetAgent(request);
  await assertWhiteLabelPublicCallCapacity(String(agent.ownerId), agent);
  await assertCallCapacity(String(agent.ownerId));
  await assertAgentAvailable(agent, false);
  const metadata = widgetMetadata(request.body?.metadata);
  response.json(await createWebCallToken(agent, String(agent.ownerId), {
    participantName: "Website visitor",
    metadata: {
      ...metadata,
      WidgetDomain: requestDomain,
      WidgetOrigin: originFromRequest(request),
    },
  }));
}

async function ensureStarterAgent(userId: string, access?: WhiteLabelModelAccess) {
  const existing = await VoiceAgentModel.findOne({ ownerId: userId });
  if (existing) {
    return;
  }

  const modelStack = defaultAgentModelStack(access);
  await VoiceAgentModel.create({
    ownerId: userId,
    name: "Maya",
    team: "Growth Desk",
    status: "Live",
    phone: "",
    language: "English",
    voice: "Puck",
    providerModel: "gemini-realtime",
    ...modelStack,
    firstMessage: "Hi, this is Maya from Growth Desk. How can I help today?",
    prompt:
      "You are a concise, helpful realtime voice assistant. Answer naturally, ask one question at a time, and never use markdown while speaking.",
    tools: [],
  });
}

async function loadDashboardVoiceConfig(userId: string) {
  const [configuration, vobiz, masterVobiz, customSarvamVoices] = await Promise.all([
    livekitConfiguration(),
    getVobizIntegration(userId),
    getMasterVobizConfig(),
    CustomVoiceModel.find({ ownerId: userId, provider: "sarvam" })
      .sort({ createdAt: -1 })
      .lean(),
  ]);
  const modelCatalog = {
    ...configuration.modelCatalog,
    tts: configuration.modelCatalog.tts.map((provider) => {
      if (provider.provider !== "sarvam" || customSarvamVoices.length === 0) return provider;
      const customProfiles = customSarvamVoices.map((voice) => ({
        value: voice.voiceId,
        label: voice.name,
        model: voice.model,
        category: "cloned",
        qualityTier: "Sarvam Custom Voice",
        source: "Sarvam Content Studio",
        ...(voice.language
          ? { languages: [voice.language], languageLabels: [voice.language] }
          : {}),
        note: "Custom Sarvam voice registered from this workspace's Sarvam account.",
      }));
      const customVoiceIds = new Set(customProfiles.map((profile) => profile.value));
      const existingProfiles = (
        "voiceProfiles" in provider && Array.isArray(provider.voiceProfiles)
          ? provider.voiceProfiles
          : []
      ) as Array<{ value: string }>;
      return {
        ...provider,
        voices: [
          ...customProfiles.map((profile) => profile.value),
          ...(provider.voices ?? []).filter((voice) => !customVoiceIds.has(voice)),
        ],
        voiceProfiles: [
          ...customProfiles,
          ...existingProfiles.filter(
            (profile) => !customVoiceIds.has(profile.value),
          ),
        ],
        voicesByModel: {
          ...(provider.voicesByModel ?? {}),
          "bulbul:v4": [
            ...customProfiles.map((profile) => profile.value),
            ...(provider.voicesByModel?.["bulbul:v4"] ?? []).filter(
              (voice) => !customVoiceIds.has(voice),
            ),
          ],
          "bulbul:v3": [
            ...customProfiles.map((profile) => profile.value),
            ...(provider.voicesByModel?.["bulbul:v3"] ?? []).filter(
              (voice) => !customVoiceIds.has(voice),
            ),
          ],
        },
      };
    }),
  };
  return {
    ...configuration,
    modelCatalog,
    vobiz: {
      configured: vobiz?.status === "connected" || masterVobiz.configured,
      byoConfigured: vobiz?.status === "connected",
      masterConfigured: masterVobiz.configured,
      defaultNumberPriceInr: masterVobiz.defaultNumberPriceInr,
      accountId: vobiz?.accountId ?? "",
      status: vobiz?.status ?? (masterVobiz.configured ? "master_ready" : "disconnected"),
      ownedNumberCount: vobiz?.metadata?.ownedNumberCount ?? 0,
    },
  };
}

function cachedDashboardVoiceConfig(userId: string) {
  return cachedDashboardRead(
    userId,
    "voice-config",
    () => loadDashboardVoiceConfig(userId),
    { isCacheable: (value) => value.modelCatalogReady === true },
  );
}

export async function getVoiceConfig(request: AuthenticatedRequest, response: Response) {
  const configuration = await cachedDashboardVoiceConfig(ownerId(request));
  response.json(filterVoiceConfigForRequest(request, configuration));
}

export async function listAgents(request: AuthenticatedRequest, response: Response) {
  const userId = ownerId(request);
  const access = requestModelAccess(request);
  const summaryOnly = request.query.view === "summary";
  const findAgents = () => {
    const query = VoiceAgentModel.find({ ownerId: userId }).sort({ createdAt: 1 });
    return summaryOnly ? query.select("name team status phone version").lean() : query;
  };
  const loadAgents = async () => {
    let agents = await findAgents();
    if (agents.length === 0) {
      await ensureStarterAgent(userId, access);
      agents = await findAgents();
    }
    return {
      agents: summaryOnly
        ? agents
        : agents.map((agent) => normalizeAgentModels(agent as unknown as Record<string, unknown>, access)),
    };
  };
  response.json(
    summaryOnly
      ? await cachedDashboardRead(userId, "agent-summaries", loadAgents)
      : await loadAgents(),
  );
}

export async function getAgent(request: AuthenticatedRequest, response: Response) {
  const agent = await findAgent(request);
  response.json({
    agent: normalizeAgentModels(agent as unknown as Record<string, unknown>, requestModelAccess(request)),
  });
}

export async function getAgentDashboard(request: AuthenticatedRequest, response: Response) {
  const userId = ownerId(request);
  const access = requestModelAccess(request);
  const [agent, config] = await Promise.all([
    findAgent(request),
    cachedDashboardVoiceConfig(userId),
  ]);
  response.json({
    agent: normalizeAgentModels(agent as unknown as Record<string, unknown>, access),
    config: filterVoiceConfigForRequest(request, config),
  });
}

export async function createAgent(request: AuthenticatedRequest, response: Response) {
  const userId = ownerId(request);
  const modelStack = defaultAgentModelStack(requestModelAccess(request));
  const primaryLanguage = primaryLanguageFromInput(
    request.body.language,
    request.body.supportedLanguages,
    "English",
  );
  const multilingualEnabled =
    request.body.multilingualEnabled === true || cleanText(request.body.language) === "Multilingual";
  const agentInput = {
    ownerId: userId,
    name: cleanText(request.body.name, "New agent"),
    team: cleanText(request.body.team, "Voice team"),
    status: "Draft",
    phone: "",
    language: primaryLanguage,
    multilingualEnabled,
    languageSwitchingEnabled: multilingualEnabled && request.body.languageSwitchingEnabled === true,
    supportedLanguages: normalizedSupportedLanguages(primaryLanguage, request.body.supportedLanguages),
    voice: cleanText(request.body.voice, "alloy"),
    providerModel: providerModels.includes(request.body.providerModel)
      ? request.body.providerModel
      : "openai-realtime",
    ...modelStack,
    prompt: cleanText(
      request.body.prompt,
      "You are a helpful realtime voice assistant. Keep spoken responses concise.",
    ),
    firstMessage: cleanText(request.body.firstMessage, "Hello, how can I help today?"),
    tools: [],
  };
  normalizeAgentModels(agentInput, requestModelAccess(request));
  assertWhiteLabelAgentModelAccess(request as WhiteLabelEntitledRequest, agentInput);
  const agent = await VoiceAgentModel.create(agentInput);
  await invalidateDashboardCache(userId);
  await recordAuditLog(request, {
    action: "agent.created",
    resource: "agent",
    resourceId: agent.id,
    after: agentAuditSnapshot(agent),
  });
  response.status(201).json({ agent });
}

export async function updateVoiceAgentForOrg(
  userId: string,
  agent: VoiceAgentDocument,
  body: Record<string, unknown>,
  modelAccess?: WhiteLabelModelAccess,
) {
  const fields = [
    "name",
    "team",
    "status",
    "language",
    "voice",
    "prompt",
    "firstMessage",
    "pipelineMode",
    "realtimeProvider",
    "realtimeModel",
    "llmProvider",
    "llmModel",
    "sttProvider",
    "sttModel",
    "ttsProvider",
    "ttsModel",
  ] as const;
  for (const field of fields) {
    if (typeof body[field] === "string") {
      const value = body[field].trim();
      agent.set(
        field,
        field === "prompt" || field === "firstMessage"
          ? validateAgentText(field, value)
          : value,
      );
    }
  }
  if (providerModels.includes(body.providerModel as typeof providerModels[number])) {
    agent.providerModel = body.providerModel as typeof providerModels[number];
  }
  if (typeof body.temperature === "number") {
    agent.temperature = Math.min(2, Math.max(0, body.temperature));
  }
  await applyAdvancedAgentSettings(agent, body);
  if (agent.status === "Live" && agent.guidedSetup?.templateId) {
    assertGuidedIntegrationReady(agent.guidedSetup.integrationMode as GuidedIntegrationMode, agent.tools);
    assertManagedSetupReady(agent.guidedSetup.templateId, agent.guidedSetup.integrationMode as GuidedIntegrationMode, agent.tools);
  }
  assertStrictAutomaticLanguageSwitchingReady(agent);
  normalizeAgentModels(agent as unknown as Record<string, unknown>, modelAccess);
  if (agent.pipelineMode === "realtime") {
    if (agent.realtimeProvider === "gemini") {
      agent.realtimeModel = normalizeGeminiRealtimeModel(agent.realtimeModel);
    } else if (agent.realtimeProvider === "openai") {
      agent.realtimeModel = normalizeOpenAIRealtimeModel(agent.realtimeModel);
    }
  }
  if (agent.pipelineMode === "pipeline" && agent.ttsProvider === "elevenlabs") {
    agent.voice = await ensureElevenLabsVoiceInstalled(agent.voice);
  }
  if (modelAccess) {
    assertAgentModelsAllowed(modelAccess, agent);
  }
  assertAgentPricingReady(agent);
  agent.version += 1;
  try {
    await agent.save();
  } catch (error) {
    if (error && typeof error === "object" && "name" in error && error.name === "VersionError") {
      throw new HttpError(409, "This agent was updated by another request. Refresh before saving again.");
    }
    throw error;
  }
  await invalidateDashboardCache(userId);
  return agent;
}

export async function updateAgent(request: AuthenticatedRequest, response: Response) {
  const userId = ownerId(request);
  const agent = await findAgent(request);
  const expectedVersion = Number(request.body.version);
  if (
    Number.isInteger(expectedVersion)
    && expectedVersion > 0
    && expectedVersion !== agent.version
  ) {
    throw new HttpError(409, "This agent was updated by another request. Refresh before saving again.");
  }
  const before = agentAuditSnapshot(agent);
  await updateVoiceAgentForOrg(
    userId,
    agent,
    (request.body ?? {}) as Record<string, unknown>,
    requestModelAccess(request),
  );
  await recordPostCommitAudit(request, {
    action: "agent.updated",
    resource: "agent",
    resourceId: agent.id,
    before,
    after: agentAuditSnapshot(agent),
  });
  response.json({
    agent,
    routingWarning: "",
  });
}

export async function getDashboardBootstrap(request: AuthenticatedRequest, response: Response) {
  const userId = ownerId(request);
  const access = requestModelAccess(request);
  const [initialAgents, config] = await Promise.all([
    VoiceAgentModel.find({ ownerId: userId }).sort({ createdAt: 1 }),
    cachedDashboardVoiceConfig(userId),
  ]);
  let agents = initialAgents;
  if (agents.length === 0) {
    await ensureStarterAgent(userId, access);
    agents = await VoiceAgentModel.find({ ownerId: userId }).sort({ createdAt: 1 });
  }
  response.json({
    agents: agents.map((agent) => normalizeAgentModels(agent as unknown as Record<string, unknown>, access)),
    config: filterVoiceConfigForRequest(request, config),
    templates: guidedAgentTemplates,
  });
}

export async function testAgentTool(request: AuthenticatedRequest, response: Response) {
  const agent = await findAgent(request);
  const body = request.body as Record<string, unknown>;
  const toolId = cleanText(body.toolId);
  const rawTool =
    typeof body.tool === "object" && body.tool
      ? sanitizeTool(body.tool)
      : agent.tools.find((tool) => {
          const storedTool = tool as typeof tool & { _id?: unknown };
          return String(storedTool._id ?? "") === toolId || tool.name === toolId;
        });

  if (!rawTool) {
    throw new HttpError(404, "Tool not found.");
  }

  const rawManagedBy = "managedBy" in rawTool && typeof rawTool.managedBy === "string" ? rawTool.managedBy : "";
  const tool = { ...sanitizeTool(rawTool), ...(rawManagedBy ? { managedBy: rawManagedBy } : {}) };
  const result = await executeWebhookTool(tool, objectArgs(body.args), {
    session_id: cleanText(body.sessionId, "dashboard-test"),
    call_id: cleanText(body.callId, "dashboard-test"),
    agent_id: agent.id,
    owner_id: agent.ownerId,
  });
  if (!result.ok) {
    throw new HttpError(
      502,
      `Tool ${tool.name} returned HTTP ${result.status}: ${result.responseText || "No response body."}`,
    );
  }

  response.json({
    tool: { name: tool.name, method: tool.method, url: tool.url },
    result,
  });
}

export async function cloneAgent(request: AuthenticatedRequest, response: Response) {
  const userId = ownerId(request);
  const source = await findAgent(request);
  const copy = source.toObject();
  delete (copy as Record<string, unknown>)._id;
  delete (copy as Record<string, unknown>).createdAt;
  delete (copy as Record<string, unknown>).updatedAt;
  (copy as Record<string, unknown>).tools = removeDigitalBotManagedTools(copy.tools ?? []);
  (copy as Record<string, unknown>).prompt = stripDigitalBotAppointmentInstruction(copy.prompt);
  const agentInput = {
    ...copy,
    ownerId: userId,
    name: `${source.name} copy`.slice(0, 80),
    status: "Draft",
    phone: "",
    version: 1,
    latencyMetrics: undefined,
  };
  normalizeAgentModels(agentInput as Record<string, unknown>, requestModelAccess(request));
  assertWhiteLabelAgentModelAccess(request as WhiteLabelEntitledRequest, agentInput);
  const agent = await VoiceAgentModel.create(agentInput);
  await invalidateDashboardCache(userId);
  await cloneAgentKnowledge(source._id, agent);
  await recordAuditLog(request, {
    action: "agent.cloned",
    resource: "agent",
    resourceId: agent.id,
    before: agentAuditSnapshot(source),
    after: agentAuditSnapshot(agent),
  });
  response.status(201).json({ agent });
}

export async function listAgentTemplates(_request: AuthenticatedRequest, response: Response) {
  response.json({ templates: guidedAgentTemplates });
}

export async function previewGuidedAgentTemplate(request: AuthenticatedRequest, response: Response) {
  ownerId(request);
  const body = (request.body ?? {}) as Record<string, unknown>;
  const draft = buildGuidedAgent({
    templateId: request.params.templateId,
    answers: typeof body.answers === "object" && body.answers && !Array.isArray(body.answers)
      ? body.answers as Record<string, unknown> : {},
    mode: (body.mode ?? "requests") as GuidedIntegrationMode,
    language: body.language,
    name: body.name,
    promptOverride: body.promptOverride,
    timezone: body.timezone,
    staffPhone: body.staffPhone,
    staffEmail: body.staffEmail,
    googleCalendar: body.googleCalendar as any,
    googleSheets: body.googleSheets as any,
  });
  const provisioning = guidedAgentProvisioning({
    templateId: draft.template.id,
    mode: draft.mode,
    answers: draft.answers,
    googleCalendar: body.googleCalendar as any,
    googleSheets: body.googleSheets as any,
  });
  assertManagedSetupReady(draft.template.id, draft.mode, provisioning.tools);
  response.json({
    name: draft.name,
    prompt: draft.prompt,
    generatedPrompt: draft.generatedPrompt,
    firstMessage: draft.firstMessage,
    tools: provisioning.tools.map((tool) => ({ name: tool.name, description: tool.description })),
    outcomeFields: [
      { key: "outcome", label: "Outcome", description: "Final call outcome" },
      { key: "caller_name", label: "Caller name", description: "Name collected during the call" },
      { key: "next_step", label: "Next step", description: "What should happen after the call" },
      ...draft.template.outcomeFields,
    ],
    workflowMode: draft.mode,
  });
}

export async function createAgentFromTemplate(request: AuthenticatedRequest, response: Response) {
  const userId = ownerId(request);
  const legacyTemplate = agentTemplates[request.params.templateId as keyof typeof agentTemplates];
  if (legacyTemplate) {
    const agentInput = {
      ownerId: userId,
      ...legacyTemplate,
      ...defaultAgentModelStack(requestModelAccess(request)),
      status: "Draft",
      phone: "",
      language: "English",
      voice: "alloy",
      tools: [],
    };
    assertWhiteLabelAgentModelAccess(request as WhiteLabelEntitledRequest, agentInput);
    const agent = await VoiceAgentModel.create(agentInput);
    await invalidateDashboardCache(userId);
    await recordAuditLog(request, {
      action: "agent.created_from_template",
      resource: "agent",
      resourceId: agent.id,
      after: { ...agentAuditSnapshot(agent), templateId: request.params.templateId },
    });
    response.status(201).json({ agent });
    return;
  }
  const body = (request.body ?? {}) as Record<string, unknown>;
  const draft = buildGuidedAgent({
    templateId: request.params.templateId,
    answers: typeof body.answers === "object" && body.answers && !Array.isArray(body.answers)
      ? body.answers as Record<string, unknown> : {},
    mode: (body.mode ?? "requests") as GuidedIntegrationMode,
    language: body.language,
    name: body.name,
    promptOverride: body.promptOverride,
    timezone: body.timezone,
    staffPhone: body.staffPhone,
    staffEmail: body.staffEmail,
    googleCalendar: body.googleCalendar as any,
    googleSheets: body.googleSheets as any,
  });
  const provisioning = guidedAgentProvisioning({
    templateId: draft.template.id,
    mode: draft.mode,
    answers: draft.answers,
    googleCalendar: body.googleCalendar as any,
    googleSheets: body.googleSheets as any,
  });
  assertManagedSetupReady(draft.template.id, draft.mode, provisioning.tools);

  // If Google Sheets is enabled and no spreadsheetId was provided, auto-create one!
  if (provisioning.googleSheets?.enabled && !provisioning.googleSheets.spreadsheetId) {
    try {
      const sheetTitle = `${draft.name} - Calls & Bookings`;
      const created = await createGoogleSpreadsheet(userId, sheetTitle, provisioning.googleSheets.sheetName || "Bookings");
      provisioning.googleSheets.spreadsheetId = created.id;
      provisioning.googleSheets.spreadsheetName = created.name;
      provisioning.googleSheets.sheetName = created.sheetName;
    } catch (sheetError) {
      console.warn("Auto-create Google Spreadsheet fallback:", sheetError instanceof Error ? sheetError.message : sheetError);
    }
  }

  const agentInput = {
    ownerId: userId,
    name: draft.name,
    team: draft.template.team,
    prompt: validateAgentText("prompt", draft.prompt),
    firstMessage: validateAgentText("firstMessage", draft.firstMessage),
    guidedSetup: { templateId: draft.template.id, integrationMode: draft.mode, answers: draft.answers },
    analysisPlan: {
      enabled: true,
      fields: [
        { key: "outcome", label: "Outcome", type: "enum", options: ["qualified", "follow_up", "resolved", "missed", "not_interested"] },
        { key: "caller_name", label: "Caller name", type: "string" },
        { key: "next_step", label: "Next step", type: "string" },
        ...draft.template.outcomeFields.map((field) => ({ ...field, type: "string" })),
      ],
    },
    ...(() => {
      const stack = defaultAgentModelStack(requestModelAccess(request));
      const isGemini = stack.pipelineMode === "realtime" && stack.realtimeProvider === "gemini";
      return {
        ...stack,
        voice: isGemini ? "Puck" : "alloy",
        providerModel: isGemini ? "gemini-realtime" : "openai-realtime",
      };
    })(),
    status: body.activate === true && (draft.mode === "requests" || draft.mode === "google_workspace") ? "Live" : "Draft",
    phone: "",
    language: draft.language,
    supportedLanguages: [draft.language],
    ...provisioning,
  };
  assertWhiteLabelAgentModelAccess(request as WhiteLabelEntitledRequest, agentInput);
  const agent = new VoiceAgentModel(agentInput);
  if (agent.status === "Live") assertAgentPricingReady(agent);
  await agent.save();
  await invalidateDashboardCache(userId);
  await recordAuditLog(request, {
    action: "agent.created_from_template",
    resource: "agent",
    resourceId: agent.id,
    after: { ...agentAuditSnapshot(agent), templateId: request.params.templateId, integrationMode: draft.mode },
  });
  response.status(201).json({ agent });
}

export async function listNativeAppointments(request: AuthenticatedRequest, response: Response) {
  const userId = ownerId(request);
  const agent = await findAgent(request);
  const limit = Math.min(200, Math.max(1, Number(request.query.limit) || 100));
  const appointments = await NativeAppointmentModel.find({ ownerId: userId, agentId: agent._id })
    .sort({ startAt: 1 }).limit(limit).lean();
  response.json({ appointments });
}

export async function listNativeWorkflowResults(request: AuthenticatedRequest, response: Response) {
  const userId = ownerId(request);
  const agent = await findAgent(request);
  const limit = Math.min(200, Math.max(1, Number(request.query.limit) || 100));
  const results = await NativeWorkflowRecordModel.find({ ownerId: userId, agentId: agent._id })
    .sort({ createdAt: -1 }).limit(limit).lean();
  response.json({ results });
}

export async function listAgentFollowUps(request: AuthenticatedRequest, response: Response) {
  const userId = ownerId(request);
  const agent = await findAgent(request);
  const limit = Math.min(200, Math.max(1, Number(request.query.limit) || 100));
  const followUps = await ScheduledFollowUpModel.find({ ownerId: userId, agentId: agent._id })
    .sort({ followUpAt: -1 })
    .limit(limit)
    .lean();
  response.json({ followUps });
}

export async function createAgentFollowUp(request: AuthenticatedRequest, response: Response) {
  const userId = ownerId(request);
  const agent = await findAgent(request);
  const body = (request.body && typeof request.body === "object" ? request.body : {}) as Record<string, unknown>;
  const customerName = cleanText(body.customerName || body.name) || "Customer";
  const customerPhone = cleanText(body.customerPhone || body.phone);
  if (!customerPhone) throw new HttpError(400, "customerPhone is required.");

  const tz = safeIanaTimezone(
    body.timezone || agent.autoFollowUp?.timezone || agent.nativeAppointments?.timezone,
    "Asia/Kolkata",
  );
  let bookingAt: Date | null = null;
  if (typeof body.bookingAt === "string" && body.bookingAt.trim()) {
    const parsed = new Date(body.bookingAt);
    if (!Number.isNaN(parsed.getTime())) bookingAt = parsed;
  }
  if (!bookingAt) {
    const isoDate = resolveNaturalBookingDate(body.bookingDate || body.date, new Date(), tz);
    const clock = parseClock24h(body.bookingTime || body.time) || "10:00";
    bookingAt = isoDate ? resolveZonedDate(isoDate, clock, tz) : null;
  }
  if (!bookingAt) throw new HttpError(400, "Provide a valid bookingAt timestamp or bookingDate (YYYY-MM-DD).");

  const sourceId = cleanText(body.sourceId) || `api-${randomUUID()}`;
  const followUp = await scheduleBookingFollowUp({
    ownerId: userId,
    agentId: agent.id,
    sourceType: body.sourceType === "webhook" ? "webhook" : "manual",
    sourceId,
    customerName,
    customerPhone,
    serviceLabel: cleanText(body.serviceLabel || body.service) || "Service Booking",
    providerName: cleanText(body.providerName || body.provider),
    bookingReference: cleanText(body.bookingReference || body.reference),
    bookingAt,
    timezone: tz,
    bookingTimeText: cleanText(body.bookingTimeText || body.bookingTime || body.time),
    forceEnable: true,
  });
  response.status(201).json({ followUp });
}

export async function cancelAgentFollowUp(request: AuthenticatedRequest, response: Response) {
  const userId = ownerId(request);
  const agent = await findAgent(request);
  const followUpId = request.params.followUpId;
  if (!isValidObjectId(followUpId)) throw new HttpError(404, "Follow-up not found.");
  const followUp = await ScheduledFollowUpModel.findOneAndUpdate(
    { _id: followUpId, ownerId: userId, agentId: agent._id, status: { $in: ["scheduled", "failed"] } },
    { $set: { status: "cancelled", error: "Cancelled from dashboard.", leaseUntil: null } },
    { new: true },
  ).lean();
  if (!followUp) throw new HttpError(404, "Active follow-up not found.");
  response.json({ followUp });
}

export async function retryAgentFollowUp(request: AuthenticatedRequest, response: Response) {
  const userId = ownerId(request);
  const agent = await findAgent(request);
  const followUpId = request.params.followUpId;
  if (!isValidObjectId(followUpId)) throw new HttpError(404, "Follow-up not found.");
  const followUp = await ScheduledFollowUpModel.findOneAndUpdate(
    { _id: followUpId, ownerId: userId, agentId: agent._id, status: { $in: ["failed", "skipped", "cancelled"] } },
    { $set: { status: "scheduled", followUpAt: new Date(), error: "", leaseUntil: null } },
    { new: true },
  ).lean();
  if (!followUp) throw new HttpError(404, "Retryable follow-up not found.");
  response.json({ followUp });
}

export async function deleteAgent(request: AuthenticatedRequest, response: Response) {
  const userId = ownerId(request);
  const agent = await findAgent(request);
  if (await PhoneNumberModel.exists({ ownerId: userId, agentId: agent._id })) {
    throw new HttpError(409, "Move or remove this agent's phone numbers before deleting it.");
  }
  const before = agentAuditSnapshot(agent);
  await deleteAgentKnowledge(agent._id);
  await Promise.all([
    NativeAppointmentModel.deleteMany({ ownerId: userId, agentId: agent._id }),
    NativeWorkflowRecordModel.deleteMany({ ownerId: userId, agentId: agent._id }),
    ScheduledFollowUpModel.deleteMany({ ownerId: userId, agentId: agent._id }),
  ]);
  await agent.deleteOne();
  await invalidateDashboardCache(userId);
  await recordAuditLog(request, {
    action: "agent.deleted",
    resource: "agent",
    resourceId: agent.id,
    before,
  });
  response.status(204).end();
}

export async function createWebToken(request: AuthenticatedRequest, response: Response) {
  await assertCallCapacity(ownerId(request));
  const agent = await findAgent(request);
  await assertAgentAvailable(agent, true);
  response.json(await createWebCallToken(agent, ownerId(request)));
}

export async function getAgentDispatchStatus(request: AuthenticatedRequest, response: Response) {
  const userId = ownerId(request);
  const roomName = cleanText(request.query.roomName);
  const dispatchId = cleanText(request.query.dispatchId);
  if (!roomName) throw new HttpError(400, "roomName is required.");

  const call = await CallDetailRecordModel.findOne({
    ownerId: userId,
    livekitRoomName: roomName,
  }).select("_id");
  if (!call) throw new HttpError(404, "Call room not found.");

  response.json(await getAgentDispatchHealth(roomName, dispatchId));
}

export async function streamAgentRuntime(request: AuthenticatedRequest, response: Response) {
  const agent = await findAgent(request);
  const userId = ownerId(request);

  response.status(200);
  response.set({
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  response.flushHeaders();
  response.write("retry: 2000\n\n");

  let closed = false;
  let emitTimer: ReturnType<typeof setTimeout> | null = null;
  let callChanges: ReturnType<typeof CallDetailRecordModel.watch> | null = null;
  let agentChanges: ReturnType<typeof VoiceAgentModel.watch> | null = null;
  let phoneChanges: ReturnType<typeof PhoneNumberModel.watch> | null = null;

  const safeWrite = (chunk: string) => {
    if (!closed && !response.writableEnded && !response.destroyed) {
      response.write(chunk);
    }
  };

  const emitSnapshot = async () => {
    if (closed || response.writableEnded || response.destroyed) return;
    const currentAgent = await VoiceAgentModel.findOne({ _id: agent._id, ownerId: userId });
    if (!currentAgent) {
      safeWrite(`event: runtime_error\ndata: ${JSON.stringify({ message: "Voice agent no longer exists." })}\n\n`);
      if (!response.writableEnded) response.end();
      return;
    }
    const snapshot = await getAgentRuntimeSnapshot(currentAgent);
    if (!closed) {
      safeWrite(`event: runtime\nid: ${Date.now()}\ndata: ${JSON.stringify(snapshot)}\n\n`);
    }
  };

  const scheduleSnapshot = () => {
    if (closed || emitTimer) return;
    emitTimer = setTimeout(() => {
      emitTimer = null;
      void emitSnapshot().catch((error) => {
        safeWrite(`event: runtime_error\ndata: ${JSON.stringify({
          message: error instanceof Error ? error.message : String(error),
        })}\n\n`);
      });
    }, 40);
  };

  const heartbeat = setInterval(() => {
    safeWrite(`: keepalive ${Date.now()}\n\n`);
  }, 15000);
  heartbeat.unref();

  const close = () => {
    if (closed) return;
    closed = true;
    if (emitTimer) clearTimeout(emitTimer);
    clearInterval(heartbeat);
    void callChanges?.close().catch(() => undefined);
    void agentChanges?.close().catch(() => undefined);
    void phoneChanges?.close().catch(() => undefined);
  };

  const handleWatchError = (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    if (!closed && !response.writableEnded) {
      safeWrite(`event: runtime_error\ndata: ${JSON.stringify({ message })}\n\n`);
      response.end();
    }
    close();
  };

  request.on("close", close);

  try {
    callChanges = CallDetailRecordModel.watch(
      [
        {
          $match: {
            operationType: { $in: ["insert", "update", "replace"] },
            "fullDocument.ownerId": userId,
            "fullDocument.agentId": agent._id,
          },
        },
      ],
      { fullDocument: "updateLookup" },
    );
    agentChanges = VoiceAgentModel.watch([
      { $match: { "documentKey._id": agent._id } },
    ]);
    phoneChanges = PhoneNumberModel.watch(
      [
        {
          $match: {
            operationType: { $in: ["insert", "update", "replace", "delete"] },
            $or: [
              { "fullDocument.ownerId": userId },
              { "fullDocumentBeforeChange.ownerId": userId },
            ],
          },
        },
      ],
      { fullDocument: "updateLookup" },
    );

    callChanges.on("change", scheduleSnapshot);
    agentChanges.on("change", scheduleSnapshot);
    phoneChanges.on("change", scheduleSnapshot);
    callChanges.on("error", handleWatchError);
    agentChanges.on("error", handleWatchError);
    phoneChanges.on("error", handleWatchError);

    await emitSnapshot();
  } catch (error) {
    handleWatchError(error);
  }
}

export async function createOutboundCallForOrg(
  userId: string,
  agent: VoiceAgentDocument,
  input: {
    phoneNumber: unknown;
    phoneNumberId?: unknown;
    metadata?: unknown;
  },
) {
  await assertCallCapacity(userId);
  await assertAgentAvailable(agent, false);
  const destination = requireE164(input.phoneNumber);
  const requestedPhoneNumberId = cleanText(input.phoneNumberId);
  if (requestedPhoneNumberId && !isValidObjectId(requestedPhoneNumberId)) {
    throw new HttpError(400, "Valid phoneNumberId is required.");
  }
  const sourceNumber = await PhoneNumberModel.findOne({
    ownerId: userId,
    agentId: agent._id,
    ...(requestedPhoneNumberId ? { _id: requestedPhoneNumberId } : {}),
    direction: { $in: ["Outbound", "Both"] },
    status: "Ready",
    lifecycle: { $ne: "deleting" },
  }).sort({ updatedAt: -1 });

  if (!sourceNumber) {
    throw new HttpError(
      409,
      "Import or buy a phone number with Outbound or Both direction before starting outbound calls.",
    );
  }

  const callAdmission = await acquirePhoneNumberCallAdmission(userId, sourceNumber.id);
  try {
    const lockedNumber = callAdmission.phone;
    if (
      String(lockedNumber.agentId ?? "") !== String(agent._id)
      || lockedNumber.status !== "Ready"
      || !["Outbound", "Both"].includes(lockedNumber.direction)
    ) {
      throw new HttpError(409, "The selected outbound number changed. Refresh phone numbers before calling.");
    }
    const outboundTrunkId = lockedNumber.outboundTrunkId;
    return await startOutboundCall(agent, userId, destination, lockedNumber.number, {
      phoneNumberId: lockedNumber.id,
      callAdmission,
      telephonyProvider: lockedNumber.provider,
      outboundTrunkId,
      metadata: widgetMetadata(input.metadata),
    });
  } finally {
    await callAdmission.release().catch((error) => {
      console.error(JSON.stringify({
        event: "outbound-phone-admission-release-failed",
        phoneNumberId: sourceNumber.id,
        error: error instanceof Error ? error.message : String(error),
      }));
    });
  }
}

export async function createOutboundCall(request: AuthenticatedRequest, response: Response) {
  const userId = ownerId(request);
  const agent = await findAgent(request);
  response.status(202).json(await createOutboundCallForOrg(userId, agent, {
    phoneNumber: request.body.phoneNumber,
    phoneNumberId: request.body.phoneNumberId,
    metadata: request.body.metadata,
  }));
}

export async function previewVoice(request: AuthenticatedRequest, response: Response) {
  const provider = cleanText(request.body.provider);
  if (!["openai", "gemini", "sarvam", "elevenlabs", "cartesia", "deepgram", "azure", "murf"].includes(provider)) {
    throw new HttpError(400, "Choose a supported voice provider.");
  }
  const mode = request.body.mode === "pipeline" ? "pipeline" : "realtime";
  const { createVoicePreview } = await import("../services/voicePreviewService.js");
  const audio = await createVoicePreview({
    mode,
    provider: provider as "openai" | "gemini" | "sarvam" | "elevenlabs" | "cartesia" | "deepgram" | "azure" | "murf",
    model: cleanText(request.body.model),
    voice: cleanText(request.body.voice, "alloy"),
    language: cleanText(request.body.language, "English"),
    text: cleanText(request.body.text),
    voiceSpeed: typeof request.body.voiceSpeed === "number" ? request.body.voiceSpeed : undefined,
    voicePitch: typeof request.body.voicePitch === "number" ? request.body.voicePitch : undefined,
  });

  response
    .set({
      "Content-Type": provider === "elevenlabs" && audio.toString("ascii", 0, 4) !== "RIFF"
        ? "audio/mpeg"
        : "audio/wav",
      "Content-Length": String(audio.byteLength),
      "Cache-Control": "no-store",
    })
    .send(audio);
}

const marketingVoiceSamples: Record<string, { language: string; text: string }> = {
  hi: { language: "hi-IN", text: "हाँ, डॉक्टर पटेल कल शाम चार बजे उपलब्ध हैं। क्या मैं आपके लिए समय बुक कर दूँ?" },
  en: { language: "en-IN", text: "Yes, Doctor Patel is available tomorrow at four P.M. Shall I book the appointment for you?" },
  ta: { language: "ta-IN", text: "ஆம், டாக்டர் படேல் நாளை மாலை நான்கு மணிக்கு உள்ளார். உங்களுக்காக பதிவு செய்யவா?" },
  te: { language: "te-IN", text: "అవును, డాక్టర్ పటేల్ రేపు సాయంత్రం నాలుగు గంటలకు అందుబాటులో ఉన్నారు. బుక్ చేయనా?" },
  kn: { language: "kn-IN", text: "ಹೌದು, ಡಾಕ್ಟರ್ ಪಟೇಲ್ ನಾಳೆ ಸಂಜೆ ನಾಲ್ಕು ಗಂಟೆಗೆ ಲಭ್ಯವಿದ್ದಾರೆ. ಬುಕ್ ಮಾಡಲೇ?" },
  bn: { language: "bn-IN", text: "হ্যাঁ, ডাক্তার প্যাটেল আগামীকাল বিকেল চারটায় উপলব্ধ আছেন। আমি কি বুক করে দেব?" },
  mr: { language: "mr-IN", text: "हो, डॉक्टर पटेल उद्या संध्याकाळी चार वाजता उपलब्ध आहेत. मी वेळ बुक करू का?" },
  gu: { language: "gu-IN", text: "હા, ડૉક્ટર પટેલ આવતીકાલે સાંજે ચાર વાગ્યે ઉપલબ્ધ છે. શું હું સમય બુક કરું?" },
  pa: { language: "pa-IN", text: "ਹਾਂ, ਡਾਕਟਰ ਪਟੇਲ ਕੱਲ੍ਹ ਸ਼ਾਮ ਚਾਰ ਵਜੇ ਉਪਲਬਧ ਹਨ। ਕੀ ਮੈਂ ਤੁਹਾਡੇ ਲਈ ਸਮਾਂ ਬੁੱਕ ਕਰ ਦਿਆਂ?" },
  ml: { language: "ml-IN", text: "അതെ, ഡോക്ടർ പട്ടേൽ നാളെ വൈകുന്നേരം നാല് മണിക്ക് ലഭ്യമാണ്. ഞാൻ നിങ്ങൾക്കായി സമയം ബുക്ക് ചെയ്യട്ടേ?" },
};

const marketingVoiceCache = new Map<string, Promise<Buffer>>();

async function createSarvamMarketingVoice(sample: { language: string; text: string }) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30_000);
  try {
    const apiResponse = await fetch("https://api.sarvam.ai/text-to-speech", {
      method: "POST",
      headers: { "Content-Type": "application/json", "api-subscription-key": env.sarvamApiKey },
      body: JSON.stringify({
        text: sample.text,
        target_language_code: sample.language,
        speaker: "kavya",
        model: "bulbul:v3",
        pace: 0.96,
        speech_sample_rate: "24000",
        output_audio_codec: "wav",
      }),
      signal: controller.signal,
    });
    const result = await apiResponse.json() as { audios?: string[]; error?: { message?: string } };
    const encodedAudio = result.audios?.[0];
    if (!apiResponse.ok || !encodedAudio) {
      throw new HttpError(502, result.error?.message || `Sarvam voice preview failed with status ${apiResponse.status}.`);
    }
    return Buffer.from(encodedAudio, "base64");
  } finally {
    clearTimeout(timeout);
  }
}

export async function previewMarketingVoice(request: Request, response: Response) {
  const languageCode = request.params.languageCode?.trim().toLowerCase() ?? "";
  const sample = marketingVoiceSamples[languageCode];
  if (!sample) throw new HttpError(404, "Voice sample not found.");

  let audioPromise = marketingVoiceCache.get(languageCode);
  if (!audioPromise) {
    audioPromise = (async () => {
      const { createVoicePreview } = await import("../services/voicePreviewService.js");
      if (env.sarvamApiKey) {
        try {
          return await createSarvamMarketingVoice(sample);
        } catch (error) {
          if (!env.openaiApiKey) throw error;
        }
      }
      return createVoicePreview({
        mode: "pipeline",
        provider: "openai",
        model: "gpt-4o-mini-tts",
        voice: "coral",
        language: sample.language,
        text: sample.text,
        voiceSpeed: 0.96,
      });
    })().catch((error) => {
      marketingVoiceCache.delete(languageCode);
      throw error;
    });
    marketingVoiceCache.set(languageCode, audioPromise);
  }

  const audio = await audioPromise;
  response
    .set({
      "Content-Type": "audio/wav",
      "Content-Length": String(audio.byteLength),
      "Cache-Control": "public, max-age=86400, stale-while-revalidate=604800",
    })
    .send(audio);
}

export async function listPhoneNumbers(request: AuthenticatedRequest, response: Response) {
  const numbers = await PhoneNumberModel.find({ ownerId: ownerId(request) })
    .populate("agentId", "_id name")
    .sort({ createdAt: -1 });
  response.json({ numbers });
}

export async function createPhoneNumber(request: AuthenticatedRequest, response: Response) {
  const userId = ownerId(request);
  const number = requireE164(request.body.phoneNumber);
  const provider = telephonyProvider(request.body.provider);
  const reservation = await reservePhoneNumber(userId, number);

  try {
    let providerNumberId = number;
    let providerLabel = `${provider} number`;
    let region: string = provider;

    let outboundTrunkId = "";
    if (provider === "Twilio") {
      const twilioCredentials = {
        accountSid: cleanText(request.body.accountSid),
        apiKeySid: cleanText(request.body.apiKeySid),
        apiKeySecret: cleanText(request.body.apiKeySecret),
        apiRegion: ["us1", "au1", "ie1"].includes(request.body.apiRegion)
          ? (request.body.apiRegion as "us1" | "au1" | "ie1")
          : "us1" as const,
      };
      const verified = await verifyTwilioNumber({
        ...twilioCredentials,
        phoneNumber: number,
      });

      // Best-effort SIP trunk mapping or TwiML SIP forwarding setup
      try {
        await ensureTwilioNumberRouting({
          ...twilioCredentials,
          phoneNumber: number,
          phoneNumberSid: verified.id,
          trunkSid: cleanText(request.body.trunkSid),
        });
      } catch (routingError) {
        console.warn(
          `[Twilio] Routing configuration skipped for ${number}: ${routingError instanceof Error ? routingError.message : String(routingError)}`,
        );
      }

      if (phoneDirection(request.body.direction) !== "Inbound") {
        if (env.twilioSipOutboundTrunkId) {
          outboundTrunkId = env.twilioSipOutboundTrunkId;
        } else if (env.twilioSipTerminationUri || cleanText(request.body.terminationUri)) {
          const terminationUri = cleanText(request.body.terminationUri) || env.twilioSipTerminationUri;
          const authUsername = cleanText(request.body.authUsername) || env.twilioSipAuthUsername;
          const authPassword = cleanText(request.body.authPassword) || env.twilioSipAuthPassword;
          try {
            outboundTrunkId = await ensureLiveKitOutboundTrunk(
              `Twilio Outbound (${twilioCredentials.accountSid.slice(0, 8)})`,
              terminationUri,
              number,
              authUsername ? { authUsername, authPassword } : undefined,
            );
          } catch (trunkError) {
            console.warn(
              `[Twilio] LiveKit outbound trunk configuration skipped for ${number}: ${trunkError instanceof Error ? trunkError.message : String(trunkError)}`,
            );
          }
        }
      }

      providerNumberId = verified.id;
      providerLabel = verified.label;
      region = verified.region;
    } else if (provider === "Exotel") {
      const exotelCredentials = {
        accountSid: cleanText(request.body.accountSid),
        apiKey: cleanText(request.body.apiKey),
        apiToken: cleanText(request.body.apiToken),
        dataCenter: request.body.dataCenter === "singapore" ? "singapore" as const : "mumbai" as const,
      };
      const verified = await verifyExotelNumber({
        ...exotelCredentials,
        phoneNumber: number,
      });
      // Best-effort SIP trunk mapping: if an Exotrunk SIP trunk is configured in env, attempt mapping.
      // If the account does not have SIP trunking enabled, proceed in WebSocket Voicebot streaming mode.
      if (env.exotelSipTrunkSid) {
        try {
          await ensureExotelNumberMappedToTrunk({
            ...exotelCredentials,
            phoneNumber: number,
          });
        } catch (trunkError) {
          console.warn(
            `[Exotel] Number ${number} verified via Exotel API; SIP trunk mapping skipped (${trunkError instanceof Error ? trunkError.message : String(trunkError)}). Operating in Voicebot WebSocket mode.`,
          );
        }
      }
      providerNumberId = verified.id;
      providerLabel = verified.label;
      region = verified.region;
    } else if (provider === "Plivo") {
      const plivoCredentials = {
        authId: cleanText(request.body.authId),
        authToken: cleanText(request.body.authToken),
      };
      if (!plivoCredentials.authId) throw new HttpError(400, "Enter the Plivo Auth ID.");
      if (!plivoCredentials.authToken) throw new HttpError(400, "Enter the Plivo Auth Token.");

      const verified = await verifyPlivoNumber({
        ...plivoCredentials,
        phoneNumber: number,
      });

      // Best-effort SIP trunk mapping or Plivo XML SIP forwarding setup
      try {
        await ensurePlivoNumberRouting({
          ...plivoCredentials,
          phoneNumber: number,
          trunkId: cleanText(request.body.trunkId),
        });
      } catch (routingError) {
        console.warn(
          `[Plivo] Routing configuration skipped for ${number}: ${routingError instanceof Error ? routingError.message : String(routingError)}`,
        );
      }

      if (phoneDirection(request.body.direction) !== "Inbound") {
        if (env.plivoSipOutboundTrunkId) {
          outboundTrunkId = env.plivoSipOutboundTrunkId;
        } else if (env.plivoSipTerminationUri || cleanText(request.body.terminationUri)) {
          const terminationUri = cleanText(request.body.terminationUri) || env.plivoSipTerminationUri;
          const authUsername = cleanText(request.body.authUsername) || env.plivoSipAuthUsername;
          const authPassword = cleanText(request.body.authPassword) || env.plivoSipAuthPassword;
          try {
            outboundTrunkId = await ensureLiveKitOutboundTrunk(
              `Plivo Outbound (${plivoCredentials.authId.slice(0, 8)})`,
              terminationUri,
              number,
              authUsername ? { authUsername, authPassword } : undefined,
            );
          } catch (trunkError) {
            console.warn(
              `[Plivo] LiveKit outbound trunk configuration skipped for ${number}: ${trunkError instanceof Error ? trunkError.message : String(trunkError)}`,
            );
          }
        }
      }

      providerNumberId = verified.id;
      providerLabel = verified.label;
      region = verified.region;
    } else if (provider === "SIP") {
      const terminationUri = cleanText(request.body.terminationUri).replace(/^sip:/i, "").trim();
      const authUsername = cleanText(request.body.authUsername);
      const authPassword = cleanText(request.body.authPassword);
      const transportParam = cleanText(request.body.transport, "auto").toLowerCase();
      const transport = parseSipTransport(transportParam);
      const direction = phoneDirection(request.body.direction);

      if (direction !== "Inbound") {
        if (!terminationUri) {
          throw new HttpError(400, "Enter the SIP termination URI or hostname for outbound calling.");
        }
        try {
          outboundTrunkId = await ensureLiveKitOutboundTrunk(
            `Custom SIP (${number})`,
            terminationUri,
            number,
            authUsername ? { authUsername, authPassword } : undefined,
            transport,
          );
        } catch (trunkError) {
          console.error("[Custom SIP] LiveKit outbound trunk failed:", trunkError);
          throw new HttpError(
            400,
            `Failed to configure outbound SIP trunk: ${trunkError instanceof Error ? trunkError.message : String(trunkError)}`,
          );
        }
      }

      providerNumberId = `sip_${number.replace(/\D/g, "")}`;
      providerLabel = cleanText(request.body.label, `Custom SIP (${number})`);
      region = "Custom SIP";
    } else {
      const authId = cleanText(request.body.authId);
      const authToken = cleanText(request.body.authToken);
      if (!/^(MA|SA)_[A-Za-z0-9]+$/.test(authId)) throw new HttpError(400, "Enter a valid Vobiz Auth ID.");
      if (authToken.length < 20) throw new HttpError(400, "Enter a valid Vobiz Auth Token.");
      const account = await findVobizOwnedNumberWithAccount({ authId, authToken }, number);
      const verified = account.number;
      await connectVobiz(
        userId,
        { authId, authToken },
        { verifiedOwnedNumberCount: account.total },
      );
      providerNumberId = verified.id;
      providerLabel = `${verified.region || verified.country} Vobiz number`;
      region = [verified.region, verified.country].filter(Boolean).join(", ") || "Vobiz";
      if (phoneDirection(request.body.direction) !== "Inbound") {
        outboundTrunkId = await configureVobizLiveKitOutbound({ authId, authToken }, number, userId);
      }
    }

    const sipTerminationUri = cleanText(request.body.terminationUri).replace(/^sip:/i, "").trim();
    const sipAuthUsername = cleanText(request.body.authUsername);
    const sipAuthPassword = cleanText(request.body.authPassword);
    const sipHost = (inferredLiveKitSipUri() || env.livekitSipUri || "sip.vozon.ai:5060")
      .replace(/^sip:/i, "")
      .trim() || "sip.vozon.ai:5060";

    await reservation.assertHeld();
    const phone = await PhoneNumberModel.create({
      ownerId: userId,
      number,
      label: cleanText(request.body.label, providerLabel),
      // Exotel uses a provider-specific outbound trunk and the same per-DID
      // LiveKit inbound routing used by the other SIP providers.
      direction: phoneDirection(request.body.direction),
      region,
      provider,
      providerNumberId,
      outboundTrunkId,
      ...(provider === "SIP"
        ? {
            sipConfig: {
              terminationUri: sipTerminationUri,
              authUsername: sipAuthUsername,
              authPasswordEncrypted: sipAuthPassword ? encryptSecret(sipAuthPassword) : "",
              inboundSipUri: `sip:${number}@${sipHost}`,
              transport: cleanText(request.body.transport, "auto").toLowerCase(),
            },
          }
        : {}),
      status: "Needs setup",
    }).catch((error: unknown) => rethrowPhoneNumberWriteError(error, userId, number));
    await reservation.finalize(phone.id);
    await recordPostCommitAudit(request, {
      action: "phone_number.imported",
      resource: "phone_number",
      resourceId: phone.id,
      after: phoneAuditSnapshot(phone),
    });
    response.status(201).json({ number: phone });
  } finally {
    await reservation.release().catch((error) => {
      console.error(JSON.stringify({
        event: "phone-number-reservation-release-failed",
        number,
        userId,
        error: error instanceof Error ? error.message : String(error),
      }));
    });
  }
}

export async function assignPhoneNumberAgent(request: AuthenticatedRequest, response: Response) {
  const userId = ownerId(request);
  if (!isValidObjectId(request.params.phoneNumberId)) {
    throw new HttpError(400, "Invalid phone number id.");
  }

  const phoneMutation = await acquirePhoneNumberMutation(userId, request.params.phoneNumberId);
  const phone = phoneMutation.phone;

  try {
    const before = phoneAuditSnapshot(phone);
    const previousAgentId = phone.agentId ? String(phone.agentId) : "";
    const requestedAgentId = cleanText(request.body.agentId);
    let routingWarning = "";

    if (!requestedAgentId) {
      const routeRemovalAttempted = Boolean(
        phone.dispatchRuleId || phone.direction !== "Outbound",
      );
      if (routeRemovalAttempted) {
        // Persist a fail-closed state before removing the external route. A
        // later MongoDB transaction failure can no longer leave inbound live.
        await phoneMutation.updateLocked({ $set: { status: "Needs setup" } });
        try {
          await phoneMutation.assertHeld();
          await removeInboundRoute(phone.number, userId);
        } catch (error) {
          routingWarning = error instanceof Error ? error.message : String(error);
        }
      }

      try {
        await runMongoTransaction(async (session) => {
          const updated = await phoneMutation.updateLocked(
            {
              $set: {
                agentId: null,
                inboundTrunkId: "",
                outboundTrunkId: "",
                dispatchRuleId: "",
                status: "Needs setup",
              },
            },
            session,
          );
          if (previousAgentId) {
            await VoiceAgentModel.updateOne(
              { _id: previousAgentId, ownerId: userId, phone: phone.number },
              { $set: { phone: "" } },
              { session },
            );
          }
          return String(updated._id);
        });
      } catch (error) {
        if (routeRemovalAttempted) {
          await markPhoneRouteNeedsSetup(phoneMutation, "phone-unassign-route-state-reconcile-failed");
        }
        throw error;
      }
    } else {
      if (!isValidObjectId(requestedAgentId)) {
        throw new HttpError(400, "Invalid agent id.");
      }
      const agent = await VoiceAgentModel.findOne({ _id: requestedAgentId, ownerId: userId });
      if (!agent) throw new HttpError(404, "Voice agent not found.");

      // Older releases forced every Exotel import to Inbound. Upgrading the
      // direction while the number is relinked migrates those records to the
      // new bidirectional SIP path without requiring a delete/re-import.
      const assignmentDirection = phone.provider === "Exotel" ? "Both" : phone.direction;
      if (assignmentDirection !== "Outbound") {
        const organization = await OrganizationModel.findById(userId).select("whiteLabelAccountId").lean();
        if (env.whiteLabelEnabled && organization?.whiteLabelAccountId) {
          const subscription = await WhiteLabelSubscriptionModel.findOne({
            orgId: userId,
            accountId: String(organization.whiteLabelAccountId),
          }).select("featuresSnapshot").lean();
          const features = subscription?.featuresSnapshot as Record<string, unknown> | undefined;
          if (!subscription || features?.inboundCalling !== true) {
            throw new HttpError(403, "Inbound calling is not enabled on this customer plan.");
          }
        }
      }
      let dispatchRuleId = "";
      let inboundTrunkId = "";
      let routeReady = assignmentDirection === "Outbound";
      let routeChange: Awaited<ReturnType<typeof createInboundRoute>> | null = null;

      if (assignmentDirection !== "Outbound") {
        // Block inbound admission before changing a LiveKit rule. The final
        // transaction is the only step that makes the replacement Ready.
        await phoneMutation.updateLocked({ $set: { status: "Needs setup" } });
      }

      let outboundTrunkId = phone.outboundTrunkId;
      try {
        if (phone.provider === "Vobiz") {
          const credentials = await getVobizCredentials(userId, phone.vobizSource === "master" ? "master" : "auto");
          if (assignmentDirection === "Outbound") {
            await findVobizOwnedNumber(credentials, phone.number);
          } else {
            const route = await activateVobizInboundRoute(
              credentials,
              agent,
              phone.number,
              phoneMutation.token,
              phone.dispatchRuleId,
              phoneMutation.assertHeld,
            );
            dispatchRuleId = route.dispatchRuleId;
            inboundTrunkId = route.inboundTrunkId;
            routeChange = route.routeChange;
          }
          if (assignmentDirection !== "Inbound") {
            const dedicatedTrunkId = await configureVobizLiveKitOutbound(credentials, phone.number, userId, {
              preferredTrunkId: outboundTrunkId,
            });
            outboundTrunkId = dedicatedTrunkId || outboundTrunkId || env.livekitSipOutboundTrunkId;
          }
        } else if (assignmentDirection !== "Outbound") {
          await phoneMutation.assertHeld();
          const created = await createInboundRoute(
            agent,
            phone.number,
            phoneMutation.token,
            phone.dispatchRuleId,
          );
          routeChange = created;
          const rule = created.route;
          dispatchRuleId = rule.sipDispatchRuleId;
          if (!dispatchRuleId) {
            throw new HttpError(502, "LiveKit did not return an inbound dispatch rule id.");
          }
          inboundTrunkId = rule.trunkIds[0] ?? "";
        }
        if (phone.provider === "Twilio" && assignmentDirection !== "Inbound" && (!outboundTrunkId || outboundTrunkId === env.livekitSipOutboundTrunkId)) {
          if (env.twilioSipOutboundTrunkId) {
            outboundTrunkId = env.twilioSipOutboundTrunkId;
          } else if (env.twilioSipTerminationUri) {
            try {
              outboundTrunkId = await ensureLiveKitOutboundTrunk(
                `Twilio Outbound (${phone.number})`,
                env.twilioSipTerminationUri,
                phone.number,
                env.twilioSipAuthUsername
                  ? {
                      authUsername: env.twilioSipAuthUsername,
                      authPassword: env.twilioSipAuthPassword,
                    }
                  : undefined,
              );
            } catch (trunkError) {
              console.warn(
                `[Twilio] LiveKit outbound trunk configuration skipped for ${phone.number}: ${trunkError instanceof Error ? trunkError.message : String(trunkError)}`,
              );
            }
          }
        }
        if (phone.provider === "Plivo" && assignmentDirection !== "Inbound" && (!outboundTrunkId || outboundTrunkId === env.livekitSipOutboundTrunkId)) {
          if (env.plivoSipOutboundTrunkId) {
            outboundTrunkId = env.plivoSipOutboundTrunkId;
          } else if (env.plivoSipTerminationUri) {
            try {
              outboundTrunkId = await ensureLiveKitOutboundTrunk(
                `Plivo Outbound (${phone.number})`,
                env.plivoSipTerminationUri,
                phone.number,
                env.plivoSipAuthUsername
                  ? {
                      authUsername: env.plivoSipAuthUsername,
                      authPassword: env.plivoSipAuthPassword,
                    }
                  : undefined,
              );
            } catch (trunkError) {
              console.warn(
                `[Plivo] LiveKit outbound trunk configuration skipped for ${phone.number}: ${trunkError instanceof Error ? trunkError.message : String(trunkError)}`,
              );
            }
          }
        }
        if (phone.provider === "SIP" && assignmentDirection !== "Inbound" && (!outboundTrunkId || outboundTrunkId === env.livekitSipOutboundTrunkId)) {
          outboundTrunkId = await ensureCustomSipOutboundTrunkForPhone(phone.id, userId, phone.number, outboundTrunkId);
        }
        routeReady = assignmentDirection === "Outbound" || Boolean(dispatchRuleId);
      } catch (error) {
        if (routeChange) {
          await rollbackInboundRoute(routeChange).catch((cleanupError) => {
            console.error(JSON.stringify({
              event: "phone-assign-route-setup-compensation-failed",
              phoneNumberId: phone.id,
              error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
            }));
          });
          routeChange = null;
        }
        routingWarning = error instanceof Error ? error.message : String(error);
        dispatchRuleId = "";
        inboundTrunkId = "";
        routeReady = false;
      }

      try {
        await runMongoTransaction(async (session) => {
          const updated = await phoneMutation.updateLocked(
            {
              $set: {
                agentId: agent._id,
                direction: assignmentDirection,
                dispatchRuleId,
                inboundTrunkId: dispatchRuleId ? inboundTrunkId : "",
                outboundTrunkId:
                  assignmentDirection === "Inbound"
                    ? ""
                    : (outboundTrunkId || outboundTrunkIdForProvider(phone.provider, phone.outboundTrunkId)),
                status: routeReady ? "Ready" : "Needs setup",
              },
            },
            session,
          );
          if (previousAgentId && previousAgentId !== requestedAgentId) {
            await VoiceAgentModel.updateOne(
              { _id: previousAgentId, ownerId: userId, phone: phone.number },
              { $set: { phone: "" } },
              { session },
            );
          }
          const assigned = await VoiceAgentModel.updateOne(
            { _id: agent._id, ownerId: userId },
            { $set: { phone: phone.number } },
            { session },
          );
          if (assigned.matchedCount !== 1) {
            throw new HttpError(409, "The selected agent changed while the phone number was being assigned.");
          }
          return String(updated._id);
        });
      } catch (error) {
        if (routeChange) {
          await rollbackInboundRoute(routeChange).catch((cleanupError) => {
            console.error(JSON.stringify({
              event: "phone-assign-route-compensation-failed",
              phoneNumberId: phone.id,
              error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
            }));
          });
        }
        if (assignmentDirection !== "Outbound") {
          await markPhoneRouteNeedsSetup(phoneMutation, "phone-assign-route-state-reconcile-failed");
        }
        throw error;
      }

      if (routeChange) {
        await phoneMutation.assertHeld()
          .then(() => finalizeInboundRoute(routeChange))
          .catch((cleanupError) => {
            const message = cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
            routingWarning = [routingWarning, `The new route is active, but old-route cleanup needs a sync: ${message}`]
              .filter(Boolean)
              .join(" ");
            console.error(JSON.stringify({
              event: "phone-assign-stale-route-cleanup-failed",
              phoneNumberId: phone.id,
              error: message,
            }));
          });
      }
    }

    await invalidateDashboardCache(userId);
    const populated = await PhoneNumberModel.findOne({
      _id: phone._id,
      ownerId: userId,
      lifecycle: { $ne: "deleting" },
    }).populate<{ agentId: VoiceAgentDocument | null }>("agentId");
    if (!populated) {
      throw new HttpError(409, "The phone number changed while its assignment was being returned.");
    }
    await recordPostCommitAudit(request, {
      action: requestedAgentId ? "phone_number.agent_assigned" : "phone_number.agent_unassigned",
      resource: "phone_number",
      resourceId: populated.id,
      before,
      after: phoneAuditSnapshot(populated),
    });
    response.json({ number: populated, routingWarning });
  } finally {
    await phoneMutation.release().catch((error) => {
      console.error(JSON.stringify({
        event: "phone-number-mutation-release-failed",
        phoneNumberId: request.params.phoneNumberId,
        error: error instanceof Error ? error.message : String(error),
      }));
    });
  }
}

export async function deletePhoneNumber(request: AuthenticatedRequest, response: Response) {
  const userId = ownerId(request);
  if (!isValidObjectId(request.params.phoneNumberId)) {
    throw new HttpError(400, "Invalid phone number id.");
  }

  const phoneMutation = await acquirePhoneNumberMutation(
    userId,
    request.params.phoneNumberId,
    { deleting: true },
  );
  const phone = phoneMutation.phone;

  try {
    const before = phoneAuditSnapshot(phone);
    const warnings: string[] = [];
    const previousAgentId = phone.agentId ? String(phone.agentId) : "";

    const activeCall = await CallDetailRecordModel.exists({
      ownerId: userId,
      status: { $in: ["initiated", "ringing", "active"] },
      $or: [
        { phoneNumberId: phone._id },
        { direction: "inbound", calledNumber: phone.number },
        { direction: "outbound", callerNumber: phone.number },
      ],
    });
    if (activeCall) {
      await phoneMutation.cancelDelete();
      throw new HttpError(
        409,
        "This number has an active call. End the call and pause any campaign using it before deleting.",
      );
    }

    if (
      phone.dispatchRuleId
      || phone.inboundTrunkId
      || phone.direction !== "Outbound"
    ) {
      try {
        await removePhoneNumberRouting(phone.number, userId);
      } catch (error) {
        warnings.push(`LiveKit cleanup: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    if (phone.provider === "Vobiz") {
      try {
        const credentials = await getVobizCredentials(userId, phone.vobizSource === "master" ? "master" : "auto");
        await unassignVobizNumberFromTrunk(credentials, phone.number);
      } catch (error) {
        warnings.push(`Vobiz cleanup: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    await runMongoTransaction(async (session) => {
      if (previousAgentId) {
        await VoiceAgentModel.updateOne(
          { _id: previousAgentId, ownerId: userId, phone: phone.number },
          { $set: { phone: "" } },
          { session },
        );
      }
      await releasePhoneNumberOwnership(userId, phone.number, phone.id, session);
      await phoneMutation.deleteLocked(session);
      return phone.id;
    });
    phoneMutation.complete();
    if (phone.provider === "Vobiz" && phone.vobizSource === "master") {
      await putMasterNumberInReleasedPool({
        number: phone.number,
        providerNumberId: phone.providerNumberId,
        country: inferCountryFromPhone(phone.number, phone.region),
        region: phone.region,
        monthlyFee: phone.monthlyFee,
        currency: phone.currency,
        releasedFromOrgId: userId,
        releasedReason: "deleted_by_owner",
      }).catch((poolError) => {
        console.warn(JSON.stringify({
          event: "phone-number-release-pool-upsert-failed",
          phoneNumber: phone.number,
          error: poolError instanceof Error ? poolError.message : String(poolError),
        }));
      });
    }
    await invalidateDashboardCache(userId);
    await recordPostCommitAudit(request, {
      action: "phone_number.deleted",
      resource: "phone_number",
      resourceId: phone.id,
      before,
      after: {},
    });

    response.json({ deleted: true, routingWarning: warnings.join(" ") });
  } finally {
    await phoneMutation.release().catch((error) => {
      console.error(JSON.stringify({
        event: "phone-number-delete-lease-release-failed",
        phoneNumberId: request.params.phoneNumberId,
        error: error instanceof Error ? error.message : String(error),
      }));
    });
  }
}

async function saveVobizRoute(input: {
  userId: string;
  agent: VoiceAgentDocument;
  credentials: VobizCredentials;
  number: VobizNumber;
  label?: string;
  direction: "Inbound" | "Outbound" | "Both";
  reservation: PhoneNumberReservationLease;
  vobizSource?: "byo" | "master";
}) {
  await input.reservation.assertHeld();
  const pendingPhone = await PhoneNumberModel.create({
    ownerId: input.userId,
    number: input.number.e164,
    label: cleanText(input.label, `${input.agent.name} line`),
    direction: input.direction,
    region: [input.number.region, input.number.country].filter(Boolean).join(", ") || "Vobiz",
    agentId: null,
    inboundTrunkId: "",
    outboundTrunkId: "",
    dispatchRuleId: "",
    provider: "Vobiz",
    providerNumberId: input.number.id,
    vobizSource: input.vobizSource ?? "byo",
    setupFee: input.number.setup_fee ?? 0,
    monthlyFee: input.number.monthly_fee ?? 0,
    currency: input.number.currency ?? "INR",
    ...(input.vobizSource === "master"
      ? {
          billingStatus: "active" as const,
          lastBilledAt: new Date(),
          nextBillingAt: new Date(Date.now() + NUMBER_RENEWAL_PERIOD_MS),
          graceEndsAt: null,
        }
      : {}),
    status: "Needs setup",
    lifecycle: "active",
    mutationToken: input.reservation.token,
    mutationExpiresAt: phoneNumberMutationLeaseExpiry(),
  }).catch((error: unknown) => rethrowPhoneNumberWriteError(error, input.userId, input.number.e164));
  const phoneMutation = await adoptPhoneNumberMutation(
    input.userId,
    pendingPhone.id,
    input.reservation.token,
  );
  await input.reservation.finalize(pendingPhone.id);

  let dispatchRuleId = "";
  let databaseCommitted = false;
  let routeChange: Awaited<ReturnType<typeof createInboundRoute>> | null = null;
  try {
    let inboundTrunkId = "";
    if (input.direction !== "Outbound") {
      const route = await activateVobizInboundRoute(
        input.credentials,
        input.agent,
        input.number.e164,
        phoneMutation.token,
        pendingPhone.dispatchRuleId,
        phoneMutation.assertHeld,
      );
      routeChange = route.routeChange;
      dispatchRuleId = route.dispatchRuleId;
      inboundTrunkId = route.inboundTrunkId;
    }

    let outboundTrunkId = phoneMutation.phone.outboundTrunkId;
    if (input.direction !== "Inbound") {
      const dedicatedOutbound = await configureVobizLiveKitOutbound(
        input.credentials,
        input.number.e164,
        input.userId,
        { preferredTrunkId: outboundTrunkId },
      );
      outboundTrunkId = dedicatedOutbound || outboundTrunkId || env.livekitSipOutboundTrunkId;
    }

    await runMongoTransaction(async (session) => {
      const updated = await phoneMutation.updateLocked(
        {
          $set: {
            agentId: input.agent._id,
            inboundTrunkId: input.direction === "Outbound" ? "" : inboundTrunkId,
            outboundTrunkId: input.direction === "Inbound" ? "" : outboundTrunkId,
            dispatchRuleId,
            status: "Ready",
          },
        },
        session,
      );
      const assigned = await VoiceAgentModel.updateOne(
        { _id: input.agent._id, ownerId: input.userId },
        { $set: { phone: input.number.e164 } },
        { session },
      );
      if (assigned.matchedCount !== 1) {
        throw new HttpError(409, "The selected agent changed while routing was being configured.");
      }
      return String(updated._id);
    });
    databaseCommitted = true;

    if (routeChange) {
      const committedRouteChange = routeChange;
      await phoneMutation.assertHeld()
        .then(() => finalizeInboundRoute(committedRouteChange))
        .catch((cleanupError) => {
          console.error(JSON.stringify({
            event: "phone-import-stale-route-cleanup-failed",
            phoneNumberId: pendingPhone.id,
            error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
          }));
        });
    }

    await invalidateDashboardCache(input.userId);
    const phone = await PhoneNumberModel.findOne({
      _id: pendingPhone._id,
      ownerId: input.userId,
      lifecycle: { $ne: "deleting" },
    }).populate<{ agentId: VoiceAgentDocument }>("agentId");
    if (!phone) {
      throw new HttpError(409, "The phone number changed while routing was being configured.");
    }
    return phone;
  } catch (error) {
    if (!databaseCommitted && routeChange) {
      await rollbackInboundRoute(routeChange).catch((cleanupError) => {
        console.error(JSON.stringify({
          event: "phone-import-route-compensation-failed",
          phoneNumberId: pendingPhone.id,
          error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
        }));
      });
    }
    throw error;
  } finally {
    await phoneMutation.release().catch(() => undefined);
  }
}

function parseSipTransport(value: unknown): SIPTransport {
  const normalized = cleanText(value, "auto").toLowerCase();
  if (normalized === "udp") return SIPTransport.SIP_TRANSPORT_UDP;
  if (normalized === "tcp") return SIPTransport.SIP_TRANSPORT_TCP;
  if (normalized === "tls") return SIPTransport.SIP_TRANSPORT_TLS;
  return SIPTransport.SIP_TRANSPORT_AUTO;
}

async function ensureCustomSipOutboundTrunkForPhone(
  phoneId: string,
  ownerId: string,
  phoneNumber: string,
  currentOutboundTrunkId = "",
): Promise<string> {
  const doc = await PhoneNumberModel.findOne({ _id: phoneId, ownerId })
    .select("+sipConfig.authPasswordEncrypted sipConfig")
    .lean();
  const sipConfig = doc?.sipConfig as {
    terminationUri?: string;
    authUsername?: string;
    authPasswordEncrypted?: string;
    transport?: string;
  } | undefined;
  const terminationUri = cleanText(sipConfig?.terminationUri);
  if (!terminationUri) return currentOutboundTrunkId;
  const authUsername = cleanText(sipConfig?.authUsername);
  let authPassword = "";
  if (sipConfig?.authPasswordEncrypted) {
    try {
      authPassword = decryptSecret(sipConfig.authPasswordEncrypted);
    } catch {
      authPassword = "";
    }
  }
  try {
    return await ensureLiveKitOutboundTrunk(
      `Custom SIP (${phoneNumber})`,
      terminationUri,
      phoneNumber,
      authUsername ? { authUsername, authPassword } : undefined,
      parseSipTransport(sipConfig?.transport),
      {
        preferredTrunkId: currentOutboundTrunkId,
        preserveExistingAuth: !authPassword,
      },
    );
  } catch (trunkError) {
    console.warn(
      `[Custom SIP] LiveKit outbound trunk configuration skipped for ${phoneNumber}: ${trunkError instanceof Error ? trunkError.message : String(trunkError)}`,
    );
    return currentOutboundTrunkId;
  }
}

async function activateVobizInboundRoute(
  credentials: VobizCredentials,
  agent: VoiceAgentDocument,
  phoneNumber: string,
  mutationId: string,
  preferredDispatchRuleId: string,
  assertMutationHeld: () => Promise<void>,
) {
  await configureVobizLiveKitInbound(credentials, phoneNumber);
  return activateLiveKitInboundRoute(
    agent,
    phoneNumber,
    mutationId,
    preferredDispatchRuleId,
    assertMutationHeld,
  );
}

async function activateLiveKitInboundRoute(
  agent: VoiceAgentDocument,
  phoneNumber: string,
  mutationId: string,
  preferredDispatchRuleId: string,
  assertMutationHeld: () => Promise<void>,
) {
  await assertMutationHeld();
  const routeChange = await createInboundRoute(
    agent,
    phoneNumber,
    mutationId,
    preferredDispatchRuleId,
  );
  const rule = routeChange.route;
  const dispatchRuleId = rule.sipDispatchRuleId;
  if (!dispatchRuleId) {
    await rollbackInboundRoute(routeChange).catch(() => undefined);
    throw new HttpError(502, "LiveKit did not return an inbound dispatch rule id.");
  }
  return {
    routeChange,
    dispatchRuleId,
    inboundTrunkId: rule.trunkIds[0] ?? "",
  };
}

export async function activateInboundPhoneNumber(request: AuthenticatedRequest, response: Response) {
  const userId = ownerId(request);
  if (!isValidObjectId(request.params.phoneNumberId)) {
    throw new HttpError(400, "Invalid phone number id.");
  }

  const phoneMutation = await acquirePhoneNumberMutation(userId, request.params.phoneNumberId);
  const existing = phoneMutation.phone;

  try {
    const requestedDirection = typeof request.body.direction === "string"
      ? phoneDirection(request.body.direction)
      : undefined;
    if (requestedDirection === "Outbound") {
      throw new HttpError(400, "Inbound activation needs direction Inbound or Both.");
    }

    const requestedAgentId = cleanText(request.body.agentId);
    const agentId = requestedAgentId || String(existing.agentId ?? "");
    if (!agentId || !isValidObjectId(agentId)) {
      throw new HttpError(409, "Assign an agent before activating inbound calls.");
    }

    const agent = await VoiceAgentModel.findOne({ _id: agentId, ownerId: userId });
    if (!agent) throw new HttpError(404, "Voice agent not found.");

    const before = phoneAuditSnapshot(existing);
    const previousAgentId = existing.agentId ? String(existing.agentId) : "";
    const label = cleanText(request.body.label);
    const nextDirection = requestedDirection ?? (existing.direction === "Outbound" ? "Both" : existing.direction);
    await phoneMutation.updateLocked({ $set: { status: "Needs setup" } });
    let route: Awaited<ReturnType<typeof activateVobizInboundRoute>>;
    try {
      route = existing.provider === "Vobiz"
        ? await activateVobizInboundRoute(
            await getVobizCredentials(userId, existing.vobizSource === "master" ? "master" : "auto"),
            agent,
            existing.number,
            phoneMutation.token,
            existing.dispatchRuleId,
            phoneMutation.assertHeld,
          )
        : await activateLiveKitInboundRoute(
            agent,
            existing.number,
            phoneMutation.token,
            existing.dispatchRuleId,
            phoneMutation.assertHeld,
          );
    } catch (error) {
      await markPhoneRouteNeedsSetup(
        phoneMutation,
        "phone-activation-route-setup-reconcile-failed",
      );
      throw error;
    }

    let outboundTrunkId = existing.direction === "Inbound" ? "" : existing.outboundTrunkId;
    if (existing.provider === "Vobiz" && nextDirection !== "Inbound") {
      const credentials = await getVobizCredentials(userId, existing.vobizSource === "master" ? "master" : "auto");
      const dedicatedTrunkId = await configureVobizLiveKitOutbound(credentials, existing.number, userId, {
        preferredTrunkId: outboundTrunkId,
      });
      outboundTrunkId = dedicatedTrunkId || outboundTrunkId || env.livekitSipOutboundTrunkId;
    }
    if (existing.provider === "SIP" && nextDirection !== "Inbound" && (!outboundTrunkId || outboundTrunkId === env.livekitSipOutboundTrunkId)) {
      outboundTrunkId = await ensureCustomSipOutboundTrunkForPhone(existing.id, userId, existing.number, outboundTrunkId);
    }
    if (existing.provider === "Twilio" && nextDirection !== "Inbound" && (!outboundTrunkId || outboundTrunkId === env.livekitSipOutboundTrunkId)) {
      if (env.twilioSipOutboundTrunkId) {
        outboundTrunkId = env.twilioSipOutboundTrunkId;
      } else if (env.twilioSipTerminationUri) {
        try {
          outboundTrunkId = await ensureLiveKitOutboundTrunk(
            `Twilio Outbound (${existing.number})`,
            env.twilioSipTerminationUri,
            existing.number,
            env.twilioSipAuthUsername
              ? {
                  authUsername: env.twilioSipAuthUsername,
                  authPassword: env.twilioSipAuthPassword,
                }
              : undefined,
          );
        } catch (trunkError) {
          console.warn(
            `[Twilio] LiveKit outbound trunk configuration skipped for ${existing.number}: ${trunkError instanceof Error ? trunkError.message : String(trunkError)}`,
          );
        }
      }
    }
    if (existing.provider === "Plivo" && nextDirection !== "Inbound" && (!outboundTrunkId || outboundTrunkId === env.livekitSipOutboundTrunkId)) {
      if (env.plivoSipOutboundTrunkId) {
        outboundTrunkId = env.plivoSipOutboundTrunkId;
      } else if (env.plivoSipTerminationUri) {
        try {
          outboundTrunkId = await ensureLiveKitOutboundTrunk(
            `Plivo Outbound (${existing.number})`,
            env.plivoSipTerminationUri,
            existing.number,
            env.plivoSipAuthUsername
              ? {
                  authUsername: env.plivoSipAuthUsername,
                  authPassword: env.plivoSipAuthPassword,
                }
              : undefined,
          );
        } catch (trunkError) {
          console.warn(
            `[Plivo] LiveKit outbound trunk configuration skipped for ${existing.number}: ${trunkError instanceof Error ? trunkError.message : String(trunkError)}`,
          );
        }
      }
    }

    try {
      await runMongoTransaction(async (session) => {
        const updated = await phoneMutation.updateLocked(
          {
            $set: {
              agentId: agent._id,
              direction: nextDirection,
              label: label || existing.label,
              inboundTrunkId: route.inboundTrunkId,
              outboundTrunkId:
                nextDirection === "Inbound"
                  ? ""
                  : (outboundTrunkId || outboundTrunkIdForProvider(existing.provider, existing.outboundTrunkId)),
              dispatchRuleId: route.dispatchRuleId,
              status: "Ready",
            },
          },
          session,
        );
        if (previousAgentId && previousAgentId !== agentId) {
          await VoiceAgentModel.updateOne(
            { _id: previousAgentId, ownerId: userId, phone: existing.number },
            { $set: { phone: "" } },
            { session },
          );
        }
        const assigned = await VoiceAgentModel.updateOne(
          { _id: agent._id, ownerId: userId },
          { $set: { phone: existing.number } },
          { session },
        );
        if (assigned.matchedCount !== 1) {
          throw new HttpError(409, "The selected agent changed while inbound routing was being activated.");
        }
        return String(updated._id);
      });
    } catch (error) {
      await rollbackInboundRoute(route.routeChange).catch((cleanupError) => {
        console.error(JSON.stringify({
          event: "phone-activation-route-compensation-failed",
          phoneNumberId: existing.id,
          error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
        }));
      });
      await markPhoneRouteNeedsSetup(
        phoneMutation,
        "phone-activation-route-state-reconcile-failed",
      );
      throw error;
    }

    let routingWarning = "";
    await phoneMutation.assertHeld()
      .then(() => finalizeInboundRoute(route.routeChange))
      .catch((cleanupError) => {
        const message = cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
        routingWarning = `The inbound route is active, but old-route cleanup needs a sync: ${message}`;
        console.error(JSON.stringify({
          event: "phone-activation-stale-route-cleanup-failed",
          phoneNumberId: existing.id,
          error: message,
        }));
      });

    await invalidateDashboardCache(userId);
    const phone = await PhoneNumberModel.findOne({
      _id: existing._id,
      ownerId: userId,
      lifecycle: { $ne: "deleting" },
    }).populate<{ agentId: VoiceAgentDocument }>("agentId");
    if (!phone) {
      throw new HttpError(409, "The phone number changed while inbound routing was being returned.");
    }
    await recordPostCommitAudit(request, {
      action: "phone_number.inbound_activated",
      resource: "phone_number",
      resourceId: String(phone._id),
      before,
      after: phoneAuditSnapshot(phone),
    });
    response.json({ number: phone, routingWarning });
  } finally {
    await phoneMutation.release().catch(() => undefined);
  }
}

export async function listVobizAccountNumbers(request: AuthenticatedRequest, response: Response) {
  const credentials = await getVobizCredentials(ownerId(request));
  response.json(await listVobizOwnedNumbers(credentials));
}

export async function browseVobizInventory(request: AuthenticatedRequest, response: Response) {
  const userId = ownerId(request);
  const requestedSource = cleanText(request.query.source);
  const preferredSource = requestedSource === "byo" ? "byo" : requestedSource === "master" ? "master" : "auto";
  const [{ credentials, source, defaultNumberPriceInr }, masterConfig, wallet, concurrencyCapacity] = await Promise.all([
    resolveVobizCredentialsForOrg(userId, preferredSource),
    getMasterVobizConfig(),
    ensureCreditWallet(userId),
    organizationCallCapacity(userId),
  ]);
  const requestedCountry = cleanText(request.query.country).toUpperCase();
  const requestedSearch = cleanText(request.query.search);
  const inventory = await listVobizInventory(credentials, {
    country: requestedCountry,
    search: requestedSearch,
    page: Number(request.query.page) || 1,
    perPage: Number(request.query.perPage) || 25,
  });
  const providerItems = source === "master" && defaultNumberPriceInr > 0
    ? inventory.items.map((item) => {
        const providerMonthly = Number(item.monthly_fee ?? 0);
        const effectiveMonthly = Math.max(defaultNumberPriceInr, providerMonthly);
        return {
          ...item,
          monthly_fee: effectiveMonthly,
          currency: item.currency || "INR",
        };
      })
    : inventory.items;

  let items = providerItems;
  if (source === "master" && (Number(request.query.page) || 1) === 1) {
    const now = new Date();
    const poolQuery: Record<string, unknown> = {
      $or: [
        { status: "available" },
        { status: "assigning", assignLockExpiresAt: { $lte: now } },
      ],
    };
    if (requestedCountry) {
      poolQuery.country = requestedCountry;
    }
    if (requestedSearch) {
      const escaped = requestedSearch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      poolQuery.number = { $regex: escaped, $options: "i" };
    }
    const releasedPool = await ReleasedMasterNumberModel.find(poolQuery)
      .sort({ releasedAt: -1 })
      .limit(50)
      .lean();
    if (releasedPool.length > 0) {
      const poolNumbers: VobizNumber[] = releasedPool.map((entry) => ({
        id: entry.providerNumberId || String(entry._id),
        e164: entry.number,
        country: entry.country || "IN",
        region: entry.region || "India",
        status: "available",
        setup_fee: 0,
        monthly_fee: Math.max(defaultNumberPriceInr, Number(entry.monthlyFee ?? 0)),
        currency: entry.currency || "INR",
        voice_enabled: true,
        capabilities: { voice: true },
      }));
      const poolE164Set = new Set(poolNumbers.map((n) => n.e164));
      items = [...poolNumbers, ...providerItems.filter((item) => !poolE164Set.has(item.e164))];
    }
  }
  const inrPerUsd = Number.isFinite(env.costRates.inrPerUsd) && env.costRates.inrPerUsd > 0
    ? env.costRates.inrPerUsd
    : 96.5;
  response.json({
    ...inventory,
    items,
    source,
    masterConfigured: masterConfig.configured,
    defaultNumberPriceInr,
    inrPerUsd,
    razorpayConfigured: razorpayConfigured(),
    concurrencyCapacity,
    concurrencySlotPriceInr: CONCURRENCY_SLOT_PRICE_INR,
    defaultFreeConcurrency: DEFAULT_FREE_CONCURRENCY,
    concurrencyPacks: publicConcurrencyPacks,
    wallet: {
      balanceCredits: wallet.balanceCredits,
      currency: wallet.currency,
    },
  });
}

export async function importPhoneNumber(request: AuthenticatedRequest, response: Response) {
  const userId = ownerId(request);
  const agent = await findAgent(request);
  const { credentials, source: vobizSource } = await resolveVobizCredentialsForOrg(userId);
  const requestedNumber = requireE164(request.body.phoneNumber);
  const reservation = await reservePhoneNumber(userId, requestedNumber);

  try {
    const vobizNumber = await findVobizOwnedNumber(
      credentials,
      requestedNumber,
    );
    const phone = await saveVobizRoute({
      userId,
      agent,
      credentials,
      number: vobizNumber,
      label: request.body.label,
      direction: phoneDirection(request.body.direction),
      reservation,
      vobizSource,
    });
    if (!phone) throw new HttpError(500, "The imported phone number could not be saved.");
    await reservation.finalize(String(phone._id));
    await recordPostCommitAudit(request, {
      action: "phone_number.imported",
      resource: "phone_number",
      resourceId: String(phone._id),
      after: phoneAuditSnapshot(phone),
    });
    response.status(201).json({ number: phone });
  } finally {
    await reservation.release().catch(() => undefined);
  }
}

export async function purchasePhoneNumber(request: AuthenticatedRequest, response: Response) {
  const userId = ownerId(request);
  const requestedNumber = requireE164(request.body.phoneNumber);
  const reservation = await reservePhoneNumber(userId, requestedNumber, { operation: "purchase" });
  let claimedPoolToken = "";
  const releaseClaimedPoolLock = async () => {
    if (!claimedPoolToken) return;
    const tokenToRelease = claimedPoolToken;
    claimedPoolToken = "";
    await ReleasedMasterNumberModel.updateOne(
      { number: requestedNumber, assignLockToken: tokenToRelease },
      { $set: { status: "available", assignLockToken: "", assignLockExpiresAt: null } },
    ).catch(() => undefined);
  };

  try {
    const requestedSource = cleanText(request.body.source);
    const preferredSource = requestedSource === "byo" ? "byo" : requestedSource === "master" ? "master" : "auto";
    const { credentials, source: vobizSource, defaultNumberPriceInr } = await resolveVobizCredentialsForOrg(
      userId,
      preferredSource,
    );
    let vobizNumber = reservation.purchaseRecovery === "confirmed"
      ? recoveredVobizNumber(reservation.confirmedProviderNumber, requestedNumber)
      : null;

    if (!vobizNumber && reservation.purchaseRecovery !== "none") {
      try {
        vobizNumber = await findVobizOwnedNumber(credentials, requestedNumber);
      } catch (error) {
        if (!(error instanceof HttpError) || error.statusCode !== 404) {
          await reservation.markPurchaseUnconfirmed().catch(() => undefined);
          if (error instanceof HttpError && error.statusCode === 400) throw error;
          throw new VobizPurchaseUnconfirmedError();
        }
      }
    }

    let walletDebitedAmount = 0;
    let feeCurrency = cleanText(request.body.currency, "INR").toUpperCase();

    if (!vobizNumber) {
      let claimedPoolEntry: {
        monthlyFee?: number;
        currency?: string;
        country?: string;
        region?: string;
        providerNumberId?: string;
      } | null = null;

      if (vobizSource === "master") {
        const now = new Date();
        const lockToken = randomUUID();
        const claimed = await ReleasedMasterNumberModel.findOneAndUpdate(
          {
            number: requestedNumber,
            $or: [
              { status: "available" },
              { status: "assigning", assignLockExpiresAt: { $lte: now } },
            ],
          },
          {
            $set: {
              status: "assigning",
              assignLockToken: lockToken,
              assignLockExpiresAt: new Date(now.getTime() + 5 * 60_000),
            },
          },
          { new: true },
        ).lean();
        if (claimed) {
          claimedPoolToken = lockToken;
          claimedPoolEntry = claimed;
        }
      }

      if (vobizSource === "master") {
        // Resolve authoritative fee from reclaimed pool or Master Vobiz inventory and debit prepaid wallet first.
        let setupFee = 0;
        let monthlyFee = 0;
        if (claimedPoolEntry) {
          setupFee = 0;
          monthlyFee = Math.max(0, Number(claimedPoolEntry.monthlyFee ?? 0));
          feeCurrency = (claimedPoolEntry.currency || cleanText(request.body.currency, "INR")).toUpperCase();
        } else {
          const inventoryLookup = await listVobizInventory(credentials, {
            country: cleanText(request.body.country) || undefined,
            search: requestedNumber.replace(/^\+/, ""),
            perPage: 25,
          }).catch(() => ({ items: [] as VobizNumber[] }));
          const matched = inventoryLookup.items.find((item) => item.e164 === requestedNumber);
          setupFee = Math.max(0, Number(matched?.setup_fee ?? 0));
          monthlyFee = Math.max(0, Number(matched?.monthly_fee ?? 0));
          feeCurrency = (matched?.currency || cleanText(request.body.currency, "INR")).toUpperCase();
        }
        const providerTotal = setupFee + monthlyFee;
        const effectiveTotal = defaultNumberPriceInr > 0
          ? Math.max(defaultNumberPriceInr, providerTotal)
          : providerTotal;
        const wallet = await ensureCreditWallet(userId);
        const inrPerUsd = Number.isFinite(env.costRates.inrPerUsd) && env.costRates.inrPerUsd > 0
          ? env.costRates.inrPerUsd
          : 96.5;
        let chargeInWalletCurrency = effectiveTotal;
        if (feeCurrency !== wallet.currency) {
          chargeInWalletCurrency = feeCurrency === "INR" && wallet.currency === "USD"
            ? effectiveTotal / inrPerUsd
            : feeCurrency === "USD" && wallet.currency === "INR"
              ? effectiveTotal * inrPerUsd
              : effectiveTotal;
        }
        try {
          const debitResult = await deductWalletForPhoneNumber({
            orgId: userId,
            phoneNumber: requestedNumber,
            amountInWalletCurrency: chargeInWalletCurrency,
            idempotencyKey: reservation.idempotencyKey,
            description: `Vobiz number purchase (${requestedNumber})`,
            metadata: {
              vobizSource: "master",
              fromReleasedPool: Boolean(claimedPoolEntry),
              setupFee,
              monthlyFee,
              sourceCurrency: feeCurrency,
            },
          });
          walletDebitedAmount = debitResult.debitedAmount;
        } catch (debitError) {
          await releaseClaimedPoolLock();
          throw debitError;
        }
      }

      await reservation.assertHeld();
      await reservation.beginPurchaseAttempt();
      try {
        if (claimedPoolEntry) {
          try {
            vobizNumber = await findVobizOwnedNumber(credentials, requestedNumber);
          } catch (ownedErr) {
            if (ownedErr instanceof HttpError && ownedErr.statusCode === 404) {
              await ReleasedMasterNumberModel.deleteOne({
                number: requestedNumber,
                assignLockToken: claimedPoolToken,
              }).catch(() => undefined);
              claimedPoolToken = "";
              vobizNumber = await purchaseVobizNumber(
                credentials,
                requestedNumber,
                cleanText(request.body.currency),
                reservation.idempotencyKey,
              );
            } else {
              throw ownedErr;
            }
          }
        } else {
          vobizNumber = await purchaseVobizNumber(
            credentials,
            requestedNumber,
            cleanText(request.body.currency),
            reservation.idempotencyKey,
          );
        }
      } catch (error) {
        if (error instanceof VobizPurchaseUnconfirmedError) {
          await reservation.markPurchaseUnconfirmed().catch(() => undefined);
        } else {
          await releaseClaimedPoolLock();
          if (walletDebitedAmount > 0) {
            await refundWalletForPhoneNumber({
              orgId: userId,
              phoneNumber: requestedNumber,
              amountInWalletCurrency: walletDebitedAmount,
              idempotencyKey: reservation.idempotencyKey,
              description: `Refund for failed Vobiz number purchase (${requestedNumber})`,
            }).catch(() => undefined);
          }
          if (
            error instanceof HttpError
            && [400, 404, 409, 422].includes(error.statusCode)
          ) {
            await reservation.markPurchaseFailed().catch(() => undefined);
          }
        }
        throw error;
      }
    }

    await reservation.markPurchaseConfirmed(vobizNumber as unknown as Record<string, unknown>);
    const direction = phoneDirection(request.body.direction);
    const requestedAgentId = cleanText(request.body.agentId);
    const agent = requestedAgentId ? await findAgent(request) : null;
    const effectiveMonthlyFee = vobizSource === "master" && defaultNumberPriceInr > 0
      ? Math.max(defaultNumberPriceInr, Number(vobizNumber.monthly_fee ?? 0))
      : (vobizNumber.monthly_fee ?? 0);
    const enrichedNumber: VobizNumber = {
      ...vobizNumber,
      monthly_fee: effectiveMonthlyFee,
      currency: vobizNumber.currency ?? feeCurrency,
    };
    const now = new Date();
    const phone = agent
      ? await saveVobizRoute({
          userId,
          agent,
          credentials,
          number: enrichedNumber,
          label: request.body.label,
          direction,
          reservation,
          vobizSource,
        })
      : await (async () => {
          await reservation.assertHeld();
          return PhoneNumberModel.create({
            ownerId: userId,
            number: enrichedNumber.e164,
            label: cleanText(request.body.label, `${enrichedNumber.region || enrichedNumber.country} Vobiz number`),
            direction,
            region: [enrichedNumber.region, enrichedNumber.country].filter(Boolean).join(", ") || "Vobiz",
            agentId: null,
            inboundTrunkId: "",
            outboundTrunkId: "",
            dispatchRuleId: "",
            provider: "Vobiz",
            providerNumberId: enrichedNumber.id,
            vobizSource,
            setupFee: enrichedNumber.setup_fee ?? 0,
            monthlyFee: enrichedNumber.monthly_fee ?? 0,
            currency: enrichedNumber.currency ?? cleanText(request.body.currency, "INR"),
            ...(vobizSource === "master"
              ? {
                  billingStatus: "active" as const,
                  lastBilledAt: now,
                  nextBillingAt: new Date(now.getTime() + NUMBER_RENEWAL_PERIOD_MS),
                  graceEndsAt: null,
                }
              : {}),
            status: "Needs setup",
          }).catch((error: unknown) => rethrowPhoneNumberWriteError(error, userId, requestedNumber));
        })();
    if (!phone) throw new HttpError(500, "The purchased phone number could not be saved.");
    if (claimedPoolToken) {
      await ReleasedMasterNumberModel.deleteOne({
        number: requestedNumber,
        assignLockToken: claimedPoolToken,
      }).catch(() => undefined);
    }
    await reservation.finalize(String(phone._id));
    await recordPostCommitAudit(request, {
      action: "phone_number.purchased",
      resource: "phone_number",
      resourceId: String(phone._id),
      after: phoneAuditSnapshot(phone),
    });
    response.status(201).json({ number: phone });
  } catch (error) {
    if (error instanceof VobizPurchaseUnconfirmedError) {
      await reservation.markPurchaseUnconfirmed().catch(() => undefined);
    } else {
      await releaseClaimedPoolLock();
    }
    throw error;
  } finally {
    await reservation.release().catch(() => undefined);
  }
}

export async function syncPhoneNumbers(request: AuthenticatedRequest, response: Response) {
  const userId = ownerId(request);
  const routes = await PhoneNumberModel.find({ ownerId: userId, provider: "Vobiz", lifecycle: { $ne: "deleting" } })
    .select("_id number vobizSource");
  const hasMasterRoutes = routes.some((route) => route.vobizSource === "master");
  const credentials = await getVobizCredentials(userId, hasMasterRoutes && routes.every((r) => r.vobizSource === "master") ? "master" : "auto");
  const vobiz = await listVobizOwnedNumbers(credentials);

  let repaired = 0;
  let needsSetup = 0;
  const errors: { number: string; message: string }[] = [];

  for (const listedRoute of routes) {
    let phoneMutation;
    try {
      phoneMutation = await acquirePhoneNumberMutation(userId, String(listedRoute._id));
    } catch (error) {
      errors.push({
        number: listedRoute.number,
        message: error instanceof Error ? error.message : String(error),
      });
      continue;
    }

    const route = await phoneMutation.phone.populate<{ agentId: VoiceAgentDocument | null }>("agentId");
    try {
      const routeCredentials = await getVobizCredentials(
        userId,
        route.vobizSource === "master" ? "master" : "auto",
      );
      if (route.direction === "Outbound") {
        if (route.status === "Ready") {
          let outboundTrunkId = route.outboundTrunkId;
          const dedicatedTrunkId = await configureVobizLiveKitOutbound(routeCredentials, route.number, userId, {
            preferredTrunkId: outboundTrunkId,
          });
          outboundTrunkId = dedicatedTrunkId || outboundTrunkId || env.livekitSipOutboundTrunkId;
          if (outboundTrunkId !== route.outboundTrunkId) {
            await phoneMutation.updateLocked({
              $set: { outboundTrunkId },
            });
            repaired += 1;
          }
        }
        continue;
      }

      if (!route.agentId) {
        await phoneMutation.updateLocked({
          $set: {
            status: "Needs setup",
            inboundTrunkId: "",
            dispatchRuleId: "",
          },
        });
        needsSetup += 1;
        errors.push({ number: route.number, message: "Assign an agent before creating an inbound route." });
        continue;
      }

      let routeChange: Awaited<ReturnType<typeof createInboundRoute>> | null = null;
      try {
        await phoneMutation.updateLocked({ $set: { status: "Needs setup" } });
        const inboundRoute = await activateVobizInboundRoute(
          routeCredentials,
          route.agentId,
          route.number,
          phoneMutation.token,
          route.dispatchRuleId,
          phoneMutation.assertHeld,
        );
        routeChange = inboundRoute.routeChange;
        let outboundTrunkId = route.direction === "Inbound" ? "" : route.outboundTrunkId;
        if (route.direction !== "Inbound") {
          const dedicatedTrunkId = await configureVobizLiveKitOutbound(routeCredentials, route.number, userId, {
            preferredTrunkId: outboundTrunkId,
          });
          outboundTrunkId = dedicatedTrunkId || outboundTrunkId || env.livekitSipOutboundTrunkId;
        }
        await phoneMutation.updateLocked({
          $set: {
            inboundTrunkId: inboundRoute.inboundTrunkId,
            outboundTrunkId,
            dispatchRuleId: inboundRoute.dispatchRuleId,
            status: "Ready",
          },
        });
        repaired += 1;
        await phoneMutation.assertHeld()
          .then(() => finalizeInboundRoute(inboundRoute.routeChange))
          .catch((cleanupError) => {
            const message = cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
            errors.push({
              number: route.number,
              message: `Route repaired, but stale-route cleanup failed: ${message}`,
            });
            console.error(JSON.stringify({
              event: "phone-sync-stale-route-cleanup-failed",
              phoneNumberId: route.id,
              error: message,
            }));
          });
      } catch (error) {
        if (routeChange) {
          await rollbackInboundRoute(routeChange).catch((cleanupError) => {
            console.error(JSON.stringify({
              event: "phone-sync-route-compensation-failed",
              phoneNumberId: route.id,
              error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
            }));
          });
        }
        await phoneMutation.updateLocked({
          $set: {
            status: "Needs setup",
            inboundTrunkId: "",
            dispatchRuleId: "",
          },
        }).catch(() => undefined);
        needsSetup += 1;
        errors.push({
          number: route.number,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    } finally {
      await phoneMutation.release().catch(() => undefined);
    }
  }

  response.json({
    vobiz,
    routes: {
      total: routes.length,
      repaired,
      needsSetup,
      errors,
    },
  });
}

export async function getVobizConnection(request: AuthenticatedRequest, response: Response) {
  const integration = await getVobizIntegration(ownerId(request));
  response.json({
    connected: integration?.status === "connected",
    accountId: integration?.accountId ?? "",
    status: integration?.status ?? "disconnected",
    ownedNumberCount: integration?.metadata?.ownedNumberCount ?? 0,
    lastVerifiedAt: integration?.lastVerifiedAt ?? null,
  });
}

export async function connectVobizAccount(request: AuthenticatedRequest, response: Response) {
  const authId = cleanText(request.body.authId);
  const authToken = cleanText(request.body.authToken);
  if (!/^(MA|SA)_[A-Za-z0-9]+$/.test(authId)) {
    throw new HttpError(400, "Enter a valid Vobiz Auth ID.");
  }
  if (authToken.length < 20) {
    throw new HttpError(400, "Enter a valid Vobiz Auth Token.");
  }
  const integration = await connectVobiz(ownerId(request), { authId, authToken });
  await recordAuditLog(request, {
    action: "integration.connected",
    resource: "integration",
    resourceId: "vobiz",
    after: { provider: "vobiz", accountId: integration.accountId, status: integration.status },
  });
  response.json({
    connected: true,
    accountId: integration.accountId,
    status: integration.status,
    ownedNumberCount: integration.metadata?.ownedNumberCount ?? 0,
    lastVerifiedAt: integration.lastVerifiedAt,
  });
}

export async function disconnectVobizAccount(request: AuthenticatedRequest, response: Response) {
  await disconnectVobiz(ownerId(request));
  await recordAuditLog(request, {
    action: "integration.disconnected",
    resource: "integration",
    resourceId: "vobiz",
    before: { provider: "vobiz" },
  });
  response.status(204).end();
}

export async function handleTwilioVoiceWebhook(request: Request, response: Response) {
  const to = cleanText(request.body?.To || request.query?.To || request.body?.Called || request.query?.Called);
  const from = cleanText(request.body?.From || request.query?.From || request.body?.Caller || request.query?.Caller);
  const callSid = cleanText(request.body?.CallSid || request.query?.CallSid);

  console.log(JSON.stringify({
    event: "twilio-voice-webhook-received",
    to,
    from,
    callSid,
  }));

  let sipHost = inferredLiveKitSipUri().replace(/^sip:/i, "").trim();
  if (!sipHost && env.livekitSipUri) {
    sipHost = env.livekitSipUri.replace(/^sip:/i, "").trim();
  }

  if (!sipHost) {
    console.error("[Twilio] Cannot forward call: LiveKit SIP host is not configured");
    response.type("text/xml").send(
      `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say>SIP service is temporarily unavailable.</Say>
  <Hangup/>
</Response>`,
    );
    return;
  }

  const sipTarget = `sip:${encodeURIComponent(to)}@${sipHost}`;
  const twiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Dial answerOnBridge="true"${from ? ` callerId="${from}"` : ""}>
    <Sip>${sipTarget}</Sip>
  </Dial>
</Response>`;

  response.type("text/xml").send(twiml);
}

export async function handlePlivoVoiceWebhook(request: Request, response: Response) {
  const to = cleanText(request.body?.To || request.query?.To || request.body?.Called || request.query?.Called);
  const from = cleanText(request.body?.From || request.query?.From || request.body?.Caller || request.query?.Caller);
  const callUuid = cleanText(request.body?.CallUUID || request.query?.CallUUID);

  console.log(JSON.stringify({
    event: "plivo-voice-webhook-received",
    to,
    from,
    callUuid,
  }));

  let sipHost = inferredLiveKitSipUri().replace(/^sip:/i, "").trim();
  if (!sipHost && env.livekitSipUri) {
    sipHost = env.livekitSipUri.replace(/^sip:/i, "").trim();
  }

  if (!sipHost) {
    console.error("[Plivo] Cannot forward call: LiveKit SIP host is not configured");
    response.type("text/xml").send(
      `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Speak>SIP service is temporarily unavailable.</Speak>
  <Hangup/>
</Response>`,
    );
    return;
  }

  // LiveKit expects E.164 phone numbers (e.g. +918065536108) or plain digits.
  // Do NOT percent-encode '+' to '%2B' because LiveKit treats '%2B' literally and fails trunk matching.
  // Plivo XML Dial does not support Twilio's 'answerOnBridge' attribute (causes 'Invalid Answer XML' error 8011).
  const cleanTo = to.startsWith("+") ? to : (to.replace(/\D/g, "") ? `+${to.replace(/\D/g, "")}` : to);
  const sipTarget = `sip:${cleanTo}@${sipHost}`;
  const plivoXml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Dial>
    <User>${sipTarget}</User>
  </Dial>
</Response>`;

  response.type("text/xml").send(plivoXml);
}

