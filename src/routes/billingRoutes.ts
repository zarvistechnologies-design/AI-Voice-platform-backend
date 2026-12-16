import { Router } from "express";

import type { NextFunction, Response } from "express";

import {
  billingSummary,
  buyConcurrencyFromWallet,
  listBillingTransactions,
  saveAutoReload,
  saveBillingProfile,
} from "../controllers/billingController.js";
import {
  cancelEnterpriseSubscription,
  createConcurrencyOrder,
  createEnterpriseSubscription,
  createPlanOrder,
  createRazorpayTopUp,
  downloadBillingInvoice,
  listRazorpayInvoices,
  verifyConcurrencyPayment,
  verifyEnterpriseSubscription,
  verifyPlanPayment,
  verifyRazorpayPayment,
} from "../controllers/razorpayBillingController.js";
import {
  createWhiteLabelCustomerCheckout,
  downloadWhiteLabelCustomerInvoice,
  getWhiteLabelCustomerBilling,
  verifyWhiteLabelCustomerCheckout,
  createWhiteLabelRechargeCheckout,
  verifyWhiteLabelRechargeCheckout,
  downloadWhiteLabelRechargeInvoice,
} from "../controllers/whiteLabelCustomerBillingController.js";
import { asyncHandler } from "../middleware/asyncHandler.js";
import { requireAuth, requireRole, type AuthenticatedRequest } from "../middleware/auth.js";
import { requireWhiteLabelEnabled } from "../middleware/whiteLabelEnabled.js";
import { HttpError } from "../utils/httpError.js";

export const billingRouter = Router();

function requirePlatformDirectBilling(
  request: AuthenticatedRequest,
  _response: Response,
  next: NextFunction,
) {
  if (request.organization?.whiteLabelAccountId) {
    next(new HttpError(403, "Payments for this organization are managed by its white-label provider."));
    return;
  }
  next();
}

billingRouter.use(requireAuth);
billingRouter.get("/summary", asyncHandler(billingSummary));
billingRouter.put("/profile", requireRole("owner", "admin", "billing"), requirePlatformDirectBilling, asyncHandler(saveBillingProfile));
billingRouter.get("/transactions", asyncHandler(listBillingTransactions));
billingRouter.get("/white-label", requireWhiteLabelEnabled, asyncHandler(getWhiteLabelCustomerBilling));
billingRouter.post("/white-label/checkout", requireWhiteLabelEnabled, requireRole("owner", "admin", "billing"), asyncHandler(createWhiteLabelCustomerCheckout));
billingRouter.post("/white-label/verify", requireWhiteLabelEnabled, requireRole("owner", "admin", "billing"), asyncHandler(verifyWhiteLabelCustomerCheckout));
billingRouter.post("/white-label/recharge", requireWhiteLabelEnabled, requireRole("owner", "admin", "billing"), asyncHandler(createWhiteLabelRechargeCheckout));
billingRouter.post("/white-label/recharge/verify", requireWhiteLabelEnabled, requireRole("owner", "admin", "billing"), asyncHandler(verifyWhiteLabelRechargeCheckout));
billingRouter.get("/white-label/recharge/:rechargeId/invoice", requireWhiteLabelEnabled, asyncHandler(downloadWhiteLabelRechargeInvoice));
billingRouter.get("/white-label/invoices/:invoiceId", requireWhiteLabelEnabled, asyncHandler(downloadWhiteLabelCustomerInvoice));
billingRouter.post("/top-up", requireRole("owner", "admin", "billing"), requirePlatformDirectBilling, asyncHandler(createRazorpayTopUp));
billingRouter.post("/razorpay/verify", requireRole("owner", "admin", "billing"), requirePlatformDirectBilling, asyncHandler(verifyRazorpayPayment));
billingRouter.post("/plans/order", requireRole("owner", "admin", "billing"), requirePlatformDirectBilling, asyncHandler(createPlanOrder));
billingRouter.post("/plans/verify", requireRole("owner", "admin", "billing"), requirePlatformDirectBilling, asyncHandler(verifyPlanPayment));
billingRouter.post("/concurrency/order", requireRole("owner", "admin", "billing"), requirePlatformDirectBilling, asyncHandler(createConcurrencyOrder));
billingRouter.post("/concurrency/verify", requireRole("owner", "admin", "billing"), requirePlatformDirectBilling, asyncHandler(verifyConcurrencyPayment));
billingRouter.post("/concurrency/purchase-wallet", requireRole("owner", "admin", "billing"), requirePlatformDirectBilling, asyncHandler(buyConcurrencyFromWallet));
billingRouter.post("/checkout", requireRole("owner", "admin", "billing"), requirePlatformDirectBilling, asyncHandler(createEnterpriseSubscription));
billingRouter.post("/razorpay/subscription/verify", requireRole("owner", "admin", "billing"), requirePlatformDirectBilling, asyncHandler(verifyEnterpriseSubscription));
billingRouter.post("/razorpay/subscription/cancel", requireRole("owner", "admin", "billing"), requirePlatformDirectBilling, asyncHandler(cancelEnterpriseSubscription));
billingRouter.get("/invoices", requirePlatformDirectBilling, asyncHandler(listRazorpayInvoices));
billingRouter.get("/invoices/:invoiceId", requirePlatformDirectBilling, asyncHandler(downloadBillingInvoice));
billingRouter.put("/auto-reload", requireRole("owner", "admin", "billing"), requirePlatformDirectBilling, asyncHandler(saveAutoReload));

