import assert from "node:assert/strict";
import test from "node:test";
import mongoose from "mongoose";

import { env } from "../src/config/env.js";
import {
  CONCURRENCY_SLOT_PRICE_INR,
  DEFAULT_FREE_CONCURRENCY,
  callingPlans,
  concurrencyPacks,
  findConcurrencyPack,
  findPurchasablePlan,
  whatsappPlans,
} from "../src/config/planCatalog.js";
import { BillingSubscriptionModel } from "../src/models/BillingSubscription.js";
import { BillingTransactionModel } from "../src/models/BillingTransaction.js";
import { CallDetailRecordModel } from "../src/models/CallDetailRecord.js";
import { CreditWalletModel } from "../src/models/CreditWallet.js";
import { WhiteLabelSubscriptionModel } from "../src/models/WhiteLabelSubscription.js";
import {
  activateOrgConcurrencyPack,
  activateOrgPlanOrCallPack,
  adminUpdateOrgBilling,
  deductCreditsForCall,
  deductWalletForPhoneNumber,
  getPerCallAllowanceStatus,
  purchaseConcurrencyFromWallet,
  refundWalletForPhoneNumber,
} from "../src/services/billingService.js";
import { organizationCallCapacity } from "../src/services/callRecordService.js";

test("planCatalog matches PDF AI Calling and WhatsApp plan pricing + 18% GST", () => {
  assert.equal(callingPlans.calling_starter.priceInr, 4_000);
  assert.equal(callingPlans.calling_starter.gstInr, 720);
  assert.equal(callingPlans.calling_starter.totalPayableInr, 4_720);
  assert.equal(callingPlans.calling_starter.dailyCallLimit, 50);

  assert.equal(callingPlans.calling_growth.priceInr, 7_000);
  assert.equal(callingPlans.calling_growth.gstInr, 1_260);
  assert.equal(callingPlans.calling_growth.totalPayableInr, 8_260);
  assert.equal(callingPlans.calling_growth.dailyCallLimit, 100);

  assert.equal(callingPlans.calling_business.priceInr, 13_000);
  assert.equal(callingPlans.calling_business.gstInr, 2_340);
  assert.equal(callingPlans.calling_business.totalPayableInr, 15_340);
  assert.equal(callingPlans.calling_business.dailyCallLimit, 200);

  assert.equal(callingPlans.calling_pack_1500.priceInr, 6_000);
  assert.equal(callingPlans.calling_pack_1500.includedCalls, 1_500);
  assert.equal(callingPlans.calling_pack_1500.totalPayableInr, 7_080);

  assert.equal(whatsappPlans.wa_starter.priceInr, 999);
  assert.equal(whatsappPlans.wa_starter.teamSeats, 2);
  assert.equal(whatsappPlans.wa_growth.priceInr, 1_499);
  assert.equal(whatsappPlans.wa_growth.broadcastRateInr, 1.5);
  assert.equal(whatsappPlans.wa_pro.priceInr, 1_999);
  assert.equal(whatsappPlans.wa_pro.failedMessageRetry, true);

  assert.equal(findPurchasablePlan("calling_business")?.name, "Business");
  assert.equal(findPurchasablePlan("calling_custom"), null);
});

test("getPerCallAllowanceStatus enforces daily ceilings and call-pack exhaustion", async (t) => {
  const orgId = new mongoose.Types.ObjectId().toString();
  let todayConnected = 50;
  t.mock.method(CallDetailRecordModel, "countDocuments", async () => todayConnected);

  const dailyBlocked = await getPerCallAllowanceStatus(
    orgId,
    {
      plan: "calling_starter",
      billingMode: "per_call",
      status: "active",
      dailyCallLimit: 50,
      currentPeriodEnd: new Date(Date.now() + 86_400_000),
    },
    { remainingCalls: 0, totalPurchasedCalls: 0, connectedCallsUsed: 50 },
  );
  assert.equal(dailyBlocked.blocked, true);
  assert.equal(dailyBlocked.exhausted, true);

  todayConnected = 12;
  const dailyOk = await getPerCallAllowanceStatus(
    orgId,
    {
      plan: "calling_starter",
      billingMode: "per_call",
      status: "active",
      dailyCallLimit: 50,
      currentPeriodEnd: new Date(Date.now() + 86_400_000),
    },
    { remainingCalls: 0, totalPurchasedCalls: 0, connectedCallsUsed: 12 },
  );
  assert.equal(dailyOk.blocked, false);
  assert.equal(dailyOk.dailyRemaining, 38);

  const packBlocked = await getPerCallAllowanceStatus(
    orgId,
    { plan: "calling_pack_1500", billingMode: "per_call", status: "active" },
    { remainingCalls: 0, totalPurchasedCalls: 1500, connectedCallsUsed: 1500 },
  );
  assert.equal(packBlocked.blocked, true);
  assert.equal(packBlocked.exhausted, true);
});

test("deductCreditsForCall in per_call mode only charges connected calls", async (t) => {
  const originalWl = env.whiteLabelEnabled;
  t.after(() => { env.whiteLabelEnabled = originalWl; });
  env.whiteLabelEnabled = false;

  const orgId = new mongoose.Types.ObjectId().toString();
  const callId = new mongoose.Types.ObjectId().toString();
  let remainingCalls = 1500;
  let connectedCallsUsed = 0;
  let createdTx: Record<string, unknown> | null = null;

  t.mock.method(BillingSubscriptionModel, "findOne", () => ({
    select: () => ({
      lean: async () => ({
        plan: "calling_pack_1500",
        billingMode: "per_call",
        status: "active",
        dailyCallLimit: null,
      }),
    }),
  }));
  t.mock.method(CreditWalletModel, "findOneAndUpdate", async (filter: Record<string, any>, update: Record<string, any>) => {
    if (update.$setOnInsert) {
      return { orgId, balanceCredits: 0, remainingCalls, totalPurchasedCalls: 1500, connectedCallsUsed, currency: "INR" };
    }
    if (update.$set?.remainingCalls !== undefined) remainingCalls = update.$set.remainingCalls;
    connectedCallsUsed += update.$inc?.connectedCallsUsed ?? 0;
    return { orgId, balanceCredits: 0, remainingCalls, totalPurchasedCalls: 1500, connectedCallsUsed, currency: "INR" };
  });
  t.mock.method(CreditWalletModel, "findOne", () => ({
    session: async () => ({ orgId, balanceCredits: 0, remainingCalls, totalPurchasedCalls: 1500, connectedCallsUsed, currency: "INR" }),
  }));
  t.mock.method(mongoose.connection, "startSession", async () => ({
    withTransaction: async (cb: () => Promise<void>) => cb(),
    endSession: async () => undefined,
  }));
  t.mock.method(BillingTransactionModel, "findOne", () => ({
    select: () => ({ session: async () => createdTx }),
  }));
  t.mock.method(BillingTransactionModel, "create", async (docs: Record<string, unknown>[]) => {
    createdTx = docs[0];
    return [createdTx];
  });
  t.mock.method(CallDetailRecordModel, "updateOne", async () => ({ modifiedCount: 1 }));

  // Unconnected call should NOT deduct any call credit
  const skipped = await deductCreditsForCall({
    id: callId,
    ownerId: orgId,
    durationSeconds: 0,
    connected: false,
    startedAt: null,
    llmTokens: 0,
    sttSeconds: 0,
    ttsCharacters: 0,
    billingUsageRevision: 0,
  });
  assert.equal(skipped, null);
  assert.equal(remainingCalls, 1500);
  assert.equal(connectedCallsUsed, 0);

  // Connected call deducts exactly 1 call credit
  const tx = await deductCreditsForCall({
    id: callId,
    ownerId: orgId,
    durationSeconds: 42,
    connected: true,
    startedAt: new Date(),
    llmTokens: 100,
    sttSeconds: 42,
    ttsCharacters: 200,
    billingUsageRevision: 1,
  });
  assert.ok(tx);
  assert.equal(remainingCalls, 1499);
  assert.equal(connectedCallsUsed, 1);
});

test("deductWalletForPhoneNumber & refundWalletForPhoneNumber enforce prepaid wallet balance", async (t) => {
  const originalWl = env.whiteLabelEnabled;
  t.after(() => { env.whiteLabelEnabled = originalWl; });
  env.whiteLabelEnabled = false;

  const orgId = new mongoose.Types.ObjectId().toString();
  let balance = 200;
  const ledger = new Map<string, Record<string, unknown>>();

  t.mock.method(CreditWalletModel, "findOneAndUpdate", async (filter: Record<string, any>, update: Record<string, any>) => {
    if (update.$setOnInsert) {
      return { orgId, balanceCredits: balance, currency: "INR" };
    }
    const minRequired = filter.balanceCredits?.$gte;
    if (typeof minRequired === "number" && balance < minRequired) {
      return null;
    }
    balance += update.$inc?.balanceCredits ?? 0;
    return { orgId, balanceCredits: balance, currency: "INR" };
  });
  t.mock.method(CreditWalletModel, "findOne", () => ({
    session: async () => ({ orgId, balanceCredits: balance, currency: "INR" }),
  }));
  t.mock.method(mongoose.connection, "startSession", async () => ({
    withTransaction: async (cb: () => Promise<void>) => cb(),
    endSession: async () => undefined,
  }));
  t.mock.method(BillingTransactionModel, "findOne", (filter: Record<string, any>) => ({
    select: () => ({
      session: async () => ledger.get(filter.deductionKey || filter.paymentClaimKey) ?? null,
    }),
  }));
  t.mock.method(BillingTransactionModel, "create", async (docs: Record<string, unknown>[]) => {
    const doc = docs[0];
    const key = String(doc.deductionKey || doc.paymentClaimKey || "");
    if (key) ledger.set(key, doc);
    return [doc];
  });

  await assert.rejects(
    () => deductWalletForPhoneNumber({
      orgId,
      phoneNumber: "+918012345678",
      amountInWalletCurrency: 500,
      idempotencyKey: "k1",
      description: "Number purchase",
    }),
    (err: Error) => err.message.includes("Insufficient prepaid wallet balance"),
  );
  assert.equal(balance, 200);

  const debited = await deductWalletForPhoneNumber({
    orgId,
    phoneNumber: "+918012345678",
    amountInWalletCurrency: 150,
    idempotencyKey: "k2",
    description: "Number purchase",
  });
  assert.equal(debited.debitedAmount, 150);
  assert.equal(balance, 50);

  await refundWalletForPhoneNumber({
    orgId,
    phoneNumber: "+918012345678",
    amountInWalletCurrency: 150,
    idempotencyKey: "k2",
    description: "Refund failed purchase",
  });
  assert.equal(balance, 200);
});

test("concurrencyPacks & activateOrgConcurrencyPack stack slots on top of 3 free default slots", async (t) => {
  const originalWl = env.whiteLabelEnabled;
  t.after(() => { env.whiteLabelEnabled = originalWl; });
  env.whiteLabelEnabled = false;

  assert.equal(DEFAULT_FREE_CONCURRENCY, 3);
  assert.equal(CONCURRENCY_SLOT_PRICE_INR, 500);
  assert.equal(callingPlans.free.includedConcurrency, 3);
  assert.equal(callingPlans.calling_starter.includedConcurrency, 3);

  assert.equal(concurrencyPacks.conc_1.slots, 1);
  assert.equal(concurrencyPacks.conc_1.totalPayableInr, 590);
  assert.equal(concurrencyPacks.conc_3.slots, 3);
  assert.equal(concurrencyPacks.conc_3.totalPayableInr, 1_593);
  assert.equal(findConcurrencyPack("conc_5")?.slots, 5);
  assert.equal(findConcurrencyPack("invalid_pack"), null);

  const orgId = new mongoose.Types.ObjectId().toString();
  let currentSub: Record<string, any> | null = { orgId, concurrentCallLimit: null, activeCallSlots: 0, status: "active" };

  t.mock.method(WhiteLabelSubscriptionModel, "findOne", () => ({
    select: () => ({
      lean: async () => null,
    }),
  }));
  t.mock.method(CallDetailRecordModel, "countDocuments", async () => 1);
  t.mock.method(BillingSubscriptionModel, "findOne", () => ({
    select: () => ({
      lean: async () => currentSub,
      session: async () => currentSub,
    }),
    session: async () => currentSub,
  }));

  const legacyCap = await organizationCallCapacity(orgId);
  assert.equal(legacyCap.limit, 3);
  assert.equal(legacyCap.legacyOpen, 1);
  assert.equal(legacyCap.available, 2);

  const ledger = new Map<string, Record<string, unknown>>();
  t.mock.method(mongoose.connection, "startSession", async () => ({
    withTransaction: async (cb: () => Promise<void>) => cb(),
    endSession: async () => undefined,
  }));
  t.mock.method(CreditWalletModel, "findOneAndUpdate", async () => ({
    orgId,
    balanceCredits: 500,
    currency: "INR",
  }));
  t.mock.method(BillingSubscriptionModel, "findOneAndUpdate", async (_filter: any, update: any) => {
    if (update?.$setOnInsert && currentSub) return currentSub;
    currentSub = { ...(currentSub ?? {}), ...(update?.$set ?? {}) };
    return currentSub;
  });
  t.mock.method(BillingTransactionModel, "findOne", (filter: Record<string, any>) => ({
    select: () => ({
      session: async () => ledger.get(String(filter.$or?.[0]?.paymentClaimKey || "")) ?? null,
    }),
  }));
  t.mock.method(BillingTransactionModel, "create", async (docs: Record<string, unknown>[]) => {
    const doc = docs[0];
    if (doc.paymentClaimKey) ledger.set(String(doc.paymentClaimKey), doc);
    return [doc];
  });

  const first = await activateOrgConcurrencyPack({
    orgId,
    packId: "conc_3",
    razorpayOrderId: "order_c1",
    razorpayPaymentId: "pay_c1",
  });
  assert.equal(first.subscription?.concurrentCallLimit, 6);
  assert.equal(first.transaction?.category, "concurrency");

  const second = await activateOrgConcurrencyPack({
    orgId,
    packId: "conc_1",
    razorpayOrderId: "order_c2",
    razorpayPaymentId: "pay_c2",
  });
  assert.equal(second.subscription?.concurrentCallLimit, 7);

  const boundedCap = await organizationCallCapacity(orgId);
  assert.equal(boundedCap.limit, 7);
  assert.equal(boundedCap.legacyOpen, 1);
  assert.equal(boundedCap.available, 6);
});

test("unified wallet flow: plan allotment credits wallet, phone purchase & stepper concurrency deduct from wallet", async (t) => {
  const originalWl = env.whiteLabelEnabled;
  t.after(() => { env.whiteLabelEnabled = originalWl; });
  env.whiteLabelEnabled = false;

  const orgId = new mongoose.Types.ObjectId().toString();
  let walletBalance = 0;
  let lifetimePurchased = 0;
  let currentSub: Record<string, any> = {
    orgId,
    plan: "free",
    billingMode: "default",
    status: "active",
    concurrentCallLimit: 3,
  };
  const txByKey = new Map<string, Record<string, unknown>>();

  t.mock.method(mongoose.connection, "startSession", async () => ({
    withTransaction: async (cb: () => Promise<void>) => cb(),
    endSession: async () => undefined,
  }));
  t.mock.method(BillingSubscriptionModel, "findOne", () => ({
    select: () => ({
      lean: async () => currentSub,
      session: async () => currentSub,
    }),
    session: async () => currentSub,
  }));
  t.mock.method(BillingSubscriptionModel, "findOneAndUpdate", async (_filter: any, update: any) => {
    if (update?.$set) currentSub = { ...currentSub, ...update.$set };
    else if (update?.$setOnInsert) currentSub = { ...update.$setOnInsert, ...currentSub };
    return currentSub;
  });
  t.mock.method(CreditWalletModel, "findOne", () => ({
    select: () => ({
      session: async () => ({ orgId, balanceCredits: walletBalance, lifetimePurchasedCredits: lifetimePurchased, currency: "INR" }),
    }),
    session: async () => ({ orgId, balanceCredits: walletBalance, lifetimePurchasedCredits: lifetimePurchased, currency: "INR" }),
    then: (resolve: (val: any) => void) =>
      resolve({ orgId, balanceCredits: walletBalance, lifetimePurchasedCredits: lifetimePurchased, currency: "INR" }),
  }));
  t.mock.method(CreditWalletModel, "findOneAndUpdate", async (filter: Record<string, any>, update: Record<string, any>) => {
    if (update?.$setOnInsert && !update?.$inc) {
      return { orgId, balanceCredits: walletBalance, lifetimePurchasedCredits: lifetimePurchased, currency: "INR" };
    }
    const minRequired = filter.balanceCredits?.$gte;
    if (typeof minRequired === "number" && walletBalance < minRequired) {
      return null;
    }
    walletBalance += update?.$inc?.balanceCredits ?? 0;
    lifetimePurchased += update?.$inc?.lifetimePurchasedCredits ?? 0;
    return { orgId, balanceCredits: walletBalance, lifetimePurchasedCredits: lifetimePurchased, currency: "INR" };
  });
  t.mock.method(BillingTransactionModel, "findOne", (filter: Record<string, any>) => ({
    select: () => ({
      session: async () => {
        const key = filter.deductionKey || filter.paymentClaimKey || filter.$or?.[0]?.paymentClaimKey;
        return key ? txByKey.get(String(key)) ?? null : null;
      },
    }),
  }));
  t.mock.method(BillingTransactionModel, "create", async (docs: Record<string, unknown>[]) => {
    const doc = docs[0];
    const key = doc.deductionKey || doc.paymentClaimKey;
    if (key) txByKey.set(String(key), doc);
    return [doc];
  });

  // 1. Admin allots Starter 4,000 plan with creditPlanAmountToWallet: true
  await adminUpdateOrgBilling({
    orgId,
    billingMode: "per_call",
    plan: "calling_starter",
    creditPlanAmountToWallet: true,
  });
  assert.equal(walletBalance, 4_000);
  assert.equal(currentSub.concurrentCallLimit, 3);

  // 2. Customer buys a ₹600 phone number from the same wallet
  await deductWalletForPhoneNumber({
    orgId,
    phoneNumber: "+918012345678",
    amountInWalletCurrency: 600,
    idempotencyKey: "num-1",
    description: "Vobiz number purchase (+918012345678)",
  });
  assert.equal(walletBalance, 3_400);

  // 3. Customer steps concurrency from 3 -> 5 (+2 extra slots @ ₹500 = ₹1,000) from wallet
  const concRes = await purchaseConcurrencyFromWallet({
    orgId,
    additionalSlots: 2,
    idempotencyKey: "conc-step-1",
  });
  assert.equal(concRes.previousLimit, 3);
  assert.equal(concRes.concurrentCallLimit, 5);
  assert.equal(concRes.costInr, 1_000);
  assert.equal(walletBalance, 2_400);

  // 4. Buying 10 more slots (₹5,000) when only ₹2,400 remains throws 402
  await assert.rejects(
    () => purchaseConcurrencyFromWallet({ orgId, additionalSlots: 10 }),
    (err: Error) => err.message.includes("Insufficient prepaid wallet balance"),
  );
  assert.equal(walletBalance, 2_400);

  // 5. Direct Razorpay plan activation also credits plan price to wallet
  await activateOrgPlanOrCallPack({
    orgId,
    planId: "calling_starter",
    razorpayOrderId: "ord_s1",
    razorpayPaymentId: "pay_s1",
  });
  assert.equal(walletBalance, 6_400);
});
