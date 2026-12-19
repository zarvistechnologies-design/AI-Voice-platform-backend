import { createHmac, randomInt, timingSafeEqual } from "node:crypto";
import { ProviderIntegrationModel } from "../models/ProviderIntegration.js";
import { ContactSuppressionModel } from "../models/ContactSuppression.js";
import { HttpError } from "../utils/httpError.js";
import { assertSafePublicUrl } from "../utils/safePublicUrl.js";
import { decryptSecret } from "../utils/secretCrypto.js";
import { cleanPhoneNumber, sendWhatsAppMessage } from "./whatsappService.js";
import { analyzeSingleWhatsAppConversation } from "./leadAnalyzerService.js";
import { fetchEcommerceCatalog, lookupEcommerceOrder } from "./ecommerceIntegrationService.js";
import {
  buildWhatsAppSendOptionsForMessage,
  computeAppointmentReminderTime,
  computeDelayMs,
  executeTwoWayApiNode,
  extractFlowButtonOptions,
  extractWhatsAppFlowFormReply,
  findChoiceBeforeForm,
  isFlowChoiceMessage,
  isNonWaitingConditionNode,
  nextFlowNodeAfter,
  resolveAppointmentReminderContext,
  substituteFlowPlaceholders,
  validateFormInput,
  type WhatsAppFlowEdgeData,
  type WhatsAppFlowNodeData,
} from "./whatsappFlowBuilderService.js";
import {
  createDedupedWhatsAppMessage,
  extractWhatsAppLocation,
  extractWhatsAppMediaInfo,
  extractWhatsAppMessageContent,
  findWhatsAppConversationForLine,
  normalizeStoredWhatsAppMessageType,
  processCoexistenceHistory,
  processCoexistenceStateSync,
  upsertCoexistenceEcho,
  type RawWebhookContact,
  type RawWebhookContactSync,
  type RawWebhookHistoryThread,
  type RawWebhookMessage,
} from "./whatsappCoexistenceService.js";
import { AutomationModel, AutomationRunModel } from "../models/Automation.js";
import { enqueueBulkAutomationRuns, handleCaseStatusAutomationUpdate, parseBulkContactsText, processAutomationRuns } from "./automationRuntimeService.js";
import { matchAgentHandoffRule } from "../controllers/whatsappFeatureController.js";
import {
  createSupportCaseForContact,
  generateWhatsAppAiReply,
  getConnectedWhatsAppForOrg,
  initiateVoiceCallForWhatsAppContact,
  lookupSupportCasesForPhone,
} from "./whatsappProductionService.js";
import {
  bookConnectedCalendars,
  createRazorpayPaymentLinkForOrg,
  notifyConnectedSlack,
  syncLeadToConnectedCrms,
} from "./workflowIntegrationsService.js";
import {
  WhatsAppAdminDispatchBatchModel,
  WhatsAppAppointmentReminderModel,
  WhatsAppContactModel,
  WhatsAppConversationModel,
  WhatsAppCustomAgentModel,
  WhatsAppMessageModel,
  WhatsAppFlowModel,
  WhatsAppAgentConfigModel,
  WhatsAppCampaignModel,
  WhatsAppCampaignRecipientModel,
  WhatsAppTemplateModel,
  WhatsAppSupportCaseModel,
  WhatsAppFormModel,
  WhatsAppFormSubmissionModel,
} from "../models/WhatsAppEntities.js";

type RawWebhookValue = {
  messaging_product?: string;
  event?: string;
  message_template_id?: string | number;
  message_template_name?: string;
  message_template_language?: string;
  metadata?: {
    display_phone_number?: string;
    phone_number_id?: string;
    phase?: string;
    chunk_order?: number;
    progress?: number;
  };
  contacts?: RawWebhookContact[];
  messages?: RawWebhookMessage[];
  /** Meta delivers Coexistence mobile echoes under `value.message_echoes` (with field `"smb_message_echoes"`). */
  message_echoes?: RawWebhookMessage[];
  /** Fallback alias in case a custom forwarder uses `smb_message_echoes`. */
  smb_message_echoes?: RawWebhookMessage[];
  contacts_sync?: RawWebhookContactSync[];
  history?: RawWebhookHistoryThread[];
  statuses?: Array<{
    id?: string;
    status?: string;
    timestamp?: string;
    recipient_id?: string;
    errors?: Array<{ code?: number; title?: string; message?: string }>;
  }>;
};

type RawWebhookEntry = {
  id?: string;
  changes?: Array<{
    field?: string;
    value?: RawWebhookValue;
  }>;
};

const extractMessageContent = extractWhatsAppMessageContent;
const normalizeStoredMessageType = normalizeStoredWhatsAppMessageType;

/**
 * Ingests incoming WhatsApp Cloud API webhook entries.
 * Handles:
 * 1. Inbound messages -> Creates/updates contacts, conversations, and messages.
 * 2. Coexistence SMB message echoes -> Mirrors messages sent by business owners from mobile app.
 * 3. Message statuses -> Updates delivered/read/failed states and campaign metrics.
 * 4. Automated AI Bot / Flow triggers & human handover keyword detection.
 */
export async function processWhatsAppInboundWebhook(body: Record<string, unknown>): Promise<void> {
  if (body?.object !== "whatsapp_business_account") return;

  const entries = (Array.isArray(body.entry) ? body.entry : []) as RawWebhookEntry[];

  for (const entry of entries) {
    const wabaId = String(entry.id ?? "").trim();
    const changes = Array.isArray(entry.changes) ? entry.changes : [];

    for (const change of changes) {
      const val = change.value;
      if (!val) continue;

      if (change.field === "message_template_status_update") {
        const integration = await ProviderIntegrationModel.findOne({
          provider: "whatsapp",
          status: "connected",
          "metadata.wabaId": wabaId,
        });
        if (!integration) continue;
        const event = String(val.event || "").toUpperCase();
        const status: "APPROVED" | "PENDING" | "REJECTED" = event === "APPROVED" || event === "REJECTED" ? event : "PENDING";
        const templateId = String(val.message_template_id ?? "");
        const templateName = String(val.message_template_name ?? "");
        const selector = [
          ...(templateId ? [{ metaTemplateId: templateId }] : []),
          ...(templateName ? [{ name: templateName }] : []),
        ];
        if (selector.length > 0) {
          await WhatsAppTemplateModel.updateOne(
            { ownerId: integration.ownerId, $or: selector },
            { $set: { status } },
          );
        }
        continue;
      }

      const phoneNumberId = String(val.metadata?.phone_number_id ?? "").trim();
      const displayPhoneNumber = String(val.metadata?.display_phone_number ?? "").trim();

      // Find the associated organization integration
      const integration = await ProviderIntegrationModel.findOne({
        provider: "whatsapp",
        status: "connected",
        $or: [
          ...(phoneNumberId ? [{ accountId: phoneNumberId }, { "metadata.phoneNumberId": phoneNumberId }] : []),
          ...(wabaId ? [{ "metadata.wabaId": wabaId }] : []),
        ],
      }).select("+secretEncrypted");

      if (!integration) {
        console.warn("WhatsApp webhook could not map an event to a connected account:", {
          wabaId,
          phoneNumberId,
        });
        continue;
      }

      const ownerId = integration.ownerId;
      let accessToken = "";
      try {
        if (integration.secretEncrypted) {
          accessToken = decryptSecret(integration.secretEncrypted);
        }
      } catch {
        /* Continue without token if decryption fails */
      }

      // ----------------------------------------------------
      // 1. Process Message Status Updates (sent, delivered, read, failed)
      // ----------------------------------------------------
      if (Array.isArray(val.statuses) && val.statuses.length > 0) {
        for (const st of val.statuses) {
          const messageId = String(st.id ?? "").trim();
          const status = String(st.status ?? "").toLowerCase();
          if (!messageId || !["sent", "delivered", "read", "failed"].includes(status)) continue;

          const existingMsg = await WhatsAppMessageModel.findOneAndUpdate(
            { metaMessageId: messageId },
            { $set: { status: status as "sent" | "delivered" | "read" | "failed" } },
            { new: false },
          );

          // Update exact campaign metrics when the message status transitions
          if (existingMsg?.campaignId && existingMsg.status !== status) {
            await WhatsAppCampaignRecipientModel.updateOne(
              { metaMessageId: messageId },
              { $set: { status } },
            );
            if (status === "delivered") {
              await WhatsAppCampaignModel.updateOne(
                { _id: existingMsg.campaignId },
                { $inc: { "stats.delivered": 1 } },
              );
            } else if (status === "read") {
              await WhatsAppCampaignModel.updateOne(
                { _id: existingMsg.campaignId },
                { $inc: { "stats.read": 1 } },
              );
            } else if (status === "failed") {
              await WhatsAppCampaignModel.updateOne(
                { _id: existingMsg.campaignId },
                { $inc: { "stats.failed": 1 } },
              );
            }
          }
        }
      }

      // ----------------------------------------------------
      // 2. Process WhatsApp Coexistence Mobile App Echoes, State Sync & History
      // ----------------------------------------------------
      const contactsList = Array.isArray(val.contacts) ? val.contacts : [];
      const echoMessages = Array.isArray(val.message_echoes)
        ? val.message_echoes
        : Array.isArray(val.smb_message_echoes)
          ? val.smb_message_echoes
          : [];

      if (echoMessages.length > 0) {
        for (const echo of echoMessages) {
          await upsertCoexistenceEcho({
            ownerId,
            phoneNumberId,
            displayPhoneNumber,
            contactsList,
            echo,
            isHistory: false,
          });
        }
      }

      if (change.field === "smb_app_state_sync" && Array.isArray(val.contacts_sync) && val.contacts_sync.length > 0) {
        await processCoexistenceStateSync(ownerId, val.contacts_sync);
      }

      if (change.field === "history" && Array.isArray(val.history) && val.history.length > 0) {
        await processCoexistenceHistory({
          ownerId,
          phoneNumberId,
          displayPhoneNumber,
          contactsList,
          threads: val.history,
        });
      }

      // ----------------------------------------------------
      // 3. Process Inbound Messages from Customers
      // ----------------------------------------------------
      if (Array.isArray(val.messages) && val.messages.length > 0) {

        for (const msg of val.messages) {
          const from = cleanPhoneNumber(String(msg.from ?? ""));
          const metaMsgId = String(msg.id ?? "").trim();
          if (!from) continue;

          // Deduplication
          if (metaMsgId) {
            const exists = await WhatsAppMessageModel.exists({ ownerId, metaMessageId: metaMsgId });
            if (exists) continue;
          }

          const nfmRawJson = msg.type === "interactive" ? String(msg.interactive?.nfm_reply?.response_json || "").trim() : "";
          const nfmReplyParsed = nfmRawJson ? extractWhatsAppFlowFormReply(nfmRawJson) : null;
          const rawExtractedContent = extractMessageContent(msg);
          const content = nfmReplyParsed?.displayText || rawExtractedContent;
          if (!content) continue;
          const { mediaId, mediaMimeType } = extractWhatsAppMediaInfo(msg);
          const optedOut = /^(stop|unsubscribe|cancel|end|quit)$/i.test(content.trim());
          const optedIn = /^start$/i.test(content.trim());

          // Resolve contact profile name if provided by Meta
          const profileContact = contactsList.find((c) => c.wa_id === msg.from);
          const profileName = profileContact?.profile?.name?.trim() || "";

          // Upsert contact in WhatsApp contacts list
          await WhatsAppContactModel.findOneAndUpdate(
            { ownerId, phoneNumber: from },
            {
              $set: {
                lastContactedAt: new Date(),
                ...(profileName ? { name: profileName } : {}),
                ...(optedIn ? { marketingOptInAt: new Date(), marketingOptInSource: "whatsapp_start" } : {}),
              },
              $setOnInsert: {
                ownerId,
                phoneNumber: from,
                ...(!profileName ? { name: "WhatsApp Customer" } : {}),
                status: optedOut ? "opted_out" : optedIn ? "subscribed" : "pending_consent",
                tags: ["Inbound"],
              },
            },
            { upsert: true, new: true },
          );
          if (optedOut || optedIn) {
            await WhatsAppContactModel.updateOne(
              { ownerId, phoneNumber: from },
              { $set: optedOut ? { status: "opted_out" } : { status: "subscribed", marketingOptInAt: new Date(), marketingOptInSource: "whatsapp_start" } },
            );
          }

          // Find or create active conversation scoped to this WhatsApp line
          let conversation = await findWhatsAppConversationForLine(ownerId, from, phoneNumberId);

          const isNewConversation = !conversation;

          if (!conversation) {
            const wsConfig = await WhatsAppAgentConfigModel.findOne({ ownerId })
              .select("defaultConversationMode")
              .lean();
            const initialMode = wsConfig?.defaultConversationMode === "human" ? "human" : "ai";
            conversation = await WhatsAppConversationModel.create({
              ownerId,
              contactPhone: from,
              contactName: profileName || "Customer",
              recipientPhoneNumberId: phoneNumberId,
              recipientDisplayPhone: displayPhoneNumber,
              lastMessageText: content,
              lastMessageTimestamp: new Date(),
              unreadCount: 1,
              status: "open",
              mode: initialMode,
              tags: ["Inbound"],
            });
          } else {
            conversation.lastMessageText = content;
            conversation.lastMessageTimestamp = new Date();
            conversation.unreadCount = (conversation.unreadCount || 0) + 1;
            conversation.status = "open";
            if (phoneNumberId) conversation.recipientPhoneNumberId = phoneNumberId;
            if (displayPhoneNumber) conversation.recipientDisplayPhone = displayPhoneNumber;
            if (profileName && (!conversation.contactName || conversation.contactName === "Customer")) {
              conversation.contactName = profileName;
            }
            await conversation.save();
          }

          // Persist inbound message in conversation
          const inserted = await createDedupedWhatsAppMessage({
            ownerId,
            conversationId: conversation._id,
            direction: "inbound",
            senderPhone: from,
            recipientPhone: phoneNumberId || displayPhoneNumber || "Platform",
            type: normalizeStoredMessageType(msg.type),
            content,
            status: "delivered",
            metaMessageId: metaMsgId,
            mediaId,
            mediaMimeType,
          });
          if (!inserted) continue;

          const [recentConversationMessages, recentCampaignMsg, sharedAgentConfigDoc] = await Promise.all([
            WhatsAppMessageModel.find({
              ownerId,
              conversationId: conversation._id,
              direction: { $in: ["inbound", "outbound"] },
            })
              .sort({ createdAt: -1 })
              .limit(12)
              .select("direction content")
              .lean(),
            WhatsAppMessageModel.findOne({
              conversationId: conversation._id,
              direction: "outbound",
              campaignId: { $ne: null },
              createdAt: { $gte: new Date(Date.now() - 14 * 24 * 60 * 60 * 1000) },
            }).sort({ createdAt: -1 }),
            WhatsAppAgentConfigModel.findOne({ ownerId }).lean(),
          ]);
          const whatsappConversation = recentConversationMessages
            .reverse()
            .map((message) => {
              const speaker = message.direction === "inbound" ? "Customer" : "Assistant";
              const text = String(message.content || "").replace(/\s+/g, " ").trim();
              return text ? `${speaker}: ${text}` : "";
            })
            .filter(Boolean)
            .join("\n")
            .slice(-6000);

          if (optedOut || optedIn) {
            if (accessToken && phoneNumberId) {
              try {
                const confirmation = optedOut
                  ? "You have been unsubscribed from WhatsApp broadcasts. Reply START if you want to opt in again."
                  : "You are now opted in to WhatsApp broadcasts. Reply STOP at any time to unsubscribe.";
                const sent = await sendWhatsAppMessage(phoneNumberId, accessToken, from, { type: "text", text: confirmation });
                await WhatsAppMessageModel.create({
                  ownerId,
                  conversationId: conversation._id,
                  direction: "outbound",
                  senderPhone: displayPhoneNumber || "Support",
                  recipientPhone: from,
                  type: "text",
                  content: confirmation,
                  status: "sent",
                  metaMessageId: sent.messageId,
                });
              } catch (error) {
                console.warn("Could not send WhatsApp opt-out confirmation:", error instanceof Error ? error.message : error);
              }
            }
            continue;
          }

          // Increment replied count on the exact campaign this customer is replying to
          if (recentCampaignMsg?.campaignId) {
            void WhatsAppCampaignModel.updateOne(
              { _id: recentCampaignMsg.campaignId },
              { $inc: { "stats.replied": 1 } },
            ).catch(() => undefined);
          }

          // ----------------------------------------------------
          // 3a. Authorized Admin-Only Bulk Dispatch via WhatsApp
          // ----------------------------------------------------
          try {
            const adminConfig = sharedAgentConfigDoc;
            const allowlistedAdmins = Array.isArray(adminConfig?.adminDispatchPhones)
              ? adminConfig.adminDispatchPhones.map((p) => cleanPhoneNumber(String(p || ""))).filter(Boolean)
              : [];
            const senderDigits = cleanPhoneNumber(from);
            const isAuthorizedAdmin = Boolean(senderDigits && allowlistedAdmins.includes(senderDigits));

            if (isAuthorizedAdmin && accessToken && phoneNumberId) {
              const trimmedCmd = content.trim();
              const upperCmd = trimmedCmd.toUpperCase();

              const replyToAdmin = async (replyText: string) => {
                const sent = await sendWhatsAppMessage(phoneNumberId, accessToken, from, {
                  type: "text",
                  text: replyText,
                }).catch(() => ({ messageId: "" }));
                await WhatsAppMessageModel.create({
                  ownerId,
                  conversationId: conversation._id,
                  direction: "outbound",
                  senderPhone: "Vozon Admin Dispatch",
                  recipientPhone: from,
                  type: "text",
                  content: replyText,
                  status: sent.messageId ? "delivered" : "failed",
                  metaMessageId: sent.messageId || `admin_${Date.now()}`,
                });
                conversation.lastMessageText = replyText;
                conversation.lastMessageTimestamp = new Date();
                await conversation.save();
              };

              // Emergency Kill Switch: STOP BATCH / STOP CALLS
              if (/^STOP(?:\s+(?:BATCH|CALLS|ALL))?$/i.test(upperCmd)) {
                const cancelled = await AutomationRunModel.updateMany(
                  {
                    ownerId,
                    status: { $in: ["queued", "waiting"] },
                    "context.source": "whatsapp_admin_dispatch",
                  },
                  {
                    $set: {
                      status: "cancelled",
                      dueAt: null,
                      leaseUntil: null,
                      finishedAt: new Date(),
                      error: `Stopped by authorized admin (${from}) via WhatsApp.`,
                    },
                  },
                );
                await WhatsAppAdminDispatchBatchModel.updateMany(
                  { ownerId, adminPhone: senderDigits, status: "pending" },
                  { $set: { status: "cancelled" } },
                );
                await replyToAdmin(
                  `🛑 Stopped ${cancelled.modifiedCount} queued/waiting admin bulk run${cancelled.modifiedCount === 1 ? "" : "s"}. Active calls already connected will finish normally.`,
                );
                continue;
              }

              // Cancel pending confirmation
              if (upperCmd === "CANCEL") {
                const cancelledBatch = await WhatsAppAdminDispatchBatchModel.updateMany(
                  { ownerId, adminPhone: senderDigits, status: "pending" },
                  { $set: { status: "cancelled" } },
                );
                if (cancelledBatch.modifiedCount > 0) {
                  await replyToAdmin("Cancelled your pending bulk dispatch batch.");
                  continue;
                }
              }

              // Confirm pending batch: CONFIRM 1234
              const confirmMatch = upperCmd.match(/^CONFIRM\s+(\d{4})$/);
              if (confirmMatch) {
                const code = confirmMatch[1];
                const pendingBatch = await WhatsAppAdminDispatchBatchModel.findOne({
                  ownerId,
                  adminPhone: senderDigits,
                  code,
                  status: "pending",
                  expiresAt: { $gt: new Date() },
                }).sort({ createdAt: -1 });

                if (!pendingBatch) {
                  await replyToAdmin("No active pending batch matched that code (or it expired after 10 minutes). Send the numbers again to create a new batch.");
                  continue;
                }

                const maxBatch = Math.min(500, Math.max(1, Number(adminConfig?.adminDispatchMaxBatch || 200)));
                const summary = await enqueueBulkAutomationRuns({
                  ownerId,
                  automationId: pendingBatch.automationId,
                  contacts: pendingBatch.contacts.map((c) => ({ name: c.name || "", phone: c.phone })),
                  source: "whatsapp_admin_dispatch",
                  requestedBy: `whatsapp_admin:${senderDigits}`,
                  maxBatch,
                });
                pendingBatch.status = "confirmed";
                await pendingBatch.save();

                await replyToAdmin(
                  `✅ *Admin Bulk Dispatch Started*\nWorkflow: *${summary.automationName}*\nQueued: *${summary.queued}* contact${summary.queued === 1 ? "" : "s"}${summary.skippedDuplicates ? `\nDuplicates skipped: ${summary.skippedDuplicates}` : ""}${summary.skippedDnc ? `\nDNC skipped: ${summary.skippedDnc}` : ""}${summary.capped ? `\nCapped (over limit): ${summary.capped}` : ""}\n\nReply *STOP BATCH* anytime to halt remaining queued runs.`,
                );
                continue;
              }

              // Detect bulk number list (2+ phone numbers OR explicit command prefix with 1+ numbers)
              const hasCommandPrefix = /^(?:CALL|BULK|DISPATCH|FOLLOWUP|FOLLOW-UP)\b/i.test(trimmedCmd);
              const extractedContacts = parseBulkContactsText(trimmedCmd);
              if (extractedContacts.length >= 2 || (hasCommandPrefix && extractedContacts.length >= 1)) {
                const targetFlow = (adminConfig?.adminDispatchAutomationId
                  ? await AutomationModel.findOne({
                    _id: adminConfig.adminDispatchAutomationId,
                    ownerId,
                    status: "live",
                    published: { $ne: null },
                  }).catch(() => null)
                  : null) ||
                  (await AutomationModel.findOne({
                    ownerId,
                    status: "live",
                    published: { $ne: null },
                  }).sort({ updatedAt: -1 }));

                if (!targetFlow) {
                  await replyToAdmin("⚠️ No published live Automation Workflow found. Publish a workflow first (and optionally select it under WhatsApp → Agents → Admin Bulk Dispatch).");
                  continue;
                }

                const maxBatch = Math.min(500, Math.max(1, Number(adminConfig?.adminDispatchMaxBatch || 200)));
                const phoneVariantsAll = extractedContacts.flatMap((c) => [c.phone, cleanPhoneNumber(c.phone)]);
                const suppressedDocs = await ContactSuppressionModel.find({
                  ownerId,
                  phone: { $in: phoneVariantsAll },
                }).select("phone").lean();
                const suppressedSet = new Set(suppressedDocs.map((d) => cleanPhoneNumber(String(d.phone || ""))));

                const eligibleContacts = extractedContacts.filter((c) => !suppressedSet.has(cleanPhoneNumber(c.phone))).slice(0, maxBatch);
                const skippedDnc = extractedContacts.filter((c) => suppressedSet.has(cleanPhoneNumber(c.phone))).length;

                if (eligibleContacts.length === 0) {
                  await replyToAdmin(`All ${extractedContacts.length} numbers are on the Do-Not-Call list. Nothing to dispatch.`);
                  continue;
                }

                await WhatsAppAdminDispatchBatchModel.updateMany(
                  { ownerId, adminPhone: senderDigits, status: "pending" },
                  { $set: { status: "cancelled" } },
                );

                const confirmCode = String(randomInt(1000, 10000));
                await WhatsAppAdminDispatchBatchModel.create({
                  ownerId,
                  adminPhone: senderDigits,
                  automationId: String(targetFlow._id),
                  automationName: targetFlow.name,
                  code: confirmCode,
                  contacts: eligibleContacts,
                  skippedDuplicates: 0,
                  skippedDnc,
                  status: "pending",
                  expiresAt: new Date(Date.now() + 10 * 60_000),
                });

                await replyToAdmin(
                  `🔒 *Admin Bulk Dispatch Ready*\nWorkflow: *${targetFlow.name}*\nContacts ready: *${eligibleContacts.length}*${skippedDnc ? ` (DNC skipped: ${skippedDnc})` : ""}${extractedContacts.length > maxBatch ? ` (capped at ${maxBatch})` : ""}\n\nReply *CONFIRM ${confirmCode}* within 10 minutes to start calling & follow-ups, or reply *CANCEL*.`,
                );
                continue;
              }
            }
          } catch (adminErr) {
            console.warn("[WhatsApp Webhook] Admin bulk dispatch error:", adminErr);
          }

          // ----------------------------------------------------
          // 3b. Wake up & trigger live Unified Automation Workflows
          // ----------------------------------------------------
          try {
            const phoneVariants = from.startsWith("+") ? [from, from.slice(1)] : [from, `+${from}`];
            const isMetaFormSubmit = Boolean(msg.type === "interactive" && (msg.interactive?.type === "nfm_reply" || msg.interactive?.nfm_reply));

            // Immediately wake up ANY workflow run waiting for a WhatsApp reply from this contact
            const woken = await AutomationRunModel.updateMany(
              {
                ownerId,
                contactPhone: { $in: phoneVariants },
                status: "waiting",
                waitKind: "whatsapp_reply",
              },
              {
                $set: {
                  dueAt: new Date(),
                  "context.waitReplyMatched": true,
                  "context.whatsappReply": content,
                  "context.lastMessageText": content,
                  "context.whatsappConversation": whatsappConversation,
                  ...(isMetaFormSubmit ? { "context.formResponse": content } : {}),
                },
              },
            );
            if (woken.modifiedCount > 0) {
              void processAutomationRuns().catch(() => undefined);
            }

            // Keep reply context fresh on any other active runs (e.g. voice/campaign/webhook flows)
            await AutomationRunModel.updateMany(
              {
                ownerId,
                contactPhone: { $in: phoneVariants },
                status: { $in: ["queued", "waiting"] },
                waitKind: { $ne: "whatsapp_reply" },
              },
              {
                $set: {
                  "context.whatsappReply": content,
                  "context.lastMessageText": content,
                  "context.whatsappConversation": whatsappConversation,
                  ...(isMetaFormSubmit ? { "context.formResponse": content } : {}),
                },
              },
            );

            const matchingEvents = isMetaFormSubmit
              ? ["whatsapp_form_submitted", "whatsapp_inbound"]
              : ["whatsapp_inbound"];
            const liveAutomations = await AutomationModel.find({
              ownerId,
              status: "live",
              published: { $ne: null },
            });
            for (const flowDoc of liveAutomations) {
              const graph = flowDoc.published as { nodes?: Array<{ id: string; type: string; config: Record<string, string> }> };
              const trigger = graph?.nodes?.find((n) => n.type === "trigger");
              if (trigger && matchingEvents.includes(trigger.config.event)) {
                const rawKeywords = (trigger.config.keyword || "")
                  .split(",")
                  .map((k) => k.trim().toLowerCase())
                  .filter(Boolean);
                const matchTarget = `${content} ${msg.interactive?.nfm_reply?.name || ""}`.toLowerCase();
                if (rawKeywords.length === 0 || rawKeywords.some((kw) => matchTarget.includes(kw))) {
                  const existingActive = await AutomationRunModel.exists({
                    ownerId,
                    automationId: flowDoc._id,
                    contactPhone: { $in: phoneVariants },
                    status: { $in: ["queued", "running", "waiting"] },
                  });
                  if (!existingActive) {
                    const eventId = `${trigger.config.event}:${from}:${metaMsgId || Date.now()}`;
                    const e164ContactPhone = from.startsWith("+") ? from : `+${from}`;
                    await AutomationRunModel.create({
                      ownerId,
                      automationId: flowDoc._id,
                      version: flowDoc.publishedVersion,
                      graph,
                      eventId,
                      contactName: profileName || "WhatsApp Customer",
                      contactPhone: e164ContactPhone,
                      status: "queued",
                      currentNodeId: trigger.id,
                      context: {
                        consentConfirmed: true,
                        source: trigger.config.event,
                        whatsappReply: content,
                        lastMessageText: content,
                        whatsappConversation,
                        recipientPhoneNumberId: phoneNumberId,
                        ...(isMetaFormSubmit ? { formResponse: content, formName: msg.interactive?.nfm_reply?.name || "" } : {}),
                      },
                    });
                    void processAutomationRuns().catch(() => undefined);
                  }
                }
              }
            }
          } catch (autoErr) {
            console.warn("[WhatsApp Webhook] Automation trigger error:", autoErr);
          }

          // ----------------------------------------------------
          // 4. Automated AI Auto-Reply & Keyword Flow Routing
          // ----------------------------------------------------
          // A deliberate keyword can start an active flow even after a chat was
          // handed to a human, and active flow button/form steps resume during
          // temporary Coexistence mobile cooldown — unless Global Human Mode is active.
          const isWorkspaceHumanMode = sharedAgentConfigDoc?.defaultConversationMode === "human";

          if (
            !isWorkspaceHumanMode &&
            conversation.mode === "human" &&
            conversation.humanPauseUntil &&
            new Date(conversation.humanPauseUntil).getTime() <= Date.now()
          ) {
            conversation.mode = "ai";
            conversation.humanPauseUntil = null;
            await conversation.save();
          }

          const isMobileCooldownActive =
            !isWorkspaceHumanMode &&
            conversation.mode === "human" &&
            Boolean(conversation.humanPauseUntil && new Date(conversation.humanPauseUntil).getTime() > Date.now());

          const isInteractiveFlowInput = Boolean(
            msg.type === "interactive" &&
            (msg.interactive?.button_reply?.id || msg.interactive?.list_reply?.id || msg.interactive?.nfm_reply),
          );

          let cooldownResumeFlow = null;
          if (
            isMobileCooldownActive &&
            !optedOut &&
            !optedIn &&
            accessToken &&
            phoneNumberId &&
            conversation.activeFlowId &&
            conversation.activeFlowNodeId
          ) {
            const candidateFlow = await WhatsAppFlowModel.findOne({
              _id: conversation.activeFlowId,
              ownerId,
              status: "active",
              $or: [{ phoneNumberId: "" }, { phoneNumberId }, { phoneNumberId: { $exists: false } }],
            });
            const awaitingNode = (candidateFlow?.nodes as WhatsAppFlowNodeData[] | undefined)?.find(
              (n) => n.id === conversation.activeFlowNodeId,
            );
            if (candidateFlow && awaitingNode && (isInteractiveFlowInput || awaitingNode.type === "form")) {
              cooldownResumeFlow = candidateFlow;
            }
          }

          const humanModeKeywordFlow = !isWorkspaceHumanMode && !cooldownResumeFlow && conversation.mode === "human" && !optedOut && !optedIn && accessToken && phoneNumberId
            ? (await WhatsAppFlowModel.find({
                ownerId,
                status: "active",
                triggerType: "keyword",
                $or: [{ phoneNumberId: "" }, { phoneNumberId }, { phoneNumberId: { $exists: false } }],
              })).find((flow) => String(flow.triggerKeyword || "")
                .split(",")
                .map((keyword) => keyword.trim().toLowerCase())
                .filter(Boolean)
                .some((keyword) => content.toLowerCase().includes(keyword)))
            : undefined;
          if ((conversation.mode === "ai" || humanModeKeywordFlow || cooldownResumeFlow) && accessToken && phoneNumberId) {
            try {
              const agentConfig = sharedAgentConfigDoc;
              const [liveCustomAgents, activeFlows] = await Promise.all([
                WhatsAppCustomAgentModel.find({ ownerId, status: "live" }).sort({ isDefault: -1, updatedAt: -1 }),
                WhatsAppFlowModel.find({
                  ownerId,
                  status: "active",
                  $or: [{ phoneNumberId: "" }, { phoneNumberId: phoneNumberId }, { phoneNumberId: { $exists: false } }],
                }),
              ]);

              const lowerContent = content.toLowerCase();

              // Resolve the best Live Custom WhatsApp AI Agent:
              // 1) Explicit triggerKeywords match on incoming message
              // 2) Sticky assignedAgentId already on conversation
              // 3) Agent specifically bound to this incoming WhatsApp phoneNumberId
              // 4) Workspace default agent -> latest live agent
              const matchedByKeyword = liveCustomAgents.find((a) =>
                (a.triggerKeywords || []).some((kw) => {
                  const cleanKw = String(kw || "").trim().toLowerCase();
                  return cleanKw.length > 0 && lowerContent.includes(cleanKw);
                }),
              );
              const stickyAgent = conversation.assignedAgentId
                ? liveCustomAgents.find((a) => String(a._id) === conversation.assignedAgentId)
                : undefined;
              const matchedByLine = liveCustomAgents.find(
                (a) => a.phoneNumberId && a.phoneNumberId === phoneNumberId,
              );
              const defaultAgent = liveCustomAgents.find((a) => a.isDefault) || liveCustomAgents[0];
              let activeCustomAgent = stickyAgent || matchedByKeyword || matchedByLine || defaultAgent;
              let handoffAnnounceMessage = "";

              // Check explicit Agent-to-Agent Handoff Rules on the current agent (supports up to 1 hop per turn)
              if (activeCustomAgent && Array.isArray(activeCustomAgent.handoffRules) && activeCustomAgent.handoffRules.length > 0) {
                const matchedRule = matchAgentHandoffRule(activeCustomAgent.handoffRules, content);
                if (matchedRule) {
                  const targetAgent = liveCustomAgents.find(
                    (a) => String(a._id) === String(matchedRule.targetAgentId),
                  );
                  if (targetAgent && String(targetAgent._id) !== String(activeCustomAgent._id)) {
                    activeCustomAgent = targetAgent;
                    handoffAnnounceMessage = String(matchedRule.announceMessage || "").trim();
                  }
                }
              }

              // If no explicit handoff fired on sticky agent, still allow global keyword routing to switch specialists
              if (!handoffAnnounceMessage && matchedByKeyword && activeCustomAgent && String(matchedByKeyword._id) !== String(activeCustomAgent._id)) {
                activeCustomAgent = matchedByKeyword;
              }

              if (activeCustomAgent && conversation.assignedAgentId !== String(activeCustomAgent._id)) {
                conversation.assignedAgentId = String(activeCustomAgent._id);
                await conversation.save();
              }

              const masterEnabled = agentConfig ? agentConfig.enabled !== false : true;
              const effectiveAutoReply = activeCustomAgent
                ? activeCustomAgent.autoReply !== false
                : Boolean(agentConfig?.autoReply);
              const aiAutoReplyEnabled = masterEnabled && effectiveAutoReply && Boolean(activeCustomAgent || agentConfig);
              const hasPreviewFlow = Boolean(conversation.activeFlowId &&
                (conversation.activeFlowContext as Record<string, string> | undefined)?._previewFlow === "true");
              const hasActiveVisualFlow = !aiAutoReplyEnabled && (Boolean(cooldownResumeFlow) || hasPreviewFlow || activeFlows.length > 0);

              if (aiAutoReplyEnabled || hasActiveVisualFlow) {
                // 4a. Check for Human Handover Transfer Keywords
                const rawTransferKeywords =
                  activeCustomAgent?.transferKeywords?.length
                    ? activeCustomAgent.transferKeywords
                    : agentConfig?.transferKeywords || [];
                const transferKeywords = rawTransferKeywords.map((k) =>
                  String(k).trim().toLowerCase(),
                );
                const isTransfer = aiAutoReplyEnabled && transferKeywords.some(
                  (kw) => kw.length > 0 && lowerContent.includes(kw),
                );

                if (isTransfer) {
                  conversation.mode = "human";
                  await conversation.save();

                  const handoverMsg =
                    activeCustomAgent?.fallbackMessage ||
                    agentConfig?.fallbackMessage ||
                    "I am passing your conversation to a live care specialist. They will be with you shortly.";

                  const sendResult = await sendWhatsAppMessage(
                    phoneNumberId,
                    accessToken,
                    from,
                    {
                      type: "text",
                      text: handoverMsg,
                    },
                  );

                  await WhatsAppMessageModel.create({
                    ownerId,
                    conversationId: conversation._id,
                    direction: "outbound",
                    senderPhone: activeCustomAgent?.name || "Vozon AI Assistant",
                    recipientPhone: from,
                    type: "text",
                    content: handoverMsg,
                    status: "delivered",
                    metaMessageId: sendResult.messageId,
                  });

                  conversation.lastMessageText = handoverMsg;
                  conversation.lastMessageTimestamp = new Date();
                  await conversation.save();
                  continue;
                }

                // 4a-bis. Support Case Lookup ("CASE-1001" or "my case status")
                const caseIdMatch = content.match(/\b(CASE-\d{3,8})\b/i);
                const asksCaseStatus =
                  Boolean(caseIdMatch) ||
                  /\b(case status|ticket status|my case|my ticket|check case)\b/i.test(lowerContent);
                if (asksCaseStatus && !conversation.activeFlowId) {
                  const foundCases = await lookupSupportCasesForPhone(ownerId, from, caseIdMatch?.[1]);
                  if (foundCases.length > 0) {
                    const statusReply = foundCases
                      .map((c) => `🎫 *${c.caseNumber}* (${c.status.replace("_", " ").toUpperCase()})\nSubject: ${c.subject}\nCategory: ${c.category} • Priority: ${c.priority}`)
                      .join("\n\n");
                    const sendResult = await sendWhatsAppMessage(phoneNumberId, accessToken, from, {
                      type: "text",
                      text: statusReply,
                    });
                    await WhatsAppMessageModel.create({
                      ownerId,
                      conversationId: conversation._id,
                      direction: "outbound",
                      senderPhone: "Vozon Support Desk",
                      recipientPhone: from,
                      type: "text",
                      content: statusReply,
                      status: "delivered",
                      metaMessageId: sendResult.messageId,
                    });
                    conversation.lastMessageText = statusReply;
                    conversation.lastMessageTimestamp = new Date();
                    await conversation.save();
                    continue;
                  }
                }

                // 4b. Check for Resumed or Newly Triggered Visual Flow Maker Workflow
                const referralAdId = String(msg.referral?.source_id || "").trim();
                const referralHeadline = String(msg.referral?.headline || "").trim();
                const referralCtwaClid = String(msg.referral?.ctwa_clid || "").trim();
                const hasCtwaReferral = Boolean(msg.referral && (referralCtwaClid || referralAdId || msg.referral.source_type === "ad"));

                const previewFlow = conversation.activeFlowId &&
                  (conversation.activeFlowContext as Record<string, string> | undefined)?._previewFlow === "true"
                  ? await WhatsAppFlowModel.findOne({
                      _id: conversation.activeFlowId,
                      ownerId,
                      $or: [{ phoneNumberId: "" }, { phoneNumberId: phoneNumberId }, { phoneNumberId: { $exists: false } }],
                    })
                  : null;
                const resumedFlow = !humanModeKeywordFlow && conversation.activeFlowId
                  ? cooldownResumeFlow || activeFlows.find((f) => String(f._id) === conversation.activeFlowId) || previewFlow || undefined
                  : undefined;
                const matchedFlow =
                  humanModeKeywordFlow ||
                  resumedFlow ||
                  (conversation.mode === "ai"
                    ? activeFlows.find((flow) => {
                      if (flow.phoneNumberId && flow.phoneNumberId !== phoneNumberId) return false;
                      if (flow.triggerType === "ctwa_ad") {
                        if (!hasCtwaReferral) return false;
                        const adFilter = String(flow.triggerKeyword || "").trim().toLowerCase();
                        if (!adFilter) return true;
                        return (
                          referralAdId.toLowerCase().includes(adFilter) ||
                          referralHeadline.toLowerCase().includes(adFilter) ||
                          lowerContent.includes(adFilter)
                        );
                      }
                      if (flow.triggerType === "any_message") return true;
                      if (flow.triggerType === "new_contact" && isNewConversation) return true;
                      if (!flow.triggerKeyword) return false;
                      const keywords = String(flow.triggerKeyword)
                        .split(",")
                        .map((kw) => kw.trim().toLowerCase())
                        .filter(Boolean);
                      return keywords.some((kw) => lowerContent.includes(kw));
                    })
                    : undefined);

                if (matchedFlow) {
                  const nodes = (Array.isArray(matchedFlow.nodes) ? matchedFlow.nodes : []) as WhatsAppFlowNodeData[];
                  const edges = (Array.isArray(matchedFlow.edges) ? matchedFlow.edges : []) as WhatsAppFlowEdgeData[];
                  const touchedNodeIds = new Set<string>();

                  const nextNodeAfter = (currentId?: string, replyText?: string) =>
                    nextFlowNodeAfter(nodes, edges, currentId, replyText);

                  let currentNode = resumedFlow && conversation.activeFlowNodeId
                    ? nodes.find((n) => n.id === conversation.activeFlowNodeId)
                    : nodes.find((n) => n.type === "trigger") || nodes[0];

                  const sharedLocation = extractWhatsAppLocation(msg);
                  const interactiveReplyId = String(
                    msg.interactive?.list_reply?.id || msg.interactive?.button_reply?.id || "",
                  ).trim();
                  const flowCtx: Record<string, string> = {
                    ...((conversation.activeFlowContext as Record<string, string> | undefined) || {}),
                    ...(referralAdId ? { adSourceId: referralAdId } : {}),
                    ...(referralHeadline ? { adHeadline: referralHeadline } : {}),
                    ...(referralCtwaClid ? { ctwaClid: referralCtwaClid } : {}),
                    ...(sharedLocation ? {
                      latitude: String(sharedLocation.latitude),
                      longitude: String(sharedLocation.longitude),
                      ...(sharedLocation.address || sharedLocation.name ? { location_address: sharedLocation.address || sharedLocation.name } : {}),
                    } : {}),
                    ...(interactiveReplyId ? { selected_option_id: interactiveReplyId } : {}),
                  };

                  const replySegments: string[] = [];
                  let awaitingNextReplyNodeId = "";
                  let scheduledResumeAt: Date | null = null;
                  let scheduledCancelOnReply = true;
                  let switchToHuman = false;
                  const buttonOptions: Array<{ id: string; title: string }> = [];
                  let primaryMessageNode: WhatsAppFlowNodeData | undefined;
                  let flowMedia: { type: "image" | "document"; url: string } | null = null;
                  let formValidationFailed = false;

                  // If resuming on a waiting form, delay, or condition node, capture response & advance
                  if (resumedFlow && currentNode && (
                    currentNode.type === "message" ||
                    currentNode.type === "form" ||
                    currentNode.type === "delay" ||
                    (currentNode.type === "condition" && !isNonWaitingConditionNode(currentNode))
                  )) {
                    if (currentNode.type === "message") {
                      touchedNodeIds.add(currentNode.id);
                      const replyValue = nfmReplyParsed?.displayText || content;
                      flowCtx[`choice_${currentNode.id}`] = replyValue;
                      if (interactiveReplyId) {
                        flowCtx[`choice_${currentNode.id}_id`] = interactiveReplyId;
                      }
                      const msgCaptureField = String(currentNode.captureField || "").trim().replace(/[^A-Za-z0-9_]/g, "");
                      if (msgCaptureField) flowCtx[msgCaptureField] = replyValue;
                      if (nfmReplyParsed) {
                        Object.assign(flowCtx, nfmReplyParsed.fields);
                        if (nfmReplyParsed.rawDate) flowCtx.appointmentDateIso = nfmReplyParsed.rawDate;
                      }
                      flowCtx.selectedOption = replyValue;
                      currentNode = nextNodeAfter(currentNode.id, replyValue);
                      if (currentNode?.type === "condition" && !isNonWaitingConditionNode(currentNode)) {
                        touchedNodeIds.add(currentNode.id);
                        flowCtx[`choice_${currentNode.id}`] = replyValue;
                        if (interactiveReplyId) {
                          flowCtx[`choice_${currentNode.id}_id`] = interactiveReplyId;
                        }
                        currentNode = nextNodeAfter(currentNode.id, replyValue);
                      }
                    } else if (currentNode.type === "delay") {
                      touchedNodeIds.add(currentNode.id);
                      currentNode = nextNodeAfter(currentNode.id, content);
                    } else if (currentNode.type === "form") {
                      const formInput = currentNode.validationType === "location"
                        ? (sharedLocation ? `${sharedLocation.latitude},${sharedLocation.longitude}` : "")
                        : content;
                      const validation = validateFormInput(currentNode, formInput);
                      if (!validation.valid) {
                        const priorChoiceId = findChoiceBeforeForm(nodes, edges, currentNode.id, content);
                        if (priorChoiceId) {
                          flowCtx[`choice_${priorChoiceId}`] = content;
                          flowCtx.selectedOption = content;
                        } else {
                          formValidationFailed = true;
                          replySegments.push(`⚠️ ${validation.errorMessage}`);
                          awaitingNextReplyNodeId = currentNode.id || "";
                          currentNode = undefined;
                        }
                      } else {
                        touchedNodeIds.add(currentNode.id);
                        flowCtx[`form_${currentNode.id || "step"}`] = validation.normalized;
                        const captureField = String(currentNode.captureField || "").trim().replace(/[^A-Za-z0-9_]/g, "");
                        if (captureField) flowCtx[captureField] = validation.normalized;
                        const matchingForm = await WhatsAppFormModel.findOne({ ownerId, status: "active" });
                        if (matchingForm) {
                          await WhatsAppFormSubmissionModel.create({
                            ownerId,
                            formId: matchingForm._id,
                            contactPhone: from,
                            contactName: profileName || conversation.contactName || "Customer",
                            data: {
                              response: validation.normalized,
                              ...(captureField ? { field: captureField } : {}),
                              stepTitle: currentNode.title || "Flow Form",
                            },
                          });
                          await WhatsAppFormModel.updateOne({ _id: matchingForm._id }, { $inc: { submissionCount: 1 } });
                          // Also trigger any live Automation Workflows listening to whatsapp_form_submitted
                          try {
                            const formFlows = await AutomationModel.find({
                              ownerId,
                              status: "live",
                              published: { $ne: null },
                            });
                            const formMatchText = `${matchingForm.title || ""} ${String(matchingForm._id)} ${currentNode.title || ""} ${validation.normalized}`.toLowerCase();
                            for (const flowDoc of formFlows) {
                              const fGraph = flowDoc.published as { nodes?: Array<{ id: string; type: string; config: Record<string, string> }> };
                              const fTrigger = fGraph?.nodes?.find((n) => n.type === "trigger");
                              if (!fTrigger || fTrigger.config.event !== "whatsapp_form_submitted") continue;
                              const kw = (fTrigger.config.keyword || "").trim().toLowerCase();
                              if (kw && !formMatchText.includes(kw)) continue;
                              const hasActive = await AutomationRunModel.exists({
                                ownerId,
                                automationId: flowDoc._id,
                                contactPhone: from,
                                status: { $in: ["queued", "running", "waiting"] },
                              });
                              if (!hasActive) {
                                await AutomationRunModel.create({
                                  ownerId,
                                  automationId: flowDoc._id,
                                  version: flowDoc.publishedVersion,
                                  graph: fGraph,
                                  eventId: `wa_form:${from}:${metaMsgId || Date.now()}`,
                                  contactName: profileName || conversation.contactName || "WhatsApp Customer",
                                  contactPhone: from,
                                  status: "queued",
                                  currentNodeId: fTrigger.id,
                                  context: {
                                    consentConfirmed: true,
                                    source: "whatsapp_form_submitted",
                                    whatsappReply: validation.normalized,
                                    lastMessageText: validation.normalized,
                                    formId: String(matchingForm._id),
                                    formName: matchingForm.title || "",
                                    formResponse: validation.normalized,
                                    recipientPhoneNumberId: phoneNumberId,
                                  },
                                });
                                void processAutomationRuns().catch(() => undefined);
                              }
                            }
                          } catch (formAutoErr) {
                            console.warn("[WhatsApp Webhook] Form automation trigger error:", formAutoErr);
                          }
                        }
                        currentNode = nextNodeAfter(currentNode.id);
                      }
                    } else {
                      touchedNodeIds.add(currentNode.id);
                      flowCtx[`choice_${currentNode.id || "step"}`] = content;
                      if (interactiveReplyId) {
                        flowCtx[`choice_${currentNode.id || "step"}_id`] = interactiveReplyId;
                      }
                      currentNode = nextNodeAfter(currentNode.id, content);
                    }
                  } else if (!resumedFlow && currentNode?.type === "trigger") {
                    touchedNodeIds.add(currentNode.id);
                    currentNode = nextNodeAfter(currentNode.id);
                  }

                  for (let hop = 0; !formValidationFailed && hop < 14 && currentNode; hop += 1) {
                    if (currentNode.id) touchedNodeIds.add(currentNode.id);
                    const nodeText = `${currentNode.title || ""} ${currentNode.description || ""}`;
                    const lowerNodeText = nodeText.toLowerCase();

                    if (currentNode.type === "message") {
                      if (!primaryMessageNode || (currentNode.messageMode && currentNode.messageMode !== "text") || (currentNode.buttons || []).length > 0) {
                        primaryMessageNode = currentNode;
                      }
                      const msgText = substituteFlowPlaceholders(
                        String(currentNode.description || currentNode.title || "").trim(),
                        flowCtx,
                        {
                          contactName: profileName || conversation.contactName || "there",
                          contactPhone: from,
                          inboundMessage: content,
                        },
                      );

                      const extractedButtons = extractFlowButtonOptions(currentNode, msgText, buttonOptions);
                      buttonOptions.splice(0, buttonOptions.length, ...extractedButtons);
                      if (currentNode.mediaType && currentNode.mediaUrl) {
                        try {
                          const mediaUrl = new URL(currentNode.mediaUrl);
                          if (mediaUrl.protocol === "https:" || mediaUrl.protocol === "http:") {
                            flowMedia = { type: currentNode.mediaType, url: mediaUrl.toString() };
                          }
                        } catch {
                          // Ignore invalid media URLs and continue with the text message.
                        }
                      }
                      if (msgText) replySegments.push(msgText);
                      const upcoming = nextNodeAfter(currentNode.id);
                      if (isFlowChoiceMessage(currentNode, buttonOptions.length) &&
                        !(upcoming?.type === "condition" && !isNonWaitingConditionNode(upcoming))) {
                        awaitingNextReplyNodeId = currentNode.id || "";
                        break;
                      }
                      const waitsForCustomer = upcoming?.type === "form" || upcoming?.type === "delay" || (
                        upcoming?.type === "condition" && !isNonWaitingConditionNode(upcoming)
                      );
                      if (upcoming && waitsForCustomer) {
                        awaitingNextReplyNodeId = upcoming.id || "";
                        if (upcoming.type === "delay") {
                          const d = computeDelayMs(upcoming);
                          scheduledResumeAt = new Date(Date.now() + d.ms);
                          scheduledCancelOnReply = upcoming.cancelOnReply !== false;
                        }
                        break;
                      }
                      currentNode = upcoming;
                    } else if (currentNode.type === "delay") {
                      const d = computeDelayMs(currentNode);
                      awaitingNextReplyNodeId = currentNode.id || "";
                      scheduledResumeAt = new Date(Date.now() + d.ms);
                      scheduledCancelOnReply = currentNode.cancelOnReply !== false;
                      break;
                    } else if (currentNode.type === "api_request" || (currentNode.type === "action" && currentNode.actionKind === "api_request")) {
                      await executeTwoWayApiNode(currentNode, flowCtx, {
                        contactName: profileName || conversation.contactName || "Customer",
                        contactPhone: from,
                        inboundText: content,
                      }).catch(() => {
                        flowCtx._lastApiOk = "false";
                        flowCtx._lastApiStatus = "0";
                      });
                      currentNode = nextNodeAfter(currentNode.id);
                    } else if (currentNode.type === "form") {
                      replySegments.push(
                        `📝 ${currentNode.title || "Quick Details"}:\n${currentNode.description || "Please reply with your details to proceed."}`,
                      );
                      awaitingNextReplyNodeId = currentNode.id || "";
                      break;
                    } else if (currentNode.type === "condition") {
                      if (isNonWaitingConditionNode(currentNode)) {
                        const resolved = resolveNonWaitingConditionTarget(currentNode, nodes, edges, flowCtx);
                        currentNode = resolved.targetNode;
                        if (!currentNode) {
                          replySegments.push(resolved.missingBranchMessage);
                          break;
                        }
                        continue;
                      }
                      // Reply-driven conditions pause until the customer replies.
                      awaitingNextReplyNodeId = currentNode.id || "";
                      break;
                    } else if (currentNode.type === "action") {
                      const actionResult = await executeFlowActionStep({
                        ownerId,
                        flowId: String(matchedFlow._id),
                        flowName: matchedFlow.name,
                        ecommerceStoreProvider: matchedFlow.ecommerceStoreProvider || undefined,
                        currentNode,
                        hasNextNode: Boolean(nextNodeAfter(currentNode.id)),
                        flowCtx,
                        replySegments,
                        contactPhone: from,
                        contactName: profileName || conversation.contactName || "Customer",
                        inboundText: content,
                        conversationId: String(conversation._id),
                        phoneNumberId: conversation.recipientPhoneNumberId || phoneNumberId,
                        voiceAgentId: activeCustomAgent?.voiceAgentId || agentConfig?.voiceAgentId,
                      });
                      if (actionResult.switchToHuman) switchToHuman = true;
                      currentNode = nextNodeAfter(currentNode.id);
                    } else {
                      currentNode = nextNodeAfter(currentNode.id);
                    }
                  }

                  const flowReply = substituteFlowPlaceholders(
                    replySegments.join("\n\n").trim() ||
                    `Thank you for inquiring about ${matchedFlow.name}! How can our team assist you today?`,
                    flowCtx,
                    {
                      contactName: profileName || conversation.contactName || "there",
                      contactPhone: from,
                      inboundMessage: content,
                    },
                  );

                  const builtMsg = buildWhatsAppSendOptionsForMessage({
                    bodyText: flowReply,
                    primaryMessageNode,
                    buttonOptions,
                    flowCtx,
                    contactName: profileName || conversation.contactName || "there",
                    contactPhone: from,
                    inboundText: content,
                  });
                  const sendOptions = builtMsg.sendOptions;

                  if (flowMedia) {
                    const mediaOptions: Parameters<typeof sendWhatsAppMessage>[3] = flowMedia.type === "image"
                      ? { type: "image", image: { link: flowMedia.url } }
                      : { type: "document", document: { link: flowMedia.url } };
                    const mediaResult = await sendWhatsAppMessage(phoneNumberId, accessToken, from, mediaOptions);
                    await WhatsAppMessageModel.create({
                      ownerId,
                      conversationId: conversation._id,
                      direction: "outbound",
                      senderPhone: "Vozon Flow Automation",
                      recipientPhone: from,
                      type: flowMedia.type,
                      content: flowMedia.url,
                      status: "delivered",
                      metaMessageId: mediaResult.messageId,
                    });
                  }

                  if (replySegments.length > 0 || sendOptions.type !== "text" || !scheduledResumeAt) {
                    const sendResult = await sendWhatsAppMessage(
                      phoneNumberId,
                      accessToken,
                      from,
                      sendOptions,
                    );

                    await WhatsAppMessageModel.create({
                      ownerId,
                      conversationId: conversation._id,
                      direction: "outbound",
                      senderPhone: "Vozon Flow Automation",
                      recipientPhone: from,
                      type: sendOptions.type === "interactive" ? "interactive" : sendOptions.type === "template" ? "template" : "text",
                      content: flowReply,
                      status: "delivered",
                      metaMessageId: sendResult.messageId,
                    });
                    conversation.lastMessageText = flowReply;
                    conversation.lastMessageTimestamp = new Date();
                  }

                  conversation.activeFlowId = awaitingNextReplyNodeId ? String(matchedFlow._id) : "";
                  conversation.activeFlowNodeId = awaitingNextReplyNodeId;
                  conversation.activeFlowContext = awaitingNextReplyNodeId ? flowCtx : {};
                  conversation.flowResumeAt = scheduledResumeAt;
                  conversation.flowWaitCancelOnReply = scheduledCancelOnReply;
                  if (switchToHuman) {
                    conversation.mode = "human";
                    conversation.humanPauseUntil = null;
                  } else if (humanModeKeywordFlow) {
                    conversation.mode = "ai";
                    conversation.humanPauseUntil = null;
                  }
                  await conversation.save();

                  if (touchedNodeIds.size > 0 || !resumedFlow) {
                    const incStats: Record<string, number> = {};
                    if (!resumedFlow) {
                      incStats.executionCount = 1;
                    }
                    for (const nid of touchedNodeIds) {
                      incStats[`nodeStats.${nid}.entered`] = 1;
                      if (nid !== awaitingNextReplyNodeId) incStats[`nodeStats.${nid}.completed`] = 1;
                    }
                    void WhatsAppFlowModel.updateOne({ _id: matchedFlow._id }, { $inc: incStats }).catch(() => undefined);
                  }
                  const lastAnalyzedAt = conversation.leadAnalysis?.analyzedAt
                    ? new Date(conversation.leadAnalysis.analyzedAt).getTime()
                    : 0;
                  if (!awaitingNextReplyNodeId || !lastAnalyzedAt || Date.now() - lastAnalyzedAt > 45_000) {
                    void analyzeSingleWhatsAppConversation(ownerId, String(conversation._id)).catch(() => undefined);
                  }
                  continue;
                }

                // 4c. Production Multi-Turn Conversational AI Auto-Reply
                if (!aiAutoReplyEnabled || conversation.mode === "human") continue;
                const resolvedWelcome =
                  activeCustomAgent?.welcomeMessage || agentConfig?.welcomeMessage || "";
                const resolvedSenderLabel =
                  activeCustomAgent?.name || "Vozon AI Assistant";

                if (isNewConversation && resolvedWelcome && !handoffAnnounceMessage) {
                  const welcomeMsg = resolvedWelcome;
                  const sendResult = await sendWhatsAppMessage(
                    phoneNumberId,
                    accessToken,
                    from,
                    { type: "text", text: welcomeMsg },
                  );

                  await WhatsAppMessageModel.create({
                    ownerId,
                    conversationId: conversation._id,
                    direction: "outbound",
                    senderPhone: resolvedSenderLabel,
                    recipientPhone: from,
                    type: "text",
                    content: welcomeMsg,
                    status: "delivered",
                    metaMessageId: sendResult.messageId,
                  });

                  conversation.lastMessageText = welcomeMsg;
                  conversation.lastMessageTimestamp = new Date();
                  await conversation.save();
                } else {
                  const isLatestInboundMessage = async () => {
                    if (!metaMsgId) return true;
                    const latestInbound = await WhatsAppMessageModel.findOne({
                      ownerId,
                      conversationId: conversation._id,
                      direction: "inbound",
                    })
                      .sort({ createdAt: -1 })
                      .select("metaMessageId")
                      .lean();
                    return String(latestInbound?.metaMessageId || "") === metaMsgId;
                  };

                  // Collapse quick multi-part customer messages into one coherent assistant reply.
                  const replyDelayMs = Math.max(
                    0,
                    Math.min(30_000, Number(activeCustomAgent?.replyDelayMs ?? 1_200)),
                  );
                  if (replyDelayMs > 0) {
                    await new Promise((resolve) => setTimeout(resolve, replyDelayMs));
                  }
                  if (!(await isLatestInboundMessage())) continue;

                  const lastOutboundMsg = await WhatsAppMessageModel.findOne({
                    ownerId,
                    conversationId: conversation._id,
                    direction: "outbound",
                  })
                    .sort({ createdAt: -1 })
                    .select("createdAt")
                    .lean();
                  const pendingInboundFilter: Record<string, unknown> = {
                    ownerId,
                    conversationId: conversation._id,
                    direction: "inbound",
                  };
                  if (lastOutboundMsg?.createdAt) {
                    pendingInboundFilter.createdAt = { $gt: lastOutboundMsg.createdAt };
                  }
                  const pendingInbounds = await WhatsAppMessageModel.find(pendingInboundFilter)
                    .sort({ createdAt: 1 })
                    .limit(10)
                    .select("content")
                    .lean();
                  const batchedUserMessage =
                    pendingInbounds.length > 1
                      ? pendingInbounds
                          .map((m) => String(m.content || "").trim())
                          .filter(Boolean)
                          .join("\n")
                      : content;

                  const rawAiReply = await generateWhatsAppAiReply({
                    ownerId,
                    conversationId: String(conversation._id),
                    contactName: profileName || conversation.contactName || "Customer",
                    userMessage: batchedUserMessage || content,
                    voiceAgentId: activeCustomAgent?.voiceAgentId || agentConfig?.voiceAgentId,
                    welcomeMessage: resolvedWelcome,
                    customAgentName: activeCustomAgent?.name,
                    customAgentRole: activeCustomAgent?.role,
                    systemPrompt: activeCustomAgent?.systemPrompt,
                    knowledgeText: activeCustomAgent?.knowledgeText,
                    language: activeCustomAgent?.language,
                    tone: activeCustomAgent?.tone,
                    allowCallback: activeCustomAgent?.allowCallback,
                  });
                  const aiReply = handoffAnnounceMessage
                    ? `${handoffAnnounceMessage}\n\n${rawAiReply}`
                    : rawAiReply;

                  if (!(await isLatestInboundMessage())) continue;

                  const sendResult = await sendWhatsAppMessage(
                    phoneNumberId,
                    accessToken,
                    from,
                    { type: "text", text: aiReply },
                  );

                  await WhatsAppMessageModel.create({
                    ownerId,
                    conversationId: conversation._id,
                    direction: "outbound",
                    senderPhone: resolvedSenderLabel,
                    recipientPhone: from,
                    type: "text",
                    content: aiReply,
                    status: "delivered",
                    metaMessageId: sendResult.messageId,
                  });

                  conversation.lastMessageText = aiReply;
                  conversation.lastMessageTimestamp = new Date();
                  await conversation.save();
                }
              }
            } catch (aiErr) {
              console.warn("[WhatsApp Webhook] Automated AI reply error:", aiErr);
            }
          }
          const lastWaAnalyzedAt = conversation.leadAnalysis?.analyzedAt
            ? new Date(conversation.leadAnalysis.analyzedAt).getTime()
            : 0;
          if (!lastWaAnalyzedAt || Date.now() - lastWaAnalyzedAt > 45_000) {
            void analyzeSingleWhatsAppConversation(ownerId, String(conversation._id)).catch(() => undefined);
          }
        }
      }
    }
  }
}

function timingSafeEqualsText(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length || left.length === 0) return false;
  return timingSafeEqual(left, right);
}

function resolveNonWaitingConditionTarget(
  currentNode: WhatsAppFlowNodeData,
  nodes: WhatsAppFlowNodeData[],
  edges: WhatsAppFlowEdgeData[],
  flowCtx: Record<string, string>,
): { targetNode: WhatsAppFlowNodeData | undefined; missingBranchMessage: string } {
  const conditionMode = currentNode.conditionMode;
  const fieldValue = String(
    conditionMode === "case_status"
      ? flowCtx.caseStatus || ""
      : conditionMode === "case_priority"
        ? flowCtx.casePriority || ""
        : conditionMode === "order_status"
          ? flowCtx.fulfillmentStatus || flowCtx.orderStatus || ""
          : conditionMode === "api_status"
            ? (flowCtx._lastApiOk === "true" ? "success" : "error")
            : conditionMode === "variable" && currentNode.compareVariable
              ? flowCtx[currentNode.compareVariable] || ""
              : flowCtx.contactTag || "",
  )
    .toLowerCase()
    .replace(/_/g, " ")
    .trim();
  const outgoing = edges.filter((edge) => edge.from === currentNode.id);
  const matchedEdge = fieldValue
    ? outgoing.find((edge) => {
      const values = String(edge.matchKeywords || edge.caseLabel || "")
        .split(",")
        .map((value) => value.toLowerCase().replace(/_/g, " ").trim())
        .filter((value) => value && value !== "default" && value !== "else");
      return values.some((val) => fieldValue === val || fieldValue.includes(val));
    })
    : undefined;
  const fallbackEdge = outgoing.find((edge) => {
    const value = String(edge.matchKeywords || edge.caseLabel || "").toLowerCase().trim();
    return value === "default" || value === "else" || value === "*";
  });
  const targetId = matchedEdge?.to || fallbackEdge?.to;
  const targetNode = targetId ? nodes.find((node) => node.id === targetId) : undefined;
  const label = conditionMode === "order_status"
    ? "order status"
    : conditionMode === "tag"
      ? "tag"
      : conditionMode === "case_status"
        ? "case status"
        : conditionMode === "api_status"
          ? "API status"
          : conditionMode === "variable"
            ? "variable"
            : "case priority";
  return {
    targetNode,
    missingBranchMessage: fieldValue
      ? `The evaluated ${label} is ${fieldValue}, but no matching branch is configured.`
      : "I couldn't find a matching status value to evaluate yet.",
  };
}

async function executeFlowActionStep(params: {
  ownerId: string;
  flowId: string;
  flowName: string;
  ecommerceStoreProvider?: string;
  currentNode: WhatsAppFlowNodeData;
  hasNextNode: boolean;
  flowCtx: Record<string, string>;
  replySegments: string[];
  contactPhone: string;
  contactName: string;
  inboundText: string;
  conversationId: string;
  phoneNumberId?: string;
  voiceAgentId?: string;
}): Promise<{ switchToHuman: boolean }> {
  const { ownerId, flowId, flowName, currentNode, hasNextNode, flowCtx, replySegments, contactPhone, contactName, inboundText, conversationId, phoneNumberId, voiceAgentId } = params;
  const nodeText = `${currentNode.title || ""} ${currentNode.description || ""}`;
  const lowerNodeText = nodeText.toLowerCase();
  const actionKind = currentNode.actionKind || "";
  const preferredStore =
    currentNode.ecommerceProvider && currentNode.ecommerceProvider !== "auto"
      ? currentNode.ecommerceProvider
      : params.ecommerceStoreProvider;
  const caseOperation = currentNode.caseAction || (
    lowerNodeText.includes("support case") || lowerNodeText.includes("open case") || lowerNodeText.includes("ticket")
      ? "create"
      : ""
  );
  let switchToHuman = false;

  if (actionKind === "ecommerce_catalog") {
    try {
      const catalog = await fetchEcommerceCatalog(ownerId, {
        provider: preferredStore,
        query: currentNode.ecommerceQuery,
        limit: currentNode.ecommerceLimit || 4,
      });
      if (catalog.products.length > 0) {
        flowCtx.storeName = catalog.storeName;
        flowCtx.productName = catalog.products[0].title;
        flowCtx.productPrice = `${catalog.products[0].currency} ${catalog.products[0].price}`;
        flowCtx.productUrl = catalog.products[0].url;
        const lines = catalog.products.map(
          (p, idx) => `${idx + 1}. *${p.title}* — ${p.currency} ${p.price}${p.url ? `\n   ${p.url}` : ""}`,
        );
        replySegments.push(`🛍️ *${catalog.storeName || "Store"} Featured Catalog*\n${lines.join("\n")}`);
      } else {
        replySegments.push("Our live store catalog is temporarily empty. Reply with the product name you are looking for!");
      }
    } catch {
      /* Non-fatal if store is disconnected */
    }
  }
  if (actionKind === "ecommerce_order_lookup") {
    try {
      const extractedOrder = inboundText.match(/#?([A-Za-z0-9-]{3,14})\b/)?.[1] || flowCtx.orderNumber;
      const found = await lookupEcommerceOrder(ownerId, {
        provider: preferredStore,
        orderNumber: extractedOrder,
        customerPhone: contactPhone,
      });
      if (found.order) {
        flowCtx.storeName = found.storeName;
        flowCtx.orderNumber = found.order.orderNumber;
        flowCtx.orderStatus = found.order.financialStatus;
        flowCtx.fulfillmentStatus = found.order.fulfillmentStatus;
        flowCtx.orderTotal = `${found.order.currency} ${found.order.total}`;
        flowCtx.trackingNumber = found.order.trackingNumber || "";
        flowCtx.trackingUrl = found.order.trackingUrl || "";
        flowCtx.itemsSummary = found.order.itemsSummary || "";
        if (!hasNextNode) {
          replySegments.push(
            `📦 Order *${found.order.orderNumber}* (${found.storeName})\nStatus: *${found.order.fulfillmentStatus}* · Payment: ${found.order.financialStatus}\nTotal: ${found.order.currency} ${found.order.total}${found.order.trackingUrl ? `\nTrack: ${found.order.trackingUrl}` : ""}`,
          );
        }
      } else if (!hasNextNode) {
        replySegments.push("I couldn't find an order with that reference yet. Please double-check your Order ID (for example #1001).");
      }
    } catch {
      /* Non-fatal if order lookup fails */
    }
  }
  if (actionKind === "ecommerce_cart_recovery") {
    flowCtx.couponCode = flowCtx.couponCode || currentNode.ecommerceDiscountCode || "SAVE10";
    flowCtx.itemsSummary = flowCtx.itemsSummary || "your selected items";
    if (!hasNextNode && flowCtx.cartUrl) {
      replySegments.push(`🛒 Complete your checkout using code *${flowCtx.couponCode}*: ${flowCtx.cartUrl}`);
    }
  }
  if (actionKind === "ecommerce_cod_confirm") {
    flowCtx.orderStatus = "cod_verified";
    flowCtx.fulfillmentStatus = "ready_to_ship";
    flowCtx.contactTag = "cod_confirmed";
    replySegments.push(`✅ Cash-on-Delivery confirmed${flowCtx.orderNumber ? ` for *${flowCtx.orderNumber}*` : ""}! Your order is queued for dispatch.`);
    void syncLeadToConnectedCrms(ownerId, {
      contactName: contactName || "WhatsApp Customer",
      contactPhone,
      stage: "COD Confirmed",
      tag: flowCtx.orderNumber || flowName,
      summary: `Verified COD order via WhatsApp Flow (${flowName})`,
    }).catch(() => undefined);
  }
  if (actionKind === "appointment_reminder") {
    try {
      const ctxFields = resolveAppointmentReminderContext(flowCtx, currentNode);
      const timing = computeAppointmentReminderTime({
        dateIso: ctxFields.dateIso,
        dateText: ctxFields.dateText,
        slotText: ctxFields.slotText,
        hoursBefore: currentNode.reminderHoursBefore ?? 4,
        tzOffsetMinutes: currentNode.reminderTimezoneOffsetMinutes ?? 330,
      });
      if (timing?.shouldSchedule) {
        const resolvedName = substituteFlowPlaceholders(
          String(flowCtx.patient_name || flowCtx.name || contactName || "Customer"),
          flowCtx,
          { contactName, contactPhone, inboundMessage: inboundText },
        ).trim();
        const templateVars = String(currentNode.templateVariables || "")
          .split(",")
          .map((v) => v.trim())
          .filter(Boolean)
          .map((v) =>
            substituteFlowPlaceholders(v, flowCtx, {
              contactName: resolvedName || contactName,
              contactPhone,
              inboundMessage: inboundText,
            }).trim(),
          );
        const fallbackText = substituteFlowPlaceholders(
          String(currentNode.description || "Reminder: Your appointment is at {{slot}}. Please arrive on time."),
          { ...flowCtx, slot: ctxFields.slotText },
          { contactName: resolvedName || contactName, contactPhone, inboundMessage: inboundText },
        ).trim();

        await WhatsAppAppointmentReminderModel.create({
          ownerId,
          conversationId,
          flowId,
          phoneNumberId: phoneNumberId || "",
          contactPhone,
          contactName: resolvedName || contactName || "Customer",
          appointmentAt: timing.appointmentAt,
          remindAt: timing.remindAt,
          slotLabel: ctxFields.slotText,
          templateName: String(currentNode.templateName || "").trim(),
          templateLanguage: String(currentNode.templateLanguage || "en_US").trim() || "en_US",
          templateVariables: templateVars,
          fallbackText,
          status: "pending",
        });
      }
    } catch (remErr) {
      console.warn("[WhatsApp Flow] Appointment reminder schedule failed:", remErr instanceof Error ? remErr.message : remErr);
    }
  }
  if (actionKind === "tag_contact" && currentNode.tagValue) {
    flowCtx.contactTag = currentNode.tagValue;
    void WhatsAppContactModel.updateOne(
      { ownerId, phoneNumber: contactPhone },
      { $addToSet: { tags: currentNode.tagValue } },
    ).catch(() => undefined);
  }
  if (actionKind === "webhook" && currentNode.webhookUrl) {
    try {
      const target = await assertSafePublicUrl(currentNode.webhookUrl, {
        requireHttps: true,
        fieldLabel: "Flow Webhook URL",
      });
      void fetch(target.toString(), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          flowId,
          flowName,
          phone: contactPhone,
          name: contactName,
          message: inboundText,
          context: flowCtx,
        }),
        signal: AbortSignal.timeout(8_000),
      }).catch(() => undefined);
    } catch {
      /* Ignore unsafe webhook URL */
    }
  }
  if (actionKind === "razorpay" || lowerNodeText.includes("razorpay") || lowerNodeText.includes("payment")) {
    const amountMatch = lowerNodeText.match(/\b(\d{2,6})\b/);
    const amount = Number(currentNode.paymentAmount) || (amountMatch ? Number(amountMatch[1]) : 999);
    const currency = currentNode.paymentCurrency || "INR";
    try {
      const payLink = await createRazorpayPaymentLinkForOrg(ownerId, {
        amount,
        currency,
        description: currentNode.paymentDescription || flowName,
        customerName: contactName || "Customer",
        customerPhone: contactPhone,
      });
      flowCtx.paymentLink = payLink.shortUrl;
      replySegments.push(`💳 Secure Razorpay Payment Link (${currency === "INR" ? "₹" : `${currency} `}${amount}):\n${payLink.shortUrl}`);
    } catch {
      /* Razorpay not connected yet */
    }
  }
  if (actionKind === "calendar" || lowerNodeText.includes("calendar") || lowerNodeText.includes("calendly") || lowerNodeText.includes("book")) {
    try {
      const cal = await bookConnectedCalendars(ownerId, {
        title: flowName,
        durationMinutes: 30,
        customerName: contactName || "Customer",
        customerPhone: contactPhone,
      });
      const calUrl = cal.calendlyLink || cal.calendarHtmlLink || "";
      if (calUrl) {
        flowCtx.calendlyLink = calUrl;
        replySegments.push(`📅 Book your slot here:\n${calUrl}`);
      }
    } catch {
      /* Calendar not connected yet */
    }
  }
  if (actionKind === "crm" || lowerNodeText.includes("crm") || lowerNodeText.includes("hubspot") || lowerNodeText.includes("zoho") || lowerNodeText.includes("sheet")) {
    void syncLeadToConnectedCrms(ownerId, {
      contactName: contactName || "WhatsApp Customer",
      contactPhone,
      stage: "WhatsApp Flow Triggered",
      tag: flowName,
      summary: inboundText || flowCtx.itemsSummary || flowName,
    }).catch(() => undefined);
  }
  if (actionKind === "slack" || lowerNodeText.includes("slack")) {
    void notifyConnectedSlack(
      ownerId,
      `💬 *WhatsApp Flow "${flowName}" triggered* for ${contactName || contactPhone}: "${inboundText || flowName}"`,
    ).catch(() => undefined);
  }
  if (actionKind === "voice" || lowerNodeText.includes("voice") || lowerNodeText.includes("call")) {
    void initiateVoiceCallForWhatsAppContact(ownerId, {
      contactPhone,
      contactName: contactName || "Customer",
      voiceAgentId,
      conversationId,
    }).catch((err) => {
      console.warn("[WhatsApp Flow] Voice call trigger skipped:", err instanceof Error ? err.message : err);
    });
  }
  if (caseOperation === "create") {
    try {
      const caseSubject = String(currentNode.caseSubject || `${flowName}: {{message}}`)
        .replace(/\{\{\s*name\s*\}\}/gi, contactName || "Customer")
        .replace(/\{\{\s*phone\s*\}\}/gi, contactPhone)
        .replace(/\{\{\s*message\s*\}\}/gi, inboundText.slice(0, 120));
      const newCase = await createSupportCaseForContact({
        ownerId,
        conversationId,
        contactPhone,
        contactName: contactName || "Customer",
        subject: caseSubject,
        category: currentNode.caseCategory || "Support",
        priority: currentNode.casePriority || "medium",
        slaMinutes: Number(currentNode.caseSlaMinutes) || undefined,
        notes: Object.values(flowCtx).join(" | ") || inboundText,
      });
      flowCtx.caseNumber = newCase.caseNumber;
      flowCtx.caseStatus = newCase.status;
      flowCtx.casePriority = newCase.priority;
      flowCtx.caseSubject = newCase.subject;
      replySegments.push(`Support case created: *${newCase.caseNumber}*\nSubject: ${newCase.subject}\nStatus: Open · Priority: ${newCase.priority}. Reply with the case number anytime to check progress.`);
    } catch {
      /* Non-fatal if case creation fails */
    }
  } else if (caseOperation === "lookup") {
    const requestedCaseNumber = inboundText.match(/\b(CASE-\d{3,8})\b/i)?.[1] || flowCtx.caseNumber;
    const customerCases = await lookupSupportCasesForPhone(ownerId, contactPhone, requestedCaseNumber);
    const foundCase = customerCases[0];
    if (foundCase) {
      flowCtx.caseNumber = foundCase.caseNumber;
      flowCtx.caseStatus = foundCase.status;
      flowCtx.casePriority = foundCase.priority;
      flowCtx.caseSubject = foundCase.subject;
      replySegments.push(`Case *${foundCase.caseNumber}*\nSubject: ${foundCase.subject}\nStatus: ${foundCase.status.replace("_", " ")} · Priority: ${foundCase.priority}`);
    } else {
      replySegments.push("I couldn't find a support case for this number. Reply with your case number, for example CASE-1001, or open a new support case.");
    }
  } else if (caseOperation === "update_status") {
    const requestedCaseNumber = inboundText.match(/\b(CASE-\d{3,8})\b/i)?.[1] || flowCtx.caseNumber;
    const caseFilter = requestedCaseNumber
      ? { caseNumber: requestedCaseNumber.toUpperCase() }
      : { status: { $ne: "resolved" } };
    const caseToUpdate = await WhatsAppSupportCaseModel.findOne({
      ownerId,
      contactPhone,
      ...caseFilter,
    }).sort({ createdAt: -1 });
    if (!caseToUpdate) {
      replySegments.push("I couldn't find an open support case to update. Please reply with your CASE number or create a new case first.");
    } else {
      caseToUpdate.status = currentNode.caseStatus || "in_progress";
      await caseToUpdate.save();
      flowCtx.caseNumber = caseToUpdate.caseNumber;
      flowCtx.caseStatus = caseToUpdate.status;
      flowCtx.casePriority = caseToUpdate.priority;
      flowCtx.caseSubject = caseToUpdate.subject;
      void handleCaseStatusAutomationUpdate({ ownerId, supportCase: caseToUpdate }).catch((error) => {
        console.warn("[WhatsApp Flow] Case status automation update failed:", error instanceof Error ? error.message : error);
      });
      void syncLeadToConnectedCrms(ownerId, {
        contactName: caseToUpdate.contactName || "Customer",
        contactPhone,
        stage: caseToUpdate.status === "resolved" ? "Case Resolved" : "Case In Progress",
        tag: caseToUpdate.caseNumber,
        summary: `[${caseToUpdate.caseNumber}] Updated to ${caseToUpdate.status}`,
      }).catch(() => undefined);
      replySegments.push(`Case *${caseToUpdate.caseNumber}* is now *${caseToUpdate.status.replace("_", " ")}*.`);
    }
  } else if (caseOperation === "escalate") {
    const requestedCaseNumber = inboundText.match(/\b(CASE-\d{3,8})\b/i)?.[1] || flowCtx.caseNumber;
    const caseFilter = requestedCaseNumber
      ? { caseNumber: requestedCaseNumber.toUpperCase() }
      : { status: { $ne: "resolved" } };
    const caseToEscalate = await WhatsAppSupportCaseModel.findOne({
      ownerId,
      contactPhone,
      ...caseFilter,
    }).sort({ createdAt: -1 });
    if (!caseToEscalate) {
      replySegments.push("I couldn't find an open support case to escalate. Please reply with your CASE number or create a new case first.");
    } else {
      caseToEscalate.status = "in_progress";
      caseToEscalate.priority = "urgent";
      caseToEscalate.slaEscalatedAt = new Date();
      await caseToEscalate.save();
      flowCtx.caseNumber = caseToEscalate.caseNumber;
      flowCtx.caseStatus = caseToEscalate.status;
      flowCtx.casePriority = caseToEscalate.priority;
      flowCtx.caseSubject = caseToEscalate.subject;
      void handleCaseStatusAutomationUpdate({ ownerId, supportCase: caseToEscalate }).catch(() => undefined);
      void notifyConnectedSlack(
        ownerId,
        `⚠️ *Case escalated: ${caseToEscalate.caseNumber}*\n${caseToEscalate.subject}\nPriority: urgent. Please review this case.`,
      ).catch(() => undefined);
      replySegments.push(`Case *${caseToEscalate.caseNumber}* has been escalated to urgent priority. A support specialist has been alerted.`);
    }
  }
  if (!caseOperation && (lowerNodeText.includes("support case") || lowerNodeText.includes("open case") || lowerNodeText.includes("ticket"))) {
    try {
      const newCase = await createSupportCaseForContact({
        ownerId,
        conversationId,
        contactPhone,
        contactName: contactName || "Customer",
        subject: `${flowName}: ${inboundText.slice(0, 80)}`,
        category: currentNode.title || "WhatsApp Support",
        notes: Object.values(flowCtx).join(" | "),
      });
      flowCtx.caseNumber = newCase.caseNumber;
      replySegments.push(`🎫 Support Case Created: *${newCase.caseNumber}*\nStatus: Open — Our team has received your case. Reply "${newCase.caseNumber}" anytime to check status.`);
    } catch {
      /* Non-fatal if case logging fails */
    }
  }
  if (actionKind === "handover" || lowerNodeText.includes("handover") || lowerNodeText.includes("human") || lowerNodeText.includes("takeover")) {
    switchToHuman = true;
  }
  return { switchToHuman };
}

export async function executeIncomingEcommerceFlowWebhook(params: {
  flowId: string;
  rawBody: Buffer;
  resetConversationMode?: boolean;
  allowDraftPreview?: boolean;
  headerSecret?: string;
  querySecret?: string;
  shopifyHmac?: string;
  wooSignature?: string;
}): Promise<{ dispatched: boolean; recipientPhone: string; flowName: string; messageId?: string; awaitingNodeId: string }> {
  const flow = await WhatsAppFlowModel.findById(params.flowId);
  if (!flow) {
    throw new HttpError(404, "WhatsApp flow was not found.");
  }
  if (flow.status !== "active" && !params.allowDraftPreview) {
    throw new HttpError(409, "This WhatsApp flow is currently paused or draft. Activate it before triggering webhooks.");
  }

  const expectedSecret = String(flow.webhookSecret || "").trim();
  const providedSecret = String(params.headerSecret || params.querySecret || "").trim();
  if (expectedSecret) {
    const expectedHmac = createHmac("sha256", expectedSecret).update(params.rawBody).digest("base64");
    const directValid = providedSecret ? timingSafeEqualsText(providedSecret, expectedSecret) : false;
    const shopifyHmacValid = params.shopifyHmac ? timingSafeEqualsText(params.shopifyHmac.trim(), expectedHmac) : false;
    const wooSigValid = params.wooSignature ? timingSafeEqualsText(params.wooSignature.trim(), expectedHmac) : false;
    if (!directValid && !shopifyHmacValid && !wooSigValid) {
      throw new HttpError(401, "Invalid WhatsApp Flow webhook secret or signature.");
    }
  }

  let payload: Record<string, unknown> = {};
  try {
    const rawText = params.rawBody.toString("utf8").trim();
    payload = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : {};
  } catch {
    throw new HttpError(400, "Webhook body must be valid JSON.");
  }

  const pickNested = (obj: unknown, key: string): string => {
    if (!obj || typeof obj !== "object") return "";
    const val = (obj as Record<string, unknown>)[key];
    return typeof val === "string" || typeof val === "number" ? String(val).trim() : "";
  };

  const customerObj = payload.customer as Record<string, unknown> | undefined;
  const billingObj = (payload.billing || payload.billing_address) as Record<string, unknown> | undefined;
  const shippingObj = payload.shipping_address as Record<string, unknown> | undefined;
  const fulfillmentsArr = Array.isArray(payload.fulfillments) ? (payload.fulfillments as Array<Record<string, unknown>>) : [];
  const lineItemsArr = Array.isArray(payload.line_items) ? (payload.line_items as Array<Record<string, unknown>>) : [];

  const rawPhone =
    pickNested(payload, "phone") ||
    pickNested(payload, "customerPhone") ||
    pickNested(payload, "contactPhone") ||
    pickNested(payload, "to") ||
    pickNested(customerObj, "phone") ||
    pickNested(shippingObj, "phone") ||
    pickNested(billingObj, "phone");

  const phone = cleanPhoneNumber(rawPhone);
  if (!phone || phone.replace(/\D/g, "").length < 7) {
    throw new HttpError(400, "Webhook JSON must contain a customer phone number (phone, to, customer.phone, or billing.phone).");
  }

  const customerName =
    pickNested(payload, "customer_name") ||
    pickNested(payload, "customerName") ||
    pickNested(payload, "name_customer") ||
    [pickNested(customerObj, "first_name"), pickNested(customerObj, "last_name")].filter(Boolean).join(" ") ||
    [pickNested(billingObj, "first_name"), pickNested(billingObj, "last_name")].filter(Boolean).join(" ") ||
    pickNested(shippingObj, "name") ||
    "Customer";

  const connectedWaba = await getConnectedWhatsAppForOrg(flow.ownerId, flow.phoneNumberId || undefined);
  if (!connectedWaba) {
    throw new HttpError(400, "No active WhatsApp Business number is connected for this workspace.");
  }

  const orderNumRaw =
    pickNested(payload, "order_number") ||
    pickNested(payload, "orderNumber") ||
    pickNested(payload, "name") ||
    pickNested(payload, "number") ||
    pickNested(payload, "id");
  const firstFulfillment = fulfillmentsArr[0];
  const trackingNumber =
    pickNested(payload, "tracking_number") ||
    pickNested(payload, "trackingNumber") ||
    pickNested(firstFulfillment, "tracking_number");
  const trackingUrl =
    pickNested(payload, "tracking_url") ||
    pickNested(payload, "trackingUrl") ||
    pickNested(payload, "order_status_url") ||
    pickNested(firstFulfillment, "tracking_url");

  const itemsSummary =
    pickNested(payload, "items_summary") ||
    pickNested(payload, "itemsSummary") ||
    lineItemsArr
      .slice(0, 4)
      .map((item) => `${String(item.title || item.name || "Item")} x${String(item.quantity || 1)}`)
      .join(", ");

  const currency = pickNested(payload, "currency") || "INR";
  const totalPrice = pickNested(payload, "total_price") || pickNested(payload, "total") || pickNested(payload, "amount");

  const flowCtx: Record<string, string> = {};
  for (const [key, val] of Object.entries(payload)) {
    if (typeof val === "string" || typeof val === "number" || typeof val === "boolean") {
      flowCtx[key] = String(val);
    }
  }
  Object.assign(flowCtx, {
    name: customerName,
    phone,
    storeName: pickNested(payload, "store_name") || pickNested(payload, "storeName") || (flow.ecommerceStoreProvider || ""),
    orderNumber: orderNumRaw ? (orderNumRaw.startsWith("#") ? orderNumRaw : `#${orderNumRaw}`) : "",
    orderStatus: pickNested(payload, "financial_status") || pickNested(payload, "order_status") || pickNested(payload, "status"),
    fulfillmentStatus: pickNested(payload, "fulfillment_status") || pickNested(payload, "fulfillmentStatus") || pickNested(payload, "status"),
    orderTotal: totalPrice ? `${currency} ${totalPrice}` : "",
    trackingNumber,
    trackingUrl,
    cartUrl: pickNested(payload, "abandoned_checkout_url") || pickNested(payload, "cart_url") || pickNested(payload, "cartUrl"),
    couponCode: pickNested(payload, "coupon_code") || pickNested(payload, "couponCode") || "SAVE10",
    itemsSummary,
  });
  if (params.allowDraftPreview && flow.status !== "active") flowCtx._previewFlow = "true";

  let conversation = await findWhatsAppConversationForLine(flow.ownerId, phone, connectedWaba.phoneNumberId);
  if (!conversation) {
    conversation = await WhatsAppConversationModel.create({
      ownerId: flow.ownerId,
      recipientPhoneNumberId: connectedWaba.phoneNumberId,
      contactPhone: phone,
      contactName: customerName,
      mode: "ai",
      unreadCount: 0,
      lastMessageTimestamp: new Date(),
    });
  }

  const nodes = (Array.isArray(flow.nodes) ? flow.nodes : []) as WhatsAppFlowNodeData[];
  const edges = (Array.isArray(flow.edges) ? flow.edges : []) as WhatsAppFlowEdgeData[];
  const triggerNode = nodes.find((n) => n.type === "trigger") || nodes[0];
  let currentNode = triggerNode?.type === "trigger" ? nextFlowNodeAfter(nodes, edges, triggerNode.id) : triggerNode;

  const replySegments: string[] = [];
  const buttonOptions: Array<{ id: string; title: string }> = [];
  let primaryMessageNode: WhatsAppFlowNodeData | undefined;
  let awaitingNextReplyNodeId = "";
  let scheduledResumeAt: Date | null = null;
  let scheduledCancelOnReply = true;
  let switchToHuman = false;
  let flowMedia: { type: "image" | "document"; url: string } | null = null;
  const touchedNodeIds = new Set<string>();
  if (triggerNode?.id) touchedNodeIds.add(triggerNode.id);

  for (let hop = 0; hop < 12 && currentNode; hop += 1) {
    if (currentNode.id) touchedNodeIds.add(currentNode.id);
    if (currentNode.type === "message") {
      if (!primaryMessageNode || (currentNode.messageMode && currentNode.messageMode !== "text") || (currentNode.buttons || []).length > 0) {
        primaryMessageNode = currentNode;
      }
      const msgText = substituteFlowPlaceholders(
        String(currentNode.description || currentNode.title || "").trim(),
        flowCtx,
        { contactName: customerName, contactPhone: phone, inboundMessage: flowCtx.message || flowCtx.orderNumber || "" },
      );
      const nextButtons = extractFlowButtonOptions(currentNode, msgText, buttonOptions);
      buttonOptions.splice(0, buttonOptions.length, ...nextButtons);
      if (currentNode.mediaType && currentNode.mediaUrl) {
        try {
          const mediaUrl = new URL(currentNode.mediaUrl);
          if (mediaUrl.protocol === "https:" || mediaUrl.protocol === "http:") {
            flowMedia = { type: currentNode.mediaType, url: mediaUrl.toString() };
          }
        } catch {
          /* ignore */
        }
      }
      if (msgText) replySegments.push(msgText);
      const upcoming = nextFlowNodeAfter(nodes, edges, currentNode.id);
      if (isFlowChoiceMessage(currentNode, buttonOptions.length) &&
        !(upcoming?.type === "condition" && !isNonWaitingConditionNode(upcoming))) {
        awaitingNextReplyNodeId = currentNode.id || "";
        break;
      }
      if (upcoming && (upcoming.type === "form" || upcoming.type === "delay" || (upcoming.type === "condition" && !isNonWaitingConditionNode(upcoming)))) {
        awaitingNextReplyNodeId = upcoming.id || "";
        if (upcoming.type === "delay") {
          scheduledResumeAt = new Date(Date.now() + computeDelayMs(upcoming).ms);
          scheduledCancelOnReply = upcoming.cancelOnReply !== false;
        }
        break;
      }
      currentNode = upcoming;
    } else if (currentNode.type === "delay") {
      awaitingNextReplyNodeId = currentNode.id || "";
      scheduledResumeAt = new Date(Date.now() + computeDelayMs(currentNode).ms);
      scheduledCancelOnReply = currentNode.cancelOnReply !== false;
      break;
    } else if (currentNode.type === "api_request" || (currentNode.type === "action" && currentNode.actionKind === "api_request")) {
      await executeTwoWayApiNode(currentNode, flowCtx, {
        contactName: customerName,
        contactPhone: phone,
        inboundText: flowCtx.message || flowCtx.orderNumber || "",
      }).catch(() => {
        flowCtx._lastApiOk = "false";
      });
      currentNode = nextFlowNodeAfter(nodes, edges, currentNode.id);
    } else if (currentNode.type === "form") {
      replySegments.push(`📝 ${currentNode.title || "Quick Details"}:\n${currentNode.description || "Please reply to continue."}`);
      awaitingNextReplyNodeId = currentNode.id || "";
      break;
    } else if (currentNode.type === "condition") {
      if (isNonWaitingConditionNode(currentNode)) {
        const resolved = resolveNonWaitingConditionTarget(currentNode, nodes, edges, flowCtx);
        currentNode = resolved.targetNode;
        continue;
      }
      awaitingNextReplyNodeId = currentNode.id || "";
      break;
    } else {
      const actionResult = await executeFlowActionStep({
        ownerId: flow.ownerId,
        flowId: String(flow._id),
        flowName: flow.name,
        ecommerceStoreProvider: flow.ecommerceStoreProvider || undefined,
        currentNode,
        hasNextNode: Boolean(nextFlowNodeAfter(nodes, edges, currentNode.id)),
        flowCtx,
        replySegments,
        contactPhone: phone,
        contactName: customerName,
        inboundText: flowCtx.message || flowCtx.orderNumber || "",
        conversationId: String(conversation._id),
      });
      if (actionResult.switchToHuman) switchToHuman = true;
      currentNode = nextFlowNodeAfter(nodes, edges, currentNode.id);
    }
  }

  const finalMessage = substituteFlowPlaceholders(
    replySegments.join("\n\n").trim() || `Hello ${customerName}! Here is an update from ${flow.name}.`,
    flowCtx,
    { contactName: customerName, contactPhone: phone, inboundMessage: flowCtx.message || flowCtx.orderNumber || "" },
  );

  const builtMsg = buildWhatsAppSendOptionsForMessage({
    bodyText: finalMessage,
    primaryMessageNode,
    buttonOptions,
    flowCtx,
    contactName: customerName,
    contactPhone: phone,
    inboundText: flowCtx.message || flowCtx.orderNumber || "",
  });
  const sendOptions = builtMsg.sendOptions;

  if (flowMedia && sendOptions.type !== "template") {
    const mediaOpts: Parameters<typeof sendWhatsAppMessage>[3] =
      flowMedia.type === "image" ? { type: "image", image: { link: flowMedia.url } } : { type: "document", document: { link: flowMedia.url } };
    await sendWhatsAppMessage(connectedWaba.phoneNumberId, connectedWaba.accessToken, phone, mediaOpts).catch(() => undefined);
  }

  const sendResult = await sendWhatsAppMessage(
    connectedWaba.phoneNumberId,
    connectedWaba.accessToken,
    phone,
    sendOptions,
  );

  await WhatsAppMessageModel.create({
    ownerId: flow.ownerId,
    conversationId: conversation._id,
    direction: "outbound",
    senderPhone: "Vozon Flow Automation",
    recipientPhone: phone,
    type: sendOptions.type === "interactive" ? "interactive" : sendOptions.type === "template" ? "template" : "text",
    content: finalMessage,
    status: "delivered",
    metaMessageId: sendResult.messageId,
  });

  conversation.activeFlowId = awaitingNextReplyNodeId ? String(flow._id) : "";
  conversation.activeFlowNodeId = awaitingNextReplyNodeId;
  conversation.activeFlowContext = awaitingNextReplyNodeId ? flowCtx : {};
  conversation.flowResumeAt = scheduledResumeAt;
  conversation.flowWaitCancelOnReply = scheduledCancelOnReply;
  if (switchToHuman) conversation.mode = "human";
  else if (params.resetConversationMode) conversation.mode = "ai";
  conversation.lastMessageText = finalMessage;
  conversation.lastMessageTimestamp = new Date();
  await conversation.save();

  flow.executionCount = (flow.executionCount || 0) + 1;
  await flow.save();

  if (touchedNodeIds.size > 0) {
    const incStats: Record<string, number> = {};
    for (const nid of touchedNodeIds) {
      incStats[`nodeStats.${nid}.entered`] = 1;
      if (nid !== awaitingNextReplyNodeId) incStats[`nodeStats.${nid}.completed`] = 1;
    }
    void WhatsAppFlowModel.updateOne({ _id: flow._id }, { $inc: incStats }).catch(() => undefined);
  }

  return {
    dispatched: true,
    recipientPhone: phone,
    flowName: flow.name,
    messageId: sendResult.messageId,
    awaitingNodeId: awaitingNextReplyNodeId,
  };
}

let flowDelayWorkerRunning = false;

export async function processDueWhatsAppFlowDelays(limit = 50): Promise<{ processed: number }> {
  if (flowDelayWorkerRunning) return { processed: 0 };
  flowDelayWorkerRunning = true;
  let processed = 0;
  try {
    const now = new Date();
    for (let i = 0; i < limit; i += 1) {
      const conversation = await WhatsAppConversationModel.findOneAndUpdate(
        {
          activeFlowId: { $ne: "" },
          activeFlowNodeId: { $ne: "" },
          flowResumeAt: { $lte: now, $ne: null },
        },
        { $set: { flowResumeAt: null } },
        { new: true },
      );
      if (!conversation) break;

      try {
        const flow = await WhatsAppFlowModel.findOne({
          _id: conversation.activeFlowId,
          ownerId: conversation.ownerId,
          status: "active",
        });
        if (!flow) {
          conversation.activeFlowId = "";
          conversation.activeFlowNodeId = "";
          conversation.activeFlowContext = {};
          await conversation.save();
          continue;
        }

        const waba = await getConnectedWhatsAppForOrg(
          flow.ownerId,
          conversation.recipientPhoneNumberId || flow.phoneNumberId || undefined,
        );
        if (!waba) continue;

        const nodes = (Array.isArray(flow.nodes) ? flow.nodes : []) as WhatsAppFlowNodeData[];
        const edges = (Array.isArray(flow.edges) ? flow.edges : []) as WhatsAppFlowEdgeData[];
        const flowCtx: Record<string, string> = {
          ...((conversation.activeFlowContext as Record<string, string> | undefined) || {}),
        };
        const delayNode = nodes.find((n) => n.id === conversation.activeFlowNodeId);
        let currentNode = delayNode ? nextFlowNodeAfter(nodes, edges, delayNode.id, "timeout") : undefined;

        const replySegments: string[] = [];
        const buttonOptions: Array<{ id: string; title: string }> = [];
        let primaryMessageNode: WhatsAppFlowNodeData | undefined;
        let awaitingNextReplyNodeId = "";
        let scheduledResumeAt: Date | null = null;
        let scheduledCancelOnReply = true;
        let switchToHuman = false;
        const contactName = conversation.contactName || "Customer";
        const phone = conversation.contactPhone;
        const touchedNodeIds = new Set<string>();
        if (delayNode?.id) touchedNodeIds.add(delayNode.id);

        for (let hop = 0; hop < 12 && currentNode; hop += 1) {
          if (currentNode.id) touchedNodeIds.add(currentNode.id);
          if (currentNode.type === "message") {
            if (!primaryMessageNode || (currentNode.messageMode && currentNode.messageMode !== "text") || (currentNode.buttons || []).length > 0) {
              primaryMessageNode = currentNode;
            }
            const msgText = substituteFlowPlaceholders(
              String(currentNode.description || currentNode.title || "").trim(),
              flowCtx,
              { contactName, contactPhone: phone, inboundMessage: "" },
            );
            const extractedButtons = extractFlowButtonOptions(currentNode, msgText, buttonOptions);
            buttonOptions.splice(0, buttonOptions.length, ...extractedButtons);
            if (msgText) replySegments.push(msgText);
            const upcoming = nextFlowNodeAfter(nodes, edges, currentNode.id);
            if (upcoming && (upcoming.type === "form" || upcoming.type === "delay" || (upcoming.type === "condition" && !isNonWaitingConditionNode(upcoming)))) {
              awaitingNextReplyNodeId = upcoming.id || "";
              if (upcoming.type === "delay") {
                scheduledResumeAt = new Date(Date.now() + computeDelayMs(upcoming).ms);
                scheduledCancelOnReply = upcoming.cancelOnReply !== false;
              }
              break;
            }
            currentNode = upcoming;
          } else if (currentNode.type === "delay") {
            awaitingNextReplyNodeId = currentNode.id || "";
            scheduledResumeAt = new Date(Date.now() + computeDelayMs(currentNode).ms);
            scheduledCancelOnReply = currentNode.cancelOnReply !== false;
            break;
          } else if (currentNode.type === "api_request" || (currentNode.type === "action" && currentNode.actionKind === "api_request")) {
            await executeTwoWayApiNode(currentNode, flowCtx, { contactName, contactPhone: phone, inboundText: "" }).catch(() => {
              flowCtx._lastApiOk = "false";
            });
            currentNode = nextFlowNodeAfter(nodes, edges, currentNode.id);
          } else if (currentNode.type === "form") {
            replySegments.push(`📝 ${currentNode.title || "Quick Details"}:\n${currentNode.description || "Please reply to continue."}`);
            awaitingNextReplyNodeId = currentNode.id || "";
            break;
          } else if (currentNode.type === "condition" && isNonWaitingConditionNode(currentNode)) {
            const resolved = resolveNonWaitingConditionTarget(currentNode, nodes, edges, flowCtx);
            currentNode = resolved.targetNode;
            continue;
          } else {
            const actionResult = await executeFlowActionStep({
              ownerId: flow.ownerId,
              flowId: String(flow._id),
              flowName: flow.name,
              ecommerceStoreProvider: flow.ecommerceStoreProvider || undefined,
              currentNode,
              hasNextNode: Boolean(nextFlowNodeAfter(nodes, edges, currentNode.id)),
              flowCtx,
              replySegments,
              contactPhone: phone,
              contactName,
              inboundText: "",
              conversationId: String(conversation._id),
            });
            if (actionResult.switchToHuman) switchToHuman = true;
            currentNode = nextFlowNodeAfter(nodes, edges, currentNode.id);
          }
        }

        if (replySegments.length > 0) {
          const finalMsg = substituteFlowPlaceholders(replySegments.join("\n\n").trim(), flowCtx, {
            contactName,
            contactPhone: phone,
            inboundMessage: "",
          });
          const built = buildWhatsAppSendOptionsForMessage({
            bodyText: finalMsg,
            primaryMessageNode,
            buttonOptions,
            flowCtx,
            contactName,
            contactPhone: phone,
            inboundText: "",
          });
          const sent = await sendWhatsAppMessage(waba.phoneNumberId, waba.accessToken, phone, built.sendOptions);
          await WhatsAppMessageModel.create({
            ownerId: flow.ownerId,
            conversationId: conversation._id,
            direction: "outbound",
            senderPhone: "Vozon Flow Automation",
            recipientPhone: phone,
            type: built.sendOptions.type === "interactive" ? "interactive" : built.sendOptions.type === "template" ? "template" : "text",
            content: finalMsg,
            status: "delivered",
            metaMessageId: sent.messageId,
          });
          conversation.lastMessageText = finalMsg;
          conversation.lastMessageTimestamp = new Date();
        }

        conversation.activeFlowId = awaitingNextReplyNodeId ? String(flow._id) : "";
        conversation.activeFlowNodeId = awaitingNextReplyNodeId;
        conversation.activeFlowContext = awaitingNextReplyNodeId ? flowCtx : {};
        conversation.flowResumeAt = scheduledResumeAt;
        conversation.flowWaitCancelOnReply = scheduledCancelOnReply;
        if (switchToHuman) conversation.mode = "human";
        await conversation.save();
        if (touchedNodeIds.size > 0) {
          const incStats: Record<string, number> = {};
          for (const nid of touchedNodeIds) {
            incStats[`nodeStats.${nid}.entered`] = 1;
            if (nid !== awaitingNextReplyNodeId) incStats[`nodeStats.${nid}.completed`] = 1;
          }
          void WhatsAppFlowModel.updateOne({ _id: flow._id }, { $inc: incStats }).catch(() => undefined);
        }
        processed += 1;
      } catch (err) {
        console.warn("[WhatsApp Flow Delay] Resume error:", err instanceof Error ? err.message : err);
      }
    }
    const remRes = await processDueWhatsAppAppointmentReminders(limit).catch(() => ({ processed: 0 }));
    processed += remRes.processed;
  } finally {
    flowDelayWorkerRunning = false;
  }
  return { processed };
}

let appointmentReminderWorkerRunning = false;

export async function processDueWhatsAppAppointmentReminders(limit = 50): Promise<{ processed: number }> {
  if (appointmentReminderWorkerRunning) return { processed: 0 };
  appointmentReminderWorkerRunning = true;
  let processed = 0;
  try {
    const now = new Date();
    for (let i = 0; i < limit; i += 1) {
      const reminder = await WhatsAppAppointmentReminderModel.findOneAndUpdate(
        { status: "pending", remindAt: { $lte: now } },
        { $set: { status: "sending" } },
        { new: true },
      );
      if (!reminder) break;

      try {
        const waba = await getConnectedWhatsAppForOrg(
          reminder.ownerId,
          reminder.phoneNumberId || undefined,
        );
        if (!waba?.accessToken || !waba?.phoneNumberId) {
          await WhatsAppAppointmentReminderModel.updateOne(
            { _id: reminder._id },
            { $set: { status: "failed", errorMessage: "WhatsApp connection unavailable." } },
          );
          continue;
        }

        const tplName = String(reminder.templateName || "").trim();
        const tplVars = Array.isArray(reminder.templateVariables)
          ? reminder.templateVariables.map((v) => String(v || "").trim()).filter(Boolean)
          : [];
        const sendOptions: Parameters<typeof sendWhatsAppMessage>[3] = tplName
          ? {
              type: "template",
              template: {
                name: tplName,
                language: { code: String(reminder.templateLanguage || "en_US").trim() || "en_US" },
                ...(tplVars.length > 0
                  ? {
                      components: [
                        {
                          type: "body",
                          parameters: tplVars.map((text) => ({ type: "text", text })),
                        },
                      ],
                    }
                  : {}),
              },
            }
          : {
              type: "text",
              text:
                String(reminder.fallbackText || "").trim() ||
                `Reminder: Your appointment is scheduled at ${reminder.slotLabel || "your booked time"}. Please be on time.`,
            };

        const sendRes = await sendWhatsAppMessage(
          waba.phoneNumberId,
          waba.accessToken,
          reminder.contactPhone,
          sendOptions,
        );

        const logContent =
          String(reminder.fallbackText || "").trim() ||
          `Appointment reminder (${tplName || "text"}): ${reminder.slotLabel || ""}`.trim();

        await WhatsAppMessageModel.create({
          ownerId: reminder.ownerId,
          conversationId: reminder.conversationId,
          direction: "outbound",
          senderPhone: "Vozon Appointment Reminder",
          recipientPhone: reminder.contactPhone,
          type: tplName ? "template" : "text",
          content: logContent,
          status: "delivered",
          metaMessageId: sendRes.messageId,
        });

        if (reminder.conversationId) {
          await WhatsAppConversationModel.updateOne(
            { _id: reminder.conversationId },
            { $set: { lastMessageText: logContent, lastMessageTimestamp: new Date() } },
          );
        }

        await WhatsAppAppointmentReminderModel.updateOne(
          { _id: reminder._id },
          { $set: { status: "sent", sentAt: new Date(), errorMessage: "" } },
        );
        processed += 1;
      } catch (err) {
        await WhatsAppAppointmentReminderModel.updateOne(
          { _id: reminder._id },
          { $set: { status: "failed", errorMessage: err instanceof Error ? err.message : String(err) } },
        ).catch(() => undefined);
      }
    }
  } finally {
    appointmentReminderWorkerRunning = false;
  }
  return { processed };
}

let inactivityFollowUpWorkerRunning = false;

export async function processDueWhatsAppInactivityFollowUps(limit = 30): Promise<{ processed: number }> {
  if (inactivityFollowUpWorkerRunning) return { processed: 0 };
  inactivityFollowUpWorkerRunning = true;
  let processed = 0;
  try {
    const enabledAgents = await WhatsAppCustomAgentModel.find({
      status: "live",
      autoReply: true,
      "inactivityFollowUp.enabled": true,
    }).lean();
    if (enabledAgents.length === 0) return { processed: 0 };

    const nowMs = Date.now();
    const metaWindowStart = new Date(nowMs - 23 * 60 * 60_000);

    for (const agent of enabledAgents) {
      if (processed >= limit) break;
      const delayMinutes = Math.max(5, Math.min(1440, Number(agent.inactivityFollowUp?.delayMinutes || 30)));
      const cutoff = new Date(nowMs - delayMinutes * 60_000);
      const agentIdStr = String(agent._id);

      const agentFilter: Record<string, unknown> = agent.isDefault
        ? { $or: [{ assignedAgentId: agentIdStr }, { assignedAgentId: "" }, { assignedAgentId: { $exists: false } }] }
        : { assignedAgentId: agentIdStr };

      const candidates = await WhatsAppConversationModel.find({
        ownerId: agent.ownerId,
        mode: "ai",
        status: "open",
        inactivityFollowUpSentAt: null,
        lastMessageTimestamp: { $lte: cutoff, $gte: metaWindowStart },
        ...agentFilter,
      })
        .sort({ lastMessageTimestamp: 1 })
        .limit(Math.max(1, limit - processed));

      for (const conv of candidates) {
        if (processed >= limit) break;
        const latestMsg = await WhatsAppMessageModel.findOne({
          ownerId: agent.ownerId,
          conversationId: conv._id,
        })
          .sort({ createdAt: -1 })
          .select("direction createdAt")
          .lean();

        // Only follow up if the AI sent the last message and the customer went quiet.
        if (!latestMsg || latestMsg.direction !== "outbound") continue;
        if (new Date(latestMsg.createdAt).getTime() > cutoff.getTime()) continue;

        const claimed = await WhatsAppConversationModel.findOneAndUpdate(
          { _id: conv._id, inactivityFollowUpSentAt: null, mode: "ai", status: "open" },
          { $set: { inactivityFollowUpSentAt: new Date() } },
          { new: true },
        );
        if (!claimed) continue;

        try {
          const waba = await getConnectedWhatsAppForOrg(
            agent.ownerId,
            claimed.recipientPhoneNumberId || agent.phoneNumberId || undefined,
          );
          if (!waba?.accessToken || !waba?.phoneNumberId) continue;

          const customFollowUpGuidance = String(agent.inactivityFollowUp?.prompt || "").trim();
          const followUpInstruction = [
            "[SYSTEM FOLLOW-UP TASK]: The customer asked about our product/pricing/details earlier and stopped responding.",
            "Send ONLY ONE polite, warm, engaging follow-up message in the customer's same language to encourage them to continue without sounding pushy.",
            "IMPORTANT: If the customer already confirmed an order (ORDER_CONFIRMED) or only had a completed support/post-order query, reply with exact token SKIP_FOLLOWUP.",
            customFollowUpGuidance ? `Additional guidance: ${customFollowUpGuidance}` : "",
          ]
            .filter(Boolean)
            .join(" ");

          const followUpText = (
            await generateWhatsAppAiReply({
              ownerId: agent.ownerId,
              conversationId: String(claimed._id),
              contactName: claimed.contactName || "Customer",
              userMessage: followUpInstruction,
              voiceAgentId: agent.voiceAgentId,
              customAgentName: agent.name,
              customAgentRole: agent.role,
              systemPrompt: agent.systemPrompt,
              knowledgeText: agent.knowledgeText,
              language: agent.language,
              tone: agent.tone,
              allowCallback: agent.allowCallback,
            })
          ).trim();

          if (!followUpText || followUpText.includes("SKIP_FOLLOWUP")) continue;

          const sendResult = await sendWhatsAppMessage(
            waba.phoneNumberId,
            waba.accessToken,
            claimed.contactPhone,
            { type: "text", text: followUpText },
          );
          await WhatsAppMessageModel.create({
            ownerId: agent.ownerId,
            conversationId: claimed._id,
            direction: "outbound",
            senderPhone: agent.name || "Vozon AI Assistant",
            recipientPhone: claimed.contactPhone,
            type: "text",
            content: followUpText,
            status: "delivered",
            metaMessageId: sendResult.messageId,
          });
          claimed.lastMessageText = followUpText;
          claimed.lastMessageTimestamp = new Date();
          await claimed.save();
          processed += 1;
        } catch (err) {
          console.warn("[WhatsApp Inactivity Follow-up] Error:", err instanceof Error ? err.message : err);
        }
      }
    }
  } finally {
    inactivityFollowUpWorkerRunning = false;
  }
  return { processed };
}
