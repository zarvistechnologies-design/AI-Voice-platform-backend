import { availableModelIds } from "./shutdownModels.js";
import { env } from "../config/env.js";
import { rememberElevenLabsVoiceRate } from "./elevenLabsPricingService.js";

import { HttpError } from '../utils/httpError.js';

type ProviderCredentialHealth = {
  configured: boolean;
  configurationError?: string;
  verified: boolean;
};

type InceptionModelHealth = ProviderCredentialHealth & {
  models: string[];
};

let deepgramCredentialCache:
  | { expiresAt: number; promise: Promise<ProviderCredentialHealth> }
  | null = null;

let inceptionModelCache:
  | { expiresAt: number; promise: Promise<InceptionModelHealth> }
  | null = null;

export const defaultInceptionLlmModel = "mercury-2.5";

async function inceptionModelHealth(): Promise<InceptionModelHealth> {
  if (!env.inceptionApiKey) {
    return { configured: false, verified: true, models: [defaultInceptionLlmModel] };
  }

  const now = Date.now();
  if (inceptionModelCache && inceptionModelCache.expiresAt > now) {
    return inceptionModelCache.promise;
  }

  const promise = (async () => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 2500);
    try {
      const response = await fetch(`${env.inceptionBaseUrl}/models`, {
        headers: { Authorization: `Bearer ${env.inceptionApiKey}` },
        signal: controller.signal,
      });
      if (response.status === 401 || response.status === 403) {
        return {
          configured: false,
          configurationError: "Invalid Inception API key",
          verified: true,
          models: [defaultInceptionLlmModel],
        };
      }
      if (!response.ok) {
        return {
          configured: true,
          configurationError: "Inception models could not be verified",
          verified: false,
          models: [defaultInceptionLlmModel],
        };
      }
      const payload = await response.json() as {
        data?: Array<{ id?: unknown; supported_endpoints?: unknown }>;
      };
      const models = (payload.data ?? [])
        .filter((item) => !Array.isArray(item.supported_endpoints)
          || item.supported_endpoints.includes("chat.completions"))
        .map((item) => typeof item.id === "string" ? item.id.trim() : "")
        // Only publish chat models with exact billing entries. Enterprise
        // accounts receive Mercury Voice from the same endpoint once enabled.
        .filter((id) => id === defaultInceptionLlmModel || id === "mercury-voice");
      return {
        configured: true,
        verified: true,
        models: [...new Set(models.length ? models : [defaultInceptionLlmModel])],
      };
    } catch {
      return {
        configured: true,
        configurationError: "Inception models could not be verified",
        verified: false,
        models: [defaultInceptionLlmModel],
      };
    } finally {
      clearTimeout(timeout);
    }
  })();

  inceptionModelCache = { expiresAt: now + 30_000, promise };
  void promise.then((result) => {
    if (result.verified && inceptionModelCache?.promise === promise) {
      inceptionModelCache.expiresAt = Date.now() + 5 * 60_000;
    }
  });
  return promise;
}

async function deepgramCredentialHealth(): Promise<ProviderCredentialHealth> {
  if (!env.deepgramApiKey) return { configured: false, verified: true };

  const now = Date.now();
  if (deepgramCredentialCache && deepgramCredentialCache.expiresAt > now) {
    return deepgramCredentialCache.promise;
  }

  const promise = (async () => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 2500);

    try {
      const response = await fetch("https://api.deepgram.com/v1/projects", {
        headers: { Authorization: `Token ${env.deepgramApiKey}` },
        signal: controller.signal,
      });

      if (response.status === 401 || response.status === 403) {
        return {
          configured: false,
          configurationError: "Invalid Deepgram API key",
          verified: true,
        };
      }

      return {
        configured: true,
        ...(response.ok ? {} : { configurationError: "Deepgram key could not be verified" }),
        verified: response.ok,
      };
    } catch {
      return {
        configured: true,
        configurationError: "Deepgram key could not be verified",
        verified: false,
      };
    } finally {
      clearTimeout(timeout);
    }
  })();

  deepgramCredentialCache = { expiresAt: now + 30_000, promise };
  void promise.then((result) => {
    if (result.verified && deepgramCredentialCache?.promise === promise) {
      deepgramCredentialCache.expiresAt = Date.now() + 5 * 60_000;
    }
  });
  return promise;
}

let azureCredentialCache:
  | { expiresAt: number; promise: Promise<ProviderCredentialHealth> }
  | undefined;

async function azureCredentialHealth(): Promise<ProviderCredentialHealth> {
  if (!env.azureSpeechKey) return { configured: false, verified: true };

  const now = Date.now();
  if (azureCredentialCache && azureCredentialCache.expiresAt > now) {
    return azureCredentialCache.promise;
  }

  const promise = (async () => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 2500);

    try {
      const region = env.azureSpeechRegion || "eastus";
      const response = await fetch(`https://${region}.tts.speech.microsoft.com/cognitiveservices/voices/list`, {
        headers: { "Ocp-Apim-Subscription-Key": env.azureSpeechKey },
        signal: controller.signal,
      });

      if (response.status === 401 || response.status === 403) {
        return {
          configured: false,
          configurationError: "Invalid Azure Speech key",
          verified: true,
        };
      }

      return {
        configured: true,
        ...(response.ok ? {} : { configurationError: "Azure Speech key could not be verified" }),
        verified: response.ok,
      };
    } catch {
      return { configured: true, verified: false };
    } finally {
      clearTimeout(timeout);
    }
  })();

  azureCredentialCache = { expiresAt: now + 30_000, promise };
  void promise.then((result) => {
    if (result.verified && azureCredentialCache?.promise === promise) {
      azureCredentialCache.expiresAt = Date.now() + 5 * 60_000;
    }
  });
  return promise;
}

type MurfVoiceProfile = {
  value: string;
  label: string;
  gender?: "male" | "female";
  model: string;
  useCase: string;
  tone: string;
  languageCodes: string[];
};

type MurfCatalogHealth = ProviderCredentialHealth & {
  voiceProfiles: MurfVoiceProfile[];
};

let murfCredentialCache:
  | { expiresAt: number; promise: Promise<MurfCatalogHealth> }
  | undefined;

function toMurfVoiceProfile(raw: unknown): MurfVoiceProfile | null {
  if (!raw || typeof raw !== "object") return null;
  const item = raw as {
    voiceId?: unknown;
    displayName?: unknown;
    gender?: unknown;
    locale?: unknown;
    accent?: unknown;
    displayLanguage?: unknown;
    availableStyles?: unknown;
    supportedLocales?: unknown;
  };
  const voiceId = typeof item.voiceId === "string" ? item.voiceId.trim() : "";
  if (!voiceId) return null;

  const rawName = typeof item.displayName === "string" ? item.displayName.trim() : voiceId;
  const locale = typeof item.locale === "string" ? item.locale.trim() : "en-US";
  const mappedLocale = locale === "en-UK" ? "en-GB" : locale;
  const genderStr = typeof item.gender === "string" ? item.gender.toLowerCase() : "";
  const gender: "male" | "female" | undefined =
    genderStr === "female" ? "female" : genderStr === "male" ? "male" : undefined;
  const styles = Array.isArray(item.availableStyles)
    ? item.availableStyles.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
    : [];
  const supported = item.supportedLocales && typeof item.supportedLocales === "object"
    ? Object.keys(item.supportedLocales as Record<string, unknown>)
    : [];
  const languageCodes = [...new Set([
    mappedLocale,
    ...supported.map((code) => (code === "en-UK" ? "en-GB" : code)),
  ].filter(Boolean))];
  const accent = typeof item.accent === "string" && item.accent.trim()
    ? item.accent.trim()
    : typeof item.displayLanguage === "string" && item.displayLanguage.trim()
      ? item.displayLanguage.trim()
      : mappedLocale;

  return {
    value: voiceId,
    label: `${rawName} · ${mappedLocale}`,
    gender,
    model: "falcon-2.1",
    useCase: styles[0] || "Conversational voice",
    tone: accent,
    languageCodes,
  };
}

async function murfCredentialHealth(): Promise<MurfCatalogHealth> {
  if (!env.murfApiKey) return { configured: false, verified: true, voiceProfiles: [] };

  const now = Date.now();
  if (murfCredentialCache && murfCredentialCache.expiresAt > now) {
    return murfCredentialCache.promise;
  }

  const promise = (async (): Promise<MurfCatalogHealth> => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 3500);

    try {
      const response = await fetch("https://api.murf.ai/v1/speech/voices?model=falcon-2.1", {
        headers: { "api-key": env.murfApiKey },
        signal: controller.signal,
      });

      if (response.status === 401 || response.status === 403) {
        return {
          configured: false,
          configurationError: "Invalid Murf AI API key",
          verified: true,
          voiceProfiles: [],
        };
      }

      if (!response.ok) {
        return {
          configured: true,
          configurationError: "Murf AI key could not be verified",
          verified: false,
          voiceProfiles: [],
        };
      }

      const payload = await response.json().catch(() => null);
      const voiceProfiles = Array.isArray(payload)
        ? payload.map(toMurfVoiceProfile).filter((p): p is MurfVoiceProfile => Boolean(p))
        : [];

      return {
        configured: true,
        verified: true,
        voiceProfiles,
      };
    } catch {
      return { configured: true, verified: false, voiceProfiles: [] };
    } finally {
      clearTimeout(timeout);
    }
  })();

  murfCredentialCache = { expiresAt: now + 30_000, promise };
  void promise.then((result) => {
    if (result.verified && murfCredentialCache?.promise === promise) {
      murfCredentialCache.expiresAt = Date.now() + 5 * 60_000;
    }
  });
  return promise;
}

const openaiVoices = [
  "alloy",
  "ash",
  "ballad",
  "coral",
  "echo",
  "fable",
  "nova",
  "onyx",
  "sage",
  "shimmer",
  "verse",
];

const openaiRealtimeVoices = [
  "alloy",
  "ash",
  "ballad",
  "coral",
  "echo",
  "marin",
  "sage",
  "shimmer",
  "verse",
  "cedar",
];

export const defaultOpenAIRealtimeModel = "gpt-realtime-2.1";

export const openaiRealtimeModels: readonly string[] = [
  "gpt-realtime-2.1",
  "gpt-realtime-2.1-mini",
];

const openaiRealtimeModelAliases: Record<string, string> = {
  "gpt-realtime": "gpt-realtime-2.1",
  "gpt-realtime-2": "gpt-realtime-2.1",
  "gpt-realtime-mini": "gpt-realtime-2.1-mini",
  "gpt-4o-realtime-preview": "gpt-realtime-2.1",
  "gpt-4o-mini-realtime-preview": "gpt-realtime-2.1-mini",
  "gpt-4o-realtime": "gpt-realtime-2.1",
  "gpt-4o-mini-realtime": "gpt-realtime-2.1-mini",
};

export function normalizeOpenAIRealtimeModel(model: string) {
  const normalized = model.trim();
  if (!normalized) return defaultOpenAIRealtimeModel;
  const resolved = openaiRealtimeModelAliases[normalized] ?? normalized;
  return openaiRealtimeModels.includes(resolved) ? resolved : defaultOpenAIRealtimeModel;
}

const geminiVoices = [
  "Achernar",
  "Achird",
  "Algenib",
  "Algieba",
  "Alnilam",
  "Aoede",
  "Autonoe",
  "Callirrhoe",
  "Charon",
  "Despina",
  "Enceladus",
  "Erinome",
  "Fenrir",
  "Gacrux",
  "Iapetus",
  "Kore",
  "Laomedeia",
  "Leda",
  "Orus",
  "Pulcherrima",
  "Puck",
  "Rasalgethi",
  "Sadachbia",
  "Sadaltager",
  "Schedar",
  "Sulafat",
  "Umbriel",
  "Vindemiatrix",
  "Zephyr",
  "Zubenelgenubi",
];

export const defaultGeminiRealtimeModel = "gemini-3.1-flash-live-preview";
export const geminiRealtimeModels = [
  "gemini-3.8-live",
  "gemini-3.8-live-extended-thinking",
  "gemini-3.1-flash-live-preview",
  "gemini-3.1-pro-live-preview",
  "gemini-2.5-flash-native-audio",
  "gemini-2.5-pro-native-audio",
] as const;

const geminiRealtimeModelAliases: Record<string, string> = {
  "gemini-3.8": "gemini-3.8-live",
  "gemini-3.8-live": "gemini-3.8-live",
  "gemini-3.8-live-preview": "gemini-3.8-live",
  "gemini-3.8-realtime": "gemini-3.8-live",
  "gemini-realtime-3.8": "gemini-3.8-live",
  "gemini-realtime-3.8-live": "gemini-3.8-live",
  "gemini-live-3.8": "gemini-3.8-live",
  "gemini-3.8-flash-live": "gemini-3.8-live",
  "gemini-3.8-extended-thinking": "gemini-3.8-live-extended-thinking",
  "gemini-3.8-thinking": "gemini-3.8-live-extended-thinking",
  "gemini-3.1-pro-live-preview": "gemini-3.1-flash-live-preview",
  "gemini-2.5-pro-native-audio": "gemini-2.5-flash-native-audio",
  "gemini-2.5-flash-native-audio-preview-12-2025": "gemini-2.5-flash-native-audio",
  "gemini-2.5-flash-native-audio-latest": "gemini-2.5-flash-native-audio",
  "gemini-2.5-flash-native-audio-preview-09-2025": "gemini-2.5-flash-native-audio",
  "gemini-2.5-flash-preview-native-audio-dialog": "gemini-2.5-flash-native-audio",
  "gemini-2.5-flash-exp-native-audio-thinking-dialog": "gemini-2.5-flash-native-audio",
  "gemini-live-2.5-flash-preview": "gemini-2.5-flash-native-audio",
  "gemini-live-2.5-flash-native-audio": "gemini-2.5-flash-native-audio",
  "gemini-2.0-flash-live-001": defaultGeminiRealtimeModel,
};

export const defaultGeminiLlmModel = "gemini-2.5-flash";
export const geminiLlmModels = [
  "gemini-3.6-flash",
  "gemini-3.5-flash",
  "gemini-3.5-flash-lite",
  "gemini-2.5-flash",
  "gemini-2.5-pro",
  "gemini-2.5-flash-lite",
] as const;

// Gemini 3.1 is the first Gemini TTS generation with provider-supported audio
// streaming. Keep the retired 2.5 IDs as aliases so existing saved agents are
// upgraded automatically when their runtime metadata is built.
export const defaultGeminiTtsModel = "gemini-3.1-flash-tts-preview";
export const geminiTtsModels = [
  defaultGeminiTtsModel,
] as const;

const geminiTtsModelAliases: Record<string, string> = {
  "gemini-2.5-flash-preview-tts": defaultGeminiTtsModel,
  "gemini-2.5-pro-preview-tts": defaultGeminiTtsModel,
};

export const defaultSarvamVoiceLlmModel = "sarvam-105b-conversations";
export const sarvamVoiceLlmModels = [
  defaultSarvamVoiceLlmModel,
  "sarvam-105b",
] as const;

const sarvamLlmModelAliases: Record<string, string> = {
  "sarvam-30b": defaultSarvamVoiceLlmModel,
  "sarvam-m": defaultSarvamVoiceLlmModel,
};

function normalizeModel(model: string, models: readonly string[], fallback: string) {
  return models.includes(model) ? model : fallback;
}

export function normalizeGeminiRealtimeModel(model: string) {
  let normalized = (model || "").trim();
  if (normalized.startsWith("models/")) {
    normalized = normalized.slice("models/".length).trim();
  }
  if (!normalized) return defaultGeminiRealtimeModel;
  const resolved = geminiRealtimeModelAliases[normalized] ?? normalized;
  return normalizeModel(resolved, geminiRealtimeModels, defaultGeminiRealtimeModel);
}

export function normalizeGeminiLlmModel(model: string) {
  return normalizeModel(model, geminiLlmModels, defaultGeminiLlmModel);
}

export function normalizeGeminiTtsModel(model: string) {
  const normalized = model.trim();
  const resolved = geminiTtsModelAliases[normalized] ?? normalized;
  return normalizeModel(resolved, geminiTtsModels, defaultGeminiTtsModel);
}

export function normalizeSarvamLlmModel(model: string) {
  const normalized = model.trim();
  const resolved = sarvamLlmModelAliases[normalized] ?? normalized;
  return normalizeModel(resolved, sarvamVoiceLlmModels, defaultSarvamVoiceLlmModel);
}

export const defaultSarvamTtsModel = "bulbul:v3";
export const sarvamTtsModels = [
  "bulbul:v4",
  "bulbul:v3",
] as const;

const sarvamTtsModelAliases: Record<string, string> = {
  "bulbul-v4": "bulbul:v4",
  "bulbul:v4-flash": "bulbul:v4",
  "bulbul-v4-flash": "bulbul:v4",
  "sarvam-v4": "bulbul:v4",
  "sarvam:v4": "bulbul:v4",
  "v4": "bulbul:v4",
  "bulbul-v3": "bulbul:v3",
  "sarvam-v3": "bulbul:v3",
  "sarvam:v3": "bulbul:v3",
  "v3": "bulbul:v3",
  "bulbul:v2": "bulbul:v3",
  "bulbul-v2": "bulbul:v3",
  "sarvam-v2": "bulbul:v3",
  "sarvam:v2": "bulbul:v3",
  "v2": "bulbul:v3",
};

export function normalizeSarvamTtsModel(model: string) {
  const normalized = model.trim();
  const resolved = sarvamTtsModelAliases[normalized] ?? normalized;
  return normalizeModel(resolved, sarvamTtsModels, defaultSarvamTtsModel);
}

export function toSarvamApiTtsModel(model: string): "bulbul:v4-flash" | "bulbul:v3" | "bulbul:v2" {
  const normalized = normalizeSarvamTtsModel(model);
  if (normalized === "bulbul:v4") return "bulbul:v4-flash";
  return "bulbul:v3";
}

export function normalizeElevenLabsTtsModel(model: string) {
  const normalized = model.trim();
  // ElevenLabs documents Turbo v2.5 as functionally equivalent to Flash v2.5
  // but slower. Preserve all other explicit quality/model choices.
  if (normalized === "eleven_turbo_v2_5") return "eleven_flash_v2_5";
  if (normalized === "eleven_turbo_v2") return "eleven_flash_v2";
  return normalized;
}

export const defaultElevenLabsSttModel = "scribe_v2_realtime";
export const elevenLabsSttModels = [
  defaultElevenLabsSttModel,
  "scribe_v2",
  "scribe_v2_medical",
  // Still accepted by ElevenLabs for existing integrations, but superseded by v2.
  "scribe_v1",
] as const;

export const defaultElevenLabsTtsModel = "eleven_flash_v2_5";
export const elevenLabsTtsModels = [
  defaultElevenLabsTtsModel,
  "eleven_flash_v2",
  "eleven_multilingual_v2",
  "eleven_v3_conversational",
  "eleven_v3",
  // Deprecated IDs remain visible so existing saved agents can be migrated.
  "eleven_turbo_v2_5",
  "eleven_turbo_v2",
] as const;

const deepgramSttModels = [
  "flux-general-en",
  "flux-general-multi",
  "nova-3",
  "nova-3-general",
  "nova-3-medical",
  "nova-2-general",
  "nova-2-meeting",
  "nova-2-phonecall",
  "nova-2-finance",
  "nova-2-conversationalai",
  "nova-2-voicemail",
  "nova-2-video",
  "nova-2-medical",
  "nova-2-drivethru",
  "nova-2-automotive",
  "nova-general",
  "nova-phonecall",
  "nova-meeting",
  "enhanced-general",
  "enhanced-meeting",
  "enhanced-phonecall",
  "enhanced-finance",
  "base",
  "meeting",
  "phonecall",
  "finance",
  "conversationalai",
  "voicemail",
  "video",
] as const;

const deepgramAdditionalSttLanguages: VoiceLanguageOption[] = [
  { value: "English US", label: "English (US)", code: "en-US", sarvamStt: false, sarvamTts: false },
  { value: "English Australia", label: "English (Australia)", code: "en-AU", sarvamStt: false, sarvamTts: false },
  { value: "English New Zealand", label: "English (New Zealand)", code: "en-NZ", sarvamStt: false, sarvamTts: false },
  { value: "Spanish LATAM", label: "Spanish (Latin America)", code: "es-419", sarvamStt: false, sarvamTts: false },
  { value: "French Canada", label: "French (Canada)", code: "fr-CA", sarvamStt: false, sarvamTts: false },
  { value: "German", label: "German", code: "de-DE", sarvamStt: false, sarvamTts: false },
  { value: "Italian", label: "Italian", code: "it-IT", sarvamStt: false, sarvamTts: false },
  { value: "Portuguese Brazil", label: "Portuguese (Brazil)", code: "pt-BR", sarvamStt: false, sarvamTts: false },
  { value: "Portuguese Portugal", label: "Portuguese (Portugal)", code: "pt-PT", sarvamStt: false, sarvamTts: false },
  { value: "Dutch", label: "Dutch", code: "nl-NL", sarvamStt: false, sarvamTts: false },
  { value: "Chinese Mandarin", label: "Chinese (Mandarin)", code: "zh-CN", sarvamStt: false, sarvamTts: false },
  { value: "Chinese Taiwan", label: "Chinese (Taiwan)", code: "zh-TW", sarvamStt: false, sarvamTts: false },
  { value: "Japanese", label: "Japanese", code: "ja-JP", sarvamStt: false, sarvamTts: false },
  { value: "Korean", label: "Korean", code: "ko-KR", sarvamStt: false, sarvamTts: false },
  { value: "Russian", label: "Russian", code: "ru-RU", sarvamStt: false, sarvamTts: false },
  { value: "Turkish", label: "Turkish", code: "tr-TR", sarvamStt: false, sarvamTts: false },
  { value: "Thai", label: "Thai", code: "th-TH", sarvamStt: false, sarvamTts: false },
  { value: "Polish", label: "Polish", code: "pl-PL", sarvamStt: false, sarvamTts: false },
  { value: "Ukrainian", label: "Ukrainian", code: "uk-UA", sarvamStt: false, sarvamTts: false },
  { value: "Swedish", label: "Swedish", code: "sv-SE", sarvamStt: false, sarvamTts: false },
  { value: "Norwegian", label: "Norwegian", code: "nb-NO", sarvamStt: false, sarvamTts: false },
  { value: "Danish", label: "Danish", code: "da-DK", sarvamStt: false, sarvamTts: false },
];

const elevenLabsVoices = [
  "9BWtsMINqrJLrRacOk9x",
  "CwhRBWXzGAHq8TQ4Fs17",
  "EXAVITQu4vr4xnSDxMaL",
  "FGY2WhTYpPnrIDTdsKH5",
  "IKne3meq5aSn9XLyUdCD",
  "JBFqnCBsd6RMkjVDRZzb",
  "N2lVS1w4EtoT3dr4eOWO",
  "SAz9YHcvj6GT2YYXdXww",
  "TX3LPaxmHKxFdv7VOQHJ",
  "XB0fDUnXU5powFXDhCwa",
  "Xb7hH8MSUJpSbSDYk0k2",
  "XrExE9yKIg1WjnnlVkGX",
  "bIHbv24MWmeRgasZH58o",
  "cgSgspJ2msm6clMCkdW9",
  "cjVigY5qzO86Huf0OWal",
  "iP95p4xoKVk53GoZ742B",
  "nPczCjzI2devNBz1zQrb",
  "onwK4e9ZLuTAKqWW03F9",
  "pFZP5JQG7iQjIQuC4Bku",
  "pNInz6obpgDQGcFmaJgB",
  "pqHfZKP75CvOlQylNhV4",
  "ErXwobaYiN019PkySvjV",
  "TxGEqnHWrfWFTfGW9XjX",
  "VR6AewLTigWG4xSOukaG",
];

export type VoiceLanguageOption = {
  value: string;
  label: string;
  code: string;
  sarvamStt: boolean;
  sarvamTts: boolean;
};

export const voiceLanguages: VoiceLanguageOption[] = [
  { value: "Multilingual", label: "Auto detect", code: "unknown", sarvamStt: true, sarvamTts: false },
  { value: "English", label: "English (India)", code: "en-IN", sarvamStt: true, sarvamTts: true },
  { value: "English UK", label: "English (UK)", code: "en-GB", sarvamStt: false, sarvamTts: false },
  { value: "Hindi", label: "Hindi", code: "hi-IN", sarvamStt: true, sarvamTts: true },
  { value: "Bengali", label: "Bengali", code: "bn-IN", sarvamStt: true, sarvamTts: true },
  { value: "Tamil", label: "Tamil", code: "ta-IN", sarvamStt: true, sarvamTts: true },
  { value: "Telugu", label: "Telugu", code: "te-IN", sarvamStt: true, sarvamTts: true },
  { value: "Kannada", label: "Kannada", code: "kn-IN", sarvamStt: true, sarvamTts: true },
  { value: "Malayalam", label: "Malayalam", code: "ml-IN", sarvamStt: true, sarvamTts: true },
  { value: "Marathi", label: "Marathi", code: "mr-IN", sarvamStt: true, sarvamTts: true },
  { value: "Gujarati", label: "Gujarati", code: "gu-IN", sarvamStt: true, sarvamTts: true },
  { value: "Punjabi", label: "Punjabi", code: "pa-IN", sarvamStt: true, sarvamTts: true },
  { value: "Odia", label: "Odia", code: "od-IN", sarvamStt: true, sarvamTts: true },
  { value: "Assamese", label: "Assamese", code: "as-IN", sarvamStt: true, sarvamTts: false },
  { value: "Urdu", label: "Urdu", code: "ur-IN", sarvamStt: true, sarvamTts: false },
  { value: "Nepali", label: "Nepali", code: "ne-IN", sarvamStt: true, sarvamTts: false },
  { value: "Konkani", label: "Konkani", code: "kok-IN", sarvamStt: true, sarvamTts: false },
  { value: "Kashmiri", label: "Kashmiri", code: "ks-IN", sarvamStt: true, sarvamTts: false },
  { value: "Sindhi", label: "Sindhi", code: "sd-IN", sarvamStt: true, sarvamTts: false },
  { value: "Sanskrit", label: "Sanskrit", code: "sa-IN", sarvamStt: true, sarvamTts: false },
  { value: "Santali", label: "Santali", code: "sat-IN", sarvamStt: true, sarvamTts: false },
  { value: "Manipuri", label: "Manipuri", code: "mni-IN", sarvamStt: true, sarvamTts: false },
  { value: "Bodo", label: "Bodo", code: "brx-IN", sarvamStt: true, sarvamTts: false },
  { value: "Maithili", label: "Maithili", code: "mai-IN", sarvamStt: true, sarvamTts: false },
  { value: "Dogri", label: "Dogri", code: "doi-IN", sarvamStt: true, sarvamTts: false },
  { value: "Spanish", label: "Spanish", code: "es-ES", sarvamStt: false, sarvamTts: false },
  { value: "French", label: "French", code: "fr-FR", sarvamStt: false, sarvamTts: false },
  { value: "Portuguese Brazil", label: "Portuguese (Brazil)", code: "pt-BR", sarvamStt: false, sarvamTts: false },
  { value: "Portuguese Portugal", label: "Portuguese (Portugal)", code: "pt-PT", sarvamStt: false, sarvamTts: false },
  { value: "Arabic", label: "Arabic", code: "ar-SA", sarvamStt: false, sarvamTts: false },
  { value: "Chinese Mandarin", label: "Chinese (Mandarin)", code: "zh-CN", sarvamStt: false, sarvamTts: false },
  { value: "Indonesian", label: "Bahasa Indonesia", code: "id-ID", sarvamStt: false, sarvamTts: false },
  { value: "Hausa", label: "Hausa", code: "ha-NG", sarvamStt: false, sarvamTts: false },
  { value: "Vietnamese", label: "Vietnamese", code: "vi-VN", sarvamStt: false, sarvamTts: false },
  { value: "Khmer", label: "Khmer", code: "km-KH", sarvamStt: false, sarvamTts: false },
  { value: "Lao", label: "Lao", code: "lo-LA", sarvamStt: false, sarvamTts: false },
  { value: "Burmese", label: "Burmese", code: "my-MM", sarvamStt: false, sarvamTts: false },
  { value: "Malay", label: "Bahasa Melayu", code: "ms-MY", sarvamStt: false, sarvamTts: false },
  { value: "Cantonese", label: "Cantonese", code: "yue-HK", sarvamStt: false, sarvamTts: false },
  { value: "Mongolian", label: "Mongolian", code: "mn-MN", sarvamStt: false, sarvamTts: false },
  { value: "Kurdish", label: "Kurdish", code: "ku-IQ", sarvamStt: false, sarvamTts: false },
  { value: "Russian", label: "Russian", code: "ru-RU", sarvamStt: false, sarvamTts: false },
  { value: "Kazakh", label: "Kazakh", code: "kk-KZ", sarvamStt: false, sarvamTts: false },
  { value: "Uzbek", label: "Uzbek", code: "uz-UZ", sarvamStt: false, sarvamTts: false },
  { value: "Kyrgyz", label: "Kyrgyz", code: "ky-KG", sarvamStt: false, sarvamTts: false },
  { value: "Georgian", label: "Georgian", code: "ka-GE", sarvamStt: false, sarvamTts: false },
  { value: "Tajik", label: "Tajik", code: "tg-TJ", sarvamStt: false, sarvamTts: false },
  { value: "Turkmen", label: "Turkmen", code: "tk-TM", sarvamStt: false, sarvamTts: false },
  { value: "Armenian", label: "Armenian", code: "hy-AM", sarvamStt: false, sarvamTts: false },
  { value: "Swahili", label: "Swahili", code: "sw-KE", sarvamStt: false, sarvamTts: false },
  { value: "Dutch", label: "Dutch", code: "nl-NL", sarvamStt: false, sarvamTts: false },
  { value: "Guarani", label: "Guaraní", code: "gn-PY", sarvamStt: false, sarvamTts: false },
  { value: "Quechua", label: "Quechua", code: "qu-PE", sarvamStt: false, sarvamTts: false },
  { value: "Aymara", label: "Aymara", code: "ay-BO", sarvamStt: false, sarvamTts: false },
  { value: "Sranan Tongo", label: "Sranan Tongo", code: "srn-SR", sarvamStt: false, sarvamTts: false },
];

export const sarvamSttLanguages = voiceLanguages.filter((language) => language.sarvamStt);
export const sarvamTtsLanguages = voiceLanguages.filter((language) => language.sarvamTts);

const cartesiaTtsLanguageCodes = new Set([
  "ar", "bg", "bn", "cs", "da", "de", "el", "en", "es", "fi", "fr", "gu",
  "he", "hi", "hr", "hu", "id", "it", "ja", "ka", "kn", "ko", "ml", "mr",
  "ms", "nl", "no", "or", "pa", "pl", "pt", "ro", "ru", "sk", "sv", "ta",
  "te", "th", "tl", "tr", "uk", "ur", "vi", "zh",
]);

export const cartesiaTtsLanguages = voiceLanguages.filter((language) => {
  const code = language.code.split("-")[0]?.toLowerCase();
  return language.code !== "unknown" && cartesiaTtsLanguageCodes.has(code === "od" ? "or" : code);
});

export const cartesiaSttLanguages = voiceLanguages;

export function cartesiaLanguageCode(languageValue: string) {
  const normalized = languageValue.trim().toLowerCase();
  const language = voiceLanguages.find((item) =>
    [item.value, item.label, item.code].some((candidate) => candidate.toLowerCase() === normalized),
  );
  if (!language || language.code === "unknown") return "en";
  const code = language.code.split("-")[0]?.toLowerCase() || "en";
  return code === "od" ? "or" : code;
}

export function normalizeCartesiaSttModel(model: string, _languageValue?: string) {
  const normalizedModel = model.trim().toLowerCase();
  if (normalizedModel === "ink-whisper" || !normalizedModel) return "ink-2";
  if (normalizedModel.startsWith("ink-")) return normalizedModel;
  return "ink-2";
}

const cartesiaVoices = [
  "db6b0ed5-d5d3-463d-ae85-518a07d3c2b4",
  "47c38ca4-5f35-497b-b1a3-415245fb35e1",
  "9626c31c-bec5-4cca-baa8-f8ba9e84c8bc",
  "62ae83ad-4f6a-430b-af41-a9bede9286ca",
  "ef191366-f52f-447a-a398-ed8c0f2943a1",
] as const;

const cartesiaVoiceProfiles = [
  {
    value: cartesiaVoices[0],
    label: "Skylar",
    gender: "female" as const,
    model: "sonic-3.6",
    useCase: "Conversational agents",
    tone: "warm and natural",
    languageCodes: ["en-US"],
  },
  {
    value: cartesiaVoices[1],
    label: "Daniel",
    gender: "male" as const,
    model: "sonic-3.6",
    useCase: "Sales and support",
    tone: "clear and confident",
    languageCodes: ["en-US"],
  },
  {
    value: cartesiaVoices[2],
    label: "Jacqueline",
    gender: "female" as const,
    model: "sonic-3.6",
    useCase: "Customer care",
    tone: "professional and friendly",
    languageCodes: ["en-US"],
  },
  {
    value: cartesiaVoices[3],
    label: "Gemma",
    gender: "female" as const,
    model: "sonic-3.6",
    useCase: "Conversational agents",
    tone: "natural British English",
    languageCodes: ["en-GB"],
  },
  {
    value: cartesiaVoices[4],
    label: "Archie",
    gender: "male" as const,
    model: "sonic-3.6",
    useCase: "Sales and support",
    tone: "confident British English",
    languageCodes: ["en-GB"],
  },
] as const;

export const defaultDeepgramTtsModel = "aura-2";
export const deepgramTtsModels = ["aura-2", "aura-1"] as const;

export function normalizeDeepgramTtsModel(model: string) {
  const normalized = model.trim().toLowerCase();
  if (normalized.startsWith("aura-1") || normalized === "aura") return "aura-1";
  return "aura-2";
}

export const deepgramAuraVoices = [
  "aura-2-thalia-en",
  "aura-2-asteria-en",
  "aura-2-luna-en",
  "aura-2-orion-en",
  "aura-2-arcas-en",
  "aura-2-aurora-en",
  "aura-2-zeus-en",
  "aura-2-helios-en",
  "aura-asteria-en",
  "aura-luna-en",
  "aura-stella-en",
  "aura-athena-en",
  "aura-hera-en",
  "aura-orion-en",
  "aura-arcas-en",
  "aura-perseus-en",
  "aura-angus-en",
  "aura-orpheus-en",
  "aura-helios-en",
  "aura-zeus-en",
] as const;

export const deepgramAuraVoiceProfiles = [
  {
    value: "aura-2-thalia-en",
    label: "Thalia (Aura-2)",
    gender: "female" as const,
    model: "aura-2",
    useCase: "Conversational agents",
    tone: "clear and friendly",
    languageCodes: ["en-US"],
  },
  {
    value: "aura-2-asteria-en",
    label: "Asteria (Aura-2)",
    gender: "female" as const,
    model: "aura-2",
    useCase: "Customer support",
    tone: "warm and natural",
    languageCodes: ["en-US"],
  },
  {
    value: "aura-2-luna-en",
    label: "Luna (Aura-2)",
    gender: "female" as const,
    model: "aura-2",
    useCase: "Virtual assistants",
    tone: "calm and pleasant",
    languageCodes: ["en-US"],
  },
  {
    value: "aura-2-orion-en",
    label: "Orion (Aura-2)",
    gender: "male" as const,
    model: "aura-2",
    useCase: "Sales and outreach",
    tone: "confident and engaging",
    languageCodes: ["en-US"],
  },
  {
    value: "aura-2-arcas-en",
    label: "Arcas (Aura-2)",
    gender: "male" as const,
    model: "aura-2",
    useCase: "Technical assistance",
    tone: "authoritative and deep",
    languageCodes: ["en-US"],
  },
  {
    value: "aura-2-aurora-en",
    label: "Aurora (Aura-2)",
    gender: "female" as const,
    model: "aura-2",
    useCase: "Conversational agents",
    tone: "cheerful and bright",
    languageCodes: ["en-US"],
  },
  {
    value: "aura-2-zeus-en",
    label: "Zeus (Aura-2)",
    gender: "male" as const,
    model: "aura-2",
    useCase: "Formal announcements",
    tone: "commanding and articulate",
    languageCodes: ["en-US"],
  },
  {
    value: "aura-2-helios-en",
    label: "Helios (Aura-2)",
    gender: "male" as const,
    model: "aura-2",
    useCase: "Customer support",
    tone: "warm and energetic",
    languageCodes: ["en-US"],
  },
  {
    value: "aura-asteria-en",
    label: "Asteria (Aura)",
    gender: "female" as const,
    model: "aura-1",
    useCase: "Customer care",
    tone: "conversational",
    languageCodes: ["en-US"],
  },
  {
    value: "aura-luna-en",
    label: "Luna (Aura)",
    gender: "female" as const,
    model: "aura-1",
    useCase: "Virtual assistant",
    tone: "calm",
    languageCodes: ["en-US"],
  },
  {
    value: "aura-orion-en",
    label: "Orion (Aura)",
    gender: "male" as const,
    model: "aura-1",
    useCase: "Sales calls",
    tone: "clear and professional",
    languageCodes: ["en-US"],
  },
  {
    value: "aura-angus-en",
    label: "Angus (Aura)",
    gender: "male" as const,
    model: "aura-1",
    useCase: "British/Irish English",
    tone: "Irish English accent",
    languageCodes: ["en-GB"],
  },
] as const;

export const defaultAzureTtsModel = "azure-neural";
export const azureTtsModels = ["azure-neural"] as const;

export function normalizeAzureTtsModel(model: string) {
  return "azure-neural";
}

export const defaultAzureLlmModel = "gpt-4o-mini";
export const azureLlmModels = [
  "gpt-4o-mini",
  "gpt-4o",
] as const;

export function normalizeAzureLlmModel(model: string) {
  const normalized = model.trim();
  return normalizeModel(normalized, azureLlmModels, defaultAzureLlmModel);
}

export const defaultAzureSttModel = "azure-speech-stt";
export const azureSttModels = ["azure-speech-stt"] as const;

export function normalizeAzureSttModel(model: string) {
  return "azure-speech-stt";
}

export const azureSttLanguages = voiceLanguages;

export const azureVoices = [
  "en-US-JennyNeural",
  "en-US-GuyNeural",
  "en-US-AriaNeural",
  "en-US-DavisNeural",
  "en-IN-NeerjaNeural",
  "en-IN-PrabhatNeural",
  "hi-IN-SwaraNeural",
  "hi-IN-MadhurNeural",
  "en-GB-SoniaNeural",
  "en-GB-RyanNeural",
  "es-ES-ElviraNeural",
  "fr-FR-DeniseNeural",
  "de-DE-KatjaNeural",
  "ar-SA-ZariyahNeural",
] as const;

export const azureVoiceProfiles = [
  {
    value: "en-US-JennyNeural",
    label: "Jenny (en-US)",
    gender: "female" as const,
    model: "azure-neural",
    useCase: "Conversational & support",
    tone: "warm and friendly",
    languageCodes: ["en-US"],
  },
  {
    value: "en-US-GuyNeural",
    label: "Guy (en-US)",
    gender: "male" as const,
    model: "azure-neural",
    useCase: "Professional assistance",
    tone: "natural and confident",
    languageCodes: ["en-US"],
  },
  {
    value: "en-US-AriaNeural",
    label: "Aria (en-US)",
    gender: "female" as const,
    model: "azure-neural",
    useCase: "Dynamic conversation",
    tone: "versatile and expressive",
    languageCodes: ["en-US"],
  },
  {
    value: "en-US-DavisNeural",
    label: "Davis (en-US)",
    gender: "male" as const,
    model: "azure-neural",
    useCase: "Customer service",
    tone: "calm and reassuring",
    languageCodes: ["en-US"],
  },
  {
    value: "en-IN-NeerjaNeural",
    label: "Neerja (en-IN)",
    gender: "female" as const,
    model: "azure-neural",
    useCase: "Indian English calling",
    tone: "natural Indian English",
    languageCodes: ["en-IN"],
  },
  {
    value: "en-IN-PrabhatNeural",
    label: "Prabhat (en-IN)",
    gender: "male" as const,
    model: "azure-neural",
    useCase: "Indian English calling",
    tone: "clear Indian English",
    languageCodes: ["en-IN"],
  },
  {
    value: "hi-IN-SwaraNeural",
    label: "Swara (hi-IN)",
    gender: "female" as const,
    model: "azure-neural",
    useCase: "Hindi conversation",
    tone: "expressive Hindi",
    languageCodes: ["hi-IN", "hi"],
  },
  {
    value: "hi-IN-MadhurNeural",
    label: "Madhur (hi-IN)",
    gender: "male" as const,
    model: "azure-neural",
    useCase: "Hindi assistance",
    tone: "professional Hindi",
    languageCodes: ["hi-IN", "hi"],
  },
  {
    value: "en-GB-SoniaNeural",
    label: "Sonia (en-GB)",
    gender: "female" as const,
    model: "azure-neural",
    useCase: "British English",
    tone: "natural British",
    languageCodes: ["en-GB"],
  },
  {
    value: "en-GB-RyanNeural",
    label: "Ryan (en-GB)",
    gender: "male" as const,
    model: "azure-neural",
    useCase: "British English",
    tone: "professional British",
    languageCodes: ["en-GB"],
  },
  {
    value: "es-ES-ElviraNeural",
    label: "Elvira (es-ES)",
    gender: "female" as const,
    model: "azure-neural",
    useCase: "Spanish conversation",
    tone: "warm and natural Spanish",
    languageCodes: ["es-ES", "es"],
  },
  {
    value: "fr-FR-DeniseNeural",
    label: "Denise (fr-FR)",
    gender: "female" as const,
    model: "azure-neural",
    useCase: "French conversation",
    tone: "natural French",
    languageCodes: ["fr-FR", "fr"],
  },
  {
    value: "de-DE-KatjaNeural",
    label: "Katja (de-DE)",
    gender: "female" as const,
    model: "azure-neural",
    useCase: "German conversation",
    tone: "clear German",
    languageCodes: ["de-DE", "de"],
  },
  {
    value: "ar-SA-ZariyahNeural",
    label: "Zariyah (ar-SA)",
    gender: "female" as const,
    model: "azure-neural",
    useCase: "Arabic conversation",
    tone: "natural Arabic",
    languageCodes: ["ar-SA", "ar"],
  },
] as const;

export const defaultMurfTtsModel = "falcon-2.1";
export const murfTtsModels = ["falcon-2.1", "falcon-2"] as const;

export const defaultMurfSttModel = "finch_indic_1.0";
export const murfSttModels = ["finch_indic_1.0", "finch_global_1.0"] as const;

export function normalizeMurfSttModel(model: string) {
  const cleaned = model.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (!cleaned) return defaultMurfSttModel;
  if (cleaned === "finch_global_1.0" || cleaned === "finch_global" || cleaned === "murf_finch_global") {
    return "finch_global_1.0";
  }
  if (cleaned === "finch_indic_1.0" || cleaned === "finch_indic" || cleaned === "murf_finch_indic" || cleaned === "finch") {
    return "finch_indic_1.0";
  }
  return normalizeModel(cleaned, murfSttModels, defaultMurfSttModel);
}

const murfIndicSttLanguageCodes = new Set([
  "en", "hi", "as", "bn", "gu", "kn", "ml", "mr", "or", "od", "pa", "ta", "te",
]);
const murfGlobalSttLanguageCodes = new Set([
  "en", "de", "es", "fr", "it", "pt", "nl",
]);

export const murfIndicSttLanguages = voiceLanguages.filter((language) => {
  if (language.code === "unknown") return true;
  const base = language.code.split("-")[0]?.toLowerCase() ?? "";
  return murfIndicSttLanguageCodes.has(base);
});

export const murfGlobalSttLanguages = voiceLanguages.filter((language) => {
  if (language.code === "unknown") return true;
  const base = language.code.split("-")[0]?.toLowerCase() ?? "";
  return murfGlobalSttLanguageCodes.has(base);
});

export const murfSttLanguages = voiceLanguages.filter((language) => {
  if (language.code === "unknown") return true;
  const base = language.code.split("-")[0]?.toLowerCase() ?? "";
  return murfIndicSttLanguageCodes.has(base) || murfGlobalSttLanguageCodes.has(base);
});

export const murfSttLanguagesByModel = {
  "finch_indic_1.0": murfIndicSttLanguages,
  "finch_global_1.0": murfGlobalSttLanguages,
};

export function murfSttLanguageCode(languageValue: string): string | undefined {
  const normalized = languageValue.trim().toLowerCase();
  if (!normalized || normalized === "multilingual" || normalized === "unknown" || normalized === "auto") {
    return undefined;
  }
  const matched = voiceLanguages.find((item) =>
    [item.value, item.label, item.code].some((candidate) => candidate.toLowerCase() === normalized),
  );
  const code = matched && matched.code !== "unknown" ? matched.code : normalized;
  const base = code.split("-")[0]?.toLowerCase() ?? "";
  if (base === "od") return "or";
  return /^[a-z]{2}$/.test(base) ? base : undefined;
}

export function normalizeMurfTtsModel(model: string) {
  const cleaned = model.trim().toLowerCase().replace(/\s+/g, "-");
  if (!cleaned) return defaultMurfTtsModel;
  if (cleaned === "falcon-2.1" || cleaned === "falcon-21" || cleaned === "murf-falcon-2.1" || cleaned === "murf-falcon-21" || cleaned === "falcon2.1") {
    return "falcon-2.1";
  }
  if (cleaned === "falcon-2" || cleaned === "falcon2" || cleaned === "murf-falcon-2") {
    return "falcon-2";
  }
  if (cleaned === "falcon" || cleaned === "murf-falcon") {
    return "falcon-2.1";
  }
  return normalizeModel(cleaned, murfTtsModels, defaultMurfTtsModel);
}

export function murfLanguageLocale(languageValue: string): string | undefined {
  const value = languageValue.trim();
  if (!value || value.toLowerCase() === "multilingual" || value.toLowerCase() === "unknown") {
    return undefined;
  }
  const matched = voiceLanguages.find((language) =>
    [language.value, language.label, language.code].some(
      (candidate) => candidate.toLowerCase() === value.toLowerCase(),
    ),
  );
  const code = matched && matched.code !== "unknown"
    ? matched.code
    : /^[a-z]{2}-[A-Z]{2}$/.test(value)
      ? value
      : undefined;
  if (!code) return undefined;
  if (code.toLowerCase() === "en-gb") return "en-UK";
  if (code.toLowerCase() === "ar-sa") return "ar-XA";
  return code;
}

export const murfVoices = [
  "en-US-gordon",
  "en-US-natalie",
  "en-US-alina",
  "en-US-daniel",
  "en-US-miles",
  "en-US-luna",
  "en-UK-hazel",
  "en-UK-hugo",
  "en-IN-isha",
  "en-IN-samar",
  "en-IN-arohi",
  "en-IN-nikhil",
  "hi-IN-khyati",
  "hi-IN-chirag",
  "es-ES-elvira",
  "fr-FR-justine",
  "de-DE-lara",
] as const;

export const murfVoiceProfiles = [
  {
    value: "en-US-gordon",
    label: "Gordon (M) · en-US",
    gender: "male" as const,
    model: "falcon-2.1",
    useCase: "Real-time conversational agent",
    tone: "natural and crisp",
    languageCodes: ["en-US", "en"],
  },
  {
    value: "en-US-natalie",
    label: "Natalie (F) · en-US",
    gender: "female" as const,
    model: "falcon-2.1",
    useCase: "Customer support & booking",
    tone: "warm and conversational",
    languageCodes: ["en-US", "en"],
  },
  {
    value: "en-US-alina",
    label: "Alina (F) · en-US",
    gender: "female" as const,
    model: "falcon-2.1",
    useCase: "Concierge & front desk",
    tone: "friendly and clear",
    languageCodes: ["en-US", "en"],
  },
  {
    value: "en-US-daniel",
    label: "Daniel (M) · en-US",
    gender: "male" as const,
    model: "falcon-2.1",
    useCase: "Sales & advisory calls",
    tone: "confident and authoritative",
    languageCodes: ["en-US", "en"],
  },
  {
    value: "en-US-miles",
    label: "Miles (M) · en-US",
    gender: "male" as const,
    model: "falcon-2.1",
    useCase: "Casual outreach",
    tone: "relaxed and engaging",
    languageCodes: ["en-US", "en"],
  },
  {
    value: "en-US-luna",
    label: "Luna (F) · en-US",
    gender: "female" as const,
    model: "falcon-2.1",
    useCase: "Healthcare & intake",
    tone: "calm and empathetic",
    languageCodes: ["en-US", "en"],
  },
  {
    value: "en-UK-hazel",
    label: "Hazel (F) · en-GB",
    gender: "female" as const,
    model: "falcon-2.1",
    useCase: "UK reception & advisory",
    tone: "articulate British",
    languageCodes: ["en-GB", "en"],
  },
  {
    value: "en-UK-hugo",
    label: "Hugo (M) · en-GB",
    gender: "male" as const,
    model: "falcon-2.1",
    useCase: "UK customer service",
    tone: "polished British",
    languageCodes: ["en-GB", "en"],
  },
  {
    value: "en-IN-isha",
    label: "Isha (F) · en-IN",
    gender: "female" as const,
    model: "falcon-2.1",
    useCase: "Indian English & Hindi calls",
    tone: "warm Indian conversational",
    languageCodes: ["en-IN", "hi-IN"],
  },
  {
    value: "en-IN-samar",
    label: "Samar (M) · en-IN",
    gender: "male" as const,
    model: "falcon-2.1",
    useCase: "Indian sales & support",
    tone: "clear and professional",
    languageCodes: ["en-IN", "hi-IN"],
  },
  {
    value: "en-IN-arohi",
    label: "Arohi (F) · en-IN",
    gender: "female" as const,
    model: "falcon-2.1",
    useCase: "Bilingual support",
    tone: "expressive and natural",
    languageCodes: ["en-IN", "hi-IN"],
  },
  {
    value: "en-IN-nikhil",
    label: "Nikhil (M) · en-IN",
    gender: "male" as const,
    model: "falcon-2.1",
    useCase: "Operations & callbacks",
    tone: "steady and helpful",
    languageCodes: ["en-IN", "hi-IN"],
  },
  {
    value: "hi-IN-khyati",
    label: "Khyati (F) · hi-IN",
    gender: "female" as const,
    model: "falcon-2.1",
    useCase: "Hindi customer care",
    tone: "natural Hindi",
    languageCodes: ["hi-IN", "en-IN"],
  },
  {
    value: "hi-IN-chirag",
    label: "Chirag (M) · hi-IN",
    gender: "male" as const,
    model: "falcon-2.1",
    useCase: "Hindi sales & assistance",
    tone: "confident Hindi",
    languageCodes: ["hi-IN", "en-IN"],
  },
  {
    value: "es-ES-elvira",
    label: "Elvira (F) · es-ES",
    gender: "female" as const,
    model: "falcon-2.1",
    useCase: "Spanish customer care",
    tone: "warm Spanish",
    languageCodes: ["es-ES", "es"],
  },
  {
    value: "fr-FR-justine",
    label: "Justine (F) · fr-FR",
    gender: "female" as const,
    model: "falcon-2.1",
    useCase: "French conversation",
    tone: "natural French",
    languageCodes: ["fr-FR", "fr"],
  },
  {
    value: "de-DE-lara",
    label: "Lara (F) · de-DE",
    gender: "female" as const,
    model: "falcon-2.1",
    useCase: "German conversation",
    tone: "clear German",
    languageCodes: ["de-DE", "de"],
  },
] as const;

const elevenLabsV25LanguageCodes = new Set([
  'en', 'hi', 'ta', 'es', 'fr', 'pt', 'ar', 'zh', 'id', 'nl', 'ru', 'ms', 'vi',
]);
const elevenLabsV3LanguageCodes = new Set([
  'en', 'as', 'bn', 'gu', 'hi', 'kn', 'ml', 'mr', 'ne', 'pa', 'sd', 'ta', 'te', 'ur', 'es', 'fr',
  'pt', 'ar', 'zh', 'id', 'ha', 'hy', 'ka', 'kk', 'ky', 'ms', 'ru', 'sw', 'vi', 'nl',
]);
const elevenLabsV25Languages = voiceLanguages.filter((language) =>
  elevenLabsV25LanguageCodes.has(language.code.split('-')[0]?.toLowerCase()));
const elevenLabsV3Languages = voiceLanguages.filter((language) =>
  elevenLabsV3LanguageCodes.has(language.code.split('-')[0]?.toLowerCase()));
const elevenLabsLanguagesByModel = {
  eleven_flash_v2_5: elevenLabsV25Languages,
  eleven_flash_v2: voiceLanguages.filter((language) => language.code.split('-')[0]?.toLowerCase() === 'en'),
  eleven_turbo_v2_5: elevenLabsV25Languages,
  eleven_turbo_v2: voiceLanguages.filter((language) => language.code.split('-')[0]?.toLowerCase() === 'en'),
  eleven_multilingual_v2: elevenLabsV25Languages,
  eleven_v3_conversational: elevenLabsV3Languages,
  eleven_v3: elevenLabsV3Languages,
};

const deepgramLanguageAliases: Record<string, string> = {
  Multilingual: "multi",
  unknown: "multi",
  "hi-IN": "hi",
  "bn-IN": "bn",
  "gu-IN": "gu",
  "kn-IN": "kn",
  "mr-IN": "mr",
  "ta-IN": "ta",
  "te-IN": "te",
  "ur-IN": "ur",
  "es-ES": "es",
  "fr-FR": "fr",
  "de-DE": "de",
  "it-IT": "it",
  "pt-PT": "pt",
  "nl-NL": "nl",
  "ja-JP": "ja",
  "ko-KR": "ko",
  "ru-RU": "ru",
  "tr-TR": "tr",
  "id-ID": "id",
  "th-TH": "th",
  "pl-PL": "pl",
  "uk-UA": "uk",
  "sv-SE": "sv",
  "nb-NO": "no",
  "da-DK": "da",
  Hindi: "hi",
  Bengali: "bn",
  Gujarati: "gu",
  Kannada: "kn",
  Marathi: "mr",
  Tamil: "ta",
  Telugu: "te",
  Urdu: "ur",
  Spanish: "es",
  French: "fr",
  German: "de",
  Italian: "it",
  Dutch: "nl",
  Japanese: "ja",
  Korean: "ko",
  Russian: "ru",
  Turkish: "tr",
  Indonesian: "id",
  Thai: "th",
  Polish: "pl",
  Ukrainian: "uk",
  Swedish: "sv",
  Norwegian: "no",
  Danish: "da",
};

const deepgramSupportedLanguageCodes = new Set([
  "multi",
  "da",
  "de",
  "en",
  "en-AU",
  "en-GB",
  "en-IN",
  "en-NZ",
  "en-US",
  "es",
  "es-419",
  "es-LATAM",
  "fr",
  "fr-CA",
  "bn",
  "gu",
  "hi",
  "hi-Latn",
  "id",
  "it",
  "ja",
  "kn",
  "ko",
  "mr",
  "nl",
  "no",
  "pl",
  "pt",
  "pt-BR",
  "ru",
  "sv",
  "ta",
  "taq",
  "te",
  "th",
  "tr",
  "uk",
  "ur",
  "zh",
  "zh-CN",
  "zh-TW",
]);

const deepgramMultilingualSafeModels = new Set([
  "flux-general-multi",
  "nova-3",
  "nova-3-general",
  "nova-2-general",
  "nova-general",
  "enhanced-general",
  "base",
  "whisper-tiny",
  "whisper-base",
  "whisper-small",
  "whisper-medium",
  "whisper-large",
]);

const deepgramFluxMultiLanguages = new Set(["en", "es", "fr", "de", "hi", "ru", "pt", "ja", "it", "nl"]);

const deepgramNova3Languages = new Set([
  "en",
  "es",
  "fr",
  "de",
  "it",
  "ja",
  "ko",
  "nl",
  "pt",
  "ru",
  "tr",
  "zh",
  "hi",
  "bn",
  "gu",
  "kn",
  "mr",
  "ta",
  "te",
  "ur",
  "id",
]);

const deepgramNova2GeneralLanguages = new Set([
  "en",
  "es",
  "fr",
  "de",
  "it",
  "ja",
  "ko",
  "nl",
  "pt",
  "ru",
  "tr",
  "zh",
  "hi",
  "id",
  "th",
  "pl",
  "uk",
  "sv",
  "no",
  "da",
]);

const deepgramEnhancedGeneralLanguages = new Set([
  "en",
  "es",
  "fr",
  "de",
  "it",
  "ja",
  "ko",
  "nl",
  "pt",
  "ru",
  "zh",
  "hi",
  "ta",
]);

const deepgramBaseLanguages = new Set([
  "en",
  "es",
  "fr",
  "de",
  "it",
  "ja",
  "ko",
  "nl",
  "pt",
  "ru",
  "zh",
  "hi",
]);

const deepgramWhisperModels = new Set([
  "whisper-tiny",
  "whisper-base",
  "whisper-small",
  "whisper-medium",
  "whisper-large",
]);

const deepgramEnglishOnlyModels = new Set([
  "flux-general-en",
  "nova-2-meeting",
  "nova-2-phonecall",
  "nova-2-finance",
  "nova-2-conversationalai",
  "nova-2-voicemail",
  "nova-2-video",
  "nova-2-medical",
  "nova-2-drivethru",
  "nova-2-automotive",
  "nova-phonecall",
  "nova-meeting",
  "enhanced-meeting",
  "enhanced-phonecall",
  "enhanced-finance",
  "meeting",
  "phonecall",
  "finance",
  "conversationalai",
  "voicemail",
  "video",
]);

export function deepgramLanguageCode(languageValue: string) {
  const normalized = languageValue.trim().toLowerCase();
  const matched = [...voiceLanguages, ...deepgramAdditionalSttLanguages].find((language) =>
    [language.value, language.label, language.code].some(
      (candidate) => candidate.toLowerCase() === normalized,
    ),
  );
  const rawCode = matched?.code ?? languageValue;
  const exact = deepgramLanguageAliases[rawCode] ?? deepgramLanguageAliases[matched?.value ?? ""];
  if (exact) return exact;
  if (deepgramSupportedLanguageCodes.has(rawCode)) return rawCode;
  const baseCode = rawCode.split("-")[0];
  return deepgramSupportedLanguageCodes.has(baseCode) ? baseCode : "multi";
}

export function deepgramModelForLanguage(model: string, languageValue: string) {
  const availableModels = deepgramModelsForLanguage([...deepgramSttModels], languageValue);
  if (availableModels.includes(model)) return model;
  return availableModels[0] ?? "nova-3";
}

export function deepgramModelsForLanguage(models: readonly string[], languageValue: string) {
  const language = deepgramLanguageCode(languageValue);
  const baseLanguage = language.split("-")[0];
  if (language === "multi") {
    return models.filter((model) => model === "flux-general-multi" || deepgramMultilingualSafeModels.has(model));
  }
  if (baseLanguage === "en") return [...models];

  return models.filter((model) => {
    if (model === "flux-general-multi") return deepgramFluxMultiLanguages.has(baseLanguage);
    if (model === "nova-3" || model === "nova-3-general") return deepgramNova3Languages.has(baseLanguage);
    if (model === "nova-2-general" || model === "nova-general") return deepgramNova2GeneralLanguages.has(baseLanguage);
    if (model === "enhanced-general") return deepgramEnhancedGeneralLanguages.has(baseLanguage);
    if (model === "base") return deepgramBaseLanguages.has(baseLanguage);
    if (deepgramWhisperModels.has(model)) return true;
    return !deepgramEnglishOnlyModels.has(model);
  });
}

function isDeepgramLanguageSupported(language: VoiceLanguageOption) {
  const exact = deepgramLanguageAliases[language.code] ?? deepgramLanguageAliases[language.value];
  if (exact) return deepgramSupportedLanguageCodes.has(exact);
  if (deepgramSupportedLanguageCodes.has(language.code)) return true;
  return deepgramSupportedLanguageCodes.has(language.code.split("-")[0]);
}

export const deepgramSttLanguages = [
  ...voiceLanguages,
  ...deepgramAdditionalSttLanguages,
].filter((language, index, languages) => {
  return (
    isDeepgramLanguageSupported(language) &&
    languages.findIndex((item) => item.value === language.value) === index
  );
});

const sarvamV3Voices = [
  "shubh",
  "aditya",
  "ritu",
  "priya",
  "neha",
  "rahul",
  "pooja",
  "rohan",
  "simran",
  "kavya",
  "amit",
  "dev",
  "ishita",
  "shreya",
  "ratan",
  "varun",
  "manan",
  "sumit",
  "roopa",
  "kabir",
  "aayan",
  "ashutosh",
  "advait",
  "amelia",
  "sophia",
  "anand",
  "tanya",
  "tarun",
  "sunny",
  "mani",
  "gokul",
  "vijay",
  "shruti",
  "suhani",
  "mohit",
  "kavitha",
  "rehan",
  "soham",
  "rupali",
];

export const sarvamV4AllSpeakers = [
  "aayan_hi_conversational", "amit_hi_conversational", "ashutosh_hi_conversational", "kabir_hi_conversational",
  "kavya_hi_conversational", "manan_hi_conversational", "rahul_hi_conversational", "sumit_hi_conversational",
  "kangkana_as_conversational", "mouchumi_as_conversational", "bappa_bn_conversation", "roopa_bn_conversational",
  "aditi_en_stories", "aparna_en_companion", "aparna_en_edtech", "ashwin_en_sports", "ashwin_en_sports_energetic",
  "chandrika_en_stories", "dev_en_recovery", "dev_en_conversational", "deven_en_conversation", "ishita_en_customer",
  "ishita_en_medical", "ishita_en_numbers", "ishita_en_social", "ishita_en_stories", "kalpit_en_edtech",
  "nachiket_en_ads", "neha_en_customer", "neha_en_latenight", "nupur_en_kids", "ojas_en_social", "ritu_en_edtech",
  "ritu_en_latenight", "ritu_en_medical", "ritu_en_reels", "rohan_en_recovery", "roopa_en_conversational",
  "rustom_en_suspense", "sanchita_en_companion", "sanchita_en_insurance", "sanchita_en_recovery", "sanchita_en_market",
  "sanchita_en_social", "shabana_en_edtech", "shalini_en_companion", "shalini_en_customer", "shubh_en_narration",
  "shubh_en_numbers", "shubh_en_ads", "shubh_en_recovery", "shubh_en_audiobook", "shubh_en_narration_gentle",
  "shubh_en_sports", "simran_en_narration", "simran_en_automobile", "simran_en_conversation", "simran_en_customer",
  "simran_en_edtech", "simran_en_edtech_bot", "simran_en_sales", "simran_en_recovery", "simran_en_ads",
  "simran_en_therapist", "sunny_en_social", "varun_en_ads", "varun_en_suspense", "zarina_en_conversation",
  "ishita_enhi_companion", "ishita_enhi_customer", "ishita_enhi_customer_expressive", "sanchita_enhi_companion",
  "shalini_enhi_companion", "shalini_enhi_customer", "shubh_enhi_companion", "shubh_enhi_ads", "shubh_enhi_banking",
  "simran_enhi_companion", "simran_enhi_customer", "simran_enhi_banking_expressive", "sunny_enhi_customer",
  "bhavik_gu_conversation", "pooja_gu_conversational", "pooja_gu_customer", "aditya_hi_conversational",
  "aditya_hi_sales", "anand_hi_documentary", "anand_hi_news", "aparna_hi_customer", "aparna_hi_kyc",
  "ashok_hi_character", "ashok_hi_news", "chhavi_hi_kids", "ishita_hi_ads", "ishita_hi_edtech", "ishita_hi_banking",
  "ishita_hi_ads_informal", "ishita_hi_devotional", "ishita_hi_numbers", "ishita_hi_social", "kunal_hi_kids",
  "mahesh_hi_documentary", "mani_hi_devotional", "mani_hi_conversational", "mohit_hi_conversational",
  "nachiket_hi_devotional", "priya_hi_recovery", "ratan_hi_latenight", "ratan_hi_customer_expressive",
  "ratan_hi_documentary", "ratan_hi_devotional", "ratan_hi_recovery", "ratan_hi_social", "ratan_hi_sports",
  "ratan_hi_latenight_warm", "rehan_hi_social", "ritu_hi_customer_utility", "ritu_hi_kids", "ritu_hi_conversation",
  "ritu_hi_customer", "ritu_hi_edtech", "ritu_hi_ads_formal", "ritu_hi_banking", "ritu_hi_ads_informal",
  "ritu_hi_insurance", "ritu_hi_edtech_bot", "ritu_hi_medical", "ritu_hi_sales", "ritu_hi_reels", "ritu_hi_social",
  "ritu_hi_customer_warm", "ritu_hi_social_lively", "roopa_hi_companion", "roopa_hi_narration", "roopa_hi_recovery",
  "roopa_hi_market", "roopa_hi_conversational", "sanchita_hi_assistant", "sanchita_hi_edtech", "sanchita_hi_banking",
  "sanchita_hi_feedback", "sanchita_hi_ads_formal", "sanchita_hi_ads_informal", "sanchita_hi_interview",
  "sanchita_hi_romantic", "sanchita_hi_market", "sanchita_hi_social", "sanchita_hi_kyc", "sarika_hi_conversation",
  "shalini_hi_companion", "shalini_hi_social", "shreya_hi_conversational", "shreya_hi_news", "shruti_hi_edtech",
  "shubh_hi_customer", "shubh_hi_ecomm", "shubh_hi_stories_mixed", "shubh_hi_devotional", "shubh_hi_ads",
  "shubh_hi_recovery", "shubh_hi_stories_dramatic", "simran_hi_assistant", "simran_hi_narration",
  "simran_hi_automobile", "simran_hi_conversation", "simran_hi_news_breaking", "simran_hi_social_energetic",
  "simran_hi_social_excited", "simran_hi_latenight", "simran_hi_news", "simran_hi_recovery", "simran_hi_sales",
  "suchitra_hi_ecomm", "suhani_hi_social", "sunny_hi_ads", "sunny_hi_reels", "tarun_hi_conversational",
  "tarun_hi_sales", "chaitra_hi_customer", "shilpa_hi_narration", "tanya_hi_narration", "chaitra_kn_conversation",
  "chaitra_kn_narration", "chetan_kn_conversation", "suchitra_kn_narration", "ishita_mr_conversational",
  "mrunal_mr_narration", "neha_mr_narration", "nilesh_mr_conversation", "ritu_mr_insurance", "ritu_mr_narration",
  "rupali_mr_stories", "soham_mr_narration", "anand_pa_conversation", "anand_pa_customer", "harpreet_pa_narration",
  "jaspal_pa_banking", "gokul_ta_narration", "vetri_ta_ads", "vetri_ta_suspense", "vijay_ta_narration",
  "kavitha_te_conversation", "kavitha_te_narration", "pooja_te_conversation", "tarun_te_narration",
  "amelia_en_conversational", "sophia_en_conversational", "bimal_bn_suspense", "girish_en_documentary",
  "girish_en_devotional", "payal_en_edtech", "sarang_en_narration", "aarti_hi_customer", "advait_hi_character",
  "aryaman_hi_ads", "chirag_hi_social", "girish_hi_devotional", "mukul_hi_ads", "mukul_hi_suspense",
  "suman_hi_companion", "vaibhav_hi_social", "vandana_hi_ecomm", "vipul_hi_social", "mukul_mr_stories",
] as const;

export const sarvamV4Voices = sarvamV4AllSpeakers;

export function resolveSarvamSpeaker(voice: string, model: string, language?: string): string {
  const trimmed = (voice || "").trim();
  const apiModel = toSarvamApiTtsModel(model);
  if (apiModel !== "bulbul:v4-flash") {
    // For v3 and v2, strip any v4 suffix if present (e.g. shubh_en_narration -> shubh)
    const base = trimmed.split("_")[0];
    return sarvamV3Voices.includes(base) ? base : "shubh";
  }

  // If already a valid v4 speaker (contains underscore like shubh_en_narration)
  if (trimmed.includes("_")) {
    return trimmed;
  }

  // Map legacy v3 speaker name to best v4 speaker based on language
  const baseName = trimmed.toLowerCase() || "shubh";
  const lang = (language || "").toLowerCase();
  const isEnglish = lang.startsWith("en");
  const isHindi = lang.startsWith("hi");

  const preferredPrefix = isHindi
    ? `${baseName}_hi_`
    : isEnglish
      ? `${baseName}_en_`
      : `${baseName}_`;

  const found = sarvamV4AllSpeakers.find((s) => s.startsWith(preferredPrefix))
    ?? sarvamV4AllSpeakers.find((s) => s.startsWith(`${baseName}_`));

  if (found) return found;

  return isHindi ? "shubh_hi_customer" : "shubh_en_narration";
}

const sarvamV2Voices = [
  "anushka",
  "manisha",
  "vidya",
  "arya",
  "abhilash",
  "karun",
  "hitesh",
];

const sarvamVoices = [...sarvamV4Voices, ...sarvamV3Voices, ...sarvamV2Voices];

const sarvamRecommendedVoicesByLanguageCode: Record<string, readonly string[]> = {
  "en-IN": ["ratan", "ishita"],
  "hi-IN": ["shubh", "ashutosh", "priya", "suhani"],
  "bn-IN": ["rehan", "roopa", "suhani"],
  "ta-IN": ["ratan", "rohan", "ishita", "ritu"],
  "te-IN": ["shubh", "ratan", "neha", "priya"],
  "kn-IN": ["shubh", "ratan", "neha", "ishita"],
  "ml-IN": ["shubh", "pooja"],
  "mr-IN": ["ratan", "priya", "ritu"],
  "gu-IN": ["ratan", "priya", "ritu"],
  "pa-IN": ["mani", "roopa", "suhani"],
  "od-IN": ["shubh", "ritu", "pooja"],
};

function voicesByLanguageFromRecommendations(
  recommendations: Record<string, readonly string[]>,
  languages: readonly VoiceLanguageOption[],
) {
  const voicesByLanguage = new Map<string, string[]>();
  for (const [code, voices] of Object.entries(recommendations)) {
    const language = languages.find((item) => item.code === code);
    for (const key of [code, language?.value, language?.label].filter(Boolean) as string[]) {
      voicesByLanguage.set(key, [...voices]);
    }
  }
  return Object.fromEntries(voicesByLanguage);
}

type ElevenLabsApiVoice = {
  voice_id?: string;
  name?: string;
  category?: string;
  description?: string;
  preview_url?: string;
  is_owner?: boolean;
  sharing?: {
    status?: string;
    rate?: number;
  } | null;
  rate?: number;
  labels?: Record<string, string>;
  verified_languages?: Array<{
    language?: string | null;
    locale?: string | null;
    accent?: string | null;
    model_id?: string;
    preview_url?: string;
  }> | null;
  public_owner_id?: string;
};

type ElevenLabsVoiceProfile = {
  value: string;
  label: string;
  gender?: "male" | "female";
  useCase?: string;
  tone?: string;
  note?: string;
  accent?: string;
  category?: string;
  qualityTier?: string;
  languageCodes?: readonly string[];
  languageLabels?: readonly string[];
  verifiedLanguageCodes?: readonly string[];
  verifiedLanguageLabels?: readonly string[];
  source?: string;
  rateMultiplier?: number;
};

type ElevenLabsVoiceResult = {
  voices: ElevenLabsApiVoice[];
  status: "success" | "invalid" | "transient";
};

type ElevenLabsApiModel = {
  model_id?: string;
  can_do_text_to_speech?: boolean;
  requires_alpha_access?: boolean;
};

type ElevenLabsModelResult = {
  ttsModels: string[];
  status: "success" | "invalid" | "transient";
};

let elevenLabsLastSuccessfulVoices: ElevenLabsApiVoice[] | undefined;
let elevenLabsLastSuccessfulCuratedLibraryVoices: ElevenLabsApiVoice[] | undefined;
let elevenLabsLastSuccessfulTtsModels: string[] | undefined;
const elevenLabsInstalledVoiceIds = new Map<string, string>();

let elevenLabsVoiceCache:
  | {
    expiresAt: number;
    promise: Promise<ElevenLabsVoiceResult>;
  }
  | undefined;

let elevenLabsCuratedLibraryCache:
  | {
    expiresAt: number;
    promise: Promise<ElevenLabsVoiceResult>;
  }
  | undefined;

let elevenLabsModelCache:
  | {
    expiresAt: number;
    promise: Promise<ElevenLabsModelResult>;
  }
  | undefined;

export function invalidateElevenLabsVoiceCache() {
  elevenLabsVoiceCache = undefined;
  elevenLabsLastSuccessfulVoices = undefined;
}

function orderedElevenLabsTtsModels(models: readonly string[]) {
  const priority = new Map(elevenLabsTtsModels.map((model, index) => [model, index]));
  return [...new Set(models.map((model) => model.trim()).filter(Boolean))].sort((a, b) => {
    const aPriority = priority.get(a as (typeof elevenLabsTtsModels)[number]) ?? Number.MAX_SAFE_INTEGER;
    const bPriority = priority.get(b as (typeof elevenLabsTtsModels)[number]) ?? Number.MAX_SAFE_INTEGER;
    return aPriority - bPriority || a.localeCompare(b);
  });
}

async function elevenLabsAvailableModels(): Promise<ElevenLabsModelResult> {
  if (!env.elevenLabsApiKey) {
    return { ttsModels: [...elevenLabsTtsModels], status: "success" };
  }
  if (elevenLabsModelCache && elevenLabsModelCache.expiresAt > Date.now()) {
    return elevenLabsModelCache.promise;
  }

  const promise = (async (): Promise<ElevenLabsModelResult> => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 3_000);
    try {
      const response = await fetch("https://api.elevenlabs.io/v1/models", {
        headers: { "xi-api-key": env.elevenLabsApiKey },
        signal: controller.signal,
      });
      if (response.status === 401 || response.status === 403) {
        return { ttsModels: [...elevenLabsTtsModels], status: "invalid" };
      }
      if (!response.ok) {
        return {
          ttsModels: elevenLabsLastSuccessfulTtsModels ?? [...elevenLabsTtsModels],
          status: "transient",
        };
      }
      const payload = (await response.json()) as ElevenLabsApiModel[];
      const discovered = Array.isArray(payload)
        ? payload
          .filter((model) => model.can_do_text_to_speech === true && model.requires_alpha_access !== true)
          .map((model) => model.model_id ?? "")
        : [];
      const ttsModels = orderedElevenLabsTtsModels([
        ...elevenLabsTtsModels,
        ...discovered,
      ]);
      elevenLabsLastSuccessfulTtsModels = ttsModels;
      return { ttsModels, status: "success" };
    } catch {
      return {
        ttsModels: elevenLabsLastSuccessfulTtsModels ?? [...elevenLabsTtsModels],
        status: "transient",
      };
    } finally {
      clearTimeout(timeout);
    }
  })();

  elevenLabsModelCache = { expiresAt: Date.now() + 30_000, promise };
  void promise.then((result) => {
    if (result.status === "success" && elevenLabsModelCache?.promise === promise) {
      elevenLabsModelCache.expiresAt = Date.now() + 5 * 60_000;
    }
  });
  return promise;
}

function languageOptionsForElevenLabsMetadata(
  languageLabel: string | null | undefined = '',
  locale: string | null | undefined = '',
  accent: string | null | undefined = '',
) {
  const rawLanguage = (languageLabel ?? '').trim().toLowerCase();
  const normalized = rawLanguage === 'cmn'
    || rawLanguage === 'zho'
    || rawLanguage.includes('mandarin')
    || rawLanguage === 'chinese'
    ? 'zh'
    : rawLanguage === 'por' || rawLanguage.startsWith('portuguese')
      ? 'pt'
      : rawLanguage === 'ara'
        ? 'ar'
        : rawLanguage;
  const normalizedLocale = (locale ?? '').trim().toLowerCase();
  const normalizedAccent = (accent ?? '').trim().toLowerCase();
  const exactLocale = normalizedLocale
    ? voiceLanguages.filter((language) => language.code.toLowerCase() === normalizedLocale)
    : [];
  if (exactLocale.length) return exactLocale;
  if (!normalized) return [];

  const matches = voiceLanguages.filter((language) => {
    const baseCode = language.code.split('-')[0]?.toLowerCase();
    return (
      baseCode === normalized ||
      language.value.toLowerCase() === normalized ||
      language.label.toLowerCase() === normalized
    );
  });
  if (matches.length <= 1) return matches;
  if (normalizedAccent.includes('india')) {
    const indian = matches.filter((language) => language.code.toLowerCase() === 'en-in');
    if (indian.length) return indian;
  }
  if (normalizedAccent.includes('brit') || normalizedAccent.includes('england')) {
    const british = matches.filter((language) => language.code.toLowerCase() === 'en-gb');
    if (british.length) return british;
  }
  if (normalized === 'pt' && normalizedAccent.includes('brazil')) {
    const brazilian = matches.filter((language) => language.code.toLowerCase() === 'pt-br');
    if (brazilian.length) return brazilian;
  }
  if (normalized === 'pt' && (normalizedAccent.includes('portugal') || normalizedAccent.includes('european'))) {
    const european = matches.filter((language) => language.code.toLowerCase() === 'pt-pt');
    if (european.length) return european;
  }
  return matches;
}

export function elevenLabsVoiceProfile(voice: ElevenLabsApiVoice): ElevenLabsVoiceProfile | undefined {
  const value = voice.voice_id?.trim();
  if (!value) return undefined;
  const rateMultiplier = voice.rate ?? voice.sharing?.rate;
  rememberElevenLabsVoiceRate(value, rateMultiplier);
  const labels = voice.labels ?? {};
  const verifiedLanguages = voice.verified_languages ?? [];
  const declaredPrimaryLanguages = languageOptionsForElevenLabsMetadata(
    labels.language,
    labels.locale,
    labels.accent,
  );
  const verifiedLanguageMatches = verifiedLanguages.flatMap((verified) =>
    languageOptionsForElevenLabsMetadata(
      verified.language,
      verified.locale,
      verified.accent ?? labels.accent,
    ));
  const uniqueVerifiedLanguages = verifiedLanguageMatches.filter(
    (language, index, all) => all.findIndex((item) => item.code === language.code) === index,
  );
  const verifiedLanguageCounts = new Map<string, number>();
  for (const language of verifiedLanguageMatches) {
    verifiedLanguageCounts.set(language.code, (verifiedLanguageCounts.get(language.code) ?? 0) + 1);
  }
  const dominantVerifiedLanguage = uniqueVerifiedLanguages
    .sort((left, right) =>
      (verifiedLanguageCounts.get(right.code) ?? 0) - (verifiedLanguageCounts.get(left.code) ?? 0))[0];
  // A multilingual model can make a voice speak other languages, but that does
  // not make those languages native to the voice. Expose only the declared or
  // dominant training language so the UI does not overstate accent quality.
  const languages = declaredPrimaryLanguages.length
    ? declaredPrimaryLanguages
    : dominantVerifiedLanguage
      ? [dominantVerifiedLanguage]
      : [];
  const rawGender = labels.gender?.toLowerCase();
  const gender = rawGender === 'male' || rawGender === 'female' ? rawGender : undefined;
  const verifiedAccent = verifiedLanguages.find((verified) => verified.accent)?.accent;
  const accent = labels.accent || verifiedAccent || undefined;

  return {
    value,
    label: voice.name?.trim() || value,
    ...(gender ? { gender } : {}),
    ...(labels.use_case ? { useCase: labels.use_case.replaceAll("_", " ") } : {}),
    ...(labels.descriptive ? { tone: labels.descriptive } : {}),
    ...(voice.description ? { note: voice.description } : {}),
    ...(accent ? { accent } : {}),
    ...(voice.category ? { category: voice.category } : {}),
    ...(voice.category === 'cloned'
      ? { qualityTier: 'Instant Voice Clone', source: 'Custom Cloned Voice', category: 'cloned' }
      : voice.public_owner_id
        ? { qualityTier: 'Community voice', source: 'ElevenLabs Voice Library API' }
        : voice.sharing && voice.is_owner === false
          ? { qualityTier: 'ElevenLabs library' }
          : {}),
    ...(rateMultiplier !== undefined && Number.isFinite(rateMultiplier) && rateMultiplier > 0
      ? { rateMultiplier }
      : {}),
    ...(languages.length
      ? {
        languageCodes: languages.map((language) => language.code),
        languageLabels: languages.map((language) => language.label),
      }
      : {}),
    ...(uniqueVerifiedLanguages.length
      ? {
        verifiedLanguageCodes: uniqueVerifiedLanguages.map((language) => language.code),
        verifiedLanguageLabels: uniqueVerifiedLanguages.map((language) => language.label),
      }
      : {}),
  };
}

function sharedVoiceAsApiVoice(voice: Record<string, unknown>): ElevenLabsApiVoice | undefined {
  const voiceId = typeof voice.voice_id === 'string' ? voice.voice_id.trim() : '';
  const ownerId = typeof voice.public_owner_id === 'string' ? voice.public_owner_id.trim() : '';
  if (!voiceId || !ownerId) return undefined;
  const stringValue = (key: string) => typeof voice[key] === 'string' ? String(voice[key]) : undefined;
  return {
    voice_id: voiceId,
    public_owner_id: ownerId,
    name: stringValue('name'),
    category: stringValue('category'),
    description: stringValue('description'),
    preview_url: stringValue('preview_url'),
    is_owner: false,
    rate: typeof voice.rate === 'number' ? voice.rate : undefined,
    labels: {
      ...(stringValue('accent') ? { accent: stringValue('accent')! } : {}),
      ...(stringValue('gender') ? { gender: stringValue('gender')!.toLowerCase() } : {}),
      ...(stringValue('descriptive') ? { descriptive: stringValue('descriptive')! } : {}),
      ...(stringValue('use_case') ? { use_case: stringValue('use_case')! } : {}),
      ...(stringValue('language') ? { language: stringValue('language')! } : {}),
      ...(stringValue('locale') ? { locale: stringValue('locale')! } : {}),
    },
    verified_languages: Array.isArray(voice.verified_languages)
      ? voice.verified_languages as ElevenLabsApiVoice['verified_languages']
      : undefined,
  };
}

const elevenLabsCuratedLibraryFilters = [
  { page_size: '100', accent: 'indian', sort: 'cloned_by_count' },
  { page_size: '30', language: 'pt', locale: 'pt-BR', sort: 'cloned_by_count' },
  { page_size: '30', language: 'pt', locale: 'pt-PT', sort: 'cloned_by_count' },
  { page_size: '30', language: 'ar', sort: 'cloned_by_count' },
  { page_size: '30', language: 'zh', sort: 'cloned_by_count' },
] as const;

async function elevenLabsCuratedLibraryVoices(): Promise<ElevenLabsVoiceResult> {
  if (!env.elevenLabsApiKey) return { voices: [], status: 'success' };
  if (elevenLabsCuratedLibraryCache && elevenLabsCuratedLibraryCache.expiresAt > Date.now()) {
    return elevenLabsCuratedLibraryCache.promise;
  }

  const promise: Promise<ElevenLabsVoiceResult> = (async () => {
    const results = await Promise.all(elevenLabsCuratedLibraryFilters.map(async (filter) => {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 8_000);
      try {
        const params = new URLSearchParams(filter);
        const response = await fetch(`https://api.elevenlabs.io/v1/shared-voices?${params}`, {
          headers: { 'xi-api-key': env.elevenLabsApiKey },
          signal: controller.signal,
        });
        if (response.status === 401 || response.status === 403) {
          return { voices: [], status: 'invalid' as const };
        }
        if (!response.ok) return { voices: [], status: 'transient' as const };
        const payload = await response.json() as { voices?: Array<Record<string, unknown>> };
        return {
          voices: (payload.voices ?? [])
            .map(sharedVoiceAsApiVoice)
            .filter((voice): voice is ElevenLabsApiVoice => Boolean(voice)),
          status: 'success' as const,
        };
      } catch {
        return { voices: [], status: 'transient' as const };
      } finally {
        clearTimeout(timeout);
      }
    }));

    if (results.some((result) => result.status === 'invalid')) {
      return { voices: [], status: 'invalid' };
    }
    if (results.some((result) => result.status === 'transient') && elevenLabsLastSuccessfulCuratedLibraryVoices) {
      return { voices: elevenLabsLastSuccessfulCuratedLibraryVoices, status: 'transient' };
    }

    const seenVoiceIds = new Set<string>();
    const voices = results.flatMap((result) => result.voices).filter((voice) => {
      const voiceId = voice.voice_id;
      if (!voiceId || seenVoiceIds.has(voiceId)) return false;
      seenVoiceIds.add(voiceId);
      return true;
    });
    const status = results.some((result) => result.status === 'transient') ? 'transient' : 'success';
    if (status === 'success') elevenLabsLastSuccessfulCuratedLibraryVoices = voices;
    return { voices, status };
  })();

  elevenLabsCuratedLibraryCache = { expiresAt: Date.now() + 5 * 60_000, promise };
  return promise;
}

function voicesByLanguageFromProfiles(profiles: readonly ElevenLabsVoiceProfile[]) {
  const voicesByLanguage = new Map<string, string[]>();
  for (const profile of profiles) {
    for (const code of profile.languageCodes ?? []) {
      const language = voiceLanguages.find((item) => item.code === code);
      for (const key of [code, language?.value, language?.label].filter(Boolean) as string[]) {
        const voices = voicesByLanguage.get(key) ?? [];
        if (!voices.includes(profile.value)) voices.push(profile.value);
        voicesByLanguage.set(key, voices);
      }
    }
  }
  return Object.fromEntries(voicesByLanguage);
}

async function elevenLabsAccountVoices(): Promise<ElevenLabsVoiceResult> {
  if (!env.elevenLabsApiKey) return { voices: [], status: "success" };
  if (elevenLabsVoiceCache && elevenLabsVoiceCache.expiresAt > Date.now()) {
    return elevenLabsVoiceCache.promise;
  }

  const promise: Promise<ElevenLabsVoiceResult> = (async () => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8_000);
    try {
      const voices: ElevenLabsApiVoice[] = [];
      let nextPageToken = "";
      for (let page = 0; page < 20; page += 1) {
        const params = new URLSearchParams({
          page_size: "100",
          include_total_count: "false",
        });
        if (nextPageToken) params.set("next_page_token", nextPageToken);
        const response = await fetch(`https://api.elevenlabs.io/v2/voices?${params}`, {
          headers: { "xi-api-key": env.elevenLabsApiKey },
          signal: controller.signal,
        });
        if (response.status === 401 || response.status === 403) {
          elevenLabsLastSuccessfulVoices = undefined;
          return { voices: [], status: "invalid" };
        }
        if (!response.ok) {
          return {
            voices: elevenLabsLastSuccessfulVoices ?? voices,
            status: "transient",
          };
        }
        const payload = (await response.json()) as {
          voices?: ElevenLabsApiVoice[];
          has_more?: boolean;
          next_page_token?: string | null;
        };
        if (Array.isArray(payload.voices)) voices.push(...payload.voices);
        nextPageToken = payload.next_page_token?.trim() ?? "";
        if (!payload.has_more || !nextPageToken) break;
      }
      elevenLabsLastSuccessfulVoices = voices;
      return { voices, status: "success" };
    } catch {
      return {
        voices: elevenLabsLastSuccessfulVoices ?? [],
        status: "transient",
      };
    } finally {
      clearTimeout(timeout);
    }
  })();

  // Share one provider request across concurrent dashboard loads. Short-lived
  // failures are cached too, preventing a provider outage from creating a
  // request storm against both the provider and this API.
  elevenLabsVoiceCache = {
    expiresAt: Date.now() + 30_000,
    promise,
  };
  void promise.then((result) => {
    if (result.status !== "transient" && elevenLabsVoiceCache?.promise === promise) {
      elevenLabsVoiceCache.expiresAt = Date.now() + 5 * 60_000;
    }
  });
  return promise;
}

export async function ensureElevenLabsVoiceInstalled(voiceId: string) {
  const normalizedVoiceId = voiceId.trim();
  if (!normalizedVoiceId || !env.elevenLabsApiKey) return normalizedVoiceId;
  const remembered = elevenLabsInstalledVoiceIds.get(normalizedVoiceId);
  if (remembered) return remembered;

  const [account, library] = await Promise.all([
    elevenLabsAccountVoices(),
    elevenLabsCuratedLibraryVoices(),
  ]);
  if (account.voices.some((voice) => voice.voice_id === normalizedVoiceId)) return normalizedVoiceId;
  const sharedVoice = library.voices.find((voice) => voice.voice_id === normalizedVoiceId);
  if (!sharedVoice?.public_owner_id) return normalizedVoiceId;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10_000);
  try {
    const response = await fetch(
      `https://api.elevenlabs.io/v1/voices/add/${encodeURIComponent(sharedVoice.public_owner_id)}/${encodeURIComponent(normalizedVoiceId)}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'xi-api-key': env.elevenLabsApiKey,
        },
        body: JSON.stringify({
          new_name: (sharedVoice.name?.trim() || `Library voice ${normalizedVoiceId.slice(0, 6)}`).slice(0, 100),
          bookmarked: true,
        }),
        signal: controller.signal,
      },
    );
    if (!response.ok) {
      throw new HttpError(
        response.status === 401 || response.status === 403 ? 503 : 502,
        'Could not add the selected library voice to your ElevenLabs account. Check the API key voice-library permissions and available voice slots.',
      );
    }
    const payload = await response.json() as { voice_id?: string };
    const installedVoiceId = payload.voice_id?.trim() || normalizedVoiceId;
    elevenLabsInstalledVoiceIds.set(normalizedVoiceId, installedVoiceId);
    elevenLabsVoiceCache = undefined;
    return installedVoiceId;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(502, 'ElevenLabs did not respond while adding the selected library voice. Please try again.');
  } finally {
    clearTimeout(timeout);
  }
}

export async function elevenLabsLibraryPreview(voiceId: string) {
  const [account, library] = await Promise.all([
    elevenLabsAccountVoices(),
    elevenLabsCuratedLibraryVoices(),
  ]);
  const voice = account.voices.find(
    (item) => item.voice_id === voiceId && item.sharing && item.is_owner === false,
  ) ?? library.voices.find((item) => item.voice_id === voiceId);
  if (!voice?.preview_url) return undefined;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8_000);
  try {
    const response = await fetch(voice.preview_url, {
      headers: { "xi-api-key": env.elevenLabsApiKey },
      signal: controller.signal,
    });
    if (!response.ok) return undefined;
    return Buffer.from(await response.arrayBuffer());
  } catch {
    return undefined;
  } finally {
    clearTimeout(timeout);
  }
}

export function elevenLabsLanguageCode(languageValue: string) {
  const normalized = languageValue.trim().toLowerCase();
  const language = voiceLanguages.find((item) =>
    [item.value, item.label, item.code].some((candidate) => candidate.toLowerCase() === normalized),
  );
  if (!language || language.code === "unknown") return undefined;
  const baseCode = language.code.split("-")[0]?.toLowerCase();
  return baseCode === "od" ? "or" : baseCode;
}

export const modelCatalog = {
  realtime: [
    {
      provider: "openai",
      label: "OpenAI Realtime",
      configured: Boolean(env.openaiApiKey),
      models: availableModelIds("openai", openaiRealtimeModels),
      voices: openaiRealtimeVoices,
    },
    {
      provider: "gemini",
      label: "Gemini Live",
      configured: Boolean(env.googleApiKey),
      models: availableModelIds("gemini", geminiRealtimeModels),
      voices: geminiVoices,
    },
  ],
  llm: [
    {
      provider: "openai",
      label: "OpenAI",
      configured: Boolean(env.openaiApiKey),
      models: availableModelIds("openai", [
        "gpt-5.6-luna",
        "gpt-5.4",
        "gpt-5.2",
        "gpt-5.1",
        "gpt-5",
        "gpt-5-mini",
        "gpt-5-nano",
        "gpt-4.1",
        "gpt-4.1-mini",
        "gpt-4.1-nano",
        "gpt-4o",
        "gpt-4o-mini",
        "gpt-4-turbo",
        "gpt-4",
        "gpt-3.5-turbo",
      ]),
    },
    {
      provider: "gemini",
      label: "Google Gemini",
      configured: Boolean(env.googleApiKey),
      models: availableModelIds("gemini", geminiLlmModels),
    },
    {
      provider: "sarvam",
      label: "Sarvam AI",
      configured: Boolean(env.sarvamApiKey),
      models: availableModelIds("sarvam", sarvamVoiceLlmModels),
    },
    {
      provider: "inception",
      label: "Inception Mercury",
      configured: Boolean(env.inceptionApiKey),
      models: availableModelIds("inception", [defaultInceptionLlmModel]),
    },
    {
      provider: "azure",
      label: "Azure OpenAI",
      configured: Boolean(env.azureOpenAiApiKey || (env.azureSpeechKey && env.azureOpenAiEndpoint)),
      models: availableModelIds("azure", azureLlmModels),
    },
  ],
  stt: [
    {
      provider: "openai",
      label: "OpenAI Speech-to-text",
      configured: Boolean(env.openaiApiKey),
      models: availableModelIds("openai", [
        "gpt-4o-transcribe",
        "gpt-4o-mini-transcribe",
        "gpt-realtime-whisper",
        "whisper-1",
      ]),
    },
    {
      provider: "sarvam",
      label: "Sarvam Speech-to-text",
      configured: Boolean(env.sarvamApiKey),
      models: availableModelIds("sarvam", ["saaras:v3", "saaras:v2.5", "saarika:v2.5"]),
      languages: sarvamSttLanguages,
    },
    {
      provider: "elevenlabs",
      label: "ElevenLabs Speech-to-text",
      configured: Boolean(env.elevenLabsApiKey),
      models: availableModelIds("elevenlabs", elevenLabsSttModels),
      languages: voiceLanguages,
    },
    {
      provider: "deepgram",
      label: "Deepgram Speech-to-text",
      configured: Boolean(env.deepgramApiKey),
      models: availableModelIds("deepgram", deepgramSttModels),
      languages: deepgramSttLanguages,
    },
    {
      provider: "cartesia",
      label: "Cartesia Speech-to-text",
      configured: Boolean(env.cartesiaApiKey),
      models: availableModelIds("cartesia", ["ink-2"]),
      languages: cartesiaSttLanguages,
      languagesByModel: {
        "ink-2": cartesiaSttLanguages,
      },
    },
    {
      provider: "azure",
      label: "Azure Speech-to-text",
      configured: Boolean(env.azureSpeechKey),
      models: availableModelIds("azure", azureSttModels),
      languages: azureSttLanguages,
    },
    {
      provider: "murf",
      label: "Murf AI Speech-to-text",
      configured: Boolean(env.murfApiKey),
      models: availableModelIds("murf", murfSttModels),
      languages: murfSttLanguages,
      languagesByModel: murfSttLanguagesByModel,
    },
  ],
  tts: [
    {
      provider: "openai",
      label: "OpenAI Text-to-speech",
      configured: Boolean(env.openaiApiKey),
      models: availableModelIds("openai", ["gpt-4o-mini-tts", "tts-1", "tts-1-hd"]),
      voices: openaiVoices,
    },
    {
      provider: "gemini",
      label: "Gemini Text-to-speech",
      configured: Boolean(env.googleApiKey),
      models: availableModelIds("gemini", geminiTtsModels),
      voices: geminiVoices,
    },
    {
      provider: "sarvam",
      label: "Sarvam Text-to-speech",
      configured: Boolean(env.sarvamApiKey),
      models: availableModelIds("sarvam", ["bulbul:v4", "bulbul:v3", "bulbul:v2"]),
      voices: sarvamVoices,
      languages: sarvamTtsLanguages,
      voicesByLanguage: voicesByLanguageFromRecommendations(
        sarvamRecommendedVoicesByLanguageCode,
        voiceLanguages,
      ),
      showAllVoicesWithLanguageOrder: true,
      voicesByModel: {
        "bulbul:v4": sarvamV4Voices,
        "bulbul:v3": sarvamV3Voices,
        "bulbul:v2": sarvamV2Voices,
      },
    },
    {
      provider: "elevenlabs",
      label: "ElevenLabs Text-to-speech",
      configured: Boolean(env.elevenLabsApiKey),
      models: availableModelIds("elevenlabs", elevenLabsTtsModels),
      voices: elevenLabsVoices,
      languages: elevenLabsV3Languages,
      languagesByModel: elevenLabsLanguagesByModel,
    },
    {
      provider: "cartesia",
      label: "Cartesia Text-to-speech",
      configured: Boolean(env.cartesiaApiKey),
      models: availableModelIds("cartesia", ["sonic-3.6"]),
      voices: cartesiaVoices,
      voiceProfiles: cartesiaVoiceProfiles,
      languages: cartesiaTtsLanguages,
      voicesByLanguage: voicesByLanguageFromProfiles(cartesiaVoiceProfiles),
      showAllVoicesWithLanguageOrder: true,
    },
    {
      provider: "deepgram",
      label: "Deepgram Aura Text-to-speech",
      configured: Boolean(env.deepgramApiKey),
      models: availableModelIds("deepgram", deepgramTtsModels),
      voices: deepgramAuraVoices,
      voiceProfiles: deepgramAuraVoiceProfiles,
      languages: voiceLanguages.filter((l) => l.code.startsWith("en")),
      voicesByLanguage: voicesByLanguageFromProfiles(deepgramAuraVoiceProfiles),
      showAllVoicesWithLanguageOrder: true,
    },
    {
      provider: "azure",
      label: "Azure Speech Text-to-speech",
      configured: Boolean(env.azureSpeechKey),
      models: availableModelIds("azure", azureTtsModels),
      voices: azureVoices,
      voiceProfiles: azureVoiceProfiles,
      languages: voiceLanguages,
      voicesByLanguage: voicesByLanguageFromProfiles(azureVoiceProfiles),
      showAllVoicesWithLanguageOrder: true,
    },
    {
      provider: "murf",
      label: "Murf AI Text-to-speech",
      configured: Boolean(env.murfApiKey),
      models: availableModelIds("murf", murfTtsModels),
      voices: murfVoices,
      voiceProfiles: murfVoiceProfiles,
      languages: voiceLanguages,
      voicesByLanguage: voicesByLanguageFromProfiles(murfVoiceProfiles),
      showAllVoicesWithLanguageOrder: true,
    },
  ],
} as const;

async function loadConfiguredModelCatalog() {
  const [accountVoices, curatedLibraryVoices, elevenLabsModels, deepgramHealth, inceptionHealth, azureHealth, murfHealth] = await Promise.all([
    elevenLabsAccountVoices(),
    elevenLabsCuratedLibraryVoices(),
    elevenLabsAvailableModels(),
    deepgramCredentialHealth(),
    inceptionModelHealth(),
    azureCredentialHealth(),
    murfCredentialHealth(),
  ]);
  if (accountVoices.status === "transient" || !deepgramHealth.verified || !inceptionHealth.verified || !azureHealth.verified || !murfHealth.verified) {
    throw new Error("Provider metadata could not be refreshed");
  }
  const accountVoiceIds = new Set(accountVoices.voices.map((voice) => voice.voice_id));
  const availableVoices = [
    ...accountVoices.voices,
    ...curatedLibraryVoices.voices.filter((voice) => !accountVoiceIds.has(voice.voice_id)),
  ];
  const voiceProfiles = availableVoices
    .map(elevenLabsVoiceProfile)
    .filter((profile): profile is ElevenLabsVoiceProfile => Boolean(profile));
  return {
    ...modelCatalog,
    llm: modelCatalog.llm.map((provider) =>
      provider.provider === "inception"
        ? {
          ...provider,
          configured: inceptionHealth.configured,
          models: inceptionHealth.models,
          ...(inceptionHealth.configurationError
            ? { configurationError: inceptionHealth.configurationError }
            : {}),
        }
        : provider,
    ),
    stt: modelCatalog.stt.map((provider) =>
      provider.provider === "azure"
        ? {
          ...provider,
          configured: azureHealth.configured,
          ...(azureHealth.configurationError
            ? { configurationError: azureHealth.configurationError }
            : {}),
        }
        : provider.provider === "deepgram"
          ? {
            ...provider,
            configured: deepgramHealth.configured,
            ...(deepgramHealth.configurationError
              ? { configurationError: deepgramHealth.configurationError }
              : {}),
          }
          : provider.provider === "murf"
            ? {
              ...provider,
              configured: murfHealth.configured,
              ...(murfHealth.configurationError
                ? { configurationError: murfHealth.configurationError }
                : {}),
            }
            : provider.provider === "elevenlabs" && accountVoices.status === "invalid"
            ? {
              ...provider,
              configured: false,
              configurationError: "ElevenLabs credentials were rejected",
            }
            : provider,
    ),
    tts: modelCatalog.tts.map((provider) => {
      if (provider.provider === "deepgram") {
        return {
          ...provider,
          configured: deepgramHealth.configured,
          ...(deepgramHealth.configurationError
            ? { configurationError: deepgramHealth.configurationError }
            : {}),
        };
      }
      if (provider.provider === "azure") {
        return {
          ...provider,
          configured: azureHealth.configured,
          ...(azureHealth.configurationError
            ? { configurationError: azureHealth.configurationError }
            : {}),
        };
      }
      if (provider.provider === "murf") {
        const liveProfiles = murfHealth.voiceProfiles;
        return {
          ...provider,
          configured: murfHealth.configured,
          ...(murfHealth.configurationError
            ? { configurationError: murfHealth.configurationError }
            : {}),
          ...(liveProfiles.length > 0
            ? {
              voices: liveProfiles.map((profile) => profile.value),
              voiceProfiles: liveProfiles,
              voicesByLanguage: voicesByLanguageFromProfiles(liveProfiles),
              showAllVoicesWithLanguageOrder: true,
            }
            : {}),
        };
      }
      if (provider.provider === "elevenlabs") {
        return {
          ...provider,
          models: elevenLabsModels.ttsModels,
          ...(accountVoices.status === "invalid"
            ? {
              configured: false,
              configurationError: "ElevenLabs credentials were rejected",
            }
            : {}),
          ...(voiceProfiles.length > 0
            ? {
              voices: voiceProfiles.map((profile) => profile.value),
              voiceProfiles,
              voicesByLanguage: voicesByLanguageFromProfiles(voiceProfiles),
              showAllVoicesWithLanguageOrder: true,
            }
            : {}),
        };
      }
      return provider;
    }),
  };
}

type ConfiguredModelCatalog = Awaited<ReturnType<typeof loadConfiguredModelCatalog>>;

let configuredCatalogCache:
  | { value: ConfiguredModelCatalog; expiresAt: number }
  | undefined;
let configuredCatalogRefresh: Promise<ConfiguredModelCatalog> | undefined;
let configuredCatalogRetryAfter = 0;

function refreshConfiguredModelCatalog() {
  if (configuredCatalogRefresh) return configuredCatalogRefresh;
  configuredCatalogRefresh = loadConfiguredModelCatalog()
    .then((value) => {
      // Provider-specific helpers keep successful results for five minutes.
      // Rechecking this lightweight aggregate sooner lets a cold-start outage
      // recover without hiding account voices for the full provider TTL.
      configuredCatalogCache = { value, expiresAt: Date.now() + 30_000 };
      configuredCatalogRetryAfter = 0;
      return value;
    })
    .catch((error) => {
      // Preserve a last-known-good value and avoid retrying on every dashboard
      // request while a provider is temporarily unreachable.
      configuredCatalogRetryAfter = Date.now() + 30_000;
      throw error;
    })
    .finally(() => {
      configuredCatalogRefresh = undefined;
    });
  return configuredCatalogRefresh;
}

/**
 * Dashboard reads never wait on third-party provider metadata. A built-in or
 * last-known-good catalog is returned immediately while provider health and
 * account voices refresh in the background.
 */
export function configuredModelCatalogSnapshot(): {
  value: ConfiguredModelCatalog | typeof modelCatalog;
  ready: boolean;
} {
  const now = Date.now();
  if (
    (!configuredCatalogCache || configuredCatalogCache.expiresAt <= now)
    && configuredCatalogRetryAfter <= now
  ) {
    void refreshConfiguredModelCatalog().catch(() => undefined);
  }
  return {
    value: configuredCatalogCache?.value ?? modelCatalog,
    ready: Boolean(configuredCatalogCache),
  };
}

export async function configuredModelCatalog(): Promise<ConfiguredModelCatalog | typeof modelCatalog> {
  return configuredModelCatalogSnapshot().value;
}

export function configuredModelCatalogReady() {
  return Boolean(configuredCatalogCache);
}

export async function warmConfiguredModelCatalog() {
  await refreshConfiguredModelCatalog();
}

export type PipelineMode = "realtime" | "pipeline";
export type RealtimeProvider = "openai" | "gemini";
export type PipelineProvider = "openai" | "gemini" | "sarvam" | "inception" | "elevenlabs" | "cartesia" | "deepgram" | "azure" | "murf";
export type SttProvider = "openai" | "sarvam" | "elevenlabs" | "deepgram" | "cartesia" | "azure" | "murf";
export type LlmProvider = "openai" | "gemini" | "sarvam" | "inception" | "azure";
