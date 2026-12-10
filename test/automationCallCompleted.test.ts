import assert from "node:assert/strict";
import test from "node:test";
import { validateAutomation, type AutomationGraph } from "../src/services/automationDefinitionService.js";
import { extractCallAutomationContext } from "../src/services/automationRuntimeService.js";

const baseGraph: AutomationGraph = {
  schemaVersion: 1,
  nodes: [
    { id: "start", type: "trigger", title: "Start", x: 0, y: 0, config: { event: "call_completed", callDirection: "all", agentId: "all", phoneNumberId: "all", campaignId: "all", consentConfirmed: "true" } },
    { id: "decision", type: "decision", title: "Decide", x: 300, y: 0, config: { agentGoal: "Route interested callers." } },
    { id: "yes", type: "end", title: "Qualified", x: 600, y: 0, config: {} },
    { id: "later", type: "end", title: "Callback", x: 600, y: 150, config: {} },
    { id: "no", type: "end", title: "Declined", x: 600, y: 300, config: {} },
    { id: "unknown", type: "end", title: "Review", x: 600, y: 450, config: {} },
  ],
  edges: [
    { id: "a", source: "start", target: "decision", sourceHandle: "default" },
    { id: "b", source: "decision", target: "yes", sourceHandle: "interested" },
    { id: "c", source: "decision", target: "later", sourceHandle: "callback" },
    { id: "d", source: "decision", target: "no", sourceHandle: "not_interested" },
    { id: "e", source: "decision", target: "unknown", sourceHandle: "unknown" },
  ],
};

test("call_completed trigger validates direction, filters, and consent", async () => {
  assert.deepEqual(await validateAutomation("workspace", baseGraph), []);

  const invalid: AutomationGraph = {
    ...baseGraph,
    nodes: [
      { id: "start", type: "trigger", title: "Start", x: 0, y: 0, config: { event: "call_completed", callDirection: "invalid" } },
      ...baseGraph.nodes.slice(1),
    ],
  };
  const issues = await validateAutomation("workspace", invalid);
  assert.ok(issues.some((issue) => issue.message.includes("All calls, Inbound only, or Outbound")));
  assert.ok(issues.some((issue) => issue.message.includes("Confirm that callers")));
});

test("extractCallAutomationContext builds outcome and transcript summary", () => {
  const ctx = extractCallAutomationContext({
    _id: "call_123",
    status: "completed",
    transcript: [
      { role: "assistant", text: "Hello, how can I help?" },
      { role: "user", text: "Please send office location on WhatsApp." },
    ],
    structuredOutput: { summary: "Caller asked for location on WhatsApp." },
  });
  assert.equal(ctx.callId, "call_123");
  assert.ok(ctx.callSummary?.includes("Caller asked for location on WhatsApp."));
  assert.ok(ctx.callSummary?.includes("Customer: Please send office location on WhatsApp."));
});
