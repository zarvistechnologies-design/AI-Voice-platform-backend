import { startSession, type HydratedDocument } from "mongoose";

import { env } from "../config/env.js";
import { CallDetailRecordModel } from "../models/CallDetailRecord.js";
import { PhoneNumberModel, type PhoneNumber } from "../models/PhoneNumber.js";
import { ReleasedMasterNumberModel } from "../models/ReleasedMasterNumber.js";
import { VoiceAgentModel } from "../models/VoiceAgent.js";
import { HttpError } from "../utils/httpError.js";
import {
  deductWalletForPhoneNumber,
  ensureCreditWallet,
  inrToWalletAmount,
} from "./billingService.js";
import { invalidateDashboardCache } from "./dashboardCacheService.js";
import { getMasterVobizCredentials } from "./integrationService.js";
import { removePhoneNumberRouting } from "./livekitService.js";
import { acquirePhoneNumberMutation } from "./phoneNumberMutationService.js";
import { releasePhoneNumberOwnership } from "./phoneNumberReservationService.js";
import { unassignVobizNumberFromTrunk } from "./vobizService.js";

export const NUMBER_RENEWAL_PERIOD_MS = 30 * 24 * 60 * 60 * 1_000;
export const NUMBER_GRACE_PERIOD_DAYS = 7;
export const NUMBER_GRACE_PERIOD_MS = NUMBER_GRACE_PERIOD_DAYS * 24 * 60 * 60 * 1_000;

export function inferCountryFromPhone(number: string, region = "") {
  const parts = region.split(",").map((part) => part.trim().toUpperCase()).filter(Boolean);
  const lastPart = parts[parts.length - 1];
  if (lastPart && /^[A-Z]{2}$/.test(lastPart)) return lastPart;
  if (number.startsWith("+91")) return "IN";
  if (number.startsWith("+44")) return "GB";
  if (number.startsWith("+61")) return "AU";
  if (number.startsWith("+1")) return "US";
  return "IN";
}

export async function putMasterNumberInReleasedPool(input: {
  number: string;
  providerNumberId?: string;
  country?: string;
  region?: string;
  monthlyFee?: number;
  currency?: string;
  releasedFromOrgId?: string;
  releasedReason?: string;
}) {
  const country = (input.country || inferCountryFromPhone(input.number, input.region)).toUpperCase();
  return ReleasedMasterNumberModel.findOneAndUpdate(
    { number: input.number },
    {
      $set: {
        number: input.number,
        providerNumberId: input.providerNumberId ?? "",
        country,
        region: input.region || country,
        setupFee: 0,
        monthlyFee: Math.max(0, Number(input.monthlyFee ?? 0)),
        currency: (input.currency || "INR").toUpperCase(),
        status: "available",
        releasedFromOrgId: input.releasedFromOrgId ?? "",
        releasedReason: input.releasedReason ?? "unpaid_7d_grace_expired",
        releasedAt: new Date(),
        assignLockToken: "",
        assignLockExpiresAt: null,
      },
    },
    { upsert: true, new: true, runValidators: true },
  );
}

async function resolveMasterRenewalFeeInWalletCurrency(
  phone: { ownerId: string; monthlyFee?: number; currency?: string },
  defaultNumberPriceInr: number,
) {
  const monthlyFee = Math.max(
    defaultNumberPriceInr > 0 ? defaultNumberPriceInr : 0,
    Number(phone.monthlyFee ?? 0),
  );
  if (monthlyFee <= 0) {
    return { monthlyFee: 0, amountInWalletCurrency: 0, feeCurrency: "INR" };
  }
  const feeCurrency = (phone.currency || "INR").toUpperCase();
  const wallet = await ensureCreditWallet(phone.ownerId);
  const inrPerUsd = Number.isFinite(env.costRates.inrPerUsd) && env.costRates.inrPerUsd > 0
    ? env.costRates.inrPerUsd
    : 96.5;

  let amountInWalletCurrency = monthlyFee;
  if (feeCurrency === "INR") {
    amountInWalletCurrency = inrToWalletAmount(monthlyFee, wallet.currency);
  } else if (feeCurrency === "USD" && wallet.currency === "INR") {
    amountInWalletCurrency = monthlyFee * inrPerUsd;
  }

  return { monthlyFee, amountInWalletCurrency, feeCurrency };
}

export async function attemptMasterNumberRenewal(
  phone: HydratedDocument<PhoneNumber>,
  defaultNumberPriceInr: number,
  now = new Date(),
): Promise<{ renewed: boolean; insufficientBalance: boolean }> {
  const { monthlyFee, amountInWalletCurrency, feeCurrency } = await resolveMasterRenewalFeeInWalletCurrency(
    {
      ownerId: phone.ownerId,
      monthlyFee: phone.monthlyFee,
      currency: phone.currency,
    },
    defaultNumberPriceInr,
  );

  const cycleAnchor = phone.nextBillingAt ? new Date(phone.nextBillingAt).getTime() : now.getTime();
  const nextCycleDate = new Date(Math.max(cycleAnchor, now.getTime()) + NUMBER_RENEWAL_PERIOD_MS);

  if (amountInWalletCurrency <= 0) {
    await PhoneNumberModel.updateOne(
      { _id: phone._id, lifecycle: { $ne: "deleting" } },
      {
        $set: {
          billingStatus: "active",
          lastBilledAt: now,
          nextBillingAt: nextCycleDate,
          graceEndsAt: null,
        },
      },
    );
    return { renewed: true, insufficientBalance: false };
  }

  try {
    await deductWalletForPhoneNumber({
      orgId: phone.ownerId,
      phoneNumber: phone.number,
      amountInWalletCurrency,
      idempotencyKey: `renewal:${String(phone._id)}:${cycleAnchor}`,
      description: `Monthly renewal for Vobiz number ${phone.number}`,
      metadata: {
        kind: "vobiz_number_renewal",
        monthlyFee,
        sourceCurrency: feeCurrency,
      },
    });
  } catch (error) {
    if (error instanceof HttpError && error.statusCode === 402) {
      return { renewed: false, insufficientBalance: true };
    }
    throw error;
  }

  await PhoneNumberModel.updateOne(
    { _id: phone._id, lifecycle: { $ne: "deleting" } },
    {
      $set: {
        billingStatus: "active",
        lastBilledAt: now,
        nextBillingAt: nextCycleDate,
        graceEndsAt: null,
      },
    },
  );
  return { renewed: true, insufficientBalance: false };
}

export async function releasePhoneNumberToMasterPool(
  phone: HydratedDocument<PhoneNumber>,
  reason = "unpaid_7d_grace_expired",
): Promise<boolean> {
  const activeCall = await CallDetailRecordModel.exists({
    ownerId: phone.ownerId,
    status: { $in: ["initiated", "ringing", "active"] },
    $or: [
      { phoneNumberId: phone._id },
      { direction: "inbound", calledNumber: phone.number },
      { direction: "outbound", callerNumber: phone.number },
    ],
  });
  if (activeCall) {
    return false;
  }

  const phoneMutation = await acquirePhoneNumberMutation(
    phone.ownerId,
    String(phone._id),
    { deleting: true },
  );

  try {
    const previousAgentId = phone.agentId ? String(phone.agentId) : "";

    if (phone.dispatchRuleId || phone.inboundTrunkId || phone.direction !== "Outbound") {
      await removePhoneNumberRouting(phone.number, phone.ownerId).catch((error) => {
        console.warn(JSON.stringify({
          event: "phone-number-auto-release-livekit-cleanup-failed",
          phoneNumber: phone.number,
          ownerId: phone.ownerId,
          error: error instanceof Error ? error.message : String(error),
        }));
      });
    }

    if (phone.provider === "Vobiz" && phone.vobizSource === "master") {
      try {
        const master = await getMasterVobizCredentials();
        await unassignVobizNumberFromTrunk(master.credentials, phone.number);
      } catch (error) {
        console.warn(JSON.stringify({
          event: "phone-number-auto-release-vobiz-cleanup-failed",
          phoneNumber: phone.number,
          ownerId: phone.ownerId,
          error: error instanceof Error ? error.message : String(error),
        }));
      }
    }

    const session = await startSession();
    try {
      await session.withTransaction(async () => {
        if (previousAgentId) {
          await VoiceAgentModel.updateOne(
            { _id: previousAgentId, ownerId: phone.ownerId, phone: phone.number },
            { $set: { phone: "" } },
            { session },
          );
        }
        await releasePhoneNumberOwnership(phone.ownerId, phone.number, String(phone._id), session);
        await phoneMutation.deleteLocked(session);
      }, {
        readConcern: { level: "snapshot" },
        writeConcern: { w: "majority" },
      });
    } finally {
      await session.endSession();
    }

    phoneMutation.complete();

    await putMasterNumberInReleasedPool({
      number: phone.number,
      providerNumberId: phone.providerNumberId,
      country: inferCountryFromPhone(phone.number, phone.region),
      region: phone.region,
      monthlyFee: phone.monthlyFee,
      currency: phone.currency,
      releasedFromOrgId: phone.ownerId,
      releasedReason: reason,
    });

    await invalidateDashboardCache(phone.ownerId);
    console.info(JSON.stringify({
      event: "phone-number-auto-released-to-master-pool",
      phoneNumber: phone.number,
      ownerId: phone.ownerId,
      reason,
    }));
    return true;
  } catch (error) {
    await phoneMutation.cancelDelete().catch(() => undefined);
    throw error;
  }
}

let renewalSweepRunning = false;

export async function processPhoneNumberRenewalsAndReleases(now = new Date()) {
  if (renewalSweepRunning) {
    return { renewed: 0, enteredGrace: 0, released: 0 };
  }
  renewalSweepRunning = true;
  let renewed = 0;
  let enteredGrace = 0;
  let released = 0;

  try {
    let defaultNumberPriceInr = 0;
    try {
      const master = await getMasterVobizCredentials();
      defaultNumberPriceInr = master.defaultNumberPriceInr;
    } catch {
      defaultNumberPriceInr = env.vobizDefaultNumberPriceInr || 0;
    }

    // 1. Check active Master Vobiz numbers due for renewal.
    const dueActiveNumbers = await PhoneNumberModel.find({
      provider: "Vobiz",
      vobizSource: "master",
      lifecycle: { $ne: "deleting" },
      billingStatus: "active",
      nextBillingAt: { $ne: null, $lte: now },
    }).limit(100);

    for (const phone of dueActiveNumbers) {
      try {
        const result = await attemptMasterNumberRenewal(phone, defaultNumberPriceInr, now);
        if (result.renewed) {
          renewed += 1;
        } else if (result.insufficientBalance) {
          await PhoneNumberModel.updateOne(
            { _id: phone._id, lifecycle: { $ne: "deleting" } },
            {
              $set: {
                billingStatus: "grace_period",
                graceEndsAt: new Date(now.getTime() + NUMBER_GRACE_PERIOD_MS),
              },
            },
          );
          enteredGrace += 1;
        }
      } catch (error) {
        console.error(JSON.stringify({
          event: "phone-number-renewal-check-failed",
          phoneNumberId: String(phone._id),
          phoneNumber: phone.number,
          error: error instanceof Error ? error.message : String(error),
        }));
      }
    }

    // 2. Check numbers in 7-day grace period (recover if recharged, or release if 7 days elapsed).
    const graceNumbers = await PhoneNumberModel.find({
      provider: "Vobiz",
      vobizSource: "master",
      lifecycle: { $ne: "deleting" },
      billingStatus: "grace_period",
    }).limit(100);

    for (const phone of graceNumbers) {
      try {
        const result = await attemptMasterNumberRenewal(phone, defaultNumberPriceInr, now);
        if (result.renewed) {
          renewed += 1;
          continue;
        }
        if (phone.graceEndsAt && new Date(phone.graceEndsAt) <= now) {
          const wasReleased = await releasePhoneNumberToMasterPool(phone, "unpaid_7d_grace_expired");
          if (wasReleased) released += 1;
        }
      } catch (error) {
        console.error(JSON.stringify({
          event: "phone-number-grace-sweep-failed",
          phoneNumberId: String(phone._id),
          phoneNumber: phone.number,
          error: error instanceof Error ? error.message : String(error),
        }));
      }
    }

    return { renewed, enteredGrace, released };
  } finally {
    renewalSweepRunning = false;
  }
}
