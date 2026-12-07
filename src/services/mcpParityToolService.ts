import { randomBytes } from "node:crypto";
import { Types } from "mongoose";

import {
  addCampaignLeadsForOrg,
  cancelCampaignForOrg,
  createCampaignForOrg,
  launchCampaignForOrg,
  pauseCampaignForOrg,
  resumeCampaignForOrg,
} from "../controllers/campaignController.js";
import {
  createOutboundCallForOrg,
  updateVoiceAgentForOrg,
} from "../controllers/voiceController.js";
import { assertWhiteLabelPublicCallCapacity } from "../middleware/whiteLabelEntitlements.js";
import { CampaignModel } from "../models/Campaign.js";
import { KnowledgeSourceModel } from "../models/KnowledgeSource.js";
import { OrganizationMemberModel } from "../models/OrganizationMember.js";
import { PhoneNumberModel } from "../models/PhoneNumber.js";
import { VoiceAgentModel, type VoiceAgentDocument } from "../models/VoiceAgent.js";
import { WebhookDeliveryModel } from "../models/WebhookDelivery.js";
import {
  WebhookEndpointModel,
  outboundWebhookEvents,
  type OutboundWebhookEvent,
} from "../models/WebhookEndpoint.js";
import { HttpError } from "../utils/httpError.js";
import { normalizeE164 } from "../utils/phoneNumber.js";
import { encryptSecret } from "../utils/secretCrypto.js";
import {
  billingUsage,
  creditBillingSettings,
  ensureBillingSubscription,
  ensureCreditWallet,
  planCatalog,
  whiteLabelPeriodMinutes,
} from "./billingService.js";
import { createKnowledgeSource, fetchKnowledgeUrl } from "./knowledgeService.js";
import type { WhiteLabelModelAccess } from "./whiteLabelModelAccessService.js";

const maximumKnowledgeSourcesPerAgent = 50;

export type AssistantToolExecutionContext = {
  userId?: string;
};

type AssistantWhiteLabelSubscription = {
  status: string;
  limitsSnapshot?: unknown;
  featuresSnapshot?: unknown;
  allowancesSnapshot?: unknown;
  usagePricingSnapshot?: unknown;
  modelAccessSnapshot?: unknown;
  planKey?: string;
  planNameSnapshot?: string;
  currentPeriodStart?: Date | null;
  currentPeriodEnd?: Date | null;
} | null;

export type ParityDependencies = {
  assertReadAccess: (
    organizationId: string,
    feature?: "advancedAnalytics" | "campaigns" | "knowledgeBase" | "integrations",
  ) => Promise<void>;
  assertWriteAccess: (organizationId: string) => Promise<AssistantWhiteLabelSubscription>;
  getSubscription: (organizationId: string) => Promise<AssistantWhiteLabelSubscription>;
};

function escapeRegex(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export async function findWorkspaceAgentByIdentifier(
  organizationId: string,
  identifier: string,
): Promise<VoiceAgentDocument> {
  const trimmed = identifier.trim();
  if (!trimmed) throw new HttpError(400, "An agent name or ID is required.");
  const exactQuery = Types.ObjectId.isValid(trimmed)
    ? { _id: new Types.ObjectId(trimmed), ownerId: organizationId }
    : { name: { $regex: new RegExp(`^${escapeRegex(trimmed)}$`, "i") }, ownerId: organizationId };

  let agent = await VoiceAgentModel.findOne(exactQuery);
  if (!agent && !Types.ObjectId.isValid(trimmed)) {
    agent = await VoiceAgentModel.findOne({
      name: { $regex: new RegExp(escapeRegex(trimmed), "i") },
      ownerId: organizationId,
    });
  }
  if (!agent) {
    throw new HttpError(404, `No voice agent matching '${trimmed}' was found in this workspace.`);
  }
  return agent;
}

export async function findWorkspaceCampaignByIdentifier(
  organizationId: string,
  identifier: string,
) {
  const trimmed = identifier.trim();
  if (!trimmed) throw new HttpError(400, "A campaign name or ID is required.");
  const exactQuery = Types.ObjectId.isValid(trimmed)
    ? { _id: new Types.ObjectId(trimmed), ownerId: organizationId }
    : { name: { $regex: new RegExp(`^${escapeRegex(trimmed)}$`, "i") }, ownerId: organizationId };

  let campaign = await CampaignModel.findOne(exactQuery);
  if (!campaign && !Types.ObjectId.isValid(trimmed)) {
    campaign = await CampaignModel.findOne({
      name: { $regex: new RegExp(escapeRegex(trimmed), "i") },
      ownerId: organizationId,
    }).sort({ createdAt: -1 });
  }
  if (!campaign) {
    throw new HttpError(404, `No campaign matching '${trimmed}' was found in this workspace.`);
  }
  return campaign;
}

async function resolveActorUserId(organizationId: string, providedUserId?: string) {
  const cleaned = typeof providedUserId === "string" ? providedUserId.trim() : "";
  if (Types.ObjectId.isValid(cleaned)) return cleaned;
  const ownerMember = await OrganizationMemberModel.findOne({
    orgId: organizationId,
    role: "owner",
  })
    .select("userId")
    .lean();
  if (ownerMember?.userId) return String(ownerMember.userId);
  const anyMember = await OrganizationMemberModel.findOne({ orgId: organizationId })
    .select("userId")
    .lean();
  if (anyMember?.userId) return String(anyMember.userId);
  return organizationId;
}

function validateWebhookUrl(value: unknown) {
  if (typeof value !== "string" || !value.trim()) {
    throw new HttpError(400, "A valid HTTP or HTTPS webhook URL is required.");
  }
  try {
    const parsed = new URL(value.trim());
    if (!["http:", "https:"].includes(parsed.protocol)) {
      throw new Error("Invalid scheme");
    }
    return parsed.toString();
  } catch {
    throw new HttpError(400, "Webhook URL must be a valid HTTP or HTTPS URL.");
  }
}

function normalizeWebhookEvents(value: unknown): OutboundWebhookEvent[] {
  if (!Array.isArray(value) || value.length === 0) {
    return ["call.ended"];
  }
  const selected = [...new Set(
    value.filter((item): item is OutboundWebhookEvent =>
      typeof item === "string" && outboundWebhookEvents.includes(item as OutboundWebhookEvent)),
  )];
  if (!selected.length) {
    throw new HttpError(
      400,
      `Select at least one supported webhook event: ${outboundWebhookEvents.join(", ")}.`,
    );
  }
  return selected;
}

export async function applyExtendedAgentUpdate(
  organizationId: string,
  agent: VoiceAgentDocument,
  args: Record<string, unknown>,
  modelAccess?: WhiteLabelModelAccess,
) {
  const updateBody: Record<string, unknown> = { ...args };
  delete updateBody.agentNameOrId;
  delete updateBody.version;
  await updateVoiceAgentForOrg(organizationId, agent, updateBody, modelAccess);
  return {
    success: true,
    agentId: String(agent._id),
    name: agent.name,
    status: agent.status,
    language: agent.language,
    voice: agent.voice,
    voiceSpeed: agent.voiceSpeed,
    interruptionSensitivity: agent.interruptionSensitivity,
    pipelineMode: agent.pipelineMode,
    realtimeProvider: agent.realtimeProvider,
    realtimeModel: agent.realtimeModel,
    llmProvider: agent.llmProvider,
    llmModel: agent.llmModel,
    sttProvider: agent.sttProvider,
    sttModel: agent.sttModel,
    ttsProvider: agent.ttsProvider,
    ttsModel: agent.ttsModel,
    firstMessage: agent.firstMessage,
    firstMessageMode: agent.firstMessageMode,
    behavior: agent.behavior,
    analysisPlan: agent.analysisPlan,
    prefetchWebhook: agent.prefetchWebhook,
    endOfCallWebhook: agent.endOfCallWebhook,
    dynamicVariables: agent.dynamicVariables,
    message: `Voice agent '${agent.name}' has been updated successfully.`,
  };
}

export async function runMcpParityTool(
  organizationId: string,
  name: string,
  argumentsValue: Record<string, unknown>,
  deps: ParityDependencies,
  context: AssistantToolExecutionContext = {},
): Promise<{ handled: boolean; result?: unknown }> {
  if (name === "start_outbound_call") {
    await deps.assertWriteAccess(organizationId);
    const identifier = String(argumentsValue.agentNameOrId ?? "").trim();
    const agent = await findWorkspaceAgentByIdentifier(organizationId, identifier);
    await assertWhiteLabelPublicCallCapacity(organizationId, agent);
    const normalizedPhone = normalizeE164(String(argumentsValue.phoneNumber ?? "").trim());
    if (!normalizedPhone) {
      throw new HttpError(400, "A valid destination phoneNumber in E.164 format (with country code, e.g. +919876543210) is required.");
    }
    const callResult = await createOutboundCallForOrg(organizationId, agent, {
      phoneNumber: normalizedPhone,
      phoneNumberId: argumentsValue.phoneNumberId,
      metadata: argumentsValue.metadata,
    });
    return {
      handled: true,
      result: {
        success: true,
        ...callResult,
        agentId: agent.id,
        agentName: agent.name,
        calledNumber: normalizedPhone,
        message: `Outbound call started to ${normalizedPhone} using '${agent.name}'.`,
      },
    };
  }

  if (name === "create_campaign") {
    const subscription = await deps.assertWriteAccess(organizationId);
    if (subscription) {
      const features = subscription.featuresSnapshot as Record<string, unknown> | undefined;
      if (features?.campaigns !== true) {
        throw new HttpError(403, "Campaigns are not included in this workspace plan.");
      }
    }
    const agent = await findWorkspaceAgentByIdentifier(
      organizationId,
      String(argumentsValue.agentNameOrId ?? ""),
    );
    let phoneNumberId = typeof argumentsValue.phoneNumberId === "string" ? argumentsValue.phoneNumberId.trim() : "";
    if (!phoneNumberId) {
      const assignedPhone = await PhoneNumberModel.findOne({
        ownerId: organizationId,
        agentId: agent._id,
        status: "Ready",
        direction: { $in: ["Outbound", "Both"] },
        lifecycle: { $ne: "deleting" },
      })
        .sort({ updatedAt: -1 })
        .select("_id")
        .lean();
      if (!assignedPhone) {
        throw new HttpError(
          409,
          `No Ready Outbound phone number is assigned to '${agent.name}'. Assign one or pass phoneNumberId explicitly.`,
        );
      }
      phoneNumberId = String(assignedPhone._id);
    }
    const actorUserId = await resolveActorUserId(organizationId, context.userId);
    const created = await createCampaignForOrg(organizationId, actorUserId, {
      ...argumentsValue,
      agentId: agent.id,
      phoneNumberId,
    });
    return {
      handled: true,
      result: {
        success: true,
        campaign: created.campaign,
        message: `Campaign '${created.campaign.name}' created in ${created.campaign.status} status. Add contacts before launching.`,
      },
    };
  }

  if (name === "add_campaign_contacts") {
    const subscription = await deps.assertWriteAccess(organizationId);
    if (subscription) {
      const features = subscription.featuresSnapshot as Record<string, unknown> | undefined;
      if (features?.campaigns !== true) {
        throw new HttpError(403, "Campaigns are not included in this workspace plan.");
      }
    }
    const campaign = await findWorkspaceCampaignByIdentifier(
      organizationId,
      String(argumentsValue.campaignNameOrId ?? ""),
    );
    const rawContacts = Array.isArray(argumentsValue.contacts)
      ? argumentsValue.contacts
      : Array.isArray(argumentsValue.leads)
        ? argumentsValue.leads
        : [];
    const leads = rawContacts.map((item) => {
      const row = item && typeof item === "object" && !Array.isArray(item)
        ? item as Record<string, unknown>
        : {};
      const customFields = row.customFields && typeof row.customFields === "object" && !Array.isArray(row.customFields)
        ? row.customFields
        : row.variables && typeof row.variables === "object" && !Array.isArray(row.variables)
          ? row.variables
          : {};
      return {
        ...row,
        customFields,
      };
    });
    const summary = await addCampaignLeadsForOrg(organizationId, campaign.id, leads);
    return {
      handled: true,
      result: {
        success: true,
        campaignId: campaign.id,
        campaignName: campaign.name,
        ...summary,
      },
    };
  }

  if (name === "control_campaign") {
    const subscription = await deps.assertWriteAccess(organizationId);
    if (subscription) {
      const features = subscription.featuresSnapshot as Record<string, unknown> | undefined;
      if (features?.campaigns !== true) {
        throw new HttpError(403, "Campaigns are not included in this workspace plan.");
      }
    }
    const campaign = await findWorkspaceCampaignByIdentifier(
      organizationId,
      String(argumentsValue.campaignNameOrId ?? ""),
    );
    const action = String(argumentsValue.action ?? "").trim().toLowerCase();
    if (!["launch", "start", "pause", "resume", "stop", "cancel"].includes(action)) {
      throw new HttpError(400, "Action must be one of: launch, pause, resume, cancel.");
    }
    if (action === "launch" || action === "start" || action === "resume") {
      const agent = await VoiceAgentModel.findById(campaign.agentId)
        .select("pipelineMode realtimeProvider realtimeModel llmProvider llmModel sttProvider sttModel ttsProvider ttsModel")
        .lean();
      await assertWhiteLabelPublicCallCapacity(organizationId, agent ?? undefined);
    }
    if (action === "launch" || action === "start") {
      return {
        handled: true,
        result: await launchCampaignForOrg(organizationId, campaign.id, {
          mode: argumentsValue.mode,
          scheduledAt: argumentsValue.scheduledAt,
        }),
      };
    }
    if (action === "pause") {
      return {
        handled: true,
        result: await pauseCampaignForOrg(organizationId, campaign.id),
      };
    }
    if (action === "resume") {
      return {
        handled: true,
        result: await resumeCampaignForOrg(organizationId, campaign.id),
      };
    }
    return {
      handled: true,
      result: await cancelCampaignForOrg(organizationId, campaign.id),
    };
  }

  if (name === "add_agent_knowledge") {
    const subscription = await deps.assertWriteAccess(organizationId);
    if (subscription) {
      const features = subscription.featuresSnapshot as Record<string, unknown> | undefined;
      if (features?.knowledgeBase !== true) {
        throw new HttpError(403, "Knowledge base is not included in this workspace plan.");
      }
      const maxSources = Math.max(0, Number((subscription.limitsSnapshot as Record<string, unknown> | undefined)?.knowledgeSources ?? 0));
      if (maxSources > 0) {
        const orgCount = await KnowledgeSourceModel.countDocuments({ ownerId: organizationId });
        if (orgCount >= maxSources) {
          throw new HttpError(402, `Customer plan limit reached: maximum ${maxSources} knowledge sources allowed.`);
        }
      }
    }
    const agent = await findWorkspaceAgentByIdentifier(
      organizationId,
      String(argumentsValue.agentNameOrId ?? ""),
    );
    const existingAgentCount = await KnowledgeSourceModel.countDocuments({ agentId: agent._id });
    if (existingAgentCount >= maximumKnowledgeSourcesPerAgent) {
      throw new HttpError(409, `An agent can have at most ${maximumKnowledgeSourcesPerAgent} knowledge sources.`);
    }

    const sourceType = String(argumentsValue.sourceType ?? (argumentsValue.url ? "url" : "text")).trim().toLowerCase();
    let createdSource;
    if (sourceType === "url") {
      const requestedUrl = String(argumentsValue.url ?? "").trim();
      if (!requestedUrl) throw new HttpError(400, "A website URL is required when sourceType is 'url'.");
      const fetched = await fetchKnowledgeUrl(requestedUrl);
      const resolvedName = String(argumentsValue.name ?? "").trim() || new URL(fetched.url).hostname;
      createdSource = await createKnowledgeSource({
        ownerId: organizationId,
        agentId: agent._id,
        name: resolvedName,
        content: fetched.content,
        sourceType: "url",
        url: fetched.url,
        mimeType: "text/html",
      });
    } else if (sourceType === "text") {
      const resolvedName = String(argumentsValue.name ?? "").trim();
      const content = String(argumentsValue.content ?? "");
      if (!resolvedName) throw new HttpError(400, "Give this knowledge source a name.");
      if (!content.trim()) throw new HttpError(400, "Knowledge content cannot be empty.");
      createdSource = await createKnowledgeSource({
        ownerId: organizationId,
        agentId: agent._id,
        name: resolvedName,
        content,
        sourceType: "text",
      });
    } else {
      throw new HttpError(400, "sourceType must be 'text' or 'url'.");
    }

    const updatedCount = await KnowledgeSourceModel.countDocuments({ agentId: agent._id });
    if (agent.knowledgeSourceCount !== updatedCount) {
      agent.knowledgeSourceCount = updatedCount;
      await agent.save();
    }

    return {
      handled: true,
      result: {
        success: true,
        agentId: agent.id,
        agentName: agent.name,
        source: {
          id: createdSource.id,
          name: createdSource.name,
          sourceType: createdSource.sourceType,
          status: createdSource.status,
          url: createdSource.url,
          characterCount: createdSource.characterCount,
          chunkCount: createdSource.chunkCount,
        },
        knowledgeSourceCount: updatedCount,
      },
    };
  }

  if (name === "list_webhooks") {
    await deps.assertReadAccess(organizationId);
    const webhooks = await WebhookEndpointModel.find({ orgId: organizationId })
      .sort({ createdAt: -1 })
      .lean();
    return {
      handled: true,
      result: {
        webhooks: webhooks.map((hook) => ({
          id: String(hook._id),
          name: hook.name,
          url: hook.url,
          events: hook.events,
          enabled: hook.enabled,
          createdAt: hook.createdAt,
        })),
        eventCatalog: outboundWebhookEvents,
      },
    };
  }

  if (name === "create_webhook") {
    await deps.assertWriteAccess(organizationId);
    const url = validateWebhookUrl(argumentsValue.url);
    const selectedEvents = normalizeWebhookEvents(argumentsValue.events);
    const hookName = typeof argumentsValue.name === "string" && argumentsValue.name.trim()
      ? argumentsValue.name.trim().slice(0, 80)
      : "Webhook";
    const secret = `whsec_${randomBytes(32).toString("base64url")}`;
    const webhook = await WebhookEndpointModel.create({
      orgId: organizationId,
      name: hookName,
      url,
      events: selectedEvents,
      enabled: argumentsValue.enabled !== false,
      secretEncrypted: encryptSecret(secret),
    });
    return {
      handled: true,
      result: {
        success: true,
        webhook: {
          id: webhook.id,
          name: webhook.name,
          url: webhook.url,
          events: webhook.events,
          enabled: webhook.enabled,
          createdAt: webhook.createdAt,
        },
        secret,
        message: "Webhook endpoint created. Store the signing secret securely; it is shown once.",
      },
    };
  }

  if (name === "delete_webhook") {
    await deps.assertWriteAccess(organizationId);
    const webhookId = String(argumentsValue.webhookId ?? "").trim();
    if (!Types.ObjectId.isValid(webhookId)) {
      throw new HttpError(400, "A valid webhookId is required.");
    }
    const deleted = await WebhookEndpointModel.findOneAndDelete({
      _id: webhookId,
      orgId: organizationId,
    });
    if (!deleted) {
      throw new HttpError(404, "Webhook endpoint not found.");
    }
    await WebhookDeliveryModel.deleteMany({ webhookId: deleted._id });
    return {
      handled: true,
      result: {
        success: true,
        deletedWebhookId: webhookId,
        name: deleted.name,
      },
    };
  }

  if (name === "get_billing_summary") {
    await deps.assertReadAccess(organizationId);
    const subscription = await deps.getSubscription(organizationId);
    if (subscription) {
      const [wallet, usage, periodMinutesUsed] = await Promise.all([
        ensureCreditWallet(organizationId),
        billingUsage(organizationId),
        whiteLabelPeriodMinutes(
          organizationId,
          subscription.currentPeriodStart ?? undefined,
          subscription.currentPeriodEnd ?? undefined,
        ),
      ]);
      const allowances = (subscription.allowancesSnapshot ?? {}) as Record<string, unknown>;
      const limits = (subscription.limitsSnapshot ?? {}) as Record<string, unknown>;
      const features = (subscription.featuresSnapshot ?? {}) as Record<string, unknown>;
      const includedMinutes = Number(allowances.includedMinutes ?? 0);
      return {
        handled: true,
        result: {
          billingModel: "white_label",
          plan: {
            key: subscription.planKey ?? "",
            name: subscription.planNameSnapshot ?? subscription.planKey ?? "",
            status: subscription.status,
            limits,
            features,
            includedMinutes,
            includedCredits: Number(allowances.includedCredits ?? 0),
          },
          wallet: {
            balance: wallet.balanceCredits,
            currency: wallet.currency,
            autoReloadEnabled: wallet.autoReloadEnabled,
          },
          usage,
          periodUsage: {
            minutesUsed: Math.round(periodMinutesUsed * 100) / 100,
            minutesRemaining: Math.max(0, Math.round((includedMinutes - periodMinutesUsed) * 100) / 100),
          },
        },
      };
    }

    const [stdSub, wallet, usage] = await Promise.all([
      ensureBillingSubscription(organizationId),
      ensureCreditWallet(organizationId),
      billingUsage(organizationId),
    ]);
    return {
      handled: true,
      result: {
        billingModel: "pay_as_you_go",
        plan: {
          id: stdSub.plan || planCatalog.free.id,
          name: planCatalog.free.name,
          status: stdSub.status,
        },
        wallet: {
          balance: wallet.balanceCredits,
          currency: wallet.currency,
          autoReloadEnabled: wallet.autoReloadEnabled,
          minimumCallStartCredits: creditBillingSettings.minimumCallStartCredits,
        },
        usage,
      },
    };
  }

  return { handled: false };
}
