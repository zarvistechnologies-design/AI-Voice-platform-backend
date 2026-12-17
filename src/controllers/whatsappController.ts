import { randomBytes } from "node:crypto";
import type { Request, Response } from "express";
import { recordAutomationWhatsAppStatuses, verifyWhatsAppSignature } from "../services/automationWhatsAppStatusService.js";
import { processWhatsAppInboundWebhook } from "../services/whatsappWebhookService.js";

import type { AuthenticatedRequest } from "../middleware/auth.js";
import { ProviderIntegrationModel } from "../models/ProviderIntegration.js";
import { HttpError } from "../utils/httpError.js";
import { decryptSecret, encryptSecret } from "../utils/secretCrypto.js";
import { invalidateDashboardCache } from "../services/dashboardCacheService.js";
import { env } from "../config/env.js";
import {
  DEFAULT_CUSTOM_WHATSAPP_PAYLOAD,
  isCustomWhatsAppApiMetadata,
  renderCustomWhatsAppPayload,
  sendCustomWhatsAppMessage,
  validateCustomWhatsAppUrl,
  type CustomWhatsAppAuthType,
} from "../services/customWhatsAppApiService.js";
import {
  exchangeEmbeddedSignupCode,
  getBusinessPortfolios,
  getWabaIdsFromToken,
  getWabaPhoneNumbers,
  getWhatsAppAppWebhookSubscriptionStatus,
  getWhatsAppPhoneDetails,
  registerPhoneNumber,
  sendWhatsAppMessage,
  subscribeWabaApp,
  triggerCoexistenceSync,
} from "../services/whatsappService.js";

function orgId(request: AuthenticatedRequest): string {
  if (!request.organization) throw new HttpError(401, "Authentication required.");
  return request.organization.id;
}

const wabaWebhookSubscriptionCache = new Map<string, { checkedAt: number; subscribed: boolean }>();

async function ensureWabaWebhookSubscription(wabaId: string, encryptedToken: string, forceRefresh = false) {
  const normalizedWabaId = wabaId.trim();
  if (!normalizedWabaId || !encryptedToken) return false;
  const cached = wabaWebhookSubscriptionCache.get(normalizedWabaId);
  if (!forceRefresh && cached && Date.now() - cached.checkedAt < 60_000) return cached.subscribed;

  let subscribed = false;
  try {
    subscribed = await subscribeWabaApp(normalizedWabaId, decryptSecret(encryptedToken));
  } catch (error) {
    console.warn("Could not subscribe WhatsApp webhook to WABA:", error instanceof Error ? error.message : error);
  }
  wabaWebhookSubscriptionCache.set(normalizedWabaId, { checkedAt: Date.now(), subscribed });
  return subscribed;
}

let providerIndexesChecked = false;
async function ensureMultiWhatsAppAccountIndex() {
  if (providerIndexesChecked) return;
  try {
    const indexes = await ProviderIntegrationModel.collection.indexes();
    const staleUnique = indexes.find((idx) => idx.name === "ownerId_1_provider_1" && idx.unique);
    if (staleUnique) {
      await ProviderIntegrationModel.collection.dropIndex("ownerId_1_provider_1");
    }
    providerIndexesChecked = true;
  } catch (err) {
    console.warn("Could not check providerintegrations indexes:", err instanceof Error ? err.message : err);
  }
}

/**
 * Handles the Embedded Signup callback from the frontend popup.
 * Exchanges the code, registers the phone, subscribes the webhook, and stores the credentials.
 */
export async function handleEmbeddedSignup(request: AuthenticatedRequest, response: Response) {
  const ownerId = orgId(request);
  await ensureMultiWhatsAppAccountIndex();
  const {
    code,
    wabaId,
    phoneNumberId,
    businessId,
    accessToken: directAccessToken,
    pin,
    label,
    setAsPrimary,
    isCoexistence,
    signupEvent,
  } = request.body as {
    code?: string;
    wabaId?: string;
    phoneNumberId?: string;
    businessId?: string;
    accessToken?: string;
    pin?: string;
    label?: string;
    setAsPrimary?: boolean;
    isCoexistence?: boolean;
    signupEvent?: string;
  };
  const coexistence = Boolean(isCoexistence || signupEvent === "FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING");

  let accessToken = directAccessToken?.trim();
  if (!accessToken) {
    if (!code?.trim()) {
      throw new HttpError(400, "Authorization code or access token is required.");
    }
    // Exchange OAuth code for permanent access token
    accessToken = await exchangeEmbeddedSignupCode(code.trim());
  }

  // Resolve the business portfolio selected in Embedded Signup. This is a
  // business_management API call; keep WhatsApp onboarding available if the
  // permission has not yet been granted to this app.
  let businessPortfolio: { id: string; name: string } | undefined;
  try {
    const portfolios = await getBusinessPortfolios(accessToken);
    const selectedBusinessId = businessId?.trim();
    if (selectedBusinessId) {
      businessPortfolio = portfolios.find((portfolio) => portfolio.id === selectedBusinessId);
    } else if (portfolios.length === 1) {
      businessPortfolio = portfolios[0];
    }
  } catch (err) {
    console.warn(
      "Could not verify the selected Meta business portfolio; continuing WhatsApp setup:",
      err instanceof Error ? err.message : err,
    );
  }

  let finalWabaId = wabaId?.trim();
  let finalPhoneNumberId = phoneNumberId?.trim();
  const isOAuthEmbeddedSignup = Boolean(code?.trim());
  const discoverAllOnToken = Boolean(
    isOAuthEmbeddedSignup
    || !finalPhoneNumberId
    || (request.body as { syncAllWabas?: boolean }).syncAllWabas,
  );

  // Discover all WABAs authorized on this token (supports multi-WABA / Partner sharing)
  const discoveredWabas = discoverAllOnToken || !finalWabaId
    ? await getWabaIdsFromToken(accessToken)
    : [];
  if (!finalWabaId && discoveredWabas.length > 0) {
    finalWabaId = discoveredWabas[0];
  }

  // Discover all phone numbers on the primary WABA
  let wabaPhoneNumbers: Array<{ id: string; display_phone_number?: string; verified_name?: string; quality_rating?: string; code_verification_status?: string }> = [];
  if (finalWabaId) {
    try {
      wabaPhoneNumbers = await getWabaPhoneNumbers(finalWabaId, accessToken);
    } catch {
      wabaPhoneNumbers = [];
    }
  }

  // If Phone Number ID wasn't captured from popup postMessage, pick the first discovered number from the WABA
  if (!finalPhoneNumberId && wabaPhoneNumbers.length > 0) {
    finalPhoneNumberId = wabaPhoneNumbers[0].id;
  }

  if (!finalWabaId) {
    throw new HttpError(
      400,
      "WhatsApp Business Account ID (wabaId) could not be detected. Please try the signup popup again or enter credentials manually.",
    );
  }
  if (!finalPhoneNumberId) {
    throw new HttpError(
      400,
      "WhatsApp Phone Number ID could not be detected for this account. Please ensure a phone number is added in Meta Business Manager or enter credentials manually.",
    );
  }

  // 2. Fetch phone details (display number, verified name)
  let phoneDetails = {
    displayPhoneNumber: "",
    verifiedName: "",
    codeVerificationStatus: "VERIFIED",
    qualityRating: "UNKNOWN",
  };
  try {
    phoneDetails = await getWhatsAppPhoneDetails(finalPhoneNumberId, accessToken);
  } catch (err) {
    // Non-fatal: if fields aren't immediately populated by Meta, continue registration
    console.warn("Could not immediately fetch phone details from Meta:", err);
  }

  // 3. Register phone number on Cloud API (skipped for Coexistence — Meta manages registration on the WhatsApp Business app)
  if (!coexistence) {
    try {
      await registerPhoneNumber(finalPhoneNumberId, accessToken, pin?.trim() || "123456");
    } catch (err) {
      console.warn("Phone registration call returned error, proceeding with subscription:", err);
    }
  }

  // 4. Subscribe webhook to the WABA so inbound messages & coexistence echoes reach Vozon
  try {
    await subscribeWabaApp(finalWabaId, accessToken);
  } catch (err) {
    console.warn("Webhook subscription returned warning:", err);
  }

  // 4b. For Coexistence onboarding, trigger one-time contacts & 180-day history sync (best-effort within 24h window)
  let coexistenceSync: { contactsSyncRequested: boolean; historySyncRequested: boolean; errors: string[] } | undefined;
  if (coexistence) {
    try {
      coexistenceSync = await triggerCoexistenceSync(finalPhoneNumberId, accessToken);
    } catch (err) {
      console.warn("Coexistence smb_app_data sync call returned warning:", err);
    }
  }

  // 5. Store in database encrypted with AES-256 (supports multiple WhatsApp numbers per workspace)
  const existingAccounts = await ProviderIntegrationModel.find({
    ownerId,
    provider: "whatsapp",
    status: "connected",
  });

  const isFirstAccount = existingAccounts.length === 0;
  const shouldBePrimary = Boolean(setAsPrimary || isFirstAccount);

  if (shouldBePrimary && existingAccounts.length > 0) {
    await ProviderIntegrationModel.updateMany(
      { ownerId, provider: "whatsapp" },
      { $set: { "metadata.isPrimary": false } },
    );
  }

  const existingMatch = existingAccounts.find((acc) => acc.accountId === finalPhoneNumberId);
  const existingLabel = (existingMatch?.metadata as Record<string, unknown> | undefined)?.label as string | undefined;

  const existingMeta = (existingMatch?.metadata as Record<string, unknown> | undefined) ?? {};
  const secretEncrypted = encryptSecret(accessToken);
  const integrationMetadata: Record<string, unknown> = {
    wabaId: finalWabaId,
    phoneNumberId: finalPhoneNumberId,
    displayPhoneNumber: phoneDetails.displayPhoneNumber || finalPhoneNumberId,
    verifiedName: phoneDetails.verifiedName,
    qualityRating: phoneDetails.qualityRating,
    codeVerificationStatus: phoneDetails.codeVerificationStatus,
    label: label?.trim() || existingLabel || (isFirstAccount ? "Primary Line" : `Line ${existingAccounts.length + 1}`),
    isPrimary: shouldBePrimary || Boolean(existingMeta.isPrimary),
    coexistence: coexistence || Boolean(existingMeta.coexistence),
    ...(coexistenceSync ? { coexistenceSyncRequestedAt: new Date().toISOString() } : {}),
  };
  if (businessPortfolio) {
    integrationMetadata.businessId = businessPortfolio.id;
    integrationMetadata.businessName = businessPortfolio.name;
  }

  // Upsert by { ownerId, provider: "whatsapp", accountId: finalPhoneNumberId } so additional numbers don't overwrite existing ones
  await ProviderIntegrationModel.findOneAndUpdate(
    { ownerId, provider: "whatsapp", accountId: finalPhoneNumberId },
    {
      $set: {
        accountId: finalPhoneNumberId,
        secretEncrypted,
        status: "connected",
        lastVerifiedAt: new Date(),
        metadata: integrationMetadata,
      },
    },
    { upsert: true, new: true },
  );

  // Sync any extra phone numbers on the same WABA as well as any additional WABAs shared with this token
  let linkedExtraCount = 0;
  if (discoverAllOnToken) {
    const extraResult = await syncAdditionalWabasAndPhones({
      ownerId,
      accessToken,
      secretEncrypted,
      primaryPhoneNumberId: finalPhoneNumberId,
      primaryWabaId: finalWabaId,
      primaryWabaPhones: wabaPhoneNumbers,
      discoveredWabas,
      existingCount: existingAccounts.length,
      fallbackVerifiedName: phoneDetails.verifiedName,
      businessPortfolio,
    });
    linkedExtraCount = extraResult.addedCount;
  }

  await invalidateDashboardCache(ownerId);

  const totalConnectedNow = 1 + linkedExtraCount;
  response.status(200).json({
    ok: true,
    message: coexistence
      ? "WhatsApp Business App Coexistence connected successfully."
      : linkedExtraCount > 0
        ? `Connected ${totalConnectedNow} WhatsApp Business lines successfully.`
        : "WhatsApp Business number connected successfully.",
    linkedExtraCount,
    phoneDetails: {
      wabaId: finalWabaId,
      phoneNumberId: finalPhoneNumberId,
      displayPhoneNumber: phoneDetails.displayPhoneNumber,
      verifiedName: phoneDetails.verifiedName,
      label: integrationMetadata.label,
      isPrimary: integrationMetadata.isPrimary,
      coexistence: integrationMetadata.coexistence,
    },
    ...(coexistenceSync ? { coexistenceSync } : {}),
  });
}

async function syncAdditionalWabasAndPhones(input: {
  ownerId: string;
  accessToken: string;
  secretEncrypted: string;
  primaryPhoneNumberId?: string;
  primaryWabaId?: string;
  primaryWabaPhones?: Array<{ id: string; display_phone_number?: string; verified_name?: string; quality_rating?: string; code_verification_status?: string }>;
  discoveredWabas: string[];
  existingCount: number;
  fallbackVerifiedName?: string;
  businessPortfolio?: { id: string; name: string };
  markFirstPrimary?: boolean;
}): Promise<{ syncedCount: number; addedCount: number; wabaIds: string[] }> {
  const existingDocs = await ProviderIntegrationModel.find({
    ownerId: input.ownerId,
    provider: "whatsapp",
    status: "connected",
  });
  const existingById = new Map(existingDocs.map((doc) => [doc.accountId, doc]));
  let hasAnyPrimary = existingDocs.some((doc) => Boolean((doc.metadata as Record<string, unknown> | undefined)?.isPrimary));

  const orderedWabas = [...new Set([
    ...(input.primaryWabaId ? [input.primaryWabaId] : []),
    ...input.discoveredWabas,
  ])].filter(Boolean);

  let syncedCount = 0;
  let addedCount = 0;

  for (const wId of orderedWabas) {
    if (wId !== input.primaryWabaId) {
      await subscribeWabaApp(wId, input.accessToken).catch((err) => {
        console.warn(`Webhook subscription warning for WABA ${wId}:`, err);
      });
    }

    const phones = wId === input.primaryWabaId && input.primaryWabaPhones
      ? input.primaryWabaPhones
      : await getWabaPhoneNumbers(wId, input.accessToken);

    for (const phone of phones) {
      if (!phone?.id || phone.id === input.primaryPhoneNumberId) continue;
      const prev = existingById.get(phone.id);
      const prevMeta = ((prev?.metadata ?? {}) as Record<string, unknown>);
      const shouldSetPrimary = Boolean(input.markFirstPrimary && !hasAnyPrimary && !prev);
      if (shouldSetPrimary) hasAnyPrimary = true;

      const label = String(
        prevMeta.label
        || phone.verified_name
        || phone.display_phone_number
        || `Line ${existingById.size + addedCount + 1}`,
      );

      await ProviderIntegrationModel.findOneAndUpdate(
        { ownerId: input.ownerId, provider: "whatsapp", accountId: phone.id },
        {
          $set: {
            accountId: phone.id,
            secretEncrypted: input.secretEncrypted,
            status: "connected",
            lastVerifiedAt: new Date(),
            metadata: {
              ...prevMeta,
              wabaId: wId,
              phoneNumberId: phone.id,
              displayPhoneNumber: phone.display_phone_number || String(prevMeta.displayPhoneNumber || phone.id),
              verifiedName: phone.verified_name || String(prevMeta.verifiedName || input.fallbackVerifiedName || "WhatsApp Business"),
              qualityRating: phone.quality_rating || String(prevMeta.qualityRating || "GREEN"),
              codeVerificationStatus: phone.code_verification_status || String(prevMeta.codeVerificationStatus || "VERIFIED"),
              label,
              isPrimary: Boolean(prevMeta.isPrimary || shouldSetPrimary),
              ...(input.businessPortfolio ? { businessId: input.businessPortfolio.id, businessName: input.businessPortfolio.name } : {}),
            },
          },
        },
        { upsert: true, new: true },
      );

      syncedCount += 1;
      if (!prev) {
        addedCount += 1;
      }
    }
  }

  return { syncedCount, addedCount, wabaIds: orderedWabas };
}

/**
 * Discovers and imports all WABAs and phone numbers authorized on either a provided
 * Meta Partner/System User token or the workspace's existing connected Meta tokens.
 */
export async function syncWhatsAppAccounts(request: AuthenticatedRequest, response: Response) {
  const ownerId = orgId(request);
  await ensureMultiWhatsAppAccountIndex();
  const body = (request.body || {}) as { accessToken?: string; wabaIds?: string[] | string };
  const explicitToken = typeof body.accessToken === "string" ? body.accessToken.trim() : "";

  const explicitWabaIds = Array.isArray(body.wabaIds)
    ? body.wabaIds.map((id) => String(id).trim()).filter((id) => /^\d{5,30}$/.test(id))
    : typeof body.wabaIds === "string"
      ? body.wabaIds.split(/[\s,;]+/).map((id) => id.trim()).filter((id) => /^\d{5,30}$/.test(id))
      : [];

  const tokenSources: Array<{ accessToken: string; secretEncrypted: string; knownWabas: string[] }> = [];

  if (explicitToken) {
    tokenSources.push({
      accessToken: explicitToken,
      secretEncrypted: encryptSecret(explicitToken),
      knownWabas: explicitWabaIds,
    });
  } else {
    const existing = await ProviderIntegrationModel.find({
      ownerId,
      provider: "whatsapp",
      status: "connected",
    }).select("+secretEncrypted");

    const byToken = new Map<string, { accessToken: string; secretEncrypted: string; knownWabas: Set<string> }>();
    for (const item of existing) {
      const meta = (item.metadata ?? {}) as Record<string, unknown>;
      if (isCustomWhatsAppApiMetadata(meta) || !item.secretEncrypted) continue;
      let decoded = "";
      try {
        decoded = decryptSecret(item.secretEncrypted);
      } catch {
        continue;
      }
      if (!decoded) continue;
      const entry = byToken.get(decoded) ?? {
        accessToken: decoded,
        secretEncrypted: item.secretEncrypted,
        knownWabas: new Set<string>(explicitWabaIds),
      };
      const wId = String(meta.wabaId || "").trim();
      if (/^\d{5,30}$/.test(wId)) entry.knownWabas.add(wId);
      byToken.set(decoded, entry);
    }

    for (const entry of byToken.values()) {
      tokenSources.push({
        accessToken: entry.accessToken,
        secretEncrypted: entry.secretEncrypted,
        knownWabas: [...entry.knownWabas],
      });
    }
  }

  if (tokenSources.length === 0) {
    throw new HttpError(
      400,
      "Connect a Meta WhatsApp account or provide a Meta System User Access Token to sync.",
    );
  }

  let totalSynced = 0;
  let totalAdded = 0;
  const allWabaIds = new Set<string>();

  for (const source of tokenSources) {
    const tokenWabas = await getWabaIdsFromToken(source.accessToken);
    const mergedWabas = [...new Set([...source.knownWabas, ...tokenWabas])];
    if (mergedWabas.length === 0) continue;

    let portfolio: { id: string; name: string } | undefined;
    try {
      const portfolios = await getBusinessPortfolios(source.accessToken);
      if (portfolios.length === 1) portfolio = portfolios[0];
    } catch {
      /* business_management scope optional */
    }

    const res = await syncAdditionalWabasAndPhones({
      ownerId,
      accessToken: source.accessToken,
      secretEncrypted: source.secretEncrypted,
      discoveredWabas: mergedWabas,
      existingCount: 0,
      businessPortfolio: portfolio,
      markFirstPrimary: true,
    });
    totalSynced += res.syncedCount;
    totalAdded += res.addedCount;
    for (const id of res.wabaIds) allWabaIds.add(id);
  }

  if (allWabaIds.size === 0) {
    throw new HttpError(
      400,
      "No WABAs were returned by this Meta token. Enter the WABA IDs shared in Meta Partner or add each line via '+ Add Number'.",
    );
  }

  await invalidateDashboardCache(ownerId);

  const message = totalAdded > 0
    ? `Synced ${allWabaIds.size} WABA(s) from Meta and added ${totalAdded} new WhatsApp number(s).`
    : `Checked ${allWabaIds.size} WABA(s) from Meta (${totalSynced} line(s) active). No new unlinked numbers were found on these token(s).`;

  response.status(200).json({
    ok: true,
    syncedCount: totalSynced,
    addedCount: totalAdded,
    discoveredWabaIds: [...allWabaIds],
    message,
  });
}

/**
 * Connects a Third-Party / Custom WhatsApp API provider (Wati, AiSensy, Interakt, DoubleTick, or any REST BSP).
 * Encrypts the provider API key with AES-256 and stores the endpoint & JSON payload template.
 */
export async function connectCustomWhatsAppApi(request: AuthenticatedRequest, response: Response) {
  const ownerId = orgId(request);
  await ensureMultiWhatsAppAccountIndex();
  const body = (request.body || {}) as {
    accountId?: string;
    providerName?: string;
    label?: string;
    displayPhoneNumber?: string;
    apiUrl?: string;
    httpMethod?: string;
    authType?: string;
    authHeaderName?: string;
    authQueryParam?: string;
    apiKey?: string;
    extraHeaders?: Record<string, string>;
    payloadTemplate?: string;
    defaultTemplateName?: string;
    defaultLanguage?: string;
    setAsPrimary?: boolean;
  };

  const providerName = (body.providerName || "").trim() || "Custom WhatsApp API";
  const apiUrl = validateCustomWhatsAppUrl(String(body.apiUrl || ""));
  const apiKey = String(body.apiKey || "").trim();
  const existingAccountId = String(body.accountId || "").trim();

  let existingDoc = null;
  if (existingAccountId) {
    existingDoc = await ProviderIntegrationModel.findOne({
      ownerId,
      provider: "whatsapp",
      accountId: existingAccountId,
    }).select("+secretEncrypted");
  }

  if (!apiKey && !existingDoc?.secretEncrypted) {
    throw new HttpError(400, "API Key / Bearer Token is required.");
  }

  const httpMethod: "POST" | "PUT" = String(body.httpMethod || "POST").toUpperCase() === "PUT" ? "PUT" : "POST";
  const authTypeRaw = String(body.authType || "bearer").trim().toLowerCase();
  const authType: CustomWhatsAppAuthType =
    authTypeRaw === "header" || authTypeRaw === "body" || authTypeRaw === "query"
      ? authTypeRaw
      : "bearer";
  const authHeaderName = String(
    body.authHeaderName || (authType === "header" ? "X-API-Key" : "Authorization"),
  ).trim().slice(0, 100);
  const authQueryParam = String(body.authQueryParam || "apiKey").trim().slice(0, 100);
  const payloadTemplate = String(body.payloadTemplate || DEFAULT_CUSTOM_WHATSAPP_PAYLOAD).trim();
  const defaultTemplateName = String(body.defaultTemplateName || "").trim().slice(0, 160);
  const defaultLanguage = String(body.defaultLanguage || "en").trim().slice(0, 20) || "en";

  const extraHeaders: Record<string, string> = {};
  if (body.extraHeaders && typeof body.extraHeaders === "object" && !Array.isArray(body.extraHeaders)) {
    for (const [k, v] of Object.entries(body.extraHeaders)) {
      const key = k.trim();
      if (!key || key.length > 100 || /[\r\n:]/.test(key)) continue;
      extraHeaders[key] = String(v ?? "").trim().slice(0, 1000);
    }
  }

  // Dry-run payload template rendering to catch invalid JSON syntax immediately
  renderCustomWhatsAppPayload(payloadTemplate, {
    to: "919876543210",
    toWithPlus: "+919876543210",
    templateName: defaultTemplateName || "sample_template",
    language: defaultLanguage,
    variables: ["Sample"],
    message: "Sample message",
    apiKey: "sample_key",
    displayPhoneNumber: (body.displayPhoneNumber || "").trim(),
  });

  const existingAccounts = await ProviderIntegrationModel.find({
    ownerId,
    provider: "whatsapp",
    status: "connected",
  });

  const finalAccountId = existingDoc?.accountId || `custom_api_${randomBytes(6).toString("hex")}`;
  const isFirstAccount = existingAccounts.length === 0;
  const existingMeta = (existingDoc?.metadata as Record<string, unknown> | undefined) ?? {};
  const shouldBePrimary = Boolean(body.setAsPrimary || isFirstAccount || existingMeta.isPrimary);

  if (body.setAsPrimary && existingAccounts.length > 0) {
    await ProviderIntegrationModel.updateMany(
      { ownerId, provider: "whatsapp" },
      { $set: { "metadata.isPrimary": false } },
    );
  }

  const displayPhone = (body.displayPhoneNumber || "").trim() || providerName;
  const label = (body.label || "").trim() || `${providerName} API`;
  const secretEncrypted = apiKey
    ? encryptSecret(apiKey)
    : existingDoc!.secretEncrypted;

  const integrationMetadata: Record<string, unknown> = {
    connectionType: "custom_api",
    providerName,
    apiUrl,
    httpMethod,
    authType,
    authHeaderName,
    authQueryParam,
    extraHeaders,
    payloadTemplate,
    defaultTemplateName,
    defaultLanguage,
    wabaId: "",
    phoneNumberId: finalAccountId,
    displayPhoneNumber: displayPhone,
    verifiedName: providerName,
    qualityRating: "CUSTOM_API",
    codeVerificationStatus: "CONNECTED",
    label,
    isPrimary: shouldBePrimary,
    coexistence: false,
  };

  await ProviderIntegrationModel.findOneAndUpdate(
    { ownerId, provider: "whatsapp", accountId: finalAccountId },
    {
      $set: {
        accountId: finalAccountId,
        secretEncrypted,
        status: "connected",
        lastVerifiedAt: new Date(),
        metadata: integrationMetadata,
      },
    },
    { upsert: true, new: true },
  );

  await invalidateDashboardCache(ownerId);

  response.status(200).json({
    ok: true,
    message: `${providerName} WhatsApp API connected successfully.`,
    phoneDetails: {
      accountId: finalAccountId,
      connectionType: "custom_api",
      providerName,
      displayPhoneNumber: displayPhone,
      verifiedName: providerName,
      label,
      isPrimary: shouldBePrimary,
      apiUrl,
      defaultTemplateName,
      defaultLanguage,
    },
  });
}

/**
 * Manually triggers Meta's Coexistence smb_app_data sync (contacts + 180-day chat history)
 * for a connected WhatsApp Business App number (valid within 24h of onboarding).
 */
export async function syncWhatsAppCoexistenceData(request: AuthenticatedRequest, response: Response) {
  const ownerId = orgId(request);
  const { phoneNumberId } = (request.body || {}) as { phoneNumberId?: string };

  const integrations = await ProviderIntegrationModel.find({
    ownerId,
    provider: "whatsapp",
    status: "connected",
  }).select("+secretEncrypted");

  if (integrations.length === 0) {
    throw new HttpError(400, "WhatsApp is not connected for this organization.");
  }

  const integration =
    (phoneNumberId?.trim()
      ? integrations.find((item) => item.accountId === phoneNumberId.trim())
      : undefined) ||
    integrations.find((item) => Boolean((item.metadata as Record<string, unknown> | undefined)?.coexistence)) ||
    integrations.find((item) => Boolean((item.metadata as Record<string, unknown> | undefined)?.isPrimary)) ||
    integrations[0];

  if (!integration || !integration.secretEncrypted) {
    throw new HttpError(404, "Selected WhatsApp number credentials could not be loaded.");
  }

  let accessToken: string;
  try {
    accessToken = decryptSecret(integration.secretEncrypted);
  } catch {
    throw new HttpError(409, "Stored WhatsApp credentials could not be decrypted. Reconnect the WhatsApp line.");
  }
  const syncResult = await triggerCoexistenceSync(integration.accountId, accessToken);

  integration.metadata = {
    ...((integration.metadata ?? {}) as Record<string, unknown>),
    coexistence: true,
    coexistenceSyncRequestedAt: new Date().toISOString(),
  };
  integration.markModified("metadata");
  await integration.save();
  await invalidateDashboardCache(ownerId);

  response.status(200).json({
    ok: syncResult.contactsSyncRequested || syncResult.historySyncRequested,
    phoneNumberId: integration.accountId,
    ...syncResult,
  });
}

/**
 * Returns the current WhatsApp connection status and all connected numbers for the organization.
 */
export async function getWhatsAppStatus(request: AuthenticatedRequest, response: Response) {
  const ownerId = orgId(request);
  const forceWebhookRefresh = request.query.refresh === "true";
  const integrations = await ProviderIntegrationModel.find({
    ownerId,
    provider: "whatsapp",
    status: "connected",
  }).select("+secretEncrypted").sort({ createdAt: 1 });

  if (integrations.length === 0) {
    response.status(200).json({
      connected: false,
      status: "disconnected",
      metadata: {},
      accounts: [],
      webhook: {
        subscribed: false,
        receiverReady: Boolean(env.metaAppSecret),
        callbackUrl: `${env.backendPublicUrl.replace(/\/$/, "")}/api/webhooks/whatsapp`,
      },
    });
    return;
  }

  const primary =
    integrations.find((item) => Boolean((item.metadata as Record<string, unknown> | undefined)?.isPrimary)) ||
    integrations[0];

  const accounts = integrations.map((item, idx) => {
    const meta = (item.metadata ?? {}) as Record<string, unknown>;
    const isCustomApi = isCustomWhatsAppApiMetadata(meta);
    return {
      accountId: item.accountId,
      phoneNumberId: String(meta.phoneNumberId || item.accountId),
      wabaId: String(meta.wabaId || ""),
      connectionType: isCustomApi ? "custom_api" : "meta",
      providerName: isCustomApi ? String(meta.providerName || meta.verifiedName || "Custom API") : "Meta Cloud API",
      apiUrl: isCustomApi ? String(meta.apiUrl || "") : undefined,
      defaultTemplateName: isCustomApi ? String(meta.defaultTemplateName || "") : undefined,
      defaultLanguage: isCustomApi ? String(meta.defaultLanguage || "en") : undefined,
      displayPhoneNumber: String(meta.displayPhoneNumber || item.accountId),
      verifiedName: String(meta.verifiedName || "WhatsApp Business"),
      qualityRating: String(meta.qualityRating || "GREEN"),
      codeVerificationStatus: String(meta.codeVerificationStatus || "VERIFIED"),
      businessId: meta.businessId ? String(meta.businessId) : undefined,
      businessName: meta.businessName ? String(meta.businessName) : undefined,
      label: String(meta.label || (idx === 0 ? "Primary Line" : `Line ${idx + 1}`)),
      isPrimary: item.accountId === primary.accountId,
      coexistence: Boolean(meta.coexistence),
      lastVerifiedAt: item.lastVerifiedAt,
    };
  });

  const uniqueWabas = new Map<string, string>();
  for (const integration of integrations) {
    const meta = (integration.metadata ?? {}) as Record<string, unknown>;
    if (isCustomWhatsAppApiMetadata(meta)) continue;
    const wabaId = String(meta.wabaId || "").trim();
    if (wabaId && !uniqueWabas.has(wabaId)) {
      uniqueWabas.set(wabaId, integration.secretEncrypted || "");
    }
  }
  const subscriptionStates = await Promise.all(
    [...uniqueWabas].map(([wabaId, encryptedToken]) => ensureWabaWebhookSubscription(wabaId, encryptedToken, forceWebhookRefresh)),
  );
  const appWebhookStatus = uniqueWabas.size > 0
    ? await getWhatsAppAppWebhookSubscriptionStatus(forceWebhookRefresh)
    : { subscribed: true, coexistenceSubscribed: true, missingCoexistenceFields: [] as string[] };
  const hasCoexistenceAccount = accounts.some((acc) => acc.coexistence);
  const hasMetaAccount = uniqueWabas.size > 0;

  response.status(200).json({
    connected: true,
    status: primary.status,
    accountId: primary.accountId,
    lastVerifiedAt: primary.lastVerifiedAt,
    metadata: primary.metadata ?? {},
    accounts,
    webhook: {
      subscribed: !hasMetaAccount || (appWebhookStatus.subscribed && subscriptionStates.length > 0 && subscriptionStates.every(Boolean)),
      coexistenceSubscribed: !hasCoexistenceAccount || (appWebhookStatus.coexistenceSubscribed && subscriptionStates.length > 0 && subscriptionStates.every(Boolean)),
      missingCoexistenceFields: hasCoexistenceAccount ? appWebhookStatus.missingCoexistenceFields : [],
      receiverReady: !hasMetaAccount || Boolean(env.metaAppSecret),
      callbackUrl: `${env.backendPublicUrl.replace(/\/$/, "")}/api/webhooks/whatsapp`,
    },
  });
}

/**
 * Updates a connected WhatsApp number's label or sets it as the primary default number.
 */
export async function updateWhatsAppAccount(request: AuthenticatedRequest, response: Response) {
  const ownerId = orgId(request);
  const { phoneNumberId } = request.params;
  const { label, isPrimary } = request.body as { label?: string; isPrimary?: boolean };

  const target = await ProviderIntegrationModel.findOne({
    ownerId,
    provider: "whatsapp",
    accountId: phoneNumberId,
  });

  if (!target) {
    throw new HttpError(404, "Connected WhatsApp number not found.");
  }

  if (isPrimary) {
    await ProviderIntegrationModel.updateMany(
      { ownerId, provider: "whatsapp" },
      { $set: { "metadata.isPrimary": false } },
    );
  }

  const currentMeta = ((target.metadata ?? {}) as Record<string, unknown>);
  target.metadata = {
    ...currentMeta,
    ...(label !== undefined ? { label: label.trim() || currentMeta.label } : {}),
    ...(isPrimary !== undefined ? { isPrimary: Boolean(isPrimary) } : {}),
  };
  target.markModified("metadata");
  await target.save();

  await invalidateDashboardCache(ownerId);

  response.status(200).json({
    ok: true,
    message: "WhatsApp number settings updated.",
    accountId: target.accountId,
    metadata: target.metadata,
  });
}

/**
 * Sends a test message or appointment confirmation to a target phone number.
 * Supports choosing which connected WhatsApp number (`fromPhoneNumberId`) to send from.
 */
export async function sendWhatsAppTestMessage(request: AuthenticatedRequest, response: Response) {
  const ownerId = orgId(request);
  const { to, message, fromPhoneNumberId, templateName, language, variables } = request.body as {
    to?: string;
    message?: string;
    fromPhoneNumberId?: string;
    templateName?: string;
    language?: string;
    variables?: string[];
  };

  if (!to?.trim()) throw new HttpError(400, "Recipient phone number is required.");

  const integrations = await ProviderIntegrationModel.find({
    ownerId,
    provider: "whatsapp",
    status: "connected",
  }).select("+secretEncrypted");

  if (integrations.length === 0) {
    throw new HttpError(400, "WhatsApp is not connected for this organization. Please connect first.");
  }

  const integration =
    (fromPhoneNumberId?.trim()
      ? integrations.find((i) => i.accountId === fromPhoneNumberId.trim())
      : undefined) ||
    integrations.find((i) => Boolean((i.metadata as Record<string, unknown> | undefined)?.isPrimary)) ||
    integrations[0];

  if (!integration || !integration.secretEncrypted) {
    throw new HttpError(400, "Selected WhatsApp number credentials could not be loaded.");
  }

  const accessToken = decryptSecret(integration.secretEncrypted);
  const phoneNumberId = integration.accountId;
  const meta = (integration.metadata ?? {}) as Record<string, unknown>;

  const defaultText =
    message?.trim() ||
    `✅ *Appointment Confirmation - Vozon Health*\n\nHello! Your appointment has been scheduled successfully.\n\n📅 Date: Tomorrow\n⏰ Time: 11:30 AM\n📍 Clinic: Main Branch\n\nReply to this message if you need to reschedule.`;

  let result: { messageId: string };
  if (isCustomWhatsAppApiMetadata(meta)) {
    const resolvedTemplate = templateName?.trim() || String(meta.defaultTemplateName || "").trim();
    const resolvedLang = language?.trim() || String(meta.defaultLanguage || "en").trim() || "en";
    const resolvedVars = Array.isArray(variables) ? variables.map((v) => String(v ?? "")) : [];
    result = await sendCustomWhatsAppMessage(meta, accessToken, to.trim(), {
      type: resolvedTemplate ? "template" : "text",
      text: defaultText,
      variables: resolvedVars,
      ...(resolvedTemplate
        ? {
            template: {
              name: resolvedTemplate,
              language: { code: resolvedLang },
              ...(resolvedVars.length > 0
                ? { components: [{ type: "body", parameters: resolvedVars.map((text) => ({ type: "text", text })) }] }
                : {}),
            },
          }
        : {}),
    });
  } else {
    result = await sendWhatsAppMessage(phoneNumberId, accessToken, to.trim(), {
      type: "text",
      text: defaultText,
    });
  }

  response.status(200).json({
    ok: true,
    messageId: result.messageId,
    sentTo: to.trim(),
    sentFromPhoneNumberId: phoneNumberId,
    connectionType: isCustomWhatsAppApiMetadata(meta) ? "custom_api" : "meta",
  });
}

/**
 * Disconnects a specific WhatsApp number (if phoneNumberId is provided) or all WhatsApp numbers for the organization.
 */
export async function disconnectWhatsApp(request: AuthenticatedRequest, response: Response) {
  const ownerId = orgId(request);
  const phoneNumberId =
    (typeof request.query.phoneNumberId === "string" ? request.query.phoneNumberId.trim() : "") ||
    (typeof (request.body as Record<string, unknown> | undefined)?.phoneNumberId === "string"
      ? String((request.body as Record<string, unknown>).phoneNumberId).trim()
      : "");

  if (phoneNumberId) {
    await ProviderIntegrationModel.deleteOne({
      ownerId,
      provider: "whatsapp",
      accountId: phoneNumberId,
    });

    // Ensure at least one remaining number is marked as primary
    const remaining = await ProviderIntegrationModel.find({
      ownerId,
      provider: "whatsapp",
      status: "connected",
    }).sort({ createdAt: 1 });

    if (remaining.length > 0 && !remaining.some((r) => Boolean((r.metadata as Record<string, unknown> | undefined)?.isPrimary))) {
      const first = remaining[0];
      first.metadata = { ...((first.metadata ?? {}) as Record<string, unknown>), isPrimary: true };
      first.markModified("metadata");
      await first.save();
    }
  } else {
    await ProviderIntegrationModel.deleteMany({ ownerId, provider: "whatsapp" });
  }

  await invalidateDashboardCache(ownerId);

  response.status(200).json({
    ok: true,
    message: phoneNumberId
      ? "WhatsApp number disconnected successfully."
      : "WhatsApp disconnected successfully.",
  });
}

/**
 * Webhook verification endpoint for Meta WhatsApp Cloud API.
 * Handles the GET hub.challenge verification handshake.
 */
export function verifyWhatsAppWebhook(request: Request, response: Response) {
  const mode = request.query["hub.mode"];
  const token = request.query["hub.verify_token"];
  const challenge = request.query["hub.challenge"];

  if (mode === "subscribe" && token === env.whatsappWebhookVerifyToken) {
    response.status(200).send(challenge);
    return;
  }

  response.status(403).json({ error: "Verification token mismatch." });
}

/**
 * Webhook receiver for incoming WhatsApp messages and delivery statuses.
 */
export async function receiveWhatsAppWebhook(request: Request, response: Response) {
  if (!env.metaAppSecret) throw new HttpError(503, "WhatsApp webhook verification is not configured.");
  const rawBody = Buffer.isBuffer(request.body) ? request.body : Buffer.from("");
  if (!verifyWhatsAppSignature(rawBody, String(request.header("x-hub-signature-256") ?? ""), env.metaAppSecret)) throw new HttpError(403, "Invalid WhatsApp webhook signature.");
  let body: Record<string, unknown>;
  try { body = JSON.parse(rawBody.toString("utf8")) as Record<string, unknown>; }
  catch { throw new HttpError(400, "Invalid WhatsApp webhook payload."); }

  // Acknowledge immediately so Meta never times out or retries during AI generation or history backfills.
  response.sendStatus(200);

  setImmediate(() => {
    void (async () => {
      await recordAutomationWhatsAppStatuses(body);
      await processWhatsAppInboundWebhook(body);
    })().catch((error) => {
      console.error("[WhatsApp Webhook] Async processing failed:", error);
    });
  });
}
