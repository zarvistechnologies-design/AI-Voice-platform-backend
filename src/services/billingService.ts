import { randomBytes } from "node:crypto";
import { startSession, type HydratedDocument } from "mongoose";

import { Types } from "mongoose";

import { env } from "../config/env.js";
import { BillingSubscriptionModel } from "../models/BillingSubscription.js";
import {
  BillingTransactionModel,
  type BillingTransaction,
} from "../models/BillingTransaction.js";
import { CallDetailRecordModel } from "../models/CallDetailRecord.js";
import { CreditWalletModel } from "../models/CreditWallet.js";
import { OrganizationMemberModel } from "../models/OrganizationMember.js";
import { PhoneNumberModel } from "../models/PhoneNumber.js";
import { VoiceAgentModel } from "../models/VoiceAgent.js";
import { OrganizationModel } from "../models/Organization.js";
import { WhiteLabelAccountModel } from "../models/WhiteLabelAccount.js";
import { WhiteLabelSubscriptionModel } from "../models/WhiteLabelSubscription.js";
import { HttpError } from "../utils/httpError.js";
import { RECHARGE_GST_RATE_BPS } from "../utils/rechargePricing.js";
import {
  CONCURRENCY_SLOT_PRICE_INR,
  DEFAULT_FREE_CONCURRENCY,
  callingPlans,
  findConcurrencyPack,
  findPurchasablePlan,
  whatsappPlans,
  type BillingMode,
  type CallingPlanId,
  type WhatsAppPlanId,
} from "../config/planCatalog.js";
import { usdToWalletRate, walletCurrency } from "./billingCurrency.js";
import {
  checkAndTriggerBalanceAlerts,
  sendRechargeSuccessEmail,
} from "./emailAutomationService.js";

export const planCatalog = {
  free: {
    id: "free",
    name: "Pay as you go",
    monthlyPrice: 0,
    limits: { agents: null, members: null, phoneNumbers: null, monthlyMinutes: null },
  },
} as const;

function positiveNumber(value: number, fallback: number) {
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function roundedCredits(value: number) {
  return Math.round(value * 1_000_000) / 1_000_000;
}

export function inrToWalletAmount(amountInr: number, walletCurrencyValue: unknown) {
  const inrPerUsd = Number.isFinite(env.costRates.inrPerUsd) && env.costRates.inrPerUsd > 0
    ? env.costRates.inrPerUsd
    : 96.5;
  return String(walletCurrencyValue ?? "").toUpperCase() === "INR"
    ? roundedCredits(amountInr)
    : roundedCredits(amountInr / inrPerUsd);
}

export function callChargeAdjustment(targetCharge: number, ledgerAmounts: number[]) {
  const netCharged = roundedCredits(Math.max(
    0,
    -ledgerAmounts.reduce((sum, amount) => sum + amount, 0),
  ));
  return {
    netCharged,
    delta: roundedCredits(Math.max(0, targetCharge) - netCharged),
  };
}

function isDuplicateKeyError(error: unknown) {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === 11000);
}

export const creditBillingSettings = {
  currency: "USD",
  rechargeGstRateBps: RECHARGE_GST_RATE_BPS,
  initialCredits: positiveNumber(env.billing.initialCredits, 0),
  minimumCallStartCredits: positiveNumber(env.billing.minimumCallStartCredits, 0.05),
  markupMultiplier: 1,
  platformFeeInrPerMinute: positiveNumber(env.costRates.platformFeeInrPerMinute, 2),
};

export async function ensureBillingSubscription(orgId: string) {
  return BillingSubscriptionModel.findOneAndUpdate(
    { orgId },
    {
      $setOnInsert: {
        orgId,
        plan: "free",
        status: "active",
        provider: "internal",
        concurrentCallLimit: DEFAULT_FREE_CONCURRENCY,
      },
    },
    { new: true, upsert: true, runValidators: true },
  );
}

export async function ensureCreditWallet(orgId: string) {
  const organization = env.whiteLabelEnabled
    ? await OrganizationModel.findById(orgId).select("whiteLabelAccountId whiteLabelOwnerAccountId").lean()
    : null;
  const initialCredits = organization?.whiteLabelAccountId ? 0 : creditBillingSettings.initialCredits;
  const whiteLabelSubscription = organization?.whiteLabelAccountId
    ? await WhiteLabelSubscriptionModel.findOne({ orgId }).select("priceSnapshot").lean()
    : null;
  const subscriptionCurrency = (whiteLabelSubscription?.priceSnapshot as Record<string, unknown> | undefined)?.currency;
  if (organization?.whiteLabelAccountId && subscriptionCurrency !== "INR" && subscriptionCurrency !== "USD") {
    throw new HttpError(409, "Customer subscription has no valid billing currency. Contact the provider before using credits.");
  }
  const partnerAccount = !organization?.whiteLabelAccountId && organization?.whiteLabelOwnerAccountId
    ? await WhiteLabelAccountModel.findById(organization.whiteLabelOwnerAccountId).select("contract.currency").lean()
    : null;
  const partnerContractCurrency = partnerAccount?.contract?.currency;
  const configuredCurrency = String(subscriptionCurrency ?? partnerContractCurrency ?? creditBillingSettings.currency).toUpperCase();
  const walletCurrency = configuredCurrency === "INR" ? "INR" : "USD";
  const wallet = await CreditWalletModel.findOneAndUpdate(
    { orgId },
    {
      $setOnInsert: {
        orgId,
        balanceCredits: initialCredits,
        lifetimePurchasedCredits: initialCredits,
        currency: walletCurrency,
      },
      $set: { lastCheckedAt: new Date() },
    },
    { new: true, upsert: true, runValidators: true },
  );

  if (organization?.whiteLabelAccountId && wallet.currency !== walletCurrency) {
    throw new HttpError(
      409,
      `Customer wallet is ${wallet.currency}, but the subscription is ${walletCurrency}. Contact the provider to reconcile the billing currency before using credits.`,
    );
  }

  return wallet;
}

function monthStart() {
  const date = new Date();
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1));
}

export function istDayStart(reference = new Date()) {
  const istOffsetMs = 5.5 * 60 * 60 * 1_000;
  const shifted = new Date(reference.getTime() + istOffsetMs);
  return new Date(
    Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate()) - istOffsetMs,
  );
}

const DAILY_LIMIT_PLANS = new Set<string>(["calling_starter", "calling_growth", "calling_business"]);

export function isDailyLimitCallingPlan(plan: string) {
  return DAILY_LIMIT_PLANS.has(plan);
}

export async function getConnectedCallCounts(orgId: string) {
  const dayStart = istDayStart();
  const month = monthStart();
  const [today, thisMonth, total] = await Promise.all([
    CallDetailRecordModel.countDocuments({
      ownerId: orgId,
      $or: [{ connected: true }, { startedAt: { $ne: null } }],
      createdAt: { $gte: dayStart },
    }),
    CallDetailRecordModel.countDocuments({
      ownerId: orgId,
      $or: [{ connected: true }, { startedAt: { $ne: null } }],
      createdAt: { $gte: month },
    }),
    CallDetailRecordModel.countDocuments({
      ownerId: orgId,
      $or: [{ connected: true }, { startedAt: { $ne: null } }],
    }),
  ]);
  return { today, thisMonth, total };
}

export async function getPerCallAllowanceStatus(
  orgId: string,
  subscription: {
    plan?: string;
    billingMode?: string;
    status?: string;
    dailyCallLimit?: number | null;
    currentPeriodEnd?: Date | null;
  } | null,
  wallet: {
    remainingCalls?: number;
    totalPurchasedCalls?: number;
    connectedCallsUsed?: number;
  } | null,
) {
  const counts = await getConnectedCallCounts(orgId);
  const plan = String(subscription?.plan ?? "free");
  const billingMode = (subscription?.billingMode ?? "default") as BillingMode;
  const remainingCalls = Math.max(0, Number(wallet?.remainingCalls ?? 0));
  const totalPurchasedCalls = Math.max(0, Number(wallet?.totalPurchasedCalls ?? 0));
  const connectedCallsUsed = Math.max(0, Number(wallet?.connectedCallsUsed ?? 0));
  const planDef = callingPlans[plan as CallingPlanId] ?? callingPlans.free;
  const configuredDailyLimit = subscription?.dailyCallLimit ?? planDef.dailyCallLimit ?? null;
  const periodActive = !subscription?.currentPeriodEnd || new Date(subscription.currentPeriodEnd) > new Date();
  const subscriptionActive = subscription?.status === "active" || subscription?.status === "trialing";
  const usesDailyCeiling = (isDailyLimitCallingPlan(plan) || (plan === "calling_custom" && Number(configuredDailyLimit) > 0))
    && Number(configuredDailyLimit) > 0;

  let blocked = false;
  let blockReason = "";
  let exhausted = false;

  if (billingMode === "per_call") {
    if (usesDailyCeiling) {
      if (!subscriptionActive || !periodActive) {
        blocked = true;
        exhausted = true;
        blockReason = "Your monthly calling plan is inactive or expired. Recharge or renew your plan in Billing to continue calling.";
      } else if (counts.today >= Number(configuredDailyLimit)) {
        if (remainingCalls > 0) {
          // Allow spillover into purchased call pack if user also has pack credits.
          blocked = false;
        } else {
          blocked = true;
          exhausted = true;
          blockReason = `Daily ceiling of ${configuredDailyLimit} connected calls reached for today. Upgrade your plan or purchase a call pack in Billing.`;
        }
      }
    } else if (remainingCalls <= 0) {
      blocked = true;
      exhausted = true;
      blockReason = totalPurchasedCalls > 0
        ? "All purchased connected calls have been exhausted (0 calls remaining). Please recharge in Billing to continue calling."
        : "No connected calls remaining. Choose a calling plan and recharge in Billing to start calling.";
    }
  }

  const dailyRemaining = usesDailyCeiling && subscriptionActive && periodActive
    ? Math.max(0, Number(configuredDailyLimit) - counts.today)
    : null;

  return {
    billingMode,
    plan,
    usesDailyCeiling,
    dailyCallLimit: usesDailyCeiling ? Number(configuredDailyLimit) : null,
    dailyConnectedCalls: counts.today,
    dailyRemaining,
    monthlyConnectedCalls: counts.thisMonth,
    totalConnectedCalls: Math.max(counts.total, connectedCallsUsed),
    remainingCalls,
    totalPurchasedCalls,
    connectedCallsUsed: Math.max(counts.total, connectedCallsUsed),
    exhausted,
    blocked,
    blockReason,
  };
}

export async function whiteLabelPeriodMinutes(orgId: string, start?: Date | null, end?: Date | null) {
  const createdAt: Record<string, Date> = { $gte: start ?? monthStart() };
  if (end) createdAt.$lt = end;
  const usage = await CallDetailRecordModel.aggregate<{ seconds: number }>([
    { $match: { ownerId: orgId, createdAt } },
    { $group: { _id: null, seconds: { $sum: "$durationSeconds" } } },
  ]);
  return Math.max(0, Number(usage[0]?.seconds ?? 0) / 60);
}

export async function billingUsage(orgId: string) {
  const [agents, members, phoneNumbers, callUsage, creditUsage, connectedCounts] = await Promise.all([
    VoiceAgentModel.countDocuments({ ownerId: orgId }),
    OrganizationMemberModel.countDocuments({ orgId }),
    PhoneNumberModel.countDocuments({ ownerId: orgId }),
    CallDetailRecordModel.aggregate([
      { $match: { ownerId: orgId, createdAt: { $gte: monthStart() } } },
      {
        $group: {
          _id: null,
          calls: { $sum: 1 },
          seconds: { $sum: "$durationSeconds" },
          providerCost: {
            $sum: {
              $add: [
                { $ifNull: ["$costBreakdown.llm", 0] },
                { $ifNull: ["$costBreakdown.stt", 0] },
                { $ifNull: ["$costBreakdown.tts", 0] },
              ],
            },
          },
          customerCost: {
            $sum: {
              $ifNull: [
                "$costBreakdown.customerCost",
                {
                  $add: [
                    { $ifNull: ["$costBreakdown.llm", 0] },
                    { $ifNull: ["$costBreakdown.stt", 0] },
                    { $ifNull: ["$costBreakdown.tts", 0] },
                  ],
                },
              ],
            },
          },
          llmTokens: { $sum: "$llmTokens" },
          sttSeconds: { $sum: "$sttSeconds" },
          ttsCharacters: { $sum: "$ttsCharacters" },
        },
      },
    ]),
    BillingTransactionModel.aggregate([
      { $match: { orgId, category: "call", type: { $in: ["deduction", "refund"] }, createdAt: { $gte: monthStart() } } },
      { $group: { _id: null, chargedCredits: { $sum: "$amountCredits" } } },
    ]),
    getConnectedCallCounts(orgId),
  ]);
  const call = callUsage[0] ?? {};
  const credits = creditUsage[0] ?? {};
  return {
    agents,
    members,
    phoneNumbers,
    calls: call.calls ?? 0,
    connectedCallsToday: connectedCounts.today,
    connectedCallsThisMonth: connectedCounts.thisMonth,
    connectedCallsTotal: connectedCounts.total,
    minutes: Math.round(((call.seconds ?? 0) / 60) * 100) / 100,
    providerCost: call.providerCost ?? 0,
    customerCost: call.customerCost ?? call.providerCost ?? 0,
    llmTokens: call.llmTokens ?? 0,
    sttSeconds: call.sttSeconds ?? 0,
    ttsCharacters: call.ttsCharacters ?? 0,
    chargedCredits: Math.max(0, -(credits.chargedCredits ?? 0)),
  };
}

export async function assertCallCapacity(orgId: string) {
  const wallet = await ensureCreditWallet(orgId);
  const organization = env.whiteLabelEnabled
    ? await OrganizationModel.findById(orgId).select("whiteLabelAccountId").lean()
    : null;
  if (!organization?.whiteLabelAccountId) {
    const directSub = await BillingSubscriptionModel.findOne({ orgId })
      .select("plan billingMode status dailyCallLimit customPerMinuteInr currentPeriodEnd")
      .lean();
    if (directSub?.billingMode === "per_call") {
      const allowance = await getPerCallAllowanceStatus(orgId, directSub, wallet);
      if (allowance.blocked) {
        throw new HttpError(402, allowance.blockReason);
      }
      return;
    }
  }
  const whiteLabelSubscription = organization?.whiteLabelAccountId
    ? await WhiteLabelSubscriptionModel.findOne({
        orgId,
        accountId: organization.whiteLabelAccountId,
        status: { $in: ["active", "trialing", "past_due"] },
      })
      .select("accountId status priceSnapshot allowancesSnapshot usagePricingSnapshot currentPeriodStart currentPeriodEnd graceEndsAt")
      .lean()
    : null;
  const whiteLabelAccount = whiteLabelSubscription?.accountId
    ? await WhiteLabelAccountModel.findById(whiteLabelSubscription.accountId)
      .select("ownerOrgId status billingStatus contract.usageBillingMode")
      .lean()
    : null;
  if (organization?.whiteLabelAccountId) {
    const price = (whiteLabelSubscription?.priceSnapshot ?? {}) as Record<string, unknown>;
    const periodActive = price.billingType === "permanent"
      || !whiteLabelSubscription?.currentPeriodEnd
      || whiteLabelSubscription.currentPeriodEnd > new Date();
    const activeStatus = whiteLabelSubscription?.status === "active" || whiteLabelSubscription?.status === "trialing";
    const withinGrace = whiteLabelSubscription?.status === "past_due"
      && Boolean(whiteLabelSubscription.graceEndsAt && whiteLabelSubscription.graceEndsAt > new Date());
    if (!whiteLabelSubscription || !(withinGrace || (activeStatus && periodActive))) {
      throw new HttpError(402, "Customer subscription is inactive or expired. Resolve billing before starting calls.");
    }
    if (
      !whiteLabelAccount
      || whiteLabelAccount.status === "suspended"
      || whiteLabelAccount.status === "terminated"
      || whiteLabelAccount.billingStatus === "suspended"
      || whiteLabelAccount.billingStatus === "cancelled"
    ) {
      throw new HttpError(402, "White-label partner account is suspended or inactive. Calls cannot start until partner status is restored.");
    }
  }
  if (whiteLabelAccount && whiteLabelAccount.contract?.usageBillingMode !== "invoice") {
    const partnerWallet = await ensureCreditWallet(String(whiteLabelAccount.ownerOrgId));
    const partnerMinimumCredits = roundedCredits(
      creditBillingSettings.minimumCallStartCredits * usdToWalletRate(partnerWallet.currency, env.costRates.inrPerUsd),
    );
    if (partnerWallet.balanceCredits < partnerMinimumCredits) {
      throw new HttpError(402, "Partner prepaid wallet is insufficient. The partner must add credits before customer calls can start.");
    }
  }
  const usagePricing = (whiteLabelSubscription?.usagePricingSnapshot ?? {}) as Record<string, unknown>;
  const includedMinutes = Math.max(0, Number((whiteLabelSubscription?.allowancesSnapshot as Record<string, unknown> | undefined)?.includedMinutes ?? 0));
  const includedOnly = whiteLabelSubscription && usagePricing.mode === "included_only";
  const overageBlockedAfterIncluded = Boolean(
    whiteLabelSubscription
    && includedMinutes > 0
    && usagePricing.overageEnabled === false,
  );
  if (includedOnly || overageBlockedAfterIncluded) {
    const usedMinutes = whiteLabelSubscription!.status === "past_due"
      ? includedMinutes
      : await whiteLabelPeriodMinutes(orgId, whiteLabelSubscription!.currentPeriodStart, whiteLabelSubscription!.currentPeriodEnd);
    if (includedMinutes > 0 && usedMinutes < includedMinutes && wallet.balanceCredits >= 0) return;
    throw new HttpError(
      402,
      `Included plan allowance of ${includedMinutes} minutes is exhausted and wallet overage is disabled on this plan.`,
    );
  }
  const minimumCredits = wallet.currency === "INR"
    ? roundedCredits(creditBillingSettings.minimumCallStartCredits * env.costRates.inrPerUsd)
    : creditBillingSettings.minimumCallStartCredits;
  if (wallet.balanceCredits < minimumCredits) {
    // Included plan minutes are usable even when no monetary credits were
    // assigned. Debt still blocks new calls until the wallet is replenished.
    if (whiteLabelSubscription && whiteLabelSubscription.status !== "past_due" && wallet.balanceCredits >= 0) {
      const includedMinutes = Number((whiteLabelSubscription.allowancesSnapshot as Record<string, unknown> | undefined)?.includedMinutes ?? 0);
      if (includedMinutes > 0) {
        const usedMinutes = await whiteLabelPeriodMinutes(orgId, whiteLabelSubscription.currentPeriodStart, whiteLabelSubscription.currentPeriodEnd);
        if (usedMinutes < includedMinutes) return;
      }
    }
    const minimumLabel = wallet.currency === "INR"
      ? `INR ${minimumCredits.toFixed(2)}`
      : `$${creditBillingSettings.minimumCallStartCredits.toFixed(2)}`;
    throw new HttpError(
      402,
      `Insufficient credits. Add at least ${minimumLabel} before starting a call.`,
    );
  }
}

export async function recentCreditTransactions(orgId: string, limit = 50, includeCalls = false) {
  // Only expose customer-facing ledger fields. Call transactions also contain
  // wholesale costs and partner margins that must stay private.
  return BillingTransactionModel.find({ orgId, ...(includeCalls ? {} : { category: { $ne: "call" } }) })
    .select("type category amountCredits currency description callId balanceAfterCredits createdAt")
    .sort({ createdAt: -1 })
    .limit(Math.min(100, Math.max(1, limit)));
}

export async function updateAutoReloadSettings(
  orgId: string,
  input: { enabled: boolean; thresholdCredits: number; reloadAmountCredits: number },
) {
  await ensureCreditWallet(orgId);
  return CreditWalletModel.findOneAndUpdate(
    { orgId },
    {
      $set: {
        autoReloadEnabled: input.enabled,
        reloadThresholdCredits: Math.max(0, roundedCredits(input.thresholdCredits)),
        reloadAmountCredits: Math.max(1, roundedCredits(input.reloadAmountCredits)),
        lastCheckedAt: new Date(),
      },
    },
    { new: true, runValidators: true },
  );
}

export async function setCreditWalletBalance(input: {
  orgId: string;
  balanceCredits: number;
  currency?: "USD" | "INR";
  description?: string;
  idempotencyKey?: string;
  expectedCurrency?: string;
}) {
  const balanceCredits = roundedCredits(input.balanceCredits);
  if (balanceCredits < 0) throw new HttpError(400, "Wallet balance cannot be negative.");
  await ensureCreditWallet(input.orgId);
  const session = await startSession();
  let transaction: HydratedDocument<BillingTransaction> | null = null;
  let created = false;
  try {
    await session.withTransaction(async () => {
      transaction = null;
      created = false;
      const existingWallet = await CreditWalletModel.findOne({ orgId: input.orgId }).session(session);
      if (!existingWallet) throw new Error("Credit wallet disappeared during balance update.");
      const targetCurrency = input.currency ?? (existingWallet.currency === "INR" ? "INR" : "USD");
      const previousBalance = Number(existingWallet.balanceCredits ?? 0);
      const delta = roundedCredits(balanceCredits - previousBalance);
      const wallet = await CreditWalletModel.findOneAndUpdate(
        { orgId: input.orgId, ...(input.expectedCurrency ? { currency: input.expectedCurrency } : {}) },
        {
          $set: {
            balanceCredits,
            lifetimePurchasedCredits: balanceCredits,
            currency: targetCurrency,
            paymentProvider: "internal",
            lastPaymentStatus: "success",
            lastPaymentAmountCredits: balanceCredits,
            lastPaymentAt: new Date(),
            lastCheckedAt: new Date(),
          },
        },
        { new: true, runValidators: true, session },
      );
      if (!wallet) throw new HttpError(409, "Wallet currency changed before balance update.");

      [transaction] = await BillingTransactionModel.create([{
        orgId: input.orgId,
        type: delta >= 0 ? "topup" : "deduction",
        category: "adjustment",
        amountCredits: delta,
        currency: targetCurrency,
        description: input.description ?? `Wallet balance set to ${targetCurrency} ${balanceCredits.toFixed(2)}`,
        ...(input.idempotencyKey ? { paymentClaimKey: `internal:${input.idempotencyKey}` } : {}),
        balanceAfterCredits: wallet.balanceCredits,
      }], { session });
      created = true;
    }, {
      readConcern: { level: "snapshot" },
      writeConcern: { w: "majority" },
    });
  } finally {
    await session.endSession();
  }
  if (!transaction) throw new Error("Could not update wallet balance.");
  return transaction as HydratedDocument<BillingTransaction>;
}

export async function recordCreditTopUp(input: {
  orgId: string;
  amountCredits: number;
  type?: "topup" | "auto_reload";
  category?: "payment" | "auto_reload" | "adjustment";
  paymentProvider?: "razorpay" | "internal";
  razorpayOrderId?: string;
  razorpayPaymentId?: string;
  description?: string;
  idempotencyKey?: string;
  expectedCurrency?: string;
}) {
  const amountCredits = roundedCredits(input.amountCredits);
  if (amountCredits <= 0) throw new HttpError(400, "Top-up amount must be greater than zero.");
  const paymentClaimKey = input.idempotencyKey
    ? `internal:${input.idempotencyKey}`
    : input.razorpayPaymentId
    ? "razorpay:payment:" + input.razorpayPaymentId
    : input.razorpayOrderId
      ? "razorpay:order:" + input.razorpayOrderId
      : "";
  const paymentIdentityFilters: Record<string, string>[] = paymentClaimKey
    ? [
        { paymentClaimKey },
        ...(input.razorpayPaymentId ? [{ razorpayPaymentId: input.razorpayPaymentId }] : []),
        ...(input.razorpayOrderId ? [{ razorpayOrderId: input.razorpayOrderId }] : []),
      ]
    : [];
  await ensureCreditWallet(input.orgId);
  const session = await startSession();
  let transaction: HydratedDocument<BillingTransaction> | null = null;
  let created = false;
  try {
    await session.withTransaction(async () => {
      transaction = null;
      created = false;
      if (paymentClaimKey) {
        const existing = await BillingTransactionModel.findOne({ $or: paymentIdentityFilters })
          .select("+paymentClaimKey")
          .session(session);
        if (existing) {
          if (!existing.paymentClaimKey) {
            await BillingTransactionModel.updateOne(
              { _id: existing._id, paymentClaimKey: { $in: [null, ""] } },
              { $set: { paymentClaimKey } },
              { session },
            );
          }
          transaction = existing;
          return;
        }
      }

      // The wallet credit and its unique provider claim commit together. A
      // retried payment webhook can never increment without the ledger row.
      const wallet = await CreditWalletModel.findOneAndUpdate(
        { orgId: input.orgId, ...(input.expectedCurrency ? { currency: input.expectedCurrency } : {}) },
        {
          $inc: { balanceCredits: amountCredits, lifetimePurchasedCredits: amountCredits },
          $set: {
            paymentProvider: input.paymentProvider ?? (input.razorpayPaymentId ? "razorpay" : "internal"),
            lastPaymentStatus: "success",
            lastPaymentAmountCredits: amountCredits,
            lastPaymentAt: new Date(),
            lastCheckedAt: new Date(),
          },
          ...(input.type === "auto_reload"
            ? { $unset: { autoReloadLockUntil: "", autoReloadIdempotencyKey: "" } }
            : {}),
        },
        { new: true, runValidators: true, session },
      );
      if (!wallet) throw new HttpError(409, "Wallet currency changed before payment settlement. Contact support for reconciliation.");

      [transaction] = await BillingTransactionModel.create([{
        orgId: input.orgId,
        type: input.type ?? "topup",
        category: input.category ?? "payment",
        amountCredits,
        currency: wallet.currency,
        description: input.description ?? `Credit top-up: $${amountCredits.toFixed(2)}`,
        ...(input.razorpayOrderId ? { razorpayOrderId: input.razorpayOrderId } : {}),
        ...(input.razorpayPaymentId ? { razorpayPaymentId: input.razorpayPaymentId } : {}),
        ...(paymentClaimKey ? { paymentClaimKey } : {}),
        balanceAfterCredits: wallet.balanceCredits,
      }], { session });
      created = true;
    }, {
      readConcern: { level: "snapshot" },
      writeConcern: { w: "majority" },
    });
  } catch (error) {
    if (!paymentClaimKey || !isDuplicateKeyError(error)) throw error;
    // Concurrent payment deliveries may both observe an empty snapshot. The
    // unique claim aborts the loser transaction (including its wallet credit),
    // then the loser returns the already-committed ledger row idempotently.
    for (const delayMs of [0, 25, 100]) {
      if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
      transaction = await BillingTransactionModel.findOne({ $or: paymentIdentityFilters })
        .select("+paymentClaimKey");
      if (transaction) break;
    }
    if (!transaction) throw error;
  } finally {
    await session.endSession();
  }
  if (!transaction) throw new Error("Credit top-up transaction completed without a ledger result.");
  const createdTx = transaction as HydratedDocument<BillingTransaction>;
  if (created) void sendRechargeSuccessEmail({
    orgId: input.orgId,
    amountPaidFormatted: input.description || `$${amountCredits.toFixed(2)}`,
    creditsAdded: amountCredits,
    newBalanceCredits: createdTx.balanceAfterCredits ?? amountCredits,
    currency: createdTx.currency || "USD",
    invoiceNumber: input.razorpayPaymentId
      ? `VZN-${input.razorpayPaymentId.replace(/^pay_/, "").slice(-12).toUpperCase()}`
      : undefined,
  });
  return createdTx;
}

export function calculateWhiteLabelUsageCharge(input: {
  providerCostUsd: number;
  platformFeeUsd: number;
  durationSeconds: number;
  currency: "USD" | "INR";
  inrPerUsd: number;
  usagePricing: Record<string, unknown>;
  includedSecondsRemaining?: number;
}) {
  const fxRate = input.currency === "INR" ? positiveNumber(input.inrPerUsd, 1) : 1;
  const providerCost = roundedCredits(Math.max(0, input.providerCostUsd) * fxRate);
  const platformFee = roundedCredits(Math.max(0, input.platformFeeUsd) * fxRate);
  const wholesaleCost = roundedCredits(providerCost + platformFee);
  const pricingMode = String(input.usagePricing.mode ?? "cost_markup");
  const markupBps = Math.max(0, Math.min(100_000, Number(input.usagePricing.markupBps) || 0));
  const markupMultiplier = roundedCredits(1 + markupBps / 10_000);
  const durationSeconds = Math.max(0, input.durationSeconds);
  const includedSeconds = Math.max(0, Number(input.includedSecondsRemaining) || 0);
  const billableSeconds = Math.max(0, durationSeconds - includedSeconds);
  const billableFraction = durationSeconds > 0 ? billableSeconds / durationSeconds : 0;
  let targetCharge: number;
  if (pricingMode === "fixed_per_minute") {
    const perMinute = Math.max(0, Number(input.usagePricing.perMinuteAmountMinor) || 0) / 100;
    const minimum = Math.max(0, Number(input.usagePricing.minimumCallAmountMinor) || 0) / 100;
    targetCharge = billableSeconds > 0
      ? roundedCredits(Math.max(minimum, perMinute * billableSeconds / 60))
      : 0;
  } else if (pricingMode === "included_only") {
    targetCharge = 0;
  } else {
    // Apply the partner's retail markup to provider costs only. Pass through
    // the platform fee separately so it is not marked up as provider usage.
    targetCharge = roundedCredits(
      (providerCost * markupMultiplier + platformFee) * billableFraction,
    );
  }
  return {
    targetCharge,
    providerCost,
    platformFee,
    wholesaleCost,
    partnerMargin: roundedCredits(targetCharge - wholesaleCost),
    fxRate,
    pricingMode,
    markupMultiplier,
  };
}

type CustomerCharge = {
  targetCharge: number;
  providerCost: number;
  platformFee: number;
  wholesaleCost: number;
  partnerWholesaleCost: number;
  partnerMargin: number;
  currency: "USD" | "INR";
  fxRate: number;
  pricingMode: string;
  markupMultiplier: number;
  planKey: string;
  planVersion: number;
  llm: number;
  stt: number;
  tts: number;
  pricingIncomplete: boolean;
  whiteLabelAccountId?: string;
  partnerWalletOrgId?: string;
  partnerAccountId?: string;
  partnerWalletUsageCostUsd?: number;
};

async function resolveCustomerCharge(call: {
  id: string;
  ownerId: string;
  durationSeconds: number;
  costBreakdown?: {
    pricingStatus?: "exact" | "estimated" | "unpriced";
    llm?: number;
    stt?: number;
    tts?: number;
    providerCost?: number;
    platformFee?: number;
    customerCost?: number;
    total?: number;
  };
}): Promise<CustomerCharge> {
  const sourceProviderCost = roundedCredits(
    call.costBreakdown?.providerCost ??
      ((call.costBreakdown?.llm ?? 0) +
        (call.costBreakdown?.stt ?? 0) +
        (call.costBreakdown?.tts ?? 0)),
  );
  const sourcePlatformFee = roundedCredits(call.costBreakdown?.platformFee ?? 0);
  const sourceTarget = roundedCredits(
    call.costBreakdown?.customerCost ??
      call.costBreakdown?.total ??
      (sourceProviderCost + sourcePlatformFee),
  );
  const subscription = env.whiteLabelEnabled
    ? await WhiteLabelSubscriptionModel.findOne({ orgId: call.ownerId })
      .select("accountId planKey planVersion status priceSnapshot usagePricingSnapshot allowancesSnapshot currentPeriodStart currentPeriodEnd")
      .lean()
    : null;
  const directSub = !subscription
    ? await BillingSubscriptionModel.findOne({ orgId: call.ownerId })
      .select("plan billingMode status dailyCallLimit customPerMinuteInr")
      .lean()
    : null;
  const whiteLabelAccount = subscription?.accountId
    ? await WhiteLabelAccountModel.findById(subscription.accountId)
      .select("ownerOrgId contract.usageBillingMode contract.wholesaleMarkupBps")
      .lean()
    : null;
  const usePartnerWallet = Boolean(whiteLabelAccount && whiteLabelAccount.contract?.usageBillingMode !== "invoice");
  if (!subscription) {
    // Existing direct-account wallets may be denominated in INR even though
    // provider/model prices are calculated in USD. Keep the ledger amount and
    // its currency aligned; otherwise a USD numeric value can be written into
    // an INR wallet and later be converted a second time by the dashboard.
    const wallet = await CreditWalletModel.findOne({ orgId: call.ownerId })
      .select("currency")
      .lean();
    const currency = walletCurrency(wallet?.currency);
    const fxRate = usdToWalletRate(currency, env.costRates.inrPerUsd);
    const customPerMinuteInr = Number(directSub?.customPerMinuteInr ?? 0);
    if (directSub?.billingMode === "per_minute" && Number.isFinite(customPerMinuteInr) && customPerMinuteInr > 0) {
      const inrCharge = call.durationSeconds > 0
        ? roundedCredits((call.durationSeconds / 60) * customPerMinuteInr)
        : 0;
      const negotiatedCharge = currency === "INR"
        ? inrCharge
        : roundedCredits(inrCharge / positiveNumber(env.costRates.inrPerUsd, 96.5));
      const baseWholesale = roundedCredits((sourceProviderCost + sourcePlatformFee) * fxRate);
      return {
        targetCharge: negotiatedCharge,
        providerCost: roundedCredits(sourceProviderCost * fxRate),
        platformFee: roundedCredits(sourcePlatformFee * fxRate),
        wholesaleCost: baseWholesale,
        partnerWholesaleCost: baseWholesale,
        partnerMargin: 0,
        currency,
        fxRate,
        pricingMode: "negotiated_per_minute",
        markupMultiplier: 1,
        planKey: directSub.plan ?? "free",
        planVersion: 1,
        llm: roundedCredits((call.costBreakdown?.llm ?? 0) * fxRate),
        stt: roundedCredits((call.costBreakdown?.stt ?? 0) * fxRate),
        tts: roundedCredits((call.costBreakdown?.tts ?? 0) * fxRate),
        pricingIncomplete: false,
      };
    }
    const baseWholesale = roundedCredits((sourceProviderCost + sourcePlatformFee) * fxRate);
    return {
      targetCharge: roundedCredits(sourceTarget * fxRate),
      providerCost: roundedCredits(sourceProviderCost * fxRate),
      platformFee: roundedCredits(sourcePlatformFee * fxRate),
      wholesaleCost: baseWholesale,
      partnerWholesaleCost: baseWholesale,
      partnerMargin: 0,
      currency,
      fxRate,
      pricingMode: "platform",
      markupMultiplier: 1,
      planKey: "",
      planVersion: 0,
      llm: roundedCredits((call.costBreakdown?.llm ?? 0) * fxRate),
      stt: roundedCredits((call.costBreakdown?.stt ?? 0) * fxRate),
      tts: roundedCredits((call.costBreakdown?.tts ?? 0) * fxRate),
      pricingIncomplete: call.costBreakdown?.pricingStatus === "unpriced",
    };
  }
  const price = (subscription.priceSnapshot ?? {}) as Record<string, unknown>;
  const usage = (subscription.usagePricingSnapshot ?? {}) as Record<string, unknown>;
  const allowances = (subscription.allowancesSnapshot ?? {}) as Record<string, unknown>;
  const currency = price.currency === "INR" ? "INR" : "USD";
  const callMatch: Record<string, unknown> = {
    ownerId: call.ownerId,
    createdAt: { $gte: subscription.currentPeriodStart ?? monthStart() },
  };
  if (Types.ObjectId.isValid(call.id)) callMatch._id = { $ne: new Types.ObjectId(call.id) };
  const priorUsage = await CallDetailRecordModel.aggregate<{ seconds: number }>([
    { $match: callMatch },
    { $group: { _id: null, seconds: { $sum: "$durationSeconds" } } },
  ]);
  const periodActive = price.billingType === "permanent"
    || !subscription.currentPeriodEnd
    || subscription.currentPeriodEnd > new Date();
  const includedSecondsRemaining = periodActive && (subscription.status === "active" || subscription.status === "trialing") ? Math.max(
    0,
    Number(allowances.includedMinutes ?? 0) * 60 - Number(priorUsage[0]?.seconds ?? 0),
  ) : 0;
  const calculated = calculateWhiteLabelUsageCharge({
    providerCostUsd: sourceProviderCost,
    platformFeeUsd: sourcePlatformFee,
    durationSeconds: call.durationSeconds,
    currency,
    inrPerUsd: env.costRates.inrPerUsd,
    usagePricing: usage,
    includedSecondsRemaining,
  });
  const { fxRate, providerCost, platformFee, wholesaleCost, pricingMode, markupMultiplier, targetCharge } = calculated;
  const contractMarkupMultiplier = 1 + Math.max(
    0,
    Math.min(100_000, Number(whiteLabelAccount?.contract?.wholesaleMarkupBps ?? 0)),
  ) / 10_000;
  const partnerWholesaleCost = roundedCredits(wholesaleCost * contractMarkupMultiplier);
  return {
    targetCharge,
    providerCost,
    platformFee,
    wholesaleCost,
    partnerWholesaleCost,
    partnerMargin: roundedCredits(targetCharge - partnerWholesaleCost),
    currency,
    fxRate,
    pricingMode,
    markupMultiplier,
    planKey: subscription.planKey,
    planVersion: subscription.planVersion,
    llm: roundedCredits((call.costBreakdown?.llm ?? 0) * fxRate),
    stt: roundedCredits((call.costBreakdown?.stt ?? 0) * fxRate),
    tts: roundedCredits((call.costBreakdown?.tts ?? 0) * fxRate),
    pricingIncomplete:
      call.costBreakdown?.pricingStatus === "unpriced" && pricingMode !== "fixed_per_minute",
    ...(whiteLabelAccount ? { whiteLabelAccountId: String(whiteLabelAccount._id) } : {}),
    ...(usePartnerWallet && whiteLabelAccount ? {
      partnerWalletOrgId: String(whiteLabelAccount.ownerOrgId),
      partnerAccountId: String(whiteLabelAccount._id),
      partnerWalletUsageCostUsd: roundedCredits(
        (sourceProviderCost + sourcePlatformFee) * contractMarkupMultiplier,
      ),
    } : {}),
  };
}

export async function deductCreditsForCall(call: {
  id: string;
  ownerId: string;
  durationSeconds: number;
  connected?: boolean;
  startedAt?: Date | null;
  llmTokens: number;
  sttSeconds: number;
  ttsCharacters: number;
  billingUsageRevision: number;
  costBreakdown?: {
    pricingStatus?: "exact" | "estimated" | "unpriced";
    llm?: number;
    stt?: number;
    tts?: number;
    telephony?: number;
    providerCost?: number;
    platformFee?: number;
    customerCost?: number;
    total?: number;
  };
}) {
  const organization = env.whiteLabelEnabled
    ? await OrganizationModel.findById(call.ownerId).select("whiteLabelAccountId").lean()
    : null;
  if (!organization?.whiteLabelAccountId) {
    const directSub = await BillingSubscriptionModel.findOne({ orgId: call.ownerId })
      .select("plan billingMode status dailyCallLimit currentPeriodEnd")
      .lean();
    if (directSub?.billingMode === "per_call") {
      return deductPerCallCredit(call, directSub);
    }
  }
  const customerCharge = await resolveCustomerCharge(call);
  const pricingIsUnpriced = customerCharge.pricingIncomplete;
  const { providerCost, platformFee, targetCharge } = customerCharge;
  if (targetCharge < 0) return null;

  const deductionKey = `call:${call.ownerId}:${call.id}:deduction`;
  const refundKey = `call:${call.ownerId}:${call.id}:refund`;
  await ensureCreditWallet(call.ownerId);
  const partnerWallet = customerCharge.partnerWalletOrgId
    ? await ensureCreditWallet(customerCharge.partnerWalletOrgId)
    : null;
  const partnerWalletChargeTarget = partnerWallet
    ? roundedCredits((customerCharge.partnerWalletUsageCostUsd ?? 0) * usdToWalletRate(partnerWallet.currency, env.costRates.inrPerUsd))
    : 0;
  const partnerWalletDeductionKey = customerCharge.partnerWalletOrgId && customerCharge.partnerAccountId
    ? `white-label-partner:${customerCharge.partnerAccountId}:${call.id}:usage`
    : "";
  const session = await startSession();
  let transaction: HydratedDocument<BillingTransaction> | null = null;
  type WalletAfterDeduction = {
    balanceCredits: number;
    autoReloadEnabled: boolean;
    reloadThresholdCredits: number;
    reloadAmountCredits: number;
  };
  let walletAfter: WalletAfterDeduction | null = null;
  let partnerWalletAfter: WalletAfterDeduction | null = null;

  try {
    await session.withTransaction(async () => {
      // withTransaction can retry this callback after a write conflict, so no
      // state from a previous attempt may leak into the committed result.
      transaction = null;
      walletAfter = null;
      partnerWalletAfter = null;

      const markCustomerCallPartnerWalletDebited = async () => {
        if (!customerCharge.partnerAccountId) return;
        await BillingTransactionModel.updateMany(
          { orgId: call.ownerId, callId: call.id, category: "call" },
          {
            $set: {
              "metadata.partnerWalletDebited": true,
              "metadata.whiteLabelAccountId": customerCharge.partnerAccountId,
            },
          },
          { session },
        );
      };

      const settlePartnerWalletUsage = async () => {
        if (!partnerWallet || !customerCharge.partnerWalletOrgId || !partnerWalletDeductionKey) return;
        const existingPartnerUsage = await BillingTransactionModel.findOne({ deductionKey: partnerWalletDeductionKey })
          .select("amountCredits metadata +deductionKey")
          .session(session);
        const previousRevision = Number((existingPartnerUsage?.metadata as Record<string, unknown> | undefined)?.partnerBillingUsageRevision ?? -1);
        if (existingPartnerUsage && call.billingUsageRevision <= previousRevision) {
          const currentPartnerWallet = await CreditWalletModel.findOne({ orgId: customerCharge.partnerWalletOrgId }).session(session);
          if (currentPartnerWallet) {
            partnerWalletAfter = {
              balanceCredits: currentPartnerWallet.balanceCredits,
              autoReloadEnabled: currentPartnerWallet.autoReloadEnabled,
              reloadThresholdCredits: currentPartnerWallet.reloadThresholdCredits,
              reloadAmountCredits: currentPartnerWallet.reloadAmountCredits,
            };
          }
          await markCustomerCallPartnerWalletDebited();
          return;
        }

        const partnerPricingUnpriced = call.costBreakdown?.pricingStatus === "unpriced";
        const previousCharge = Math.max(0, -Number(existingPartnerUsage?.amountCredits ?? 0));
        // Incomplete provider pricing may reconcile a prior charge downward,
        // never create or increase a partner wallet debit before pricing resolves.
        const effectivePartnerTarget = partnerPricingUnpriced
          ? Math.min(partnerWalletChargeTarget, previousCharge)
          : partnerWalletChargeTarget;
        const partnerDelta = roundedCredits(effectivePartnerTarget - previousCharge);
        let currentPartnerWallet = await CreditWalletModel.findOne({ orgId: customerCharge.partnerWalletOrgId }).session(session);
        if (partnerPricingUnpriced && Math.abs(partnerDelta) <= 0.000001) {
          if (currentPartnerWallet) {
            partnerWalletAfter = {
              balanceCredits: currentPartnerWallet.balanceCredits,
              autoReloadEnabled: currentPartnerWallet.autoReloadEnabled,
              reloadThresholdCredits: currentPartnerWallet.reloadThresholdCredits,
              reloadAmountCredits: currentPartnerWallet.reloadAmountCredits,
            };
          }
          if (existingPartnerUsage) {
            await markCustomerCallPartnerWalletDebited();
          }
          return;
        }
        if (Math.abs(partnerDelta) > 0.000001) {
          currentPartnerWallet = await CreditWalletModel.findOneAndUpdate(
            { orgId: customerCharge.partnerWalletOrgId },
            { $inc: { balanceCredits: -partnerDelta }, $set: { lastCheckedAt: new Date() } },
            { new: true, runValidators: true, session },
          );
          if (!currentPartnerWallet) throw new Error("Partner wallet disappeared during call settlement.");
        }
        if (!currentPartnerWallet) throw new Error("Partner wallet disappeared during call settlement.");

        if (effectivePartnerTarget > 0 || existingPartnerUsage) {
          await BillingTransactionModel.findOneAndUpdate(
            { deductionKey: partnerWalletDeductionKey },
            {
              $setOnInsert: {
                orgId: customerCharge.partnerWalletOrgId,
                category: "call",
                callId: call.id,
                deductionKey: partnerWalletDeductionKey,
              },
              $set: {
                type: effectivePartnerTarget >= previousCharge ? "deduction" : "refund",
                amountCredits: -effectivePartnerTarget,
                currency: currentPartnerWallet.currency,
                description: "White-label customer call wholesale usage",
                balanceAfterCredits: currentPartnerWallet.balanceCredits,
                breakdown: {
                  providerCost: customerCharge.providerCost,
                  platformFee: customerCharge.platformFee,
                  wholesaleCost: effectivePartnerTarget,
                  customerCost: targetCharge,
                  fxRate: usdToWalletRate(currentPartnerWallet.currency, env.costRates.inrPerUsd),
                  sourceCurrency: "USD",
                  billingCurrency: currentPartnerWallet.currency,
                  pricingMode: "partner_wallet_usage",
                  planKey: customerCharge.planKey,
                  planVersion: customerCharge.planVersion,
                  total: effectivePartnerTarget,
                },
                metadata: {
                  kind: "white_label_partner_wallet_usage",
                  whiteLabelAccountId: customerCharge.partnerAccountId,
                  customerOrgId: call.ownerId,
                  partnerWalletChargeUsd: partnerPricingUnpriced
                    ? roundedCredits(effectivePartnerTarget / usdToWalletRate(currentPartnerWallet.currency, env.costRates.inrPerUsd))
                    : (customerCharge.partnerWalletUsageCostUsd ?? 0),
                  partnerBillingUsageRevision: call.billingUsageRevision,
                  chargeIncreaseBlocked: partnerPricingUnpriced && partnerWalletChargeTarget > previousCharge,
                },
              },
            },
            { new: true, upsert: true, runValidators: true, session },
          );
        }
        partnerWalletAfter = {
          balanceCredits: currentPartnerWallet.balanceCredits,
          autoReloadEnabled: currentPartnerWallet.autoReloadEnabled,
          reloadThresholdCredits: currentPartnerWallet.reloadThresholdCredits,
          reloadAmountCredits: currentPartnerWallet.reloadAmountCredits,
        };
        await markCustomerCallPartnerWalletDebited();
      };

      const existingAdjustments = await BillingTransactionModel.find({
        orgId: call.ownerId,
        callId: call.id,
        type: { $in: ["deduction", "refund"] },
      })
        .select("amountCredits metadata createdAt +deductionKey")
        .session(session);
      const latestAdjustment = [...existingAdjustments]
        .sort((left, right) => {
          const revDiff = Number((right.metadata as Record<string, unknown> | undefined)?.billingUsageRevision ?? -1)
            - Number((left.metadata as Record<string, unknown> | undefined)?.billingUsageRevision ?? -1);
          if (revDiff !== 0) return revDiff;
          return right.createdAt.getTime() - left.createdAt.getTime();
        })[0] ?? null;
      const recordedRevisions = existingAdjustments
        .map((item) => Number((item.metadata as Record<string, unknown> | undefined)?.billingUsageRevision))
        .filter(Number.isFinite);
      // Legacy ledger rows did not store a provider-usage revision. Freeze
      // those settled calls: a deployment or pricing-catalog change must not
      // retroactively debit or refund them.
      if (existingAdjustments.length && !recordedRevisions.length) {
        transaction = latestAdjustment;
        const currentWallet = await CreditWalletModel.findOne({ orgId: call.ownerId }).session(session);
        if (currentWallet) {
          walletAfter = {
            balanceCredits: currentWallet.balanceCredits,
            autoReloadEnabled: currentWallet.autoReloadEnabled,
            reloadThresholdCredits: currentWallet.reloadThresholdCredits,
            reloadAmountCredits: currentWallet.reloadAmountCredits,
          };
        }
        await settlePartnerWalletUsage();
        return;
      }
      const lastSettledUsageRevision = recordedRevisions.length ? Math.max(...recordedRevisions) : -1;
      if (existingAdjustments.length && call.billingUsageRevision <= lastSettledUsageRevision) {
        transaction = latestAdjustment;
        const currentWallet = await CreditWalletModel.findOne({ orgId: call.ownerId }).session(session);
        if (currentWallet) {
          walletAfter = {
            balanceCredits: currentWallet.balanceCredits,
            autoReloadEnabled: currentWallet.autoReloadEnabled,
            reloadThresholdCredits: currentWallet.reloadThresholdCredits,
            reloadAmountCredits: currentWallet.reloadAmountCredits,
          };
        }
        await settlePartnerWalletUsage();
        return;
      }
      const ledgerAmounts = existingAdjustments.map((item) => item.amountCredits);
      const { netCharged } = callChargeAdjustment(0, ledgerAmounts);
      // Incomplete pricing can reconcile a previous charge downward, but it
      // must never create or increase a customer charge.
      const settlementTarget = pricingIsUnpriced
        ? Math.min(targetCharge, netCharged)
        : targetCharge;
      const { delta } = callChargeAdjustment(
        settlementTarget,
        ledgerAmounts,
      );
      const adjustmentKey = delta < 0 ? refundKey : deductionKey;
      const adjustmentType = delta < 0 ? "refund" : "deduction";
      const existingClaim = existingAdjustments.find((item) => item.deductionKey === adjustmentKey) ?? null;
      const recordZeroDeltaWhiteLabelUsage =
        customerCharge.pricingMode !== "platform"
        && call.costBreakdown?.pricingStatus !== "unpriced"
        && (customerCharge.wholesaleCost > 0 || existingAdjustments.length > 0);
      if (Math.abs(delta) <= 0.000001 && !recordZeroDeltaWhiteLabelUsage) {
        transaction = existingClaim;
        const currentWallet = await CreditWalletModel.findOne({ orgId: call.ownerId }).session(session);
        if (currentWallet) {
          walletAfter = {
            balanceCredits: currentWallet.balanceCredits,
            autoReloadEnabled: currentWallet.autoReloadEnabled,
            reloadThresholdCredits: currentWallet.reloadThresholdCredits,
            reloadAmountCredits: currentWallet.reloadAmountCredits,
          };
        }
        await settlePartnerWalletUsage();
        return;
      }

      // Wallet and ledger are one transaction. A crash or duplicate finalizer
      // can therefore neither debit/refund without a matching ledger row nor
      // apply the same revision adjustment twice.
      const wallet = Math.abs(delta) > 0.000001
        ? await CreditWalletModel.findOneAndUpdate(
            { orgId: call.ownerId },
            { $inc: { balanceCredits: -delta }, $set: { lastCheckedAt: new Date() } },
            { new: true, runValidators: true, session },
          )
        : await CreditWalletModel.findOne({ orgId: call.ownerId }).session(session);
      if (!wallet) {
        throw new Error("Credit wallet disappeared during call settlement.");
      }

      const adjustmentAmount = roundedCredits(Math.abs(delta));
      const claimTotal = roundedCredits(Math.abs(existingClaim?.amountCredits ?? 0) + adjustmentAmount);
      const zeroChargeDescription = settlementTarget === 0 && Math.abs(delta) <= 0.000001
        ? `Included plan call usage (${call.durationSeconds} sec)`
        : `Call usage (${call.durationSeconds} sec)`;
      transaction = await BillingTransactionModel.findOneAndUpdate(
        { deductionKey: adjustmentKey },
        {
          $setOnInsert: {
            orgId: call.ownerId,
            type: adjustmentType,
            category: "call",
            currency: wallet.currency,
            callId: call.id,
            deductionKey: adjustmentKey,
          },
          $inc: { amountCredits: adjustmentAmount === 0 ? 0 : -delta },
          $set: {
            description: adjustmentType === "refund"
              ? `Call usage reconciliation refund (${call.durationSeconds} sec)`
              : zeroChargeDescription,
            balanceAfterCredits: wallet.balanceCredits,
            breakdown: {
              llm: customerCharge.llm,
              stt: customerCharge.stt,
              tts: customerCharge.tts,
              telephony: 0,
              providerCost,
              platformFee,
              customerCost: settlementTarget,
              markupMultiplier: customerCharge.markupMultiplier,
              ...(customerCharge.pricingMode !== "platform" ? {
                wholesaleCost: customerCharge.wholesaleCost,
                partnerMargin: roundedCredits(settlementTarget - customerCharge.partnerWholesaleCost),
                fxRate: customerCharge.fxRate,
                sourceCurrency: "USD",
                billingCurrency: customerCharge.currency,
                pricingMode: customerCharge.pricingMode,
                planKey: customerCharge.planKey,
                planVersion: customerCharge.planVersion,
              } : {}),
              total: claimTotal,
            },
            metadata: {
              targetCharge: settlementTarget,
              calculatedProviderCost: providerCost,
              calculatedPlatformFee: platformFee,
              ...(customerCharge.pricingMode !== "platform" ? {
                wholesaleCost: customerCharge.wholesaleCost,
                partnerWholesaleCost: customerCharge.partnerWholesaleCost,
                partnerMargin: roundedCredits(settlementTarget - customerCharge.partnerWholesaleCost),
                ...(customerCharge.whiteLabelAccountId ? { whiteLabelAccountId: customerCharge.whiteLabelAccountId } : {}),
                fxRate: customerCharge.fxRate,
                sourceCurrency: "USD",
                billingCurrency: customerCharge.currency,
                pricingMode: customerCharge.pricingMode,
                planKey: customerCharge.planKey,
                planVersion: customerCharge.planVersion,
              } : {}),
              netChargedBeforeAdjustment: netCharged,
              adjustment: adjustmentAmount === 0 ? 0 : delta,
              llmTokens: call.llmTokens,
              sttSeconds: call.sttSeconds,
              ttsCharacters: call.ttsCharacters,
              pricingStatus: call.costBreakdown?.pricingStatus ?? "exact",
              billingUsageRevision: call.billingUsageRevision,
              chargeIncreaseBlocked: pricingIsUnpriced && targetCharge > netCharged,
            },
          },
        },
        { new: true, upsert: true, runValidators: true, session },
      );
      walletAfter = {
        balanceCredits: wallet.balanceCredits,
        autoReloadEnabled: wallet.autoReloadEnabled,
        reloadThresholdCredits: wallet.reloadThresholdCredits,
        reloadAmountCredits: wallet.reloadAmountCredits,
      };
      await settlePartnerWalletUsage();
    }, {
      readConcern: { level: "snapshot" },
      writeConcern: { w: "majority" },
    });
  } finally {
    await session.endSession();
  }

  const finalWallet = walletAfter as WalletAfterDeduction | null;
  if (finalWallet) {
    void checkAndTriggerBalanceAlerts(call.ownerId, finalWallet.balanceCredits);
  }
  const finalPartnerWallet = partnerWalletAfter as WalletAfterDeduction | null;
  if (finalPartnerWallet && customerCharge.partnerWalletOrgId) {
    void checkAndTriggerBalanceAlerts(customerCharge.partnerWalletOrgId, finalPartnerWallet.balanceCredits);
  }

  return transaction;
}

async function deductPerCallCredit(
  call: {
    id: string;
    ownerId: string;
    durationSeconds: number;
    connected?: boolean;
    startedAt?: Date | null;
  },
  subscription: {
    plan?: string;
    dailyCallLimit?: number | null;
    status?: string;
    currentPeriodEnd?: Date | null;
  },
) {
  const isConnected = Boolean(call.connected || call.startedAt);
  if (!isConnected) {
    return null;
  }
  const deductionKey = `call:${call.ownerId}:${call.id}:call-credit`;
  await ensureCreditWallet(call.ownerId);
  const session = await startSession();
  let transaction: HydratedDocument<BillingTransaction> | null = null;
  try {
    await session.withTransaction(async () => {
      transaction = null;
      const existing = await BillingTransactionModel.findOne({ deductionKey })
        .select("+deductionKey")
        .session(session);
      if (existing) {
        transaction = existing;
        return;
      }

      const wallet = await CreditWalletModel.findOne({ orgId: call.ownerId }).session(session);
      if (!wallet) throw new Error("Credit wallet disappeared during per-call settlement.");

      const plan = String(subscription.plan ?? "free");
      const planDef = callingPlans[plan as CallingPlanId] ?? callingPlans.free;
      const configuredDailyLimit = subscription.dailyCallLimit ?? planDef.dailyCallLimit ?? 0;
      const periodActive = !subscription.currentPeriodEnd || new Date(subscription.currentPeriodEnd) > new Date();
      const subscriptionActive = subscription.status === "active" || subscription.status === "trialing";
      const hasDailyPlan = (isDailyLimitCallingPlan(plan) || (plan === "calling_custom" && Number(configuredDailyLimit) > 0))
        && Number(configuredDailyLimit) > 0
        && periodActive
        && subscriptionActive;

      const todayConnected = hasDailyPlan
        ? await CallDetailRecordModel.countDocuments({
            ownerId: call.ownerId,
            _id: { $ne: Types.ObjectId.isValid(call.id) ? new Types.ObjectId(call.id) : call.id },
            $or: [{ connected: true }, { startedAt: { $ne: null } }],
            createdAt: { $gte: istDayStart() },
          }).session(session)
        : 0;

      const withinDailyCeiling = hasDailyPlan && todayConnected < Number(configuredDailyLimit);
      const shouldDecrementPool = !withinDailyCeiling && wallet.remainingCalls > 0;
      const nextRemaining = shouldDecrementPool
        ? Math.max(0, wallet.remainingCalls - 1)
        : wallet.remainingCalls;

      const updatedWallet = await CreditWalletModel.findOneAndUpdate(
        { orgId: call.ownerId },
        {
          $set: {
            remainingCalls: nextRemaining,
            lastCheckedAt: new Date(),
          },
          $inc: { connectedCallsUsed: 1 },
        },
        { new: true, runValidators: true, session },
      );
      if (!updatedWallet) throw new Error("Credit wallet update failed during per-call settlement.");

      if (Types.ObjectId.isValid(call.id)) {
        await CallDetailRecordModel.updateOne(
          { _id: call.id },
          { $set: { connected: true, callCreditDeducted: true } },
          { session },
        );
      }

      [transaction] = await BillingTransactionModel.create([{
        orgId: call.ownerId,
        type: "deduction",
        category: "call",
        amountCredits: 0,
        currency: updatedWallet.currency,
        callId: call.id,
        deductionKey,
        balanceAfterCredits: updatedWallet.balanceCredits,
        description: shouldDecrementPool
          ? `Connected call (-1 call credit · ${updatedWallet.remainingCalls} left)`
          : `Connected call (${planDef.name} daily allowance · ${call.durationSeconds}s)`,
        breakdown: {
          pricingMode: "per_call",
          planKey: plan,
          total: 0,
        },
        metadata: {
          billingMode: "per_call",
          plan,
          connected: true,
          durationSeconds: call.durationSeconds,
          callCreditsDeducted: shouldDecrementPool ? 1 : 0,
          dailyPlanAllowance: withinDailyCeiling,
          remainingCallsAfter: updatedWallet.remainingCalls,
          connectedCallsUsed: updatedWallet.connectedCallsUsed,
        },
      }], { session });
    }, {
      readConcern: { level: "snapshot" },
      writeConcern: { w: "majority" },
    });
  } catch (error) {
    if (!isDuplicateKeyError(error)) throw error;
    transaction = await BillingTransactionModel.findOne({ deductionKey }).select("+deductionKey");
  } finally {
    await session.endSession();
  }
  return transaction;
}

export async function activateOrgPlanOrCallPack(input: {
  orgId: string;
  planId: string;
  paymentProvider?: "razorpay" | "internal";
  razorpayOrderId?: string;
  razorpayPaymentId?: string;
  amountPaidMinor?: number;
  currency?: string;
  idempotencyKey?: string;
  assignedByAdmin?: boolean;
}) {
  const plan = findPurchasablePlan(input.planId);
  if (!plan) throw new HttpError(400, "Unknown plan selected.");
  await ensureBillingSubscription(input.orgId);
  await ensureCreditWallet(input.orgId);

  const claimKey = input.idempotencyKey
    ? `plan-internal:${input.idempotencyKey}`
    : input.razorpayPaymentId
      ? `plan-rzp:${input.razorpayPaymentId}`
      : input.razorpayOrderId
        ? `plan-rzp-order:${input.razorpayOrderId}`
        : "";

  const now = new Date();
  const periodEnd = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1_000);
  const session = await startSession();
  let transaction: HydratedDocument<BillingTransaction> | null = null;
  let subscriptionDoc = null;
  let walletDoc = null;

  try {
    await session.withTransaction(async () => {
      transaction = null;
      if (claimKey) {
        const existing = await BillingTransactionModel.findOne({
          $or: [
            { paymentClaimKey: claimKey },
            ...(input.razorpayPaymentId ? [{ razorpayPaymentId: input.razorpayPaymentId }] : []),
          ],
        }).select("+paymentClaimKey").session(session);
        if (existing) {
          transaction = existing;
          subscriptionDoc = await BillingSubscriptionModel.findOne({ orgId: input.orgId }).session(session);
          walletDoc = await CreditWalletModel.findOne({ orgId: input.orgId }).session(session);
          return;
        }
      }

      let creditedWalletAmount = 0;
      if (plan.kind === "calling") {
        const existingSub = await BillingSubscriptionModel.findOne({ orgId: input.orgId })
          .select("concurrentCallLimit")
          .session(session);
        const existingWallet = await CreditWalletModel.findOne({ orgId: input.orgId })
          .select("currency")
          .session(session);
        const callsToAdd = plan.includedCalls ?? 0;
        const includedConcurrency = Math.max(DEFAULT_FREE_CONCURRENCY, plan.includedConcurrency ?? 0);
        creditedWalletAmount = plan.priceInr > 0
          ? inrToWalletAmount(plan.priceInr, existingWallet?.currency ?? "USD")
          : 0;
        const subUpdate: Record<string, unknown> = {
          plan: plan.id,
          billingMode: "per_call",
          status: "active",
          provider: input.paymentProvider ?? "razorpay",
          dailyCallLimit: plan.dailyCallLimit ?? null,
          currentPeriodStart: now,
          currentPeriodEnd: periodEnd,
          concurrentCallLimit: Math.max(
            DEFAULT_FREE_CONCURRENCY,
            Number(existingSub?.concurrentCallLimit ?? 0),
            includedConcurrency,
          ),
          concurrencyPeriodEnd: periodEnd,
          ...(input.assignedByAdmin !== undefined ? { assignedByAdmin: input.assignedByAdmin } : {}),
        };
        subscriptionDoc = await BillingSubscriptionModel.findOneAndUpdate(
          { orgId: input.orgId },
          { $set: subUpdate },
          { new: true, upsert: true, runValidators: true, session },
        );
        walletDoc = await CreditWalletModel.findOneAndUpdate(
          { orgId: input.orgId },
          {
            ...(callsToAdd > 0 || creditedWalletAmount > 0
              ? {
                $inc: {
                  ...(callsToAdd > 0 ? { remainingCalls: callsToAdd, totalPurchasedCalls: callsToAdd } : {}),
                  ...(creditedWalletAmount > 0
                    ? { balanceCredits: creditedWalletAmount, lifetimePurchasedCredits: creditedWalletAmount }
                    : {}),
                },
              }
              : {}),
            $set: {
              paymentProvider: input.paymentProvider ?? "razorpay",
              lastPaymentStatus: "success",
              ...(creditedWalletAmount > 0 ? { lastPaymentAmountCredits: creditedWalletAmount } : {}),
              lastPaymentAt: now,
              lastCheckedAt: now,
            },
          },
          { new: true, runValidators: true, session },
        );
      } else {
        subscriptionDoc = await BillingSubscriptionModel.findOneAndUpdate(
          { orgId: input.orgId },
          {
            $set: {
              whatsappPlan: plan.id as WhatsAppPlanId,
              whatsappPlanStatus: "active",
              whatsappPeriodStart: now,
              whatsappPeriodEnd: periodEnd,
            },
          },
          { new: true, upsert: true, runValidators: true, session },
        );
        walletDoc = await CreditWalletModel.findOneAndUpdate(
          { orgId: input.orgId },
          {
            $set: {
              paymentProvider: input.paymentProvider ?? "razorpay",
              lastPaymentStatus: "success",
              lastPaymentAt: now,
              lastCheckedAt: now,
            },
          },
          { new: true, runValidators: true, session },
        );
      }

      if (!walletDoc) throw new Error("Wallet disappeared during plan activation.");
      [transaction] = await BillingTransactionModel.create([{
        orgId: input.orgId,
        type: "topup",
        category: "plan",
        amountCredits: creditedWalletAmount,
        currency: walletDoc.currency,
        description: plan.kind === "calling"
          ? plan.includedCalls
            ? `Activated ${plan.name} (+${plan.includedCalls.toLocaleString("en-IN")} connected calls · +₹${plan.priceInr.toLocaleString("en-IN")} wallet credits)`
            : `Activated ${plan.name} (up to ${plan.dailyCallLimit} calls/day · +₹${plan.priceInr.toLocaleString("en-IN")} wallet credits)`
          : `Activated ${plan.name} (monthly WhatsApp plan)`,
        ...(input.razorpayOrderId ? { razorpayOrderId: input.razorpayOrderId } : {}),
        ...(input.razorpayPaymentId ? { razorpayPaymentId: input.razorpayPaymentId } : {}),
        ...(claimKey ? { paymentClaimKey: claimKey } : {}),
        balanceAfterCredits: walletDoc.balanceCredits,
        metadata: {
          kind: "plan_purchase",
          planId: plan.id,
          planKind: plan.kind,
          includedCalls: plan.kind === "calling" ? plan.includedCalls ?? 0 : 0,
          dailyCallLimit: plan.kind === "calling" ? plan.dailyCallLimit ?? null : null,
          amountPaidMinor: input.amountPaidMinor ?? Math.round(plan.totalPayableInr * 100),
          remainingCallsAfter: walletDoc.remainingCalls,
        },
      }], { session });
    }, {
      readConcern: { level: "snapshot" },
      writeConcern: { w: "majority" },
    });
  } catch (error) {
    if (!claimKey || !isDuplicateKeyError(error)) throw error;
    transaction = await BillingTransactionModel.findOne({ paymentClaimKey: claimKey }).select("+paymentClaimKey");
    subscriptionDoc = await BillingSubscriptionModel.findOne({ orgId: input.orgId });
    walletDoc = await CreditWalletModel.findOne({ orgId: input.orgId });
  } finally {
    await session.endSession();
  }

  return { transaction, subscription: subscriptionDoc, wallet: walletDoc, plan };
}

export async function activateOrgConcurrencyPack(input: {
  orgId: string;
  packId: string;
  razorpayOrderId?: string;
  razorpayPaymentId?: string;
  idempotencyKey?: string;
  amountPaidMinor?: number;
  currency?: string;
  paymentProvider?: "razorpay" | "stripe" | "internal";
}) {
  const pack = findConcurrencyPack(input.packId);
  if (!pack) throw new HttpError(400, "Unknown concurrency pack selected.");
  await ensureBillingSubscription(input.orgId);
  await ensureCreditWallet(input.orgId);

  const claimKey = input.idempotencyKey
    ? `conc-internal:${input.idempotencyKey}`
    : input.razorpayPaymentId
      ? `conc-rzp:${input.razorpayPaymentId}`
      : input.razorpayOrderId
        ? `conc-rzp-order:${input.razorpayOrderId}`
        : "";

  const now = new Date();
  const periodEnd = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1_000);
  const session = await startSession();
  let transaction: HydratedDocument<BillingTransaction> | null = null;
  let subscriptionDoc = null;
  let walletDoc = null;

  try {
    await session.withTransaction(async () => {
      transaction = null;
      if (claimKey) {
        const existing = await BillingTransactionModel.findOne({
          $or: [
            { paymentClaimKey: claimKey },
            ...(input.razorpayPaymentId ? [{ razorpayPaymentId: input.razorpayPaymentId }] : []),
          ],
        }).select("+paymentClaimKey").session(session);
        if (existing) {
          transaction = existing;
          subscriptionDoc = await BillingSubscriptionModel.findOne({ orgId: input.orgId }).session(session);
          walletDoc = await CreditWalletModel.findOne({ orgId: input.orgId }).session(session);
          return;
        }
      }

      const existingSub = await BillingSubscriptionModel.findOne({ orgId: input.orgId }).session(session);
      const baseSlots =
        typeof existingSub?.concurrentCallLimit === "number" && existingSub.concurrentCallLimit >= 0
          ? existingSub.concurrentCallLimit
          : DEFAULT_FREE_CONCURRENCY;
      const nextLimit = baseSlots + pack.slots;

      subscriptionDoc = await BillingSubscriptionModel.findOneAndUpdate(
        { orgId: input.orgId },
        {
          $set: {
            concurrentCallLimit: nextLimit,
            concurrencyPeriodEnd: periodEnd,
            status: existingSub?.status || "active",
            provider: input.paymentProvider ?? "razorpay",
          },
        },
        { new: true, upsert: true, runValidators: true, session },
      );

      walletDoc = await CreditWalletModel.findOneAndUpdate(
        { orgId: input.orgId },
        {
          $set: {
            paymentProvider: input.paymentProvider ?? "razorpay",
            lastPaymentStatus: "success",
            lastPaymentAt: now,
            lastCheckedAt: now,
          },
        },
        { new: true, runValidators: true, session },
      );

      if (!walletDoc) throw new Error("Wallet disappeared during concurrency pack activation.");
      [transaction] = await BillingTransactionModel.create([{
        orgId: input.orgId,
        type: "topup",
        category: "concurrency",
        amountCredits: 0,
        currency: (input.currency || walletDoc.currency || "INR").toUpperCase(),
        description: `Added +${pack.slots} concurrent call slot${pack.slots === 1 ? "" : "s"} (${pack.name}, total ${nextLimit} slots)`,
        ...(input.razorpayOrderId ? { razorpayOrderId: input.razorpayOrderId } : {}),
        ...(input.razorpayPaymentId ? { razorpayPaymentId: input.razorpayPaymentId } : {}),
        ...(claimKey ? { paymentClaimKey: claimKey } : {}),
        balanceAfterCredits: walletDoc.balanceCredits,
        metadata: {
          kind: "concurrency_purchase",
          packId: pack.id,
          slotsAdded: pack.slots,
          concurrentCallLimitAfter: nextLimit,
          amountPaidMinor: input.amountPaidMinor ?? Math.round(pack.totalPayableInr * 100),
        },
      }], { session });
    }, {
      readConcern: { level: "snapshot" },
      writeConcern: { w: "majority" },
    });
  } catch (error) {
    if (!claimKey || !isDuplicateKeyError(error)) throw error;
    transaction = await BillingTransactionModel.findOne({ paymentClaimKey: claimKey }).select("+paymentClaimKey");
    subscriptionDoc = await BillingSubscriptionModel.findOne({ orgId: input.orgId });
    walletDoc = await CreditWalletModel.findOne({ orgId: input.orgId });
  } finally {
    await session.endSession();
  }

  return { transaction, subscription: subscriptionDoc, wallet: walletDoc, pack };
}

export async function purchaseConcurrencyFromWallet(input: {
  orgId: string;
  additionalSlots: number;
  idempotencyKey?: string;
}) {
  const additionalSlots = Math.floor(Number(input.additionalSlots));
  if (!Number.isFinite(additionalSlots) || additionalSlots < 1 || additionalSlots > 500) {
    throw new HttpError(400, "Choose between 1 and 500 additional concurrency slots.");
  }

  await ensureBillingSubscription(input.orgId);
  const initialWallet = await ensureCreditWallet(input.orgId);

  const totalCostInr = roundedCredits(additionalSlots * CONCURRENCY_SLOT_PRICE_INR);
  const deductionKey = input.idempotencyKey
    ? `conc-wallet:${input.orgId}:${input.idempotencyKey}`
    : "";
  const now = new Date();
  const periodEnd = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1_000);
  const session = await startSession();
  let transaction: HydratedDocument<BillingTransaction> | null = null;
  let subscriptionDoc = null;
  let walletDoc = initialWallet;
  let previousLimit = DEFAULT_FREE_CONCURRENCY;
  let nextLimit = DEFAULT_FREE_CONCURRENCY + additionalSlots;

  try {
    await session.withTransaction(async () => {
      transaction = null;
      if (deductionKey) {
        const existing = await BillingTransactionModel.findOne({ deductionKey })
          .select("+deductionKey")
          .session(session);
        if (existing) {
          transaction = existing;
          subscriptionDoc = await BillingSubscriptionModel.findOne({ orgId: input.orgId }).session(session);
          const currentWallet = await CreditWalletModel.findOne({ orgId: input.orgId }).session(session);
          if (currentWallet) walletDoc = currentWallet;
          const meta = (existing.metadata ?? {}) as Record<string, unknown>;
          previousLimit = Number(meta.concurrentCallLimitBefore ?? DEFAULT_FREE_CONCURRENCY);
          nextLimit = Number(
            meta.concurrentCallLimitAfter
              ?? subscriptionDoc?.concurrentCallLimit
              ?? (previousLimit + additionalSlots),
          );
          return;
        }
      }

      const currentWallet = await CreditWalletModel.findOne({ orgId: input.orgId }).session(session);
      if (!currentWallet) throw new Error("Credit wallet disappeared during concurrency purchase.");
      const amountInWalletCurrency = inrToWalletAmount(totalCostInr, currentWallet.currency);

      const debited = await CreditWalletModel.findOneAndUpdate(
        { orgId: input.orgId, balanceCredits: { $gte: amountInWalletCurrency } },
        { $inc: { balanceCredits: -amountInWalletCurrency }, $set: { lastCheckedAt: now } },
        { new: true, runValidators: true, session },
      );
      if (!debited) {
        const inrPerUsd = Number.isFinite(env.costRates.inrPerUsd) && env.costRates.inrPerUsd > 0
          ? env.costRates.inrPerUsd
          : 96.5;
        const availableInr = currentWallet.currency === "INR"
          ? currentWallet.balanceCredits
          : currentWallet.balanceCredits * inrPerUsd;
        throw new HttpError(
          402,
          `Insufficient prepaid wallet balance to add +${additionalSlots} concurrency slot${additionalSlots === 1 ? "" : "s"}. Required: ₹${totalCostInr.toLocaleString("en-IN")}, Available: ₹${Math.max(0, availableInr).toFixed(2)}. Recharge your wallet in Billing first.`,
        );
      }
      walletDoc = debited;

      const existingSub = await BillingSubscriptionModel.findOne({ orgId: input.orgId }).session(session);
      previousLimit =
        typeof existingSub?.concurrentCallLimit === "number" && existingSub.concurrentCallLimit >= 0
          ? Math.floor(existingSub.concurrentCallLimit)
          : DEFAULT_FREE_CONCURRENCY;
      nextLimit = previousLimit + additionalSlots;

      subscriptionDoc = await BillingSubscriptionModel.findOneAndUpdate(
        { orgId: input.orgId },
        {
          $set: {
            concurrentCallLimit: nextLimit,
            concurrencyPeriodEnd: periodEnd,
            status: existingSub?.status || "active",
          },
        },
        { new: true, upsert: true, runValidators: true, session },
      );

      [transaction] = await BillingTransactionModel.create([{
        orgId: input.orgId,
        type: "deduction",
        category: "concurrency",
        amountCredits: -amountInWalletCurrency,
        currency: debited.currency,
        ...(deductionKey ? { deductionKey } : {}),
        description: `Added +${additionalSlots} concurrent call slot${additionalSlots === 1 ? "" : "s"} (${previousLimit} -> ${nextLimit} total · ₹${totalCostInr.toLocaleString("en-IN")})`,
        balanceAfterCredits: debited.balanceCredits,
        metadata: {
          kind: "concurrency_wallet_purchase",
          slotsAdded: additionalSlots,
          pricePerSlotInr: CONCURRENCY_SLOT_PRICE_INR,
          totalCostInr,
          concurrentCallLimitBefore: previousLimit,
          concurrentCallLimitAfter: nextLimit,
        },
      }], { session });
    }, {
      readConcern: { level: "snapshot" },
      writeConcern: { w: "majority" },
    });
  } catch (error) {
    if (!deductionKey || !isDuplicateKeyError(error)) throw error;
    transaction = await BillingTransactionModel.findOne({ deductionKey }).select("+deductionKey");
    subscriptionDoc = await BillingSubscriptionModel.findOne({ orgId: input.orgId });
    const currentWallet = await CreditWalletModel.findOne({ orgId: input.orgId });
    if (currentWallet) walletDoc = currentWallet;
  } finally {
    await session.endSession();
  }

  return {
    transaction,
    subscription: subscriptionDoc,
    wallet: walletDoc,
    slotsAdded: additionalSlots,
    previousLimit,
    concurrentCallLimit: subscriptionDoc?.concurrentCallLimit ?? nextLimit,
    costInr: totalCostInr,
  };
}

export async function deductWalletForPhoneNumber(input: {
  orgId: string;
  phoneNumber: string;
  amountInWalletCurrency: number;
  idempotencyKey: string;
  description: string;
  metadata?: Record<string, unknown>;
}) {
  const amount = roundedCredits(Math.max(0, input.amountInWalletCurrency));
  const wallet = await ensureCreditWallet(input.orgId);
  if (amount <= 0) {
    return { wallet, transaction: null, debitedAmount: 0 };
  }
  const deductionKey = `vobiz-number-purchase:${input.orgId}:${input.idempotencyKey}`;
  const session = await startSession();
  let transaction: HydratedDocument<BillingTransaction> | null = null;
  let updatedWallet = wallet;

  try {
    await session.withTransaction(async () => {
      transaction = null;
      const existing = await BillingTransactionModel.findOne({ deductionKey })
        .select("+deductionKey")
        .session(session);
      if (existing) {
        transaction = existing;
        const currentWallet = await CreditWalletModel.findOne({ orgId: input.orgId }).session(session);
        if (currentWallet) updatedWallet = currentWallet;
        return;
      }

      const debited = await CreditWalletModel.findOneAndUpdate(
        { orgId: input.orgId, balanceCredits: { $gte: amount } },
        { $inc: { balanceCredits: -amount }, $set: { lastCheckedAt: new Date() } },
        { new: true, runValidators: true, session },
      );
      if (!debited) {
        const current = await CreditWalletModel.findOne({ orgId: input.orgId }).session(session);
        const available = current?.balanceCredits ?? 0;
        const currency = current?.currency ?? "INR";
        throw new HttpError(
          402,
          `Insufficient prepaid wallet balance to buy ${input.phoneNumber}. Required: ${currency} ${amount.toFixed(2)}, Available: ${currency} ${available.toFixed(2)}. Recharge in Billing first.`,
        );
      }
      updatedWallet = debited;
      [transaction] = await BillingTransactionModel.create([{
        orgId: input.orgId,
        type: "deduction",
        category: "phone_number",
        amountCredits: -amount,
        currency: debited.currency,
        deductionKey,
        description: input.description,
        balanceAfterCredits: debited.balanceCredits,
        metadata: {
          kind: "vobiz_number_purchase",
          phoneNumber: input.phoneNumber,
          ...(input.metadata ?? {}),
        },
      }], { session });
    }, {
      readConcern: { level: "snapshot" },
      writeConcern: { w: "majority" },
    });
  } finally {
    await session.endSession();
  }

  return { wallet: updatedWallet, transaction, debitedAmount: amount };
}

export async function refundWalletForPhoneNumber(input: {
  orgId: string;
  phoneNumber: string;
  amountInWalletCurrency: number;
  idempotencyKey: string;
  description: string;
}) {
  const amount = roundedCredits(Math.max(0, input.amountInWalletCurrency));
  if (amount <= 0) return null;
  const paymentClaimKey = `vobiz-number-refund:${input.orgId}:${input.idempotencyKey}`;
  const session = await startSession();
  let transaction: HydratedDocument<BillingTransaction> | null = null;
  try {
    await session.withTransaction(async () => {
      transaction = null;
      const existing = await BillingTransactionModel.findOne({ paymentClaimKey })
        .select("+paymentClaimKey")
        .session(session);
      if (existing) {
        transaction = existing;
        return;
      }
      const wallet = await CreditWalletModel.findOneAndUpdate(
        { orgId: input.orgId },
        { $inc: { balanceCredits: amount }, $set: { lastCheckedAt: new Date() } },
        { new: true, runValidators: true, session },
      );
      if (!wallet) return;
      [transaction] = await BillingTransactionModel.create([{
        orgId: input.orgId,
        type: "refund",
        category: "phone_number",
        amountCredits: amount,
        currency: wallet.currency,
        paymentClaimKey,
        description: input.description,
        balanceAfterCredits: wallet.balanceCredits,
        metadata: {
          kind: "vobiz_number_refund",
          phoneNumber: input.phoneNumber,
        },
      }], { session });
    }, {
      readConcern: { level: "snapshot" },
      writeConcern: { w: "majority" },
    });
  } finally {
    await session.endSession();
  }
  return transaction;
}

export async function adminUpdateOrgBilling(input: {
  orgId: string;
  billingMode?: BillingMode;
  plan?: CallingPlanId;
  dailyCallLimit?: number | null;
  concurrentCallLimit?: number | null;
  customPerMinuteInr?: number | null;
  whatsappPlan?: "" | WhatsAppPlanId;
  whatsappPlanStatus?: "inactive" | "active" | "cancelled";
  status?: "active" | "trialing" | "past_due" | "cancelled" | "incomplete";
  periodDays?: number;
  adminNotes?: string;
  callsMode?: "none" | "add" | "set";
  callsAmount?: number;
  creditPlanAmountToWallet?: boolean;
}) {
  await ensureBillingSubscription(input.orgId);
  await ensureCreditWallet(input.orgId);

  const subUpdate: Record<string, unknown> = { assignedByAdmin: true };
  if (input.billingMode) subUpdate.billingMode = input.billingMode;
  if (input.plan) {
    subUpdate.plan = input.plan;
    if (input.dailyCallLimit === undefined) {
      subUpdate.dailyCallLimit = callingPlans[input.plan]?.dailyCallLimit ?? null;
    }
    const incConcurrency = Math.max(
      DEFAULT_FREE_CONCURRENCY,
      callingPlans[input.plan]?.includedConcurrency ?? 0,
    );
    if (input.concurrentCallLimit === undefined) {
      const existingSub = await BillingSubscriptionModel.findOne({ orgId: input.orgId })
        .select("concurrentCallLimit")
        .lean();
      subUpdate.concurrentCallLimit = Math.max(
        Number(existingSub?.concurrentCallLimit ?? DEFAULT_FREE_CONCURRENCY),
        incConcurrency,
      );
    }
  }
  if (input.dailyCallLimit !== undefined) subUpdate.dailyCallLimit = input.dailyCallLimit;
  if (input.concurrentCallLimit !== undefined) {
    subUpdate.concurrentCallLimit =
      input.concurrentCallLimit === null
        ? DEFAULT_FREE_CONCURRENCY
        : Math.max(0, Math.floor(Number(input.concurrentCallLimit)));
  }
  if (input.customPerMinuteInr !== undefined) subUpdate.customPerMinuteInr = input.customPerMinuteInr;
  if (input.whatsappPlan !== undefined) {
    subUpdate.whatsappPlan = input.whatsappPlan;
    if (!input.whatsappPlan) {
      subUpdate.whatsappPlanStatus = "inactive";
    } else if (!input.whatsappPlanStatus) {
      subUpdate.whatsappPlanStatus = "active";
    }
  }
  if (input.whatsappPlanStatus !== undefined) subUpdate.whatsappPlanStatus = input.whatsappPlanStatus;
  if (input.status) subUpdate.status = input.status;
  if (input.adminNotes !== undefined) subUpdate.adminNotes = input.adminNotes;
  if (input.periodDays && input.periodDays > 0) {
    const now = new Date();
    subUpdate.currentPeriodStart = now;
    subUpdate.currentPeriodEnd = new Date(now.getTime() + input.periodDays * 24 * 60 * 60 * 1_000);
  } else if (input.plan && isDailyLimitCallingPlan(input.plan)) {
    const existingSub = await BillingSubscriptionModel.findOne({ orgId: input.orgId }).select("currentPeriodEnd").lean();
    if (!existingSub?.currentPeriodEnd || existingSub.currentPeriodEnd < new Date()) {
      const now = new Date();
      subUpdate.currentPeriodStart = now;
      subUpdate.currentPeriodEnd = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1_000);
    }
  }

  const subscription = await BillingSubscriptionModel.findOneAndUpdate(
    { orgId: input.orgId },
    { $set: subUpdate },
    { new: true, runValidators: true },
  );

  let wallet = await CreditWalletModel.findOne({ orgId: input.orgId });
  if (input.creditPlanAmountToWallet && input.plan) {
    const planDef = callingPlans[input.plan];
    if (planDef && planDef.priceInr > 0) {
      const amountCredits = inrToWalletAmount(planDef.priceInr, wallet?.currency ?? "USD");
      if (amountCredits > 0) {
        await recordCreditTopUp({
          orgId: input.orgId,
          amountCredits,
          category: "adjustment",
          paymentProvider: "internal",
          idempotencyKey: `admin-plan-credit:${input.orgId}:${planDef.id}:${randomBytes(12).toString("hex")}`,
          description: `Admin allotted ${planDef.name} (+₹${planDef.priceInr.toLocaleString("en-IN")} wallet credits)`,
        });
        wallet = await CreditWalletModel.findOne({ orgId: input.orgId });
      }
    }
  }
  if (input.callsMode && input.callsMode !== "none" && Number.isFinite(input.callsAmount)) {
    const callsAmount = Math.max(0, Math.floor(Number(input.callsAmount)));
    if (input.callsMode === "set") {
      wallet = await CreditWalletModel.findOneAndUpdate(
        { orgId: input.orgId },
        { $set: { remainingCalls: callsAmount, lastCheckedAt: new Date() } },
        { new: true, runValidators: true },
      );
    } else if (input.callsMode === "add" && callsAmount > 0) {
      wallet = await CreditWalletModel.findOneAndUpdate(
        { orgId: input.orgId },
        {
          $inc: { remainingCalls: callsAmount, totalPurchasedCalls: callsAmount },
          $set: { lastCheckedAt: new Date() },
        },
        { new: true, runValidators: true },
      );
    }
  }

  return { subscription, wallet };
}


