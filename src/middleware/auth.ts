import type { NextFunction, Request, Response } from "express";
import { createHash } from "node:crypto";

import { UserModel, toPublicUser, type PublicUser } from "../models/User.js";
import { HttpError } from "../utils/httpError.js";
import { verifyAuthToken } from "../utils/jwt.js";
import { env } from "../config/env.js";
import { resolvePlatformOrganization, resolveWhiteLabelOrganization, roleAllowed } from "../services/organizationService.js";
import type { OrganizationRole } from "../models/OrganizationMember.js";
import { OrganizationMemberModel } from "../models/OrganizationMember.js";
import { OrganizationModel } from "../models/Organization.js";
import { ApiKeyModel, type ApiKeyScope } from "../models/ApiKey.js";
import { AuthSessionModel } from "../models/AuthSession.js";
import { WhiteLabelAccountModel } from "../models/WhiteLabelAccount.js";
import {
  resolveWhiteLabelRequestContext,
  type WhiteLabelRequestContext,
} from "../services/whiteLabelService.js";

const authUserProjection = "_id name email emailVerified twoFactorEnabled lastLoginAt createdAt +platformRole";
const authOrganizationProjection = "_id name slug lifecycleStatus businessDetailsRequired whiteLabelAccountId whiteLabelBrandId whiteLabelOwnerAccountId";
const authMembershipProjection = "_id role";
const authSessionProjection = "_id tokenId lastSeenAt mfaVerifiedAt";
const ADMIN_MFA_MAX_AGE_MS = 12 * 60 * 60 * 1000;
const AUTH_CONTEXT_CACHE_TTL_MS = 5_000;
const API_KEY_LAST_USED_TOUCH_INTERVAL_MS = 60_000;
const MAX_AUTH_CONTEXT_CACHE = 2000;

type CachedJwtAuthContext = {
  expiresAt: number;
  user: PublicUser;
  platformRole: "user" | "support" | "super_admin";
  organization: NonNullable<AuthenticatedRequest["organization"]>;
  sessionId?: string;
  mfaVerifiedAt?: Date;
};

type CachedApiKeyAuthContext = {
  expiresAt: number;
  keyExpiresAt?: Date;
  user: PublicUser;
  platformRole: "user" | "support" | "super_admin";
  organization: NonNullable<AuthenticatedRequest["organization"]>;
  apiKey: NonNullable<AuthenticatedRequest["apiKey"]>;
};

const jwtAuthContextCache = new Map<string, CachedJwtAuthContext>();
const apiKeyAuthContextCache = new Map<string, CachedApiKeyAuthContext>();
const apiKeyLastTouchedAt = new Map<string, number>();

export function invalidateAuthContextCache(userId?: string) {
  if (!userId) {
    jwtAuthContextCache.clear();
    apiKeyAuthContextCache.clear();
    return;
  }
  const prefix = `${userId}:`;
  for (const key of jwtAuthContextCache.keys()) {
    if (key.startsWith(prefix)) {
      jwtAuthContextCache.delete(key);
    }
  }
  for (const [key, entry] of apiKeyAuthContextCache.entries()) {
    if (entry.user.id === userId) {
      apiKeyAuthContextCache.delete(key);
    }
  }
}

export function invalidateApiKeyAuthCache(apiKeyId?: string) {
  if (!apiKeyId) {
    apiKeyAuthContextCache.clear();
    return;
  }
  for (const [key, entry] of apiKeyAuthContextCache.entries()) {
    if (entry.apiKey.id === apiKeyId) {
      apiKeyAuthContextCache.delete(key);
    }
  }
}

export type AuthenticatedRequest = Request & {
  user?: PublicUser;
  organization?: {
    id: string;
    name: string;
    slug: string;
    role: OrganizationRole;
    whiteLabelAccountId?: string;
    whiteLabelBrandId?: string;
    whiteLabelOwnerAccountId?: string;
    businessDetailsRequired?: boolean;
  };
  apiKey?: { id: string; scopes: ApiKeyScope[]; workspaceAccess: "own" | "connected-digitalbot" };
  sessionId?: string;
  mfaVerifiedAt?: Date;
  platformRole?: "user" | "support" | "super_admin";
  whiteLabel?: WhiteLabelRequestContext | null;
};

function effectivePlatformRole(user: PublicUser) {
  if (user.platformRole === "super_admin") {
    return env.platformAdminEmails.includes(user.email.toLowerCase())
      ? "super_admin"
      : "user";
  }
  return user.platformRole === "support" ? "support" : "user";
}

export function organizationMatchesRequestDomain(
  organization: { whiteLabelAccountId?: unknown; whiteLabelBrandId?: unknown },
  whiteLabel: WhiteLabelRequestContext | null,
) {
  const accountId = organization.whiteLabelAccountId ? String(organization.whiteLabelAccountId) : "";
  const brandId = organization.whiteLabelBrandId ? String(organization.whiteLabelBrandId) : "";
  return whiteLabel
    ? whiteLabel.accountId === accountId && whiteLabel.brandId === brandId
    : !accountId;
}

async function assertOrganizationActive(organization: {
  lifecycleStatus?: string;
  whiteLabelAccountId?: unknown;
  whiteLabelBrandId?: unknown;
}, whiteLabel: WhiteLabelRequestContext | null) {
  if (organization.lifecycleStatus === "suspended") {
    throw new HttpError(403, "This organization is suspended. Contact your account administrator.");
  }
  if (organization.lifecycleStatus === "archived") {
    throw new HttpError(403, "This organization is archived.");
  }
  const accountId = organization.whiteLabelAccountId ? String(organization.whiteLabelAccountId) : "";
  if (!organizationMatchesRequestDomain(organization, whiteLabel)) {
    throw new HttpError(
      403,
      whiteLabel
        ? "This organization is not available on the current branded domain."
        : "Open this organization from its branded domain.",
    );
  }
  if (accountId) {
    const activeAccount = await WhiteLabelAccountModel.exists({
      _id: accountId,
      status: "active",
      billingStatus: { $in: ["trialing", "active"] },
    });
    if (!activeAccount) throw new HttpError(403, "This white-label service is not active.");
  }
}

function requestOrganization(
  organization: {
    id?: string;
    _id?: unknown;
    name: string;
    slug: string;
    whiteLabelAccountId?: unknown;
    whiteLabelBrandId?: unknown;
    whiteLabelOwnerAccountId?: unknown;
    businessDetailsRequired?: boolean;
  },
  role: OrganizationRole,
) {
  return {
    id: organization.id ?? String(organization._id),
    name: organization.name,
    slug: organization.slug,
    role,
    businessDetailsRequired: Boolean(organization.businessDetailsRequired),
    ...(organization.whiteLabelAccountId ? { whiteLabelAccountId: String(organization.whiteLabelAccountId) } : {}),
    ...(organization.whiteLabelBrandId ? { whiteLabelBrandId: String(organization.whiteLabelBrandId) } : {}),
    ...(organization.whiteLabelOwnerAccountId ? { whiteLabelOwnerAccountId: String(organization.whiteLabelOwnerAccountId) } : {}),
  };
}

function assertBusinessDetailsComplete(request: AuthenticatedRequest) {
  if (!request.organization?.businessDetailsRequired) return;
  const path = request.originalUrl.split("?")[0];
  if (path.startsWith("/api/auth/") || path === "/api/billing/summary" || (path === "/api/billing/profile" && request.method === "PUT")) return;
  throw new HttpError(403, "Complete your business details before using this workspace.");
}

function cookieValue(request: Request, name: string) {
  const cookie = request.headers.cookie
    ?.split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${name}=`));
  return cookie ? decodeURIComponent(cookie.slice(name.length + 1)) : null;
}

export async function requireAuth(
  request: AuthenticatedRequest,
  _response: Response,
  next: NextFunction,
) {
  try {
    const whiteLabel = await resolveWhiteLabelRequestContext(request);
    request.whiteLabel = whiteLabel;
    const authHeader = request.headers.authorization;
    const bearer = authHeader?.startsWith("Bearer ") ? authHeader.slice("Bearer ".length) : "";
    const apiKeyValue = String(request.headers["x-api-key"] ?? (bearer.startsWith("avp_") ? bearer : ""));
    if (apiKeyValue) {
      const keyHash = createHash("sha256").update(apiKeyValue).digest("hex");
      const apiKeyCacheKey = `${keyHash}:${whiteLabel?.accountId ?? ""}`;
      const cachedApiKey = apiKeyAuthContextCache.get(apiKeyCacheKey);
      const nowMs = Date.now();
      if (
        cachedApiKey &&
        cachedApiKey.expiresAt > nowMs &&
        (!cachedApiKey.keyExpiresAt || cachedApiKey.keyExpiresAt.getTime() > nowMs)
      ) {
        request.user = cachedApiKey.user;
        request.platformRole = cachedApiKey.platformRole;
        request.organization = cachedApiKey.organization;
        assertBusinessDetailsComplete(request);
        request.apiKey = cachedApiKey.apiKey;
        const lastTouched = apiKeyLastTouchedAt.get(cachedApiKey.apiKey.id) ?? 0;
        if (nowMs - lastTouched > API_KEY_LAST_USED_TOUCH_INTERVAL_MS) {
          apiKeyLastTouchedAt.set(cachedApiKey.apiKey.id, nowMs);
          void ApiKeyModel.updateOne({ _id: cachedApiKey.apiKey.id }, { lastUsedAt: new Date(nowMs) });
        }
        next();
        return;
      }

      const apiKey = await ApiKeyModel.findOne({
        keyHash,
        revokedAt: { $exists: false },
        $or: [{ expiresAt: { $exists: false } }, { expiresAt: { $gt: new Date() } }],
      })
        .select("_id orgId createdBy scopes workspaceAccess expiresAt")
        .lean();
      if (!apiKey) throw new HttpError(401, "Invalid or expired API key.");
      const [user, organization, membership] = await Promise.all([
        UserModel.findById(apiKey.createdBy).select(authUserProjection),
        OrganizationModel.findById(apiKey.orgId).select(authOrganizationProjection).lean(),
        OrganizationMemberModel.findOne({ orgId: apiKey.orgId, userId: apiKey.createdBy })
          .select(authMembershipProjection)
          .lean(),
      ]);
      if (!user || !organization || !membership) throw new HttpError(401, "API key owner is no longer active.");
      await assertOrganizationActive(organization, whiteLabel);
      const resolvedApiKeyId = String(apiKey._id);
      request.user = toPublicUser(user);
      request.platformRole = effectivePlatformRole(request.user);
      request.organization = requestOrganization(organization, membership.role);
      assertBusinessDetailsComplete(request);
      request.apiKey = {
        id: resolvedApiKeyId,
        scopes: apiKey.scopes as ApiKeyScope[],
        workspaceAccess: apiKey.workspaceAccess === "connected-digitalbot"
          || resolvedApiKeyId === (process.env.DIGITALBOT_GATEWAY_API_KEY_ID?.trim() || "6a64516918b9b7b36da73391")
          ? "connected-digitalbot"
          : "own",
      };
      if (apiKeyAuthContextCache.size >= MAX_AUTH_CONTEXT_CACHE) {
        apiKeyAuthContextCache.clear();
      }
      apiKeyAuthContextCache.set(apiKeyCacheKey, {
        expiresAt: nowMs + AUTH_CONTEXT_CACHE_TTL_MS,
        keyExpiresAt: apiKey.expiresAt ?? undefined,
        user: request.user,
        platformRole: request.platformRole,
        organization: request.organization,
        apiKey: request.apiKey,
      });
      const lastTouched = apiKeyLastTouchedAt.get(resolvedApiKeyId) ?? 0;
      if (nowMs - lastTouched > API_KEY_LAST_USED_TOUCH_INTERVAL_MS) {
        apiKeyLastTouchedAt.set(resolvedApiKeyId, nowMs);
        void ApiKeyModel.updateOne({ _id: apiKey._id }, { lastUsedAt: new Date(nowMs) });
      }
      next();
      return;
    }

    const token = bearer || cookieValue(request, env.authCookieName);

    if (!token) {
      throw new HttpError(401, "Authentication required.");
    }

    const payload = verifyAuthToken(token);
    const requestedOrgId = payload.orgId;
    const authCacheKey = `${payload.sub}:${payload.sid ?? ""}:${requestedOrgId ?? ""}:${whiteLabel?.accountId ?? ""}`;
    const bypassAuthCache = request.originalUrl.startsWith("/api/auth/") || request.originalUrl.startsWith("/api/platform");
    if (!bypassAuthCache) {
      const cachedContext = jwtAuthContextCache.get(authCacheKey);
      if (cachedContext && cachedContext.expiresAt > Date.now()) {
        request.user = cachedContext.user;
        request.platformRole = cachedContext.platformRole;
        request.organization = cachedContext.organization;
        request.sessionId = cachedContext.sessionId;
        request.mfaVerifiedAt = cachedContext.mfaVerifiedAt;
        assertBusinessDetailsComplete(request);
        next();
        return;
      }
    }

    const [user, session, requestedMembership, requestedOrganization] = await Promise.all([
      UserModel.findById(payload.sub).select(authUserProjection),
      payload.sid
        ? AuthSessionModel.findOne({
            tokenId: payload.sid,
            userId: payload.sub,
            revokedAt: { $exists: false },
            expiresAt: { $gt: new Date() },
          }).select(authSessionProjection).lean()
        : Promise.resolve(null),
      requestedOrgId
        ? OrganizationMemberModel.findOne({ userId: payload.sub, orgId: requestedOrgId })
          .select(authMembershipProjection)
          .lean()
        : Promise.resolve(null),
      requestedOrgId
        ? OrganizationModel.findById(requestedOrgId).select(authOrganizationProjection).lean()
        : Promise.resolve(null),
    ]);

    if (!user) {
      throw new HttpError(401, "Authentication required.");
    }
    if (payload.sid) {
      if (!session) throw new HttpError(401, "This session has expired or was revoked.");
      request.sessionId = session.tokenId;
      request.mfaVerifiedAt = session.mfaVerifiedAt ?? undefined;
      const lastSeenAt = session.lastSeenAt ? new Date(session.lastSeenAt).getTime() : 0;
      if (Date.now() - lastSeenAt > 5 * 60 * 1000) {
        void AuthSessionModel.updateOne(
          { _id: session._id, lastSeenAt: { $lt: new Date(Date.now() - 5 * 60 * 1000) } },
          { lastSeenAt: new Date() },
        );
      }
    }

    const fallbackOrganization = requestedMembership && requestedOrganization
      ? null
      : whiteLabel
        ? await resolveWhiteLabelOrganization(user, {
            accountId: whiteLabel.accountId,
            brandId: whiteLabel.brandId,
            requestedOrgId,
          })
        : await resolvePlatformOrganization(user, requestedOrgId);
    const resolvedOrganization = requestedMembership && requestedOrganization
      ? { organization: requestedOrganization, membership: requestedMembership }
      : fallbackOrganization;
    if (!resolvedOrganization) throw new HttpError(403, "No organization is available on this domain.");
    const { organization, membership } = resolvedOrganization;
    await assertOrganizationActive(organization, whiteLabel);
    request.user = toPublicUser(user);
    request.platformRole = effectivePlatformRole(request.user);
    request.organization = requestOrganization(organization, membership.role);
    if (!bypassAuthCache) {
      if (jwtAuthContextCache.size >= MAX_AUTH_CONTEXT_CACHE) {
        jwtAuthContextCache.clear();
      }
      jwtAuthContextCache.set(authCacheKey, {
        expiresAt: Date.now() + AUTH_CONTEXT_CACHE_TTL_MS,
        user: request.user,
        platformRole: request.platformRole,
        organization: request.organization,
        sessionId: request.sessionId,
        mfaVerifiedAt: request.mfaVerifiedAt,
      });
    }
    assertBusinessDetailsComplete(request);
    next();
  } catch (error) {
    next(error instanceof HttpError ? error : new HttpError(401, "Invalid session."));
  }
}

export function requirePlatformRole(...roles: Array<"support" | "super_admin">) {
  return (request: AuthenticatedRequest, _response: Response, next: NextFunction) => {
    if (!request.user || !request.platformRole || !roles.includes(request.platformRole as "support" | "super_admin")) {
      next(new HttpError(403, "Platform administrator access is required."));
      return;
    }
    if (request.apiKey || !request.sessionId) {
      next(new HttpError(403, "Platform administration requires an interactive sign-in session."));
      return;
    }
    if (!request.user.emailVerified || !request.user.twoFactorEnabled) {
      next(new HttpError(403, "Platform administration requires verified email and two-factor authentication."));
      return;
    }
    if (!request.mfaVerifiedAt || Date.now() - request.mfaVerifiedAt.getTime() > ADMIN_MFA_MAX_AGE_MS) {
      next(new HttpError(403, "Sign out and sign in again with your authenticator code to access platform administration."));
      return;
    }
    next();
  };
}

export function requireInteractiveSession(request: AuthenticatedRequest, _response: Response, next: NextFunction) {
  if (request.apiKey || !request.sessionId) {
    next(new HttpError(403, "An interactive sign-in session is required."));
    return;
  }
  next();
}

export function requireApiScope(...scopes: ApiKeyScope[]) {
  return (request: AuthenticatedRequest, _response: Response, next: NextFunction) => {
    if (
      request.apiKey &&
      !request.apiKey.scopes.includes("full-access") &&
      !scopes.some((scope) => request.apiKey?.scopes.includes(scope))
    ) {
      next(new HttpError(403, `API key requires one of these scopes: ${scopes.join(", ")}.`));
      return;
    }
    next();
  };
}

export function requireRole(...roles: OrganizationRole[]) {
  return (request: AuthenticatedRequest, _response: Response, next: NextFunction) => {
    if (!request.organization || !roleAllowed(request.organization.role, roles)) {
      next(new HttpError(403, "Your organization role does not allow this action."));
      return;
    }
    next();
  };
}
