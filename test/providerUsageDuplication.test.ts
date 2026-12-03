import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import test, { type TestContext } from "node:test";

import { initializeLogger, ModelUsageCollector, tts, type TTSMetrics } from "@livekit/agents";
import * as deepgram from "@livekit/agents-plugin-deepgram";
import * as elevenlabs from "@livekit/agents-plugin-elevenlabs";
import * as google from "@livekit/agents-plugin-google";
import * as openai from "@livekit/agents-plugin-openai";

import { AzureTTS } from "../src/services/azureTtsService.js";
import { LowLatencyTtsStreamAdapter } from "../src/services/lowLatencyTtsService.js";
import { MurfTTS } from "../src/services/murfTtsService.js";

initializeLogger({ pretty: false });

const sentences = ["Hello, I am calling from Innovative Realtors.", "Would you like to arrange a site visit?"];
const pcm = new Uint8Array(4800); // 100 ms at 24 kHz, mono, 16-bit.

type ProviderFixture = {
  provider: tts.TTS;
  requestCount: () => number;
};

function fetchFixture(t: TestContext, provider: tts.TTS): ProviderFixture {
  let requests = 0;
  t.mock.method(globalThis, "fetch", async () => {
    requests++;
    return new Response(pcm.slice(), { status: 200, headers: { "content-type": "audio/pcm" } });
  });
  return { provider, requestCount: () => requests };
}

const providers: Array<{ name: string; create: (t: TestContext) => ProviderFixture }> = [
  ...["tts-1", "tts-1-hd", "gpt-4o-mini-tts"].map((model) => ({
    name: `OpenAI ${model}`,
    create: () => {
      let requests = 0;
      const client = { audio: { speech: { create: async () => {
        requests++;
        return new Response(pcm.slice());
      } } } };
      return {
        provider: new openai.TTS({ model, client: client as never }),
        requestCount: () => requests,
      };
    },
  })),
  ...["gemini-2.5-flash-preview-tts", "gemini-2.5-pro-preview-tts"].map((model) => ({
    name: `Gemini ${model}`,
    create: (t: TestContext) => {
      const provider = new google.beta.TTS({ apiKey: "mock-key", model, vertexai: false });
      let requests = 0;
      t.mock.method(provider.client.models, "generateContentStream", async function* () {
        requests++;
        yield { candidates: [{ content: { parts: [{ inlineData: {
          data: Buffer.from(pcm).toString("base64"), mimeType: "audio/pcm;rate=24000",
        } }] } }] };
      });
      return { provider, requestCount: () => requests };
    },
  })),
  ...["aura-asteria-en", "aura-2-thalia-en"].map((model) => ({
    name: `Deepgram ${model}`,
    create: (t: TestContext) => {
      let requests = 0;
      const replacement = t.mock.method(https, "request", (_options: unknown, onResponse: (response: unknown) => void) => {
        requests++;
        const request = new EventEmitter() as EventEmitter & { write: () => void; end: () => void };
        request.write = () => undefined;
        request.end = () => queueMicrotask(() => {
          const response = Object.assign(new EventEmitter(), { statusCode: 200 });
          onResponse(response);
          response.emit("data", Buffer.from(pcm));
          response.emit("close");
        });
        return request;
      });
      syncBuiltinESMExports();
      t.after(() => { replacement.mock.restore(); syncBuiltinESMExports(); });
      return {
        provider: new deepgram.TTS({ apiKey: "mock-key", model, sampleRate: 24000 }),
        requestCount: () => requests,
      };
    },
  })),
  ...["eleven_v3", "eleven_v3_conversational"].map((model) => ({
    name: `ElevenLabs ${model} HTTP`,
    create: (t: TestContext) => {
      const provider = new elevenlabs.TTS({ apiKey: "mock-key", model, encoding: "pcm_24000" });
      provider.capabilities.streaming = false; // Same route as createTts in agent.ts.
      return fetchFixture(t, provider);
    },
  })),
  {
    name: "Azure Neural HTTP",
    create: (t) => fetchFixture(t, new AzureTTS({ apiKey: "mock-key", voice: "en-US-JennyNeural" })),
  },
  {
    name: "Murf Falcon HTTP",
    create: (t) => fetchFixture(t, new MurfTTS({ apiKey: "mock-key", model: "falcon-2.1" })),
  },
];

for (const entry of providers) {
  test(`${entry.name}: one usage metric per HTTP synthesis request`, async (t) => {
    const fixture = entry.create(t);
    const adapter = new LowLatencyTtsStreamAdapter(fixture.provider);
    const collector = new ModelUsageCollector();
    const metrics: TTSMetrics[] = [];
    adapter.on("metrics_collected", (metric) => { metrics.push(metric); collector.collect(metric); });
    t.after(() => adapter.close());
    const stream = adapter.stream();
    t.after(() => stream.close());
    stream.pushText(sentences.join(" "));
    stream.endInput();
    let samples = 0;
    for await (const event of stream) {
      if (event !== tts.SynthesizeStream.END_OF_STREAM) samples += event.frame.samplesPerChannel;
    }

    assert.equal(fixture.requestCount(), 2);
    assert.equal(samples, 4800);
    assert.equal(metrics.length, fixture.requestCount());
    assert.ok(metrics.every((metric) => !metric.streamed));
    const usage = collector.flatten();
    assert.equal(usage.length, 1);
    assert.equal(usage[0].type, "tts_usage");
    if (usage[0].type !== "tts_usage") throw new Error("Expected TTS usage");
    assert.equal(usage[0].charactersCount, sentences.reduce((sum, text) => sum + text.length, 0));
    assert.equal(usage[0].audioDurationMs, 200);
    assert.equal(usage[0].provider, fixture.provider.provider);
    assert.equal(usage[0].model, fixture.provider.model);
  });
}
