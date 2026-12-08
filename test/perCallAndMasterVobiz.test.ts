import assert from "node:assert/strict";
import test from "node:test";
import mongoose from "mongoose";

import { env } from "../src/config/env.js";
import { callingPlans, findPurchasablePlan, whatsappPlans } from "../src/config/planCatalog.js";
import { BillingSubscriptionModel } from "../src/models/BillingSubscription.js";
import { BillingTransactionModel } from "../src/models/BillingTransaction.js";
import { CallDetailRecordModel } from "../src/models/CallDetailRecord.js";
import { CreditWalletModel } from "../src/models/CreditWallet.js";
import {
  deductCreditsForCall,
  deductWalletForPhoneNumber,
  getPerCallAllowanceStatus,
  refundWalletForPhoneNumber,
} from "../src/services/billingService.js";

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
