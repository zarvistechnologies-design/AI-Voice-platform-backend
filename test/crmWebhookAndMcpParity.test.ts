import assert from "node:assert/strict";
import test from "node:test";
import { Types } from "mongoose";

import { CallDetailRecordModel } from "../src/models/CallDetailRecord.js";
import { interpolateWebhookUrl } from "../src/services/agentToolService.js";
import { assistantToolDefinitions, runAssistantTool } from "../src/services/assistantToolService.js";
import { runMcpParityTool } from "../src/services/mcpParityToolService.js";
import { webhookData } from "../src/services/outboundWebhookService.js";
import { HttpError } from "../src/utils/httpError.js";

test("interpolateWebhookUrl fills single and double brace variables in path and query while preserving origin", () => {
  const raw = "https://crm.example.com/webhooks/{{lead_key}}/event/{d_check}?lead_key={{lead_key}}&d_check={d_check}&static=ok";
  const resolved = interpolateWebhookUrl(raw, {
    call_id: "call_123",
    customFields: {
      lead_key: "BF-9988/A",
      d_check: "PASS 1",
    },
  });

  const parsed = new URL(resolved);
  assert.equal(parsed.origin, "https://crm.example.com");
  assert.equal(parsed.pathname, "/webhooks/BF-9988%2FA/event/PASS%201");
  assert.equal(parsed.searchParams.get("lead_key"), "BF-9988/A");
  assert.equal(parsed.searchParams.get("d_check"), "PASS 1");
  assert.equal(parsed.searchParams.get("static"), "ok");
});

test("interpolateWebhookUrl leaves unknown placeholders untouched and never alters host", () => {
  const raw = "https://{{evil}}.example.com/hook?a={{missing}}&b={{lead_key}}";
  const resolved = interpolateWebhookUrl(raw, {
    evil: "attacker.org",
    metadata: { lead_key: "LK-42" },
  });
  const parsed = new URL(resolved);
  assert.equal(parsed.hostname, "{{evil}}.example.com");
  assert.equal(parsed.searchParams.get("a"), "{{missing}}");
  assert.equal(parsed.searchParams.get("b"), "LK-42");
});

test("CallDetailRecordModel and webhookData preserve campaign customFields and metadata", () => {
  const doc = new CallDetailRecordModel({
    ownerId: new Types.ObjectId().toString(),
    agentId: new Types.ObjectId(),
    livekitRoomName: "outbound-call-test-room",
    direction: "outbound",
    callerNumber: "+911122334455",
    calledNumber: "+919988776655",
    campaignId: new Types.ObjectId(),
    campaignLeadId: new Types.ObjectId(),
    customFields: { lead_key: "BF-1001", d_check: "VERIFIED", city: "Mumbai" },
    metadata: { offer_bank: "HDFC", LeadName: "Asha" },
    structuredOutput: { ai_status: "Interested", callback_time: "2026-12-08T10:00:00+05:30" },
  });

  const payload = webhookData(doc.toObject()) as Record<string, unknown>;
  assert.deepEqual(payload.customFields, { lead_key: "BF-1001", d_check: "VERIFIED", city: "Mumbai" });
  assert.deepEqual(payload.metadata, { offer_bank: "HDFC", LeadName: "Asha" });
  assert.deepEqual(payload.structuredOutput, { ai_status: "Interested", callback_time: "2026-12-08T10:00:00+05:30" });
});

test("assistantToolDefinitions and MCP parity expose calls, campaigns, extended update_agent, webhooks, KB, and billing", () => {
  const names = new Set(assistantToolDefinitions.map((item) => item.function.name));
  for (const expected of [
    "start_outbound_call",
    "create_campaign",
    "add_campaign_contacts",
    "control_campaign",
    "add_agent_knowledge",
    "list_webhooks",
    "create_webhook",
    "delete_webhook",
    "get_billing_summary",
  ]) {
    assert.ok(names.has(expected), `${expected} should be defined`);
  }

  const updateAgent = assistantToolDefinitions.find((item) => item.function.name === "update_agent");
  assert.ok(updateAgent);
  const props = updateAgent.function.parameters.properties as Record<string, unknown>;
  for (const field of [
    "pipelineMode",
    "realtimeProvider",
    "realtimeModel",
    "llmModel",
    "sttModel",
    "ttsModel",
    "voice",
    "voiceSpeed",
    "interruptionSensitivity",
    "behavior",
    "analysisPlan",
    "endOfCallWebhook",
    "prefetchWebhook",
  ]) {
    assert.ok(field in props, `update_agent should expose ${field}`);
  }
});

test("MCP parity tools enforce input validation cleanly before DB writes", async () => {
  const orgId = new Types.ObjectId().toString();
  const deps = {
    assertReadAccess: async () => undefined,
    assertWriteAccess: async () => null,
    getSubscription: async () => null,
  };

  await assert.rejects(
    async () => runMcpParityTool(orgId, "create_webhook", { url: "ftp://invalid.example.com" }, deps),
    (err: unknown) => err instanceof HttpError && err.statusCode === 400 && /HTTP or HTTPS/i.test(err.message),
  );

  await assert.rejects(
    async () => runMcpParityTool(orgId, "create_webhook", { url: "https://crm.example.com/hook", events: ["bogus.event"] }, deps),
    (err: unknown) => err instanceof HttpError && err.statusCode === 400,
  );

  await assert.rejects(
    async () => runMcpParityTool(orgId, "delete_webhook", { webhookId: "not-an-id" }, deps),
    (err: unknown) => err instanceof HttpError && err.statusCode === 400,
  );

  await assert.rejects(
    async () => runAssistantTool(orgId, "nonexistent_tool", "{}"),
    (err: unknown) => err instanceof HttpError && err.statusCode === 400,
  );
});
