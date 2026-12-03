import { env } from "../config/env.js";
import { CallDetailRecordModel } from "../models/CallDetailRecord.js";
import { CreditWalletModel } from "../models/CreditWallet.js";
import { OrganizationModel } from "../models/Organization.js";
import { UserModel } from "../models/User.js";
import { VoiceAgentModel } from "../models/VoiceAgent.js";
import { sendTransactionalEmail } from "./emailService.js";
import {
  balanceExhaustedEmail,
  inactivityNudgeEmail,
  lowBalanceEmail,
  rechargeSuccessEmail,
  userWelcomeEmail,
} from "./emailTemplates.js";
import { resolveEmailContextForOrganization, type OrganizationEmailContext } from "./whiteLabelService.js";

const ALERT_COOLDOWN_MS = 24 * 60 * 60 * 1000; // 24 hours

async function resolveOrganizationOwnerAndEmailContext(orgId: string): Promise<{
  ownerUserId: string;
  emailContext: OrganizationEmailContext;
} | null> {
  const org = await OrganizationModel.findById(orgId).select("ownerUserId whiteLabelAccountId").lean();
  if (!org?.ownerUserId) return null;
  if (!env.whiteLabelEnabled || !org.whiteLabelAccountId) {
    return {
      ownerUserId: String(org.ownerUserId),
      emailContext: {
        isWhiteLabel: false,
        ownerUserId: String(org.ownerUserId),
        productName: "Vozon",
        appBaseUrl: env.clientUrl.replace(/\/$/, ""),
      },
    };
  }
  const emailContext = await resolveEmailContextForOrganization(orgId);
  if (!emailContext.brand?.fromAddress || !emailContext.appBaseUrl) {
    // Fail closed rather than sending Vozon-domain links or unverified sender emails.
    return null;
  }
  return { ownerUserId: String(org.ownerUserId), emailContext };
}

export async function sendUserWelcomeEmail(userId: string, orgId?: string): Promise<boolean> {
  try {
    const user = await UserModel.findById(userId);
    if (!user || user.welcomeEmailSentAt) return false;

    if (orgId) {
      const org = await OrganizationModel.findById(orgId).select("whiteLabelAccountId").lean();
      if (!org || org.whiteLabelAccountId) return false;
    } else if (env.whiteLabelEnabled) {
      const hasWhiteLabelOrg = await OrganizationModel.exists({
        ownerUserId: user._id,
        whiteLabelAccountId: { $exists: true },
      });
      if (hasWhiteLabelOrg) return false;
    }

    const dashboardUrl = `${env.clientUrl}/dashboard`;
    const emailContent = userWelcomeEmail({
      recipientEmail: user.email,
      recipientName: user.name,
      dashboardUrl,
      freeCredits: "$1.00 USD Free Trial",
    });

    await sendTransactionalEmail({
      userId: user.id,
      to: user.email,
      kind: "welcome",
      ...emailContent,
    });

    await UserModel.updateOne(
      { _id: user._id },
      { $set: { welcomeEmailSentAt: new Date() } },
    );

    return true;
  } catch (error) {
    console.error(`Failed to send welcome email to user ${userId}:`, error);
    return false;
  }
}

export async function sendRechargeSuccessEmail(params: {
  orgId: string;
  amountPaidFormatted: string;
  creditsAdded: number;
  newBalanceCredits: number;
  currency: string;
  invoiceNumber?: string;
}): Promise<boolean> {
  try {
    const resolved = await resolveOrganizationOwnerAndEmailContext(params.orgId);
    if (!resolved) return false;
    const { ownerUserId, emailContext } = resolved;

    const owner = await UserModel.findById(ownerUserId).select("name email").lean();
    if (!owner?.email) return false;

    const billingUrl = `${emailContext.appBaseUrl}/dashboard/billing`;
    const emailContent = rechargeSuccessEmail({
      brand: emailContext.brand,
      recipientEmail: owner.email,
      recipientName: owner.name,
      amountPaidFormatted: params.amountPaidFormatted,
      creditsAdded: params.creditsAdded,
      newBalanceCredits: params.newBalanceCredits,
      currency: params.currency,
      invoiceNumber: params.invoiceNumber,
      billingUrl,
    });

    await sendTransactionalEmail({
      userId: ownerUserId,
      to: owner.email,
      kind: "recharge",
      ...emailContent,
      ...(emailContext.isWhiteLabel ? {
        fromName: emailContext.brand?.productName || emailContext.productName,
        fromAddress: emailContext.brand?.fromAddress,
        replyTo: emailContext.brand?.replyTo,
        resendApiKey: emailContext.brand?.resendApiKey,
        requireVerifiedFromAddress: true,
      } : {}),
    });

    await resetBalanceAlerts(params.orgId);
    return true;
  } catch (error) {
    console.error(`Failed to send recharge success email for org ${params.orgId}:`, error);
    return false;
  }
}

export async function resetBalanceAlerts(orgId: string): Promise<void> {
  try {
    await CreditWalletModel.updateOne(
      { orgId },
      { $unset: { lowBalanceAlertSentAt: 1, exhaustedAlertSentAt: 1 } },
    );
  } catch (error) {
    console.error(`Failed to reset balance alerts for org ${orgId}:`, error);
  }
}

export async function checkAndTriggerBalanceAlerts(
  orgId: string,
  currentBalanceCredits: number,
  currency = "USD",
): Promise<"exhausted" | "low_balance" | "none"> {
  try {
    const resolved = await resolveOrganizationOwnerAndEmailContext(orgId);
    if (!resolved) return "none";
    const { ownerUserId, emailContext } = resolved;

    const wallet = await CreditWalletModel.findOne({ orgId }).lean();
    if (!wallet) return "none";

    const owner = await UserModel.findById(ownerUserId).select("name email").lean();
    if (!owner?.email) return "none";

    const effectiveCurrency = (wallet.currency || currency || "USD").toUpperCase();
    const now = Date.now();
    const isExhausted = currentBalanceCredits <= 0.05;
    const isLow = !isExhausted && (
      effectiveCurrency === "INR" ? currentBalanceCredits <= 150 : currentBalanceCredits <= 2.0
    );

    const rechargeUrl = `${emailContext.appBaseUrl}/dashboard/billing`;
    const brandSender = emailContext.isWhiteLabel ? {
      fromName: emailContext.brand?.productName || emailContext.productName,
      fromAddress: emailContext.brand?.fromAddress,
      replyTo: emailContext.brand?.replyTo,
      resendApiKey: emailContext.brand?.resendApiKey,
      requireVerifiedFromAddress: true,
    } : {};

    if (isExhausted) {
      const lastSent = wallet.exhaustedAlertSentAt ? new Date(wallet.exhaustedAlertSentAt).getTime() : 0;
      if (!lastSent || now - lastSent > ALERT_COOLDOWN_MS) {
        const emailContent = balanceExhaustedEmail({
          brand: emailContext.brand,
          recipientEmail: owner.email,
          recipientName: owner.name,
          currency: effectiveCurrency,
          rechargeUrl,
        });

        await sendTransactionalEmail({
          userId: ownerUserId,
          to: owner.email,
          kind: "balance-exhausted",
          ...emailContent,
          ...brandSender,
        });

        await CreditWalletModel.updateOne(
          { orgId },
          { $set: { exhaustedAlertSentAt: new Date() } },
        );
        return "exhausted";
      }
    } else if (isLow) {
      const lastSent = wallet.lowBalanceAlertSentAt ? new Date(wallet.lowBalanceAlertSentAt).getTime() : 0;
      if (!lastSent || now - lastSent > ALERT_COOLDOWN_MS) {
        const emailContent = lowBalanceEmail({
          brand: emailContext.brand,
          recipientEmail: owner.email,
          recipientName: owner.name,
          currentBalanceCredits,
          currency: effectiveCurrency,
          rechargeUrl,
        });

        await sendTransactionalEmail({
          userId: ownerUserId,
          to: owner.email,
          kind: "low-balance",
          ...emailContent,
          ...brandSender,
        });

        await CreditWalletModel.updateOne(
          { orgId },
          { $set: { lowBalanceAlertSentAt: new Date() } },
        );
        return "low_balance";
      }
    }

    return "none";
  } catch (error) {
    console.error(`Failed to evaluate balance alerts for org ${orgId}:`, error);
    return "none";
  }
}

export async function processInactivityNudges(): Promise<number> {
  try {
    const now = Date.now();
    const minAge = new Date(now - 48 * 60 * 60 * 1000); // at least 48 hours old
    const maxAge = new Date(now - 7 * 24 * 60 * 60 * 1000); // no older than 7 days

    const inactiveUsers = await UserModel.find({
      createdAt: { $gte: maxAge, $lte: minAge },
      inactivityNudgeSentAt: { $exists: false },
    }).limit(20);

    let nudgedCount = 0;
    for (const user of inactiveUsers) {
      const org = await OrganizationModel.findOne({
        ownerUserId: user._id,
        whiteLabelAccountId: { $exists: false },
      }).lean();
      if (!org || org.whiteLabelAccountId) continue;
      if (env.whiteLabelEnabled) {
        const ownsWhiteLabelCustomer = await OrganizationModel.exists({
          ownerUserId: user._id,
          whiteLabelAccountId: { $exists: true },
        });
        if (ownsWhiteLabelCustomer) continue;
      }

      const agentCount = await VoiceAgentModel.countDocuments({ ownerId: org._id });
      const callCount = await CallDetailRecordModel.countDocuments({ ownerId: org._id });

      // If user has not created any voice agent or has zero calls
      if (agentCount === 0 || callCount === 0) {
        const createAgentUrl = `${env.clientUrl}/dashboard/agents/create`;
        const emailContent = inactivityNudgeEmail({
          recipientEmail: user.email,
          recipientName: user.name,
          createAgentUrl,
        });

        await sendTransactionalEmail({
          userId: user.id,
          to: user.email,
          kind: "nudge",
          ...emailContent,
        });

        await UserModel.updateOne(
          { _id: user._id },
          { $set: { inactivityNudgeSentAt: new Date() } },
        );
        nudgedCount++;
      }
    }

    return nudgedCount;
  } catch (error) {
    console.error("Error processing inactivity nudges:", error);
    return 0;
  }
}
