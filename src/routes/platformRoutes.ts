import { Router } from "express";
import type { Response } from "express";
import { isValidObjectId } from "mongoose";
import type { AuthenticatedRequest } from "../middleware/auth.js";
import { OrganizationModel } from "../models/Organization.js";
import { UserModel } from "../models/User.js";
import { BillingInvoiceModel } from "../models/BillingInvoice.js";
import { BillingSubscriptionModel } from "../models/BillingSubscription.js";
import { BillingTransactionModel } from "../models/BillingTransaction.js";
import { CallDetailRecordModel } from "../models/CallDetailRecord.js";
import { CreditWalletModel } from "../models/CreditWallet.js";
import { PhoneNumberModel } from "../models/PhoneNumber.js";
import { renderBillingInvoiceForOrganization } from "../controllers/razorpayBillingController.js";
import {
  adminUpdateOrgBilling,
  ensureBillingSubscription,
  ensureCreditWallet,
  getPerCallAllowanceStatus,
  recordCreditTopUp,
  setCreditWalletBalance,
} from "../services/billingService.js";
import { organizationCallCapacity } from "../services/callRecordService.js";
import {
  isCallingPlanId,
  isWhatsAppPlanId,
  publicCallingPlans,
  publicConcurrencyPacks,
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

function startOfUtcDay(date = new Date()) {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

function startOfUtcMonth(date = new Date()) {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1));
}

const CONNECTED_CALL_EXPR = {
  $or: [
    { $eq: ["$connected", true] },
    { $ne: ["$startedAt", null] },
  ],
};

platformRouter.use(requireAuth, requirePlatformRole("super_admin"));
platformRouter.get("/billing/accounts", asyncHandler(async (request: AuthenticatedRequest, response: Response) => {
  const page = Math.max(1, Math.min(10000, Number(request.query.page) || 1));
  const limit = 30;
  const query = String(request.query.q ?? "").trim().slice(0, 100);
  const modeFilter = String(request.query.mode ?? "all").trim().toLowerCase();
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const ownerIds = query ? await UserModel.find({ email: { $regex: escaped, $options: "i" } }).select("_id").limit(100).lean() : [];
  const baseDirectFilter = { whiteLabelAccountId: { $exists: false } };
  const filter: Record<string, unknown> = query ? {
    ...baseDirectFilter,
    $or: [
      { name: { $regex: escaped, $options: "i" } },
      { slug: { $regex: escaped, $options: "i" } },
      { ownerUserId: { $in: ownerIds.map((owner) => owner._id) } },
    ],
  } : { ...baseDirectFilter };

  const todayStart = startOfUtcDay();
  const monthStart = startOfUtcMonth();

  const allDirectOrgs = await OrganizationModel.find(baseDirectFilter).select("_id").lean();
  const allDirectObjectIds = allDirectOrgs.map((o) => o._id);
  const allDirectIdStrings = allDirectOrgs.map((o) => String(o._id));

  if (modeFilter !== "all" && allDirectIdStrings.length > 0) {
    if (modeFilter === "per_call" || modeFilter === "per_minute" || modeFilter === "default") {
      const matchingSubs = await BillingSubscriptionModel.find({
        orgId: { $in: allDirectObjectIds },
        billingMode: modeFilter,
      }).select("orgId").lean();
      const matchingIds = new Set(matchingSubs.map((s) => String(s.orgId)));
      if (modeFilter === "default") {
        // Orgs without a subscription doc yet default to "default"
        const nonDefaultSubs = await BillingSubscriptionModel.find({
          orgId: { $in: allDirectObjectIds },
          billingMode: { $in: ["per_call", "per_minute"] },
        }).select("orgId").lean();
        const nonDefaultSet = new Set(nonDefaultSubs.map((s) => String(s.orgId)));
        const defaultIds = allDirectOrgs.filter((o) => !nonDefaultSet.has(String(o._id))).map((o) => o._id);
        filter._id = { $in: defaultIds };
      } else {
        filter._id = { $in: allDirectOrgs.filter((o) => matchingIds.has(String(o._id))).map((o) => o._id) };
      }
    } else if (modeFilter === "whatsapp") {
      const waSubs = await BillingSubscriptionModel.find({
        orgId: { $in: allDirectObjectIds },
        whatsappPlanStatus: "active",
        whatsappPlan: { $ne: "" },
      }).select("orgId").lean();
      filter._id = { $in: waSubs.map((s) => s.orgId) };
    } else if (modeFilter === "exhausted") {
      const [exhaustedWallets, perCallSubs] = await Promise.all([
        CreditWalletModel.find({
          orgId: { $in: allDirectIdStrings },
          $or: [{ balanceCredits: { $lte: 0 } }, { remainingCalls: { $lte: 0 } }],
        }).select("orgId").lean(),
        BillingSubscriptionModel.find({
          orgId: { $in: allDirectObjectIds },
          billingMode: "per_call",
        }).select("orgId").lean(),
      ]);
      const perCallSet = new Set(perCallSubs.map((s) => String(s.orgId)));
      const exhaustedOrgIds = exhaustedWallets
        .filter((w) => (perCallSet.has(w.orgId) ? (w.remainingCalls ?? 0) <= 0 : (w.balanceCredits ?? 0) <= 0))
        .map((w) => w.orgId)
        .filter((id) => isValidObjectId(id));
      filter._id = { $in: exhaustedOrgIds };
    }
  }

  const [
    organizations,
    total,
    subModeCounts,
    waActiveCount,
    totalPhoneNumbers,
    concAgg,
    platformCallAgg,
    revenueAgg,
    masterVobiz,
  ] = await Promise.all([
    OrganizationModel.find(filter).select("name slug ownerUserId billingProfile referralCode createdAt whiteLabelAccountId").sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    OrganizationModel.countDocuments(filter),
    BillingSubscriptionModel.aggregate([
      { $match: { orgId: { $in: allDirectObjectIds } } },
      { $group: { _id: { $ifNull: ["$billingMode", "default"] }, count: { $sum: 1 } } },
    ]),
    BillingSubscriptionModel.countDocuments({
      orgId: { $in: allDirectObjectIds },
      whatsappPlanStatus: "active",
      whatsappPlan: { $ne: "" },
    }),
    PhoneNumberModel.countDocuments({
      ownerId: { $in: allDirectIdStrings },
      lifecycle: { $ne: "deleting" },
    }),
    BillingSubscriptionModel.aggregate([
      { $match: { orgId: { $in: allDirectObjectIds }, concurrentCallLimit: { $gt: 0 } } },
      { $group: { _id: null, totalSlots: { $sum: "$concurrentCallLimit" } } },
    ]),
    CallDetailRecordModel.aggregate([
      { $match: { ownerId: { $in: allDirectIdStrings } } },
      {
        $group: {
          _id: null,
          callsTotal: { $sum: 1 },
          connectedCallsTotal: { $sum: { $cond: [CONNECTED_CALL_EXPR, 1, 0] } },
          callsToday: { $sum: { $cond: [{ $gte: ["$createdAt", todayStart] }, 1, 0] } },
          connectedCallsToday: {
            $sum: {
              $cond: [
                { $and: [{ $gte: ["$createdAt", todayStart] }, CONNECTED_CALL_EXPR] },
                1,
                0,
              ],
            },
          },
          callsThisMonth: { $sum: { $cond: [{ $gte: ["$createdAt", monthStart] }, 1, 0] } },
          connectedCallsThisMonth: {
            $sum: {
              $cond: [
                { $and: [{ $gte: ["$createdAt", monthStart] }, CONNECTED_CALL_EXPR] },
                1,
                0,
              ],
            },
          },
        },
      },
    ]),
    BillingInvoiceModel.aggregate([
      { $match: { orgId: { $in: allDirectObjectIds }, status: "paid" } },
      {
        $group: {
          _id: { $toUpper: { $ifNull: ["$currency", "INR"] } },
          count: { $sum: 1 },
          amountPaidMinor: { $sum: "$amountPaid" },
        },
      },
    ]),
    getMasterVobizConfig(),
  ]);

  const ids = organizations.map((org) => String(org._id));
  const orgObjectIds = organizations.map((org) => org._id);
  const [owners, invoiceSummaries, wallets, subscriptions, accountCallAgg, phoneAgg] = await Promise.all([
    UserModel.find({ _id: { $in: organizations.map((org) => org.ownerUserId) } }).select("name email").lean(),
    BillingInvoiceModel.aggregate([
      { $match: { orgId: { $in: orgObjectIds } } },
      { $sort: { createdAt: -1 } },
      { $group: { _id: "$orgId", invoiceCount: { $sum: 1 }, lastInvoice: { $first: "$$ROOT" } } },
    ]),
    CreditWalletModel.find({ orgId: { $in: ids } }).select("orgId balanceCredits currency remainingCalls totalPurchasedCalls connectedCallsUsed lastPaymentAt lastPaymentStatus").lean(),
    BillingSubscriptionModel.find({ orgId: { $in: orgObjectIds } }).select("orgId plan billingMode status dailyCallLimit concurrentCallLimit activeCallSlots customPerMinuteInr whatsappPlan whatsappPlanStatus currentPeriodEnd assignedByAdmin").lean(),
    CallDetailRecordModel.aggregate([
      { $match: { ownerId: { $in: ids } } },
      {
        $group: {
          _id: "$ownerId",
          callsTotal: { $sum: 1 },
          connectedCallsTotal: { $sum: { $cond: [CONNECTED_CALL_EXPR, 1, 0] } },
          callsToday: { $sum: { $cond: [{ $gte: ["$createdAt", todayStart] }, 1, 0] } },
          connectedCallsToday: {
            $sum: {
              $cond: [
                { $and: [{ $gte: ["$createdAt", todayStart] }, CONNECTED_CALL_EXPR] },
                1,
                0,
              ],
            },
          },
          callsThisMonth: { $sum: { $cond: [{ $gte: ["$createdAt", monthStart] }, 1, 0] } },
          connectedCallsThisMonth: {
            $sum: {
              $cond: [
                { $and: [{ $gte: ["$createdAt", monthStart] }, CONNECTED_CALL_EXPR] },
                1,
                0,
              ],
            },
          },
          lastCallAt: { $max: "$createdAt" },
        },
      },
    ]),
    PhoneNumberModel.aggregate([
      { $match: { ownerId: { $in: ids }, lifecycle: { $ne: "deleting" } } },
      { $group: { _id: "$ownerId", count: { $sum: 1 } } },
    ]),
  ]);

  const ownerMap = new Map(owners.map((owner) => [String(owner._id), owner]));
  const walletMap = new Map(wallets.map((wallet) => [wallet.orgId, wallet]));
  const subscriptionMap = new Map(subscriptions.map((sub) => [String(sub.orgId), sub]));
  const invoiceMap = new Map(invoiceSummaries.map((summary) => [String(summary._id), summary]));
  const callMap = new Map(accountCallAgg.map((row) => [String(row._id), row]));
  const phoneMap = new Map(phoneAgg.map((row) => [String(row._id), Number(row.count ?? 0)]));

  const modeCountMap = new Map(subModeCounts.map((row) => [String(row._id), Number(row.count ?? 0)]));
  const perCallAccounts = modeCountMap.get("per_call") ?? 0;
  const perMinuteAccounts = modeCountMap.get("per_minute") ?? 0;
  const defaultAccounts = Math.max(0, allDirectOrgs.length - perCallAccounts - perMinuteAccounts);
  const platformCalls = platformCallAgg[0] ?? {};
  const inrRevenueRow = revenueAgg.find((r) => r._id === "INR");
  const paidInvoicesCount = revenueAgg.reduce((acc, row) => acc + Number(row.count ?? 0), 0);

  response.json({
    page,
    total,
    limit,
    callingPlans: publicCallingPlans,
    whatsappPlans: publicWhatsAppPlans,
    concurrencyPacks: publicConcurrencyPacks,
    overview: {
      totalAccounts: allDirectOrgs.length,
      perCallAccounts,
      perMinuteAccounts,
      defaultAccounts,
      activeWhatsappSubs: waActiveCount,
      totalPhoneNumbers,
      totalConcurrencySlots: Number(concAgg[0]?.totalSlots ?? 0),
      callsTotal: Number(platformCalls.callsTotal ?? 0),
      connectedCallsTotal: Number(platformCalls.connectedCallsTotal ?? 0),
      callsToday: Number(platformCalls.callsToday ?? 0),
      connectedCallsToday: Number(platformCalls.connectedCallsToday ?? 0),
      callsThisMonth: Number(platformCalls.callsThisMonth ?? 0),
      connectedCallsThisMonth: Number(platformCalls.connectedCallsThisMonth ?? 0),
      paidInvoicesCount,
      totalRevenueInrMinor: Number(inrRevenueRow?.amountPaidMinor ?? 0),
      masterVobizConfigured: masterVobiz.configured,
    },
    accounts: organizations.map((org) => {
      const idStr = String(org._id);
      const invoiceSummary = invoiceMap.get(idStr);
      const callRow = callMap.get(idStr);
      const callsTotal = Number(callRow?.callsTotal ?? 0);
      const connectedCallsTotal = Number(callRow?.connectedCallsTotal ?? 0);
      return {
        ...org,
        owner: ownerMap.get(String(org.ownerUserId)) ?? null,
        wallet: walletMap.get(idStr) ?? null,
        subscription: subscriptionMap.get(idStr) ?? null,
        invoiceCount: invoiceSummary?.invoiceCount ?? 0,
        lastInvoice: invoiceSummary?.lastInvoice ?? null,
        phoneNumberCount: phoneMap.get(idStr) ?? 0,
        callStats: {
          callsTotal,
          connectedCallsTotal,
          unansweredTotal: Math.max(0, callsTotal - connectedCallsTotal),
          callsToday: Number(callRow?.callsToday ?? 0),
          connectedCallsToday: Number(callRow?.connectedCallsToday ?? 0),
          callsThisMonth: Number(callRow?.callsThisMonth ?? 0),
          connectedCallsThisMonth: Number(callRow?.connectedCallsThisMonth ?? 0),
          lastCallAt: callRow?.lastCallAt ?? null,
        },
      };
    }),
  });
}));
platformRouter.get("/billing/accounts/:orgId", asyncHandler(async (request: AuthenticatedRequest, response: Response) => {
  if (!isValidObjectId(request.params.orgId)) throw new HttpError(400, "Invalid account ID.");
  const organization = await OrganizationModel.findById(request.params.orgId).select("name slug ownerUserId billingProfile referralCode createdAt whiteLabelAccountId").lean();
  if (!organization) throw new HttpError(404, "Account not found.");
  const todayStart = startOfUtcDay();
  const monthStart = startOfUtcMonth();
  const [owner, wallet, subscription, invoices, transactions, concurrencyCapacity, phoneNumbers, recentCalls, callAgg] = await Promise.all([
    UserModel.findById(organization.ownerUserId).select("name email").lean(),
    ensureCreditWallet(request.params.orgId),
    ensureBillingSubscription(request.params.orgId),
    BillingInvoiceModel.find({ orgId: request.params.orgId }).sort({ createdAt: -1 }).limit(100).lean(),
    BillingTransactionModel.find({
      orgId: request.params.orgId,
      category: { $in: ["payment", "auto_reload", "plan", "concurrency", "phone_number", "call", "adjustment"] },
    }).sort({ createdAt: -1 }).limit(150).lean(),
    organizationCallCapacity(request.params.orgId),
    PhoneNumberModel.find({ ownerId: request.params.orgId, lifecycle: { $ne: "deleting" } })
      .select("number label direction region provider vobizSource status setupFee monthlyFee currency createdAt")
      .sort({ createdAt: -1 })
      .lean(),
    CallDetailRecordModel.find({ ownerId: request.params.orgId })
      .select("callSid direction status connected callCreditDeducted durationSeconds callerNumber calledNumber endReason startedAt endedAt createdAt provider model")
      .sort({ createdAt: -1 })
      .limit(60)
      .lean(),
    CallDetailRecordModel.aggregate([
      { $match: { ownerId: request.params.orgId } },
      {
        $group: {
          _id: null,
          callsTotal: { $sum: 1 },
          connectedCallsTotal: { $sum: { $cond: [CONNECTED_CALL_EXPR, 1, 0] } },
          callsToday: { $sum: { $cond: [{ $gte: ["$createdAt", todayStart] }, 1, 0] } },
          connectedCallsToday: {
            $sum: {
              $cond: [
                { $and: [{ $gte: ["$createdAt", todayStart] }, CONNECTED_CALL_EXPR] },
                1,
                0,
              ],
            },
          },
          callsThisMonth: { $sum: { $cond: [{ $gte: ["$createdAt", monthStart] }, 1, 0] } },
          connectedCallsThisMonth: {
            $sum: {
              $cond: [
                { $and: [{ $gte: ["$createdAt", monthStart] }, CONNECTED_CALL_EXPR] },
                1,
                0,
              ],
            },
          },
          totalDurationSeconds: { $sum: { $ifNull: ["$durationSeconds", 0] } },
        },
      },
    ]),
  ]);
  const callAllowance = await getPerCallAllowanceStatus(request.params.orgId, subscription, wallet);
  const stats = callAgg[0] ?? {};
  const callsTotal = Number(stats.callsTotal ?? 0);
  const connectedCallsTotal = Number(stats.connectedCallsTotal ?? 0);
  response.json({
    organization,
    owner,
    wallet,
    inrPerUsd: Number.isFinite(env.costRates.inrPerUsd) && env.costRates.inrPerUsd > 0 ? env.costRates.inrPerUsd : 96.5,
    subscription,
    callAllowance,
    concurrencyCapacity,
    concurrencyPacks: publicConcurrencyPacks,
    callingPlans: publicCallingPlans,
    whatsappPlans: publicWhatsAppPlans,
    phoneNumbers,
    recentCalls,
    callStats: {
      callsTotal,
      connectedCallsTotal,
      unansweredTotal: Math.max(0, callsTotal - connectedCallsTotal),
      callsToday: Number(stats.callsToday ?? 0),
      connectedCallsToday: Number(stats.connectedCallsToday ?? 0),
      callsThisMonth: Number(stats.callsThisMonth ?? 0),
      connectedCallsThisMonth: Number(stats.connectedCallsThisMonth ?? 0),
      totalDurationSeconds: Number(stats.totalDurationSeconds ?? 0),
    },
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

  const rawConcurrencyLimit = request.body?.concurrentCallLimit;
  let concurrentCallLimit: number | null | undefined;
  if (rawConcurrencyLimit !== undefined) {
    if (rawConcurrencyLimit === null || rawConcurrencyLimit === "") {
      concurrentCallLimit = null;
    } else {
      const parsed = Number(rawConcurrencyLimit);
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > 100_000) {
        throw new HttpError(400, "concurrentCallLimit must be between 0 and 100,000.");
      }
      concurrentCallLimit = Math.floor(parsed);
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
  const creditPlanAmountToWallet = request.body?.creditPlanAmountToWallet === true;

  const beforeSub = await ensureBillingSubscription(request.params.orgId);
  const beforeWallet = await ensureCreditWallet(request.params.orgId);

  const updated = await adminUpdateOrgBilling({
    orgId: request.params.orgId,
    billingMode,
    plan,
    dailyCallLimit,
    concurrentCallLimit,
    customPerMinuteInr,
    whatsappPlan,
    whatsappPlanStatus,
    status,
    periodDays,
    adminNotes,
    callsMode,
    callsAmount,
    creditPlanAmountToWallet,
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
      concurrentCallLimit: beforeSub.concurrentCallLimit,
      customPerMinuteInr: beforeSub.customPerMinuteInr,
      whatsappPlan: beforeSub.whatsappPlan,
      remainingCalls: beforeWallet.remainingCalls,
      balanceCredits: beforeWallet.balanceCredits,
    },
    after: {
      billingMode: updated.subscription?.billingMode,
      plan: updated.subscription?.plan,
      dailyCallLimit: updated.subscription?.dailyCallLimit,
      concurrentCallLimit: updated.subscription?.concurrentCallLimit,
      customPerMinuteInr: updated.subscription?.customPerMinuteInr,
      whatsappPlan: updated.subscription?.whatsappPlan,
      remainingCalls: updated.wallet?.remainingCalls,
      balanceCredits: updated.wallet?.balanceCredits,
      creditPlanAmountToWallet,
    },
  });

  const [callAllowance, concurrencyCapacity] = await Promise.all([
    getPerCallAllowanceStatus(
      request.params.orgId,
      updated.subscription,
      updated.wallet,
    ),
    organizationCallCapacity(request.params.orgId),
  ]);
  response.json({
    subscription: updated.subscription,
    wallet: updated.wallet,
    callAllowance,
    concurrencyCapacity,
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
