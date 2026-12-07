import assert from "node:assert/strict";
import test from "node:test";

import {
  classifyVoicemailWithLlm,
  DEFAULT_LEGACY_VOICEMAIL_MESSAGE,
  detectDeterministicVoicemailTranscript,
  isVoicemailCallRecord,
  parseVoicemailClassification,
  resolveOutboundVoicemailPolicy,
  shouldRunLlmVoicemailCheck,
} from "../src/services/voicemailPolicy.js";
import type { llm } from "@livekit/agents";
import { normalizedCampaignOutcome } from "../src/services/callIntelligenceService.js";

test("outbound campaign DetectVoicemail flag enables hangup-first voicemail handling", () => {
  const policy = resolveOutboundVoicemailPolicy({
    callDirection: "outbound",
    voicemailHandling: false,
    voicemailAction: "leave-message",
    voicemailMessage: DEFAULT_LEGACY_VOICEMAIL_MESSAGE,
    metadata: { CampaignId: "camp_123", DetectVoicemail: true },
  });
  assert.deepEqual(policy, {
    enabled: true,
    action: "hangup",
    leaveMessageText: "",
    isCampaignCall: true,
  });
});

test("outbound campaign with DetectVoicemail false disables voicemail detection even if agent default is true", () => {
  const policy = resolveOutboundVoicemailPolicy({
    callDirection: "outbound",
    voicemailHandling: true,
    voicemailAction: "hangup",
    voicemailMessage: DEFAULT_LEGACY_VOICEMAIL_MESSAGE,
    metadata: { CampaignId: "camp_123", DetectVoicemail: false },
  });
  assert.equal(policy.enabled, false);
});

test("non-campaign outbound call with legacy default voicemail message hangs up instead of speaking", () => {
  const policy = resolveOutboundVoicemailPolicy({
    callDirection: "outbound",
    voicemailHandling: true,
    voicemailAction: "leave-message",
    voicemailMessage: DEFAULT_LEGACY_VOICEMAIL_MESSAGE,
    metadata: {},
  });
  assert.equal(policy.enabled, true);
  assert.equal(policy.action, "hangup");
  assert.equal(policy.leaveMessageText, "");
});

test("non-campaign outbound call with explicit custom leave-message preserves custom message", () => {
  const policy = resolveOutboundVoicemailPolicy({
    callDirection: "outbound",
    voicemailHandling: true,
    voicemailAction: "leave-message",
    voicemailMessage: "Hi, this is Apex Clinic calling about your appointment.",
    metadata: {},
  });
  assert.equal(policy.enabled, true);
  assert.equal(policy.action, "leave-message");
  assert.equal(policy.leaveMessageText, "Hi, this is Apex Clinic calling about your appointment.");
});

test("inbound and web calls never activate outbound voicemail detection", () => {
  assert.equal(
    resolveOutboundVoicemailPolicy({
      callDirection: "inbound",
      voicemailHandling: true,
      voicemailAction: "hangup",
      voicemailMessage: "",
      metadata: { DetectVoicemail: true },
    }).enabled,
    false,
  );
  assert.equal(
    resolveOutboundVoicemailPolicy({
      callDirection: "web",
      voicemailHandling: true,
      voicemailAction: "hangup",
      voicemailMessage: "",
      metadata: {},
    }).enabled,
    false,
  );
});

test("detects iPhone Live Voicemail and carrier greetings deterministically without false positives", () => {
  assert.equal(
    detectDeterministicVoicemailTranscript(
      "Your call has been forwarded to an automatic voice messaging system.",
    ).matched,
    true,
  );
  assert.equal(
    detectDeterministicVoicemailTranscript(
      "The person you are trying to reach is not available. At the tone, please record your message.",
    ).matched,
    true,
  );
  assert.equal(
    detectDeterministicVoicemailTranscript(
      "When you have finished recording, you may hang up.",
    ).matched,
    true,
  );
  assert.equal(
    detectDeterministicVoicemailTranscript(
      "आपके द्वारा डायल किया गया नंबर अभी व्यस्त है, कृपया थोड़ी देर बाद प्रयास करें",
    ).matched,
    true,
  );
  assert.equal(
    detectDeterministicVoicemailTranscript(
      "The number you have dialed is currently switched off or out of coverage area.",
    ).matched,
    true,
  );

  // Normal human responses must NOT match deterministically
  assert.equal(detectDeterministicVoicemailTranscript("Hello?").matched, false);
  assert.equal(detectDeterministicVoicemailTranscript("Yes, speaking. Who is this?").matched, false);
  assert.equal(detectDeterministicVoicemailTranscript("Haanji boliye, kaun bol raha hai?").matched, false);
  assert.equal(
    detectDeterministicVoicemailTranscript("I am a bit busy right now, call me tomorrow.").matched,
    false,
  );
});

test("LLM voicemail check runs only on early multi-word turns", () => {
  assert.equal(shouldRunLlmVoicemailCheck("Hello?", 1, 1000), false);
  assert.equal(
    shouldRunLlmVoicemailCheck("Hey I can't answer the phone right now, drop a message", 1, 2000),
    true,
  );
  assert.equal(
    shouldRunLlmVoicemailCheck("Hey I can't answer the phone right now, drop a message", 4, 2000),
    false,
  );
  assert.equal(
    shouldRunLlmVoicemailCheck("Hey I can't answer the phone right now, drop a message", 1, 50000),
    false,
  );
});

test("parses LLM voicemail classification responses safely", () => {
  assert.deepEqual(
    parseVoicemailClassification('{"category":"machine-vm","reason":"iPhone greeting"}'),
    { category: "machine-vm", isMachine: true, reason: "iPhone greeting" },
  );
  assert.deepEqual(
    parseVoicemailClassification('{"category":"human","reason":"caller said hello"}'),
    { category: "human", isMachine: false, reason: "caller said hello" },
  );
  assert.equal(parseVoicemailClassification("invalid response").isMachine, false);
});

test("voicemail call records are identified consistently and classified as missed outcome", () => {
  assert.equal(isVoicemailCallRecord({ voicemailDetected: true }), true);
  assert.equal(isVoicemailCallRecord({ endReason: "voicemail_detected" }), true);
  assert.equal(isVoicemailCallRecord({ tags: ["voicemail"] }), true);
  assert.equal(isVoicemailCallRecord({ voicemailDetected: false, endReason: "completed", tags: [] }), false);

  assert.equal(
    normalizedCampaignOutcome({
      structuredOutput: {},
      tags: ["voicemail"],
      transcript: "",
      voicemailDetected: true,
      status: "failed",
      endReason: "voicemail_detected",
    }),
    "missed",
  );
});

test("classifyVoicemailWithLlm short-circuits deterministic phrases and parses custom greetings", async () => {
  let called = false;
  const fakeLlm = {
    chat() {
      called = true;
      let closed = false;
      return {
        close() {
          closed = true;
        },
        async *[Symbol.asyncIterator]() {
          if (closed) return;
          yield { delta: { content: '{"category":"machine-vm","reason":"custom personal greeting"}' } };
        },
      };
    },
  } as unknown as llm.LLM;

  const deterministicResult = await classifyVoicemailWithLlm(
    fakeLlm,
    "At the tone, please record your message.",
  );
  assert.equal(deterministicResult.isMachine, true);
  assert.equal(called, false);

  const llmResult = await classifyVoicemailWithLlm(
    fakeLlm,
    "Hey this is Rahul, I am driving right now so drop what you need.",
  );
  assert.equal(called, true);
  assert.deepEqual(llmResult, {
    category: "machine-vm",
    isMachine: true,
    reason: "custom personal greeting",
  });
});
