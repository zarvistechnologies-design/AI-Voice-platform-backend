import assert from "node:assert/strict";
import test from "node:test";

import {
  isOpenAiGpt41Family,
  needsComplexVoiceReasoning,
  providerLatencyTransports,
  realtimeEndSilenceMs,
  resolveGeminiVoiceThinking,
  resolveOpenAiVoiceReasoningEffort,
  resolvePipelineTurnStrategy,
  resolveSarvamVoiceReasoningEffort,
  shouldUseOpenAiResponsesWebSocket,
  supportsOpenAiCurrentTurnReasoningContext,
  supportsOpenAiPromptCacheKey,
  supportsAdaptivePipelineInterruptions,
  voiceTurnNeedsToolResultReasoning,
} from "../src/services/voiceLatencyPolicy.js";

test("realtime fast quiet turns shorten only the minimum silence window", () => {
  for (const [provider, fast, normal] of [["gemini", 250, 300], ["openai", 180, 200]] as const) {
    assert.equal(realtimeEndSilenceMs(provider, 50, true), fast);
    assert.equal(realtimeEndSilenceMs(provider, 50, false), normal);
    assert.equal(realtimeEndSilenceMs(provider, 400, true), 400);
  }
});

test("uses Deepgram Flux endpointing instead of adding a second VAD wait", () => {
  assert.equal(resolvePipelineTurnStrategy({
    sttProvider: "deepgram",
    sttModel: "flux-general-en",
    languageCodes: ["en-IN"],
  }), "flux_stt");
});

test("uses Sarvam Realtime provider endpointing without changing the legacy path", () => {
  assert.equal(resolvePipelineTurnStrategy({
    sttProvider: "sarvam",
    sttModel: "saaras:v3",
    languageCodes: ["en-IN", "ta-IN"],
    sarvamRealtimeSttEnabled: true,
  }), "provider_stt");
  assert.equal(resolvePipelineTurnStrategy({
    sttProvider: "sarvam",
    sttModel: "saaras:v3-realtime",
    languageCodes: [],
    multilingualWithoutLanguageAllowlist: true,
  }), "provider_stt");
  assert.equal(resolvePipelineTurnStrategy({
    sttProvider: "sarvam",
    sttModel: "saaras:v3",
    languageCodes: ["en-IN", "ta-IN"],
  }), "vad");
});

test("uses ElevenLabs Scribe provider endpointing", () => {
  assert.equal(resolvePipelineTurnStrategy({
    sttProvider: "elevenlabs",
    sttModel: "scribe_v2_realtime",
    languageCodes: ["en-IN"],
  }), "provider_stt");
});

test("uses Cartesia Ink turn detection without adding a local VAD wait", () => {
  assert.equal(resolvePipelineTurnStrategy({
    sttProvider: "cartesia",
    sttModel: "ink-2",
    languageCodes: ["en-IN"],
  }), "provider_stt");
});

test("uses Azure Speech turn detection without adding a local VAD wait", () => {
  assert.equal(resolvePipelineTurnStrategy({
    sttProvider: "azure",
    sttModel: "azure-speech-stt",
    languageCodes: ["en-US"],
  }), "provider_stt");
});

test("uses semantic audio endpointing only for supported language allowlists", () => {
  assert.equal(resolvePipelineTurnStrategy({
    sttProvider: "openai",
    sttModel: "gpt-4o-mini-transcribe",
    languageCodes: ["en-IN", "hi-IN"],
  }), "semantic_audio");
  assert.equal(resolvePipelineTurnStrategy({
    sttProvider: "sarvam",
    sttModel: "saaras:v3",
    languageCodes: ["en-IN", "ta-IN"],
  }), "vad");
  assert.equal(resolvePipelineTurnStrategy({
    sttProvider: "openai",
    sttModel: "gpt-4o-mini-transcribe",
    languageCodes: ["en-IN"],
    multilingualWithoutLanguageAllowlist: true,
  }), "vad");
});

test("enables adaptive interruptions only for word-aligned streaming STT", () => {
  assert.equal(supportsAdaptivePipelineInterruptions("deepgram"), true);
  assert.equal(supportsAdaptivePipelineInterruptions("elevenlabs"), true);
  assert.equal(supportsAdaptivePipelineInterruptions("elevenlabs", "scribe_v2"), false);
  assert.equal(supportsAdaptivePipelineInterruptions("openai"), false);
  assert.equal(supportsAdaptivePipelineInterruptions("sarvam"), false);
});

test("describes the effective low-latency transports for every pipeline provider", () => {
  assert.deepEqual(providerLatencyTransports({
    llmProvider: "openai",
    sttProvider: "openai",
    ttsProvider: "openai",
    sttModel: "gpt-4o-mini-transcribe",
    ttsModel: "gpt-4o-mini-tts",
    useOpenAiResponsesWebSocket: true,
  }), {
    llmTransport: "responses_websocket",
    sttTransport: "realtime_websocket",
    ttsTransport: "http_audio_stream",
  });

  assert.deepEqual(providerLatencyTransports({
    llmProvider: "openai",
    sttProvider: "elevenlabs",
    ttsProvider: "elevenlabs",
    sttModel: "scribe_v2_medical",
    ttsModel: "eleven_v3_conversational",
  }), {
    llmTransport: "http_stream",
    sttTransport: "vad_segmented_http",
    ttsTransport: "http_audio_stream",
  });

  assert.deepEqual(providerLatencyTransports({
    llmProvider: "openai",
    sttProvider: "cartesia",
    ttsProvider: "cartesia",
    sttModel: "ink-2",
    ttsModel: "sonic-3.6",
  }), {
    llmTransport: "http_stream",
    sttTransport: "realtime_websocket",
    ttsTransport: "persistent_multistream_websocket",
  });

  assert.deepEqual(providerLatencyTransports({
    llmProvider: "gemini",
    sttProvider: "elevenlabs",
    ttsProvider: "elevenlabs",
    sttModel: "scribe_v2_realtime",
    ttsModel: "eleven_flash_v2_5",
  }), {
    llmTransport: "generate_content_stream",
    sttTransport: "realtime_websocket",
    ttsTransport: "persistent_multistream_websocket",
  });

  assert.deepEqual(providerLatencyTransports({
    llmProvider: "sarvam",
    sttProvider: "sarvam",
    ttsProvider: "sarvam",
    sttModel: "saaras:v3",
    ttsModel: "bulbul:v3",
    sarvamRealtimeSttEnabled: true,
  }), {
    llmTransport: "openai_compatible_http_stream",
    sttTransport: "realtime_websocket_with_legacy_fallback",
    ttsTransport: "websocket_per_turn",
  });

  assert.equal(providerLatencyTransports({
    llmProvider: "inception",
    sttProvider: "deepgram",
    ttsProvider: "elevenlabs",
  }).llmTransport, "openai_compatible_http_stream");

  assert.equal(providerLatencyTransports({
    llmProvider: "sarvam",
    sttProvider: "sarvam",
    ttsProvider: "sarvam",
  }).sttTransport, "legacy_websocket_final_only");

  assert.deepEqual(providerLatencyTransports({
    llmProvider: "openai",
    sttProvider: "openai",
    sttModel: "whisper-1",
    ttsProvider: "elevenlabs",
    ttsModel: "eleven_v3",
  }), {
    llmTransport: "http_stream",
    sttTransport: "vad_segmented_http",
    ttsTransport: "http_audio_stream",
  });

  assert.deepEqual(providerLatencyTransports({
    llmProvider: "azure",
    sttProvider: "azure",
    ttsProvider: "azure",
    sttModel: "azure-speech-stt",
    ttsModel: "azure-neural",
  }), {
    llmTransport: "http_stream",
    sttTransport: "realtime_websocket",
    ttsTransport: "http_audio_stream",
  });
});

test("balances GPT-5-family reasoning against voice TTFT", () => {
  assert.equal(resolveOpenAiVoiceReasoningEffort({
    model: "gpt-5.6-luna",
    configuredEffort: "auto",
    needsReasoning: false,
  }), "none");
  assert.equal(resolveOpenAiVoiceReasoningEffort({
    model: "gpt-5.6-luna",
    configuredEffort: "auto",
    needsReasoning: true,
  }), "low");
  assert.equal(resolveOpenAiVoiceReasoningEffort({
    model: "gpt-5.2",
    configuredEffort: "auto",
    needsReasoning: false,
  }), "none");
  assert.equal(resolveOpenAiVoiceReasoningEffort({
    model: "gpt-5-mini",
    configuredEffort: "auto",
    needsReasoning: false,
  }), "minimal");
  assert.equal(resolveOpenAiVoiceReasoningEffort({
    model: "gpt-4.1-mini",
    configuredEffort: "auto",
    needsReasoning: true,
  }), undefined);
});

test("enables bounded Gemini and Sarvam reasoning for complex voice agents", () => {
  assert.equal(needsComplexVoiceReasoning({
    knowledgeSourceCount: 0,
    hasLiveTools: false,
    calendarEnabled: false,
    sheetsEnabled: false,
    transferEnabled: false,
    dtmfEnabled: false,
  }), false);
  assert.equal(needsComplexVoiceReasoning({
    knowledgeSourceCount: 0,
    hasLiveTools: true,
    calendarEnabled: false,
    sheetsEnabled: false,
    transferEnabled: false,
    dtmfEnabled: false,
  }), true);

  assert.deepEqual(resolveGeminiVoiceThinking({
    model: "gemini-2.5-flash",
    needsReasoning: false,
  }), { kind: "budget", value: 0 });
  assert.deepEqual(resolveGeminiVoiceThinking({
    model: "gemini-2.5-flash",
    needsReasoning: true,
  }), { kind: "budget", value: 512 });
  assert.deepEqual(resolveGeminiVoiceThinking({
    model: "gemini-3-flash-preview",
    needsReasoning: false,
  }), { kind: "level", value: "minimal" });
  assert.deepEqual(resolveGeminiVoiceThinking({
    model: "gemini-3-flash-preview",
    needsReasoning: true,
  }), { kind: "level", value: "low" });
  assert.equal(resolveSarvamVoiceReasoningEffort(false), null);
  assert.equal(resolveSarvamVoiceReasoningEffort(true), "low");
});

test("uses slow reasoning only for the immediate continuation after a tool result", () => {
  assert.equal(voiceTurnNeedsToolResultReasoning([
    { type: "message", role: "system" },
    { type: "message", role: "user" },
  ]), false);
  assert.equal(voiceTurnNeedsToolResultReasoning([
    { type: "message", role: "user" },
    { type: "function_call" },
    { type: "function_call_output" },
  ]), true);
  assert.equal(voiceTurnNeedsToolResultReasoning([
    { type: "message", role: "user" },
    { type: "function_call" },
    { type: "function_call_output" },
    { type: "message", role: "developer" },
  ]), true);
  assert.equal(voiceTurnNeedsToolResultReasoning([
    { type: "function_call_output" },
    { type: "message", role: "assistant" },
    { type: "message", role: "user" },
  ]), false);
});

test("uses Responses WebSocket only against the official compatible endpoint", () => {
  assert.equal(shouldUseOpenAiResponsesWebSocket({
    model: "gpt-5.4",
    baseUrl: "https://api.openai.com/v1",
    enabled: true,
  }), true);
  assert.equal(shouldUseOpenAiResponsesWebSocket({
    model: "gpt-5-mini",
    baseUrl: "https://api.openai.com/v1",
    enabled: true,
  }), true);
  assert.equal(shouldUseOpenAiResponsesWebSocket({
    model: "gpt-5.6-luna",
    baseUrl: "https://api.openai.com/v1",
    enabled: true,
  }), true);
  assert.equal(shouldUseOpenAiResponsesWebSocket({
    model: "gpt-5.6-luna",
    baseUrl: "https://gateway.example.com/v1",
    enabled: true,
  }), false);
  assert.equal(shouldUseOpenAiResponsesWebSocket({
    model: "gpt-4.1-mini",
    baseUrl: "https://api.openai.com/v1",
    enabled: true,
  }), true);
  assert.equal(shouldUseOpenAiResponsesWebSocket({
    model: "gpt-4.1-2025-04-14",
    baseUrl: "https://api.openai.com/v1",
    enabled: true,
  }), true);
  assert.equal(shouldUseOpenAiResponsesWebSocket({
    model: "gpt-4o",
    baseUrl: "https://api.openai.com/v1",
    enabled: true,
  }), false);
  assert.equal(supportsOpenAiPromptCacheKey("https://api.openai.com/v1"), true);
  assert.equal(supportsOpenAiPromptCacheKey("https://gateway.example.com/v1"), false);
  assert.equal(supportsOpenAiPromptCacheKey("not-a-url"), false);
  assert.equal(supportsOpenAiCurrentTurnReasoningContext("gpt-5.6-luna"), true);
  assert.equal(supportsOpenAiCurrentTurnReasoningContext("gpt-5.4"), false);
  assert.equal(isOpenAiGpt41Family("gpt-4.1"), true);
  assert.equal(isOpenAiGpt41Family("GPT-4.1-mini"), true);
  assert.equal(isOpenAiGpt41Family("gpt-4.1-nano"), true);
  assert.equal(isOpenAiGpt41Family("gpt-4o"), false);
});

test("assigns every selectable GPT pipeline family a compatible voice transport", () => {
  const gpt5Models = [
    "gpt-5.6-luna",
    "gpt-5.4",
    "gpt-5.2",
    "gpt-5.1",
    "gpt-5",
    "gpt-5-mini",
    "gpt-5-nano",
  ];
  const gpt41Models = [
    "gpt-4.1",
    "gpt-4.1-mini",
    "gpt-4.1-nano",
  ];
  const chatCompletionsModels = [
    "gpt-4o",
    "gpt-4o-mini",
    "gpt-4-turbo",
    "gpt-4",
    "gpt-3.5-turbo",
  ];

  for (const model of gpt5Models) {
    assert.equal(shouldUseOpenAiResponsesWebSocket({
      model,
      baseUrl: "https://api.openai.com/v1",
      enabled: true,
    }), true, `${model} should use the persistent Responses transport`);
    assert.notEqual(resolveOpenAiVoiceReasoningEffort({
      model,
      configuredEffort: "auto",
      needsReasoning: false,
    }), undefined, `${model} should receive an explicit low-latency reasoning setting`);
  }

  for (const model of gpt41Models) {
    assert.equal(shouldUseOpenAiResponsesWebSocket({
      model,
      baseUrl: "https://api.openai.com/v1",
      enabled: true,
    }), true, `${model} should use the prewarmed Responses transport`);
    assert.equal(resolveOpenAiVoiceReasoningEffort({
      model,
      configuredEffort: "auto",
      needsReasoning: false,
    }), undefined, `${model} must omit reasoning parameters`);
  }

  for (const model of chatCompletionsModels) {
    assert.equal(shouldUseOpenAiResponsesWebSocket({
      model,
      baseUrl: "https://api.openai.com/v1",
      enabled: true,
    }), false, `${model} should keep the mature HTTP streaming transport`);
    assert.equal(resolveOpenAiVoiceReasoningEffort({
      model,
      configuredEffort: "auto",
      needsReasoning: false,
    }), undefined, `${model} must not receive unsupported reasoning parameters`);
  }
});
