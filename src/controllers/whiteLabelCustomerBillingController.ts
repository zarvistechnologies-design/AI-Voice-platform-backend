import { createHmac, timingSafeEqual } from "node:crypto";
import type { Response } from "express";
import { isValidObjectId } from "mongoose";

import { env } from "../config/env.js";
import type { AuthenticatedRequest } from "../middleware/auth.js";
import { OrganizationModel } from "../models/Organization.js";
import { UserModel } from "../models/User.js";
import { WhiteLabelBrandModel } from "../models/WhiteLabelBrand.js";
import { WhiteLabelCustomerInvoiceModel } from "../models/WhiteLabelCustomerInvoice.js";
import { WhiteLabelSubscriptionModel } from "../models/WhiteLabelSubscription.js";
import { WhiteLabelRechargeOrderModel } from "../models/WhiteLabelRechargeOrder.js";
import { WhiteLabelAccountModel } from "../models/WhiteLabelAccount.js";
import { WhiteLabelPlanModel } from "../models/WhiteLabelPlan.js";
import { PlatformAuditLogModel } from "../models/PlatformAuditLog.js";
import { razorpayConfigured, razorpayRequest } from "../services/razorpayService.js";
import { recordCreditTopUp } from "../services/billingService.js";
import { publicPlanSnapshot } from "../services/whiteLabelService.js";
import type { WhiteLabelModelAccess } from "../services/whiteLabelModelAccessService.js";
import {
  calculateWhiteLabelCustomerInvoice,
  effectiveCustomerBillingMode,
  razorpayOrderForWhiteLabelCustomer,
  resolveCredentialsForCustomerOrg,
  settleWhiteLabelCustomerOrder,
  whiteLabelCustomerBillingSummary,
  type WhiteLabelCustomerRazorpayOrder,
  type WhiteLabelCustomerRazorpayPayment,
} from "../services/whiteLabelCustomerBillingService.js";
import { HttpError } from "../utils/httpError.js";
import { createWhiteLabelRecharge, verifyWhiteLabelRecharge } from "../services/whiteLabelRechargeService.js";

async function assertCustomerRetailMode(orgId: string) {
  const subscription = await WhiteLabelSubscriptionModel.findOne({ orgId })
    .select("accountId billingMode")
    .lean();
  const account = subscription
    ? await WhiteLabelAccountModel.findById(subscription.accountId)
      .select("retailBilling.enabled retailBilling.gatewayMode rechargePackages.active")
      .lean()
    : null;
  if (!subscription || !account || effectiveCustomerBillingMode(account, subscription) !== "retail") {
    throw new HttpError(409, "Retail invoice checkout is not enabled for this workspace.");
  }
}

function activeWhiteLabelOrgId(request: AuthenticatedRequest) {
  if (!request.organization?.whiteLabelAccountId) {
    throw new HttpError(403, "This organization is not a white-label customer.");
  }
  return request.organization.id;
}

function verifyCheckoutSignatureWithSecret(orderId: string, paymentId: string, signature: string, secret: string) {
  const expected = createHmac("sha256", secret)
    .update(`${orderId}|${paymentId}`)
    .digest("hex");
  const valid = signature.length === expected.length
    && timingSafeEqual(Buffer.from(signature, "utf8"), Buffer.from(expected, "utf8"));
  if (!valid) throw new HttpError(400, "Invalid Razorpay payment signature.");
}

export async function getWhiteLabelCustomerBilling(request: AuthenticatedRequest, response: Response) {
  const orgId = activeWhiteLabelOrgId(request);
  await assertCustomerRetailMode(orgId);
  const credentials = await resolveCredentialsForCustomerOrg(orgId);
  const result = await whiteLabelCustomerBillingSummary(orgId);
  response.json({
    billingModel: "white_label_customer_checkout",
    paymentReadiness: {
      ready: Boolean(credentials.keyId && credentials.keySecret),
      provider: "razorpay",
      mode: credentials.isCustom ? "custom_partner" : "platform",
      reason: credentials.keyId && credentials.keySecret
        ? ""
        : "Razorpay credentials are not configured.",
    },
    currentInvoice: result.invoice,
    invoices: result.invoices,
  });
}

export async function createWhiteLabelCustomerCheckout(request: AuthenticatedRequest, response: Response) {
  const orgId = activeWhiteLabelOrgId(request);
  const { account, invoice, order, credentials } = await razorpayOrderForWhiteLabelCustomer(orgId);
  if (!order) {
    response.json({ settled: true, invoice });
    return;
  }
  const brand = await WhiteLabelBrandModel.findById(invoice.brandId).select("branding.productName").lean();
  response.status(201).json({
    settled: false,
    provider: "razorpay",
    kind: "order",
    keyId: credentials.keyId,
    orderId: order.id,
    amount: order.amount,
    currency: invoice.currency,
    name: brand?.branding?.productName ?? account.name,
    description: `Invoice ${invoice.invoiceNumber}`,
    prefill: { name: request.user?.name ?? "", email: request.user?.email ?? "" },
    displayMode: "all",
    invoice,
  });
}

export async function verifyWhiteLabelCustomerCheckout(request: AuthenticatedRequest, response: Response) {
  const orgId = activeWhiteLabelOrgId(request);
  await assertCustomerRetailMode(orgId);
  const orderId = String(request.body.razorpay_order_id ?? "");
  const paymentId = String(request.body.razorpay_payment_id ?? "");
  const signature = String(request.body.razorpay_signature ?? "");
  if (!orderId || !paymentId || !signature) throw new HttpError(400, "Incomplete Razorpay payment response.");
  const credentials = await resolveCredentialsForCustomerOrg(orgId);
  verifyCheckoutSignatureWithSecret(orderId, paymentId, signature, credentials.keySecret);
  const [order, payment] = await Promise.all([
    razorpayRequest<WhiteLabelCustomerRazorpayOrder>(`/orders/${encodeURIComponent(orderId)}`, { credentials }),
    razorpayRequest<WhiteLabelCustomerRazorpayPayment>(`/payments/${encodeURIComponent(paymentId)}`, { credentials }),
  ]);
  if (order.notes?.orgId !== orgId) throw new HttpError(403, "This Razorpay order belongs to another organization.");
  const invoice = await settleWhiteLabelCustomerOrder(order, payment);
  response.json({ success: true, invoice });
}

export async function createWhiteLabelRechargeCheckout(request: AuthenticatedRequest, response: Response) {
  const orgId = activeWhiteLabelOrgId(request);
  const { recharge, order, credentials, account } = await createWhiteLabelRecharge(orgId, String(request.body.packageId ?? ""));
  const brand = request.organization?.whiteLabelBrandId
    ? await WhiteLabelBrandModel.findById(request.organization.whiteLabelBrandId).select("branding.productName").lean()
    : null;
  response.status(201).json({
    provider: "razorpay", kind: "order", keyId: credentials.keyId,
    orderId: order.id, amount: order.amount, currency: recharge.currency,
    credits: recharge.credits, name: brand?.branding?.productName ?? account.name,
    description: `${recharge.packageName}: ${recharge.credits} credits`,
    prefill: { name: request.user?.name ?? "", email: request.user?.email ?? "" },
    displayMode: "all",
  });
}

export async function verifyWhiteLabelRechargeCheckout(request: AuthenticatedRequest, response: Response) {
  const orgId = activeWhiteLabelOrgId(request);
  const orderId = String(request.body.razorpay_order_id ?? "");
  const paymentId = String(request.body.razorpay_payment_id ?? "");
  const signature = String(request.body.razorpay_signature ?? "");
  if (!orderId || !paymentId || !signature) throw new HttpError(400, "Incomplete Razorpay payment response.");
  const recharge = await verifyWhiteLabelRecharge(orgId, orderId, paymentId, signature);
  response.json({ success: true, credits: recharge.credits, rechargeId: recharge.id });
}

function nextCycleEnd(start: Date, interval: string) {
  const end = new Date(start);
  if (interval === "year") end.setUTCFullYear(end.getUTCFullYear() + 1);
  else end.setUTCMonth(end.getUTCMonth() + 1);
  return end;
}

async function applyWhiteLabelPlanSwitch(input: {
  orgId: string;
  targetPlanId: string;
  paymentProvider: "razorpay" | "internal";
  idempotencyKey: string;
  paidAt: Date;
  razorpayOrderId?: string;
  razorpayPaymentId?: string;
}) {
  const subscription = await WhiteLabelSubscriptionModel.findOne({ orgId: input.orgId });
  if (!subscription) throw new HttpError(404, "Customer subscription not found.");
  const account = await WhiteLabelAccountModel.findById(subscription.accountId).lean();
  if (!account) throw new HttpError(404, "White-label partner account not found.");
  const targetPlan = await WhiteLabelPlanModel.findOne({
    _id: input.targetPlanId,
    accountId: subscription.accountId,
    status: "published",
  });
  if (!targetPlan) throw new HttpError(404, "Selected plan is no longer available.");

  const snapshots = publicPlanSnapshot(targetPlan, account.modelAccess as WhiteLabelModelAccess | undefined);
  const price = snapshots.price as Record<string, unknown>;
  const allowances = snapshots.allowances as Record<string, unknown>;
  const beforePlanId = String(subscription.planId);

  subscription.planId = targetPlan._id;
  subscription.planKey = targetPlan.key;
  subscription.planNameSnapshot = targetPlan.name;
  subscription.planVersion = targetPlan.version;
  subscription.status = "active";
  subscription.priceSnapshot = snapshots.price;
  subscription.usagePricingSnapshot = snapshots.usagePricing;
  subscription.allowancesSnapshot = snapshots.allowances;
  subscription.limitsSnapshot = snapshots.limits;
  subscription.featuresSnapshot = snapshots.features;
  subscription.modelAccessSnapshot = snapshots.modelAccess;
  subscription.currentPeriodStart = input.paidAt;
  subscription.currentPeriodEnd = nextCycleEnd(input.paidAt, String(price.interval ?? "month"));
  subscription.lastPaymentAt = input.paidAt;
  subscription.cancelAtPeriodEnd = false;
  subscription.trialEndsAt = undefined;
  subscription.pastDueAt = undefined;
  subscription.graceEndsAt = undefined;
  subscription.billingSuspendedAt = undefined;
  await subscription.save();

  const includedCredits = Math.max(0, Number(allowances.includedCredits ?? 0));
  if (includedCredits > 0) {
    await recordCreditTopUp({
      orgId: input.orgId,
      amountCredits: includedCredits,
      paymentProvider: input.paymentProvider,
      idempotencyKey: `${input.idempotencyKey}:allowance`,
      description: `${targetPlan.name} v${targetPlan.version} included voice credits`,
    });
  }

  await PlatformAuditLogModel.create({
    actorType: "customer_user",
    action: "white_label.customer_plan_switched",
    resource: "white_label_subscription",
    resourceId: subscription.id,
    accountId: subscription.accountId,
    targetOrgId: subscription.orgId,
    before: { planId: beforePlanId },
    after: {
      planId: String(targetPlan._id),
      planKey: targetPlan.key,
      planVersion: targetPlan.version,
      razorpayOrderId: input.razorpayOrderId ?? "",
      razorpayPaymentId: input.razorpayPaymentId ?? "",
    },
  }).catch(() => {});

  return { subscription, targetPlan };
}

export async function createWhiteLabelPlanCheckout(request: AuthenticatedRequest, response: Response) {
  const orgId = activeWhiteLabelOrgId(request);
  const targetPlanId = String(request.body.planId ?? "").trim();
  if (!isValidObjectId(targetPlanId)) throw new HttpError(400, "A valid plan ID is required.");

  const subscription = await WhiteLabelSubscriptionModel.findOne({ orgId });
  if (!subscription) throw new HttpError(404, "No customer subscription found.");
  const account = await WhiteLabelAccountModel.findById(subscription.accountId)
    .select("+retailBilling.customKeySecretEncrypted +retailBilling.customWebhookSecretEncrypted")
    .lean();
  if (!account) throw new HttpError(404, "White-label partner account not found.");

  const effectiveMode = effectiveCustomerBillingMode(account, subscription);
  if (effectiveMode !== "retail" && effectiveMode !== "recharge") {
    throw new HttpError(409, "Online Razorpay plan checkout is not enabled for this workspace.");
  }

  const allowedIds = new Set<string>([
    String(subscription.planId),
    ...(Array.isArray(subscription.availablePlanIds) ? subscription.availablePlanIds.map((pid) => String(pid)) : []),
  ]);
  if (!allowedIds.has(targetPlanId)) {
    throw new HttpError(403, "This plan is not assigned to your workspace.");
  }

  const targetPlan = await WhiteLabelPlanModel.findOne({
    _id: targetPlanId,
    accountId: subscription.accountId,
    status: "published",
  }).lean();
  if (!targetPlan) throw new HttpError(404, "Selected plan is not available.");

  const currentCurrency = String(((subscription.priceSnapshot ?? {}) as Record<string, unknown>).currency ?? "INR").toUpperCase();
  const planPrice = (targetPlan.price ?? {}) as Record<string, unknown>;
  const targetCurrency = String(planPrice.currency ?? currentCurrency).toUpperCase() as "INR" | "USD";
  if (targetCurrency !== currentCurrency) {
    throw new HttpError(409, `This plan bills in ${targetCurrency}, which does not match your ${currentCurrency} wallet.`);
  }

  const isPermanent = planPrice.billingType === "permanent";
  const recurringAmountMinor = isPermanent ? 0 : Math.max(0, Math.round(Number(planPrice.recurringAmountMinor ?? 0)));
  const setupFeeMinor = isPermanent
    ? Math.max(0, Math.round(Number(planPrice.setupFeeMinor ?? planPrice.recurringAmountMinor ?? 0)))
    : Math.max(0, Math.round(Number(planPrice.setupFeeMinor ?? 0)));
  const taxRateBps = Math.max(0, Number(account.retailBilling?.taxRateBps ?? 0));
  const taxBehavior = (planPrice.taxBehavior as "exclusive" | "inclusive" | "unspecified" | undefined) ?? "exclusive";
  const totals = calculateWhiteLabelCustomerInvoice({
    recurringAmountMinor,
    setupFeeMinor,
    taxRateBps,
    taxBehavior: taxBehavior === "unspecified" ? "exclusive" : taxBehavior,
  });

  if (totals.totalMinor <= 0) {
    const { targetPlan: switched } = await applyWhiteLabelPlanSwitch({
      orgId,
      targetPlanId,
      paymentProvider: "internal",
      idempotencyKey: `white-label-plan-switch:free:${subscription.id}:${targetPlanId}:${Date.now()}`,
      paidAt: new Date(),
    });
    response.json({ settled: true, planName: switched.name });
    return;
  }

  const credentials = await resolveCredentialsForCustomerOrg(orgId);
  const transferMode = account.retailBilling?.transferMode;
  const linkedAccountId = String(account.retailBilling?.razorpayLinkedAccountId ?? "");
  const transfers = (!credentials.isCustom && transferMode === "full_amount" && targetCurrency === "INR" && linkedAccountId)
    ? [{
        account: linkedAccountId,
        amount: totals.totalMinor,
        currency: "INR",
        on_hold: 0,
        notes: { whiteLabelAccountId: String(subscription.accountId), targetPlanId },
      }]
    : undefined;

  const order = await razorpayRequest<WhiteLabelCustomerRazorpayOrder>("/orders", {
    method: "POST",
    credentials,
    body: {
      amount: totals.totalMinor,
      currency: targetCurrency,
      receipt: `wlp_${String(subscription._id).slice(-10)}_${Date.now().toString(36)}`.slice(0, 40),
      partial_payment: false,
      ...(transfers ? { transfers } : {}),
      notes: {
        kind: "white_label_plan_switch",
        orgId,
        whiteLabelAccountId: String(subscription.accountId),
        whiteLabelSubscriptionId: String(subscription._id),
        targetPlanId,
        targetPlanKey: targetPlan.key,
        targetPlanVersion: String(targetPlan.version ?? 1),
      },
    },
  });

  const brand = await WhiteLabelBrandModel.findById(subscription.brandId).select("branding.productName").lean();
  response.status(201).json({
    settled: false,
    provider: "razorpay",
    kind: "order",
    keyId: credentials.keyId,
    orderId: order.id,
    amount: order.amount,
    currency: targetCurrency,
    name: brand?.branding?.productName ?? account.name,
    description: `${targetPlan.name} (${isPermanent ? "One-time" : String(planPrice.interval ?? "month")})`,
    prefill: { name: request.user?.name ?? "", email: request.user?.email ?? "" },
    displayMode: "all",
  });
}

export async function verifyWhiteLabelPlanCheckout(request: AuthenticatedRequest, response: Response) {
  const orgId = activeWhiteLabelOrgId(request);
  const orderId = String(request.body.razorpay_order_id ?? "");
  const paymentId = String(request.body.razorpay_payment_id ?? "");
  const signature = String(request.body.razorpay_signature ?? "");
  if (!orderId || !paymentId || !signature) throw new HttpError(400, "Incomplete Razorpay payment response.");

  const credentials = await resolveCredentialsForCustomerOrg(orgId);
  verifyCheckoutSignatureWithSecret(orderId, paymentId, signature, credentials.keySecret);

  const [order, payment] = await Promise.all([
    razorpayRequest<WhiteLabelCustomerRazorpayOrder>(`/orders/${encodeURIComponent(orderId)}`, { credentials }),
    razorpayRequest<WhiteLabelCustomerRazorpayPayment>(`/payments/${encodeURIComponent(paymentId)}`, { credentials }),
  ]);

  if (order.notes?.kind !== "white_label_plan_switch") {
    throw new HttpError(400, "Razorpay order is not a white-label plan checkout.");
  }
  if (order.notes?.orgId !== orgId) {
    throw new HttpError(403, "This Razorpay order belongs to another organization.");
  }
  if (payment.order_id !== order.id) {
    throw new HttpError(400, "Payment does not belong to this Razorpay order.");
  }
  if (payment.status !== "captured") {
    throw new HttpError(409, `Payment status is ${payment.status}; expected captured.`);
  }
  if (payment.amount !== order.amount || String(payment.currency).toUpperCase() !== String(order.currency).toUpperCase()) {
    throw new HttpError(409, "Payment amount or currency does not match the order.");
  }

  const targetPlanId = String(order.notes?.targetPlanId ?? "");
  if (!isValidObjectId(targetPlanId)) throw new HttpError(400, "Missing target plan on Razorpay order.");

  const { targetPlan } = await applyWhiteLabelPlanSwitch({
    orgId,
    targetPlanId,
    paymentProvider: "razorpay",
    idempotencyKey: `white-label-plan-switch:${order.id}`,
    paidAt: new Date(),
    razorpayOrderId: order.id,
    razorpayPaymentId: payment.id,
  });

  response.json({ success: true, planId: String(targetPlan._id), planName: targetPlan.name });
}

export async function downloadWhiteLabelRechargeInvoice(request: AuthenticatedRequest, response: Response) {
  const orgId = activeWhiteLabelOrgId(request);
  const rechargeId = String(request.params.rechargeId ?? "");
  if (!isValidObjectId(rechargeId)) throw new HttpError(400, "Invalid recharge receipt ID.");
  const recharge = await WhiteLabelRechargeOrderModel.findOne({ _id: rechargeId, orgId, status: "paid" });
  if (!recharge) throw new HttpError(404, "Paid recharge invoice not found.");
  const [account, organization] = await Promise.all([
    WhiteLabelAccountModel.findById(recharge.accountId).select("name retailBilling.taxLabel retailBilling.taxRegistrationId").lean(),
    OrganizationModel.findById(orgId).select("name whiteLabelBrandId").lean(),
  ]);
  const brand = organization?.whiteLabelBrandId
    ? await WhiteLabelBrandModel.findById(organization.whiteLabelBrandId).select("branding legal support").lean()
    : null;
  const productName = brand?.branding?.productName ?? account?.name ?? "Voice platform";
  const legalName = brand?.legal?.legalBusinessName || brand?.branding?.companyName || productName;
  const taxLabel = account?.retailBilling?.taxLabel || "Tax";
  const tax = recharge.taxRateBps > 0
    ? Math.round(recharge.amountMinor * recharge.taxRateBps / (10_000 + recharge.taxRateBps)) : 0;
  const amount = (minor: number) => new Intl.NumberFormat(recharge.currency === "INR" ? "en-IN" : "en-US", { style: "currency", currency: recharge.currency }).format(minor / 100);
  const number = `WLR-${recharge.id.slice(-12).toUpperCase()}`;
  response.setHeader("Content-Type", "text/html; charset=utf-8");
  response.setHeader("Content-Disposition", `inline; filename="${number}.html"`);
  response.send(`<!doctype html><html><head><meta charset="utf-8"><title>${number}</title><style>body{font:15px Arial,sans-serif;color:#172033;max-width:720px;margin:48px auto;padding:0 20px}header{display:flex;justify-content:space-between;border-bottom:2px solid ${escapeHtml(brand?.branding?.primaryColor || "#1b695b")};padding-bottom:20px}h1{margin:0}.row{display:flex;justify-content:space-between;gap:20px;border-bottom:1px solid #ddd;padding:14px 0}.muted{color:#64748b}strong{overflow-wrap:anywhere}@media print{button{display:none}}</style></head><body><header><div><h1>${escapeHtml(productName)}</h1><p>Credit recharge invoice</p></div><strong>${number}</strong></header><p>Billed to: ${escapeHtml(organization?.name ?? "Customer")}<br>Paid: ${escapeHtml(recharge.paidAt?.toISOString() ?? "")}</p><div class="row"><span>${escapeHtml(recharge.packageName)} · ${recharge.credits} credits</span><strong>${escapeHtml(amount(recharge.amountMinor - tax))}</strong></div>${tax ? `<div class="row"><span>${escapeHtml(taxLabel)} included (${(recharge.taxRateBps / 100).toFixed(2)}%)</span><strong>${escapeHtml(amount(tax))}</strong></div>` : ""}<div class="row"><strong>Total paid</strong><strong>${escapeHtml(amount(recharge.amountMinor))}</strong></div><p class="muted">Issued by ${escapeHtml(legalName)}${account?.retailBilling?.taxRegistrationId ? ` · Registration: ${escapeHtml(account.retailBilling.taxRegistrationId)}` : ""} · Razorpay payment: ${escapeHtml(recharge.razorpayPaymentId)}</p><button onclick="print()">Print / Save PDF</button></body></html>`);
}

function escapeHtml(value: unknown) {
  return String(value ?? "").replace(/[&<>"']/g, (character) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[character] ?? character);
}

export async function downloadWhiteLabelCustomerInvoice(request: AuthenticatedRequest, response: Response) {
  const orgId = activeWhiteLabelOrgId(request);
  const invoiceId = String(request.params.invoiceId ?? "");
  if (!isValidObjectId(invoiceId)) throw new HttpError(400, "Invalid customer invoice ID.");
  const invoice = await WhiteLabelCustomerInvoiceModel.findOne({ _id: invoiceId, orgId });
  if (!invoice) throw new HttpError(404, "Invoice not found.");
  const [organization, brand, subscription] = await Promise.all([
    OrganizationModel.findById(orgId).select("name ownerUserId").lean(),
    WhiteLabelBrandModel.findById(invoice.brandId).select("branding legal support").lean(),
    WhiteLabelSubscriptionModel.findById(invoice.subscriptionId).select("priceSnapshot").lean(),
  ]);
  const owner = organization ? await UserModel.findById(organization.ownerUserId).select("name email").lean() : null;
  const productName = brand?.branding?.productName ?? "Voice platform";
  const legalName = brand?.legal?.legalBusinessName || brand?.branding?.companyName || productName;
  const money = (minor: number) => new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: invoice.currency,
  }).format(minor / 100);
  response.setHeader("Content-Type", "text/html; charset=utf-8");
  response.setHeader("Content-Disposition", `inline; filename="${escapeHtml(invoice.invoiceNumber)}.html"`);
  const refundLine = invoice.refundedMinor
    ? `<div class="row"><span>Refunded</span><strong>-${escapeHtml(money(invoice.refundedMinor))}</strong></div>`
    : "";
  const disputeLine = invoice.disputeStatus !== "none"
    ? `<p class="muted">Dispute status: ${escapeHtml(invoice.disputeStatus.replaceAll("_", " "))}</p>`
    : "";
  const netPayment = Math.max(0, invoice.totalMinor - invoice.refundedMinor);
  const isPermanent = (subscription?.priceSnapshot as Record<string, unknown> | undefined)?.billingType === "permanent";
  const servicePeriod = isPermanent
    ? "Permanent access"
    : `${escapeHtml(invoice.periodStart.toISOString().slice(0, 10))} to ${escapeHtml(invoice.periodEnd.toISOString().slice(0, 10))}`;
  response.send(`<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(invoice.invoiceNumber)}</title><style>body{font:15px Arial;color:#172033;margin:48px}.wrap{max-width:760px;margin:auto}.top{display:flex;justify-content:space-between;border-bottom:3px solid ${escapeHtml(brand?.branding?.primaryColor || "#10b981")};padding-bottom:24px}h1{margin:0}.grid{display:grid;grid-template-columns:1fr 1fr;gap:24px;margin-top:32px}.row{display:flex;justify-content:space-between;padding:14px 0;border-bottom:1px solid #e5e7eb}.total{font-size:22px;font-weight:700;text-align:right;margin-top:24px}.muted{color:#64748b}@media(max-width:600px){body{margin:20px}.grid{grid-template-columns:1fr}}@media print{button{display:none}}</style></head><body><div class="wrap"><div class="top"><div><h1>${escapeHtml(productName)}</h1><p>${isPermanent ? "One-time package invoice" : "Subscription invoice"}</p></div><div><strong>${escapeHtml(invoice.invoiceNumber)}</strong><p>${escapeHtml(invoice.status.toUpperCase())}</p></div></div><div class="grid"><div><strong>Billed to</strong><p>${escapeHtml(organization?.name || owner?.name || "Customer")}<br>${escapeHtml(owner?.email || "")}</p></div><div><strong>Service period</strong><p>${servicePeriod}<br>Payment: ${escapeHtml(invoice.razorpayPaymentId || "Pending")}</p></div></div><div class="row"><span>${isPermanent ? "One-time package" : "Recurring service"}</span><strong>${escapeHtml(money(invoice.recurringAmountMinor))}</strong></div>${invoice.setupFeeMinor ? `<div class="row"><span>Setup fee</span><strong>${escapeHtml(money(invoice.setupFeeMinor))}</strong></div>` : ""}${invoice.taxMinor ? `<div class="row"><span>${escapeHtml(invoice.taxLabel)} (${escapeHtml((invoice.taxRateBps / 100).toFixed(2))}%)</span><strong>${escapeHtml(money(invoice.taxMinor))}</strong></div>` : ""}${refundLine}<div class="total">${invoice.refundedMinor ? "Net payment" : "Total"}: ${escapeHtml(money(netPayment))}</div>${disputeLine}<p class="muted" style="margin-top:40px">Issued by ${escapeHtml(legalName)}${invoice.taxRegistrationId ? ` · Registration: ${escapeHtml(invoice.taxRegistrationId)}` : ""}. ${escapeHtml(brand?.support?.email || "")}</p><button onclick="print()">Print / Save PDF</button></div></body></html>`);
}
