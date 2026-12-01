import assert from "node:assert/strict";
import test from "node:test";

import {
  isMaxSipAuthRetryError,
  isVobizApiKeyUsername,
  selectMatchingOutboundTrunk,
} from "../src/services/livekitService.js";
import {
  ensureVobizOutboundSipCredential,
  type VobizTrunk,
} from "../src/services/vobizService.js";

test("selectMatchingOutboundTrunk isolates different authUsernames on shared SIP hosts", () => {
  const trunks = [
    {
      sipTrunkId: "ST_vox_1",
      address: "cloud.voxkonnect.com:5060",
      authUsername: "32960",
    },
    {
      sipTrunkId: "ST_vox_open",
      address: "cloud.voxkonnect.com:5060",
      authUsername: "",
    },
  ];

  // Matching address + same username reuses ST_vox_1
  assert.equal(
    selectMatchingOutboundTrunk(trunks, "cloud.voxkonnect.com:5060", "32960")?.sipTrunkId,
    "ST_vox_1",
  );

  // Matching address + different username must NOT collide with ST_vox_1
  assert.equal(
    selectMatchingOutboundTrunk(trunks, "cloud.voxkonnect.com:5060", "38394"),
    undefined,
  );

  // Unauthenticated trunk matches only empty authUsername
  assert.equal(
    selectMatchingOutboundTrunk(trunks, "cloud.voxkonnect.com:5060", "")?.sipTrunkId,
    "ST_vox_open",
  );

  // Preferred trunk with mismatched authUsername is rejected unless migration is allowed
  assert.equal(
    selectMatchingOutboundTrunk(trunks, "cloud.voxkonnect.com:5060", "38394", {
      preferredTrunkId: "ST_vox_1",
    }),
    undefined,
  );
});

test("selectMatchingOutboundTrunk upgrades poisoned MA_/SA_ Vobiz preferred trunk in-place", () => {
  const trunks = [
    {
      sipTrunkId: "ST_vobiz_1",
      address: "bd030513.sip.vobiz.ai",
      authUsername: "MA_TMERMQ5V",
    },
  ];

  assert.equal(
    selectMatchingOutboundTrunk(trunks, "bd030513.sip.vobiz.ai", "vozon_matmermq5v_a1b2c3", {
      preferredTrunkId: "ST_vobiz_1",
      allowReplaceApiKeyAuthOnPreferred: true,
    })?.sipTrunkId,
    "ST_vobiz_1",
  );
});

test("isVobizApiKeyUsername and isMaxSipAuthRetryError detect Vobiz API keys and SIP auth errors", () => {
  assert.equal(isVobizApiKeyUsername("MA_TMERMQ5V"), true);
  assert.equal(isVobizApiKeyUsername("SA_12345ABC"), true);
  assert.equal(isVobizApiKeyUsername("custom_user", "custom_user"), true);
  assert.equal(isVobizApiKeyUsername("vozon_matmermq5v_a1b2c3"), false);
  assert.equal(isVobizApiKeyUsername("32960"), false);
  assert.equal(isVobizApiKeyUsername(""), false);

  assert.equal(
    isMaxSipAuthRetryError(new Error("twirp error unknown: max auth retry attempts reached for SIP invite")),
    true,
  );
  assert.equal(isMaxSipAuthRetryError(new Error("SIP 403 Forbidden")), false);
});

test("ensureVobizOutboundSipCredential provisions, reuses, and repairs Vobiz SIP credentials", async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ url: string; method: string; body?: string }> = [];
  const trunk: VobizTrunk = {
    trunk_id: "trunk-1",
    account_id: "MA_TEST1234",
    name: "Vozon Outbound",
    trunk_domain: "abc123.sip.vobiz.ai",
    trunk_status: "active",
    trunk_direction: "both",
    concurrent_calls_limit: 10,
    cps_limit: 2,
    credential_uuid: null,
  };

  try {
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      requests.push({ url, method, body: typeof init?.body === "string" ? init.body : undefined });

      if (url.endsWith("/credentials") && method === "POST") {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as { username: string; password: string };
        assert.match(parsed.username, /^[a-z0-9_]+$/);
        assert.ok(parsed.password.length >= 8 && parsed.password.length <= 20);
        return new Response(
          JSON.stringify({ id: "cred-uuid-1", username: parsed.username, enabled: true }),
          { status: 201, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url.includes("/credentials?") && method === "GET") {
        return new Response(
          JSON.stringify({
            objects: [{ id: "cred-uuid-1", username: "saved_sip_user", enabled: true }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url.endsWith("/trunks/trunk-1") && method === "PUT") {
        return new Response(
          JSON.stringify({ ...trunk, credential_uuid: "cred-uuid-1" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      return new Response(JSON.stringify({ error: "unexpected" }), { status: 500 });
    }) as typeof fetch;

    // 1. No saved SIP credentials -> creates one and attaches to trunk
    const created = await ensureVobizOutboundSipCredential(
      { authId: "MA_TEST1234", authToken: "secret-token-value-123456" },
      trunk,
    );
    assert.equal(created.created, true);
    assert.equal(created.sipCredentialId, "cred-uuid-1");
    assert.ok(created.sipUsername.startsWith("vozon_"));
    assert.ok(requests.some((r) => r.method === "POST" && r.url.endsWith("/credentials")));
    assert.ok(requests.some((r) => r.method === "PUT" && r.url.endsWith("/trunks/trunk-1")));

    // 2. Existing saved SIP credentials -> verifies and reuses without POST /credentials
    requests.length = 0;
    const reused = await ensureVobizOutboundSipCredential(
      {
        authId: "MA_TEST1234",
        authToken: "secret-token-value-123456",
        sipUsername: "saved_sip_user",
        sipPassword: "Vz!existing9@",
        sipCredentialId: "cred-uuid-1",
      },
      { ...trunk, credential_uuid: "cred-uuid-1" },
    );
    assert.equal(reused.created, false);
    assert.equal(reused.sipUsername, "saved_sip_user");
    assert.equal(reused.sipPassword, "Vz!existing9@");
    assert.equal(requests.some((r) => r.method === "POST"), false);

    // 3. forceCreate -> provisions a fresh SIP credential even if one was saved
    requests.length = 0;
    const forced = await ensureVobizOutboundSipCredential(
      {
        authId: "MA_TEST1234",
        authToken: "secret-token-value-123456",
        sipUsername: "saved_sip_user",
        sipPassword: "Vz!existing9@",
      },
      trunk,
      { forceCreate: true },
    );
    assert.equal(forced.created, true);
    assert.equal(requests.some((r) => r.method === "POST" && r.url.endsWith("/credentials")), true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
