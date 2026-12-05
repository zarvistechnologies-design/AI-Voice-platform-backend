import assert from "node:assert/strict";
import test from "node:test";
import { env } from "../src/config/env.js";
import { voiceLanguages } from "../src/services/modelCatalog.js";
import { createVoicePreview, resolveVoicePreviewText } from "../src/services/voicePreviewService.js";

test("preview uses the selected language, with explicit text taking priority", () => {
  const english = resolveVoicePreviewText({ language: "English" });
  for (const option of voiceLanguages) {
    const sample = resolveVoicePreviewText({ language: option.value });
    assert.equal(sample, resolveVoicePreviewText({ language: option.code }));
    if (!["en", "unknown"].includes(option.code.split("-")[0]!)) assert.notEqual(sample, english, option.value);
  }
  assert.match(resolveVoicePreviewText({ language: "Hindi", text: " " }), /नमस्ते/);
  assert.equal(resolveVoicePreviewText({ language: "Hindi", text: " Custom   line " }), "Custom line");
});

test("ElevenLabs preview synthesizes the chosen Hindi voice and settings", async (t) => {
  const previousKey = env.elevenLabsApiKey;
  env.elevenLabsApiKey = "preview-test";
  t.after(() => { env.elevenLabsApiKey = previousKey; });
  const requests: Array<{ url: string; body: any }> = [];
  t.mock.method(globalThis, "fetch", async (url: URL | string, init: RequestInit) => {
    requests.push({ url: String(url), body: JSON.parse(String(init.body)) });
    return new Response(new Uint8Array(4800), { headers: { "Content-Type": "audio/pcm" } });
  });
  const audio = await createVoicePreview({
    mode: "pipeline", provider: "elevenlabs", model: "eleven_flash_v2_5",
    voice: "selected-voice", language: "Hindi", voiceSpeed: 0.9,
  });
  assert.equal(audio.toString("ascii", 0, 4), "RIFF");
  assert.equal(requests.length, 1);
  const request = requests[0]!;
  assert.match(request.url, /text-to-speech\/selected-voice/);
  assert.match(request.body.text, /नमस्ते/);
  assert.equal(request.body.model_id, "eleven_flash_v2_5");
  assert.equal(request.body.language_code, "hi");
  assert.equal(request.body.voice_settings.speed, 0.9);
});
