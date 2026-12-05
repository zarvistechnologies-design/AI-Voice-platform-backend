import assert from "node:assert/strict";
import test from "node:test";
import { availableModelIds, isShutdownModel, normalizeOpenAILlmModel } from "../src/services/shutdownModels.js";
import { modelCatalog, normalizeOpenAIRealtimeModel, normalizeGeminiRealtimeModel, normalizeSarvamTtsModel, resolveSarvamSpeaker } from "../src/services/modelCatalog.js";
import { missingPricingForModel } from "../src/services/modelPricingService.js";

test("published catalogs exclude confirmed shutdown models", () => {
  for (const providers of Object.values(modelCatalog)) {
    for (const provider of providers) {
      for (const model of provider.models) {
        assert.equal(isShutdownModel(provider.provider, model), false, `${provider.provider}/${model}`);
      }
    }
  }
  assert.deepEqual(availableModelIds("openai", ["gpt-4", "gpt-4.1-mini"]), ["gpt-4.1-mini"]);
});

test("deprecated but still-serving models remain selectable", () => {
  for (const [category, providerId, model] of [
    ["llm", "openai", "gpt-5"],
    ["llm", "openai", "gpt-5.1"],
    ["llm", "openai", "gpt-4o-mini"],
    ["llm", "openai", "gpt-4.1-mini"],
    ["stt", "openai", "whisper-1"],
    ["tts", "openai", "gpt-4o-mini-tts"],
    ["tts", "openai", "tts-1"],
    ["tts", "gemini", "gemini-3.1-flash-tts-preview"],
    ["tts", "elevenlabs", "eleven_turbo_v2_5"],
    ["stt", "elevenlabs", "scribe_v1"],
    ["llm", "gemini", "gemini-2.5-flash"],
    ["llm", "azure", "gpt-4o-mini"],
  ] as const) {
    assert.ok(modelCatalog[category].some((provider) => provider.provider === providerId && provider.models.includes(model)), `${providerId}/${model}`);
  }
  assert.equal(isShutdownModel("openai", "gpt-4o-2024-05-13"), true);
  assert.equal(isShutdownModel("openai", "gpt-4o-2024-11-20"), false);
  assert.equal(isShutdownModel("openai", "gpt-realtime-mini"), false);
});

test("saved shutdown models resolve to working models and a compatible Sarvam voice", () => {
  assert.equal(normalizeOpenAIRealtimeModel("gpt-4o-mini-realtime-preview"), "gpt-realtime-2.1-mini");
  assert.equal(normalizeGeminiRealtimeModel("gemini-2.0-flash-live-001"), "gemini-3.1-flash-live-preview");
  assert.equal(normalizeOpenAILlmModel("gpt-4.1-nano"), "gpt-4.1-mini");
  assert.equal(normalizeOpenAILlmModel("gpt-4o-mini"), "gpt-4o-mini");
  assert.equal(normalizeSarvamTtsModel("bulbul:v2"), "bulbul:v3");
  assert.equal(resolveSarvamSpeaker("anushka", "bulbul:v2"), "shubh");
  assert.equal(missingPricingForModel("tts", "sarvam", "bulbul:v2"), null);
  assert.equal(missingPricingForModel("llm", "openai", "gpt-4"), null);
});
