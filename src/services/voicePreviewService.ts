import type { AudioFrame } from "@livekit/rtc-node";
import { initializeLogger, loggerOptions } from "@livekit/agents";
import * as cartesia from "@livekit/agents-plugin-cartesia";
import * as elevenlabs from "@livekit/agents-plugin-elevenlabs";
import * as google from "@livekit/agents-plugin-google";
import * as openai from "@livekit/agents-plugin-openai";
import * as sarvam from "@livekit/agents-plugin-sarvam";
import * as deepgram from "@livekit/agents-plugin-deepgram";

import { env } from "../config/env.js";
import { HttpError } from "../utils/httpError.js";
import { AzureTTS } from "./azureTtsService.js";
import { fetchMurfSpeechStream, MurfTTS, normalizeMurfVoiceId } from "./murfTtsService.js";
import {
  cartesiaLanguageCode,
  elevenLabsLanguageCode,
  murfLanguageLocale,
  normalizeElevenLabsTtsModel,
  normalizeGeminiTtsModel,
  normalizeMurfTtsModel,
  resolveSarvamSpeaker,
  toSarvamApiTtsModel,
  voiceLanguages,
} from "./modelCatalog.js";

type VoicePreviewProvider = "openai" | "gemini" | "sarvam" | "elevenlabs" | "cartesia" | "deepgram" | "azure" | "murf";

type VoicePreviewInput = {
  mode: "realtime" | "pipeline";
  provider: VoicePreviewProvider;
  model: string;
  voice: string;
  language: string;
  text?: string;
  voiceSpeed?: number;
  voicePitch?: number;
};

const previewSamples: Record<string, string> = {
  en: "Hi, this is a quick voice preview. How can I help you today?",
  hi: "नमस्ते! बताइए, आज मैं आपकी कैसे मदद करूँ?",
  bn: "নমস্কার! আজ আমি আপনাকে কীভাবে সাহায্য করতে পারি?",
  ta: "வணக்கம்! இன்று உங்களுக்கு எப்படி உதவ முடியும்?",
  te: "నమస్కారం! ఈ రోజు మీకు ఎలా సహాయం చేయగలను?",
  kn: "ನಮಸ್ಕಾರ! ಇಂದು ನಿಮಗೆ ಹೇಗೆ ಸಹಾಯ ಮಾಡಲಿ?",
  ml: "നമസ്കാരം! ഇന്ന് നിങ്ങളെ എങ്ങനെ സഹായിക്കാം?",
  mr: "नमस्कार! आज मी तुमची कशी मदत करू?",
  gu: "નમસ્તે! આજે હું તમારી કેવી રીતે મદદ કરી શકું?",
  pa: "ਸਤਿ ਸ੍ਰੀ ਅਕਾਲ! ਅੱਜ ਮੈਂ ਤੁਹਾਡੀ ਕਿਵੇਂ ਮਦਦ ਕਰ ਸਕਦਾ ਹਾਂ?",
  od: "ନମସ୍କାର! ଆଜି ମୁଁ ଆପଣଙ୍କୁ କିପରି ସାହାଯ୍ୟ କରିପାରିବି?",
  as: "নমস্কাৰ! আজি মই আপোনাক কেনেকৈ সহায় কৰিব পাৰোঁ?",
  ur: "السلام علیکم! آج میں آپ کی کیا مدد کر سکتا ہوں؟",
  ne: "नमस्ते! आज म तपाईंलाई कसरी सहयोग गर्न सक्छु?",
  kok: "नमस्कार! आयज हांव तुमकां कशी मदत करूंक शकता?",
  ks: "آداب! تُہۍ چھِوا وارے؟",
  sd: "سلام! اڄ مان توهان جي ڪيئن مدد ڪري سگهان ٿو؟",
  sa: "नमस्ते! अहं भवतः किं साहाय्यं कर्तुं शक्नोमि?",
  sat: "ᱡᱚᱦᱟᱨ! ᱟᱢ ᱫᱚ ᱪᱮᱫ ᱞᱮᱠᱟ ᱢᱮᱱᱟᱢᱟ?",
  mni: "ꯈꯨꯔꯨꯝꯖꯔꯤ! ꯅꯍꯥꯛ ꯀꯔꯝꯅꯥ ꯂꯩꯔꯤꯕꯒꯦ?",
  brx: "खुलुमबाय! नों माबोरै दं?",
  mai: "प्रणाम! आइ हम अहाँक कोना मदति कऽ सकैत छी?",
  doi: "नमस्कार! अज्ज मैं तुंदी केह् मदद करी सकना आं?",
  es: "¡Hola! ¿En qué puedo ayudarte hoy?",
  fr: "Bonjour ! Comment puis-je vous aider aujourd’hui ?",
  pt: "Olá! Como posso ajudar hoje?",
  ar: "مرحباً! كيف يمكنني مساعدتك اليوم؟",
  zh: "您好！今天有什么可以帮您的吗？",
  id: "Halo! Ada yang bisa saya bantu hari ini?",
  ha: "Sannu! Ta yaya zan iya taimaka muku yau?",
  vi: "Xin chào! Hôm nay tôi có thể giúp gì cho bạn?",
  km: "សួស្តី! ថ្ងៃនេះតើខ្ញុំអាចជួយអ្នកអ្វីបានខ្លះ?",
  lo: "ສະບາຍດີ! ມື້ນີ້ຂ້ອຍຊ່ວຍຫຍັງເຈົ້າໄດ້ແດ່?",
  my: "မင်္ဂလာပါ။ ဒီနေ့ ဘာကူညီပေးရမလဲ။",
  ms: "Helo! Bagaimana saya boleh membantu anda hari ini?",
  yue: "你好！今日有咩可以幫到你？",
  mn: "Сайн байна уу? Өнөөдөр танд юугаар туслах вэ?",
  ku: "Silav! Ez îro çawa dikarim alîkariya we bikim?",
  ru: "Здравствуйте! Чем я могу вам сегодня помочь?",
  kk: "Сәлеметсіз бе! Бүгін сізге қалай көмектесе аламын?",
  uz: "Salom! Bugun sizga qanday yordam bera olaman?",
  ky: "Саламатсызбы! Бүгүн сизге кандай жардам бере алам?",
  ka: "გამარჯობა! დღეს რით შემიძლია დაგეხმაროთ?",
  tg: "Салом! Имрӯз ба шумо чӣ гуна кӯмак карда метавонам?",
  tk: "Salam! Şu gün size nähili kömek edip bilerin?",
  hy: "Բարև ձեզ։ Ինչո՞վ կարող եմ օգնել այսօր։",
  sw: "Habari! Ninaweza kukusaidiaje leo?",
  nl: "Hallo! Waarmee kan ik u vandaag helpen?",
  gn: "Mba’éichapa! Mba’épepa ikatu roipytyvõ?",
  qu: "Allin p’unchay! Imaynataq yanapasqayki?",
  ay: "Kamisaraki! Kunjamsa yanapt’irisma?",
  srn: "Odi! Fa mi kan yepi yu tide?",
};

function ensureLiveKitLogger() {
  if (!loggerOptions()) {
    initializeLogger({ pretty: false, level: env.nodeEnv === "production" ? "info" : "warn" });
  }
}

function clampSpeed(value: unknown) {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.min(2, Math.max(0.5, value))
    : 1;
}

function sarvamV2Pitch(value: unknown) {
  const pitch = typeof value === "number" && Number.isFinite(value) ? value : 0;
  return Math.min(0.75, Math.max(-0.75, (pitch / 10) * 0.75));
}

export function resolveVoicePreviewText(input: Pick<VoicePreviewInput, "text" | "language">) {
  const custom = input.text?.trim().replace(/\s+/g, " ").slice(0, 240);
  if (custom) return custom;
  const normalized = input.language.trim().toLowerCase();
  const language = voiceLanguages.find((item) =>
    [item.value, item.label, item.code].some((value) => value.toLowerCase() === normalized),
  );
  const base = (language?.code ?? normalized).split("-")[0] ?? "en";
  return previewSamples[base] ?? previewSamples.en!;
}

function sarvamLanguageCode(languageValue: string) {
  const normalized = languageValue.trim().toLowerCase();
  const language = voiceLanguages.find((item) =>
    [item.value, item.label, item.code].some((candidate) => candidate.toLowerCase() === normalized),
  );
  return language?.sarvamTts ? language.code : "en-IN";
}

function previewModel(input: VoicePreviewInput) {
  if (input.provider === "openai" && input.mode === "realtime") {
    return "gpt-4o-mini-tts";
  }
  if (input.provider === "gemini" && input.mode === "realtime") {
    return normalizeGeminiTtsModel("gemini-2.5-flash-preview-tts");
  }
  if (input.provider === "gemini") {
    return normalizeGeminiTtsModel(input.model);
  }
  if (input.provider === "elevenlabs") {
    return normalizeElevenLabsTtsModel(input.model);
  }
  return input.model;
}

function wavHeader(dataLength: number, sampleRate: number, channels: number) {
  const header = Buffer.alloc(44);
  const byteRate = sampleRate * channels * 2;
  const blockAlign = channels * 2;
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + dataLength, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(dataLength, 40);
  return header;
}

function frameBuffer(frame: AudioFrame) {
  return Buffer.from(frame.data.buffer, frame.data.byteOffset, frame.data.byteLength);
}

function framesToWav(frames: AudioFrame[]) {
  const first = frames[0];
  if (!first) throw new HttpError(502, "Voice preview returned no audio.");
  const pcm = Buffer.concat(frames.map(frameBuffer));
  return Buffer.concat([wavHeader(pcm.byteLength, first.sampleRate, first.channels), pcm]);
}

function createPreviewTts(input: VoicePreviewInput) {
  const model = previewModel(input);
  const speed = clampSpeed(input.voiceSpeed);
  if (input.provider === "cartesia") {
    if (!env.cartesiaApiKey) throw new HttpError(503, "Cartesia voice preview is not configured.");
    return new cartesia.TTS({
      apiKey: env.cartesiaApiKey,
      model: model || "sonic-3.6",
      voice: input.voice,
      language: cartesiaLanguageCode(input.language),
      speed: Math.min(2, Math.max(0.6, speed)),
      sampleRate: 24_000,
      wordTimestamps: true,
    });
  }
  if (input.provider === "openai") {
    if (!env.openaiApiKey) throw new HttpError(503, "OpenAI voice preview is not configured.");
    return new openai.TTS({
      apiKey: env.openaiApiKey,
      model,
      voice: input.voice as openai.TTSVoices,
      speed,
      instructions: "Speak naturally and clearly for a short voice selection preview.",
    });
  }
  if (input.provider === "gemini") {
    if (!env.googleApiKey) throw new HttpError(503, "Gemini voice preview is not configured.");
    return new google.beta.TTS({
      apiKey: env.googleApiKey,
      model,
      voiceName: input.voice,
      instructions: "Speak naturally and clearly for a short voice selection preview.",
    });
  }
  if (input.provider === "elevenlabs") {
    if (!env.elevenLabsApiKey) throw new HttpError(503, "ElevenLabs voice preview is not configured.");
    return new elevenlabs.TTS({
      apiKey: env.elevenLabsApiKey,
      model: model,
      voiceId: input.voice,
      languageCode: elevenLabsLanguageCode(input.language),
      voiceSettings: {
        stability: 0.5,
        similarity_boost: 0.75,
        speed,
      },
    });
  }
  if (input.provider === "deepgram") {
    if (!env.deepgramApiKey) throw new HttpError(503, "Deepgram voice preview is not configured.");
    return new deepgram.TTS({
      apiKey: env.deepgramApiKey,
      model: input.voice || model || "aura-2-thalia-en",
    });
  }
  if (input.provider === "azure") {
    if (!env.azureSpeechKey) throw new HttpError(503, "Azure Speech voice preview is not configured.");
    return new AzureTTS({
      apiKey: env.azureSpeechKey,
      region: env.azureSpeechRegion,
      voice: input.voice || "en-US-JennyNeural",
      speed,
    });
  }
  if (input.provider === "murf") {
    if (!env.murfApiKey) throw new HttpError(503, "Murf AI voice preview is not configured.");
    return new MurfTTS({
      apiKey: env.murfApiKey,
      region: env.murfApiRegion,
      model: normalizeMurfTtsModel(model),
      voice: normalizeMurfVoiceId(input.voice),
      locale: murfLanguageLocale(input.language),
      speed,
    });
  }
  if (!env.sarvamApiKey) throw new HttpError(503, "Sarvam voice preview is not configured.");
  const apiModel = toSarvamApiTtsModel(model);
  const speaker = resolveSarvamSpeaker(input.voice, model, input.language);
  return new sarvam.TTS({
    apiKey: env.sarvamApiKey,
    model: apiModel as any,
    speaker,
    targetLanguageCode: sarvamLanguageCode(input.language),
    pace: speed,
    ...(apiModel === "bulbul:v2" ? { pitch: sarvamV2Pitch(input.voicePitch) } : {}),
    streaming: false,
  });
}

async function elevenLabsDirectTtsPreview(input: VoicePreviewInput): Promise<Buffer | null> {
  if (!env.elevenLabsApiKey) return null;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    const rawModel = previewModel(input);
    const text = resolveVoicePreviewText(input);
    const response = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(input.voice)}`, {
      method: "POST",
      headers: {
        "xi-api-key": env.elevenLabsApiKey,
        "Content-Type": "application/json",
        "Accept": "audio/mpeg",
      },
      body: JSON.stringify({
        text,
        model_id: rawModel,
        language_code: elevenLabsLanguageCode(input.language),
        voice_settings: {
          stability: 0.5,
          similarity_boost: 0.75,
          speed: clampSpeed(input.voiceSpeed),
        },
      }),
      signal: controller.signal,
    });
    if (!response.ok) return null;
    return Buffer.from(await response.arrayBuffer());
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

async function cartesiaDirectTtsPreview(input: VoicePreviewInput): Promise<Buffer | null> {
  if (!env.cartesiaApiKey) return null;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    const rawModel = input.model?.trim() || "sonic-3.6";
    const text = resolveVoicePreviewText(input);
    const speed = typeof input.voiceSpeed === "number" && input.voiceSpeed > 0 ? input.voiceSpeed : 1;
    const body: Record<string, unknown> = {
      model_id: rawModel,
      transcript: text,
      voice: {
        mode: "id",
        id: input.voice || "9626c31c-bec5-4cca-baa8-f8ba9e84c8bc",
      },
      output_format: {
        container: "wav",
        sample_rate: 24000,
        encoding: "pcm_s16le",
      },
      language: cartesiaLanguageCode(input.language),
    };
    if (speed !== 1) {
      body.generation_config = {
        speed: Math.min(2, Math.max(0.6, speed)),
      };
    }
    const response = await fetch("https://api.cartesia.ai/tts/bytes", {
      method: "POST",
      headers: {
        "X-API-Key": env.cartesiaApiKey,
        "Cartesia-Version": "2025-04-16",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!response.ok) return null;
    return Buffer.from(await response.arrayBuffer());
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

async function murfDirectTtsPreview(input: VoicePreviewInput): Promise<Buffer | null> {
  if (!env.murfApiKey) return null;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12000);
  try {
    const response = await fetchMurfSpeechStream({
      apiKey: env.murfApiKey,
      region: env.murfApiRegion,
      text: resolveVoicePreviewText(input),
      voiceId: normalizeMurfVoiceId(input.voice),
      model: normalizeMurfTtsModel(input.model),
      format: "WAV",
      sampleRate: 24000,
      locale: murfLanguageLocale(input.language),
      speed: input.voiceSpeed,
      pitch: input.voicePitch,
      signal: controller.signal,
    });
    if (!response.ok) return null;
    const buffer = Buffer.from(await response.arrayBuffer());
    return buffer.byteLength > 44 ? buffer : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

export async function createVoicePreview(input: VoicePreviewInput) {
  ensureLiveKitLogger();
  if (input.provider === "cartesia") {
    const directAudio = await cartesiaDirectTtsPreview(input);
    if (directAudio) return directAudio;
  }
  if (input.provider === "murf") {
    const directAudio = await murfDirectTtsPreview(input);
    if (directAudio) return directAudio;
  }
  const tts = createPreviewTts(input);
  tts.on("error", () => undefined);

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12000);
  const frames: AudioFrame[] = [];
  const stream = tts.synthesize(resolveVoicePreviewText(input), undefined, controller.signal);

  try {
    for await (const event of stream) {
      frames.push(event.frame);
    }
    return framesToWav(frames);
  } catch (error) {
    if (input.provider === "cartesia") {
      const directAudio = await cartesiaDirectTtsPreview(input);
      if (directAudio) return directAudio;
    }
    if (input.provider === "elevenlabs") {
      const directAudio = await elevenLabsDirectTtsPreview(input);
      if (directAudio) return directAudio;
    }
    if (error instanceof Error && error.name === "AbortError") {
      throw new HttpError(504, "Voice preview timed out.");
    }
    throw error;
  } finally {
    clearTimeout(timeout);
    stream.close();
    await tts.close();
  }
}
