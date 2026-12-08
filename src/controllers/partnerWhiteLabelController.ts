import { createHash, randomBytes } from "node:crypto";
import { startSession, Types, type HydratedDocument } from "mongoose";
import type { Response } from "express";

import { env } from "../config/env.js";
import type { AuthenticatedRequest } from "../middleware/auth.js";
import { BillingTransactionModel } from "../models/BillingTransaction.js";
import { CallDetailRecordModel } from "../models/CallDetailRecord.js";
import { CreditWalletModel } from "../models/CreditWallet.js";
import { WhiteLabelCustomerInvoiceModel } from "../models/WhiteLabelCustomerInvoice.js";
import { WhiteLabelRechargeOrderModel } from "../models/WhiteLabelRechargeOrder.js";
import { AuthSessionModel } from "../models/AuthSession.js";
import { OrganizationModel } from "../models/Organization.js";
import { OrganizationInvitationModel } from "../models/OrganizationInvitation.js";
import { OrganizationMemberModel } from "../models/OrganizationMember.js";
import { UserModel } from "../models/User.js";
import { WhiteLabelAccountModel } from "../models/WhiteLabelAccount.js";
import { WhiteLabelBrandModel, type WhiteLabelBrand } from "../models/WhiteLabelBrand.js";
import { WhiteLabelDomainModel } from "../models/WhiteLabelDomain.js";
import { WhiteLabelPlanModel } from "../models/WhiteLabelPlan.js";
import { WhiteLabelSubscriptionModel } from "../models/WhiteLabelSubscription.js";
import { recordAuditLog } from "../services/auditLogService.js";
import { billingUsage, ensureCreditWallet, recentCreditTransactions, recordCreditTopUp, setCreditWalletBalance, whiteLabelPeriodMinutes } from "../services/billingService.js";
import { sendTransactionalEmail } from "../services/emailService.js";
import { customerActivationEmail } from "../services/emailTemplates.js";
import {
  assertCustomerBelongsToAccount,
  createWhiteLabelDomain,
  emailBrandFromDocument,
  invalidateHostnameCache,
  isTransactionalSendingDomainVerified,
  normalizeSlug,
  publicPlanSnapshot,
  requirePartnerAccount,
  validateBrandAssetUrl,
  validateBrandColor,
  validateEmail,
  validateHttpsUrl,
  verifyWhiteLabelDomain,
} from "../services/whiteLabelService.js";
import {
  assertWhiteLabelModelAccessSubset,
  parseWhiteLabelModelAccess,
  sanitizeWhiteLabelModelAccess,
  whiteLabelModelCatalogForAccess,
  type WhiteLabelModelAccess,
} from "../services/whiteLabelModelAccessService.js";
import { HttpError } from "../utils/httpError.js";
import { decryptSecret, encryptSecret } from "../utils/secretCrypto.js";
import { readWhiteLabelResendKey, storeWhiteLabelResendKey } from "../services/whiteLabelResendKey.js";
import { razorpayConfigured, razorpayRequest } from "../services/razorpayService.js";
import { effectiveCustomerBillingMode } from "../services/whiteLabelCustomerBillingService.js";


function text(value: unknown, field: string, minimum: number, maximum: number) {
  const normalized = typeof value === "string" ? value.trim() : "";
  if (normalized.length < minimum || normalized.length > maximum) {
    throw new HttpError(400, `${field} must be between ${minimum} and ${maximum} characters.`);
  }
  return normalized;
}

function integer(value: unknown, field: string, minimum: number, maximum: number) {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new HttpError(400, `${field} must be a whole number between ${minimum} and ${maximum}.`);
  }
  return parsed;
}

function decimal(value: unknown, field: string, minimum: number, maximum: number) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < minimum || parsed > maximum) {
    throw new HttpError(400, `${field} must be between ${minimum} and ${maximum}.`);
  }
  return Math.round(parsed * 1_000_000) / 1_000_000;
}

function walletCurrencyConversionRate(from: string, to: string) {
  if (from === to) return 1;
  const inrPerUsd = Number(env.costRates.inrPerUsd);
  if (!Number.isFinite(inrPerUsd) || inrPerUsd <= 0) {
    throw new HttpError(503, "Wallet currency conversion is unavailable. Contact platform support.");
  }
  if (from === "USD" && to === "INR") return inrPerUsd;
  if (from === "INR" && to === "USD") return 1 / inrPerUsd;
  throw new HttpError(409, "Wallet currency conversion is supported only between USD and INR.");
}

function convertWalletAmount(value: number, rate: number) {
  return Math.round(Number(value || 0) * rate * 1_000_000) / 1_000_000;
}

function optionalText(value: unknown, maximum: number) {
  return typeof value === "string" ? value.trim().slice(0, maximum) : "";
}

function nextPlanPeriod(from: Date, interval: unknown) {
  const end = new Date(from);
  if (interval === "year") end.setUTCFullYear(end.getUTCFullYear() + 1);
  else end.setUTCMonth(end.getUTCMonth() + 1);
  return end;
}

function parseCustomerBillingMode(value: unknown): "inherit" | "manual" | "recharge" | "retail" {
  const normalized = typeof value === "string" ? value.trim() : "inherit";
  if (!normalized || normalized === "inherit") return "inherit";
  if (normalized === "manual" || normalized === "recharge" || normalized === "retail") return normalized;
  throw new HttpError(400, "Billing mode must be inherit, manual, recharge, or retail.");
}

function applyCustomerSnapshotOverrides(
  base: {
    price: Record<string, unknown>;
    usagePricing: Record<string, unknown>;
    allowances: Record<string, unknown>;
    limits: Record<string, unknown>;
    features: Record<string, unknown>;
    modelAccess?: WhiteLabelModelAccess;
  },
  body: Record<string, unknown>,
  account: Awaited<ReturnType<typeof requirePartnerAccount>>,
) {
  const hasPriceOverride = body.price != null && typeof body.price === "object";
  const hasUsageOverride = body.usagePricing != null && typeof body.usagePricing === "object";
  const hasAllowanceOverride = body.allowances != null && typeof body.allowances === "object";
  const priceIn = (hasPriceOverride ? body.price : {}) as Record<string, unknown>;
  const usageIn = (hasUsageOverride ? body.usagePricing : {}) as Record<string, unknown>;
  const allowanceIn = (hasAllowanceOverride ? body.allowances : {}) as Record<string, unknown>;
  const limitsIn = (body.limits && typeof body.limits === "object" ? body.limits : {}) as Record<string, unknown>;
  const featuresIn = (body.features && typeof body.features === "object" ? body.features : {}) as Record<string, unknown>;

  const curPrice = base.price ?? {};
  const curUsage = base.usagePricing ?? {};
  const curAllowance = base.allowances ?? {};
  const curLimits = base.limits ?? {};
  const curFeatures = base.features ?? {};

  const currency = String(own(priceIn, "currency") ? priceIn.currency : curPrice.currency ?? "USD").trim().toUpperCase();
  if (currency !== "USD" && currency !== "INR") {
    throw new HttpError(400, "Plan currency must be USD or INR until an audited FX feed is configured.");
  }
  const billingType = (own(priceIn, "billingType") ? priceIn.billingType : curPrice.billingType) === "permanent" ? "permanent" : "subscription";
  const interval = (own(priceIn, "interval") ? priceIn.interval : curPrice.interval) === "year" ? "year" : "month";
  const taxBehavior = String(own(priceIn, "taxBehavior") ? priceIn.taxBehavior : curPrice.taxBehavior ?? "unspecified");
  if (taxBehavior !== "exclusive" && taxBehavior !== "inclusive" && taxBehavior !== "unspecified") {
    throw new HttpError(400, "Invalid tax behavior.");
  }
  const usageMode = String(own(usageIn, "mode") ? usageIn.mode : curUsage.mode ?? "cost_markup");
  if (usageMode !== "cost_markup" && usageMode !== "fixed_per_minute" && usageMode !== "included_only") {
    throw new HttpError(400, "Invalid usage-pricing mode.");
  }
  const boolFeature = (key: string, fallback: boolean) => {
    if (own(featuresIn, key) && typeof featuresIn[key] === "boolean") return featuresIn[key] as boolean;
    return typeof curFeatures[key] === "boolean" ? (curFeatures[key] as boolean) : fallback;
  };
  const next = {
    price: {
      currency,
      billingType,
      recurringAmountMinor: integer(own(priceIn, "recurringAmountMinor") ? priceIn.recurringAmountMinor : curPrice.recurringAmountMinor ?? 0, "Recurring amount", 0, 1_000_000_000_000),
      interval,
      setupFeeMinor: integer(own(priceIn, "setupFeeMinor") ? priceIn.setupFeeMinor : curPrice.setupFeeMinor ?? 0, "Setup fee", 0, 1_000_000_000_000),
      trialDays: integer(own(priceIn, "trialDays") ? priceIn.trialDays : curPrice.trialDays ?? 0, "Trial days", 0, billingType === "permanent" ? 0 : 365),
      taxBehavior,
    },
    usagePricing: {
      mode: usageMode,
      markupBps: integer(own(usageIn, "markupBps") ? usageIn.markupBps : curUsage.markupBps ?? 0, "Usage markup", 0, 100_000),
      perMinuteAmountMinor: integer(own(usageIn, "perMinuteAmountMinor") ? usageIn.perMinuteAmountMinor : curUsage.perMinuteAmountMinor ?? 0, "Per-minute amount", 0, 1_000_000_000),
      minimumCallAmountMinor: integer(own(usageIn, "minimumCallAmountMinor") ? usageIn.minimumCallAmountMinor : curUsage.minimumCallAmountMinor ?? 0, "Minimum call amount", 0, 1_000_000_000),
      overageEnabled: own(usageIn, "overageEnabled") ? usageIn.overageEnabled !== false : curUsage.overageEnabled !== false,
    },
    allowances: {
      includedCredits: decimal(own(allowanceIn, "includedCredits") ? allowanceIn.includedCredits : curAllowance.includedCredits ?? 0, "Included credits", 0, 1_000_000_000),
      includedMinutes: integer(own(allowanceIn, "includedMinutes") ? allowanceIn.includedMinutes : curAllowance.includedMinutes ?? 0, "Included minutes", 0, 1_000_000_000),
    },
    limits: {
      agents: integer(own(limitsIn, "agents") ? limitsIn.agents : curLimits.agents ?? 1, "Agent limit", 0, 100_000),
      members: integer(own(limitsIn, "members") ? limitsIn.members : curLimits.members ?? 5, "Member limit", 1, 100_000),
      phoneNumbers: integer(own(limitsIn, "phoneNumbers") ? limitsIn.phoneNumbers : curLimits.phoneNumbers ?? 1, "Phone-number limit", 0, 100_000),
      concurrentCalls: integer(own(limitsIn, "concurrentCalls") ? limitsIn.concurrentCalls : curLimits.concurrentCalls ?? 1, "Concurrent-call limit", 0, 100_000),
      monthlyMinutes: integer(own(limitsIn, "monthlyMinutes") ? limitsIn.monthlyMinutes : curLimits.monthlyMinutes ?? 100, "Monthly-minute limit", 0, 1_000_000_000),
      knowledgeSources: integer(own(limitsIn, "knowledgeSources") ? limitsIn.knowledgeSources : curLimits.knowledgeSources ?? 10, "Knowledge-source limit", 0, 1_000_000),
      apiKeys: integer(own(limitsIn, "apiKeys") ? limitsIn.apiKeys : curLimits.apiKeys ?? 1, "API-key limit", 0, 100_000),
    },
    features: {
      campaigns: boolFeature("campaigns", true),
      inboundCalling: boolFeature("inboundCalling", true),
      outboundCalling: boolFeature("outboundCalling", true),
      callRecording: boolFeature("callRecording", false),
      knowledgeBase: boolFeature("knowledgeBase", true),
      integrations: boolFeature("integrations", true),
      developerApi: boolFeature("developerApi", false),
      advancedAnalytics: boolFeature("advancedAnalytics", false),
      teamAccess: boolFeature("teamAccess", true),
    },
    modelAccess: own(body, "modelAccess")
      ? parseWhiteLabelModelAccess(body.modelAccess, { optional: true })
      : sanitizeWhiteLabelModelAccess(base.modelAccess),
  };

  if (next.limits.agents > account.limits!.agentsPerCustomer) throw new HttpError(409, "Customer agent limit exceeds the platform contract.");
  if (next.limits.members > account.limits!.membersPerCustomer) throw new HttpError(409, "Customer member limit exceeds the platform contract.");
  if (next.limits.phoneNumbers > account.limits!.phoneNumbersPerCustomer) throw new HttpError(409, "Customer phone-number limit exceeds the platform contract.");
  if (next.limits.concurrentCalls > account.limits!.concurrentCallsPerCustomer) throw new HttpError(409, "Customer concurrency limit exceeds the platform contract.");
  if (account.limits!.monthlyMinutesPerCustomer > 0 && next.limits.monthlyMinutes > account.limits!.monthlyMinutesPerCustomer) throw new HttpError(409, "Customer monthly minutes exceed the platform contract.");
  if (next.features.developerApi && !account.entitlements!.developerApi) throw new HttpError(409, "Developer API is not included in the platform contract.");
  if (next.features.advancedAnalytics && !account.entitlements!.advancedAnalytics) throw new HttpError(409, "Advanced analytics is not included in the platform contract.");
  if (next.usagePricing.mode === "fixed_per_minute" && next.usagePricing.perMinuteAmountMinor <= 0) {
    throw new HttpError(400, "Fixed per-minute pricing requires a positive per-minute amount.");
  }
  assertWhiteLabelModelAccessSubset(next.modelAccess, account.modelAccess as WhiteLabelModelAccess | undefined);
  return {
    snapshots: next,
    hasPricingOverride: hasPriceOverride || hasUsageOverride || hasAllowanceOverride,
  };
}

function own(input: Record<string, unknown>, key: string) {
  return Object.prototype.hasOwnProperty.call(input, key);
}

function parseBrandInput(value: unknown, current?: Record<string, unknown>) {
  const input = (value ?? {}) as Record<string, unknown>;
  const currentBranding = (current?.branding ?? {}) as Record<string, unknown>;
  const currentSupport = (current?.support ?? {}) as Record<string, unknown>;
  const currentLegal = (current?.legal ?? {}) as Record<string, unknown>;
  const currentEmail = (current?.email ?? {}) as Record<string, unknown>;
  const branding = (input.branding ?? {}) as Record<string, unknown>;
  const support = (input.support ?? {}) as Record<string, unknown>;
  const legal = (input.legal ?? {}) as Record<string, unknown>;
  const email = (input.email ?? {}) as Record<string, unknown>;
  const nextFromAddress = validateEmail(
    own(email, "fromAddress") ? email.fromAddress : currentEmail.fromAddress,
    "Email from address",
  );
  const currentFromAddress = typeof currentEmail.fromAddress === "string"
    ? currentEmail.fromAddress.trim().toLowerCase()
    : "";
  const currentResendApiKey = readWhiteLabelResendKey(currentEmail.resendApiKey as string | undefined);
  const nextResendApiKey = own(email, "resendApiKey")
    ? optionalText(email.resendApiKey, 200)
    : currentResendApiKey;
  const sendingDomainStatus = !nextFromAddress
    ? "not_configured"
    : nextFromAddress === currentFromAddress
      && nextResendApiKey === currentResendApiKey
      && currentEmail.sendingDomainStatus === "verified"
      ? "verified"
      : "pending";
  const defaultTheme = own(branding, "defaultTheme") ? branding.defaultTheme : currentBranding.defaultTheme ?? "light";
  if (defaultTheme !== "light" && defaultTheme !== "dark" && defaultTheme !== "system") {
    throw new HttpError(400, "Default theme must be light, dark, or system.");
  }
  return {
    branding: {
      productName: text(own(branding, "productName") ? branding.productName : currentBranding.productName, "Product name", 2, 80),
      companyName: text(own(branding, "companyName") ? branding.companyName : currentBranding.companyName, "Company name", 2, 120),
      tagline: optionalText(own(branding, "tagline") ? branding.tagline : currentBranding.tagline, 140),
      loginSubtitle: optionalText(own(branding, "loginSubtitle") ? branding.loginSubtitle : currentBranding.loginSubtitle, 260),
      logoUrl: validateBrandAssetUrl(own(branding, "logoUrl") ? branding.logoUrl : currentBranding.logoUrl, "Logo URL"),
      logoDarkUrl: validateBrandAssetUrl(own(branding, "logoDarkUrl") ? branding.logoDarkUrl : currentBranding.logoDarkUrl, "Dark logo URL"),
      iconUrl: validateBrandAssetUrl(own(branding, "iconUrl") ? branding.iconUrl : currentBranding.iconUrl, "Icon URL"),
      primaryColor: validateBrandColor(own(branding, "primaryColor") ? branding.primaryColor : currentBranding.primaryColor ?? "#45ddce", "Primary color"),
      secondaryColor: validateBrandColor(own(branding, "secondaryColor") ? branding.secondaryColor : currentBranding.secondaryColor ?? "#071b18", "Secondary color"),
      accentColor: validateBrandColor(own(branding, "accentColor") ? branding.accentColor : currentBranding.accentColor ?? "#75fff0", "Accent color"),
      surfaceColor: validateBrandColor(own(branding, "surfaceColor") ? branding.surfaceColor : currentBranding.surfaceColor ?? "#020807", "Surface color"),
      defaultTheme,
      themeStyle: own(branding, "themeStyle") && branding.themeStyle === "recent" ? "recent" : ((currentBranding.themeStyle as string) ?? "green"),
      poweredByText: optionalText(own(branding, "poweredByText") ? branding.poweredByText : currentBranding.poweredByText ?? "Powered by Vozon", 120) || "Powered by Vozon",
    },
    support: {
      email: validateEmail(own(support, "email") ? support.email : currentSupport.email, "Support email"),
      phone: optionalText(own(support, "phone") ? support.phone : currentSupport.phone, 40),
      websiteUrl: validateHttpsUrl(own(support, "websiteUrl") ? support.websiteUrl : currentSupport.websiteUrl, "Website URL"),
      helpCenterUrl: validateHttpsUrl(own(support, "helpCenterUrl") ? support.helpCenterUrl : currentSupport.helpCenterUrl, "Help-center URL"),
      statusPageUrl: validateHttpsUrl(own(support, "statusPageUrl") ? support.statusPageUrl : currentSupport.statusPageUrl, "Status-page URL"),
    },
    legal: {
      termsUrl: validateHttpsUrl(own(legal, "termsUrl") ? legal.termsUrl : currentLegal.termsUrl, "Terms URL"),
      privacyUrl: validateHttpsUrl(own(legal, "privacyUrl") ? legal.privacyUrl : currentLegal.privacyUrl, "Privacy URL"),
      cookiePolicyUrl: validateHttpsUrl(own(legal, "cookiePolicyUrl") ? legal.cookiePolicyUrl : currentLegal.cookiePolicyUrl, "Cookie-policy URL"),
      legalBusinessName: optionalText(own(legal, "legalBusinessName") ? legal.legalBusinessName : currentLegal.legalBusinessName, 160),
      businessAddress: optionalText(own(legal, "businessAddress") ? legal.businessAddress : currentLegal.businessAddress, 500),
    },
    email: {
      fromName: optionalText(own(email, "fromName") ? email.fromName : currentEmail.fromName, 120),
      fromAddress: nextFromAddress,
      replyTo: validateEmail(own(email, "replyTo") ? email.replyTo : currentEmail.replyTo, "Reply-to address"),
      resendApiKey: storeWhiteLabelResendKey(nextResendApiKey),
      sendingDomainStatus,
    },
  };
}

const MAX_CUSTOMER_ASSIGNED_PLANS = 4;

async function resolveCustomerAvailablePlanIds(
  rawIds: unknown,
  primaryPlanId: Types.ObjectId,
  accountId: Types.ObjectId,
  requiredCurrency: string,
): Promise<Types.ObjectId[]> {
  const orderedIds: string[] = [String(primaryPlanId)];
  const seen = new Set<string>(orderedIds);
  if (Array.isArray(rawIds)) {
    for (const raw of rawIds) {
      const id = String(raw ?? "").trim();
      if (!id || seen.has(id)) continue;
      if (!Types.ObjectId.isValid(id)) {
        throw new HttpError(400, "Every assigned plan must be a valid plan ID.");
      }
      seen.add(id);
      orderedIds.push(id);
    }
  }
  if (orderedIds.length > MAX_CUSTOMER_ASSIGNED_PLANS) {
    throw new HttpError(400, `A customer can be assigned at most ${MAX_CUSTOMER_ASSIGNED_PLANS} plans.`);
  }
  if (orderedIds.length === 1) return [primaryPlanId];

  const extraIds = orderedIds.slice(1);
  const plans = await WhiteLabelPlanModel.find({
    _id: { $in: extraIds },
    accountId,
    status: "published",
  }).select("_id price.currency").lean();
  const validById = new Map(plans.map((p) => [String(p._id), p]));
  const normalizedCurrency = requiredCurrency.trim().toUpperCase();
  for (const id of extraIds) {
    const found = validById.get(id);
    if (!found) {
      throw new HttpError(404, "All assigned plans must be published plans belonging to this partner account.");
    }
    const planCurrency = String((found.price as { currency?: string } | undefined)?.currency ?? "USD").toUpperCase();
    if (normalizedCurrency && planCurrency !== normalizedCurrency) {
      throw new HttpError(409, `All plans assigned to this customer must use ${normalizedCurrency} currency.`);
    }
  }
  return orderedIds.map((id) => new Types.ObjectId(id));
}

function parsePlanInput(value: unknown, options: { pruneUnknownModels?: boolean } = {}) {
  const input = (value ?? {}) as Record<string, unknown>;
  const price = (input.price ?? {}) as Record<string, unknown>;
  const usage = (input.usagePricing ?? {}) as Record<string, unknown>;
  const allowances = (input.allowances ?? {}) as Record<string, unknown>;
  const limits = (input.limits ?? {}) as Record<string, unknown>;
  const features = (input.features ?? {}) as Record<string, unknown>;
  const currency = String(price.currency ?? "USD").trim().toUpperCase();
  if (currency !== "USD" && currency !== "INR") {
    throw new HttpError(400, "Plan currency must be USD or INR until an audited FX feed is configured.");
  }
  const mode = usage.mode ?? "cost_markup";
  if (mode !== "cost_markup" && mode !== "fixed_per_minute" && mode !== "included_only") {
    throw new HttpError(400, "Invalid usage-pricing mode.");
  }
  const interval = price.interval === "year" ? "year" : "month";
  const billingType = price.billingType === "permanent" ? "permanent" : "subscription";
  const taxBehavior = price.taxBehavior ?? "unspecified";
  if (taxBehavior !== "exclusive" && taxBehavior !== "inclusive" && taxBehavior !== "unspecified") {
    throw new HttpError(400, "Invalid tax behavior.");
  }
  const bool = (key: string, fallback: boolean) => typeof features[key] === "boolean" ? features[key] as boolean : fallback;
  return {
    key: normalizeSlug(input.key, input.name as string),
    name: text(input.name, "Plan name", 2, 100),
    description: optionalText(input.description, 1_000),
    isPublic: input.isPublic !== false,
    price: {
      currency,
      billingType,
      recurringAmountMinor: integer(price.recurringAmountMinor ?? 0, "Recurring amount", 0, 1_000_000_000_000),
      interval,
      setupFeeMinor: integer(price.setupFeeMinor ?? 0, "Setup fee", 0, 1_000_000_000_000),
      trialDays: integer(price.trialDays ?? 0, "Trial days", 0, billingType === "permanent" ? 0 : 365),
      taxBehavior,
    },
    usagePricing: {
      mode,
      markupBps: integer(usage.markupBps ?? 0, "Usage markup", 0, 100_000),
      perMinuteAmountMinor: integer(usage.perMinuteAmountMinor ?? 0, "Per-minute amount", 0, 1_000_000_000),
      minimumCallAmountMinor: integer(usage.minimumCallAmountMinor ?? 0, "Minimum call amount", 0, 1_000_000_000),
      overageEnabled: usage.overageEnabled !== false,
    },
    allowances: {
      includedCredits: decimal(allowances.includedCredits ?? 0, "Included credits", 0, 1_000_000_000),
      includedMinutes: integer(allowances.includedMinutes ?? 0, "Included minutes", 0, 1_000_000_000),
    },
    limits: {
      agents: integer(limits.agents ?? 1, "Agent limit", 0, 100_000),
      members: integer(limits.members ?? 5, "Member limit", 1, 100_000),
      phoneNumbers: integer(limits.phoneNumbers ?? 1, "Phone-number limit", 0, 100_000),
      concurrentCalls: integer(limits.concurrentCalls ?? 1, "Concurrent-call limit", 0, 100_000),
      monthlyMinutes: integer(limits.monthlyMinutes ?? 100, "Monthly-minute limit", 0, 1_000_000_000),
      knowledgeSources: integer(limits.knowledgeSources ?? 10, "Knowledge-source limit", 0, 1_000_000),
      apiKeys: integer(limits.apiKeys ?? 1, "API-key limit", 0, 100_000),
    },
    features: {
      campaigns: bool("campaigns", true),
      inboundCalling: bool("inboundCalling", true),
      outboundCalling: bool("outboundCalling", true),
      callRecording: bool("callRecording", false),
      knowledgeBase: bool("knowledgeBase", true),
      integrations: bool("integrations", true),
      developerApi: bool("developerApi", false),
      advancedAnalytics: bool("advancedAnalytics", false),
      teamAccess: bool("teamAccess", true),
    },
    modelAccess: parseWhiteLabelModelAccess(input.modelAccess, {
      optional: true,
      pruneUnknown: options.pruneUnknownModels,
    }),
  };
}

function verifyPlanAgainstAccount(plan: ReturnType<typeof parsePlanInput>, account: Awaited<ReturnType<typeof requirePartnerAccount>>) {
  if (plan.limits.agents > account.limits!.agentsPerCustomer) throw new HttpError(409, "Plan agent limit exceeds the platform contract.");
  if (plan.limits.members > account.limits!.membersPerCustomer) throw new HttpError(409, "Plan member limit exceeds the platform contract.");
  if (plan.limits.phoneNumbers > account.limits!.phoneNumbersPerCustomer) throw new HttpError(409, "Plan phone-number limit exceeds the platform contract.");
  if (plan.limits.concurrentCalls > account.limits!.concurrentCallsPerCustomer) throw new HttpError(409, "Plan concurrency exceeds the platform contract.");
  if (account.limits!.monthlyMinutesPerCustomer > 0 && plan.limits.monthlyMinutes > account.limits!.monthlyMinutesPerCustomer) throw new HttpError(409, "Plan monthly minutes exceed the platform contract.");
  if (plan.features.developerApi && !account.entitlements!.developerApi) throw new HttpError(409, "Developer API is not included in the platform contract.");
  if (plan.features.advancedAnalytics && !account.entitlements!.advancedAnalytics) throw new HttpError(409, "Advanced analytics is not included in the platform contract.");
  assertWhiteLabelModelAccessSubset(
    plan.modelAccess,
    account.modelAccess as WhiteLabelModelAccess | undefined,
  );
  if (plan.usagePricing.mode === "fixed_per_minute" && plan.usagePricing.perMinuteAmountMinor <= 0) {
    throw new HttpError(400, "Fixed per-minute plans require a positive per-minute amount.");
  }
  if (account.retailBilling?.enabled && account.retailBilling.transferMode === "full_amount" && plan.price.currency !== "INR") {
    throw new HttpError(409, "Razorpay Route full-amount settlement supports INR customer plans only.");
  }
  if (
    account.retailBilling?.enabled
    && Number(account.retailBilling.taxRateBps ?? 0) > 0
    && plan.price.taxBehavior === "unspecified"
  ) {
    throw new HttpError(409, "Set this plan's tax behavior before using the configured retail tax rate.");
  }
}

function brandPublishReadiness(brand: HydratedDocument<WhiteLabelBrand> | null) {
  if (!brand) return ["brand"];
  const missing: string[] = [];
  if (!brand.branding!.logoUrl) missing.push("logo");
  if (!brand.branding!.iconUrl) missing.push("icon");
  if (!brand.support!.email) missing.push("support email");
  if (!brand.legal!.termsUrl) missing.push("terms URL");
  if (!brand.legal!.privacyUrl) missing.push("privacy URL");
  if (!brand.legal!.legalBusinessName) missing.push("legal business name");
  if (!brand.email!.fromAddress) {
    missing.push("email sender address");
  } else if (brand.email!.sendingDomainStatus !== "verified") {
    missing.push("verified email sending domain");
  }
  return missing;
}

export async function partnerWhiteLabelOverview(request: AuthenticatedRequest, response: Response) {
  const account = await requirePartnerAccount(request);
  const [brands, domains, plans, customerCount, activeSubscriptions] = await Promise.all([
    WhiteLabelBrandModel.find({ accountId: account._id }).sort({ isDefault: -1, createdAt: 1 }),
    WhiteLabelDomainModel.find({ accountId: account._id }).sort({ createdAt: -1 }),
    WhiteLabelPlanModel.find({ accountId: account._id }).sort({ key: 1, version: -1 }),
    OrganizationModel.countDocuments({ whiteLabelAccountId: account._id }),
    WhiteLabelSubscriptionModel.countDocuments({ accountId: account._id, status: { $in: ["trialing", "active", "past_due", "paused"] } }),
  ]);
  const accountData = account.toObject();
  if (accountData.modelAccess) {
    accountData.modelAccess = sanitizeWhiteLabelModelAccess(accountData.modelAccess);
  }
  const sanitizedPlans = plans.map((planDoc) => {
    const planObj = planDoc.toObject();
    if (planObj.modelAccess) {
      planObj.modelAccess = sanitizeWhiteLabelModelAccess(planObj.modelAccess);
    }
    return planObj;
  });
  response.json({
    account: accountData,
    brands,
    domains,
    plans: sanitizedPlans,
    metrics: { customerCount, activeSubscriptions },
    modelAccessCatalog: whiteLabelModelCatalogForAccess(
      accountData.modelAccess as WhiteLabelModelAccess | undefined,
    ),
  });
}

export async function partnerWhiteLabelEconomics(request: AuthenticatedRequest, response: Response) {
  const account = await requirePartnerAccount(request);
  const requestedFrom = request.query.from ? new Date(String(request.query.from)) : new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1));
  if (Number.isNaN(requestedFrom.getTime())) throw new HttpError(400, "Economics start date is invalid.");
  const from = new Date(Math.max(requestedFrom.getTime(), Date.now() - 366 * 24 * 60 * 60_000));
  const organizations = await OrganizationModel.find({ whiteLabelAccountId: account._id }).select("_id name").lean();
  const orgIds = organizations.map((organization) => String(organization._id));
  const contractMarkupMultiplier = 1 + Math.max(
    0,
    Math.min(100_000, Number(account.contract?.wholesaleMarkupBps ?? 0)),
  ) / 10_000;
  const [usageRows, subscriptions] = await Promise.all([
    orgIds.length
      ? BillingTransactionModel.aggregate<{
          _id: string;
          customerUsageCharges: number;
          wholesaleCost: number;
          partnerMargin: number;
          calls: number;
        }>([
          { $match: { orgId: { $in: orgIds }, category: "call", createdAt: { $gte: from } } },
          {
            $addFields: {
              revisionSort: { $ifNull: ["$metadata.billingUsageRevision", -1] },
              updatedSort: { $ifNull: ["$updatedAt", "$createdAt"] },
            },
          },
          { $sort: { revisionSort: 1, updatedSort: 1, createdAt: 1 } },
          { $group: { _id: "$callId", latest: { $last: "$$ROOT" } } },
          {
            $addFields: {
              effectiveCustomerCost: { $ifNull: ["$latest.breakdown.customerCost", 0] },
              effectivePartnerWholesaleCost: {
                $ifNull: [
                  "$latest.metadata.partnerWholesaleCost",
                  {
                    $multiply: [
                      { $ifNull: ["$latest.breakdown.wholesaleCost", 0] },
                      contractMarkupMultiplier,
                    ],
                  },
                ],
              },
            },
          },
          {
            $group: {
              _id: { $ifNull: ["$latest.breakdown.billingCurrency", "$latest.currency"] },
              customerUsageCharges: { $sum: "$effectiveCustomerCost" },
              wholesaleCost: { $sum: "$effectivePartnerWholesaleCost" },
              partnerMargin: {
                $sum: { $subtract: ["$effectiveCustomerCost", "$effectivePartnerWholesaleCost"] },
              },
              calls: { $sum: 1 },
            },
          },
        ])
      : [],
    WhiteLabelSubscriptionModel.find({
      accountId: account._id,
      status: { $in: ["trialing", "active", "past_due", "paused"] },
    }).select("status priceSnapshot").lean(),
  ]);
  const recurringByCurrency = new Map<string, number>();
  for (const subscription of subscriptions) {
    const price = (subscription.priceSnapshot ?? {}) as Record<string, unknown>;
    const currency = price.currency === "INR" ? "INR" : "USD";
    const recurringMinor = Math.max(0, Number(price.recurringAmountMinor ?? 0));
    const monthlyMinor = price.interval === "year" ? recurringMinor / 12 : recurringMinor;
    recurringByCurrency.set(currency, (recurringByCurrency.get(currency) ?? 0) + monthlyMinor);
  }
  const currencies = new Set([...usageRows.map((row) => String(row._id || "USD")), ...recurringByCurrency.keys()]);
  response.json({
    from,
    activeSubscriptionCount: subscriptions.length,
    economics: [...currencies].sort().map((currency) => {
      const usage = usageRows.find((row) => String(row._id || "USD") === currency);
      return {
        currency,
        projectedMonthlyRecurringMinor: Math.round((recurringByCurrency.get(currency) ?? 0) * 100) / 100,
        customerUsageCharges: Math.round(Number(usage?.customerUsageCharges ?? 0) * 1_000_000) / 1_000_000,
        wholesaleCost: Math.round(Number(usage?.wholesaleCost ?? 0) * 1_000_000) / 1_000_000,
        partnerMargin: Math.round(Number(usage?.partnerMargin ?? 0) * 1_000_000) / 1_000_000,
        calls: Number(usage?.calls ?? 0),
      };
    }),
  });
}

export async function createPartnerBrand(request: AuthenticatedRequest, response: Response) {
  const account = await requirePartnerAccount(request);
  const existingCount = await WhiteLabelBrandModel.countDocuments({ accountId: account._id });
  if (!account.entitlements!.multipleBrands && existingCount >= 1) {
    throw new HttpError(403, "Multiple brands are not included in this account.");
  }
  const parsed = parseBrandInput(request.body);
  const brandId = new Types.ObjectId();
  const session = await startSession();
  try {
    await session.withTransaction(async () => {
      // Synchronize legacy accounts that predate the durable counter, then use
      // one atomic reservation so concurrent creates cannot exceed the limit.
      await WhiteLabelAccountModel.updateOne(
        { _id: account._id },
        { $max: { "usage.brands": existingCount } },
        { session },
      );
      const reserved = await WhiteLabelAccountModel.findOneAndUpdate(
        {
          _id: account._id,
          status: { $ne: "terminated" },
          $expr: {
            $lt: [
              { $ifNull: ["$usage.brands", existingCount] },
              { $ifNull: ["$limits.brands", 1] },
            ],
          },
        },
        { $inc: { "usage.brands": 1 } },
        { new: true, session },
      );
      if (!reserved) throw new HttpError(409, "Brand limit reached.");
      await WhiteLabelBrandModel.create([{
        _id: brandId,
        accountId: account._id,
        key: normalizeSlug(request.body.key, parsed.branding.productName),
        status: "draft",
        isDefault: existingCount === 0,
        ...parsed,
      }], { session });
    }, { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" } });
  } catch (error) {
    if ((error as { code?: number }).code === 11000) throw new HttpError(409, "Brand key is already in use.");
    throw error;
  } finally {
    await session.endSession();
  }
  const brand = await WhiteLabelBrandModel.findById(brandId);
  if (!brand) throw new Error("Brand creation transaction completed without a result.");
  await recordAuditLog(request, {
    action: "white_label.brand_created",
    resource: "white_label_brand",
    resourceId: brand.id,
    after: brand.toObject(),
  });
  response.status(201).json({ brand });
}

export async function updatePartnerBrand(request: AuthenticatedRequest, response: Response) {
  const account = await requirePartnerAccount(request);
  if (!Types.ObjectId.isValid(String(request.params.brandId ?? ""))) throw new HttpError(400, "Invalid brand ID.");
  const brand = await WhiteLabelBrandModel.findOne({ _id: request.params.brandId, accountId: account._id });
  if (!brand) throw new HttpError(404, "Brand not found.");
  if (brand.status === "disabled") throw new HttpError(409, "Disabled brands cannot be edited.");
  const before = brand.toObject();
  const parsed = parseBrandInput(request.body, before as unknown as Record<string, unknown>);
  brand.set(parsed);
  await brand.save();
  const domainHostnames = await WhiteLabelDomainModel.find({ brandId: brand._id }).distinct("hostname");
  for (const hostname of domainHostnames) invalidateHostnameCache(hostname);
  await recordAuditLog(request, {
    action: "white_label.brand_updated",
    resource: "white_label_brand",
    resourceId: brand.id,
    before,
    after: brand.toObject(),
  });
  response.json({ brand });
}

export async function uploadPartnerBrandAsset(request: AuthenticatedRequest, response: Response) {
  const account = await requirePartnerAccount(request);
  if (!env.cloudinaryCloudName || !env.cloudinaryApiKey || !env.cloudinaryApiSecret) {
    throw new HttpError(503, "Cloudinary is not configured for managed brand uploads.");
  }
  const upload = (request as AuthenticatedRequest & { file?: Express.Multer.File }).file;
  if (!upload) throw new HttpError(400, "Choose a raster image to upload.");
  const role = String(request.body.role ?? "");
  const field = role === "logo" ? "logoUrl" : role === "logoDark" ? "logoDarkUrl" : role === "icon" ? "iconUrl" : "";
  if (!field) throw new HttpError(400, "Asset role must be logo, logoDark, or icon.");
  if (!Types.ObjectId.isValid(String(request.params.brandId ?? ""))) throw new HttpError(400, "Invalid brand ID.");
  const brand = await WhiteLabelBrandModel.findOne({ _id: request.params.brandId, accountId: account._id });
  if (!brand) throw new HttpError(404, "Brand not found.");
  if (brand.status === "disabled") throw new HttpError(409, "Disabled brands cannot accept uploads.");
  const bytes = new Uint8Array(upload.buffer);
  const timestamp = Math.floor(Date.now() / 1_000);
  const folder = `${env.cloudinaryFolder}/${account.id}/${brand.id}`;
  const publicId = `${field}-${Date.now()}`;
  const signature = createHash("sha1")
    .update(`folder=${folder}&overwrite=true&public_id=${publicId}&timestamp=${timestamp}${env.cloudinaryApiSecret}`)
    .digest("hex");
  const form = new FormData();
  form.set("file", new Blob([bytes], { type: upload.mimetype }), upload.originalname.slice(0, 255));
  form.set("api_key", env.cloudinaryApiKey);
  form.set("timestamp", String(timestamp));
  form.set("folder", folder);
  form.set("public_id", publicId);
  form.set("overwrite", "true");
  form.set("signature", signature);
  const cloudinaryResponse = await fetch(
    `https://api.cloudinary.com/v1_1/${encodeURIComponent(env.cloudinaryCloudName)}/image/upload`,
    {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(30_000),
    },
  );
  const payload = await cloudinaryResponse.json().catch(() => null) as {
    secure_url?: string;
    public_id?: string;
    error?: { message?: string };
  } | null;
  const assetUrl = payload?.secure_url ?? "";
  if (!cloudinaryResponse.ok || !assetUrl) {
    throw new HttpError(502, payload?.error?.message ?? "Cloudinary image upload failed.");
  }
  const validatedUrl = validateBrandAssetUrl(assetUrl, "Uploaded brand asset", false);
  const before = { [field]: brand.branding?.[field as keyof typeof brand.branding] };
  brand.set(`branding.${field}`, validatedUrl);
  await brand.save();
  const hostnames = await WhiteLabelDomainModel.find({ brandId: brand._id }).distinct("hostname");
  for (const hostname of hostnames) invalidateHostnameCache(hostname);
  await recordAuditLog(request, {
    action: "white_label.brand_asset_uploaded",
    resource: "white_label_brand",
    resourceId: brand.id,
    before,
    after: { field, assetUrl: validatedUrl, cloudinaryPublicId: payload?.public_id ?? "" },
  });
  response.status(201).json({ brand, field, assetUrl: validatedUrl });
}

export async function publishPartnerBrand(request: AuthenticatedRequest, response: Response) {
  const account = await requirePartnerAccount(request);
  if (!Types.ObjectId.isValid(String(request.params.brandId ?? ""))) throw new HttpError(400, "Invalid brand ID.");
  const brand = await WhiteLabelBrandModel.findOne({ _id: request.params.brandId, accountId: account._id });
  if (!brand) throw new HttpError(404, "Brand not found.");
  if (brand.status === "disabled") throw new HttpError(409, "Disabled brands cannot be published.");
  const missing = brandPublishReadiness(brand);
  if (missing.length) throw new HttpError(409, `Complete these brand settings before publishing: ${missing.join(", ")}.`);
  const before = { status: brand.status, publishedAt: brand.publishedAt };
  brand.status = "published";
  brand.publishedAt = brand.publishedAt ?? new Date();
  await brand.save();
  await recordAuditLog(request, {
    action: "white_label.brand_published",
    resource: "white_label_brand",
    resourceId: brand.id,
    before,
    after: { status: brand.status, publishedAt: brand.publishedAt },
  });
  response.json({ brand });
}

export async function verifyPartnerBrandEmailDomain(request: AuthenticatedRequest, response: Response) {
  const account = await requirePartnerAccount(request);
  if (!Types.ObjectId.isValid(String(request.params.brandId ?? ""))) throw new HttpError(400, "Invalid brand ID.");
  const brand = await WhiteLabelBrandModel.findOne({
    _id: request.params.brandId,
    accountId: account._id,
  });
  if (!brand) throw new HttpError(404, "White-label brand not found.");
  const fromAddress = brand.email!.fromAddress?.trim().toLowerCase() ?? "";
  if (!fromAddress) throw new HttpError(400, "Configure the branded sender address before verification.");
  const customApiKey = readWhiteLabelResendKey(brand.email!.resendApiKey) || undefined;
  const verified = await isTransactionalSendingDomainVerified(fromAddress, customApiKey);
  brand.email!.sendingDomainStatus = verified ? "verified" : "failed";
  await brand.save();
  await recordAuditLog(request, {
    action: "white_label.email_domain_verified",
    resource: "white_label_brand",
    resourceId: brand.id,
    after: { fromAddress, sendingDomainStatus: brand.email!.sendingDomainStatus },
  });
  if (!verified) {
    throw new HttpError(409, "The sender domain is not verified with the configured email provider yet.");
  }
  response.json({ brand });
}

export async function addPartnerDomain(request: AuthenticatedRequest, response: Response) {
  const account = await requirePartnerAccount(request);
  const kind = request.body.kind === "api" || request.body.kind === "link" ? request.body.kind : "app";
  const domain = await createWhiteLabelDomain({
    account,
    brandId: String(request.body.brandId ?? ""),
    hostname: String(request.body.hostname ?? ""),
    kind,
  });
  if (!domain) throw new Error("Domain provisioning completed without a result.");
  await recordAuditLog(request, {
    action: "white_label.domain_added",
    resource: "white_label_domain",
    resourceId: domain.id,
    after: { hostname: domain.hostname, kind: domain.kind, status: domain.status },
  });
  response.status(201).json({ domain });
}

export async function verifyPartnerDomain(request: AuthenticatedRequest, response: Response) {
  const account = await requirePartnerAccount(request);
  if (!Types.ObjectId.isValid(String(request.params.domainId ?? ""))) throw new HttpError(400, "Invalid domain ID.");
  const before = await WhiteLabelDomainModel.findOne({ _id: request.params.domainId, accountId: account._id });
  if (!before) throw new HttpError(404, "Domain not found.");
  const domain = await verifyWhiteLabelDomain(account.id, before.id);
  await recordAuditLog(request, {
    action: "white_label.domain_verified",
    resource: "white_label_domain",
    resourceId: before.id,
    before: { status: before.status },
    after: { status: domain?.status, ownershipVerifiedAt: domain?.ownershipVerifiedAt, routingVerifiedAt: domain?.routingVerifiedAt },
  });
  response.json({ domain });
}

export async function disablePartnerDomain(request: AuthenticatedRequest, response: Response) {
  const account = await requirePartnerAccount(request);
  if (!Types.ObjectId.isValid(String(request.params.domainId ?? ""))) throw new HttpError(400, "Invalid domain ID.");
  const reason = String(request.body.reason ?? "").trim();
  if (reason.length < 8 || reason.length > 2_000) throw new HttpError(400, "A reason of at least 8 characters is required.");
  const domain = await WhiteLabelDomainModel.findOne({ _id: request.params.domainId, accountId: account._id });
  if (!domain) throw new HttpError(404, "Domain not found.");
  if (domain.status === "disabled") throw new HttpError(409, "Domain is already disabled.");
  const before = { status: domain.status, hostname: domain.hostname };
  domain.status = "disabled";
  domain.failureReason = reason;
  domain.disabledAt = new Date();
  domain.nextCheckAt = undefined;
  await domain.save();
  invalidateHostnameCache(domain.hostname);
  await recordAuditLog(request, {
    action: "white_label.domain_disabled",
    resource: "white_label_domain",
    resourceId: domain.id,
    before,
    after: { status: domain.status, reason },
  });
  response.json({ domain });
}

export async function reactivatePartnerDomain(request: AuthenticatedRequest, response: Response) {
  const account = await requirePartnerAccount(request);
  if (!Types.ObjectId.isValid(String(request.params.domainId ?? ""))) throw new HttpError(400, "Invalid domain ID.");
  const domain = await WhiteLabelDomainModel.findOne({
    _id: request.params.domainId,
    accountId: account._id,
  }).select("+verificationToken +edge.providerHostnameId");
  if (!domain) throw new HttpError(404, "Domain not found.");
  if (domain.status !== "disabled") throw new HttpError(409, "Only disabled domains can be reactivated.");

  const before = {
    status: domain.status,
    hostname: domain.hostname,
    disabledAt: domain.disabledAt,
  };
  domain.status = "awaiting_dns";
  domain.failureReason = "";
  domain.disabledAt = undefined;
  domain.nextCheckAt = new Date();
  await domain.save();
  invalidateHostnameCache(domain.hostname);

  await recordAuditLog(request, {
    action: "white_label.domain_reactivated",
    resource: "white_label_domain",
    resourceId: domain.id,
    before,
    after: { status: domain.status, hostname: domain.hostname },
  });
  response.json({ domain });
}

export async function createPartnerPlan(request: AuthenticatedRequest, response: Response) {
  const account = await requirePartnerAccount(request);
  if (!account.entitlements!.customCustomerPricing) throw new HttpError(403, "Custom customer pricing is not included.");
  const parsed = parsePlanInput(request.body);
  verifyPlanAgainstAccount(parsed, account);
  let plan;
  try {
    plan = await WhiteLabelPlanModel.create({ accountId: account._id, version: 1, status: "draft", ...parsed });
  } catch (error) {
    if ((error as { code?: number }).code === 11000) throw new HttpError(409, "A plan with this key already exists. Revise the existing plan instead.");
    throw error;
  }
  await recordAuditLog(request, {
    action: "white_label.plan_created",
    resource: "white_label_plan",
    resourceId: plan.id,
    after: plan.toObject(),
  });
  response.status(201).json({ plan });
}

export async function updatePartnerPlan(request: AuthenticatedRequest, response: Response) {
  const account = await requirePartnerAccount(request);
  const plan = await WhiteLabelPlanModel.findOne({ _id: request.params.planId, accountId: account._id });
  if (!plan) throw new HttpError(404, "Plan not found.");
  if (plan.status !== "draft") throw new HttpError(409, "Published and archived plans are immutable. Create a revision instead.");
  const current = plan.toObject() as unknown as Record<string, unknown>;
  const patch = (request.body ?? {}) as Record<string, unknown>;
  const mergeSection = (key: string) => ({
    ...((current[key] ?? {}) as Record<string, unknown>),
    ...((patch[key] ?? {}) as Record<string, unknown>),
  });
  const parsed = parsePlanInput({
    ...current,
    ...patch,
    key: plan.key,
    price: mergeSection("price"),
    usagePricing: mergeSection("usagePricing"),
    allowances: mergeSection("allowances"),
    limits: mergeSection("limits"),
    features: mergeSection("features"),
    ...((patch.modelAccess !== undefined || current.modelAccess)
      ? { modelAccess: mergeSection("modelAccess") }
      : {}),
  }, { pruneUnknownModels: patch.modelAccess === undefined });
  verifyPlanAgainstAccount(parsed, account);
  const before = plan.toObject();
  plan.set(parsed);
  await plan.save();
  await recordAuditLog(request, {
    action: "white_label.plan_updated",
    resource: "white_label_plan",
    resourceId: plan.id,
    before,
    after: plan.toObject(),
  });
  response.json({ plan });
}

export async function publishPartnerPlan(request: AuthenticatedRequest, response: Response) {
  const account = await requirePartnerAccount(request);
  const plan = await WhiteLabelPlanModel.findOne({ _id: request.params.planId, accountId: account._id });
  if (!plan) throw new HttpError(404, "Plan not found.");
  if (plan.status !== "draft") throw new HttpError(409, "Only draft plans can be published.");
  const parsed = parsePlanInput(plan.toObject(), { pruneUnknownModels: true });
  verifyPlanAgainstAccount(parsed, account);
  plan.status = "published";
  plan.publishedAt = new Date();
  await plan.save();
  await recordAuditLog(request, {
    action: "white_label.plan_published",
    resource: "white_label_plan",
    resourceId: plan.id,
    after: { key: plan.key, version: plan.version, publishedAt: plan.publishedAt },
  });
  response.json({ plan });
}

export async function revisePartnerPlan(request: AuthenticatedRequest, response: Response) {
  const account = await requirePartnerAccount(request);
  const source = await WhiteLabelPlanModel.findOne({ _id: request.params.planId, accountId: account._id });
  if (!source) throw new HttpError(404, "Plan not found.");
  if (source.status !== "published" && source.status !== "archived") {
    throw new HttpError(409, "Only published or archived plans can be revised.");
  }
  const newest = await WhiteLabelPlanModel.findOne({ accountId: account._id, key: source.key }).sort({ version: -1 });
  if (newest?.status === "draft") throw new HttpError(409, "A draft revision already exists for this plan.");
  const sourceObject = source.toObject() as unknown as Record<string, unknown>;
  delete sourceObject._id;
  delete sourceObject.createdAt;
  delete sourceObject.updatedAt;
  delete sourceObject.publishedAt;
  delete sourceObject.archivedAt;
  if (sourceObject.modelAccess) {
    sourceObject.modelAccess = sanitizeWhiteLabelModelAccess(sourceObject.modelAccess);
  }
  const plan = await WhiteLabelPlanModel.create({
    ...sourceObject,
    version: (newest?.version ?? source.version) + 1,
    status: "draft",
  });
  await recordAuditLog(request, {
    action: "white_label.plan_revision_created",
    resource: "white_label_plan",
    resourceId: plan.id,
    before: { sourcePlanId: source.id, sourceVersion: source.version },
    after: { key: plan.key, version: plan.version },
  });
  response.status(201).json({ plan });
}

export async function archivePartnerPlan(request: AuthenticatedRequest, response: Response) {
  const account = await requirePartnerAccount(request);
  const plan = await WhiteLabelPlanModel.findOne({ _id: request.params.planId, accountId: account._id });
  if (!plan) throw new HttpError(404, "Plan not found.");
  if (plan.status !== "published") throw new HttpError(409, "Only published plans can be archived.");
  plan.status = "archived";
  plan.archivedAt = new Date();
  await plan.save();
  await recordAuditLog(request, {
    action: "white_label.plan_archived",
    resource: "white_label_plan",
    resourceId: plan.id,
    after: { key: plan.key, version: plan.version, archivedAt: plan.archivedAt },
  });
  response.json({ plan });
}

export async function listPartnerCustomers(request: AuthenticatedRequest, response: Response) {
  const account = await requirePartnerAccount(request);
  const page = Math.max(1, Number(request.query.page) || 1);
  const limit = Math.min(100, Math.max(1, Number(request.query.limit) || 25));
  const filter: Record<string, unknown> = { whiteLabelAccountId: account._id };
  const status = String(request.query.status ?? "");
  if (status) filter.lifecycleStatus = status;
  const [organizations, total] = await Promise.all([
    OrganizationModel.find(filter)
      .populate("ownerUserId", "name email emailVerified lastLoginAt")
      .populate("whiteLabelBrandId", "key branding.productName")
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit),
    OrganizationModel.countDocuments(filter),
  ]);
  const orgIds = organizations.map((organization) => organization._id);
  const [subscriptions, wallets] = await Promise.all([
    WhiteLabelSubscriptionModel.find({ orgId: { $in: orgIds } }),
    CreditWalletModel.find({ orgId: { $in: orgIds } }).select("orgId balanceCredits currency").lean(),
  ]);
  const subscriptionByOrg = new Map(subscriptions.map((subscription) => [String(subscription.orgId), subscription]));
  const walletByOrg = new Map(wallets.map((wallet) => [String(wallet.orgId), wallet]));
  response.json({
    customers: organizations.map((organization) => {
      const subscriptionObject = subscriptionByOrg.get(organization.id)?.toObject() ?? null;
      return {
        ...organization.toObject(),
        subscription: subscriptionObject
          ? {
              ...subscriptionObject,
              billingMode: subscriptionObject.billingMode ?? "inherit",
              effectiveBillingMode: effectiveCustomerBillingMode(account, subscriptionObject),
            }
          : null,
        wallet: walletByOrg.get(organization.id) ?? null,
      };
    }),
    pagination: { page, limit, total, pages: Math.ceil(total / limit) || 1 },
  });
}

export async function getPartnerCustomerBilling(request: AuthenticatedRequest, response: Response) {
  const account = await requirePartnerAccount(request);
  const orgId = request.params.orgId;
  if (!Types.ObjectId.isValid(orgId)) throw new HttpError(400, "A valid customer organization ID is required.");
  const organization = await assertCustomerBelongsToAccount(account.id, orgId);
  const subscription = await WhiteLabelSubscriptionModel.findOne({ orgId: organization._id, accountId: account._id }).lean();
  if (!subscription) throw new HttpError(404, "Customer subscription not found.");
  const [wallet, usage, transactions, invoices, rechargeOrders, periodMinutesUsed, assignedPlan, callFinalizationDiagnostics] = await Promise.all([
    ensureCreditWallet(orgId),
    billingUsage(orgId),
    recentCreditTransactions(orgId, 100, true),
    WhiteLabelCustomerInvoiceModel.find({ orgId, accountId: account._id })
      .select("invoiceNumber status totalMinor currency periodStart periodEnd dueAt paidAt createdAt")
      .sort({ createdAt: -1 })
      .limit(12)
      .lean(),
    WhiteLabelRechargeOrderModel.find({ orgId, accountId: account._id, status: "paid" })
      .select("packageName currency amountMinor credits razorpayPaymentId paidAt createdAt")
      .sort({ paidAt: -1, createdAt: -1 })
      .limit(20)
      .lean(),
    whiteLabelPeriodMinutes(orgId, subscription.currentPeriodStart, subscription.currentPeriodEnd),
    WhiteLabelPlanModel.findById(subscription.planId).select("status price.currency").lean(),
    CallDetailRecordModel.find({ ownerId: orgId, status: { $in: ["completed", "failed", "cancelled"] } })
      .select("status durationSeconds terminalFinalizedAt createdAt +terminalFinalizationStatus +terminalFinalizationError +terminalFinalizationDueAt +terminalFinalizationAttempts +terminalFinalizationDeferred +terminalRuntimeClosedAt")
      .sort({ createdAt: -1 })
      .limit(10)
      .lean(),
  ]);
  const includedMinutes = Number((subscription.allowancesSnapshot as Record<string, unknown> | undefined)?.includedMinutes ?? 0);
  response.json({
    customer: {
      id: organization.id,
      name: organization.name,
      slug: organization.slug,
      lifecycleStatus: organization.lifecycleStatus,
      externalCustomerId: organization.externalCustomerId ?? "",
      brandId: String(organization.whiteLabelBrandId ?? ""),
    },
    subscription: {
      id: String(subscription._id),
      planId: String(subscription.planId),
      availablePlanIds: Array.isArray((subscription as { availablePlanIds?: unknown[] }).availablePlanIds) && (subscription as { availablePlanIds?: unknown[] }).availablePlanIds!.length > 0
        ? (subscription as { availablePlanIds: unknown[] }).availablePlanIds.map((pid) => String(pid))
        : [String(subscription.planId)],
      planName: subscription.planNameSnapshot || subscription.planKey,
      planVersion: subscription.planVersion,
      status: subscription.status,
      billingMode: subscription.billingMode ?? "inherit",
      effectiveBillingMode: effectiveCustomerBillingMode(account, subscription),
      currentPeriodStart: subscription.currentPeriodStart,
      currentPeriodEnd: subscription.currentPeriodEnd,
      price: subscription.priceSnapshot,
      allowances: subscription.allowancesSnapshot,
      usagePricing: subscription.usagePricingSnapshot,
      limits: subscription.limitsSnapshot,
      features: subscription.featuresSnapshot,
      modelAccess: sanitizeWhiteLabelModelAccess(subscription.modelAccessSnapshot),
    },
    accountCeilings: {
      limits: account.limits,
      entitlements: account.entitlements,
      modelAccess: sanitizeWhiteLabelModelAccess(account.modelAccess),
    },
    planRecord: assignedPlan ? { status: assignedPlan.status, currency: assignedPlan.price?.currency } : null,
    wallet: { balanceCredits: wallet.balanceCredits, currency: wallet.currency },
    usage,
    periodUsage: {
      minutesUsed: Math.round(periodMinutesUsed * 100) / 100,
      minutesRemaining: Math.max(0, Math.round((includedMinutes - periodMinutesUsed) * 100) / 100),
    },
    models: whiteLabelModelCatalogForAccess(
      (subscription.modelAccessSnapshot ?? account.modelAccess) as WhiteLabelModelAccess | undefined,
    ),
    transactions,
    invoices,
    rechargeOrders,
    callFinalizationDiagnostics,
  });
}

export async function grantPartnerCustomerCredits(request: AuthenticatedRequest, response: Response) {
  const account = await requirePartnerAccount(request);
  const orgId = request.params.orgId;
  if (!Types.ObjectId.isValid(orgId)) throw new HttpError(400, "A valid customer organization ID is required.");
  const organization = await assertCustomerBelongsToAccount(account.id, orgId);
  const requestedAmount = decimal(request.body.amountCredits, "Credit amount", 0.01, 1_000_000_000);
  const requestedCurrency = String(request.body.currency ?? "").trim().toUpperCase();
  const mode = String(request.body.mode ?? "add").trim().toLowerCase() === "set" ? "set" : "add";
  const reason = text(request.body.reason, "Credit grant reason", 8, 500);
  const idempotencyKey = randomBytes(24).toString("hex");
  const wallet = await ensureCreditWallet(String(organization._id));
  const walletCurrency = wallet.currency === "INR" ? "INR" : "USD";
  const targetCurrency = requestedCurrency === "INR" || requestedCurrency === "USD" ? requestedCurrency : walletCurrency;
  const amountCredits = convertWalletAmount(
    requestedAmount,
    walletCurrencyConversionRate(targetCurrency, walletCurrency),
  );
  const transaction = mode === "set"
    ? await setCreditWalletBalance({
        orgId: String(organization._id),
        balanceCredits: amountCredits,
        currency: walletCurrency,
        idempotencyKey: `white-label-partner-set:${idempotencyKey}`,
        description: `Partner set wallet balance (${targetCurrency} ${requestedAmount}): ${reason}`,
      })
    : await recordCreditTopUp({
        orgId: String(organization._id),
        amountCredits,
        category: "adjustment",
        paymentProvider: "internal",
        idempotencyKey: `white-label-partner-grant:${idempotencyKey}`,
        description: `Partner credit grant (${targetCurrency} ${requestedAmount}): ${reason}`,
      });
  await recordAuditLog(request, {
    action: "white_label.customer_credits_granted",
    resource: "credit_wallet",
    resourceId: String(wallet._id),
    orgId: String(organization._id),
    before: { balanceCredits: wallet.balanceCredits, currency: walletCurrency },
    after: { balanceCredits: transaction.balanceAfterCredits, currency: transaction.currency, amountCredits: transaction.amountCredits, reason },
  });
  response.status(201).json({
    amountCredits: transaction.amountCredits,
    balanceAfterCredits: transaction.balanceAfterCredits,
    currency: transaction.currency,
  });
}

export async function deletePartnerCustomer(request: AuthenticatedRequest, response: Response) {
  const account = await requirePartnerAccount(request);
  const orgId = request.params.orgId;
  if (!Types.ObjectId.isValid(orgId)) throw new HttpError(400, "A valid customer organization ID is required.");

  const organization = await assertCustomerBelongsToAccount(account.id, orgId);

  const ownerUserId = organization.ownerUserId;
  const snapshot = {
    name: organization.name,
    slug: organization.slug,
    ownerUserId: String(ownerUserId),
    externalCustomerId: organization.externalCustomerId,
  };
  const session = await startSession();
  try {
    await session.withTransaction(async () => {
      const deleted = await OrganizationModel.deleteOne({
        _id: organization._id,
        whiteLabelAccountId: account._id,
      }, { session });
      if (deleted.deletedCount !== 1) throw new HttpError(409, "Customer changed while it was being deleted. Refresh and try again.");

      await Promise.all([
        OrganizationMemberModel.deleteMany({ orgId: organization._id }, { session }),
        OrganizationInvitationModel.deleteMany({ orgId: organization._id }, { session }),
        WhiteLabelSubscriptionModel.deleteOne({ orgId: organization._id, accountId: account._id }, { session }),
      ]);

      await WhiteLabelAccountModel.updateOne(
        { _id: account._id, "usage.customerOrganizations": { $gt: 0 } },
        { $inc: { "usage.customerOrganizations": -1 } },
        { session },
      );

      const [hasMemberships, hasOwnedOrganizations] = await Promise.all([
        OrganizationMemberModel.exists({ userId: ownerUserId }).session(session),
        OrganizationModel.exists({ ownerUserId }).session(session),
      ]);
      if (!hasMemberships && !hasOwnedOrganizations) {
        await Promise.all([
          AuthSessionModel.deleteMany({ userId: ownerUserId }, { session }),
          UserModel.deleteOne({ _id: ownerUserId }, { session }),
        ]);
      }
    }, { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" } });
  } finally {
    await session.endSession();
  }

  await recordAuditLog(request, {
    action: "white_label.customer_deleted",
    resource: "organization",
    resourceId: orgId,
    before: snapshot,
    after: { deleted: true },
  });
  response.status(204).end();
}

export async function provisionPartnerCustomer(request: AuthenticatedRequest, response: Response) {
  const account = await requirePartnerAccount(request);
  if (account.status !== "active") throw new HttpError(409, "The white-label account must be active before customers can be provisioned.");
  const organizationName = text(request.body.organizationName, "Organization name", 2, 100);
  const ownerEmail = validateEmail(request.body.ownerEmail, "Owner email", false);
  const ownerName = text(request.body.ownerName ?? ownerEmail.split("@")[0], "Owner name", 2, 80);
  const externalCustomerId = optionalText(request.body.externalCustomerId, 200);
  const billingMode = parseCustomerBillingMode(request.body.billingMode);
  const effectiveBillingMode = effectiveCustomerBillingMode(account, { billingMode });
  const isRetailMode = effectiveBillingMode === "retail";
  const initialCreditsProvided = own(request.body, "initialCredits")
    && request.body.initialCredits !== ""
    && request.body.initialCredits !== null
    && request.body.initialCredits !== undefined;
  const initialCreditsOverride = initialCreditsProvided
    ? decimal(request.body.initialCredits, "Initial credits", 0, 1_000_000_000)
    : undefined;
  const brandId = String(request.body.brandId ?? "");
  const planId = String(request.body.planId ?? "");
  if (!Types.ObjectId.isValid(brandId) || !Types.ObjectId.isValid(planId)) {
    throw new HttpError(400, "A valid brand and plan are required.");
  }
  const [owner, brand, plan] = await Promise.all([
    UserModel.findOne({ email: ownerEmail }).select("+passwordHash +googleSubject"),
    WhiteLabelBrandModel.findOne({ _id: brandId, accountId: account._id, status: "published" }),
    WhiteLabelPlanModel.findOne({ _id: planId, accountId: account._id, status: "published" }),
  ]);
  if (!brand) throw new HttpError(404, "Published brand not found.");
  if (!plan) throw new HttpError(404, "Published plan not found.");
  verifyPlanAgainstAccount(parsePlanInput(plan.toObject(), { pruneUnknownModels: true }), account);
  const activeDomain = await WhiteLabelDomainModel.findOne({
    accountId: account._id,
    brandId: brand._id,
    kind: "app",
    status: "active",
  }).sort({ activatedAt: 1 });
  if (!activeDomain) throw new HttpError(409, "Activate an app domain for this brand before provisioning customers.");
  const ownerId = owner?._id ?? new Types.ObjectId();
  const existing = await OrganizationModel.exists({ ownerUserId: ownerId, whiteLabelAccountId: account._id });
  if (existing) throw new HttpError(409, "This owner already has a customer organization under your account.");
  const baseSnapshots = publicPlanSnapshot(
    plan,
    account.modelAccess as WhiteLabelModelAccess | undefined,
  );
  const { snapshots, hasPricingOverride } = applyCustomerSnapshotOverrides(
    baseSnapshots as unknown as Parameters<typeof applyCustomerSnapshotOverrides>[0],
    (request.body ?? {}) as Record<string, unknown>,
    account,
  );
  if (hasPricingOverride && !account.entitlements!.customCustomerPricing) {
    throw new HttpError(403, "Custom customer pricing is not included in the platform contract.");
  }
  if (isRetailMode && account.retailBilling?.transferMode === "full_amount" && snapshots.price.currency !== "INR") {
    throw new HttpError(409, "Razorpay Route full-amount settlement supports INR customer plans only.");
  }
  if (isRetailMode && Number(account.retailBilling?.taxRateBps ?? 0) > 0 && snapshots.price.taxBehavior === "unspecified") {
    throw new HttpError(409, "Set this customer's tax behavior before using retail tax.");
  }
  const hasExistingCredentials = Boolean(owner?.emailVerified || owner?.passwordHash || owner?.googleSubject);
  const slug = `${normalizeSlug(organizationName, "customer").slice(0, 48)}-${randomBytes(4).toString("hex")}`;
  const session = await startSession();
  const organizationId = new Types.ObjectId();
  const subscriptionId = new Types.ObjectId();
  const activationToken = hasExistingCredentials ? "" : randomBytes(32).toString("hex");
  const activationExpiresAt = activationToken ? new Date(Date.now() + 72 * 60 * 60 * 1000) : undefined;
  try {
    await session.withTransaction(async () => {
      const reserved = await WhiteLabelAccountModel.findOneAndUpdate(
        {
          _id: account._id,
          status: "active",
          "usage.customerOrganizations": { $lt: account.limits!.customerOrganizations },
        },
        { $inc: { "usage.customerOrganizations": 1 } },
        { new: true, session },
      );
      if (!reserved) throw new HttpError(409, "Customer organization limit reached.");
      if (!owner) {
        await UserModel.create([{
          _id: ownerId,
          name: ownerName,
          email: ownerEmail,
          emailVerified: false,
          passwordResetTokenHash: createHash("sha256").update(activationToken).digest("hex"),
          passwordResetExpires: activationExpiresAt,
        }], { session });
      } else if (activationToken) {
        await UserModel.updateOne(
          { _id: ownerId },
          {
            $set: {
              name: ownerName,
              passwordResetTokenHash: createHash("sha256").update(activationToken).digest("hex"),
              passwordResetExpires: activationExpiresAt,
            },
          },
          { session },
        );
      }
      await OrganizationModel.create([{
        _id: organizationId,
        name: organizationName,
        slug,
        ownerUserId: ownerId,
        whiteLabelAccountId: account._id,
        whiteLabelBrandId: brand._id,
        lifecycleStatus: "active",
        provisioningSource: "partner",
        externalCustomerId,
        plan: "free",
      }], { session });
      await OrganizationMemberModel.create([{
        orgId: organizationId,
        userId: ownerId,
        role: "owner",
      }], { session });
      const now = new Date();
      const trialEndsAt = plan.price!.trialDays
        ? new Date(now.getTime() + plan.price!.trialDays * 24 * 60 * 60_000)
        : undefined;
      const availablePlanIds = await resolveCustomerAvailablePlanIds(
        request.body.availablePlanIds,
        plan._id,
        account._id,
        snapshots.price.currency,
      );
      await WhiteLabelSubscriptionModel.create([{
        _id: subscriptionId,
        accountId: account._id,
        brandId: brand._id,
        orgId: organizationId,
        planId: plan._id,
        availablePlanIds,
        planKey: plan.key,
        planNameSnapshot: plan.name,
        planVersion: plan.version,
        status: trialEndsAt ? "trialing" : isRetailMode ? "incomplete" : "active",
        billingMode,
        priceSnapshot: snapshots.price,
        usagePricingSnapshot: snapshots.usagePricing,
        allowancesSnapshot: snapshots.allowances,
        limitsSnapshot: snapshots.limits,
        featuresSnapshot: snapshots.features,
        modelAccessSnapshot: snapshots.modelAccess,
        provider: isRetailMode ? "razorpay" : "internal",
        currentPeriodStart: now,
        currentPeriodEnd: trialEndsAt ?? nextPlanPeriod(now, snapshots.price.interval),
        trialEndsAt,
      }], { session });
    }, { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" } });
  } finally {
    await session.endSession();
  }
  const [organization, subscription] = await Promise.all([
    OrganizationModel.findById(organizationId),
    WhiteLabelSubscriptionModel.findById(subscriptionId),
  ]);
  if (!organization || !subscription) throw new Error("Customer provisioning transaction completed without a result.");
  await ensureCreditWallet(organization.id);
  const includedCredits = initialCreditsOverride ?? Number(snapshots.allowances?.includedCredits ?? 0);
  if (includedCredits > 0 && (!isRetailMode || subscription.status === "trialing")) {
    await recordCreditTopUp({
      orgId: organization.id,
      amountCredits: includedCredits,
      paymentProvider: "internal",
      idempotencyKey: `white-label-subscription:${subscription.id}:initial-allowance`,
      description: `${plan.name} included voice credits`,
    });
  }
  const activationUrl = activationToken
    ? `https://${activeDomain.hostname}/reset-password?token=${activationToken}`
    : `https://${activeDomain.hostname}/login`;
  const emailContent = customerActivationEmail({
    brand: emailBrandFromDocument(brand),
    organizationName,
    recipientName: ownerName,
    activationUrl,
    expiresAt: activationExpiresAt,
    existingAccount: hasExistingCredentials,
  });
  let emailDeliveryStatus: "sent" | "preview" | "failed" = "failed";
  try {
    const delivery = await sendTransactionalEmail({
      userId: String(ownerId),
      to: ownerEmail,
      replyTo: brand.support!.email || undefined,
      fromName: brand.email!.fromName || brand.branding!.productName,
      fromAddress: brand.email!.sendingDomainStatus === "verified"
        ? brand.email!.fromAddress || undefined
        : undefined,
      resendApiKey: readWhiteLabelResendKey(brand.email!.resendApiKey) || undefined,
      requireVerifiedFromAddress: true,
      kind: "invitation",
      ...emailContent,
    });
    emailDeliveryStatus = delivery.status;
  } catch (error) {
    console.error("Customer activation email delivery failed.", error);
  }
  await recordAuditLog(request, {
    action: "white_label.customer_provisioned",
    resource: "organization",
    resourceId: organization.id,
    after: {
      organizationId: organization.id,
      ownerEmail,
      brandId: brand.id,
      planId: plan.id,
      planVersion: plan.version,
    },
  });
  response.status(201).json({
    organization,
    subscription,
    emailDeliveryStatus,
    existingAccount: hasExistingCredentials,
    ...((!hasExistingCredentials || emailDeliveryStatus !== "sent") ? { activationUrl } : {}),
  });
}

export async function resendPartnerCustomerActivation(request: AuthenticatedRequest, response: Response) {
  const account = await requirePartnerAccount(request);
  if (account.status !== "active") {
    throw new HttpError(409, "The white-label account must be active before inviting customers.");
  }
  const orgId = request.params.orgId;
  if (!Types.ObjectId.isValid(orgId)) {
    throw new HttpError(400, "A valid customer organization ID is required.");
  }
  const organization = await assertCustomerBelongsToAccount(account.id, orgId);
  const [owner, brand] = await Promise.all([
    UserModel.findById(organization.ownerUserId).select("+passwordHash +googleSubject"),
    WhiteLabelBrandModel.findOne({ _id: organization.whiteLabelBrandId, accountId: account._id }),
  ]);
  if (!owner) throw new HttpError(404, "Customer owner account not found.");
  if (!brand) throw new HttpError(404, "Customer brand not found.");
  const activeDomain = await WhiteLabelDomainModel.findOne({
    accountId: account._id,
    brandId: brand._id,
    kind: "app",
    status: "active",
  }).sort({ activatedAt: 1 });
  if (!activeDomain) {
    throw new HttpError(409, "Activate an app domain for this brand before sending customer login links.");
  }

  const hasExistingCredentials = Boolean(owner.emailVerified || owner.passwordHash || owner.googleSubject);
  const activationToken = hasExistingCredentials ? "" : randomBytes(32).toString("hex");
  const activationExpiresAt = activationToken ? new Date(Date.now() + 72 * 60 * 60 * 1000) : undefined;
  if (activationToken) {
    owner.passwordResetTokenHash = createHash("sha256").update(activationToken).digest("hex");
    owner.passwordResetExpires = activationExpiresAt;
    await owner.save();
  }

  const activationUrl = activationToken
    ? `https://${activeDomain.hostname}/reset-password?token=${activationToken}`
    : `https://${activeDomain.hostname}/login`;
  const emailContent = customerActivationEmail({
    brand: emailBrandFromDocument(brand),
    organizationName: organization.name,
    recipientName: owner.name,
    activationUrl,
    expiresAt: activationExpiresAt,
    existingAccount: hasExistingCredentials,
  });
  let emailDeliveryStatus: "sent" | "preview" | "failed" = "failed";
  try {
    const delivery = await sendTransactionalEmail({
      userId: owner.id,
      to: owner.email,
      replyTo: brand.support!.email || undefined,
      fromName: brand.email!.fromName || brand.branding!.productName,
      fromAddress: brand.email!.sendingDomainStatus === "verified"
        ? brand.email!.fromAddress || undefined
        : undefined,
      resendApiKey: readWhiteLabelResendKey(brand.email!.resendApiKey) || undefined,
      requireVerifiedFromAddress: true,
      kind: "invitation",
      ...emailContent,
    });
    emailDeliveryStatus = delivery.status;
  } catch (error) {
    console.error("Customer activation resend failed.", error);
  }

  await recordAuditLog(request, {
    action: "white_label.customer_activation_resent",
    resource: "organization",
    resourceId: organization.id,
    after: { ownerEmail: owner.email, existingAccount: hasExistingCredentials, emailDeliveryStatus },
  });

  response.json({
    emailDeliveryStatus,
    activationUrl,
    alreadyActivated: hasExistingCredentials,
  });
}

export async function updatePartnerCustomerStatus(request: AuthenticatedRequest, response: Response) {
  const account = await requirePartnerAccount(request);
  const status = String(request.body.status ?? "");
  const reason = String(request.body.reason ?? "").trim();
  if (status !== "active" && status !== "suspended") throw new HttpError(400, "Status must be active or suspended.");
  if (reason.length < 8 || reason.length > 2_000) throw new HttpError(400, "A reason of at least 8 characters is required.");
  const organization = await assertCustomerBelongsToAccount(account.id, request.params.orgId);
  if (organization.lifecycleStatus === "archived") throw new HttpError(409, "Archived customers cannot be reactivated.");
  const before = { lifecycleStatus: organization.lifecycleStatus };
  organization.lifecycleStatus = status;
  await organization.save();
  await recordAuditLog(request, {
    action: `white_label.customer_${status}`,
    resource: "organization",
    resourceId: organization.id,
    before,
    after: { lifecycleStatus: organization.lifecycleStatus, reason },
  });
  response.json({ organization });
}

export async function updatePartnerCustomerSubscription(request: AuthenticatedRequest, response: Response) {
  const account = await requirePartnerAccount(request);
  const organization = await assertCustomerBelongsToAccount(account.id, request.params.orgId);
  const status = String(request.body.status ?? "");
  const reason = String(request.body.reason ?? "").trim();
  if (!["active", "past_due", "paused", "cancelled"].includes(status)) {
    throw new HttpError(400, "Subscription status must be active, past_due, paused, or cancelled.");
  }
  if (reason.length < 8 || reason.length > 2_000) throw new HttpError(400, "A reason of at least 8 characters is required.");
  const subscription = await WhiteLabelSubscriptionModel.findOne({ orgId: organization._id, accountId: account._id });
  if (!subscription) throw new HttpError(404, "Customer subscription not found.");
  const isRetailMode = effectiveCustomerBillingMode(account, subscription) === "retail";
  if (status === "active" && isRetailMode) {
    throw new HttpError(403, "Retail subscriptions require verified payment before activation.");
  }
  const before = subscription.toObject();
  const wasActive = subscription.status === "active";
  subscription.status = status as typeof subscription.status;
  let renewalCreditGrant: { amountCredits: number; balanceAfterCredits: number } | undefined;
  let renewalAllowance: { amountCredits: number; periodStart: Date } | undefined;
  if (status === "active") {
    if (wasActive) throw new HttpError(409, "This subscription is already active.");
    const now = new Date();
    const price = (subscription.priceSnapshot ?? {}) as Record<string, unknown>;
    subscription.currentPeriodStart = now;
    subscription.currentPeriodEnd = nextPlanPeriod(now, price.interval);
    subscription.trialEndsAt = undefined;
    subscription.cancelAtPeriodEnd = false;
    subscription.cancelledAt = undefined;
    subscription.cancellationReason = "";
    const allowance = (subscription.allowancesSnapshot ?? {}) as Record<string, unknown>;
    const includedCredits = Number(allowance.includedCredits ?? 0);
    if (!isRetailMode && price.billingType !== "permanent" && includedCredits > 0) {
      renewalAllowance = { amountCredits: includedCredits, periodStart: now };
    }
  } else if (status === "cancelled") {
    subscription.cancelledAt = new Date();
    subscription.cancellationReason = reason;
  }
  await subscription.save();
  if (renewalAllowance) {
    const transaction = await recordCreditTopUp({
      orgId: String(organization._id),
      amountCredits: renewalAllowance.amountCredits,
      category: "adjustment",
      paymentProvider: "internal",
      idempotencyKey: `white-label-subscription:${subscription.id}:renewal:${renewalAllowance.periodStart.toISOString()}`,
      description: `${subscription.planNameSnapshot} included voice credits renewal`,
    });
    renewalCreditGrant = {
      amountCredits: transaction.amountCredits,
      balanceAfterCredits: transaction.balanceAfterCredits,
    };
  }
  await recordAuditLog(request, {
    action: `white_label.subscription_${status}`,
    resource: "white_label_subscription",
    resourceId: subscription.id,
    before,
    after: { ...subscription.toObject(), reason, renewalCreditGrant, adminOverride: isRetailMode && status === "active" },
  });
  response.json({ subscription, renewalCreditGrant });
}

export async function updatePartnerCustomerPlan(request: AuthenticatedRequest, response: Response) {
  const account = await requirePartnerAccount(request);
  if (!account.entitlements!.customCustomerPricing) throw new HttpError(403, "Custom customer pricing is not included.");
  const organization = await assertCustomerBelongsToAccount(account.id, request.params.orgId);
  const planId = String(request.body.planId ?? "");
  const reason = String(request.body.reason ?? "").trim() || "Partner updated customer plan";
  if (!Types.ObjectId.isValid(planId)) throw new HttpError(400, "A valid published plan is required.");
  if (reason.length > 2_000) throw new HttpError(400, "Reason must be 2,000 characters or fewer.");
  let subscription = await WhiteLabelSubscriptionModel.findOne({ orgId: organization._id, accountId: account._id });
  const plan = await WhiteLabelPlanModel.findOne({ _id: planId, accountId: account._id, status: "published" });
  if (!subscription) throw new HttpError(404, "Customer subscription not found.");
  if (!plan) throw new HttpError(404, "Published plan not found.");
  verifyPlanAgainstAccount(parsePlanInput(plan.toObject(), { pruneUnknownModels: true }), account);

  const currentCurrency = String((subscription.priceSnapshot as Record<string, unknown>)?.currency ?? "USD").toUpperCase();
  const nextCurrency = String(plan.price!.currency).toUpperCase();
  const currencyChanged = currentCurrency !== nextCurrency;
  if (currencyChanged && request.body.migrateWalletCurrency !== true) {
    throw new HttpError(409, `This plan is billed in ${nextCurrency}, while the customer wallet is ${currentCurrency}. Confirm wallet currency migration to continue.`);
  }
  const conversionRate = currencyChanged ? walletCurrencyConversionRate(currentCurrency, nextCurrency) : 1;
  await ensureCreditWallet(String(organization._id));

  const snapshots = publicPlanSnapshot(plan, account.modelAccess as WhiteLabelModelAccess | undefined);
  const before = subscription.toObject();
  const includedCredits = Number(snapshots.allowances.includedCredits ?? 0);
  const session = await startSession();
  let planChanged = false;
  let creditGrant: { amountCredits: number; balanceAfterCredits: number } | undefined;
  let walletMigration: {
    fromCurrency: string;
    toCurrency: string;
    fxRate: number;
    balanceBefore: number;
    balanceAfter: number;
    autoReloadDisabled: boolean;
  } | undefined;
  try {
    await session.withTransaction(async () => {
      planChanged = false;
      creditGrant = undefined;
      const currentSubscription = await WhiteLabelSubscriptionModel.findOne({
        _id: subscription!._id,
        orgId: organization._id,
        accountId: account._id,
      }).session(session);
      if (!currentSubscription) throw new HttpError(404, "Customer subscription not found.");
      if (
        String(currentSubscription.planId) !== String(subscription!.planId)
        || currentSubscription.planVersion !== subscription!.planVersion
        || String(((currentSubscription.priceSnapshot ?? {}) as Record<string, unknown>).currency ?? "USD").toUpperCase() !== currentCurrency
      ) {
        throw new HttpError(409, "The customer's plan changed. Reload the customer list and try again.");
      }

      const isRetailMode = effectiveCustomerBillingMode(account, currentSubscription) === "retail";
      if (currencyChanged) {
        if (isRetailMode) {
          const pendingInvoice = await WhiteLabelCustomerInvoiceModel.exists({
            orgId: organization._id,
            accountId: account._id,
            status: { $in: ["open", "past_due", "disputed"] },
          }).session(session);
          if (pendingInvoice) {
            throw new HttpError(409, "Settle or void the customer's open invoice before changing billing currency.");
          }
        }
        const wallet = await CreditWalletModel.findOne({ orgId: String(organization._id) }).session(session);
        if (!wallet) throw new HttpError(404, "Customer wallet not found.");
        if (String(wallet.currency).toUpperCase() !== currentCurrency) {
          throw new HttpError(409, "The customer's wallet currency changed. Reload the customer and try again.");
        }
        const balanceBefore = Number(wallet.balanceCredits ?? 0);
        walletMigration = {
          fromCurrency: currentCurrency,
          toCurrency: nextCurrency,
          fxRate: conversionRate,
          balanceBefore,
          balanceAfter: convertWalletAmount(balanceBefore, conversionRate),
          autoReloadDisabled: Boolean(wallet.autoReloadEnabled),
        };
        wallet.balanceCredits = walletMigration.balanceAfter;
        wallet.lifetimePurchasedCredits = convertWalletAmount(Number(wallet.lifetimePurchasedCredits ?? 0), conversionRate);
        wallet.reloadThresholdCredits = convertWalletAmount(Number(wallet.reloadThresholdCredits ?? 0), conversionRate);
        wallet.reloadAmountCredits = Math.max(1, convertWalletAmount(Number(wallet.reloadAmountCredits ?? 0), conversionRate));
        wallet.lastPaymentAmountCredits = convertWalletAmount(Number(wallet.lastPaymentAmountCredits ?? 0), conversionRate);
        wallet.currency = nextCurrency;
        wallet.autoReloadEnabled = false;
        wallet.lastCheckedAt = new Date();
        await wallet.save({ session });
      }

      const currentPriceSnapshot = (currentSubscription.priceSnapshot ?? {}) as Record<string, unknown>;
      const currentAllowanceSnapshot = (currentSubscription.allowancesSnapshot ?? {}) as Record<string, unknown>;
      planChanged = String(currentSubscription.planId) !== String(plan._id)
        || currentSubscription.planKey !== plan.key
        || currentSubscription.planNameSnapshot !== plan.name
        || currentSubscription.planVersion !== plan.version
        || String(currentPriceSnapshot.currency ?? "").toUpperCase() !== nextCurrency
        || Number(currentPriceSnapshot.recurringAmountMinor ?? -1) !== Number(snapshots.price.recurringAmountMinor ?? 0)
        || String(currentPriceSnapshot.billingType ?? "subscription") !== String(snapshots.price.billingType ?? "subscription")
        || String(currentPriceSnapshot.interval ?? "month") !== String(snapshots.price.interval ?? "month")
        || Number(currentPriceSnapshot.setupFeeMinor ?? 0) !== Number(snapshots.price.setupFeeMinor ?? 0)
        || Number(currentPriceSnapshot.trialDays ?? 0) !== Number(snapshots.price.trialDays ?? 0)
        || String(currentPriceSnapshot.taxBehavior ?? "unspecified") !== String(snapshots.price.taxBehavior ?? "unspecified")
        || Number(currentAllowanceSnapshot.includedCredits ?? -1) !== Number(snapshots.allowances.includedCredits ?? 0)
        || Number(currentAllowanceSnapshot.includedMinutes ?? -1) !== Number(snapshots.allowances.includedMinutes ?? 0);
      currentSubscription.planId = plan._id;
      currentSubscription.planKey = plan.key;
      currentSubscription.planNameSnapshot = plan.name;
      currentSubscription.planVersion = plan.version;
      currentSubscription.priceSnapshot = snapshots.price;
      currentSubscription.usagePricingSnapshot = snapshots.usagePricing;
      currentSubscription.allowancesSnapshot = snapshots.allowances;
      currentSubscription.limitsSnapshot = snapshots.limits;
      currentSubscription.featuresSnapshot = snapshots.features;
      currentSubscription.modelAccessSnapshot = snapshots.modelAccess;
      await currentSubscription.save({ session });

      if (planChanged && includedCredits > 0 && (effectiveCustomerBillingMode(account, currentSubscription) !== "retail" || currentSubscription.status === "trialing")) {
        const paymentClaimKey = `internal:white-label-plan-assignment:${currentSubscription.id}:${plan.id}`;
        const existingGrant = await BillingTransactionModel.findOne({ paymentClaimKey })
          .select("+paymentClaimKey")
          .session(session)
          .lean();
        if (existingGrant) {
          creditGrant = {
            amountCredits: existingGrant.amountCredits,
            balanceAfterCredits: existingGrant.balanceAfterCredits,
          };
        } else {
          const wallet = await CreditWalletModel.findOneAndUpdate(
            { orgId: String(organization._id), currency: nextCurrency },
            {
              $inc: { balanceCredits: includedCredits, lifetimePurchasedCredits: includedCredits },
              $set: {
                paymentProvider: "internal",
                lastPaymentStatus: "success",
                lastPaymentAmountCredits: includedCredits,
                lastPaymentAt: new Date(),
                lastCheckedAt: new Date(),
              },
            },
            { new: true, runValidators: true, session },
          );
          if (!wallet) throw new HttpError(409, "The customer wallet is not aligned with the selected plan currency.");
          const [grant] = await BillingTransactionModel.create([{
            orgId: String(organization._id),
            type: "topup",
            category: "adjustment",
            amountCredits: includedCredits,
            currency: wallet.currency,
            description: `${plan.name} included voice credits`,
            paymentClaimKey,
            balanceAfterCredits: wallet.balanceCredits,
          }], { session });
          creditGrant = {
            amountCredits: grant.amountCredits,
            balanceAfterCredits: grant.balanceAfterCredits,
          };
        }
      }
      subscription = currentSubscription;
    }, { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" } });
  } finally {
    await session.endSession();
  }

  await recordAuditLog(request, {
    action: "white_label.customer_plan_updated",
    resource: "white_label_subscription",
    resourceId: subscription.id,
    before,
    after: { ...subscription.toObject(), reason, creditGrant, walletMigration },
  });
  response.json({ subscription, creditGrant, walletMigration });
}

export async function updatePartnerCustomerConfig(request: AuthenticatedRequest, response: Response) {
  const account = await requirePartnerAccount(request);
  const organization = await assertCustomerBelongsToAccount(account.id, request.params.orgId);
  const body = (request.body ?? {}) as Record<string, unknown>;
  const reason = optionalText(body.reason, 2_000) || "Partner updated customer configuration";

  let subscription = await WhiteLabelSubscriptionModel.findOne({ orgId: organization._id, accountId: account._id });
  if (!subscription) throw new HttpError(404, "Customer subscription not found.");
  const beforeOrg = organization.toObject();
  const beforeSub = subscription.toObject();

  if (own(body, "organizationName")) {
    organization.name = text(body.organizationName, "Organization name", 2, 100);
  }
  if (own(body, "externalCustomerId")) {
    organization.externalCustomerId = optionalText(body.externalCustomerId, 200);
  }
  if (own(body, "lifecycleStatus")) {
    const nextLifecycle = String(body.lifecycleStatus ?? "");
    if (nextLifecycle !== "active" && nextLifecycle !== "suspended") {
      throw new HttpError(400, "Customer lifecycle status must be active or suspended.");
    }
    if (organization.lifecycleStatus === "archived") {
      throw new HttpError(409, "Archived customers cannot be reactivated.");
    }
    organization.lifecycleStatus = nextLifecycle;
  }

  const nextBillingMode = own(body, "billingMode")
    ? parseCustomerBillingMode(body.billingMode)
    : ((subscription.billingMode as "inherit" | "manual" | "recharge" | "retail" | undefined) ?? "inherit");
  const nextEffectiveMode = effectiveCustomerBillingMode(account, { billingMode: nextBillingMode });
  const isRetailMode = nextEffectiveMode === "retail";

  const requestedPlanId = own(body, "planId") && body.planId ? String(body.planId) : "";
  if (requestedPlanId && !Types.ObjectId.isValid(requestedPlanId)) {
    throw new HttpError(400, "A valid published plan is required.");
  }
  const planChanged = Boolean(requestedPlanId && requestedPlanId !== String(subscription.planId));
  const targetPlan = planChanged
    ? await WhiteLabelPlanModel.findOne({ _id: requestedPlanId, accountId: account._id, status: "published" })
    : null;
  if (planChanged) {
    if (!targetPlan) throw new HttpError(404, "Published plan not found.");
    verifyPlanAgainstAccount(parsePlanInput(targetPlan.toObject(), { pruneUnknownModels: true }), account);
  }

  const baseSnapshots = targetPlan
    ? publicPlanSnapshot(targetPlan, account.modelAccess as WhiteLabelModelAccess | undefined)
    : {
        price: ((subscription.priceSnapshot ?? {}) as Record<string, unknown>),
        usagePricing: ((subscription.usagePricingSnapshot ?? {}) as Record<string, unknown>),
        allowances: ((subscription.allowancesSnapshot ?? {}) as Record<string, unknown>),
        limits: ((subscription.limitsSnapshot ?? {}) as Record<string, unknown>),
        features: ((subscription.featuresSnapshot ?? {}) as Record<string, unknown>),
        modelAccess: subscription.modelAccessSnapshot as WhiteLabelModelAccess | undefined,
      };

  const { snapshots, hasPricingOverride } = applyCustomerSnapshotOverrides(
    baseSnapshots as unknown as Parameters<typeof applyCustomerSnapshotOverrides>[0],
    body,
    account,
  );
  if (hasPricingOverride && !account.entitlements!.customCustomerPricing) {
    throw new HttpError(403, "Custom customer pricing is not included in the platform contract.");
  }
  if (isRetailMode && account.retailBilling?.transferMode === "full_amount" && snapshots.price.currency !== "INR") {
    throw new HttpError(409, "Razorpay Route full-amount settlement supports INR customer plans only.");
  }
  if (isRetailMode && Number(account.retailBilling?.taxRateBps ?? 0) > 0 && snapshots.price.taxBehavior === "unspecified") {
    throw new HttpError(409, "Set this customer's tax behavior before using retail tax.");
  }

  let nextSubStatus = subscription.status;
  if (own(body, "subscriptionStatus") && body.subscriptionStatus) {
    const requestedStatus = String(body.subscriptionStatus);
    if (!["trialing", "active", "past_due", "paused", "cancelled"].includes(requestedStatus)) {
      throw new HttpError(400, "Subscription status must be trialing, active, past_due, paused, or cancelled.");
    }
    if (requestedStatus === "active" && isRetailMode && subscription.status !== "active") {
      throw new HttpError(403, "Retail subscriptions require verified payment before activation.");
    }
    nextSubStatus = requestedStatus as typeof subscription.status;
  } else if (!isRetailMode && subscription.status === "incomplete") {
    nextSubStatus = "active";
  }

  let nextPeriodEnd = subscription.currentPeriodEnd;
  if (own(body, "currentPeriodEnd") && body.currentPeriodEnd) {
    const parsedEnd = new Date(String(body.currentPeriodEnd));
    if (Number.isNaN(parsedEnd.getTime())) throw new HttpError(400, "Subscription period end date is invalid.");
    nextPeriodEnd = parsedEnd;
  }

  const currentCurrency = String(((subscription.priceSnapshot ?? {}) as Record<string, unknown>).currency ?? "USD").toUpperCase();
  const nextCurrency = snapshots.price.currency.toUpperCase();
  const currencyChanged = currentCurrency !== nextCurrency;
  if (currencyChanged && body.migrateWalletCurrency !== true) {
    throw new HttpError(409, `This configuration bills in ${nextCurrency}, while the customer wallet is ${currentCurrency}. Confirm wallet currency migration to continue.`);
  }
  const conversionRate = currencyChanged ? walletCurrencyConversionRate(currentCurrency, nextCurrency) : 1;
  await ensureCreditWallet(String(organization._id));

  let walletMigration: {
    fromCurrency: string;
    toCurrency: string;
    fxRate: number;
    balanceBefore: number;
    balanceAfter: number;
    autoReloadDisabled: boolean;
  } | undefined;
  let creditGrant: { amountCredits: number; balanceAfterCredits: number } | undefined;

  const previousPlanId = String(subscription.planId);
  const effectivePrimaryPlanId = targetPlan ? targetPlan._id : subscription.planId;
  const resolvedAvailablePlanIds = own(body, "availablePlanIds")
    ? await resolveCustomerAvailablePlanIds(body.availablePlanIds, effectivePrimaryPlanId, account._id, nextCurrency)
    : targetPlan
      ? await resolveCustomerAvailablePlanIds(
          Array.isArray((subscription as { availablePlanIds?: unknown[] }).availablePlanIds)
            ? (subscription as { availablePlanIds: unknown[] }).availablePlanIds.filter((pid) => String(pid) !== previousPlanId).slice(0, MAX_CUSTOMER_ASSIGNED_PLANS - 1)
            : [],
          targetPlan._id,
          account._id,
          nextCurrency,
        ).catch(() => [targetPlan._id])
      : undefined;

  const session = await startSession();
  try {
    await session.withTransaction(async () => {
      const currentSubscription = await WhiteLabelSubscriptionModel.findOne({
        _id: subscription!._id,
        orgId: organization._id,
        accountId: account._id,
      }).session(session);
      if (!currentSubscription) throw new HttpError(404, "Customer subscription not found.");

      if (currencyChanged) {
        if (isRetailMode) {
          const pendingInvoice = await WhiteLabelCustomerInvoiceModel.exists({
            orgId: organization._id,
            accountId: account._id,
            status: { $in: ["open", "past_due", "disputed"] },
          }).session(session);
          if (pendingInvoice) {
            throw new HttpError(409, "Settle or void the customer's open invoice before changing billing currency.");
          }
        }
        const wallet = await CreditWalletModel.findOne({ orgId: String(organization._id) }).session(session);
        if (!wallet) throw new HttpError(404, "Customer wallet not found.");
        const balanceBefore = Number(wallet.balanceCredits ?? 0);
        walletMigration = {
          fromCurrency: currentCurrency,
          toCurrency: nextCurrency,
          fxRate: conversionRate,
          balanceBefore,
          balanceAfter: convertWalletAmount(balanceBefore, conversionRate),
          autoReloadDisabled: Boolean(wallet.autoReloadEnabled),
        };
        wallet.balanceCredits = walletMigration.balanceAfter;
        wallet.lifetimePurchasedCredits = convertWalletAmount(Number(wallet.lifetimePurchasedCredits ?? 0), conversionRate);
        wallet.reloadThresholdCredits = convertWalletAmount(Number(wallet.reloadThresholdCredits ?? 0), conversionRate);
        wallet.reloadAmountCredits = Math.max(1, convertWalletAmount(Number(wallet.reloadAmountCredits ?? 0), conversionRate));
        wallet.lastPaymentAmountCredits = convertWalletAmount(Number(wallet.lastPaymentAmountCredits ?? 0), conversionRate);
        wallet.currency = nextCurrency;
        wallet.autoReloadEnabled = false;
        wallet.lastCheckedAt = new Date();
        await wallet.save({ session });
      }

      if (targetPlan) {
        currentSubscription.planId = targetPlan._id;
        currentSubscription.planKey = targetPlan.key;
        currentSubscription.planNameSnapshot = targetPlan.name;
        currentSubscription.planVersion = targetPlan.version;
      }
      if (resolvedAvailablePlanIds) {
        currentSubscription.availablePlanIds = resolvedAvailablePlanIds;
      }
      currentSubscription.billingMode = nextBillingMode;
      currentSubscription.provider = isRetailMode ? "razorpay" : "internal";
      currentSubscription.status = nextSubStatus;
      if (nextSubStatus === "cancelled" && !currentSubscription.cancelledAt) {
        currentSubscription.cancelledAt = new Date();
        currentSubscription.cancellationReason = reason;
      } else if (nextSubStatus === "active") {
        currentSubscription.cancelAtPeriodEnd = false;
        currentSubscription.cancelledAt = undefined;
        currentSubscription.cancellationReason = "";
      }
      if (nextPeriodEnd) currentSubscription.currentPeriodEnd = nextPeriodEnd;
      currentSubscription.priceSnapshot = snapshots.price;
      currentSubscription.usagePricingSnapshot = snapshots.usagePricing;
      currentSubscription.allowancesSnapshot = snapshots.allowances;
      currentSubscription.limitsSnapshot = snapshots.limits;
      currentSubscription.featuresSnapshot = snapshots.features;
      currentSubscription.modelAccessSnapshot = snapshots.modelAccess;

      await organization.save({ session });
      await currentSubscription.save({ session });

      if (
        planChanged
        && body.grantPlanIncludedCredits !== false
        && snapshots.allowances.includedCredits > 0
        && (!isRetailMode || currentSubscription.status === "trialing")
      ) {
        const paymentClaimKey = `internal:white-label-plan-assignment:${currentSubscription.id}:${currentSubscription.planId}`;
        const existingGrant = await BillingTransactionModel.findOne({ paymentClaimKey })
          .select("+paymentClaimKey")
          .session(session)
          .lean();
        if (!existingGrant) {
          const wallet = await CreditWalletModel.findOneAndUpdate(
            { orgId: String(organization._id), currency: nextCurrency },
            {
              $inc: {
                balanceCredits: snapshots.allowances.includedCredits,
                lifetimePurchasedCredits: snapshots.allowances.includedCredits,
              },
              $set: {
                paymentProvider: "internal",
                lastPaymentStatus: "success",
                lastPaymentAmountCredits: snapshots.allowances.includedCredits,
                lastPaymentAt: new Date(),
                lastCheckedAt: new Date(),
              },
            },
            { new: true, runValidators: true, session },
          );
          if (wallet) {
            const [grant] = await BillingTransactionModel.create([{
              orgId: String(organization._id),
              type: "topup",
              category: "adjustment",
              amountCredits: snapshots.allowances.includedCredits,
              currency: wallet.currency,
              description: `${currentSubscription.planNameSnapshot} included voice credits`,
              paymentClaimKey,
              balanceAfterCredits: wallet.balanceCredits,
            }], { session });
            creditGrant = {
              amountCredits: grant.amountCredits,
              balanceAfterCredits: grant.balanceAfterCredits,
            };
          }
        }
      }

      subscription = currentSubscription;
    }, { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" } });
  } finally {
    await session.endSession();
  }

  let walletAdjustmentResult: { mode: string; amountCredits: number; balanceAfterCredits: number; currency: string } | undefined;
  const rawAdjustment = body.walletAdjustment as Record<string, unknown> | undefined;
  if (rawAdjustment && typeof rawAdjustment === "object") {
    const mode = rawAdjustment.mode === "add" ? "add" : rawAdjustment.mode === "set" ? "set" : "";
    if (mode && rawAdjustment.amountCredits !== undefined && rawAdjustment.amountCredits !== "") {
      const amount = decimal(rawAdjustment.amountCredits, "Wallet credit amount", mode === "set" ? 0 : 0.01, 100_000_000);
      const wallet = await ensureCreditWallet(String(organization._id));
      const adjustmentReason = optionalText(rawAdjustment.reason, 400) || reason;
      if (mode === "set") {
        const transaction = await setCreditWalletBalance({
          orgId: String(organization._id),
          balanceCredits: amount,
          currency: nextCurrency === "INR" ? "INR" : "USD",
          idempotencyKey: `white-label-config-set:${organization.id}:${randomBytes(8).toString("hex")}`,
          description: `Partner config adjustment: ${adjustmentReason}`,
        });
        walletAdjustmentResult = {
          mode,
          amountCredits: transaction.amountCredits,
          balanceAfterCredits: transaction.balanceAfterCredits,
          currency: transaction.currency ?? wallet.currency ?? nextCurrency,
        };
      } else {
        const transaction = await recordCreditTopUp({
          orgId: String(organization._id),
          amountCredits: amount,
          category: "adjustment",
          paymentProvider: "internal",
          idempotencyKey: `white-label-config-topup:${organization.id}:${randomBytes(8).toString("hex")}`,
          description: `Partner config credit grant: ${adjustmentReason}`,
        });
        walletAdjustmentResult = {
          mode,
          amountCredits: transaction.amountCredits,
          balanceAfterCredits: transaction.balanceAfterCredits,
          currency: transaction.currency ?? wallet.currency ?? nextCurrency,
        };
      }
    }
  }

  const latestWallet = await CreditWalletModel.findOne({ orgId: String(organization._id) })
    .select("orgId balanceCredits currency")
    .lean();

  await recordAuditLog(request, {
    action: "white_label.customer_configured",
    resource: "white_label_subscription",
    resourceId: subscription.id,
    before: { organization: beforeOrg, subscription: beforeSub },
    after: {
      organization: organization.toObject(),
      subscription: subscription.toObject(),
      wallet: latestWallet,
      creditGrant,
      walletMigration,
      walletAdjustmentResult,
      reason,
    },
  });

  response.json({
    organization: organization.toObject(),
    subscription: {
      ...subscription.toObject(),
      billingMode: subscription.billingMode ?? "inherit",
      effectiveBillingMode: effectiveCustomerBillingMode(account, subscription),
    },
    wallet: latestWallet,
    creditGrant,
    walletMigration,
    walletAdjustmentResult,
  });
}

export async function getPartnerPaymentGateway(request: AuthenticatedRequest, response: Response) {
  const account = await requirePartnerAccount(request);
  const fullAccount = await WhiteLabelAccountModel.findById(account._id).select(
    "+retailBilling.customKeySecretEncrypted +retailBilling.customWebhookSecretEncrypted",
  );

  response.json({
    gatewayMode: account.retailBilling?.gatewayMode ?? "platform",
    customKeyId: account.retailBilling?.customKeyId ?? "",
    hasCustomKeySecret: Boolean(fullAccount?.retailBilling?.customKeySecretEncrypted),
    hasCustomWebhookSecret: Boolean(fullAccount?.retailBilling?.customWebhookSecretEncrypted),
    platformGatewayAvailable: razorpayConfigured(),
    currency: account.contract?.currency ?? "INR",
    webhookUrl: `${env.backendPublicUrl}/api/webhooks/razorpay/white-label/${account.id}`,
  });
}

export async function updatePartnerPaymentGateway(request: AuthenticatedRequest, response: Response) {
  const account = await requirePartnerAccount(request);
  const fullAccount = await WhiteLabelAccountModel.findById(account._id).select(
    "+retailBilling.customKeySecretEncrypted +retailBilling.customWebhookSecretEncrypted",
  );
  if (!fullAccount) throw new HttpError(404, "Account not found.");

  const keyId = typeof request.body.keyId === "string" ? request.body.keyId.trim() : "";
  const keySecretInput = typeof request.body.keySecret === "string" ? request.body.keySecret.trim() : "";
  const webhookSecretInput = typeof request.body.webhookSecret === "string" ? request.body.webhookSecret.trim() : undefined;
  const validateCredentials = request.body.validateCredentials !== false;

  if (!keyId || keyId.length < 8) {
    throw new HttpError(400, "A valid Razorpay Key ID is required (e.g. rzp_live_... or rzp_test_...).");
  }

  let finalKeySecret: string;
  if (keySecretInput) {
    if (keySecretInput.length < 8) {
      throw new HttpError(400, "Razorpay Key Secret must be at least 8 characters long.");
    }
    finalKeySecret = keySecretInput;
  } else if (fullAccount.retailBilling?.customKeySecretEncrypted) {
    finalKeySecret = decryptSecret(fullAccount.retailBilling.customKeySecretEncrypted);
  } else {
    throw new HttpError(400, "Razorpay Key Secret is required when connecting your gateway.");
  }

  if (validateCredentials) {
    try {
      await razorpayRequest("/orders?count=1", {
        credentials: { keyId, keySecret: finalKeySecret },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Razorpay credentials validation failed";
      throw new HttpError(400, `Could not verify Razorpay keys with Razorpay API: ${message}`);
    }
  }

  if (!fullAccount.retailBilling) {
    fullAccount.retailBilling = {
      enabled: false,
      provider: "razorpay",
      gatewayMode: "custom",
      customKeyId: "",
      customKeySecretEncrypted: "",
      customWebhookSecretEncrypted: "",
      razorpayLinkedAccountId: "",
      transferMode: "disabled",
      taxRateBps: 1800,
      taxLabel: "GST",
      taxRegistrationId: "",
      gracePeriodDays: 3,
    };
  }

  fullAccount.retailBilling.gatewayMode = "custom";
  fullAccount.retailBilling.customKeyId = keyId;
  fullAccount.retailBilling.customKeySecretEncrypted = encryptSecret(finalKeySecret);

  if (webhookSecretInput !== undefined) {
    fullAccount.retailBilling.customWebhookSecretEncrypted = webhookSecretInput.length > 0
      ? encryptSecret(webhookSecretInput)
      : "";
  }

  await fullAccount.save();

  await recordAuditLog(request, {
    action: "white_label.payment_gateway_updated",
    resource: "white_label_account",
    resourceId: fullAccount.id,
    after: {
      gatewayMode: fullAccount.retailBilling.gatewayMode,
      customKeyId: fullAccount.retailBilling.customKeyId,
      hasWebhookSecret: Boolean(fullAccount.retailBilling.customWebhookSecretEncrypted),
    },
  });

  response.json({
    gatewayMode: fullAccount.retailBilling.gatewayMode,
    customKeyId: fullAccount.retailBilling.customKeyId,
    hasCustomKeySecret: true,
    hasCustomWebhookSecret: Boolean(fullAccount.retailBilling.customWebhookSecretEncrypted),
    platformGatewayAvailable: razorpayConfigured(),
    currency: fullAccount.contract?.currency ?? "INR",
    webhookUrl: `${env.backendPublicUrl}/api/webhooks/razorpay/white-label/${fullAccount.id}`,
  });
}

export async function deletePartnerPaymentGateway(request: AuthenticatedRequest, response: Response) {
  const account = await requirePartnerAccount(request);
  const fullAccount = await WhiteLabelAccountModel.findById(account._id).select(
    "+retailBilling.customKeySecretEncrypted +retailBilling.customWebhookSecretEncrypted",
  );
  if (!fullAccount) throw new HttpError(404, "Account not found.");

  if (fullAccount.retailBilling) {
    fullAccount.retailBilling.gatewayMode = "platform";
    fullAccount.retailBilling.customKeyId = "";
    fullAccount.retailBilling.customKeySecretEncrypted = "";
    fullAccount.retailBilling.customWebhookSecretEncrypted = "";
    await fullAccount.save();
  }

  await recordAuditLog(request, {
    action: "white_label.payment_gateway_removed",
    resource: "white_label_account",
    resourceId: fullAccount.id,
    after: { gatewayMode: "platform" },
  });

  response.json({
    gatewayMode: "platform",
    customKeyId: "",
    hasCustomKeySecret: false,
    hasCustomWebhookSecret: false,
    platformGatewayAvailable: razorpayConfigured(),
    currency: fullAccount.contract?.currency ?? "INR",
    webhookUrl: `${env.backendPublicUrl}/api/webhooks/razorpay/white-label/${fullAccount.id}`,
  });
}

function rechargePackageInput(body: Record<string, unknown>) {
  const name = text(body.name, "Package name", 2, 80);
  const currency = body.currency === "USD" ? "USD" : body.currency === "INR" ? "INR" : null;
  if (!currency) throw new HttpError(400, "Choose INR or USD as the package currency.");
  const price = Number(body.price);
  const credits = Number(body.credits);
  if (!Number.isFinite(price) || price < 1 || price > 1_000_000 || Math.round(price * 100) !== price * 100) {
    throw new HttpError(400, "Enter a package price from 1 to 1,000,000 with at most two decimals.");
  }
  if (!Number.isFinite(credits) || credits < 0.01 || credits > 1_000_000 || Math.round(credits * 100) !== credits * 100) {
    throw new HttpError(400, "Enter credits from 0.01 to 1,000,000 with at most two decimals.");
  }
  return { name, currency, priceMinor: Math.round(price * 100), credits, active: body.active !== false };
}

export async function savePartnerRechargePackage(request: AuthenticatedRequest, response: Response) {
  const partner = await requirePartnerAccount(request);
  const account = await WhiteLabelAccountModel.findById(partner._id);
  if (!account) throw new HttpError(404, "White-label account not found.");
  const values = rechargePackageInput(request.body);
  const packageId = request.params.packageId;
  if (packageId) {
    const existing = account.rechargePackages.find((item) => String(item._id) === packageId);
    if (!existing) throw new HttpError(404, "Recharge package not found.");
    Object.assign(existing, values);
  } else {
    if (account.rechargePackages.length >= 20) throw new HttpError(409, "Maximum 20 recharge packages are allowed.");
    account.rechargePackages.push(values as never);
  }
  await account.save();
  await recordAuditLog(request, {
    action: packageId ? "white_label.recharge_package_updated" : "white_label.recharge_package_created",
    resource: "white_label_account", resourceId: account.id,
    after: { packageId: packageId || String(account.rechargePackages.at(-1)?._id), ...values },
  });
  response.json({ packages: account.rechargePackages });
}

export async function archivePartnerRechargePackage(request: AuthenticatedRequest, response: Response) {
  const partner = await requirePartnerAccount(request);
  const account = await WhiteLabelAccountModel.findById(partner._id);
  if (!account) throw new HttpError(404, "White-label account not found.");
  const existing = account.rechargePackages.find((item) => String(item._id) === request.params.packageId);
  if (!existing) throw new HttpError(404, "Recharge package not found.");
  existing.active = false;
  await account.save();
  await recordAuditLog(request, {
    action: "white_label.recharge_package_archived", resource: "white_label_account", resourceId: account.id,
    after: { packageId: request.params.packageId },
  });
  response.json({ packages: account.rechargePackages });
}
