import { Router, type Request } from "express";

import {
  changePassword,
  disableTwoFactor,
  forgotPassword,
  googleLogin,
  googleAuthConfig,
  listSessions,
  login,
  logout,
  me,
  refresh,
  register,
  resendVerification,
  resendVerificationByEmail,
  resetPassword,
  revokeSession,
  setupTwoFactor,
  verifyEmail,
  verifyTwoFactor,
} from "../controllers/authController.js";
import { asyncHandler } from "../middleware/asyncHandler.js";
import { requireAuth, requireInteractiveSession } from "../middleware/auth.js";
import { createRateLimit, defaultRateLimitKey } from "../middleware/rateLimit.js";

export const authRouter = Router();

function ipAndEmailRateLimitKey(request: Request) {
  const ip = defaultRateLimitKey(request);
  const body = request.body as { email?: unknown } | undefined;
  const email = typeof body?.email === "string" ? body.email.trim().toLowerCase().slice(0, 160) : "";
  return email ? `${ip}:${email}` : ip;
}

const authAttemptLimit = createRateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  message: "Too many authentication attempts. Try again later.",
  skipSuccessfulRequests: true,
});
const loginAccountLimit = createRateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  message: "Too many authentication attempts. Try again later.",
  keyGenerator: ipAndEmailRateLimitKey,
  skipSuccessfulRequests: true,
});
const loginIpSafetyLimit = createRateLimit({
  windowMs: 15 * 60 * 1000,
  max: 200,
  message: "Too many authentication attempts. Try again later.",
  skipSuccessfulRequests: true,
});
const refreshLimit = createRateLimit({
  windowMs: 15 * 60 * 1000,
  max: 120,
  message: "Too many session refresh attempts. Try again later.",
  skipSuccessfulRequests: true,
});
const authRecoveryLimit = createRateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: "Too many account recovery attempts. Try again later.",
  keyGenerator: ipAndEmailRateLimitKey,
});

authRouter.post("/register", authAttemptLimit, asyncHandler(register));
authRouter.post("/login", loginIpSafetyLimit, loginAccountLimit, asyncHandler(login));
authRouter.get("/google/config", asyncHandler(googleAuthConfig));
authRouter.post("/google", authAttemptLimit, asyncHandler(googleLogin));
authRouter.post("/refresh", refreshLimit, asyncHandler(refresh));
authRouter.post("/verify-email", asyncHandler(verifyEmail));
authRouter.post("/resend-verification-email", authRecoveryLimit, asyncHandler(resendVerificationByEmail));
authRouter.post("/forgot-password", authRecoveryLimit, asyncHandler(forgotPassword));
authRouter.post("/reset-password", authRecoveryLimit, asyncHandler(resetPassword));
authRouter.get("/me", requireAuth, asyncHandler(me));
authRouter.post("/logout", requireAuth, asyncHandler(logout));
authRouter.post("/resend-verification", requireAuth, asyncHandler(resendVerification));
authRouter.post("/change-password", requireAuth, requireInteractiveSession, asyncHandler(changePassword));
authRouter.get("/sessions", requireAuth, requireInteractiveSession, asyncHandler(listSessions));
authRouter.delete("/sessions/:sessionId", requireAuth, requireInteractiveSession, asyncHandler(revokeSession));
authRouter.post("/2fa/setup", requireAuth, requireInteractiveSession, asyncHandler(setupTwoFactor));
authRouter.post("/2fa/verify", requireAuth, requireInteractiveSession, asyncHandler(verifyTwoFactor));
authRouter.post("/2fa/disable", requireAuth, requireInteractiveSession, asyncHandler(disableTwoFactor));
