import { createHash, randomBytes, randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import type { Request, Response } from "express";
import { OAuth2Client } from "google-auth-library";

import { env } from "../config/env.js";
import { type AuthenticatedRequest } from "../middleware/auth.js";
import { AuthSessionModel } from "../models/AuthSession.js";
import { UserModel, toPublicUser, type UserDocument } from "../models/User.js";
import { OrganizationModel } from "../models/Organization.js";
import { WhiteLabelSubscriptionModel } from "../models/WhiteLabelSubscription.js";
import { sendTransactionalEmail } from "../services/emailService.js";
import { sendUserWelcomeEmail } from "../services/emailAutomationService.js";
import {
  emailVerificationEmail,
  type EmailBrand,
  passwordChangedEmail,
  passwordResetEmail,
  twoFactorDisabledEmail,
  twoFactorEnabledEmail,
} from "../services/emailTemplates.js";
import {
  ensureDefaultOrganization,
  resolvePlatformOrganization,
  resolveWhiteLabelOrganization,
} from "../services/organizationService.js";
import {
  emailBrandForRequest,
  resolveWhiteLabelRequestContext,
  trustedClientBaseUrl,
} from "../services/whiteLabelService.js";
import { clearAuthCookie, setAuthCookie, setRefreshCookie } from "../utils/authCookie.js";
import { HttpError } from "../utils/httpError.js";
import { signAuthToken } from "../utils/jwt.js";
import { decryptSecret, encryptSecret } from "../utils/secretCrypto.js";
import { normalizeOptionalGstin } from "../utils/gstin.js";
import { createTotpSecret, verifyTotp } from "../utils/totp.js";

const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const googleClient = new OAuth2Client();

export async function googleAuthConfig(request: Request, response: Response) {
  if (!env.googleClientId) throw new HttpError(503, "Google sign-in is not configured.");
  const whiteLabel = await resolveWhiteLabelRequestContext(request);
  if (whiteLabel && !whiteLabel.allowGoogleSignIn) {
    response.json({ enabled: false });
    return;
  }
  response.json({ enabled: true, clientId: env.googleClientId });
}

type AuthBody = {
  name?: string;
  email?: string;
  password?: string;
  token?: string;
  twoFactorCode?: string;
  credential?: string;
  business?: { companyName?: string; phone?: string; country?: string; address?: string; postalCode?: string; state?: string; gstin?: string };
  referralCode?: string;
  termsAccepted?: boolean;
};

function normalizeEmail(email: string) {
  return email.trim().toLowerCase();
}

function validateEmail(email: string) {
  if (!emailPattern.test(email)) throw new HttpError(400, "Enter a valid email address.");
}

function validatePassword(password: string) {
  if (password.length < 8) throw new HttpError(400, "Password must be at least 8 characters.");
  if (password.length > 128) throw new HttpError(400, "Password must be at most 128 characters.");
}

function tokenHash(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

function requestIp(request: Request) {
  return request.ip || request.socket.remoteAddress || "";
}

function cookieValue(request: Request, name: string) {
  const cookie = request.headers.cookie
    ?.split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${name}=`));
  return cookie ? decodeURIComponent(cookie.slice(name.length + 1)) : "";
}

async function attachWhiteLabelFeatures<T extends {
  id?: string;
  _id?: unknown;
  whiteLabelAccountId?: unknown;
}>(organization: T): Promise<T & { whiteLabelFeatures?: Record<string, boolean>; whiteLabelPlanName?: string }> {
  const accountId = organization.whiteLabelAccountId ? String(organization.whiteLabelAccountId) : "";
  const orgId = String(organization.id ?? organization._id ?? "");
  if (!env.whiteLabelEnabled || !accountId || !orgId) return organization;
  const subscription = await WhiteLabelSubscriptionModel.findOne({ orgId, accountId })
    .select("featuresSnapshot planNameSnapshot")
    .lean();
  if (!subscription) return organization;
  const raw = (subscription.featuresSnapshot ?? {}) as Record<string, unknown>;
  const whiteLabelFeatures: Record<string, boolean> = {};
  for (const key of [
    "campaigns",
    "inboundCalling",
    "outboundCalling",
    "callRecording",
    "knowledgeBase",
    "integrations",
    "developerApi",
    "advancedAnalytics",
    "teamAccess",
  ]) {
    if (typeof raw[key] === "boolean") whiteLabelFeatures[key] = raw[key];
  }
  return {
    ...organization,
    ...(Object.keys(whiteLabelFeatures).length ? { whiteLabelFeatures } : {}),
    ...(subscription.planNameSnapshot ? { whiteLabelPlanName: subscription.planNameSnapshot } : {}),
  };
}

async function issueSession(request: Request, response: Response, userId: string, orgId: string, mfaVerified = false) {
  const tokenId = randomUUID();
  await AuthSessionModel.create({
    userId,
    orgId,
    tokenId,
    device: String(request.headers["user-agent"] ?? "Unknown device").slice(0, 500),
    ip: requestIp(request),
    ...(mfaVerified ? { mfaVerifiedAt: new Date() } : {}),
    expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
  });
  const authToken = signAuthToken(userId, orgId, tokenId);
  setAuthCookie(response, authToken);
  setRefreshCookie(response, tokenId);
  return authToken;
}

async function verificationFor(
  user: { id?: string; _id?: unknown; email: string; name?: string },
  clientBaseUrl = env.clientUrl,
  brand?: EmailBrand,
) {
  const userId = user.id ?? String(user._id);
  const token = randomBytes(32).toString("hex");
  await UserModel.updateOne({ _id: userId }, { verificationTokenHash: tokenHash(token) });
  const url = `${clientBaseUrl}/verify-email?token=${token}`;
  const emailContent = emailVerificationEmail({
    brand,
    recipientEmail: user.email,
    recipientName: user.name,
    verificationUrl: url,
  });
  void sendTransactionalEmail({
    userId,
    to: user.email,
    kind: "verification",
    fromName: brand?.productName,
    fromAddress: brand?.fromAddress,
    resendApiKey: brand?.resendApiKey,
    requireVerifiedFromAddress: Boolean(brand),
    replyTo: brand?.replyTo,
    ...emailContent,
  }).catch(console.error);
  return url;
}

async function organizationForRequest(request: Request, user: UserDocument, requestedOrgId?: string) {
  const whiteLabel = await resolveWhiteLabelRequestContext(request);
  if (!whiteLabel) {
    const resolved = await resolvePlatformOrganization(user, requestedOrgId);
    if (!resolved) throw new HttpError(403, "Open this account from its branded workspace.");
    return resolved;
  }
  const resolved = await resolveWhiteLabelOrganization(user, {
    accountId: whiteLabel.accountId,
    brandId: whiteLabel.brandId,
    requestedOrgId,
  });
  if (!resolved) {
    throw new HttpError(403, "Your account has not been provisioned for this branded workspace.");
  }
  return resolved;
}

export async function register(request: Request, response: Response) {
  const whiteLabel = await resolveWhiteLabelRequestContext(request);
  if (whiteLabel) {
    throw new HttpError(403, "This branded workspace uses administrator-managed customer onboarding.");
  }
  const { name, email, password, business, referralCode, termsAccepted } = request.body as AuthBody;
  const normalizedName = name?.trim();
  const normalizedEmail = normalizeEmail(email ?? "");
  const rawPassword = password ?? "";
  if (!normalizedName || normalizedName.length < 2 || normalizedName.length > 80) throw new HttpError(400, "Name must be between 2 and 80 characters.");
  validateEmail(normalizedEmail);
  validatePassword(rawPassword);
  if (business !== undefined && (typeof business !== "object" || business === null || Array.isArray(business))) throw new HttpError(400, "Complete the business and billing details.");
  const field = (value: unknown) => typeof value === "string" ? value.trim() : "";
  const businessFields = business ? {
    companyName: field(business.companyName), phone: field(business.phone),
    country: field(business.country), address: field(business.address),
    postalCode: field(business.postalCode), state: field(business.state),
    gstin: normalizeOptionalGstin(business.gstin),
  } : null;
  if (businessFields) {
    if (termsAccepted !== true) throw new HttpError(400, "Agree to the Terms of Service and Privacy Policy to continue.");
    if (businessFields.companyName.length < 2 || businessFields.companyName.length > 100) throw new HttpError(400, "Enter a company name between 2 and 100 characters.");
    if (!/^\+?[0-9() .-]{7,30}$/.test(businessFields.phone)) throw new HttpError(400, "Enter a valid business phone number.");
    if (!businessFields.country || !businessFields.state || !businessFields.postalCode || !businessFields.address) throw new HttpError(400, "Complete the business address.");
    if (businessFields.country.length > 80 || businessFields.state.length > 100 || businessFields.postalCode.length > 20 || businessFields.address.length > 500) throw new HttpError(400, "Business address is too long.");
  }
  const normalizedReferralCode = typeof referralCode === "string" ? referralCode.trim().toUpperCase() : "";
  if (normalizedReferralCode && !/^[A-Z0-9_-]{3,40}$/.test(normalizedReferralCode)) throw new HttpError(400, "Enter a valid referral code.");
  if (await UserModel.exists({ email: normalizedEmail })) throw new HttpError(409, "An account with this email already exists.");

  const user = await UserModel.create({
    name: normalizedName,
    email: normalizedEmail,
    passwordHash: await bcrypt.hash(rawPassword, 12),
    ...(termsAccepted === true ? { termsAcceptedAt: new Date() } : {}),
  });
  const { organization, membership } = await ensureDefaultOrganization(user);
  if (businessFields || normalizedReferralCode) {
    await OrganizationModel.updateOne({ _id: organization._id }, { $set: {
      ...(businessFields ? { name: businessFields.companyName, billingProfile: {
        gstin: businessFields.gstin, address: businessFields.address, phone: businessFields.phone,
        country: businessFields.country, state: businessFields.state, postalCode: businessFields.postalCode,
      } } : {}),
      ...(normalizedReferralCode ? { referralCode: normalizedReferralCode } : {}),
    } }, { runValidators: true });
    if (businessFields) organization.name = businessFields.companyName;
  }
  const token = await issueSession(request, response, user.id, organization.id);
  const verificationUrl = await verificationFor(user, await trustedClientBaseUrl(request), await emailBrandForRequest(request));
  void sendUserWelcomeEmail(user.id, organization.id);
  response.status(201).json({
    user: toPublicUser(user),
    organization: { ...organization.toObject(), id: organization.id, role: membership?.role || "owner" },
    token,
    ...(env.nodeEnv === "development" ? { verificationUrl } : {}),
  });
}

export async function login(request: Request, response: Response) {
  const { email, password, twoFactorCode } = request.body as AuthBody;
  const normalizedEmail = normalizeEmail(email ?? "");
  const rawPassword = password ?? "";
  const whiteLabel = await resolveWhiteLabelRequestContext(request);
  validateEmail(normalizedEmail);
  validatePassword(rawPassword);
  const user = await UserModel.findOne({ email: normalizedEmail }).select(
    "+passwordHash +googleSubject +twoFactorSecretEncrypted",
  );
  if (!user) throw new HttpError(401, "Invalid email or password.");
  if (user.lockUntil && user.lockUntil.getTime() > Date.now()) {
    throw new HttpError(423, "This account is temporarily locked after repeated failed login attempts.");
  }
  if (user.lockUntil && user.lockUntil.getTime() <= Date.now()) {
    // Clear expired lockout counters so the next single typo does not immediately re-lock.
    user.loginAttempts = 0;
    user.lockUntil = undefined;
  }
  if (!user.passwordHash) {
    throw new HttpError(
      401,
      user.googleSubject
        ? "This account uses Google sign-in. Continue with Google, or use Forgot password to set a password."
        : "No password is set for this account yet. Use Forgot password or your activation link to set a password.",
    );
  }
  if (!(await bcrypt.compare(rawPassword, user.passwordHash))) {
    user.loginAttempts += 1;
    if (user.loginAttempts >= 5) user.lockUntil = new Date(Date.now() + 15 * 60 * 1000);
    await user.save();
    throw new HttpError(401, "Invalid email or password.");
  }
  const emailVerificationRequired = whiteLabel
    ? whiteLabel.requireEmailVerification
    : env.requireEmailVerification;
  if (emailVerificationRequired && !user.emailVerified) {
    throw new HttpError(403, "Verify your email before signing in.");
  }
  if (user.twoFactorEnabled) {
    const cleanTwoFactorCode = typeof twoFactorCode === "string" ? twoFactorCode.trim() : "";
    if (!cleanTwoFactorCode) throw new HttpError(401, "Two-factor code required.");
    if (!user.twoFactorSecretEncrypted || !verifyTotp(decryptSecret(user.twoFactorSecretEncrypted), cleanTwoFactorCode)) {
      throw new HttpError(401, "Invalid two-factor code.");
    }
  }
  user.loginAttempts = 0;
  user.lockUntil = undefined;
  user.lastLoginAt = new Date();
  user.lastLoginIp = requestIp(request);
  await user.save();
  const { organization, membership } = await organizationForRequest(request, user);
  const token = await issueSession(request, response, user.id, organization.id, user.twoFactorEnabled);
  if (!whiteLabel && !user.welcomeEmailSentAt) {
    void sendUserWelcomeEmail(user.id, organization.id);
  }
  const orgPayload = await attachWhiteLabelFeatures({ ...organization.toObject(), id: organization.id, role: membership?.role || "owner" });
  response.json({ user: toPublicUser(user), organization: orgPayload, token });
}

export async function googleLogin(request: Request, response: Response) {
  if (!env.googleClientId) throw new HttpError(503, "Google sign-in is not configured.");
  const credential = String((request.body as AuthBody).credential ?? "");
  if (!credential) throw new HttpError(400, "Google credential is required.");
  const whiteLabel = await resolveWhiteLabelRequestContext(request);
  if (whiteLabel && !whiteLabel.allowGoogleSignIn) {
    throw new HttpError(403, "Google sign-in is not enabled for this branded workspace.");
  }

  let payload;
  try {
    const ticket = await googleClient.verifyIdToken({
      idToken: credential,
      audience: env.googleClientId,
    });
    payload = ticket.getPayload();
  } catch {
    throw new HttpError(401, "Google sign-in could not be verified.");
  }

  const googleSubject = payload?.sub;
  const normalizedEmail = normalizeEmail(payload?.email ?? "");
  const normalizedName = payload?.name?.trim() || normalizedEmail.split("@")[0] || "Google user";
  if (!googleSubject || !normalizedEmail || !payload?.email_verified) {
    throw new HttpError(401, "Google did not provide a verified email address.");
  }

  let createdWithGoogle = false;
  let user = await UserModel.findOne({ googleSubject }).select("+googleSubject +platformRole");
  if (!user) {
    user = await UserModel.findOne({ email: normalizedEmail }).select("+googleSubject +platformRole");
    if (user) {
      const googleIsAuthoritative =
        normalizedEmail.endsWith("@gmail.com") || Boolean(payload.hd);
      if (!googleIsAuthoritative) {
        throw new HttpError(
          409,
          "An account with this email already exists. Sign in with your password before linking Google.",
        );
      }
      user.googleSubject = googleSubject;
      user.emailVerified = true;
    } else if (whiteLabel) {
      throw new HttpError(403, "Your account has not been provisioned for this branded workspace.");
    } else {
      user = new UserModel({
        name: normalizedName.slice(0, 80),
        email: normalizedEmail,
        emailVerified: true,
        googleSubject,
      });
      createdWithGoogle = true;
    }
  }

  if (user.platformRole === "super_admin") {
    throw new HttpError(403, "Platform administrators must sign in with password and authenticator code.");
  }
  user.loginAttempts = 0;
  user.lockUntil = undefined;
  user.lastLoginAt = new Date();
  user.lastLoginIp = requestIp(request);
  await user.save();

  const { organization, membership } = await organizationForRequest(request, user);
  if (createdWithGoogle) {
    organization.businessDetailsRequired = true;
    await organization.save();
  }
  const token = await issueSession(request, response, user.id, organization.id);
  const orgPayload = await attachWhiteLabelFeatures({ ...organization.toObject(), id: organization.id, role: membership?.role || "owner" });
  response.json({ user: toPublicUser(user), organization: orgPayload, token });
}

export async function me(request: AuthenticatedRequest, response: Response) {
  const organization = request.organization
    ? await attachWhiteLabelFeatures(request.organization)
    : request.organization;
  response.json({
    user: request.user ? { ...request.user, platformRole: request.platformRole ?? "user" } : request.user,
    organization,
    whiteLabel: request.whiteLabel,
  });
}

export async function refresh(request: Request, response: Response) {
  const tokenId = cookieValue(request, env.authRefreshCookieName);
  if (!tokenId) throw new HttpError(401, "Refresh session required.");
  const session = await AuthSessionModel.findOne({
    tokenId,
    revokedAt: { $exists: false },
    expiresAt: { $gt: new Date() },
  });
  if (!session) throw new HttpError(401, "Refresh session expired or revoked.");
  const user = await UserModel.findById(session.userId);
  if (!user) throw new HttpError(401, "Refresh session user is no longer active.");
  const { organization, membership } = await organizationForRequest(request, user, String(session.orgId));
  session.orgId = organization._id;
  session.lastSeenAt = new Date();
  session.expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
  await session.save();
  const token = signAuthToken(user.id, organization.id, session.tokenId);
  setAuthCookie(response, token);
  setRefreshCookie(response, session.tokenId);
  const orgPayload = await attachWhiteLabelFeatures({ ...organization.toObject(), id: organization.id, role: membership?.role || "owner" });
  response.json({ user: toPublicUser(user), organization: orgPayload, token });
}

export async function logout(request: AuthenticatedRequest, response: Response) {
  if (request.sessionId) await AuthSessionModel.updateOne({ tokenId: request.sessionId }, { revokedAt: new Date() });
  clearAuthCookie(response);
  response.status(204).end();
}

export async function verifyEmail(request: Request, response: Response) {
  const token = typeof request.body.token === "string" ? request.body.token : "";
  const user = await UserModel.findOne({ verificationTokenHash: tokenHash(token) }).select("+verificationTokenHash");
  if (!user) throw new HttpError(410, "Verification link is invalid or expired.");
  user.emailVerified = true;
  user.verificationTokenHash = "";
  await user.save();
  response.status(204).end();
}

export async function resendVerification(request: AuthenticatedRequest, response: Response) {
  const user = await UserModel.findById(request.user?.id);
  if (!user) throw new HttpError(401, "Authentication required.");
  if (user.emailVerified) throw new HttpError(409, "Email is already verified.");
  const verificationUrl = await verificationFor(user, await trustedClientBaseUrl(request), await emailBrandForRequest(request));
  response.json({ sent: true, ...(env.nodeEnv === "development" ? { verificationUrl } : {}) });
}

export async function resendVerificationByEmail(request: Request, response: Response) {
  const email = normalizeEmail(String(request.body.email ?? ""));
  validateEmail(email);
  const user = await UserModel.findOne({ email }).select("+passwordHash +googleSubject");
  let verificationUrl = "";
  if (user && !user.emailVerified && (user.passwordHash || user.googleSubject)) {
    verificationUrl = await verificationFor(user, await trustedClientBaseUrl(request), await emailBrandForRequest(request));
  }
  response.json({
    sent: true,
    ...(env.nodeEnv === "development" && verificationUrl ? { verificationUrl } : {}),
  });
}

export async function forgotPassword(request: Request, response: Response) {
  const email = normalizeEmail(String(request.body.email ?? ""));
  validateEmail(email);
  const user = await UserModel.findOne({ email });
  let resetUrl = "";
  if (user) {
    const token = randomBytes(32).toString("hex");
    user.passwordResetTokenHash = tokenHash(token);
    user.passwordResetExpires = new Date(Date.now() + 60 * 60 * 1000);
    await user.save();
    resetUrl = `${await trustedClientBaseUrl(request)}/reset-password?token=${token}`;
    const brand = await emailBrandForRequest(request);
    const emailContent = passwordResetEmail({
      brand,
      recipientEmail: user.email,
      recipientName: user.name,
      resetUrl,
    });
    void sendTransactionalEmail({
      userId: user.id,
      to: user.email,
      kind: "password-reset",
      fromName: brand?.productName,
      fromAddress: brand?.fromAddress,
      resendApiKey: brand?.resendApiKey,
      requireVerifiedFromAddress: Boolean(brand),
      replyTo: brand?.replyTo,
      ...emailContent,
    }).catch(console.error);
  }
  response.json({ sent: true, ...(env.nodeEnv === "development" && resetUrl ? { resetUrl } : {}) });
}

export async function resetPassword(request: Request, response: Response) {
  const token = String(request.body.token ?? "");
  const password = String(request.body.password ?? "");
  validatePassword(password);
  const user = await UserModel.findOne({
    passwordResetTokenHash: tokenHash(token),
    passwordResetExpires: { $gt: new Date() },
  }).select("+passwordResetTokenHash");
  if (!user) throw new HttpError(410, "Password reset link is invalid or expired.");
  user.passwordHash = await bcrypt.hash(password, 12);
  user.emailVerified = true;
  user.passwordResetTokenHash = "";
  user.passwordResetExpires = undefined;
  user.loginAttempts = 0;
  user.lockUntil = undefined;
  await user.save();
  await AuthSessionModel.updateMany({ userId: user._id, revokedAt: { $exists: false } }, { revokedAt: new Date() });
  response.status(204).end();
}

export async function changePassword(request: AuthenticatedRequest, response: Response) {
  const currentPassword = String(request.body.currentPassword ?? "");
  const password = String(request.body.password ?? "");
  validatePassword(password);
  const user = await UserModel.findById(request.user?.id).select("+passwordHash");
  if (!user?.passwordHash || !(await bcrypt.compare(currentPassword, user.passwordHash))) throw new HttpError(401, "Current password is incorrect.");
  user.passwordHash = await bcrypt.hash(password, 12);
  await user.save();
  await AuthSessionModel.updateMany({ userId: user._id, tokenId: { $ne: request.sessionId }, revokedAt: { $exists: false } }, { revokedAt: new Date() });
  const brand = await emailBrandForRequest(request);
  const emailContent = passwordChangedEmail({
    brand,
    recipientEmail: user.email,
    recipientName: user.name,
    secureAccountUrl: `${await trustedClientBaseUrl(request)}/forgot-password`,
  });
  void sendTransactionalEmail({
    userId: user.id,
    to: user.email,
    kind: "security",
    fromName: brand?.productName,
    fromAddress: brand?.fromAddress,
    resendApiKey: brand?.resendApiKey,
    requireVerifiedFromAddress: Boolean(brand),
    replyTo: brand?.replyTo,
    ...emailContent,
  }).catch(console.error);
  response.status(204).end();
}

export async function listSessions(request: AuthenticatedRequest, response: Response) {
  const sessions = await AuthSessionModel.find({ userId: request.user?.id, revokedAt: { $exists: false }, expiresAt: { $gt: new Date() } }).sort({ lastSeenAt: -1 });
  response.json({ sessions: sessions.map((session) => ({ ...session.toObject(), current: session.tokenId === request.sessionId, tokenId: undefined })) });
}

export async function revokeSession(request: AuthenticatedRequest, response: Response) {
  const session = await AuthSessionModel.findOneAndUpdate({ _id: request.params.sessionId, userId: request.user?.id }, { revokedAt: new Date() });
  if (!session) throw new HttpError(404, "Session not found.");
  if (session.tokenId === request.sessionId) clearAuthCookie(response);
  response.status(204).end();
}

export async function setupTwoFactor(request: AuthenticatedRequest, response: Response) {
  const user = await UserModel.findById(request.user?.id).select("+twoFactorSecretEncrypted +twoFactorPendingSecretEncrypted");
  if (!user) throw new HttpError(401, "Authentication required.");
  if (user.twoFactorEnabled && (!user.twoFactorSecretEncrypted || !verifyTotp(decryptSecret(user.twoFactorSecretEncrypted), String(request.body.currentCode ?? "")))) {
    throw new HttpError(403, "Current authenticator code is required to replace two-factor authentication.");
  }
  const secret = createTotpSecret();
  user.twoFactorPendingSecretEncrypted = encryptSecret(secret);
  await user.save();
  const issuer = encodeURIComponent((await emailBrandForRequest(request))?.productName ?? "AI Voice Platform");
  const label = encodeURIComponent(`${user.email}`);
  response.json({ secret, otpauthUrl: `otpauth://totp/${issuer}:${label}?secret=${secret}&issuer=${issuer}` });
}

export async function verifyTwoFactor(request: AuthenticatedRequest, response: Response) {
  const user = await UserModel.findById(request.user?.id).select("+twoFactorSecretEncrypted +twoFactorPendingSecretEncrypted");
  if (!user?.twoFactorPendingSecretEncrypted || !verifyTotp(decryptSecret(user.twoFactorPendingSecretEncrypted), String(request.body.code ?? ""))) {
    throw new HttpError(400, "Invalid two-factor code.");
  }
  user.twoFactorSecretEncrypted = user.twoFactorPendingSecretEncrypted;
  user.twoFactorPendingSecretEncrypted = "";
  user.twoFactorEnabled = true;
  await user.save();
  await AuthSessionModel.updateOne({ tokenId: request.sessionId, userId: user.id }, { $set: { mfaVerifiedAt: new Date() } });
  await AuthSessionModel.updateMany({ userId: user.id, tokenId: { $ne: request.sessionId }, revokedAt: { $exists: false } }, { $set: { revokedAt: new Date() } });
  const brand = await emailBrandForRequest(request);
  const emailContent = twoFactorEnabledEmail({
    brand,
    recipientEmail: user.email,
    recipientName: user.name,
    securityUrl: `${await trustedClientBaseUrl(request)}/dashboard/profile#two-factor`,
  });
  void sendTransactionalEmail({
    userId: user.id,
    to: user.email,
    kind: "security",
    fromName: brand?.productName,
    fromAddress: brand?.fromAddress,
    resendApiKey: brand?.resendApiKey,
    requireVerifiedFromAddress: Boolean(brand),
    replyTo: brand?.replyTo,
    ...emailContent,
  }).catch(console.error);
  response.status(204).end();
}

export async function disableTwoFactor(request: AuthenticatedRequest, response: Response) {
  const user = await UserModel.findById(request.user?.id).select("+twoFactorSecretEncrypted +twoFactorPendingSecretEncrypted");
  if (!user?.twoFactorSecretEncrypted || !verifyTotp(decryptSecret(user.twoFactorSecretEncrypted), String(request.body.code ?? ""))) {
    throw new HttpError(400, "Invalid two-factor code.");
  }
  user.twoFactorEnabled = false;
  user.twoFactorSecretEncrypted = "";
  user.twoFactorPendingSecretEncrypted = "";
  await user.save();
  await AuthSessionModel.updateMany({ userId: user.id, revokedAt: { $exists: false } }, { $set: { revokedAt: new Date() } });
  clearAuthCookie(response);
  const brand = await emailBrandForRequest(request);
  const emailContent = twoFactorDisabledEmail({
    brand,
    recipientEmail: user.email,
    recipientName: user.name,
    securityUrl: `${await trustedClientBaseUrl(request)}/dashboard/profile#two-factor`,
  });
  void sendTransactionalEmail({
    userId: user.id,
    to: user.email,
    kind: "security",
    fromName: brand?.productName,
    fromAddress: brand?.fromAddress,
    resendApiKey: brand?.resendApiKey,
    requireVerifiedFromAddress: Boolean(brand),
    replyTo: brand?.replyTo,
    ...emailContent,
  }).catch(console.error);
  response.status(204).end();
}
