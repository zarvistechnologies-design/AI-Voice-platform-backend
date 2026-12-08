import { Router } from "express";
import type { Response } from "express";
import { isValidObjectId } from "mongoose";
import type { AuthenticatedRequest } from "../middleware/auth.js";
import { OrganizationModel } from "../models/Organization.js";
import { UserModel } from "../models/User.js";
import { BillingInvoiceModel } from "../models/BillingInvoice.js";
import { BillingSubscriptionModel } from "../models/BillingSubscription.js";
import { BillingTransactionModel } from "../models/BillingTransaction.js";
import { CreditWalletModel } from "../models/CreditWallet.js";
import { renderBillingInvoiceForOrganization } from "../controllers/razorpayBillingController.js";
import {
  adminUpdateOrgBilling,
  ensureBillingSubscription,
  ensureCreditWallet,
  getPerCallAllowanceStatus,
  recordCreditTopUp,
  setCreditWalletBalance,
} from "../services/billingService.js";
import {
  isCallingPlanId,
  isWhatsAppPlanId,
  publicCallingPlans,
  publicWhatsAppPlans,
  type BillingMode,
  type CallingPlanId,
  type WhatsAppPlanId,
} from "../config/planCatalog.js";
import { getMasterVobizConfig, saveMasterVobizConfig } from "../services/integrationService.js";
import { env } from "../config/env.js";
import { recordAuditLog } from "../services/auditLogService.js";
import { randomBytes } from "node:crypto";
import { HttpError } from "../utils/httpError.js";

import {
  createWhiteLabelAccount,
  getWhiteLabelAccount,
  listEligibleWhiteLabelOrganizations,
  listPlatformAuditLogs,
  listWhiteLabelAccounts,
  updateWhiteLabelAccountCommercials,
  updateWhiteLabelAccountStatus,
} from "../controllers/platformWhiteLabelController.js";
import { asyncHandler } from "../middleware/asyncHandler.js";
import { requireAuth, requirePlatformRole } from "../middleware/auth.js";
import { requireWhiteLabelEnabled } from "../middleware/whiteLabelEnabled.js";

export const platformRouter = Router();

platformRouter.use(requireAuth, requirePlatformRole("super_admin"));
platformRouter.get("/billing/accounts", asyncHandler(async (request: AuthenticatedRequest, response: Response) => {
  const page = Math.max(1, Math.min(10000, Number(request.query.page) || 1));
  const limit = 30;
  const query = String(request.query.q ?? "").trim().slice(0, 100);
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const ownerIds = query ? await UserModel.find({ email: { $regex: escaped, $options: "i" } }).select("_id").limit(100).lean() : [];
  const filter = query ? { whiteLabelAccountId: { $exists: false }, $or: [
    { name: { $regex: escaped, $options: "i" } },
    { slug: { $regex: escaped, $options: "i" } },
    { ownerUserId: { $in: ownerIds.map((owner) => owner._id) } },
  ] } : { whiteLabelAccountId: { $exists: false } };
  const [organizations, total] = await Promise.all([
    OrganizationModel.find(filter).select("name slug ownerUserId billingProfile referralCode createdAt whiteLabelAccountId").sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    OrganizationModel.countDocuments(filter),
  ]);
  const ids = organizations.map((org) => String(org._id));
  const [owners, invoiceSummaries, wallets, subscriptions] = await Promise.all([
    UserModel.find({ _id: { $in: organizations.map((org) => org.ownerUserId) } }).select("name email").lean(),
    BillingInvoiceModel.aggregate([{ $match: { orgId: { $in: organizations.map((org) => org._id) } } }, { $sort: { createdAt: -1 } }, { $group: { _id: "$orgId", invoiceCount: { $sum: 1 }, lastInvoice: { $first: "$$ROOT" } } }]),
    CreditWalletModel.find({ orgId: { $in: ids } }).select("orgId balanceCredits currency remainingCalls totalPurchasedCalls connectedCallsUsed lastPaymentAt lastPaymentStatus").lean(),
    BillingSubscriptionModel.find({ orgId: { $in: organizations.map((org) => org._id) } }).select("orgId plan billingMode status dailyCallLimit customPerMinuteInr whatsappPlan whatsappPlanStatus currentPeriodEnd").lean(),
  ]);
  const ownerMap = new Map(owners.map((owner) => [String(owner._id), owner]));
  const walletMap = new Map(wallets.map((wallet) => [wallet.orgId, wallet]));
  const subscriptionMap = new Map(subscriptions.map((sub) => [String(sub.orgId), sub]));
  const invoiceMap = new Map(invoiceSummaries.map((summary) => [String(summary._id), summary]));
  response.json({ page, total, limit, callingPlans: publicCallingPlans, whatsappPlans: publicWhatsAppPlans, accounts: organizations.map((org) => {
    const invoiceSummary = invoiceMap.get(String(org._id));
    return { ...org, owner: ownerMap.get(String(org.ownerUserId)) ?? null, wallet: walletMap.get(String(org._id)) ?? null,
      subscription: subscriptionMap.get(String(org._id)) ?? null,
      invoiceCount: invoiceSummary?.invoiceCount ?? 0,
      lastInvoice: invoiceSummary?.lastInvoice ?? null };
  }) });
}));
platformRouter.get("/billing/accounts/:orgId", asyncHandler(async (request: AuthenticatedRequest, response: Response) => {
  if (!isValidObjectId(request.params.orgId)) throw new HttpError(400, "Invalid account ID.");
  const organization = await OrganizationModel.findById(request.params.orgId).select("name slug ownerUserId billingProfile referralCode createdAt whiteLabelAccountId").lean();
  if (!organization) throw new HttpError(404, "Account not found.");
  const [owner, wallet, subscription, invoices, transactions] = await Promise.all([
    UserModel.findById(organization.ownerUserId).select("name email").lean(),
    ensureCreditWallet(request.params.orgId),
    ensureBillingSubscription(request.params.orgId),
    BillingInvoiceModel.find({ orgId: request.params.orgId }).sort({ createdAt: -1 }).limit(100).lean(),
    BillingTransactionModel.find({ orgId: request.params.orgId, category: { $in: ["payment", "auto_reload", "plan", "phone_number"] } }).sort({ createdAt: -1 }).limit(100).lean(),
  ]);
  const callAllowance = await getPerCallAllowanceStatus(request.params.orgId, subscription, wallet);
  response.json({
    organization,
    owner,
    wallet,
    subscription,
    callAllowance,
    callingPlans: publicCallingPlans,
    whatsappPlans: publicWhatsAppPlans,
    invoices,
    transactions,
  });
}));
platformRouter.put("/billing/accounts/:orgId/plan", asyncHandler(async (request: AuthenticatedRequest, response: Response) => {
  if (!isValidObjectId(request.params.orgId)) throw new HttpError(400, "Invalid account ID.");
  const organization = await OrganizationModel.findById(request.params.orgId).select("_id name").lean();
  if (!organization) throw new HttpError(404, "Account not found.");

  const rawMode = request.body?.billingMode;
  let billingMode: BillingMode | undefined;
  if (rawMode !== undefined) {
    if (rawMode !== "default" && rawMode !== "per_minute" && rawMode !== "per_call") {
      throw new HttpError(400, "billingMode must be default, per_minute, or per_call.");
    }
    billingMode = rawMode;
  }

  const rawPlan = request.body?.plan;
  let plan: CallingPlanId | undefined;
  if (rawPlan !== undefined) {
    const candidate = String(rawPlan).trim();
    if (!isCallingPlanId(candidate)) {
      throw new HttpError(400, "Unknown calling plan selected.");
    }
    plan = candidate;
  }

  const rawDailyLimit = request.body?.dailyCallLimit;
  let dailyCallLimit: number | null | undefined;
  if (rawDailyLimit !== undefined) {
    if (rawDailyLimit === null || rawDailyLimit === "") {
      dailyCallLimit = null;
    } else {
      const parsed = Number(rawDailyLimit);
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1_000_000) {
        throw new HttpError(400, "dailyCallLimit must be between 0 and 1,000,000.");
      }
      dailyCallLimit = Math.floor(parsed);
    }
  }

  const rawPerMinute = request.body?.customPerMinuteInr;
  let customPerMinuteInr: number | null | undefined;
  if (rawPerMinute !== undefined) {
    if (rawPerMinute === null || rawPerMinute === "") {
      customPerMinuteInr = null;
    } else {
      const parsed = Number(rawPerMinute);
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > 10_000) {
        throw new HttpError(400, "customPerMinuteInr must be between 0 and 10,000.");
      }
      customPerMinuteInr = Math.round(parsed * 100) / 100;
    }
  }

  const rawWhatsappPlan = request.body?.whatsappPlan;
  let whatsappPlan: "" | WhatsAppPlanId | undefined;
  if (rawWhatsappPlan !== undefined) {
    const candidate = String(rawWhatsappPlan).trim();
    if (candidate !== "" && !isWhatsAppPlanId(candidate)) {
      throw new HttpError(400, "Unknown WhatsApp plan selected.");
    }
    whatsappPlan = candidate as "" | WhatsAppPlanId;
  }

  const rawWhatsappStatus = request.body?.whatsappPlanStatus;
  let whatsappPlanStatus: "inactive" | "active" | "cancelled" | undefined;
  if (rawWhatsappStatus !== undefined) {
    if (rawWhatsappStatus !== "inactive" && rawWhatsappStatus !== "active" && rawWhatsappStatus !== "cancelled") {
      throw new HttpError(400, "Invalid whatsappPlanStatus.");
    }
    whatsappPlanStatus = rawWhatsappStatus;
  }

  const rawStatus = request.body?.status;
  let status: "active" | "trialing" | "past_due" | "cancelled" | "incomplete" | undefined;
  if (rawStatus !== undefined) {
    if (!["active", "trialing", "past_due", "cancelled", "incomplete"].includes(String(rawStatus))) {
      throw new HttpError(400, "Invalid subscription status.");
    }
    status = rawStatus;
  }

  const callsMode = request.body?.callsMode === "set" || request.body?.callsMode === "add"
    ? request.body.callsMode
    : "none";
  const callsAmount = request.body?.callsAmount !== undefined ? Number(request.body.callsAmount) : undefined;
  if (callsMode !== "none" && (!Number.isFinite(callsAmount) || Number(callsAmount) < 0 || Number(callsAmount) > 10_000_000)) {
    throw new HttpError(400, "callsAmount must be between 0 and 10,000,000.");
  }

  const periodDays = request.body?.periodDays !== undefined ? Number(request.body.periodDays) : undefined;
  const adminNotes = typeof request.body?.adminNotes === "string" ? request.body.adminNotes.trim().slice(0, 500) : undefined;

  const beforeSub = await ensureBillingSubscription(request.params.orgId);
  const beforeWallet = await ensureCreditWallet(request.params.orgId);

  const updated = await adminUpdateOrgBilling({
    orgId: request.params.orgId,
    billingMode,
    plan,
    dailyCallLimit,
    customPerMinuteInr,
    whatsappPlan,
    whatsappPlanStatus,
    status,
    periodDays,
    adminNotes,
    callsMode,
    callsAmount,
  });

  await recordAuditLog(request, {
    action: "platform.customer_plan_updated",
    resource: "billing_subscription",
    resourceId: String(updated.subscription?._id ?? request.params.orgId),
    orgId: request.params.orgId,
    before: {
      billingMode: beforeSub.billingMode,
      plan: beforeSub.plan,
      dailyCallLimit: beforeSub.dailyCallLimit,
      customPerMinuteInr: beforeSub.customPerMinuteInr,
      whatsappPlan: beforeSub.whatsappPlan,
      remainingCalls: beforeWallet.remainingCalls,
    },
    after: {
      billingMode: updated.subscription?.billingMode,
      plan: updated.subscription?.plan,
      dailyCallLimit: updated.subscription?.dailyCallLimit,
      customPerMinuteInr: updated.subscription?.customPerMinuteInr,
      whatsappPlan: updated.subscription?.whatsappPlan,
      remainingCalls: updated.wallet?.remainingCalls,
    },
  });

  const callAllowance = await getPerCallAllowanceStatus(
    request.params.orgId,
    updated.subscription,
    updated.wallet,
  );
  response.json({
    subscription: updated.subscription,
    wallet: updated.wallet,
    callAllowance,
  });
}));
platformRouter.get("/billing/vobiz-master", asyncHandler(async (_request: AuthenticatedRequest, response: Response) => {
  response.json(await getMasterVobizConfig());
}));
platformRouter.put("/billing/vobiz-master", asyncHandler(async (request: AuthenticatedRequest, response: Response) => {
  const authId = String(request.body?.authId ?? "").trim();
  const authToken = typeof request.body?.authToken === "string" ? request.body.authToken.trim() : undefined;
  const defaultNumberPriceInr = request.body?.defaultNumberPriceInr !== undefined
    ? Number(request.body.defaultNumberPriceInr)
    : undefined;
  const saved = await saveMasterVobizConfig({
    authId,
    authToken,
    defaultNumberPriceInr,
  });
  await recordAuditLog(request, {
    action: "platform.vobiz_master_updated",
    resource: "vobiz_master",
    resourceId: saved.authId,
    after: { authId: saved.authId, defaultNumberPriceInr: saved.defaultNumberPriceInr },
  });
  response.json(saved);
}));
platformRouter.get("/billing/accounts/:orgId/invoices/:invoiceId", asyncHandler(async (request: AuthenticatedRequest, response: Response) => {
  if (!isValidObjectId(request.params.orgId) || !isValidObjectId(request.params.invoiceId)) throw new HttpError(400, "Invalid invoice ID.");
  await renderBillingInvoiceForOrganization(request.params.invoiceId, request.params.orgId, response);
}));
platformRouter.post("/billing/accounts/:orgId/credits", asyncHandler(async (request: AuthenticatedRequest, response: Response) => {
  if (!isValidObjectId(request.params.orgId)) throw new HttpError(400, "Invalid account ID.");
  const organization = await OrganizationModel.findById(request.params.orgId).select("_id name").lean();
  if (!organization) throw new HttpError(404, "Account not found.");
  const requestedAmount = Number(request.body?.amountCredits);
  if (!Number.isFinite(requestedAmount) || requestedAmount < 0.01 || requestedAmount > 1_000_000_000) {
    throw new HttpError(400, "Credit amount must be between 0.01 and 1,000,000,000.");
  }
  const requestedCurrency = String(request.body?.currency ?? "").trim().toUpperCase();
  const mode = String(request.body?.mode ?? "add").trim().toLowerCase() === "set" ? "set" : "add";
  const reason = String(request.body?.reason ?? "").trim() || "Admin credit assignment";
  if (reason.length > 500) {
    throw new HttpError(400, "Reason must be 500 characters or fewer.");
  }
  const wallet = await ensureCreditWallet(String(organization._id));
  const walletCurrency = wallet.currency === "INR" ? "INR" : "USD";
  const inrPerUsd = Number.isFinite(env.costRates.inrPerUsd) && env.costRates.inrPerUsd > 0 ? env.costRates.inrPerUsd : 96.5;
  const targetCurrency = requestedCurrency === "INR" || requestedCurrency === "USD" ? requestedCurrency : walletCurrency;
  const amountCredits = targetCurrency !== walletCurrency
    ? Number((targetCurrency === "INR" ? requestedAmount / inrPerUsd : requestedAmount * inrPerUsd).toFixed(6))
    : requestedAmount;
  const transaction = mode === "set"
    ? await setCreditWalletBalance({
        orgId: String(organization._id),
        balanceCredits: amountCredits,
        currency: walletCurrency,
        idempotencyKey: `platform-admin-set:${randomBytes(24).toString("hex")}`,
        description: `Admin set wallet balance (${targetCurrency} ${requestedAmount}): ${reason}`,
      })
    : await recordCreditTopUp({
        orgId: String(organization._id),
        amountCredits,
        category: "adjustment",
        paymentProvider: "internal",
        idempotencyKey: `platform-admin-grant:${randomBytes(24).toString("hex")}`,
        description: `Admin credit grant (${targetCurrency} ${requestedAmount}): ${reason}`,
      });
  await recordAuditLog(request, {
    action: "platform.customer_credits_granted",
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
}));
platformRouter.use(requireWhiteLabelEnabled);
platformRouter.get("/white-label/accounts", asyncHandler(listWhiteLabelAccounts));
platformRouter.get("/white-label/eligible-organizations", asyncHandler(listEligibleWhiteLabelOrganizations));
platformRouter.post("/white-label/accounts", asyncHandler(createWhiteLabelAccount));
platformRouter.get("/white-label/accounts/:accountId", asyncHandler(getWhiteLabelAccount));
platformRouter.patch("/white-label/accounts/:accountId/status", asyncHandler(updateWhiteLabelAccountStatus));
platformRouter.patch("/white-label/accounts/:accountId/commercials", asyncHandler(updateWhiteLabelAccountCommercials));
platformRouter.get("/audit-log", asyncHandler(listPlatformAuditLogs));
