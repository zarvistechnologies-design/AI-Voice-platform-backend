import { Router, type Request, type Response } from "express";
import { McpServer, OAuthError, createMcpHandler, getOAuthProtectedResourceMetadataUrl, type AuthInfo, type McpRequestContext, type OAuthMetadata, type OAuthTokenVerifier } from "@modelcontextprotocol/server";
import { mcpAuthMetadataRouter, requireBearerAuth } from "@modelcontextprotocol/express";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { z } from "zod";

import {
  beginMcpAuthorization,
  disconnectMcpClient,
  getMcpAuthorizationMetadata,
  getMcpConsent,
  getMcpProtectedResourceMetadata,
  getMcpServerUrl,
  issueMcpOAuthToken,
  mcpConnectionStatus,
  registerMcpOAuthClient,
  respondToMcpConsent,
  revokeMcpOAuthToken,
} from "../controllers/mcpOAuthController.js";
import { asyncHandler } from "../middleware/asyncHandler.js";
import { requireAuth } from "../middleware/auth.js";
import { createRateLimit } from "../middleware/rateLimit.js";
import { McpOAuthTokenModel } from "../models/McpOAuthToken.js";
import { OrganizationMemberModel } from "../models/OrganizationMember.js";
import { OrganizationModel } from "../models/Organization.js";
import { runAssistantTool } from "../services/assistantToolService.js";
import { createHash } from "node:crypto";
import { isValidObjectId, startSession } from "mongoose";
import { AutomationModel, AutomationVersionModel } from "../models/Automation.js";
import { WhatsAppContactGroupModel, WhatsAppTemplateModel } from "../models/WhatsAppEntities.js";
import { WhiteLabelSubscriptionModel } from "../models/WhiteLabelSubscription.js";
import { draftSchema, findOwnedAutomation, graphSchema, validateAutomation } from "../services/automationDefinitionService.js";
import { registerWhatsAppAndWorkflowMcpTools } from "../services/mcpPlatformToolService.js";

const resourceUrl = getMcpServerUrl();
const oauthMetadata = getMcpAuthorizationMetadata() as OAuthMetadata;

const verifier: OAuthTokenVerifier = {
  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const record = await McpOAuthTokenModel.findOne({
      accessTokenHash: createTokenHash(token),
      accessExpiresAt: { $gt: new Date() },
      revokedAt: { $exists: false },
    }).select("clientId userId organizationId scopes accessExpiresAt").lean();
    if (!record) throw new OAuthError("invalid_token", "The Vozon access token is invalid or expired.");

    const [membership, organization] = await Promise.all([
      OrganizationMemberModel.findOne({ userId: record.userId, orgId: record.organizationId }).select("role").lean(),
      OrganizationModel.findById(record.organizationId).select("lifecycleStatus whiteLabelAccountId").lean(),
    ]);
    if (!membership || !organization || organization.lifecycleStatus === "suspended" || organization.lifecycleStatus === "archived") {
      throw new OAuthError("invalid_token", "The Vozon workspace access for this token is no longer active.");
    }

    return {
      token,
      clientId: record.clientId,
      scopes: record.scopes,
      expiresAt: Math.floor(record.accessExpiresAt.getTime() / 1000),
      resource: resourceUrl,
      extra: { userId: record.userId, organizationId: record.organizationId, role: membership.role },
    };
  },
};

function createTokenHash(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

const authorizationMiddleware = requireBearerAuth({
  verifier,
  requiredScopes: ["vozon:read"],
  resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resourceUrl),
  expectedResource: resourceUrl,
});

const mcpHandler = createMcpHandler((context: McpRequestContext) => {
  const server = new McpServer({ name: "vozon", version: "1.0.0" });
  const organizationId = String(context.authInfo?.extra?.organizationId ?? "");
  const canWrite = context.authInfo?.scopes.includes("vozon:write") && ["owner", "admin"].includes(String(context.authInfo?.extra?.role ?? ""));
  const userId = String(context.authInfo?.extra?.userId ?? "");
  const writeDenied = () => ({ isError: true as const, content: [{ type: "text" as const, text: "Reconnect Claude with Vozon write access as a workspace owner or admin." }] });

  server.registerTool(
    "list_agents",
    {
      description: "List the voice agents in the connected Vozon workspace with their status, language, voice, and assigned phone.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async () => ({
      content: [{ type: "text", text: JSON.stringify(await runAssistantTool(organizationId, "list_agents", "{}")) }],
    }),
  );

  server.registerTool(
    "get_agent_details",
    {
      description: "Inspect the complete configuration of a specific voice agent, including its system prompt, greeting (firstMessage), voice, language, status, and assigned phone number.",
      inputSchema: z.object({
        agentNameOrId: z.string().describe("The name or ID of the voice agent to inspect."),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ agentNameOrId }) => ({
      content: [{ type: "text", text: JSON.stringify(await runAssistantTool(organizationId, "get_agent_details", JSON.stringify({ agentNameOrId }))) }],
    }),
  );

  server.registerTool(
    "create_agent",
    {
      description: "Create a new voice agent in this workspace.",
      inputSchema: z.object({
        name: z.string().describe("Name of the agent (e.g. 'Customer Support', 'Booking Assistant')."),
        prompt: z.string().optional().describe("System instructions or behavioral prompt for the voice agent."),
        firstMessage: z.string().optional().describe("First greeting the agent speaks when answering a call."),
        language: z.string().optional().describe("Language for the voice agent (e.g. 'English', 'Hindi')."),
        team: z.string().optional().describe("Team name."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async (args) => canWrite
      ? { content: [{ type: "text" as const, text: JSON.stringify(await runAssistantTool(organizationId, "create_agent", JSON.stringify(args))) }] }
      : { isError: true, content: [{ type: "text" as const, text: "Only workspace owners and admins can create voice agents." }] },
  );

  server.registerTool(
    "update_agent",
    {
      description: "Update the configuration of an existing voice agent (prompt, greeting, status, language, voice, voiceSpeed, pipeline/realtime models, turn detection/voicemail behavior, webhooks, and analysisPlan).",
      inputSchema: z.object({
        agentNameOrId: z.string().describe("The name or ID of the voice agent to update."),
        name: z.string().optional().describe("Updated agent display name."),
        team: z.string().optional().describe("Updated team name."),
        prompt: z.string().optional().describe("Updated system instructions/prompt."),
        firstMessage: z.string().optional().describe("Updated greeting."),
        firstMessageMode: z.enum(["assistant-speaks-first", "user-speaks-first", "model-generated"]).optional().describe("Greeting turn mode."),
        language: z.string().optional().describe("Updated language."),
        status: z.enum(["Live", "Draft", "Paused"]).optional().describe("Updated status."),
        pipelineMode: z.enum(["realtime", "pipeline"]).optional().describe("Voice engine mode."),
        realtimeProvider: z.string().optional().describe("Realtime provider (e.g. 'gemini', 'openai')."),
        realtimeModel: z.string().optional().describe("Realtime model ID."),
        llmProvider: z.string().optional().describe("Pipeline LLM provider."),
        llmModel: z.string().optional().describe("Pipeline LLM model ID."),
        sttProvider: z.string().optional().describe("Pipeline STT provider."),
        sttModel: z.string().optional().describe("Pipeline STT model ID."),
        ttsProvider: z.string().optional().describe("Pipeline TTS provider."),
        ttsModel: z.string().optional().describe("Pipeline TTS model ID."),
        voice: z.string().optional().describe("Voice speaker or voice ID."),
        voiceSpeed: z.number().min(0.5).max(2).optional().describe("Speaking speed multiplier (0.5 to 2.0)."),
        interruptionSensitivity: z.enum(["low", "medium", "high"]).optional().describe("Caller interruption sensitivity."),
        temperature: z.number().min(0).max(2).optional().describe("Sampling temperature (0 to 2)."),
        behavior: z.object({
          interruptions: z.boolean().optional(),
          userStartsFirst: z.boolean().optional(),
          endpointingMode: z.enum(["fast", "balanced", "patient"]).optional(),
          responseDelayMs: z.number().min(0).max(5000).optional(),
          maxIdleSeconds: z.number().min(5).max(600).optional(),
          maxCallDurationSeconds: z.number().min(30).max(7200).optional(),
          voicemailHandling: z.boolean().optional(),
          voicemailAction: z.enum(["leave-message", "hangup"]).optional(),
          voicemailMessage: z.string().optional(),
        }).optional().describe("Turn detection, silence timeout, interruption, and voicemail settings."),
        callSettings: z.object({
          recordingEnabled: z.boolean().optional(),
          doNotCallDetection: z.boolean().optional(),
          sessionContinuation: z.boolean().optional(),
          memoryEnabled: z.boolean().optional(),
        }).optional(),
        prefetchWebhook: z.string().optional().describe("Pre-call context fetch webhook URL (empty string clears it)."),
        endOfCallWebhook: z.string().optional().describe("End-of-call webhook URL; supports dynamic URL variables like {{lead_key}}."),
        dynamicVariables: z.array(z.string()).optional().describe("List of dynamic variable names used in the prompt."),
        analysisPlan: z.object({
          enabled: z.boolean().optional(),
          fields: z.array(z.object({
            key: z.string(),
            label: z.string().optional(),
            type: z.enum(["string", "number", "boolean", "date", "enum"]).optional(),
            description: z.string().optional(),
            required: z.boolean().optional(),
            options: z.array(z.string()).optional(),
          })).max(20).optional(),
        }).optional().describe("Post-call structured extraction fields (structuredOutput)."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async (args) => canWrite
      ? { content: [{ type: "text" as const, text: JSON.stringify(await runAssistantTool(organizationId, "update_agent", JSON.stringify(args), { userId })) }] }
      : { isError: true, content: [{ type: "text" as const, text: "Only workspace owners and admins can update voice agents." }] },
  );

  server.registerTool(
    "start_outbound_call",
    {
      description: "Start a single test or outbound call to a phone number using a Live voice agent with optional prompt/webhook metadata.",
      inputSchema: z.object({
        agentNameOrId: z.string().describe("Live voice agent name or ID."),
        phoneNumber: z.string().describe("Destination phone number in E.164 format with country code (e.g. +919876543210)."),
        phoneNumberId: z.string().optional().describe("Optional Ready outbound phone number record ID."),
        metadata: z.record(z.string(), z.unknown()).optional().describe("Dynamic variables passed into the agent prompt and webhooks."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async (args) => canWrite
      ? { content: [{ type: "text" as const, text: JSON.stringify(await runAssistantTool(organizationId, "start_outbound_call", JSON.stringify(args), { userId })) }] }
      : { isError: true, content: [{ type: "text" as const, text: "Only workspace owners and admins can trigger outbound calls." }] },
  );

  server.registerTool(
    "get_recent_calls",
    {
      description: "Retrieve recent individual calls from the connected workspace, including callId, status, duration, failure reasons, and preview.",
      inputSchema: z.object({
        limit: z.number().int().min(1).max(50).default(15).describe("Number of recent calls to return (1-50)."),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ limit }) => ({
      content: [{ type: "text", text: JSON.stringify(await runAssistantTool(organizationId, "get_recent_calls", JSON.stringify({ limit }))) }],
    }),
  );

  server.registerTool(
    "get_call_summary",
    {
      description: "Get aggregate call totals over a calendar number of DAYS for the connected Vozon workspace.",
      inputSchema: z.object({ days: z.number().int().min(1).max(90).default(7) }),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ days }) => ({
      content: [{ type: "text", text: JSON.stringify(await runAssistantTool(organizationId, "get_call_summary", JSON.stringify({ days }))) }],
    }),
  );

  server.registerTool(
    "get_call_transcript",
    {
      description: "Retrieve the full verbatim conversation transcript of a call (turn-by-turn dialog between caller and voice agent), along with duration, sentiment, recording URL, and caller phone number. If callId is omitted, it retrieves the most recent call with a transcript.",
      inputSchema: z.object({
        callId: z.string().optional().describe("Optional call ID or room name. If omitted, the latest call with a transcript is returned."),
        agentName: z.string().optional().describe("Optional agent name to find the latest call for."),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async (args) => ({
      content: [{ type: "text", text: JSON.stringify(await runAssistantTool(organizationId, "get_call_transcript", JSON.stringify(args))) }],
    }),
  );

  server.registerTool(
    "get_call_details",
    {
      description: "Retrieve technical diagnostics and metrics for a specific call (or latest call), including latency (P50/P90), cost breakdown, error messages, SIP termination codes, and recording URL.",
      inputSchema: z.object({
        callId: z.string().optional().describe("Optional call ID. If omitted, details for the latest call are returned."),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async (args) => ({
      content: [{ type: "text", text: JSON.stringify(await runAssistantTool(organizationId, "get_call_details", JSON.stringify(args))) }],
    }),
  );

  server.registerTool(
    "list_phone_numbers",
    {
      description: "List all active, pending, or configured phone numbers in the connected workspace, showing their assigned voice agents, provider, and monthly fee.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async () => ({
      content: [{ type: "text", text: JSON.stringify(await runAssistantTool(organizationId, "list_phone_numbers", "{}")) }],
    }),
  );

  server.registerTool(
    "list_campaigns",
    {
      description: "List recent outbound campaigns and their status in the connected workspace.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async () => ({ content: [{ type: "text", text: JSON.stringify(await runAssistantTool(organizationId, "list_campaigns", "{}")) }] }),
  );

  server.registerTool(
    "get_campaign_performance",
    {
      description: "Analyze lead outcomes, call statuses and failure reasons for a campaign. Defaults to the latest campaign.",
      inputSchema: z.object({ campaignNameOrId: z.string().optional() }),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async (args) => ({ content: [{ type: "text", text: JSON.stringify(await runAssistantTool(organizationId, "get_campaign_performance", JSON.stringify(args))) }] }),
  );

  server.registerTool(
    "get_follow_up_candidates",
    {
      description: "Find campaign contacts needing follow-up review, excluding scheduled callbacks and verified conversions. This tool never schedules a call.",
      inputSchema: z.object({ campaignNameOrId: z.string().optional() }),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async (args) => ({ content: [{ type: "text", text: JSON.stringify(await runAssistantTool(organizationId, "get_follow_up_candidates", JSON.stringify(args))) }] }),
  );

  server.registerTool(
    "get_agent_performance",
    {
      description: "Review a voice agent's call results, latency and failure reasons over a recent day range.",
      inputSchema: z.object({ agentNameOrId: z.string(), days: z.number().int().min(1).max(90).optional() }),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async (args) => ({ content: [{ type: "text", text: JSON.stringify(await runAssistantTool(organizationId, "get_agent_performance", JSON.stringify(args))) }] }),
  );

  server.registerTool(
    "search_agent_knowledge",
    {
      description: "Search indexed knowledge sources for a voice agent, returning short cited excerpts.",
      inputSchema: z.object({ agentNameOrId: z.string(), query: z.string() }),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async (args) => ({ content: [{ type: "text", text: JSON.stringify(await runAssistantTool(organizationId, "search_agent_knowledge", JSON.stringify(args))) }] }),
  );

  server.registerTool(
    "create_campaign",
    {
      description: "Create a new outbound calling campaign in draft status for a Live agent.",
      inputSchema: z.object({
        name: z.string().describe("Campaign name."),
        agentNameOrId: z.string().describe("Live voice agent name or ID."),
        phoneNumberId: z.string().optional().describe("Optional Ready outbound phone number ID; defaults to an assigned Ready number."),
        goal: z.string().optional().describe("Campaign goal."),
        successCriteria: z.string().optional().describe("Criteria for qualified/successful calls."),
        timezone: z.string().optional().describe("IANA timezone (e.g. 'Asia/Kolkata')."),
        windowStart: z.string().optional().describe("Daily calling start time HH:mm (default '09:00')."),
        windowEnd: z.string().optional().describe("Daily calling end time HH:mm (default '18:00')."),
        dailyLimit: z.number().int().min(1).max(100000).optional(),
        concurrency: z.number().int().min(1).max(100).optional(),
        maxAttempts: z.number().int().min(1).max(10).optional(),
        retryGapSeconds: z.number().int().min(60).max(2592000).optional(),
        detectVoicemail: z.boolean().optional(),
        automaticCallbacks: z.boolean().optional(),
        idempotencyKey: z.string().optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async (args) => canWrite
      ? { content: [{ type: "text" as const, text: JSON.stringify(await runAssistantTool(organizationId, "create_campaign", JSON.stringify(args), { userId })) }] }
      : { isError: true, content: [{ type: "text" as const, text: "Only workspace owners and admins can create campaigns." }] },
  );

  server.registerTool(
    "add_campaign_contacts",
    {
      description: "Upload 1 to 500 contacts with custom variables (customer_name, bank, city, lead_key, d_check, etc.) to a draft campaign.",
      inputSchema: z.object({
        campaignNameOrId: z.string().describe("Draft campaign name or ID."),
        contacts: z.array(z.object({
          phone: z.string().describe("Destination E.164 phone number with country code."),
          name: z.string().optional(),
          email: z.string().optional(),
          company: z.string().optional(),
          customFields: z.record(z.string(), z.unknown()).optional().describe("Custom variables such as lead_key, d_check, bank, city."),
          automationConsentConfirmed: z.boolean().optional(),
        })).min(1).max(500),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async (args) => canWrite
      ? { content: [{ type: "text" as const, text: JSON.stringify(await runAssistantTool(organizationId, "add_campaign_contacts", JSON.stringify(args), { userId })) }] }
      : { isError: true, content: [{ type: "text" as const, text: "Only workspace owners and admins can add campaign contacts." }] },
  );

  server.registerTool(
    "control_campaign",
    {
      description: "Launch (start), pause, resume, or cancel an outbound campaign.",
      inputSchema: z.object({
        campaignNameOrId: z.string().describe("Campaign name or ID."),
        action: z.enum(["launch", "pause", "resume", "cancel"]).describe("Lifecycle action."),
        mode: z.enum(["now", "schedule"]).optional().describe("Used with action='launch'."),
        scheduledAt: z.string().optional().describe("ISO timestamp when action='launch' and mode='schedule'."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    async (args) => canWrite
      ? { content: [{ type: "text" as const, text: JSON.stringify(await runAssistantTool(organizationId, "control_campaign", JSON.stringify(args), { userId })) }] }
      : { isError: true, content: [{ type: "text" as const, text: "Only workspace owners and admins can control campaigns." }] },
  );

  server.registerTool(
    "add_agent_knowledge",
    {
      description: "Add a text document or webpage URL knowledge source to a voice agent.",
      inputSchema: z.object({
        agentNameOrId: z.string().describe("Voice agent name or ID."),
        sourceType: z.enum(["text", "url"]).describe("Source type: 'text' or 'url'."),
        name: z.string().optional().describe("Name of the knowledge source."),
        content: z.string().optional().describe("Text content (when sourceType='text')."),
        url: z.string().optional().describe("HTTP/HTTPS webpage URL (when sourceType='url')."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async (args) => canWrite
      ? { content: [{ type: "text" as const, text: JSON.stringify(await runAssistantTool(organizationId, "add_agent_knowledge", JSON.stringify(args), { userId })) }] }
      : { isError: true, content: [{ type: "text" as const, text: "Only workspace owners and admins can modify knowledge sources." }] },
  );

  server.registerTool(
    "list_webhooks",
    {
      description: "List configured workspace outbound webhooks and available event types.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async () => ({ content: [{ type: "text", text: JSON.stringify(await runAssistantTool(organizationId, "list_webhooks", "{}", { userId })) }] }),
  );

  server.registerTool(
    "create_webhook",
    {
      description: "Create a webhook endpoint (e.g. for TeleCRM or custom CRM) subscribing to call.started, call.ended, call.failed, or transcript.ready.",
      inputSchema: z.object({
        name: z.string().optional().describe("Webhook name (e.g. 'TeleCRM')."),
        url: z.string().describe("HTTP or HTTPS destination URL."),
        events: z.array(z.enum(["call.started", "call.ended", "call.failed", "transcript.ready"])).optional(),
        enabled: z.boolean().optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async (args) => canWrite
      ? { content: [{ type: "text" as const, text: JSON.stringify(await runAssistantTool(organizationId, "create_webhook", JSON.stringify(args), { userId })) }] }
      : { isError: true, content: [{ type: "text" as const, text: "Only workspace owners and admins can create webhooks." }] },
  );

  server.registerTool(
    "delete_webhook",
    {
      description: "Delete a workspace webhook endpoint by ID.",
      inputSchema: z.object({ webhookId: z.string().describe("Webhook ID.") }),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    async (args) => canWrite
      ? { content: [{ type: "text" as const, text: JSON.stringify(await runAssistantTool(organizationId, "delete_webhook", JSON.stringify(args), { userId })) }] }
      : { isError: true, content: [{ type: "text" as const, text: "Only workspace owners and admins can delete webhooks." }] },
  );

  server.registerTool(
    "list_connected_integrations",
    {
      description: "List connected third-party CRM/workspace integrations in this Vozon workspace.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async () => ({ content: [{ type: "text", text: JSON.stringify(await runAssistantTool(organizationId, "list_connected_integrations", "{}", { userId })) }] }),
  );

  server.registerTool(
    "get_billing_summary",
    {
      description: "View workspace wallet balance, currency, credit/minute usage, and plan limits.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async () => ({ content: [{ type: "text", text: JSON.stringify(await runAssistantTool(organizationId, "get_billing_summary", "{}", { userId })) }] }),
  );

  server.registerTool("list_automations", {
    description: "List workflows in this workspace, including status and revision.",
    inputSchema: z.object({}),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, async () => ({ content: [{ type: "text", text: JSON.stringify(await AutomationModel.find({ ownerId: organizationId }).select("name description status revision publishedVersion updatedAt").sort({ updatedAt: -1 }).limit(100).lean()) }] }));

  server.registerTool("list_whatsapp_templates", {
    description: "List this workspace's WhatsApp templates and approval status for use in automation drafts.",
    inputSchema: z.object({}),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, async () => ({ content: [{ type: "text", text: JSON.stringify(await WhatsAppTemplateModel.find({ ownerId: organizationId }).select("name language status category bodyText").sort({ updatedAt: -1 }).limit(100).lean()) }] }));

  server.registerTool("list_contact_groups", {
    description: "List WhatsApp contact groups and counts in this workspace. Does not send messages.",
    inputSchema: z.object({}),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, async () => ({ content: [{ type: "text", text: JSON.stringify(await WhatsAppContactGroupModel.find({ ownerId: organizationId }).select("name description contactCount").sort({ name: 1 }).limit(100).lean()) }] }));

  server.registerTool("get_automation", {
    description: "Inspect a workflow draft graph so it can be edited safely.",
    inputSchema: z.object({ automationId: z.string() }),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, async ({ automationId }) => {
    if (!isValidObjectId(automationId)) return { isError: true, content: [{ type: "text" as const, text: "Invalid workflow ID." }] };
    const flow = await findOwnedAutomation(organizationId, automationId);
    return { content: [{ type: "text" as const, text: JSON.stringify({ id: flow.id, name: flow.name, description: flow.description, status: flow.status, revision: flow.revision, draft: flow.draft, publishedVersion: flow.publishedVersion }) }] };
  });

  server.registerTool("create_automation", {
    description: "Create a workflow draft (schemaVersion: 1). Typical post-call graph: trigger(event:'call_completed', callDirection:'all', agentId, consentConfirmed:'true') -> decision(decisionType:'agentic', agentGoal) -> [sourceHandle:'interested'] -> whatsapp(messageMode:'template', templateName, language, senderPhoneNumberId) -> end; plus end nodes for 'callback', 'not_interested', 'unknown'. Drafts do not run until published with publish_automation.",
    inputSchema: draftSchema.omit({ revision: true }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  }, async (args) => {
    if (!canWrite) return writeDenied();
    const subscription = await WhiteLabelSubscriptionModel.findOne({ orgId: organizationId }).sort({ createdAt: -1 }).select("status").lean();
    if (subscription && !["active", "trialing"].includes(subscription.status)) {
      return { isError: true, content: [{ type: "text" as const, text: "This workspace subscription does not allow creating workflows." }] };
    }
    const draft = draftSchema.parse(args);
    const issues = await validateAutomation(organizationId, draft.graph);
    const flow = await AutomationModel.create({ ownerId: organizationId, name: draft.name, description: draft.description, draft: draft.graph, createdBy: userId });
    return { content: [{ type: "text" as const, text: JSON.stringify({ id: flow.id, name: flow.name, status: flow.status, revision: flow.revision, issues }) }] };
  });

  server.registerTool("update_automation", {
    description: "Replace a workflow draft graph using its current revision. Does not publish or start the workflow.",
    inputSchema: draftSchema.extend({ automationId: z.string(), revision: z.number().int().min(1) }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  }, async ({ automationId, ...args }) => {
    if (!canWrite) return writeDenied();
    if (!isValidObjectId(automationId)) return { isError: true, content: [{ type: "text" as const, text: "Invalid workflow ID." }] };
    const subscription = await WhiteLabelSubscriptionModel.findOne({ orgId: organizationId }).sort({ createdAt: -1 }).select("status").lean();
    if (subscription && !["active", "trialing"].includes(subscription.status)) {
      return { isError: true, content: [{ type: "text" as const, text: "This workspace subscription does not allow updating workflows." }] };
    }
    const draft = draftSchema.parse(args);
    const flow = await AutomationModel.findOneAndUpdate({ _id: automationId, ownerId: organizationId, revision: draft.revision }, { $set: { name: draft.name, description: draft.description, draft: draft.graph }, $inc: { revision: 1 } }, { new: true, runValidators: true });
    if (!flow) return { isError: true, content: [{ type: "text" as const, text: "Workflow not found or revision changed. Read it again before updating." }] };
    const issues = await validateAutomation(organizationId, draft.graph);
    return { content: [{ type: "text" as const, text: JSON.stringify({ id: flow.id, name: flow.name, revision: flow.revision, issues }) }] };
  });

  server.registerTool("publish_automation", {
    description: "Publish and activate a validated workflow. This may automatically call or message contacts when its trigger occurs. Use only after the user explicitly asks to activate this specific workflow.",
    inputSchema: z.object({ automationId: z.string(), confirmPublish: z.literal(true) }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  }, async ({ automationId }) => {
    if (!canWrite) return writeDenied();
    if (!isValidObjectId(automationId)) return { isError: true, content: [{ type: "text" as const, text: "Invalid workflow ID." }] };
    const flow = await findOwnedAutomation(organizationId, automationId);
    const subscription = await WhiteLabelSubscriptionModel.findOne({ orgId: organizationId }).sort({ createdAt: -1 }).select("status featuresSnapshot").lean();
    if (subscription && !["active", "trialing"].includes(subscription.status)) return { isError: true, content: [{ type: "text" as const, text: "This workspace subscription does not allow publishing workflows." }] };
    const issues = await validateAutomation(organizationId, graphSchema.parse(flow.draft), subscription?.featuresSnapshot as Record<string, unknown> | undefined, true);
    if (issues.length) return { isError: true, content: [{ type: "text" as const, text: JSON.stringify({ message: "Resolve workflow checks before publishing.", issues }) }] };
    const dbSession = await startSession();
    try {
      await dbSession.withTransaction(async () => {
        const updated = await AutomationModel.findOneAndUpdate({ _id: flow._id, ownerId: organizationId, revision: flow.revision, publishedVersion: flow.publishedVersion }, { $set: { status: "live", published: flow.draft, publishedAt: new Date(), publishedBy: userId, triggerCursor: "" }, $inc: { publishedVersion: 1 } }, { new: true, session: dbSession });
        if (!updated) throw new Error("Workflow changed while publishing. Read it again and retry.");
        await AutomationVersionModel.create([{ ownerId: organizationId, automationId: flow._id, version: flow.publishedVersion + 1, graph: flow.draft, name: flow.name, publishedBy: userId }], { session: dbSession });
      });
    } finally { await dbSession.endSession(); }
    return { content: [{ type: "text" as const, text: JSON.stringify({ id: automationId, status: "live", publishedVersion: flow.publishedVersion + 1 }) }] };
  });

  registerWhatsAppAndWorkflowMcpTools(server, { organizationId, userId, canWrite: Boolean(canWrite), writeDenied });

  return server;
});
const nodeHandler = toNodeHandler(mcpHandler);

export const oauthRouter = Router();
const registrationLimit = createRateLimit({ windowMs: 60 * 60_000, max: 300, message: "Too many OAuth client registrations. Try again later." });
const oauthTokenLimit = createRateLimit({ windowMs: 60_000, max: 60, message: "Too many OAuth requests. Try again shortly." });
oauthRouter.post("/register", registrationLimit, asyncHandler(registerMcpOAuthClient));
oauthRouter.get("/authorize", oauthTokenLimit, asyncHandler(beginMcpAuthorization));
oauthRouter.post("/token", oauthTokenLimit, asyncHandler(issueMcpOAuthToken));
oauthRouter.post("/revoke", oauthTokenLimit, asyncHandler(revokeMcpOAuthToken));

export const mcpMetadataRouter = mcpAuthMetadataRouter({
  oauthMetadata,
  resourceServerUrl: resourceUrl,
  scopesSupported: ["vozon:read", "vozon:write"],
  resourceName: "Vozon",
});

export const mcpHttpRouter = Router();
mcpHttpRouter.all("/", authorizationMiddleware, (request: Request, response: Response) => {
  void nodeHandler(request, response, request.body);
});

export const mcpConsentApiRouter = Router();
mcpConsentApiRouter.get("/metadata", (_request, response) => response.json({ ...getMcpProtectedResourceMetadata(), authorization_server: getMcpAuthorizationMetadata().issuer }));
mcpConsentApiRouter.get("/consent", requireAuth, asyncHandler(getMcpConsent));
mcpConsentApiRouter.post("/consent", requireAuth, asyncHandler(respondToMcpConsent));
mcpConsentApiRouter.get("/connections", requireAuth, asyncHandler(mcpConnectionStatus));
mcpConsentApiRouter.delete("/connections/:clientId", requireAuth, asyncHandler(disconnectMcpClient));
