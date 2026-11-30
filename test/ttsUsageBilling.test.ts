import assert from "node:assert/strict";
import { once } from "node:events";
import test, { type TestContext } from "node:test";

import {
  initializeLogger,
  ModelUsageCollector,
  tts,
  type APIConnectOptions,
  type TTSMetrics,
} from "@livekit/agents";
import { AudioFrame } from "@livekit/rtc-node";

import { LowLatencyTtsStreamAdapter, type HttpTtsBufferOptions } from "../src/services/lowLatencyTtsService.js";
import { calculateCallCost } from "../src/services/modelPricingService.js";
import { MurfTTS } from "../src/services/murfTtsService.js";

initializeLogger({ pretty: false });

function murfFixture(t: TestContext, bufferOptions: HttpTtsBufferOptions = {}) {
  const requestedTexts: string[] = [];
  const requestedAt: number[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    requestedTexts.push(JSON.parse(String(init.body)).text);
    requestedAt.push(performance.now());
    // 100 ms of 24 kHz, mono, 16-bit PCM for each actual provider request.
    return new Response(new Uint8Array(4800), { status: 200 });
  });
  const provider = new MurfTTS({ apiKey: "mock-key", voice: "en-IN-isha" });
  const adapter = new LowLatencyTtsStreamAdapter(provider, bufferOptions);
  const collector = new ModelUsageCollector();
  const metrics: TTSMetrics[] = [];
  adapter.on("metrics_collected", (metric) => {
    metrics.push(metric);
    collector.collect(metric);
  });
  t.after(() => adapter.close());
  return { adapter, provider, requestedTexts, requestedAt, collector, metrics };
}

async function drain(stream: tts.SynthesizeStream) {
  let audioSamples = 0;
  for await (const event of stream) {
    if (event !== tts.SynthesizeStream.END_OF_STREAM) {
      audioSamples += event.frame.samplesPerChannel;
    }
  }
  return audioSamples;
}

function assertMurfUsage(fixture: ReturnType<typeof murfFixture>) {
  const expectedCharacters = fixture.requestedTexts.reduce((sum, text) => sum + text.length, 0);
  const usage = fixture.collector.flatten();
  assert.equal(usage.length, 1);
  assert.equal(usage[0].type, "tts_usage");
  if (usage[0].type !== "tts_usage") throw new Error("Expected TTS usage");
  assert.equal(usage[0].provider, "Murf");
  assert.equal(usage[0].model, "falcon-2.1");
  assert.equal(usage[0].charactersCount, expectedCharacters);
  assert.equal(usage[0].audioDurationMs, fixture.requestedTexts.length * 100);
  assert.equal(fixture.metrics.length, fixture.requestedTexts.length);

  const cost = calculateCallCost({
    llmProvider: "", llmModel: "", llmInputTokens: 0, llmOutputTokens: 0, llmTokens: 0,
    sttProvider: "", sttModel: "", sttSeconds: 0,
    ttsProvider: "murf", ttsModel: "falcon-2.1", ttsVoice: "en-IN-isha",
    ttsCharacters: expectedCharacters, ttsAudioSeconds: fixture.requestedTexts.length / 10,
    durationSeconds: 0, modelUsage: usage,
  });
  assert.equal(cost.tts, Math.round(expectedCharacters * 10) / 1_000_000);
}

test("Murf streaming bills only synthesized sentences, without the wrapper's duplicate usage", async (t) => {
  const fixture = murfFixture(t);
  const stream = fixture.adapter.stream();
  t.after(() => stream.close());
  stream.pushText("Hello, I am calling from Innovative Realtors. Would you like to arrange a site visit?");
  stream.endInput();

  const samples = await drain(stream);
  assert.equal(fixture.requestedTexts.length, 2);
  assert.equal(samples, 4800);
  assertMurfUsage(fixture);
});

test("separate flushes and concurrent streams each count provider usage once", async (t) => {
  const fixture = murfFixture(t);
  const first = fixture.adapter.stream();
  const second = fixture.adapter.stream();
  t.after(() => { first.close(); second.close(); });
  const finished = Promise.all([drain(first), drain(second)]);
  const firstRequest = once(fixture.adapter, "metrics_collected");
  first.pushText("Please hold while I check");
  first.flush();
  await firstRequest;
  first.pushText("Your appointment is ready");
  first.endInput();
  second.pushText("We can help you today.");
  second.endInput();

  const samples = await finished;
  assert.equal(fixture.requestedTexts.length, 3);
  assert.equal(samples.reduce((sum, count) => sum + count, 0), 7200);
  assertMurfUsage(fixture);
});

test("direct synthesis still reports usage and closing the adapter removes its listeners", async (t) => {
  const fixture = murfFixture(t);
  const stream = fixture.adapter.synthesize("Hello, how can I help you?");
  let samples = 0;
  for await (const event of stream) samples += event.frame.samplesPerChannel;

  assert.equal(samples, 2400);
  assertMurfUsage(fixture);
  await fixture.adapter.close();
  assert.equal(fixture.provider.listenerCount("metrics_collected"), 0);
  assert.equal(fixture.provider.listenerCount("error"), 0);
});

test("closing before synthesis does not bill buffered, unsent text", async (t) => {
  const fixture = murfFixture(t);
  const stream = fixture.adapter.stream();
  stream.pushText("Please hold while");
  stream.close();

  assert.equal(await drain(stream), 0);
  assert.deepEqual(fixture.requestedTexts, []);
  assert.deepEqual(fixture.collector.flatten(), []);
});

test("interrupted streaming retains completed request usage without billing unsent text", async (t) => {
  const fixture = murfFixture(t);
  const stream = fixture.adapter.stream();
  const finished = drain(stream);
  const firstRequest = once(fixture.adapter, "metrics_collected");
  stream.pushText("We can help you today.");
  await firstRequest;
  stream.pushText("Let me check that");
  stream.close();
  await finished;

  assert.deepEqual(fixture.requestedTexts, ["We can help you today."]);
  assertMurfUsage(fixture);
});

class TokenTTS extends tts.TTS {
  label = "test.TokenTTS";
  requests = 0;

  constructor() { super(24_000, 1, { streaming: false }); }
  override get provider() { return "OpenAI"; }
  override get model() { return "gpt-4o-mini-tts"; }

  synthesize(text: string, options?: APIConnectOptions, signal?: AbortSignal) {
    this.requests++;
    return new class extends tts.ChunkedStream {
      label = "test.TokenChunkedStream";
      protected async run() {
        this.setTokenUsage({ inputTokens: 7, outputTokens: 11 });
        this.queue.put({
          requestId: "token-request", segmentId: "token-segment", final: true,
          frame: AudioFrame.create(24_000, 1, 2400),
        });
      }
    }(text, this, options, signal);
  }

  stream(): tts.SynthesizeStream { throw new Error("Use the HTTP adapter"); }
}

test("token-priced HTTP providers retain their actual request token usage", async (t) => {
  const provider = new TokenTTS();
  const adapter = new LowLatencyTtsStreamAdapter(provider);
  const collector = new ModelUsageCollector();
  adapter.on("metrics_collected", (metric) => collector.collect(metric));
  t.after(() => adapter.close());
  const stream = adapter.stream();
  t.after(() => stream.close());
  stream.pushText("I can help you today. Let me check your appointment.");
  stream.endInput();
  assert.equal(await drain(stream), 4800);
  assert.equal(provider.requests, 2);
  const usage = collector.flatten();
  assert.equal(usage.length, 1);
  assert.equal(usage[0].type, "tts_usage");
  if (usage[0].type !== "tts_usage") throw new Error("Expected TTS usage");
  assert.equal(usage[0].provider, "OpenAI");
  assert.equal(usage[0].model, "gpt-4o-mini-tts");
  assert.equal(usage[0].inputTokens, 14);
  assert.equal(usage[0].outputTokens, 22);
  assert.equal(usage[0].audioDurationMs, 200);
});

test("paced Murf synthesis defers later paid requests until the audio lead is small", async (t) => {
  const fixture = murfFixture(t, { maxAudioAheadMs: 10 });
  const stream = fixture.adapter.stream();
  t.after(() => stream.close());
  stream.pushText("We can help you today. Let me check your appointment. Your booking is confirmed.");
  stream.endInput();
  assert.equal(await drain(stream), 7200);

  assert.equal(fixture.requestedTexts.length, 3);
  // Each fake request generates 100 ms of audio, leaving a 90 ms wait before
  // the next request. Allow timer rounding, without imposing a speed deadline.
  assert.ok(fixture.requestedAt[1] - fixture.requestedAt[0] >= 70);
  assert.ok(fixture.requestedAt[2] - fixture.requestedAt[1] >= 70);
  assertMurfUsage(fixture);
});

test("interrupting paced Murf synthesis cancels queued sentences before sending them", async (t) => {
  const fixture = murfFixture(t, { maxAudioAheadMs: 0 });
  const stream = fixture.adapter.stream();
  const finished = drain(stream);
  const firstRequest = once(fixture.adapter, "metrics_collected");
  stream.pushText("We can help you today. Let me check your appointment. Your booking is confirmed.");
  stream.endInput();
  await firstRequest;
  stream.close();
  await finished;

  assert.deepEqual(fixture.requestedTexts, ["We can help you today."]);
  assertMurfUsage(fixture);
});

test("paced Murf closed before startup sends no requests", async (t) => {
  const fixture = murfFixture(t, { maxAudioAheadMs: 0 });
  const stream = fixture.adapter.stream();
  stream.pushText("We can help you today.");
  stream.close();
  assert.equal(await drain(stream), 0);
  assert.deepEqual(fixture.requestedTexts, []);
  assert.deepEqual(fixture.collector.flatten(), []);
});

test("paced Murf splits long sentences into bounded phrases with aligned transcripts", async (t) => {
  const fixture = murfFixture(t, { maxAudioAheadMs: 500, maxPhraseCharacters: 50 });
  const stream = fixture.adapter.stream();
  t.after(() => stream.close());
  const text = "Please tell me which location you prefer and the most convenient day for a visit so that we can arrange an appointment with our team.";
  stream.pushText(text);
  stream.endInput();
  const phrases: string[] = [];
  const startTimes: number[] = [];
  for await (const event of stream) {
    if (event === tts.SynthesizeStream.END_OF_STREAM) continue;
    const timed = event.frame.userdata["lk.timed_transcripts"] as {text: string; startTime: number}[] | undefined;
    if (timed) {
      phrases.push(timed[0].text);
      startTimes.push(timed[0].startTime);
    }
  }
  assert.ok(fixture.requestedTexts.length > 1);
  assert.ok(fixture.requestedTexts.every((phrase) => phrase.length <= 50));
  assert.equal(fixture.requestedTexts.join(" "), text);
  assert.deepEqual(phrases, fixture.requestedTexts);
  startTimes.forEach((time, index) => assert.ok(Math.abs(time - index / 10) < 0.00001));
  assertMurfUsage(fixture);
});

test("interrupting paced Murf aborts an in-flight HTTP body and skips subsequent phrases", async (t) => {
  let requests = 0;
  let aborted = false;
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    requests++;
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(9600));
        init.signal?.addEventListener("abort", () => {
          aborted = true;
          controller.error(new DOMException("Request aborted", "AbortError"));
        }, { once: true });
      },
    }));
  });
  const adapter = new LowLatencyTtsStreamAdapter(new MurfTTS({ apiKey: "mock-key" }), { maxAudioAheadMs: 0 });
  t.after(() => adapter.close());
  const stream = adapter.stream();
  t.after(() => stream.close());
  let receivedFirstFrame!: () => void;
  const firstFrame = new Promise<void>((resolve) => { receivedFirstFrame = resolve; });
  const finished = (async () => {
    for await (const event of stream) {
      if (event !== tts.SynthesizeStream.END_OF_STREAM) receivedFirstFrame();
    }
  })();
  stream.pushText("We can help you today. Let me check your appointment.");
  stream.endInput();
  await firstFrame;
  stream.close();
  await finished;
  assert.equal(requests, 1);
  assert.equal(aborted, true);
});
