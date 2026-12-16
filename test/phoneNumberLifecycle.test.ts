import assert from "node:assert/strict";
import test from "node:test";
import mongoose from "mongoose";

import { env } from "../src/config/env.js";
import { BillingProviderConfigModel } from "../src/models/BillingProviderConfig.js";
import { BillingTransactionModel } from "../src/models/BillingTransaction.js";
import { CallDetailRecordModel } from "../src/models/CallDetailRecord.js";
import { CreditWalletModel } from "../src/models/CreditWallet.js";
import { PhoneNumberCallAdmissionModel } from "../src/models/PhoneNumberCallAdmission.js";
import { PhoneNumberModel } from "../src/models/PhoneNumber.js";
import { PhoneNumberReservationModel } from "../src/models/PhoneNumberReservation.js";
import { ReleasedMasterNumberModel } from "../src/models/ReleasedMasterNumber.js";
import { VoiceAgentModel } from "../src/models/VoiceAgent.js";
import {
  NUMBER_GRACE_PERIOD_MS,
  processPhoneNumberRenewalsAndReleases,
} from "../src/services/phoneNumberLifecycleService.js";

test("Master Vobiz number enters 7-day grace on unpaid renewal, then auto-releases to ReleasedMasterNumber pool after 7 days", async (t) => {
  const prevWl = env.whiteLabelEnabled;
  const prevAuthId = env.vobizMasterAuthId;
  const prevAuthToken = env.vobizMasterAuthToken;
  const prevDefaultPrice = env.vobizDefaultNumberPriceInr;
  t.after(() => {
    env.whiteLabelEnabled = prevWl;
    env.vobizMasterAuthId = prevAuthId;
    env.vobizMasterAuthToken = prevAuthToken;
    env.vobizDefaultNumberPriceInr = prevDefaultPrice;
  });
  env.whiteLabelEnabled = false;
  env.vobizMasterAuthId = "MA_TEST_POOL";
  env.vobizMasterAuthToken = "test_master_token_1234567890";
  env.vobizDefaultNumberPriceInr = 600;

  const orgId = new mongoose.Types.ObjectId().toString();
  const phoneId = new mongoose.Types.ObjectId();
  const agentId = new mongoose.Types.ObjectId();
  const startTime = new Date("2026-12-01T00:00:00.000Z");

  let walletBalance = 100; // Less than ₹600 monthly fee
  let phoneDeleted = false;
  const phoneDoc: Record<string, any> = {
    _id: phoneId,
    ownerId: orgId,
    number: "+918012345678",
    region: "Karnataka, IN",
    agentId,
    inboundTrunkId: "",
    outboundTrunkId: "",
    dispatchRuleId: "",
    direction: "Outbound",
    provider: "Vobiz",
    providerNumberId: "num_vobiz_1",
    vobizSource: "master",
    monthlyFee: 600,
    currency: "INR",
    billingStatus: "active",
    nextBillingAt: new Date(startTime.getTime() - 1_000),
    graceEndsAt: null,
    lifecycle: "active",
    mutationToken: "",
  };
  let releasedPoolDoc: Record<string, any> | null = null;
  const txKeys = new Map<string, Record<string, unknown>>();

  t.mock.method(BillingProviderConfigModel, "findOne", () => ({
    lean: async () => null,
  }));
  t.mock.method(globalThis, "fetch", async () =>
    new Response(JSON.stringify({ message: "unassigned" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }),
  );
  t.mock.method(mongoose.connection, "startSession", async () => ({
    withTransaction: async (cb: () => Promise<void>) => cb(),
    endSession: async () => undefined,
  }));
  t.mock.method(CreditWalletModel, "findOne", () => ({
    session: async () => ({ orgId, balanceCredits: walletBalance, currency: "INR" }),
  }));
  t.mock.method(CreditWalletModel, "findOneAndUpdate", async (filter: Record<string, any>, update: Record<string, any>) => {
    if (update?.$setOnInsert) {
      return { orgId, balanceCredits: walletBalance, currency: "INR" };
    }
    const minReq = filter.balanceCredits?.$gte;
    if (typeof minReq === "number" && walletBalance < minReq) return null;
    walletBalance += update?.$inc?.balanceCredits ?? 0;
    return { orgId, balanceCredits: walletBalance, currency: "INR" };
  });
  t.mock.method(BillingTransactionModel, "findOne", (filter: Record<string, any>) => ({
    select: () => ({
      session: async () => txKeys.get(String(filter.deductionKey || "")) ?? null,
    }),
  }));
  t.mock.method(BillingTransactionModel, "create", async (docs: Record<string, unknown>[]) => {
    const doc = docs[0];
    if (doc.deductionKey) txKeys.set(String(doc.deductionKey), doc);
    return [doc];
  });
  t.mock.method(PhoneNumberModel, "find", (query: Record<string, any>) => ({
    limit: async () => {
      if (phoneDeleted) return [];
      if (query.billingStatus === phoneDoc.billingStatus) return [phoneDoc];
      return [];
    },
  }));
  t.mock.method(PhoneNumberModel, "updateOne", async (_filter: any, update: any) => {
    if (update?.$set) Object.assign(phoneDoc, update.$set);
    return { matchedCount: 1, modifiedCount: 1 };
  });
  t.mock.method(PhoneNumberModel, "findOneAndUpdate", (filter: Record<string, any>, update: any) => {
    const applyUpdate = async () => {
      if (phoneDeleted) return null;
      const lifecycleReq = filter?.$and?.[0]?.lifecycle;
      if (lifecycleReq && lifecycleReq !== phoneDoc.lifecycle) return null;
      if (update?.$set) Object.assign(phoneDoc, update.$set);
      return { ...phoneDoc, id: String(phoneDoc._id), $session: () => undefined };
    };
    return {
      select: () => applyUpdate(),
      then: (resolve: (val: any) => void, reject?: (err: any) => void) => applyUpdate().then(resolve, reject),
    };
  });
  t.mock.method(PhoneNumberModel, "deleteOne", async () => {
    phoneDeleted = true;
    return { deletedCount: 1 };
  });
  t.mock.method(CallDetailRecordModel, "exists", () => ({
    session: async () => null,
    then: (resolve: (val: any) => void) => resolve(null),
  }));
  t.mock.method(PhoneNumberCallAdmissionModel, "exists", () => ({
    session: async () => null,
  }));
  t.mock.method(VoiceAgentModel, "updateOne", async () => ({ matchedCount: 1, modifiedCount: 1 }));
  t.mock.method(PhoneNumberReservationModel, "deleteOne", async () => ({ deletedCount: 1 }));
  t.mock.method(ReleasedMasterNumberModel, "findOneAndUpdate", async (_filter: any, update: any) => {
    releasedPoolDoc = { ...(update?.$set ?? {}) };
    return releasedPoolDoc;
  });

  // 1. First sweep when renewal is due and wallet has only ₹100 -> enters 7-day grace period
  const sweep1 = await processPhoneNumberRenewalsAndReleases(startTime);
  assert.equal(sweep1.enteredGrace, 1);
  assert.equal(sweep1.released, 0);
  assert.equal(phoneDoc.billingStatus, "grace_period");
  assert.equal(
    new Date(phoneDoc.graceEndsAt).getTime(),
    startTime.getTime() + NUMBER_GRACE_PERIOD_MS,
  );
  assert.equal(phoneDeleted, false);

  // 2. Sweep 3 days later (still unpaid, inside 7-day grace) -> NOT released yet
  const day3 = new Date(startTime.getTime() + 3 * 24 * 60 * 60 * 1_000);
  const sweep2 = await processPhoneNumberRenewalsAndReleases(day3);
  assert.equal(sweep2.released, 0);
  assert.equal(phoneDeleted, false);

  // 3. Sweep after 7 days (still unpaid) -> disconnected from org and moved to ReleasedMasterNumber pool!
  const day7 = new Date(startTime.getTime() + NUMBER_GRACE_PERIOD_MS + 1_000);
  const sweep3 = await processPhoneNumberRenewalsAndReleases(day7);
  assert.equal(sweep3.released, 1);
  assert.equal(phoneDeleted, true);
  assert.ok(releasedPoolDoc);
  assert.equal(releasedPoolDoc.number, "+918012345678");
  assert.equal(releasedPoolDoc.status, "available");
  assert.equal(releasedPoolDoc.setupFee, 0);
  assert.equal(releasedPoolDoc.releasedFromOrgId, orgId);
});
