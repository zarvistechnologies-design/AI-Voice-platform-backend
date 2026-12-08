import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import bcrypt from "bcryptjs";
import type { Request, Response } from "express";

import { env } from "../src/config/env.js";
import { login, resendVerificationByEmail } from "../src/controllers/authController.js";
import { createRateLimit, defaultRateLimitKey } from "../src/middleware/rateLimit.js";
import { AuthSessionModel } from "../src/models/AuthSession.js";
import { EmailDeliveryModel } from "../src/models/EmailDelivery.js";
import { OrganizationMemberModel } from "../src/models/OrganizationMember.js";
import { OrganizationModel } from "../src/models/Organization.js";
import { UserModel } from "../src/models/User.js";
import { WhiteLabelAccountModel } from "../src/models/WhiteLabelAccount.js";
import { WhiteLabelBrandModel } from "../src/models/WhiteLabelBrand.js";
import { WhiteLabelDomainModel } from "../src/models/WhiteLabelDomain.js";

function runRateLimit(
  middleware: ReturnType<typeof createRateLimit>,
  request: Partial<Request>,
  statusCode: number,
) {
  let nextCalled = false;
  let rejectedStatus: number | undefined;
  const emitter = new EventEmitter();
  const response = {
    statusCode,
    setHeader() {
      return this;
    },
    status(code: number) {
      rejectedStatus = code;
      return this;
    },
    json() {
      return this;
    },
    on(event: string, listener: (...args: unknown[]) => void) {
      emitter.on(event, listener);
      return this;
    },
  } as unknown as Response;

  middleware(request as Request, response, () => {
    nextCalled = true;
  });
  if (nextCalled) {
    emitter.emit("finish");
  }
  return { nextCalled, rejectedStatus };
}

test("rateLimit skipSuccessfulRequests and custom keyGenerator isolate proxy-shared users", () => {
  const limiter = createRateLimit({
    windowMs: 60_000,
    max: 2,
    message: "Too many attempts",
    skipSuccessfulRequests: true,
    keyGenerator: (request) => {
      const email = String((request.body as { email?: string } | undefined)?.email ?? "");
      return `${defaultRateLimitKey(request)}:${email}`;
    },
  });

  // 5 successful logins on the same IP and email should never trip the limit.
  for (let i = 0; i < 5; i += 1) {
    const result = runRateLimit(limiter, { ip: "10.0.0.1", body: { email: "alice@example.com" } }, 200);
    assert.equal(result.nextCalled, true);
  }

  // 2 failures exhaust alice's bucket on 10.0.0.1, blocking her 3rd attempt...
  assert.equal(runRateLimit(limiter, { ip: "10.0.0.1", body: { email: "alice@example.com" } }, 401).nextCalled, true);
  assert.equal(runRateLimit(limiter, { ip: "10.0.0.1", body: { email: "alice@example.com" } }, 401).nextCalled, true);
  const blocked = runRateLimit(limiter, { ip: "10.0.0.1", body: { email: "alice@example.com" } }, 401);
  assert.equal(blocked.nextCalled, false);
  assert.equal(blocked.rejectedStatus, 429);

  // ...while bob on the same proxy IP is completely unaffected.
  const bob = runRateLimit(limiter, { ip: "10.0.0.1", body: { email: "bob@example.com" } }, 200);
  assert.equal(bob.nextCalled, true);
});

test("login resets expired lockUntil counters instead of re-locking on one typo", async (context) => {
  const passwordHash = await bcrypt.hash("CorrectPass123!", 4);
  const userDoc = {
    id: "user-1",
    _id: "user-1",
    name: "Alice",
    email: "alice@example.com",
    emailVerified: true,
    twoFactorEnabled: false,
    passwordHash,
    loginAttempts: 5,
    lockUntil: new Date(Date.now() - 60_000),
    welcomeEmailSentAt: new Date(),
    createdAt: new Date(),
    async save() {
      return this;
    },
  };

  context.mock.method(UserModel, "findOne", () => ({
    select: async () => userDoc,
  }) as never);

  await assert.rejects(
    () =>
      login(
        { body: { email: "alice@example.com", password: "WrongPassword1!" }, headers: {}, socket: {} } as unknown as Request,
        {} as Response,
      ),
    (error: { statusCode?: number }) => error.statusCode === 401,
  );
  assert.equal(userDoc.loginAttempts, 1);
  assert.equal(userDoc.lockUntil, undefined);

  // Now logging in with the right password succeeds.
  context.mock.method(OrganizationMemberModel, "find", () => ({
    sort: async () => [{ orgId: "org-1", role: "owner" }],
  }) as never);
  context.mock.method(OrganizationModel, "find", () => ({
    sort: async () => [{
      id: "org-1",
      _id: "org-1",
      name: "Alice Org",
      slug: "alice-org",
      toObject: () => ({ id: "org-1", name: "Alice Org", slug: "alice-org" }),
    }],
  }) as never);
  context.mock.method(AuthSessionModel, "create", async () => ({}) as never);

  let jsonPayload: Record<string, unknown> | undefined;
  const response = {
    cookie() {
      return this;
    },
    json(payload: Record<string, unknown>) {
      jsonPayload = payload;
      return this;
    },
  } as unknown as Response;

  await login(
    { body: { email: "alice@example.com", password: "CorrectPass123!" }, headers: {}, socket: {} } as unknown as Request,
    response,
  );
  assert.equal(userDoc.loginAttempts, 0);
  assert.ok(jsonPayload?.token);
});

test("login gives actionable guidance for Google-only accounts without locking them out", async (context) => {
  const userDoc = {
    id: "user-google",
    email: "google@example.com",
    passwordHash: "",
    googleSubject: "sub-123",
    loginAttempts: 0,
    async save() {
      throw new Error("save should not be called for passwordless accounts");
    },
  };
  context.mock.method(UserModel, "findOne", () => ({
    select: async () => userDoc,
  }) as never);

  await assert.rejects(
    () =>
      login(
        { body: { email: "google@example.com", password: "SomePassword123!" }, headers: {}, socket: {} } as unknown as Request,
        {} as Response,
      ),
    (error: { statusCode?: number; message?: string }) =>
      error.statusCode === 401 && /Google sign-in/i.test(error.message ?? ""),
  );
  assert.equal(userDoc.loginAttempts, 0);
});

test("white-label requireEmailVerification=false overrides platform production default", async (context) => {
  const previousWhiteLabel = env.whiteLabelEnabled;
  const previousRequireVerification = env.requireEmailVerification;
  env.whiteLabelEnabled = true;
  env.requireEmailVerification = true;

  const passwordHash = await bcrypt.hash("CorrectPass123!", 4);
  const userDoc = {
    id: "user-wl",
    _id: "user-wl",
    name: "WL User",
    email: "wl@example.com",
    emailVerified: false,
    twoFactorEnabled: false,
    passwordHash,
    loginAttempts: 0,
    createdAt: new Date(),
    async save() {
      return this;
    },
  };

  context.mock.method(WhiteLabelDomainModel, "findOne", async () => ({
    accountId: "acc-1",
    brandId: "brand-1",
    kind: "app",
  }) as never);
  context.mock.method(WhiteLabelAccountModel, "findOne", async () => ({
    id: "acc-1",
    customerOnboarding: {
      registrationMode: "open",
      allowGoogleSignIn: false,
      requireEmailVerification: false,
    },
  }) as never);
  context.mock.method(WhiteLabelBrandModel, "findOne", async () => ({
    id: "brand-1",
    branding: { productName: "Partner Voice" },
  }) as never);
  context.mock.method(WhiteLabelDomainModel, "find", () => ({
    select: () => ({ lean: async () => [{ kind: "app", hostname: "app.partner.example" }] }),
  }) as never);
  context.mock.method(UserModel, "findOne", () => ({
    select: async () => userDoc,
  }) as never);
  context.mock.method(OrganizationMemberModel, "find", () => ({
    sort: async () => [{ orgId: "wl-org-1", role: "owner" }],
  }) as never);
  context.mock.method(OrganizationModel, "find", () => ({
    sort: async () => [{
      id: "wl-org-1",
      _id: "wl-org-1",
      name: "WL Org",
      slug: "wl-org",
      whiteLabelAccountId: "acc-1",
      whiteLabelBrandId: "brand-1",
      toObject: () => ({ id: "wl-org-1", name: "WL Org", slug: "wl-org" }),
    }],
  }) as never);
  context.mock.method(AuthSessionModel, "create", async () => ({}) as never);

  let jsonPayload: Record<string, unknown> | undefined;
  try {
    await login(
      {
        body: { email: "wl@example.com", password: "CorrectPass123!" },
        headers: { origin: "https://app.partner.example" },
        socket: {},
      } as unknown as Request,
      {
        cookie() { return this; },
        json(payload: Record<string, unknown>) { jsonPayload = payload; return this; },
      } as unknown as Response,
    );
    assert.ok(jsonPayload?.token);
  } finally {
    env.whiteLabelEnabled = previousWhiteLabel;
    env.requireEmailVerification = previousRequireVerification;
  }
});

test("resendVerificationByEmail issues a token only for unverified credentialed accounts", async (context) => {
  let updatedFilter: unknown;
  context.mock.method(EmailDeliveryModel, "create", async () => ({}) as never);
  context.mock.method(UserModel, "updateOne", async (filter: unknown) => {
    updatedFilter = filter;
    return { matchedCount: 1 } as never;
  });

  // Uncredentialed partner-provisioned user should not receive a verification token.
  context.mock.method(UserModel, "findOne", () => ({
    select: async () => ({ _id: "pending-1", email: "pending@example.com", emailVerified: false, passwordHash: "", googleSubject: "" }),
  }) as never);
  await resendVerificationByEmail(
    { body: { email: "pending@example.com" }, headers: {}, socket: {} } as unknown as Request,
    { json() { return this; } } as unknown as Response,
  );
  assert.equal(updatedFilter, undefined);

  // Credentialed unverified user does get a verification token.
  context.mock.method(UserModel, "findOne", () => ({
    select: async () => ({ _id: "cred-1", id: "cred-1", name: "User", email: "cred@example.com", emailVerified: false, passwordHash: "hash" }),
  }) as never);
  let sentBody: Record<string, unknown> | undefined;
  await resendVerificationByEmail(
    { body: { email: "cred@example.com" }, headers: {}, socket: {} } as unknown as Request,
    { json(payload: Record<string, unknown>) { sentBody = payload; return this; } } as unknown as Response,
  );
  assert.deepEqual(updatedFilter, { _id: "cred-1" });
  assert.equal(sentBody?.sent, true);
});
