import { setTimeout as delay } from "node:timers/promises";

import {
  createTimedString, tokenize, tts, USERDATA_TIMED_TRANSCRIPT,
  type APIConnectOptions, type TTSMetrics,
} from "@livekit/agents";

const terminalPunctuation = /[.!?…।॥。！？؟]["'”’)\]}]*\s*$/u;

/**
 * LiveKit's default streaming sentence tokenizer waits for text from the next
 * sentence before releasing the previous one. For voice replies that adds an
 * avoidable LLM-completion pause before TTS can start. This tokenizer releases
 * a complete phrase as soon as terminal punctuation arrives while retaining a
 * small buffer for abbreviations and very short acknowledgements.
 */
export class LowLatencySentenceTokenizer extends tokenize.SentenceTokenizer {
  private readonly delegate = new tokenize.basic.SentenceTokenizer({
    minSentenceLength: 8,
    streamContextLength: 1,
  });

  override tokenize(text: string, language?: string) {
    return this.delegate.tokenize(text, language);
  }

  override stream() {
    let firstPhrasePending = true;
    return new tokenize.BufferedSentenceStream((text) => {
      const sentences = this.delegate.tokenize(text);
      if (firstPhrasePending && sentences.length === 1) {
        // Chinese and Japanese clauses can continue without a space. Wait
        // for the next character so grouped digits stay in the same phrase.
        const clause = text.match(/^.{40,}?(?:[,;，；](?=\s)|[，；、](?=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]))/u)?.[0];
        if (clause) {
          firstPhrasePending = false;
          return [clause, text.slice(clause.length)];
        }
      }
      // BufferedSentenceStream intentionally retains its final token. An empty
      // sentinel proves the preceding token is complete, so it is emitted now.
      const tokens = terminalPunctuation.test(text) && sentences.length
        ? [...sentences, ""]
        : sentences;
      if (tokens.length > 1) firstPhrasePending = false;
      return tokens;
    }, 8, 1);
  }
}

export interface HttpTtsBufferOptions {
  /** Start the next request only when the estimated audio lead is below this limit. */
  maxAudioAheadMs?: number;
  maxPhraseCharacters?: number;
}

function shortPhrases(text: string, limit: number): string[] {
  const phrases: string[] = [];
  let phrase = "";
  for (const word of text.split(/\s+/u).filter(Boolean)) {
    if (phrase && phrase.length + word.length + 1 > limit) {
      phrases.push(phrase);
      phrase = word;
    } else {
      phrase = phrase ? `${phrase} ${word}` : word;
    }
  }
  if (phrase) phrases.push(phrase);
  return phrases;
}

/** Keep unsent phrases as text instead of synthesizing the entire reply at once. */
class PacedHttpTtsStream extends tts.SynthesizeStream {
  label = "tts.PacedHttpTtsStream";

  constructor(
    private readonly delegate: tts.TTS,
    private readonly bufferOptions: HttpTtsBufferOptions,
    connOptions?: APIConnectOptions,
  ) {
    super(delegate, connOptions);
  }

  protected async run(): Promise<void> {
    if (this.abortSignal.aborted) return;
    const sentences = new LowLatencySentenceTokenizer().stream();
    const closeSentences = () => sentences.close();
    this.abortSignal.addEventListener("abort", closeSentences, { once: true });
    let generatedSeconds = 0;
    let audioReadyUntil = 0;
    const waitForAudioBudget = async () => {
      const waitMs = audioReadyUntil - performance.now() - (this.bufferOptions.maxAudioAheadMs ?? 500);
      if (waitMs > 0) await delay(waitMs, undefined, { signal: this.abortSignal });
    };

    const forwardInput = async () => {
      for await (const input of this.input) {
        if (this.abortSignal.aborted) return;
        if (input === tts.SynthesizeStream.FLUSH_SENTINEL) sentences.flush();
        else sentences.pushText(input);
      }
      if (!this.abortSignal.aborted) sentences.endInput();
    };

    const synthesize = async () => {
      for await (const sentence of sentences) {
        for (const phrase of shortPhrases(sentence.token, this.bufferOptions.maxPhraseCharacters ?? 160)) {
          if (this.abortSignal.aborted) return;
          // Audio is produced faster than playback. Use generated sample time
          // to defer the next paid request, with a small lead to avoid gaps.
          // This is an estimate of playback, not a measurement of what was heard.
          await waitForAudioBudget();
          if (this.abortSignal.aborted) return;

          const stream = this.delegate.synthesize(phrase, this.connOptions, this.abortSignal);
          let firstFrame = true;
          try {
            for await (const audio of stream) {
              if (this.abortSignal.aborted) return;
              // Pace frames too, so the next request is scheduled near playback
              // without long silent gaps in the TTS output stream.
              await waitForAudioBudget();
              if (this.abortSignal.aborted) return;
              if (firstFrame) {
                audio.frame.userdata[USERDATA_TIMED_TRANSCRIPT] = [
                  createTimedString({ text: phrase, startTime: generatedSeconds }),
                ];
                firstFrame = false;
              }
              const durationSeconds = audio.frame.samplesPerChannel / audio.frame.sampleRate;
              generatedSeconds += durationSeconds;
              audioReadyUntil = Math.max(audioReadyUntil, performance.now()) + durationSeconds * 1000;
              this.queue.put(audio);
            }
          } finally {
            stream.close();
          }
        }
      }
      if (!this.abortSignal.aborted) this.queue.put(tts.SynthesizeStream.END_OF_STREAM);
    };

    const tasks = [forwardInput(), synthesize()];
    try {
      await Promise.all(tasks);
    } catch (error) {
      const cancelled = this.abortSignal.aborted;
      this.abortController.abort();
      await Promise.allSettled(tasks);
      if (!cancelled) throw error;
    } finally {
      this.abortSignal.removeEventListener("abort", closeSentences);
      sentences.close();
    }
  }
}

/** Preserve actual request usage while adapting HTTP audio to eager phrases. */
export class LowLatencyTtsStreamAdapter extends tts.TTS {
  label: string;
  private readonly forwardMetrics = (metric: TTSMetrics) => {
    // The SDK's StreamAdapter also emits a synthetic summary. Request metrics
    // already include the provider's characters, audio, and tokens.
    if (!metric.streamed) this.emit("metrics_collected", metric);
  };
  private readonly forwardError = (error: Parameters<tts.TTSCallbacks["error"]>[0]) => this.emit("error", error);

  constructor(
    private readonly delegate: tts.TTS,
    private readonly bufferOptions: HttpTtsBufferOptions = {},
  ) {
    super(delegate.sampleRate, delegate.numChannels, { streaming: true, alignedTranscript: true });
    this.label = `tts.StreamAdapter<${delegate.label}>`;
    delegate.on("metrics_collected", this.forwardMetrics);
    delegate.on("error", this.forwardError);
  }

  synthesize(text: string, options?: APIConnectOptions, signal?: AbortSignal): tts.ChunkedStream {
    return this.delegate.synthesize(text, options, signal);
  }

  stream(options?: { connOptions?: APIConnectOptions }): tts.SynthesizeStream {
    return this.bufferOptions.maxAudioAheadMs === undefined
      ? new tts.StreamAdapterWrapper(this.delegate, new LowLatencySentenceTokenizer(), options?.connOptions)
      : new PacedHttpTtsStream(this.delegate, this.bufferOptions, options?.connOptions);
  }

  override async close(): Promise<void> {
    this.delegate.off("metrics_collected", this.forwardMetrics);
    this.delegate.off("error", this.forwardError);
    await super.close();
  }

  override get model() {
    return this.delegate.model;
  }

  override get provider() {
    return this.delegate.provider;
  }
}

export function createLowLatencySentenceTokenizer() {
  return new LowLatencySentenceTokenizer();
}
