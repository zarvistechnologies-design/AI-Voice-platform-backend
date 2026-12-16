import type { Response } from "express";

import type { AuthenticatedRequest } from "../middleware/auth.js";
import { BillingInvoiceModel } from "../models/BillingInvoice.js";
import {
  billingUsage,
  creditBillingSettings,
  ensureBillingSubscription,
  ensureCreditWallet,
  getPerCallAllowanceStatus,
  planCatalog,
  purchaseConcurrencyFromWallet,
  recentCreditTransactions,
  updateAutoReloadSettings,
  whiteLabelPeriodMinutes,
} from "../services/billingService.js";
import {
  CONCURRENCY_SLOT_PRICE_INR,
  DEFAULT_FREE_CONCURRENCY,
  callingPlans,
  publicCallingPlans,
  publicConcurrencyPacks,
  publicWhatsAppPlans,
  whatsappPlans,
  type CallingPlanId,
  type WhatsAppPlanId,
} from "../config/planCatalog.js";
import { organizationCallCapacity } from "../services/callRecordService.js";
import { HttpError } from "../utils/httpError.js";
import { razorpayConfigured } from "../services/razorpayService.js";
import { env } from "../config/env.js";
import { WhiteLabelSubscriptionModel } from "../models/WhiteLabelSubscription.js";
import { WhiteLabelPlanModel } from "../models/WhiteLabelPlan.js";
import { WhiteLabelBrandModel } from "../models/WhiteLabelBrand.js";
import { WhiteLabelAccountModel } from "../models/WhiteLabelAccount.js";
import { OrganizationModel } from "../models/Organization.js";
import { UserModel } from "../models/User.js";
import {
  effectiveCustomerBillingMode,
  resolveAccountRazorpayCredentials,
  whiteLabelCustomerBillingSummary,
} from "../services/whiteLabelCustomerBillingService.js";
import { whiteLabelRechargeSummary } from "../services/whiteLabelRechargeService.js";
import { normalizeOptionalGstin } from "../utils/gstin.js";
import { effectiveWhiteLabelModelAccess, whiteLabelModelCatalogForAccess, type WhiteLabelModelAccess } from "../services/whiteLabelModelAccessService.js";

function orgId(request: AuthenticatedRequest) {
  if (!request.organization) throw new HttpError(401, "Authentication required.");
  return request.organization.id;
}

export async function billingSummary(request: AuthenticatedRequest, response: Response) {
  const id = orgId(request);
  const inrPerUsd = Number.isFinite(env.costRates.inrPerUsd) && env.costRates.inrPerUsd > 0
    ? env.costRates.inrPerUsd
    : 96.5;
  if (request.organization?.whiteLabelAccountId) {
    let [subscription, brand, account] = await Promise.all([
      WhiteLabelSubscriptionModel.findOne({
        orgId: id,
        accountId: request.organization.whiteLabelAccountId,
      }).lean(),
      WhiteLabelBrandModel.findById(request.organization.whiteLabelBrandId)
        .select("branding.productName support.email")
        .lean(),
      WhiteLabelAccountModel.findById(request.organization.whiteLabelAccountId)
        .select("+retailBilling.customKeySecretEncrypted +retailBilling.customWebhookSecretEncrypted")
        .lean(),
    ]);
    if (!subscription) throw new HttpError(402, "No customer subscription is assigned to this organization.");
    const plan = await WhiteLabelPlanModel.findById(subscription.planId).select("name modelAccess").lean();
    const effectiveBillingMode = effectiveCustomerBillingMode(account, subscription);
    const retailBilling = effectiveBillingMode === "retail"
      ? await whiteLabelCustomerBillingSummary(id)
      : null;
    if (retailBilling) {
      subscription = await WhiteLabelSubscriptionModel.findOne({
        orgId: id,
        accountId: request.organization.whiteLabelAccountId,
      }).lean() ?? subscription;
    }
    const [wallet, usage, transactions, periodMinutesUsed] = await Promise.all([
      ensureCreditWallet(id),
      billingUsage(id),
      recentCreditTransactions(id, 50, true),
      whiteLabelPeriodMinutes(id, subscription.currentPeriodStart, subscription.currentPeriodEnd),
    ]);
    let razorpayCredentials: ReturnType<typeof resolveAccountRazorpayCredentials> | null = null;
    if (retailBilling && account) {
      try {
        razorpayCredentials = resolveAccountRazorpayCredentials(account);
      } catch {
        razorpayCredentials = null;
      }
    }
    const recharge = await whiteLabelRechargeSummary(id);
    const price = (subscription.priceSnapshot ?? {}) as Record<string, unknown>;
    const allowances = (subscription.allowancesSnapshot ?? {}) as Record<string, unknown>;
    const limits = (subscription.limitsSnapshot ?? {}) as Record<string, unknown>;
    const usagePricing = (subscription.usagePricingSnapshot ?? {}) as Record<string, unknown>;
    const modelAccess = effectiveWhiteLabelModelAccess(
      (subscription.modelAccessSnapshot ?? plan?.modelAccess) as WhiteLabelModelAccess | undefined,
      account?.modelAccess as WhiteLabelModelAccess | undefined,
    );
    const currentPlan = {
      id: subscription.planKey,
      name: subscription.planNameSnapshot || plan?.name || subscription.planKey,
      version: subscription.planVersion ?? 1,
      monthlyPrice: price.billingType !== "permanent" && price.interval === "month"
        ? Number(price.recurringAmountMinor ?? 0) / 100
        : null,
      billingType: price.billingType === "permanent" ? "permanent" : "subscription",
      priceAmount: Number(price.billingType === "permanent" ? price.setupFeeMinor ?? price.recurringAmountMinor ?? 0 : price.recurringAmountMinor ?? 0) / 100,
      setupFeeMinor: Number(price.setupFeeMinor ?? 0),
      trialDays: Number(price.trialDays ?? 0),
      currency: price.currency ?? "USD",
      interval: price.interval ?? "month",
      limits,
      features: (subscription.featuresSnapshot ?? {}) as Record<string, boolean>,
      includedMinutes: Number(allowances.includedMinutes ?? 0),
      includedCredits: Number(allowances.includedCredits ?? 0),
      models: whiteLabelModelCatalogForAccess(modelAccess),
      usagePricing: {
        mode: usagePricing.mode ?? "cost_markup",
        markupBps: Number(usagePricing.markupBps ?? 0),
        perMinuteAmountMinor: Number(usagePricing.perMinuteAmountMinor ?? 0),
        minimumCallAmountMinor: Number(usagePricing.minimumCallAmountMinor ?? 0),
      },
    };
    response.json({
      configured: Boolean(retailBilling && razorpayCredentials?.keyId && razorpayCredentials.keySecret),
      paymentReadiness: {
        credentialsConfigured: Boolean(razorpayCredentials?.keyId && razorpayCredentials.keySecret),
        webhookConfigured: Boolean(razorpayCredentials?.webhookSecret),
        mode: retailBilling
          ? razorpayCredentials?.keyId.startsWith("rzp_live_") ? "live" : razorpayCredentials?.keyId.startsWith("rzp_test_") ? "test" : "unconfigured"
          : "partner_managed",
        currency: price.currency ?? "USD",
      },
      paymentProvider: subscription.provider,
      billingModel: retailBilling ? "white_label_customer_checkout" : "white_label_partner_managed",
      inrPerUsd,
      subscription,
      wallet,
      creditSettings: { ...creditBillingSettings, partnerUsagePricing: usagePricing },
      currentPlan,
      plans: [currentPlan],
      usage: {
        agents: usage.agents,
        members: usage.members,
        phoneNumbers: usage.phoneNumbers,
        calls: usage.calls,
        minutes: usage.minutes,
        chargedCredits: usage.chargedCredits,
        llmTokens: usage.llmTokens,
        sttSeconds: usage.sttSeconds,
        ttsCharacters: usage.ttsCharacters,
      },
      periodUsage: {
        minutesUsed: Math.round(periodMinutesUsed * 100) / 100,
        minutesRemaining: Math.max(0, Math.round((Number(allowances.includedMinutes ?? 0) - periodMinutesUsed) * 100) / 100),
      },
      invoices: retailBilling?.invoices ?? [],
      currentInvoice: retailBilling?.invoice ?? null,
      recharge,
      transactions,
      whiteLabel: {
        productName: brand?.branding?.productName ?? "Branded voice platform",
        supportEmail: brand?.support?.email ?? "",
        managedByPartner: !retailBilling,
        billingMode: effectiveBillingMode,
      },
    });
    return;
  }
  const [subscription, wallet, usage, invoices, transactions, organization] = await Promise.all([
    ensureBillingSubscription(id),
    ensureCreditWallet(id),
    billingUsage(id),
    BillingInvoiceModel.find({ orgId: id }).sort({ createdAt: -1 }).limit(12),
    recentCreditTransactions(id, 25),
    OrganizationModel.findById(id).select("name billingProfile").lean(),
  ]);
  const [callAllowance, concurrencyCapacity] = await Promise.all([
    getPerCallAllowanceStatus(id, subscription, wallet),
    organizationCallCapacity(id),
  ]);
  const billingMode = subscription.billingMode ?? "default";
  const activeCallingPlan = callingPlans[(subscription.plan as CallingPlanId) ?? "free"] ?? callingPlans.free;
  const activeWhatsAppPlan = subscription.whatsappPlan
    ? whatsappPlans[subscription.whatsappPlan as WhatsAppPlanId] ?? null
    : null;
  response.json({
    configured: razorpayConfigured(),
    paymentReadiness: {
      credentialsConfigured: razorpayConfigured(),
      webhookConfigured: Boolean(env.razorpayWebhookSecret),
      mode: env.razorpayKeyId.startsWith("rzp_live_")
        ? "live"
        : env.razorpayKeyId.startsWith("rzp_test_")
          ? "test"
          : "unconfigured",
      currency: "INR",
    },
    enterpriseMonthlyUsd: env.razorpayEnterpriseMonthlyUsd,
    enterpriseMonthlyInr: Math.round(env.razorpayEnterpriseMonthlyUsd * inrPerUsd * 100) / 100,
    displayCurrency: "INR",
    inrPerUsd,
    paymentProvider: razorpayConfigured() ? "razorpay" : "internal",
    billingModel: billingMode === "per_call" ? "per_call" : "pay_as_you_go",
    billingMode,
    callAllowance,
    concurrencyCapacity,
    concurrencySlotPriceInr: CONCURRENCY_SLOT_PRICE_INR,
    defaultFreeConcurrency: DEFAULT_FREE_CONCURRENCY,
    concurrencyPacks: publicConcurrencyPacks,
    callingPlans: publicCallingPlans,
    whatsappPlans: publicWhatsAppPlans,
    activeCallingPlan,
    activeWhatsAppPlan,
    subscription,
    wallet,
    creditSettings: creditBillingSettings,
    currentPlan: planCatalog.free,
    plans: [planCatalog.free],
    usage,
    invoices,
    transactions,
    billingProfile: {
      companyName: organization?.name ?? "",
      gstin: organization?.billingProfile?.gstin ?? "",
      address: organization?.billingProfile?.address ?? "",
      phone: organization?.billingProfile?.phone ?? "",
      country: organization?.billingProfile?.country ?? "",
      state: organization?.billingProfile?.state ?? "",
      postalCode: organization?.billingProfile?.postalCode ?? "",
    },
    canManageBillingProfile: ["owner", "admin", "billing"].includes(request.organization?.role ?? ""),
  });
}

export async function saveBillingProfile(request: AuthenticatedRequest, response: Response) {
  const id = orgId(request);
  const fields: Record<string, string> = {};
  if (request.body.gstin !== undefined) fields["billingProfile.gstin"] = normalizeOptionalGstin(request.body.gstin);
  for (const [key, limit] of Object.entries({ address: 500, phone: 30, country: 80, state: 100, postalCode: 20 })) {
    if (request.body[key] === undefined) continue;
    if (typeof request.body[key] !== "string") throw new HttpError(400, `Invalid ${key}.`);
    const value = request.body[key].trim();
    if (value.length > limit) throw new HttpError(400, `${key} must be ${limit} characters or fewer.`);
    fields[`billingProfile.${key}`] = value;
  }
  if (request.body.phone !== undefined && fields["billingProfile.phone"] && !/^\+?[0-9() .-]{7,30}$/.test(fields["billingProfile.phone"])) throw new HttpError(400, "Enter a valid business phone number.");
  if (request.body.companyName !== undefined) {
    if (typeof request.body.companyName !== "string" || request.body.companyName.trim().length < 2 || request.body.companyName.trim().length > 100) throw new HttpError(400, "Enter a company name between 2 and 100 characters.");
    fields.name = request.body.companyName.trim();
  }
  if (request.body.completeOnboarding === true) {
    if (request.body.termsAccepted !== true) throw new HttpError(400, "Agree to the Terms of Service and Privacy Policy to continue.");
    for (const key of ["name", "billingProfile.phone", "billingProfile.country", "billingProfile.state", "billingProfile.postalCode", "billingProfile.address"]) {
      if (!fields[key]) throw new HttpError(400, "Complete the business and billing details.");
    }
  }
  if (!Object.keys(fields).length) throw new HttpError(400, "No billing details provided.");
  const organization = await OrganizationModel.findByIdAndUpdate(
    id,
    { $set: { ...fields, ...(request.body.completeOnboarding === true ? { businessDetailsRequired: false } : {}) } },
    { new: true, runValidators: true },
  ).select("name billingProfile");
  if (!organization) throw new HttpError(404, "Organization not found.");
  if (request.body.completeOnboarding === true && request.user) {
    await UserModel.updateOne({ _id: request.user.id }, { $set: { termsAcceptedAt: new Date() } });
  }
  response.json({
    billingProfile: {
      companyName: organization.name,
      gstin: organization.billingProfile?.gstin ?? "",
      address: organization.billingProfile?.address ?? "",
      phone: organization.billingProfile?.phone ?? "",
      country: organization.billingProfile?.country ?? "",
      state: organization.billingProfile?.state ?? "",
      postalCode: organization.billingProfile?.postalCode ?? "",
    },
  });
}

export async function saveAutoReload(request: AuthenticatedRequest, response: Response) {
  const wallet = await updateAutoReloadSettings(orgId(request), {
    enabled: request.body.enabled === true,
    thresholdCredits: Number(request.body.thresholdCredits),
    reloadAmountCredits: Number(request.body.reloadAmountCredits),
  });
  response.json({ wallet });
}

export async function listBillingTransactions(request: AuthenticatedRequest, response: Response) {
  response.json({ transactions: await recentCreditTransactions(
    orgId(request),
    Number(request.query.limit) || 50,
    Boolean(request.organization?.whiteLabelAccountId),
  ) });
}

export async function buyConcurrencyFromWallet(request: AuthenticatedRequest, response: Response) {
  const id = orgId(request);
  const additionalSlots = Number(request.body?.additionalSlots);
  const idempotencyKey = typeof request.body?.idempotencyKey === "string"
    ? request.body.idempotencyKey.trim().slice(0, 100)
    : undefined;
  const result = await purchaseConcurrencyFromWallet({
    orgId: id,
    additionalSlots,
    idempotencyKey: idempotencyKey || undefined,
  });
  const concurrencyCapacity = await organizationCallCapacity(id);
  response.status(201).json({
    success: true,
    slotsAdded: result.slotsAdded,
    previousLimit: result.previousLimit,
    concurrentCallLimit: result.concurrentCallLimit,
    costInr: result.costInr,
    wallet: result.wallet,
    subscription: result.subscription,
    concurrencyCapacity,
  });
}
