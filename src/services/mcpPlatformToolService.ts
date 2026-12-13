import type { McpServer } from "@modelcontextprotocol/server";
import { isValidObjectId } from "mongoose";
import { z } from "zod";
import { AutomationModel, AutomationRunModel } from "../models/Automation.js";
import { ProviderIntegrationModel } from "../models/ProviderIntegration.js";
import {
  WhatsAppAgentConfigModel,
  WhatsAppConversationModel,
  WhatsAppCustomAgentModel,
  WhatsAppFlowModel,
  WhatsAppMessageModel,
  WhatsAppTemplateModel,
} from "../models/WhatsAppEntities.js";
import { decryptSecret } from "../utils/secretCrypto.js";
import { simulateWhatsAppFlowStep, type WhatsAppFlowEdgeDef, type WhatsAppFlowNodeDef } from "./whatsappFlowBuilderService.js";
import { getConnectedWhatsAppForOrg } from "./whatsappProductionService.js";
import { createWabaTemplate, sendWhatsAppMessage } from "./whatsappService.js";

export type McpToolCtx = {
  organizationId: string;
  userId: string;
  canWrite: boolean;
  writeDenied: () => { isError: true; content: Array<{ type: "text"; text: string }> };
};

const ok = (payload: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(payload) }],
});

const fail = (message: string) => ({
  isError: true as const,
  content: [{ type: "text" as const, text: message }],
});

const flowNodeSchema = z.object({
  id: z.string(),
  type: z.enum(["trigger", "message", "form", "condition", "action", "delay", "api_request"]),
  title: z.string(),
  description: z.string().default(""),
  x: z.number().optional(),
  y: z.number().optional(),
  messageMode: z.enum(["text", "buttons", "list", "cta_url", "template", "catalog"]).optional(),
  buttons: z.array(z.string()).optional(),
  headerText: z.string().optional(),
  footerText: z.string().optional(),
  listButtonText: z.string().optional(),
  listSections: z.array(z.object({
    title: z.string(),
    rows: z.array(z.object({ id: z.string(), title: z.string(), description: z.string().optional() })),
  })).optional(),
  dynamicOptionsVar: z.string().optional(),
  dynamicOptionIdField: z.string().optional(),
  dynamicOptionTitleField: z.string().optional(),
  dynamicOptionDescField: z.string().optional(),
  ctaLabel: z.string().optional(),
  ctaUrl: z.string().optional(),
  templateName: z.string().optional(),
  templateLanguage: z.string().optional(),
  templateVariables: z.string().optional(),
  captureField: z.string().optional(),
  validationType: z.enum(["none", "email", "number", "phone", "date", "regex", "location"]).optional(),
  validationPattern: z.string().optional(),
  validationErrorPrompt: z.string().optional(),
  delayValue: z.number().optional(),
  delayUnit: z.enum(["minutes", "hours", "days"]).optional(),
  cancelOnReply: z.boolean().optional(),
  apiMethod: z.enum(["GET", "POST", "PUT"]).optional(),
  apiUrl: z.string().optional(),
  apiHeadersJson: z.string().optional(),
  apiBodyTemplate: z.string().optional(),
  responseMappings: z.array(z.object({ jsonPath: z.string(), variableName: z.string() })).optional(),
  conditionMode: z.enum(["reply", "case_status", "case_priority", "order_status", "tag", "api_status", "variable"]).optional(),
  compareVariable: z.string().optional(),
  actionKind: z.string().optional(),
  tagName: z.string().optional(),
  handoffMessage: z.string().optional(),
}).passthrough();

const flowEdgeSchema = z.object({
  from: z.string(),
  to: z.string(),
  caseLabel: z.string().optional(),
  matchKeywords: z.string().optional(),
});

export function registerWhatsAppAndWorkflowMcpTools(server: McpServer, ctx: McpToolCtx) {
  const { organizationId, canWrite, writeDenied } = ctx;

  // --- WhatsApp Connection & Templates ---
  server.registerTool("get_whatsapp_status", {
    description: "Get connected WhatsApp Business numbers (phoneNumberId, wabaId, displayPhoneNumber, verifiedName, status, coexistence) and template counts for this workspace.",
    inputSchema: z.object({}),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, async () => {
    const [integrations, templateCount] = await Promise.all([
      ProviderIntegrationModel.find({ ownerId: organizationId, provider: "whatsapp" }).lean(),
      WhatsAppTemplateModel.countDocuments({ ownerId: organizationId }),
    ]);
    return ok({
      connectedNumbers: integrations.map((i) => ({
        id: String(i._id),
        status: i.status,
        phoneNumberId: i.accountId,
        wabaId: (i.metadata as Record<string, unknown> | undefined)?.wabaId || "",
        displayPhoneNumber: (i.metadata as Record<string, unknown> | undefined)?.displayPhoneNumber || "",
        verifiedName: (i.metadata as Record<string, unknown> | undefined)?.verifiedName || "",
        isPrimary: Boolean((i.metadata as Record<string, unknown> | undefined)?.isPrimary),
        coexistence: Boolean((i.metadata as Record<string, unknown> | undefined)?.coexistence),
      })),
      templateCount,
    });
  });

  server.registerTool("create_whatsapp_template", {
    description: "Submit a new WhatsApp template to Meta for approval and save it in this workspace. Note: Post-call Automation workflows require text-only templates (no IMAGE header).",
    inputSchema: z.object({
      name: z.string().describe("Lowercase template name with underscores (e.g. 'appointment_confirmation_hi')."),
      category: z.enum(["UTILITY", "MARKETING", "AUTHENTICATION"]).default("UTILITY"),
      language: z.string().default("en_US").describe("Meta language code (e.g. 'en_US', 'en', 'hi', 'gu')."),
      bodyText: z.string().describe("Template body text. Use {{1}}, {{2}} for variables if needed."),
      headerText: z.string().optional().describe("Optional plain text header."),
      footerText: z.string().optional().describe("Optional footer text."),
      phoneNumberId: z.string().optional().describe("Optional connected phoneNumberId to resolve WABA."),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  }, async (args) => {
    if (!canWrite) return writeDenied();
    const conn = await getConnectedWhatsAppForOrg(organizationId, args.phoneNumberId);
    if (!conn?.wabaId || !conn.accessToken) return fail("WhatsApp Business account (WABA) is not connected for this workspace.");
    const created = await createWabaTemplate(conn.wabaId, conn.accessToken, {
      name: args.name,
      category: args.category,
      language: args.language,
      headerType: args.headerText ? "TEXT" : undefined,
      headerText: args.headerText,
      bodyText: args.bodyText,
      footerText: args.footerText,
    });
    const cleanName = args.name.trim().toLowerCase().replace(/[^a-z0-9_]/g, "_");
    await WhatsAppTemplateModel.updateOne(
      { ownerId: organizationId, name: cleanName, language: args.language },
      {
        $set: {
          ownerId: organizationId,
          name: cleanName,
          category: args.category,
          language: args.language,
          status: created.status,
          metaTemplateId: created.id,
          components: [
            ...(args.headerText ? [{ type: "HEADER", format: "TEXT", text: args.headerText }] : []),
            { type: "BODY", text: args.bodyText },
            ...(args.footerText ? [{ type: "FOOTER", text: args.footerText }] : []),
          ],
          bodyText: args.bodyText,
        },
      },
      { upsert: true },
    );
    return ok({ ok: true, name: cleanName, language: args.language, category: args.category, id: created.id, status: created.status });
  });

  // --- WhatsApp Live Chat & Messaging ---
  server.registerTool("list_whatsapp_conversations", {
    description: "List recent WhatsApp Live Chat conversations with contactPhone, contactName, mode ('ai' or 'human'), assignedAgentId, activeFlowId, and lastMessageText.",
    inputSchema: z.object({
      limit: z.number().int().min(1).max(50).default(20),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, async ({ limit }) => {
    const convs = await WhatsAppConversationModel.find({ ownerId: organizationId })
      .sort({ lastMessageTimestamp: -1 })
      .limit(limit)
      .lean();
    return ok(convs.map((c) => ({
      id: String(c._id),
      contactPhone: c.contactPhone,
      contactName: c.contactName,
      recipientPhoneNumberId: c.recipientPhoneNumberId,
      mode: c.mode,
      status: c.status,
      assignedAgentId: c.assignedAgentId,
      activeFlowId: c.activeFlowId,
      lastMessageText: c.lastMessageText,
      lastMessageTimestamp: c.lastMessageTimestamp,
    })));
  });

  server.registerTool("get_whatsapp_messages", {
    description: "Read recent WhatsApp messages for a conversationId or contactPhone.",
    inputSchema: z.object({
      conversationId: z.string().optional(),
      contactPhone: z.string().optional(),
      limit: z.number().int().min(1).max(100).default(30),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, async ({ conversationId, contactPhone, limit }) => {
    let convId = conversationId;
    if (!convId && contactPhone) {
      const clean = contactPhone.replace(/\D/g, "");
      const conv = await WhatsAppConversationModel.findOne({
        ownerId: organizationId,
        contactPhone: new RegExp(clean.slice(-10) + "$"),
      }).sort({ lastMessageTimestamp: -1 }).lean();
      if (conv) convId = String(conv._id);
    }
    if (!convId || !isValidObjectId(convId)) return fail("Conversation not found. Provide a valid conversationId or contactPhone.");
    const msgs = await WhatsAppMessageModel.find({ ownerId: organizationId, conversationId: convId })
      .sort({ createdAt: -1 })
      .limit(limit)
      .lean();
    return ok(msgs.reverse().map((m) => ({
      id: String(m._id),
      direction: m.direction,
      senderPhone: m.senderPhone,
      recipientPhone: m.recipientPhone,
      type: m.type,
      content: m.content,
      status: m.status,
      metaMessageId: m.metaMessageId,
      createdAt: m.createdAt,
    })));
  });

  server.registerTool("send_whatsapp_message", {
    description: "Send a WhatsApp text message (within 24h window) or an approved WhatsApp template to a customer phone number.",
    inputSchema: z.object({
      toPhone: z.string().describe("Recipient phone number with country code (e.g. '919876543210')."),
      messageType: z.enum(["text", "template"]).default("text"),
      text: z.string().optional().describe("Text message body when messageType='text'."),
      templateName: z.string().optional().describe("Approved Meta template name when messageType='template'."),
      language: z.string().optional().describe("Template language code (e.g. 'en_US', 'hi')."),
      bodyVariables: z.array(z.string()).optional().describe("Ordered body parameter values for {{1}}, {{2}}, etc."),
      phoneNumberId: z.string().optional().describe("Optional sender WhatsApp phoneNumberId."),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  }, async (args) => {
    if (!canWrite) return writeDenied();
    const conn = await getConnectedWhatsAppForOrg(organizationId, args.phoneNumberId);
    if (!conn?.phoneNumberId || !conn.accessToken) return fail("WhatsApp is not connected for this workspace.");
    const to = args.toPhone.replace(/\D/g, "");
    if (!to) return fail("Valid destination phone number is required.");
    const payload = args.messageType === "template"
      ? {
          type: "template" as const,
          template: {
            name: String(args.templateName || ""),
            language: { code: String(args.language || "en_US") },
            ...(args.bodyVariables?.length
              ? { components: [{ type: "body", parameters: args.bodyVariables.map((v) => ({ type: "text", text: v })) }] }
              : {}),
          },
        }
      : { type: "text" as const, text: String(args.text || "") };
    const sent = await sendWhatsAppMessage(conn.phoneNumberId, conn.accessToken, to, payload);
    return ok({ ok: true, messageId: sent.messageId, to, senderPhoneNumberId: conn.phoneNumberId });
  });

  server.registerTool("update_whatsapp_conversation_mode", {
    description: "Switch a WhatsApp Live Chat conversation between 'ai' and 'human' mode, and optionally clear activeFlowId.",
    inputSchema: z.object({
      conversationId: z.string(),
      mode: z.enum(["ai", "human"]),
      resetActiveFlow: z.boolean().default(false),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  }, async ({ conversationId, mode, resetActiveFlow }) => {
    if (!canWrite) return writeDenied();
    if (!isValidObjectId(conversationId)) return fail("Invalid conversationId.");
    const updated = await WhatsAppConversationModel.findOneAndUpdate(
      { _id: conversationId, ownerId: organizationId },
      {
        $set: {
          mode,
          ...(resetActiveFlow ? { activeFlowId: "", activeFlowNodeId: "", activeFlowContext: {} } : {}),
        },
      },
      { new: true },
    ).lean();
    if (!updated) return fail("Conversation not found.");
    return ok({ ok: true, id: String(updated._id), mode: updated.mode, activeFlowId: updated.activeFlowId });
  });

  // --- WhatsApp Master Agent Config & Custom AI Agents ---
  server.registerTool("get_whatsapp_agent_config", {
    description: "Read the workspace master WhatsApp AI configuration (enabled, autoReply, welcomeMessage, fallbackMessage, transferKeywords).",
    inputSchema: z.object({}),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, async () => ok(await WhatsAppAgentConfigModel.findOne({ ownerId: organizationId }).lean()));

  server.registerTool("update_whatsapp_agent_config", {
    description: "Update the workspace master WhatsApp AI configuration.",
    inputSchema: z.object({
      name: z.string().optional(),
      enabled: z.boolean().optional(),
      autoReply: z.boolean().optional(),
      welcomeMessage: z.string().optional(),
      fallbackMessage: z.string().optional(),
      transferKeywords: z.array(z.string()).optional(),
      voiceAgentId: z.string().optional(),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  }, async (args) => {
    if (!canWrite) return writeDenied();
    const updated = await WhatsAppAgentConfigModel.findOneAndUpdate(
      { ownerId: organizationId },
      { $set: args },
      { new: true, upsert: true },
    ).lean();
    return ok(updated);
  });

  server.registerTool("list_whatsapp_custom_agents", {
    description: "List all WhatsApp Custom AI Agents (chatbots) in this workspace with their systemPrompt, knowledgeText, status, phoneNumberId, replyDelayMs, and inactivityFollowUp.",
    inputSchema: z.object({}),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, async () => {
    const agents = await WhatsAppCustomAgentModel.find({ ownerId: organizationId })
      .sort({ isDefault: -1, updatedAt: -1 })
      .lean();
    return ok(agents);
  });

  server.registerTool("create_whatsapp_custom_agent", {
    description: "Create a new WhatsApp Custom AI Agent (conversational chatbot) in this workspace.",
    inputSchema: z.object({
      name: z.string(),
      role: z.string().default("Sales"),
      status: z.enum(["live", "draft", "paused"]).default("live"),
      isDefault: z.boolean().default(false),
      phoneNumberId: z.string().default(""),
      displayPhoneNumber: z.string().default(""),
      language: z.string().default("Hindi + Hinglish + English"),
      tone: z.enum(["friendly", "professional", "concise", "consultative"]).default("friendly"),
      welcomeMessage: z.string().default(""),
      systemPrompt: z.string().describe("AI behavior guidelines (up to 6000 chars used at runtime)."),
      knowledgeText: z.string().default("").describe("Product/FAQ/pricing facts (up to 4000 chars used at runtime)."),
      voiceAgentId: z.string().default(""),
      autoReply: z.boolean().default(true),
      allowCallback: z.boolean().default(false),
      replyDelayMs: z.number().int().min(0).max(30000).default(1200),
      inactivityFollowUp: z.object({
        enabled: z.boolean().default(false),
        delayMinutes: z.number().int().min(5).max(1440).default(30),
        prompt: z.string().default(""),
      }).optional(),
      triggerKeywords: z.array(z.string()).default([]),
      transferKeywords: z.array(z.string()).default(["human agent", "talk to human"]),
      fallbackMessage: z.string().default(""),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  }, async (args) => {
    if (!canWrite) return writeDenied();
    if (args.isDefault) {
      await WhatsAppCustomAgentModel.updateMany({ ownerId: organizationId }, { $set: { isDefault: false } });
    }
    const created = await WhatsAppCustomAgentModel.create({ ownerId: organizationId, ...args });
    return ok(created.toObject());
  });

  server.registerTool("update_whatsapp_custom_agent", {
    description: "Update an existing WhatsApp Custom AI Agent by agentId.",
    inputSchema: z.object({
      agentId: z.string(),
      name: z.string().optional(),
      role: z.string().optional(),
      status: z.enum(["live", "draft", "paused"]).optional(),
      isDefault: z.boolean().optional(),
      phoneNumberId: z.string().optional(),
      displayPhoneNumber: z.string().optional(),
      language: z.string().optional(),
      tone: z.enum(["friendly", "professional", "concise", "consultative"]).optional(),
      welcomeMessage: z.string().optional(),
      systemPrompt: z.string().optional(),
      knowledgeText: z.string().optional(),
      voiceAgentId: z.string().optional(),
      autoReply: z.boolean().optional(),
      allowCallback: z.boolean().optional(),
      replyDelayMs: z.number().int().min(0).max(30000).optional(),
      inactivityFollowUp: z.object({
        enabled: z.boolean(),
        delayMinutes: z.number().int().min(5).max(1440),
        prompt: z.string().default(""),
      }).optional(),
      triggerKeywords: z.array(z.string()).optional(),
      transferKeywords: z.array(z.string()).optional(),
      fallbackMessage: z.string().optional(),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  }, async ({ agentId, ...updates }) => {
    if (!canWrite) return writeDenied();
    if (!isValidObjectId(agentId)) return fail("Invalid agentId.");
    if (updates.isDefault === true) {
      await WhatsAppCustomAgentModel.updateMany({ ownerId: organizationId, _id: { $ne: agentId } }, { $set: { isDefault: false } });
    }
    const updated = await WhatsAppCustomAgentModel.findOneAndUpdate(
      { _id: agentId, ownerId: organizationId },
      { $set: updates },
      { new: true },
    ).lean();
    if (!updated) return fail("WhatsApp Custom Agent not found.");
    return ok(updated);
  });

  server.registerTool("delete_whatsapp_custom_agent", {
    description: "Delete a WhatsApp Custom AI Agent by agentId.",
    inputSchema: z.object({ agentId: z.string() }),
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  }, async ({ agentId }) => {
    if (!canWrite) return writeDenied();
    if (!isValidObjectId(agentId)) return fail("Invalid agentId.");
    const deleted = await WhatsAppCustomAgentModel.findOneAndDelete({ _id: agentId, ownerId: organizationId }).lean();
    if (!deleted) return fail("WhatsApp Custom Agent not found.");
    return ok({ ok: true, deletedId: agentId });
  });

  // --- WhatsApp Visual Flow Maker Tools ---
  server.registerTool("list_whatsapp_flows", {
    description: "List all Visual Flow Maker workflows (WhatsAppFlow) in this workspace, including nodes, edges, status, triggerType, triggerKeyword, and phoneNumberId.",
    inputSchema: z.object({}),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, async () => ok(await WhatsAppFlowModel.find({ ownerId: organizationId }).sort({ updatedAt: -1 }).lean()));

  server.registerTool("create_whatsapp_flow", {
    description: "Create a Visual Flow Maker workflow (button menus, forms, location validation, API requests, conditions, delays, actions). Remember: end branches with a terminal action node so nextFlowNodeAfter does not fall through to sibling nodes, and use compareVariable='selectedOption' when branching on a previous button node.",
    inputSchema: z.object({
      name: z.string(),
      description: z.string().default(""),
      phoneNumberId: z.string().default(""),
      triggerType: z.enum(["keyword", "new_contact", "any_message", "ctwa_ad"]).default("keyword"),
      triggerKeyword: z.string().default(""),
      status: z.enum(["active", "paused", "draft"]).default("active"),
      nodes: z.array(flowNodeSchema).min(1),
      edges: z.array(flowEdgeSchema),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  }, async (args) => {
    if (!canWrite) return writeDenied();
    const created = await WhatsAppFlowModel.create({ ownerId: organizationId, ...args });
    return ok(created.toObject());
  });

  server.registerTool("update_whatsapp_flow", {
    description: "Update an existing Visual Flow Maker workflow by flowId (status, triggerKeyword, nodes, edges, etc.).",
    inputSchema: z.object({
      flowId: z.string(),
      name: z.string().optional(),
      description: z.string().optional(),
      phoneNumberId: z.string().optional(),
      triggerType: z.enum(["keyword", "new_contact", "any_message", "ctwa_ad"]).optional(),
      triggerKeyword: z.string().optional(),
      status: z.enum(["active", "paused", "draft"]).optional(),
      nodes: z.array(flowNodeSchema).optional(),
      edges: z.array(flowEdgeSchema).optional(),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  }, async ({ flowId, ...updates }) => {
    if (!canWrite) return writeDenied();
    if (!isValidObjectId(flowId)) return fail("Invalid flowId.");
    const updated = await WhatsAppFlowModel.findOneAndUpdate(
      { _id: flowId, ownerId: organizationId },
      { $set: updates },
      { new: true },
    ).lean();
    if (!updated) return fail("WhatsApp Flow not found.");
    return ok(updated);
  });

  server.registerTool("delete_whatsapp_flow", {
    description: "Delete a Visual Flow Maker workflow by flowId.",
    inputSchema: z.object({ flowId: z.string() }),
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  }, async ({ flowId }) => {
    if (!canWrite) return writeDenied();
    if (!isValidObjectId(flowId)) return fail("Invalid flowId.");
    const deleted = await WhatsAppFlowModel.findOneAndDelete({ _id: flowId, ownerId: organizationId }).lean();
    if (!deleted) return fail("WhatsApp Flow not found.");
    return ok({ ok: true, deletedId: flowId });
  });

  server.registerTool("simulate_whatsapp_flow", {
    description: "Dry-run simulate one step of a Visual Flow Maker workflow by flowId without sending real WhatsApp messages.",
    inputSchema: z.object({
      flowId: z.string(),
      messageText: z.string().default("HI"),
      awaitingNodeId: z.string().optional(),
      flowCtx: z.record(z.string(), z.string()).optional(),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, async ({ flowId, messageText, awaitingNodeId, flowCtx }) => {
    if (!isValidObjectId(flowId)) return fail("Invalid flowId.");
    const flow = await WhatsAppFlowModel.findOne({ _id: flowId, ownerId: organizationId }).lean();
    if (!flow) return fail("WhatsApp Flow not found.");
    const result = await simulateWhatsAppFlowStep(
      organizationId,
      {
        name: flow.name,
        nodes: (flow.nodes || []) as unknown as WhatsAppFlowNodeDef[],
        edges: (flow.edges || []) as unknown as WhatsAppFlowEdgeDef[],
      },
      { messageText, awaitingNodeId, flowCtx },
    );
    return ok(result);
  });

  // --- Automation Lifecycle & Execution Inspection Tools ---
  server.registerTool("pause_automation", {
    description: "Pause a live workflow automation by automationId so it stops triggering.",
    inputSchema: z.object({ automationId: z.string() }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  }, async ({ automationId }) => {
    if (!canWrite) return writeDenied();
    if (!isValidObjectId(automationId)) return fail("Invalid automationId.");
    const updated = await AutomationModel.findOneAndUpdate(
      { _id: automationId, ownerId: organizationId },
      { $set: { status: "paused" } },
      { new: true },
    ).lean();
    if (!updated) return fail("Workflow not found.");
    return ok({ ok: true, id: String(updated._id), name: updated.name, status: updated.status });
  });

  server.registerTool("delete_automation", {
    description: "Delete a workflow automation by automationId.",
    inputSchema: z.object({ automationId: z.string() }),
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  }, async ({ automationId }) => {
    if (!canWrite) return writeDenied();
    if (!isValidObjectId(automationId)) return fail("Invalid automationId.");
    const deleted = await AutomationModel.findOneAndDelete({ _id: automationId, ownerId: organizationId }).lean();
    if (!deleted) return fail("Workflow not found.");
    return ok({ ok: true, deletedId: automationId });
  });

  server.registerTool("list_automation_runs", {
    description: "Inspect recent workflow automation runs (status, contactPhone, error, steps, whatsappStatus, whatsappMessageId).",
    inputSchema: z.object({
      automationId: z.string().optional(),
      limit: z.number().int().min(1).max(50).default(15),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, async ({ automationId, limit }) => {
    const query: Record<string, unknown> = { ownerId: organizationId };
    if (automationId && isValidObjectId(automationId)) query.automationId = automationId;
    const runs = await AutomationRunModel.find(query).sort({ createdAt: -1 }).limit(limit).lean();
    return ok(runs.map((r) => ({
      id: String(r._id),
      automationId: String(r.automationId),
      status: r.status,
      contactPhone: r.contactPhone,
      error: r.error,
      whatsappStatus: (r.context as Record<string, unknown> | undefined)?.whatsappStatus,
      whatsappMessageId: r.whatsappMessageId,
      steps: r.steps,
      createdAt: r.createdAt,
      finishedAt: r.finishedAt,
    })));
  });

  // Unused import guard for decryptSecret if needed later
  void decryptSecret;
}
