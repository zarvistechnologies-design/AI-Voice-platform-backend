import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { Request, Response } from "express";

import { env } from "../config/env.js";
import type { AuthenticatedRequest } from "../middleware/auth.js";
import { BillingInvoiceModel } from "../models/BillingInvoice.js";
import { BillingProviderConfigModel } from "../models/BillingProviderConfig.js";
import { BillingSubscriptionModel } from "../models/BillingSubscription.js";
import { CreditWalletModel } from "../models/CreditWallet.js";
import { OrganizationModel } from "../models/Organization.js";
import { RazorpayWebhookEventModel } from "../models/RazorpayWebhookEvent.js";
import { UserModel } from "../models/User.js";
import { activateOrgConcurrencyPack, activateOrgPlanOrCallPack, ensureCreditWallet, recordCreditTopUp } from "../services/billingService.js";
import { findConcurrencyPack, findPurchasablePlan } from "../config/planCatalog.js";
import { sendTransactionalEmail } from "../services/emailService.js";
import { renderTaxInvoiceHtml } from "../services/invoiceTemplate.js";
import { razorpayConfigured, razorpayRequest } from "../services/razorpayService.js";
import {
  settleWhiteLabelPartnerOrder,
  type WhiteLabelPartnerRazorpayOrder,
  type WhiteLabelPartnerRazorpayPayment,
} from "../services/whiteLabelPartnerBillingService.js";
import { WhiteLabelAccountModel } from "../models/WhiteLabelAccount.js";
import { WhiteLabelCustomerInvoiceModel } from "../models/WhiteLabelCustomerInvoice.js";
import { WhiteLabelRechargeOrderModel } from "../models/WhiteLabelRechargeOrder.js";
import {
  reconcileWhiteLabelRechargeDispute,
  reconcileWhiteLabelRechargeRefund,
  settleWhiteLabelRecharge,
} from "../services/whiteLabelRechargeService.js";
import { resolveAccountRazorpayCredentials } from "../services/whiteLabelCustomerBillingService.js";
import {
  markWhiteLabelCustomerPaymentFailed,
  reconcileWhiteLabelCustomerDispute,
  reconcileWhiteLabelCustomerRefund,
  reconcileWhiteLabelCustomerTransfer,
  resolveCredentialsForCustomerOrg,
  settleWhiteLabelCustomerOrder,
  type WhiteLabelCustomerRazorpayOrder,
  type WhiteLabelCustomerRazorpayPayment,
  type WhiteLabelCustomerRazorpayDispute,
  type WhiteLabelCustomerRazorpayRefund,
  type WhiteLabelCustomerRazorpayTransfer,
} from "../services/whiteLabelCustomerBillingService.js";
import { HttpError } from "../utils/httpError.js";
import { rechargePricing } from "../utils/rechargePricing.js";
import { decryptSecret } from "../utils/secretCrypto.js";


type RazorpayOrder = {
  id: string;
  amount: number;
  amount_paid: number;
  currency: string;
  receipt?: string;
  status: "created" | "attempted" | "paid";
  notes?: Record<string, string>;
};

type RazorpayPayment = {
  id: string;
  order_id: string;
  amount: number;
  currency: string;
  status: "created" | "authorized" | "captured" | "refunded" | "failed";
  method?: string;
  email?: string;
  contact?: string;
  notes?: Record<string, string>;
  captured?: boolean;
  created_at?: number;
  amount_refunded?: number;
  refund_status?: "partial" | "full" | null;
};

type RazorpaySubscription = {
  id: string;
  plan_id: string;
  customer_id?: string;
  status: "created" | "authenticated" | "active" | "pending" | "halted" | "cancelled" | "completed" | "expired" | "paused";
  current_start?: number | null;
  current_end?: number | null;
  ended_at?: number | null;
  total_count?: number;
  paid_count?: number;
  remaining_count?: number;
  short_url?: string;
  has_scheduled_changes?: boolean;
  change_scheduled_at?: number | null;
  notes?: Record<string, string>;
};

type RazorpayInvoice = {
  id: string;
  order_id?: string;
  payment_id?: string;
  subscription_id?: string;
  status?: string;
  amount?: number;
  amount_paid?: number;
  amount_due?: number;
  currency?: string;
  short_url?: string;
  issued_at?: number;
  paid_at?: number;
  created_at?: number;
  notes?: Record<string, string>;
};

const ENTERPRISE_MONTHLY_CREDITS = env.razorpayEnterpriseMonthlyUsd;
const INR_PER_USD = Number.isFinite(env.costRates.inrPerUsd) && env.costRates.inrPerUsd > 0
  ? env.costRates.inrPerUsd
  : 96.5;
const ENTERPRISE_MONTHLY_PAISE = Math.round(env.razorpayEnterpriseMonthlyUsd * INR_PER_USD * 100);

function invoiceCustomer(organization: { name: string; billingProfile?: { address?: string; state?: string; postalCode?: string; country?: string; phone?: string; gstin?: string } | null } | null, customerEmail = "") {
  const profile = organization?.billingProfile;
  return {
    customerName: organization?.name ?? "",
    customerEmail,
    customerPhone: profile?.phone ?? "",
    customerGstin: profile?.gstin ?? "",
    customerBillingAddress: [profile?.address, profile?.state, profile?.postalCode, profile?.country].filter(Boolean).join(", ").slice(0, 500),
  };
}

function formatMoney(value: number, currency = "INR") {
  return new Intl.NumberFormat(currency === "INR" ? "en-IN" : "en-US", {
    style: "currency",
    currency,
  }).format(value);
}

function activeOrgId(request: AuthenticatedRequest) {
  if (!request.organization) throw new HttpError(401, "Authentication required.");
  return request.organization.id;
}

function topUpCredits(value: unknown) {
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount < 1 || amount > 10_000) {
    throw new HttpError(400, "Choose a credit amount between $1 and $10,000.");
  }
  return Math.round(amount * 100) / 100;
}

function topUpRupees(value: unknown) {
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount < 1_000 || amount > 1_000_000) {
    throw new HttpError(400, "Choose a recharge amount between ₹1,000 and ₹10,00,000.");
  }
  return Math.round(amount * 100) / 100;
}

function safeEqualHex(provided: string, expected: string) {
  return provided.length === expected.length
    && timingSafeEqual(Buffer.from(provided, "utf8"), Buffer.from(expected, "utf8"));
}

function verifyHmac(payload: string, signature: string, secret: string, errorMessage: string) {
  const expected = createHmac("sha256", secret).update(payload).digest("hex");
  if (!signature || !safeEqualHex(signature, expected)) throw new HttpError(400, errorMessage);
}

async function verifyWebhookSignature(body: string, signature: string, accountIdFromPath?: string) {
  if (accountIdFromPath) {
    const account = await WhiteLabelAccountModel.findById(accountIdFromPath)
      .select("+retailBilling.customKeySecretEncrypted +retailBilling.customWebhookSecretEncrypted");
    if (!account || account.retailBilling?.gatewayMode !== "custom" || !account.retailBilling.customWebhookSecretEncrypted) {
      throw new HttpError(503, "Partner Razorpay webhook is not configured.");
    }
    const secret = decryptSecret(account.retailBilling.customWebhookSecretEncrypted);
    verifyHmac(body, signature, secret, "Invalid partner Razorpay webhook signature.");
    return { accountId: account.id, credentials: resolveAccountRazorpayCredentials(account) };
  }
  if (env.razorpayWebhookSecret) {
    const expected = createHmac("sha256", env.razorpayWebhookSecret).update(body).digest("hex");
    if (signature && safeEqualHex(signature, expected)) return { accountId: "", credentials: undefined };
  }

  try {
    const parsed = JSON.parse(body) as {
      payload?: {
        order?: { entity?: { notes?: Record<string, string> } };
        payment?: { entity?: { notes?: Record<string, string> } };
        subscription?: { entity?: { notes?: Record<string, string> } };
      };
    };
    const notes = parsed.payload?.order?.entity?.notes
      ?? parsed.payload?.payment?.entity?.notes
      ?? parsed.payload?.subscription?.entity?.notes;
    const accountId = notes?.whiteLabelAccountId;
    if (accountId) {
      const account = await WhiteLabelAccountModel.findById(accountId)
        .select("+retailBilling.customWebhookSecretEncrypted");
      if (account?.retailBilling?.customWebhookSecretEncrypted) {
        const customSecret = decryptSecret(account.retailBilling.customWebhookSecretEncrypted);
        const expectedCustom = createHmac("sha256", customSecret).update(body).digest("hex");
        if (signature && safeEqualHex(signature, expectedCustom)) {
          const fullAccount = await WhiteLabelAccountModel.findById(accountId)
            .select("+retailBilling.customKeySecretEncrypted +retailBilling.customWebhookSecretEncrypted")
            .lean();
          if (fullAccount && fullAccount.retailBilling?.gatewayMode === "custom") {
            return { accountId: String(fullAccount._id), credentials: resolveAccountRazorpayCredentials(fullAccount) };
          }
        }
      }
    }
  } catch {
    // ignore parse errors and proceed to throw error below
  }

  throw new HttpError(400, "Invalid Razorpay webhook signature.");
}

function creditsFromNotes(notes?: Record<string, string>) {
  const credits = Number(notes?.credits);
  if (!Number.isFinite(credits) || credits <= 0) throw new HttpError(400, "Razorpay entity has invalid credit metadata.");
  return Math.round(credits * 1_000_000) / 1_000_000;
}

function topUpOrderPricing(order: RazorpayOrder) {
  const credits = creditsFromNotes(order.notes);
  const isInrOrder = order.currency === "INR" && order.notes?.billingCurrency === "INR";
  const exchangeRate = isInrOrder ? Number(order.notes?.inrPerUsd) : 1;
  if (!Number.isFinite(exchangeRate) || exchangeRate <= 0) {
    throw new HttpError(400, "Razorpay recharge has invalid exchange-rate metadata.");
  }
  const pricing = rechargePricing(credits, exchangeRate);
  // Orders opened before GST was introduced must still settle at their original price.
  const hasTaxMetadata = ["subtotalMinor", "taxRateBps", "taxMinor"].some((key) => order.notes?.[key] !== undefined);
  if (!hasTaxMetadata) {
    pricing.taxRateBps = 0;
    pricing.taxMinor = 0;
    pricing.totalMinor = pricing.subtotalMinor;
  }
  if (order.notes?.kind !== "credit_topup" || (!isInrOrder && order.currency !== "USD")
    || order.amount !== pricing.totalMinor
    || (hasTaxMetadata && (
      Number(order.notes?.subtotalMinor) !== pricing.subtotalMinor
      || Number(order.notes?.taxRateBps) !== pricing.taxRateBps
      || Number(order.notes?.taxMinor) !== pricing.taxMinor
    ))) {
    throw new HttpError(400, "Razorpay recharge amount or GST metadata is invalid.");
  }
  return { credits, ...pricing };
}

function subscriptionStatus(status: RazorpaySubscription["status"]) {
  if (status === "created") return "incomplete";
  if (status === "authenticated") return "trialing";
  if (status === "pending" || status === "halted") return "past_due";
  if (status === "cancelled" || status === "completed" || status === "expired") return "cancelled";
  return "active";
}

async function ensureEnterprisePlan() {
  const configKey = `razorpay:plan:enterprise:inr:monthly:${ENTERPRISE_MONTHLY_PAISE}`;
  const configured = await BillingProviderConfigModel.findOne({ key: configKey });
  if (configured?.value) return configured.value;

  const plan = await razorpayRequest<{ id: string }>("/plans", {
    method: "POST",
    body: {
      period: "monthly",
      interval: 1,
      item: {
        name: "Vozon Enterprise Credits",
        amount: ENTERPRISE_MONTHLY_PAISE,
        currency: "INR",
        description: `${formatMoney(ENTERPRISE_MONTHLY_PAISE / 100)} in Vozon voice credits every month`,
      },
      notes: { product: "vozon_enterprise", credits: String(ENTERPRISE_MONTHLY_CREDITS), billingCurrency: "INR", inrPerUsd: String(INR_PER_USD) },
    },
  });
  const saved = await BillingProviderConfigModel.findOneAndUpdate(
    { key: configKey },
    { $setOnInsert: { key: configKey, value: plan.id } },
    { upsert: true, new: true, runValidators: true },
  );
  return saved.value;
}

async function saveSubscription(orgId: string, subscription: RazorpaySubscription) {
  return BillingSubscriptionModel.findOneAndUpdate(
    { orgId },
    {
      provider: "razorpay",
      plan: "enterprise",
      status: subscriptionStatus(subscription.status),
      razorpayPlanId: subscription.plan_id,
      razorpaySubscriptionId: subscription.id,
      razorpayCustomerId: subscription.customer_id ?? "",
      currentPeriodStart: subscription.current_start ? new Date(subscription.current_start * 1000) : undefined,
      currentPeriodEnd: subscription.current_end ? new Date(subscription.current_end * 1000) : undefined,
      cancelAtPeriodEnd: Boolean(subscription.has_scheduled_changes || subscription.change_scheduled_at),
    },
    { upsert: true, new: true, runValidators: true },
  );
}

async function saveInvoice(invoice: RazorpayInvoice, orgId: string, description: string, customerGstin = "") {
  const createdAt = invoice.paid_at ?? invoice.issued_at ?? invoice.created_at;
  const organization = await OrganizationModel.findById(orgId)
    .select("name ownerUserId billingProfile");
  const owner = organization ? await UserModel.findById(organization.ownerUserId).select("email") : null;
  const customer = invoiceCustomer(organization, owner?.email ?? "");
  return BillingInvoiceModel.findOneAndUpdate(
    invoice.payment_id ? { $or: [{ razorpayInvoiceId: invoice.id }, { razorpayPaymentId: invoice.payment_id }] } : { razorpayInvoiceId: invoice.id },
    {
      $setOnInsert: {
        orgId,
        provider: "razorpay",
        razorpayOrderId: invoice.order_id ?? "",
        ...(invoice.payment_id ? { razorpayPaymentId: invoice.payment_id } : {}),
        invoiceNumber: `VZN-${invoice.id.replace(/^inv_/, "").slice(-12).toUpperCase()}`,
        description,
        ...customer,
        customerGstin: customerGstin || customer.customerGstin,
        periodStart: createdAt ? new Date(createdAt * 1000) : new Date(),
        periodEnd: createdAt ? new Date(createdAt * 1000) : new Date(),
      },
      $set: {
        razorpayInvoiceId: invoice.id,
        status: invoice.status ?? "",
        amountDue: invoice.amount_due ?? invoice.amount ?? 0,
        amountPaid: invoice.amount_paid ?? 0,
        currency: (invoice.currency ?? "USD").toLowerCase(),
        hostedInvoiceUrl: invoice.short_url ?? "",
      },
    },
    { upsert: true, new: true, runValidators: true },
  );
}

async function persistOrderPayment(order: RazorpayOrder, payment: RazorpayPayment) {
  const orgId = order.notes?.orgId;
  if (!orgId) throw new HttpError(400, "Razorpay order is missing organization metadata.");
  if (payment.order_id !== order.id || payment.amount !== order.amount || payment.currency !== order.currency) {
    throw new HttpError(400, "Razorpay payment does not match its order.");
  }
  if (payment.status !== "captured" || order.status !== "paid") throw new HttpError(409, "Razorpay payment is not captured yet.");

  const { credits, subtotalMinor, taxRateBps, taxMinor } = topUpOrderPricing(order);
  const organization = await OrganizationModel.findById(orgId)
    .select("name ownerUserId billingProfile");
  const owner = organization ? await UserModel.findById(organization.ownerUserId).select("email") : null;
  const customer = invoiceCustomer(organization, owner?.email ?? "");
  const transaction = await recordCreditTopUp({
    orgId,
    amountCredits: credits,
    paymentProvider: "razorpay",
    razorpayOrderId: order.id,
    razorpayPaymentId: payment.id,
    description: `Razorpay credit top-up: ${formatMoney(order.amount / 100, order.currency)} paid`,
  });
  const paidAt = payment.created_at ? new Date(payment.created_at * 1000) : new Date();
  const invoice = await BillingInvoiceModel.findOneAndUpdate(
    { razorpayPaymentId: payment.id },
    {
      $setOnInsert: {
        orgId,
        provider: "razorpay",
        razorpayOrderId: order.id,
        razorpayPaymentId: payment.id,
        invoiceNumber: `VZN-${payment.id.replace(/^pay_/, "").slice(-12).toUpperCase()}`,
        description: `Vozon wallet credit purchase (${formatMoney(subtotalMinor / 100, order.currency)})`,
        amountDue: order.amount,
        amountPaid: payment.amount,
        subtotalMinor,
        taxRateBps,
        taxMinor,
        ...customer,
        customerGstin: order.notes?.customerGstin || customer.customerGstin,
        currency: payment.currency.toLowerCase(),
        periodStart: paidAt,
        periodEnd: paidAt,
      },
      $set: { status: "paid" },
    },
    { upsert: true, new: true, runValidators: true },
  );
  return { transaction, invoice, credits };
}

async function persistSubscriptionCharge(subscription: RazorpaySubscription, payment: RazorpayPayment, invoice?: RazorpayInvoice) {
  const orgId = subscription.notes?.orgId;
  if (!orgId) throw new HttpError(400, "Razorpay subscription is missing organization metadata.");
  if (payment.status !== "captured") throw new HttpError(409, "Subscription payment is not captured.");
  const credits = creditsFromNotes(subscription.notes);
  const billingCurrency = subscription.notes?.billingCurrency ?? "USD";
  const expectedAmount = Number(subscription.notes?.amountMinor ?? (billingCurrency === "INR" ? ENTERPRISE_MONTHLY_PAISE : Math.round(credits * 100)));
  if (payment.currency !== billingCurrency || payment.amount !== expectedAmount) {
    throw new HttpError(400, "Razorpay subscription payment does not match its billing currency or amount.");
  }
  const transaction = await recordCreditTopUp({
    orgId,
    amountCredits: credits,
    type: "auto_reload",
    category: "auto_reload",
    paymentProvider: "razorpay",
    razorpayOrderId: payment.order_id,
    razorpayPaymentId: payment.id,
    description: `Razorpay Enterprise monthly credits: ${formatMoney(payment.amount / 100, payment.currency)}`,
  });
  await saveSubscription(orgId, subscription);
  if (invoice) await saveInvoice(invoice, orgId, "Vozon Enterprise monthly subscription", subscription.notes?.customerGstin ?? "");
  else {
    const organization = await OrganizationModel.findById(orgId).select("name ownerUserId billingProfile");
    const owner = organization ? await UserModel.findById(organization.ownerUserId).select("email") : null;
    const customer = invoiceCustomer(organization, owner?.email ?? "");
    await BillingInvoiceModel.findOneAndUpdate({ razorpayPaymentId: payment.id }, {
      $setOnInsert: {
        orgId, provider: "razorpay", razorpayPaymentId: payment.id,
        razorpayOrderId: payment.order_id || "",
        invoiceNumber: `VZN-${payment.id.replace(/^pay_/, "").slice(-12).toUpperCase()}`,
        description: "Vozon Enterprise monthly subscription",
        status: "paid", amountDue: payment.amount, amountPaid: payment.amount,
        subtotalMinor: payment.amount, taxRateBps: 0, taxMinor: 0,
        ...customer, customerGstin: subscription.notes?.customerGstin || customer.customerGstin,
        currency: payment.currency.toLowerCase(),
        periodStart: subscription.current_start ? new Date(subscription.current_start * 1000) : new Date(),
        periodEnd: subscription.current_end ? new Date(subscription.current_end * 1000) : new Date(),
      },
    }, { upsert: true, new: true, runValidators: true });
  }
  return { transaction, credits };
}

export async function createRazorpayTopUp(request: AuthenticatedRequest, response: Response) {
  if (!razorpayConfigured()) throw new HttpError(503, "Razorpay credentials are not configured.");
  const orgId = activeOrgId(request);
  const rupees = topUpRupees(request.body.amountInr);
  const credits = Math.round((rupees / INR_PER_USD) * 1_000_000) / 1_000_000;
  const pricing = rechargePricing(credits, INR_PER_USD);
  const organization = await OrganizationModel.findById(orgId).select("billingProfile.gstin");
  const customerGstin = organization?.billingProfile?.gstin ?? "";
  await ensureCreditWallet(orgId);
  const order = await razorpayRequest<RazorpayOrder>("/orders", {
    method: "POST",
    body: {
      amount: pricing.totalMinor,
      currency: "INR",
      receipt: `vzn_${orgId.slice(-8)}_${Date.now().toString(36)}`.slice(0, 40),
      notes: {
        orgId, credits: credits.toFixed(6), kind: "credit_topup",
        billingCurrency: "INR",
        inrPerUsd: String(INR_PER_USD),
        subtotalMinor: String(pricing.subtotalMinor),
        taxRateBps: String(pricing.taxRateBps),
        taxMinor: String(pricing.taxMinor),
        ...(customerGstin ? { customerGstin } : {}),
      },
    },
  });
  response.status(201).json({
    provider: "razorpay",
    kind: "order",
    keyId: env.razorpayKeyId,
    orderId: order.id,
    amount: order.amount,
    currency: order.currency,
    credits,
    ...pricing,
    name: "Vozon.ai",
    description: `${formatMoney(pricing.subtotalMinor / 100)} voice credits + 18% GST (${formatMoney(pricing.taxMinor / 100)})`,
    prefill: { name: request.user?.name ?? "", email: request.user?.email ?? "" },
  });
}

export async function verifyRazorpayPayment(request: AuthenticatedRequest, response: Response) {
  const orgId = activeOrgId(request);
  const orderId = String(request.body.razorpay_order_id ?? "");
  const paymentId = String(request.body.razorpay_payment_id ?? "");
  const signature = String(request.body.razorpay_signature ?? "");
  if (!orderId || !paymentId || !signature) throw new HttpError(400, "Incomplete Razorpay payment response.");
  verifyHmac(`${orderId}|${paymentId}`, signature, env.razorpayKeySecret, "Invalid Razorpay payment signature.");

  const [order, payment] = await Promise.all([
    razorpayRequest<RazorpayOrder>(`/orders/${encodeURIComponent(orderId)}`),
    razorpayRequest<RazorpayPayment>(`/payments/${encodeURIComponent(paymentId)}`),
  ]);
  if (order.notes?.orgId !== orgId) throw new HttpError(403, "This Razorpay order belongs to another organization.");
  const result = await persistOrderPayment(order, payment);
  response.json({ success: true, credits: result.credits, invoiceId: result.invoice.id });
}

async function persistPlanOrderPayment(order: RazorpayOrder, payment: RazorpayPayment) {
  const orgId = order.notes?.orgId;
  const planId = order.notes?.planId;
  if (!orgId || !planId) throw new HttpError(400, "Razorpay order is missing plan metadata.");
  const plan = findPurchasablePlan(planId);
  if (!plan) throw new HttpError(400, "Unknown plan in Razorpay order metadata.");
  if (payment.order_id !== order.id || payment.amount !== order.amount || payment.currency !== order.currency) {
    throw new HttpError(400, "Razorpay payment does not match its order.");
  }
  if (payment.status !== "captured" || order.status !== "paid") {
    throw new HttpError(409, "Razorpay payment is not captured yet.");
  }
  const expectedPricing = rechargePricing(plan.priceInr, 1);
  if (order.currency !== "INR" || order.amount !== expectedPricing.totalMinor) {
    throw new HttpError(400, "Razorpay plan order amount does not match the plan price.");
  }

  const organization = await OrganizationModel.findById(orgId)
    .select("name ownerUserId billingProfile");
  const owner = organization ? await UserModel.findById(organization.ownerUserId).select("email") : null;
  const customer = invoiceCustomer(organization, owner?.email ?? "");
  const activated = await activateOrgPlanOrCallPack({
    orgId,
    planId,
    paymentProvider: "razorpay",
    razorpayOrderId: order.id,
    razorpayPaymentId: payment.id,
    amountPaidMinor: payment.amount,
    currency: payment.currency,
  });
  const paidAt = payment.created_at ? new Date(payment.created_at * 1000) : new Date();
  const invoice = await BillingInvoiceModel.findOneAndUpdate(
    { razorpayPaymentId: payment.id },
    {
      $setOnInsert: {
        orgId,
        provider: "razorpay",
        razorpayOrderId: order.id,
        razorpayPaymentId: payment.id,
        invoiceNumber: `VZN-${payment.id.replace(/^pay_/, "").slice(-12).toUpperCase()}`,
        description: `${plan.name} (${plan.tagline})`,
        amountDue: order.amount,
        amountPaid: payment.amount,
        subtotalMinor: expectedPricing.subtotalMinor,
        taxRateBps: expectedPricing.taxRateBps,
        taxMinor: expectedPricing.taxMinor,
        ...customer,
        customerGstin: order.notes?.customerGstin || customer.customerGstin,
        currency: payment.currency.toLowerCase(),
        periodStart: paidAt,
        periodEnd: new Date(paidAt.getTime() + 30 * 24 * 60 * 60 * 1_000),
      },
      $set: { status: "paid" },
    },
    { upsert: true, new: true, runValidators: true },
  );
  return { ...activated, invoice };
}

async function persistConcurrencyOrderPayment(order: RazorpayOrder, payment: RazorpayPayment) {
  const orgId = order.notes?.orgId;
  const packId = order.notes?.packId;
  if (!orgId || !packId) throw new HttpError(400, "Razorpay order is missing concurrency pack metadata.");
  const pack = findConcurrencyPack(packId);
  if (!pack) throw new HttpError(400, "Unknown concurrency pack in Razorpay order metadata.");
  if (payment.order_id !== order.id || payment.amount !== order.amount || payment.currency !== order.currency) {
    throw new HttpError(400, "Razorpay payment does not match its order.");
  }
  if (payment.status !== "captured" || order.status !== "paid") {
    throw new HttpError(409, "Razorpay payment is not captured yet.");
  }
  const expectedPricing = rechargePricing(pack.priceInr, 1);
  if (order.currency !== "INR" || order.amount !== expectedPricing.totalMinor) {
    throw new HttpError(400, "Razorpay concurrency order amount does not match pack price.");
  }

  const organization = await OrganizationModel.findById(orgId)
    .select("name ownerUserId billingProfile");
  const owner = organization ? await UserModel.findById(organization.ownerUserId).select("email") : null;
  const customer = invoiceCustomer(organization, owner?.email ?? "");
  const activated = await activateOrgConcurrencyPack({
    orgId,
    packId,
    paymentProvider: "razorpay",
    razorpayOrderId: order.id,
    razorpayPaymentId: payment.id,
    amountPaidMinor: payment.amount,
    currency: payment.currency,
  });
  const paidAt = payment.created_at ? new Date(payment.created_at * 1000) : new Date();
  const invoice = await BillingInvoiceModel.findOneAndUpdate(
    { razorpayPaymentId: payment.id },
    {
      $setOnInsert: {
        orgId,
        provider: "razorpay",
        razorpayOrderId: order.id,
        razorpayPaymentId: payment.id,
        invoiceNumber: `VZN-${payment.id.replace(/^pay_/, "").slice(-12).toUpperCase()}`,
        description: `${pack.name} (${pack.tagline})`,
        amountDue: order.amount,
        amountPaid: payment.amount,
        subtotalMinor: expectedPricing.subtotalMinor,
        taxRateBps: expectedPricing.taxRateBps,
        taxMinor: expectedPricing.taxMinor,
        ...customer,
        customerGstin: order.notes?.customerGstin || customer.customerGstin,
        currency: payment.currency.toLowerCase(),
        periodStart: paidAt,
        periodEnd: new Date(paidAt.getTime() + 30 * 24 * 60 * 60 * 1_000),
      },
      $set: { status: "paid" },
    },
    { upsert: true, new: true, runValidators: true },
  );
  return { ...activated, invoice };
}

export async function createConcurrencyOrder(request: AuthenticatedRequest, response: Response) {
  if (!razorpayConfigured()) throw new HttpError(503, "Razorpay credentials are not configured.");
  const orgId = activeOrgId(request);
  const packId = String(request.body.packId ?? "").trim();
  const pack = findConcurrencyPack(packId);
  if (!pack) throw new HttpError(400, "Choose a valid concurrency pack.");
  const pricing = rechargePricing(pack.priceInr, 1);
  const organization = await OrganizationModel.findById(orgId).select("billingProfile.gstin");
  const customerGstin = organization?.billingProfile?.gstin ?? "";
  await ensureCreditWallet(orgId);
  const order = await razorpayRequest<RazorpayOrder>("/orders", {
    method: "POST",
    body: {
      amount: pricing.totalMinor,
      currency: "INR",
      receipt: `cnc_${orgId.slice(-8)}_${Date.now().toString(36)}`.slice(0, 40),
      notes: {
        orgId,
        packId: pack.id,
        slots: String(pack.slots),
        kind: "concurrency_purchase",
        billingCurrency: "INR",
        subtotalMinor: String(pricing.subtotalMinor),
        taxRateBps: String(pricing.taxRateBps),
        taxMinor: String(pricing.taxMinor),
        ...(customerGstin ? { customerGstin } : {}),
      },
    },
  });
  response.status(201).json({
    provider: "razorpay",
    kind: "order",
    keyId: env.razorpayKeyId,
    orderId: order.id,
    amount: order.amount,
    currency: order.currency,
    packId: pack.id,
    packName: pack.name,
    slots: pack.slots,
    ...pricing,
    name: "Vozon.ai",
    description: `${pack.name} — +${pack.slots} Parallel Call Slots (+ 18% GST)`,
    prefill: { name: request.user?.name ?? "", email: request.user?.email ?? "" },
  });
}

export async function verifyConcurrencyPayment(request: AuthenticatedRequest, response: Response) {
  const orgId = activeOrgId(request);
  const orderId = String(request.body.razorpay_order_id ?? "");
  const paymentId = String(request.body.razorpay_payment_id ?? "");
  const signature = String(request.body.razorpay_signature ?? "");
  if (!orderId || !paymentId || !signature) throw new HttpError(400, "Incomplete Razorpay payment response.");
  verifyHmac(`${orderId}|${paymentId}`, signature, env.razorpayKeySecret, "Invalid Razorpay payment signature.");

  const [order, payment] = await Promise.all([
    razorpayRequest<RazorpayOrder>(`/orders/${encodeURIComponent(orderId)}`),
    razorpayRequest<RazorpayPayment>(`/payments/${encodeURIComponent(paymentId)}`),
  ]);
  if (order.notes?.orgId !== orgId) throw new HttpError(403, "This Razorpay order belongs to another organization.");
  const result = await persistConcurrencyOrderPayment(order, payment);
  response.json({
    success: true,
    packId: result.pack.id,
    slotsAdded: result.pack.slots,
    concurrentCallLimit: result.subscription?.concurrentCallLimit ?? result.pack.slots,
    invoiceId: result.invoice.id,
  });
}

export async function createPlanOrder(request: AuthenticatedRequest, response: Response) {
  if (!razorpayConfigured()) throw new HttpError(503, "Razorpay credentials are not configured.");
  const orgId = activeOrgId(request);
  const planId = String(request.body.planId ?? "").trim();
  const plan = findPurchasablePlan(planId);
  if (!plan) throw new HttpError(400, "Choose a valid calling or WhatsApp plan.");
  const pricing = rechargePricing(plan.priceInr, 1);
  const organization = await OrganizationModel.findById(orgId).select("billingProfile.gstin");
  const customerGstin = organization?.billingProfile?.gstin ?? "";
  await ensureCreditWallet(orgId);
  const order = await razorpayRequest<RazorpayOrder>("/orders", {
    method: "POST",
    body: {
      amount: pricing.totalMinor,
      currency: "INR",
      receipt: `pln_${orgId.slice(-8)}_${Date.now().toString(36)}`.slice(0, 40),
      notes: {
        orgId,
        planId: plan.id,
        planKind: plan.kind,
        kind: "plan_purchase",
        billingCurrency: "INR",
        subtotalMinor: String(pricing.subtotalMinor),
        taxRateBps: String(pricing.taxRateBps),
        taxMinor: String(pricing.taxMinor),
        ...(customerGstin ? { customerGstin } : {}),
      },
    },
  });
  response.status(201).json({
    provider: "razorpay",
    kind: "order",
    keyId: env.razorpayKeyId,
    orderId: order.id,
    amount: order.amount,
    currency: order.currency,
    planId: plan.id,
    planName: plan.name,
    ...pricing,
    name: "Vozon.ai",
    description: `${plan.name} (${formatMoney(pricing.subtotalMinor / 100)} + 18% GST)`,
    prefill: { name: request.user?.name ?? "", email: request.user?.email ?? "" },
  });
}

export async function verifyPlanPayment(request: AuthenticatedRequest, response: Response) {
  const orgId = activeOrgId(request);
  const orderId = String(request.body.razorpay_order_id ?? "");
  const paymentId = String(request.body.razorpay_payment_id ?? "");
  const signature = String(request.body.razorpay_signature ?? "");
  if (!orderId || !paymentId || !signature) throw new HttpError(400, "Incomplete Razorpay payment response.");
  verifyHmac(`${orderId}|${paymentId}`, signature, env.razorpayKeySecret, "Invalid Razorpay payment signature.");

  const [order, payment] = await Promise.all([
    razorpayRequest<RazorpayOrder>(`/orders/${encodeURIComponent(orderId)}`),
    razorpayRequest<RazorpayPayment>(`/payments/${encodeURIComponent(paymentId)}`),
  ]);
  if (order.notes?.orgId !== orgId) throw new HttpError(403, "This Razorpay order belongs to another organization.");
  const result = await persistPlanOrderPayment(order, payment);
  response.json({
    success: true,
    planId: result.plan.id,
    remainingCalls: result.wallet?.remainingCalls ?? 0,
    invoiceId: result.invoice.id,
  });
}

export async function createEnterpriseSubscription(request: AuthenticatedRequest, response: Response) {
  const orgId = activeOrgId(request);
  const existing = await BillingSubscriptionModel.findOne({
    orgId,
    provider: "razorpay",
    status: { $in: ["active", "trialing", "incomplete", "past_due"] },
    razorpaySubscriptionId: { $ne: "" },
  });
  if (existing) throw new HttpError(409, "A Razorpay subscription already exists for this organization.");

  const organization = await OrganizationModel.findById(orgId).select("billingProfile.gstin");
  const customerGstin = organization?.billingProfile?.gstin ?? "";
  const planId = await ensureEnterprisePlan();
  const subscription = await razorpayRequest<RazorpaySubscription>("/subscriptions", {
    method: "POST",
    body: {
      plan_id: planId,
      total_count: 120,
      quantity: 1,
      customer_notify: true,
      notes: {
        orgId,
        credits: String(ENTERPRISE_MONTHLY_CREDITS),
        kind: "enterprise_monthly",
        billingCurrency: "INR",
        inrPerUsd: String(INR_PER_USD),
        amountMinor: String(ENTERPRISE_MONTHLY_PAISE),
        ...(customerGstin ? { customerGstin } : {}),
      },
    },
  });
  await saveSubscription(orgId, subscription);
  response.status(201).json({
    provider: "razorpay",
    kind: "subscription",
    keyId: env.razorpayKeyId,
    subscriptionId: subscription.id,
    amount: ENTERPRISE_MONTHLY_PAISE,
    currency: "INR",
    name: "Vozon.ai",
    description: `${formatMoney(ENTERPRISE_MONTHLY_PAISE / 100)} monthly Enterprise voice credits`,
    prefill: { name: request.user?.name ?? "", email: request.user?.email ?? "" },
  });
}

export async function verifyEnterpriseSubscription(request: AuthenticatedRequest, response: Response) {
  const orgId = activeOrgId(request);
  const subscriptionId = String(request.body.razorpay_subscription_id ?? "");
  const paymentId = String(request.body.razorpay_payment_id ?? "");
  const signature = String(request.body.razorpay_signature ?? "");
  if (!subscriptionId || !paymentId || !signature) throw new HttpError(400, "Incomplete Razorpay subscription response.");
  verifyHmac(`${paymentId}|${subscriptionId}`, signature, env.razorpayKeySecret, "Invalid Razorpay subscription signature.");

  const [subscription, payment] = await Promise.all([
    razorpayRequest<RazorpaySubscription>(`/subscriptions/${encodeURIComponent(subscriptionId)}`),
    razorpayRequest<RazorpayPayment>(`/payments/${encodeURIComponent(paymentId)}`),
  ]);
  if (subscription.notes?.orgId !== orgId) throw new HttpError(403, "This subscription belongs to another organization.");
  await saveSubscription(orgId, subscription);
  if (payment.status === "captured") await persistSubscriptionCharge(subscription, payment);
  response.json({ success: true, status: subscriptionStatus(subscription.status) });
}

export async function cancelEnterpriseSubscription(request: AuthenticatedRequest, response: Response) {
  const orgId = activeOrgId(request);
  const local = await BillingSubscriptionModel.findOne({ orgId, provider: "razorpay", razorpaySubscriptionId: { $ne: "" } });
  if (!local?.razorpaySubscriptionId) throw new HttpError(404, "No Razorpay subscription exists.");
  const subscription = await razorpayRequest<RazorpaySubscription>(
    `/subscriptions/${encodeURIComponent(local.razorpaySubscriptionId)}/cancel`,
    { method: "POST", body: { cancel_at_cycle_end: request.body.immediate !== true } },
  );
  await saveSubscription(orgId, subscription);
  response.json({ subscription });
}

export async function listRazorpayInvoices(request: AuthenticatedRequest, response: Response) {
  const invoices = await BillingInvoiceModel.find({ orgId: activeOrgId(request) }).sort({ createdAt: -1 }).limit(50);
  response.json({ invoices });
}

export async function downloadBillingInvoice(request: AuthenticatedRequest, response: Response) {
  return renderBillingInvoiceForOrganization(request.params.invoiceId, activeOrgId(request), response);
}

export async function renderBillingInvoiceForOrganization(invoiceId: string, orgId: string, response: Response) {
  const invoice = await BillingInvoiceModel.findOne({ _id: invoiceId, orgId });
  if (!invoice) throw new HttpError(404, "Invoice not found.");
  const organization = await OrganizationModel.findById(invoice.orgId).select("name ownerUserId billingProfile.gstin billingProfile.address");
  const owner = organization ? await UserModel.findById(organization.ownerUserId).select("name email") : null;
  const invoiceCurrency = invoice.currency.toUpperCase();
  const createdAt = (invoice.get("createdAt") as Date | undefined) ?? new Date();
  const totalMinor = invoice.amountPaid || invoice.amountDue;
  const subtotalMinor = invoice.subtotalMinor ?? Math.max(0, totalMinor - (invoice.taxMinor ?? 0));
  const customerGstin = invoice.customerGstin || organization?.billingProfile?.gstin || "";
  const customerBillingAddress = invoice.customerBillingAddress || invoiceCustomer(organization).customerBillingAddress;
  response.setHeader("Content-Type", "text/html; charset=utf-8");
  response.setHeader("Content-Disposition", `inline; filename="${(invoice.invoiceNumber || invoice.id).replace(/[^a-zA-Z0-9._-]/g, "-")}.html"`);
  response.send(renderTaxInvoiceHtml({
    logoUrl: env.invoiceLogoUrl,
    invoiceNumber: invoice.invoiceNumber || invoice.id,
    invoiceDate: createdAt,
    status: invoice.status.toUpperCase(),
    supplier: {
      name: env.invoiceBusinessName,
      address: env.invoiceBusinessAddress,
      gstin: env.invoiceGstin,
      email: env.supportInbox,
      phone: env.invoicePhone,
    },
    payTo: {
      accountName: env.invoiceAccountName,
      accountNumber: env.invoiceAccountNumber,
      bank: env.invoiceBankName,
      ifsc: env.invoiceIfsc,
      micr: env.invoiceMicr,
      branch: env.invoiceBankBranch,
    },
    customer: {
      name: invoice.customerName || organization?.name || owner?.name || "Customer",
      email: invoice.customerEmail || owner?.email || "",
      ...(invoice.customerPhone ? { phone: invoice.customerPhone } : {}),
      ...(customerBillingAddress ? { billingAddress: customerBillingAddress } : {}),
      ...(customerGstin ? { gstin: customerGstin } : {}),
    },
    serviceDescription: "AI Voice Agent Software Service",
    sac: env.invoiceSac,
    subtotalMinor,
    taxRateBps: invoice.taxRateBps ?? 0,
    taxMinor: invoice.taxMinor ?? 0,
    totalMinor,
    currency: invoiceCurrency,
    paymentProvider: invoice.provider === "razorpay" ? "Razorpay" : "Internal",
    paymentId: invoice.razorpayPaymentId ?? "",
    orderId: invoice.razorpayOrderId ?? "",
  }));
}

async function resolveSubscription(eventSubscription?: RazorpaySubscription, payment?: RazorpayPayment) {
  if (eventSubscription) return eventSubscription;
  const subscriptionId = payment?.notes?.subscription_id;
  return subscriptionId
    ? razorpayRequest<RazorpaySubscription>(`/subscriptions/${encodeURIComponent(subscriptionId)}`)
    : null;
}

async function notifyFailedSubscriptionPayment(subscription: RazorpaySubscription | null, payment: RazorpayPayment) {
  if (!subscription) return;
  const orgId = subscription.notes?.orgId;
  if (!orgId) return;
  const organization = await OrganizationModel.findById(orgId).select("name ownerUserId");
  if (!organization) return;
  const owner = await UserModel.findById(organization.ownerUserId).select("name email");
  if (!owner?.email) return;
  const amount = new Intl.NumberFormat("en-US", { style: "currency", currency: payment.currency || "USD" }).format(payment.amount / 100);
  await sendTransactionalEmail({
    userId: owner.id,
    to: owner.email,
    kind: "billing",
    subject: "Action required: Vozon Autopay failed",
    text: `Hi ${owner.name},\n\nYour ${amount} Vozon monthly Autopay could not be completed. Razorpay will retry automatically. Please ensure your card is active and has sufficient funds.\n\nSubscription: ${subscription.id}\nPayment: ${payment.id}\n\nIf the payment continues to fail, contact ${env.supportInbox}.`,
  });
}

export async function receiveRazorpayWebhook(request: Request, response: Response) {
  const body = Buffer.isBuffer(request.body) ? request.body.toString("utf8") : String(request.body);
  const verifiedGateway = await verifyWebhookSignature(body, String(request.headers["x-razorpay-signature"] ?? ""), request.params.accountId);
  const event = JSON.parse(body) as {
    event?: string;
    payload?: {
      payment?: { entity?: RazorpayPayment };
      order?: { entity?: RazorpayOrder };
      subscription?: { entity?: RazorpaySubscription };
      invoice?: { entity?: RazorpayInvoice };
      transfer?: { entity?: WhiteLabelCustomerRazorpayTransfer };
      refund?: { entity?: WhiteLabelCustomerRazorpayRefund };
      dispute?: { entity?: WhiteLabelCustomerRazorpayDispute };
    };
  };
  const payment = event.payload?.payment?.entity;
  const order = event.payload?.order?.entity;
  const subscription = event.payload?.subscription?.entity;
  const invoice = event.payload?.invoice?.entity;
  const transfer = event.payload?.transfer?.entity;
  const refund = event.payload?.refund?.entity;
  const dispute = event.payload?.dispute?.entity;
  const digest = createHash("sha256").update(body).digest("hex");
  let webhookLog;
  try {
    webhookLog = await RazorpayWebhookEventModel.create({ digest, event: event.event || "unknown" });
  } catch (error) {
    const existing = await RazorpayWebhookEventModel.findOne({ digest });
    if (!existing) throw error;
    if (existing.status === "processed") {
      response.status(204).end();
      return;
    }
    if (existing.status === "processing" && existing.updatedAt.getTime() > Date.now() - 5 * 60_000) {
      response.status(204).end();
      return;
    }
    webhookLog = await RazorpayWebhookEventModel.findByIdAndUpdate(
      existing._id,
      { $set: { status: "processing", errorMessage: "" }, $inc: { attempts: 1 } },
      { new: true },
    );
  }

  try {

  if (verifiedGateway.accountId) {
    if ((event.event === "order.paid" || event.event === "payment.captured") && payment?.order_id) {
      const [verifiedOrder, verifiedPayment] = await Promise.all([
        razorpayRequest<RazorpayOrder>(`/orders/${encodeURIComponent(payment.order_id)}`, { credentials: verifiedGateway.credentials }),
        razorpayRequest<RazorpayPayment>(`/payments/${encodeURIComponent(payment.id)}`, { credentials: verifiedGateway.credentials }),
      ]);
      if (verifiedOrder.notes?.whiteLabelAccountId !== verifiedGateway.accountId) {
        throw new HttpError(403, "Webhook order belongs to another partner.");
      }
      if (verifiedOrder.notes?.kind === "white_label_recharge") {
        await settleWhiteLabelRecharge(verifiedOrder, verifiedPayment);
      } else if (verifiedOrder.notes?.kind === "white_label_customer_invoice") {
        await settleWhiteLabelCustomerOrder(verifiedOrder, verifiedPayment);
      }
    } else if (event.event === "refund.processed" && refund?.payment_id) {
      const [matchingInvoice, matchingRecharge] = await Promise.all([
        WhiteLabelCustomerInvoiceModel.findOne({
          razorpayPaymentId: refund.payment_id,
          accountId: verifiedGateway.accountId,
        }).select("_id").lean(),
        WhiteLabelRechargeOrderModel.findOne({
          razorpayPaymentId: refund.payment_id,
          accountId: verifiedGateway.accountId,
        }).select("_id").lean(),
      ]);
      if (matchingInvoice) {
        await reconcileWhiteLabelCustomerRefund(
          refund,
          payment ? payment as WhiteLabelCustomerRazorpayPayment : null,
        );
      }
      if (matchingRecharge) {
        await reconcileWhiteLabelRechargeRefund(
          refund,
          payment ? payment as WhiteLabelCustomerRazorpayPayment : null,
          verifiedGateway.accountId,
        );
      }
    } else if (event.event?.startsWith("payment.dispute.") && dispute?.payment_id) {
      const disputeStatus = event.event.slice("payment.dispute.".length);
      if (["created", "under_review", "action_required", "won", "lost", "closed"].includes(disputeStatus)) {
        const typedStatus = disputeStatus as "created" | "under_review" | "action_required" | "won" | "lost" | "closed";
        const [matchingInvoice, matchingRecharge] = await Promise.all([
          WhiteLabelCustomerInvoiceModel.findOne({
            razorpayPaymentId: dispute.payment_id,
            accountId: verifiedGateway.accountId,
          }).select("_id").lean(),
          WhiteLabelRechargeOrderModel.findOne({
            razorpayPaymentId: dispute.payment_id,
            accountId: verifiedGateway.accountId,
          }).select("_id").lean(),
        ]);
        if (matchingInvoice) {
          await reconcileWhiteLabelCustomerDispute(dispute, typedStatus);
        }
        if (matchingRecharge) {
          await reconcileWhiteLabelRechargeDispute(dispute, typedStatus, verifiedGateway.accountId);
        }
      }
    } else if (event.event === "payment.failed" && payment?.order_id) {
      const matchingInvoice = await WhiteLabelCustomerInvoiceModel.findOne({
        razorpayOrderId: payment.order_id,
        accountId: verifiedGateway.accountId,
      }).select("_id").lean();
      if (matchingInvoice) {
        await markWhiteLabelCustomerPaymentFailed(
          payment.order_id,
          payment.id,
          `Razorpay payment ${payment.id} failed.`,
        );
      }
    }
    await RazorpayWebhookEventModel.updateOne(
      { _id: webhookLog?._id },
      { $set: { status: "processed", processedAt: new Date(), errorMessage: "" } },
    );
    response.status(204).end();
    return;
  }

  if ((event.event === "order.paid" || event.event === "payment.captured") && payment) {
    let orderCredentials;
    const customerOrgId = payment.notes?.orgId;
    if (customerOrgId && (payment.notes?.kind === "white_label_customer_invoice" || payment.notes?.kind === "white_label_recharge")) {
      orderCredentials = await resolveCredentialsForCustomerOrg(customerOrgId).catch(() => undefined);
    }
    const resolvedOrder = order ?? await razorpayRequest<RazorpayOrder>(`/orders/${encodeURIComponent(payment.order_id)}`, {
      credentials: orderCredentials,
    });
    if (resolvedOrder.notes?.kind === "credit_topup") await persistOrderPayment(resolvedOrder, payment);
    if (resolvedOrder.notes?.kind === "plan_purchase") await persistPlanOrderPayment(resolvedOrder, payment);
    if (resolvedOrder.notes?.kind === "concurrency_purchase") await persistConcurrencyOrderPayment(resolvedOrder, payment);
    if (resolvedOrder.notes?.kind === "white_label_partner_invoice") {
      await settleWhiteLabelPartnerOrder(
        resolvedOrder as WhiteLabelPartnerRazorpayOrder,
        payment as WhiteLabelPartnerRazorpayPayment,
      );
    }
    if (resolvedOrder.notes?.kind === "white_label_customer_invoice") {
      await settleWhiteLabelCustomerOrder(
        resolvedOrder as WhiteLabelCustomerRazorpayOrder,
        payment as WhiteLabelCustomerRazorpayPayment,
      );
    }
    if (resolvedOrder.notes?.kind === "white_label_recharge") {
      await settleWhiteLabelRecharge(resolvedOrder, payment);
    }
  }

  if (event.event?.startsWith("transfer.") && transfer) {
    await reconcileWhiteLabelCustomerTransfer(transfer);
  }

  if (event.event === "refund.processed" && refund) {
    await reconcileWhiteLabelCustomerRefund(
      refund,
      payment ? payment as WhiteLabelCustomerRazorpayPayment : null,
    );
    await reconcileWhiteLabelRechargeRefund(
      refund,
      payment ? payment as WhiteLabelCustomerRazorpayPayment : null,
    );
  }

  if (event.event?.startsWith("payment.dispute.") && dispute) {
    const disputeStatus = event.event.slice("payment.dispute.".length);
    if (["created", "under_review", "action_required", "won", "lost", "closed"].includes(disputeStatus)) {
      const typedStatus = disputeStatus as "created" | "under_review" | "action_required" | "won" | "lost" | "closed";
      await reconcileWhiteLabelCustomerDispute(dispute, typedStatus);
      await reconcileWhiteLabelRechargeDispute(dispute, typedStatus);
    }
  }

  if (event.event === "subscription.charged" && subscription && payment) {
    await persistSubscriptionCharge(subscription, payment, invoice);
  } else if (event.event?.startsWith("subscription.") && subscription) {
    const orgId = subscription.notes?.orgId;
    if (orgId) await saveSubscription(orgId, subscription);
  }

  if (event.event?.startsWith("invoice.") && invoice) {
    const local = invoice.subscription_id
      ? await BillingSubscriptionModel.findOne({ razorpaySubscriptionId: invoice.subscription_id })
      : null;
    const orgId = invoice.notes?.orgId ?? local?.orgId?.toString();
    if (orgId) await saveInvoice(invoice, orgId, "Vozon Enterprise monthly subscription", invoice.notes?.customerGstin ?? "");
  }

  if (event.event === "payment.failed" && payment) {
    const failedSubscription = await resolveSubscription(subscription, payment);
    const localSubscription = failedSubscription
      ? await BillingSubscriptionModel.findOne({ razorpaySubscriptionId: failedSubscription.id })
      : null;
    const orgId = payment.notes?.orgId ?? failedSubscription?.notes?.orgId ?? localSubscription?.orgId?.toString();
    if (orgId) {
      await CreditWalletModel.updateOne(
        { orgId },
        { $set: { lastPaymentStatus: "failed", lastCheckedAt: new Date() } },
      );
    }
    if (failedSubscription) {
      void notifyFailedSubscriptionPayment(failedSubscription, payment).catch(() => undefined);
    }
    if (payment.order_id) {
      await markWhiteLabelCustomerPaymentFailed(
        payment.order_id,
        payment.id,
        `Razorpay payment ${payment.id} failed.`,
      );
    }
  }
  await RazorpayWebhookEventModel.updateOne(
    { _id: webhookLog?._id },
    { $set: { status: "processed", processedAt: new Date(), errorMessage: "" } },
  );
  response.status(204).end();
  } catch (error) {
    await RazorpayWebhookEventModel.updateOne(
      { _id: webhookLog?._id },
      { $set: { status: "failed", errorMessage: error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500) } },
    );
    throw error;
  }
}

export const razorpayBillingTestHelpers = {
  topUpCredits,
  topUpRupees,
  topUpOrderPricing,
  persistOrderPayment,
  subscriptionStatus,
  verifyHmac,
  enterpriseMonthlyCredits: ENTERPRISE_MONTHLY_CREDITS,
  enterpriseMonthlyPaise: ENTERPRISE_MONTHLY_PAISE,
};
