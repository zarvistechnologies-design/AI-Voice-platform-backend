import { configuredModelCatalogSnapshot, defaultGeminiRealtimeModel, defaultOpenAIRealtimeModel } from "./modelCatalog.js";
import { isShutdownModel } from "./shutdownModels.js";
import { HttpError } from "../utils/httpError.js";

export const whiteLabelModelCategories = ["stt", "llm", "tts"] as const;
export type WhiteLabelModelCategory = typeof whiteLabelModelCategories[number];
export type WhiteLabelModelAccess = Record<WhiteLabelModelCategory, string[]>;

const retiredWhiteLabelModelReplacements: Record<WhiteLabelModelCategory, Record<string, string>> = {
  stt: {
    "cartesia:ink-whisper": "cartesia:ink-2",
    "openai:gpt-realtime-translate": "openai:gpt-realtime-whisper",
    "deepgram:nova-3-multilingual": "deepgram:nova-3",
    "deepgram:nova-general": "deepgram:nova-3",
    "deepgram:nova-phonecall": "deepgram:nova-3",
    "deepgram:nova-meeting": "deepgram:nova-3",
    "deepgram:enhanced-general": "deepgram:nova-3",
    "deepgram:enhanced-meeting": "deepgram:nova-3",
    "deepgram:enhanced-phonecall": "deepgram:nova-3",
    "deepgram:enhanced-finance": "deepgram:nova-3",
    "deepgram:base": "deepgram:nova-3",
    "deepgram:meeting": "deepgram:nova-3",
    "deepgram:phonecall": "deepgram:nova-3",
    "deepgram:finance": "deepgram:nova-3",
    "deepgram:conversationalai": "deepgram:nova-3",
    "deepgram:voicemail": "deepgram:nova-3",
    "deepgram:video": "deepgram:nova-3",
    "murf:finch": "murf:finch_global_1.0",
  },
  llm: {
    "sarvam:sarvam-30b": "sarvam:sarvam-105b-conversations",
    "sarvam:sarvam-m": "sarvam:sarvam-105b-conversations",
    "inception:mercury-voice": "inception:mercury-2.5",
    "openai:gpt-realtime": "openai:gpt-realtime-2.1",
    "openai:gpt-realtime-2": "openai:gpt-realtime-2.1",
    "openai:gpt-realtime-mini": "openai:gpt-realtime-2.1-mini",
    "openai:gpt-4o-realtime-preview": "openai:gpt-realtime-2.1",
    "openai:gpt-4o-realtime": "openai:gpt-realtime-2.1",
    "openai:gpt-4o-mini-realtime-preview": "openai:gpt-realtime-2.1-mini",
    "openai:gpt-4o-mini-realtime": "openai:gpt-realtime-2.1-mini",
    "openai:gpt-4": "openai:gpt-4.1-mini",
    "openai:gpt-4-turbo": "openai:gpt-4.1-mini",
    "openai:gpt-3.5-turbo": "openai:gpt-4.1-mini",
    "openai:gpt-4.1-nano": "openai:gpt-4.1-mini",
    "openai:gpt-4o-2024-05-13": "openai:gpt-4o",
    "openai:gpt-5.4-pro": "openai:gpt-5.4",
    "openai:gpt-5.4-mini": "openai:gpt-5-mini",
    "openai:gpt-5.4-nano": "openai:gpt-5-nano",
    "openai:gpt-5.3-chat-latest": "openai:gpt-5.2",
    "openai:gpt-5.2-chat-latest": "openai:gpt-5.2",
    "openai:gpt-5.1-chat-latest": "openai:gpt-5.1",
    "gemini:gemini-2.0-flash-live-001": "gemini:gemini-3.1-flash-live-preview",
    "gemini:gemini-3.1-pro-live-preview": "gemini:gemini-3.1-flash-live-preview",
    "gemini:gemini-2.5-pro-native-audio": "gemini:gemini-2.5-flash-native-audio",
    "gemini:gemini-2.5-flash-native-audio-preview-12-2025": "gemini:gemini-2.5-flash-native-audio",
    "gemini:gemini-2.5-flash-native-audio-latest": "gemini:gemini-2.5-flash-native-audio",
    "gemini:gemini-2.5-flash-native-audio-preview-09-2025": "gemini:gemini-2.5-flash-native-audio",
    "gemini:gemini-2.5-flash-preview-native-audio-dialog": "gemini:gemini-2.5-flash-native-audio",
    "gemini:gemini-2.5-flash-exp-native-audio-thinking-dialog": "gemini:gemini-2.5-flash-native-audio",
    "gemini:gemini-live-2.5-flash-preview": "gemini:gemini-2.5-flash-native-audio",
    "gemini:gemini-live-2.5-flash-native-audio": "gemini:gemini-2.5-flash-native-audio",
    "gemini:gemini-3.8": "gemini:gemini-3.8-live",
    "gemini:gemini-3.8-live-preview": "gemini:gemini-3.8-live",
    "gemini:gemini-3.8-realtime": "gemini:gemini-3.8-live",
    "gemini:gemini-realtime-3.8": "gemini:gemini-3.8-live",
    "gemini:gemini-realtime-3.8-live": "gemini:gemini-3.8-live",
    "gemini:gemini-live-3.8": "gemini:gemini-3.8-live",
    "gemini:gemini-3.8-flash-live": "gemini:gemini-3.8-live",
    "gemini:gemini-3.8-extended-thinking": "gemini:gemini-3.8-live-extended-thinking",
    "gemini:gemini-3.8-thinking": "gemini:gemini-3.8-live-extended-thinking",
    "gemini:gemini-3.1-pro-preview": "gemini:gemini-2.5-pro",
    "gemini:gemini-3.1-flash-lite": "gemini:gemini-3.5-flash-lite",
    "gemini:gemini-3-flash-preview": "gemini:gemini-3.5-flash",
    "gemini:gemini-1.5-flash": "gemini:gemini-2.5-flash",
    "gemini:gemini-1.5-pro": "gemini:gemini-2.5-pro",
    "gemini:gemini-2.0-flash": "gemini:gemini-2.5-flash",
    "gemini:gemini-2.0-flash-001": "gemini:gemini-2.5-flash",
    "gemini:gemini-2.0-flash-lite": "gemini:gemini-2.5-flash-lite",
    "gemini:gemini-2.0-flash-lite-001": "gemini:gemini-2.5-flash-lite",
    "gemini:gemini-2.0-flash-exp": "gemini:gemini-2.5-flash",
    "azure:gpt-4-turbo": "azure:gpt-4.1-mini",
    "azure:gpt-35-turbo": "azure:gpt-4.1-mini",
  },
  tts: {
    "sarvam:bulbul:v4-flash": "sarvam:bulbul:v4",
    "sarvam:bulbul-v4": "sarvam:bulbul:v4",
    "sarvam:bulbul-v4-flash": "sarvam:bulbul:v4",
    "sarvam:sarvam-v4": "sarvam:bulbul:v4",
    "sarvam:v4": "sarvam:bulbul:v4",
    "sarvam:bulbul-v3": "sarvam:bulbul:v3",
    "sarvam:sarvam-v3": "sarvam:bulbul:v3",
    "sarvam:v3": "sarvam:bulbul:v3",
    "sarvam:bulbul:v2": "sarvam:bulbul:v3",
    "sarvam:bulbul-v2": "sarvam:bulbul:v3",
    "sarvam:sarvam-v2": "sarvam:bulbul:v3",
    "sarvam:v2": "sarvam:bulbul:v3",
    "gemini:gemini-2.5-flash-preview-tts": "gemini:gemini-3.1-flash-tts-preview",
    "gemini:gemini-2.5-flash-tts": "gemini:gemini-3.1-flash-tts-preview",
    "gemini:gemini-2.5-flash-lite-preview-tts": "gemini:gemini-3.1-flash-tts-preview",
    "gemini:gemini-2.5-pro-preview-tts": "gemini:gemini-3.1-flash-tts-preview",
    "gemini:gemini-2.5-pro-tts": "gemini:gemini-3.1-flash-tts-preview",
    "elevenlabs:eleven_turbo_v2_5": "elevenlabs:eleven_flash_v2_5",
    "elevenlabs:eleven_turbo_v2": "elevenlabs:eleven_flash_v2",
    "cartesia:sonic": "cartesia:sonic-3.6",
    "cartesia:sonic-2": "cartesia:sonic-3.6",
    "cartesia:sonic-3": "cartesia:sonic-3.6",
    "deepgram:aura-1": "deepgram:aura-2",
    "deepgram:aura": "deepgram:aura-2",
    "murf:falcon-2": "murf:falcon-2.1",
    "murf:falcon": "murf:falcon-2.1",
  },
};

function splitModelKey(key: string): { provider: string; model: string } {
  const colon = key.indexOf(":");
  if (colon <= 0) return { provider: "", model: key };
  return {
    provider: key.slice(0, colon).trim(),
    model: key.slice(colon + 1).trim(),
  };
}

export function resolveRetiredWhiteLabelModelKey(
  category: WhiteLabelModelCategory,
  rawKey: string,
): { replacement?: string; retired: boolean } {
  const key = rawKey.trim();
  const normalized = key.toLowerCase();
  const mapped = retiredWhiteLabelModelReplacements[category][normalized];
  if (mapped) return { replacement: mapped, retired: true };

  const { provider, model } = splitModelKey(key);
  if (provider && model && isShutdownModel(provider, model)) {
    const lowerProvider = provider.toLowerCase();
    const lowerModel = model.toLowerCase();
    if (category === "llm" && lowerProvider === "openai") {
      return {
        replacement: lowerModel.includes("realtime")
          ? (lowerModel.includes("mini") ? "openai:gpt-realtime-2.1-mini" : "openai:gpt-realtime-2.1")
          : "openai:gpt-4.1-mini",
        retired: true,
      };
    }
    if (category === "llm" && lowerProvider === "gemini") {
      return {
        replacement: lowerModel.includes("live") || lowerModel.includes("native-audio")
          ? "gemini:gemini-3.1-flash-live-preview"
          : "gemini:gemini-2.5-flash",
        retired: true,
      };
    }
    if (category === "llm" && lowerProvider === "azure") {
      return { replacement: "azure:gpt-4.1-mini", retired: true };
    }
    return { retired: true };
  }

  return { retired: false };
}

export type WhiteLabelModelOption = {
  key: string;
  category: WhiteLabelModelCategory;
  provider: string;
  model: string;
  label: string;
  kind: "realtime" | "pipeline";
};

type CatalogProvider = {
  provider: string;
  label: string;
  configured: boolean;
  models: readonly string[];
};

export function whiteLabelModelKey(provider: string, model: string) {
  return `${provider.trim().toLowerCase()}:${model.trim()}`;
}

export function whiteLabelModelCatalog(): Record<WhiteLabelModelCategory, WhiteLabelModelOption[]> {
  const catalog = configuredModelCatalogSnapshot().value;
  const options: Record<WhiteLabelModelCategory, WhiteLabelModelOption[]> = { stt: [], llm: [], tts: [] };
  const append = (
    category: WhiteLabelModelCategory,
    providers: readonly CatalogProvider[],
    kind: WhiteLabelModelOption["kind"],
  ) => {
    for (const provider of providers) {
      if (!provider.configured) continue;
      for (const model of provider.models) {
        options[category].push({
          key: whiteLabelModelKey(provider.provider, model),
          category,
          provider: provider.provider,
          model,
          label: `${provider.label} / ${model}`,
          kind,
        });
      }
    }
  };
  append("llm", catalog.realtime as readonly CatalogProvider[], "realtime");
  append("llm", catalog.llm as readonly CatalogProvider[], "pipeline");
  append("stt", catalog.stt as readonly CatalogProvider[], "pipeline");
  append("tts", catalog.tts as readonly CatalogProvider[], "pipeline");
  return options;
}

export function fullWhiteLabelModelAccess(): WhiteLabelModelAccess {
  const catalog = whiteLabelModelCatalog();
  return Object.fromEntries(
    whiteLabelModelCategories.map((category) => [category, catalog[category].map((item) => item.key)]),
  ) as WhiteLabelModelAccess;
}

function expandAllowedKeysWithRetired(
  category: WhiteLabelModelCategory,
  allowedKeys: readonly string[] | undefined,
  validCatalogKeys?: ReadonlySet<string>,
) {
  const expanded = new Set<string>();
  for (const raw of allowedKeys ?? []) {
    const key = String(raw).trim();
    if (!key) continue;
    if (!validCatalogKeys || validCatalogKeys.has(key)) {
      expanded.add(key);
    }
    const { replacement } = resolveRetiredWhiteLabelModelKey(category, key);
    if (replacement && (!validCatalogKeys || validCatalogKeys.has(replacement))) {
      expanded.add(replacement);
    }
  }
  return expanded;
}

export function whiteLabelModelCatalogForAccess(access: WhiteLabelModelAccess | undefined) {
  const catalog = whiteLabelModelCatalog();
  if (!access) return catalog;
  return Object.fromEntries(
    whiteLabelModelCategories.map((category) => {
      const valid = new Set(catalog[category].map((item) => item.key));
      const allowed = expandAllowedKeysWithRetired(category, access[category], valid);
      return [category, catalog[category].filter((item) => allowed.has(item.key))];
    }),
  ) as Record<WhiteLabelModelCategory, WhiteLabelModelOption[]>;
}

export function parseWhiteLabelModelAccess(
  value: unknown,
  options: { optional?: boolean; fallback?: WhiteLabelModelAccess; pruneUnknown?: boolean } = {},
): WhiteLabelModelAccess | undefined {
  if (value === undefined || value === null) {
    if (options.fallback) return options.fallback;
    if (options.optional) return undefined;
  }
  const input = (value ?? {}) as Record<string, unknown>;
  const catalog = whiteLabelModelCatalog();
  const parsed = {} as WhiteLabelModelAccess;
  for (const category of whiteLabelModelCategories) {
    const raw = input[category];
    if (!Array.isArray(raw)) throw new HttpError(400, `${category.toUpperCase()} model access must be a list.`);
    const valid = new Set(catalog[category].map((item) => item.key));
    const keys: string[] = [];
    const seen = new Set<string>();
    for (const item of raw) {
      const key = String(item).trim();
      if (!key) continue;
      if (valid.has(key)) {
        if (!seen.has(key)) {
          seen.add(key);
          keys.push(key);
        }
        continue;
      }
      const { replacement, retired } = resolveRetiredWhiteLabelModelKey(category, key);
      if (replacement && valid.has(replacement)) {
        if (!seen.has(replacement)) {
          seen.add(replacement);
          keys.push(replacement);
        }
        continue;
      }
      if (retired || options.pruneUnknown) {
        // Drop retired/shutdown or unconfigured models from saved/submitted lists
        // so model removals never break existing accounts, plans, or customers.
        continue;
      }
      throw new HttpError(400, `Unknown or unconfigured ${category.toUpperCase()} model: ${key}.`);
    }
    if (keys.length > 500) throw new HttpError(400, `Too many ${category.toUpperCase()} models were selected.`);
    parsed[category] = keys;
  }
  return parsed;
}

export function sanitizeWhiteLabelModelAccess(value: unknown): WhiteLabelModelAccess | undefined {
  if (value === undefined || value === null) return undefined;
  return parseWhiteLabelModelAccess(value, { optional: true, pruneUnknown: true });
}

export function assertWhiteLabelModelAccessSubset(
  selected: WhiteLabelModelAccess | undefined,
  ceiling: WhiteLabelModelAccess | undefined,
) {
  if (!selected || !ceiling) return;
  for (const category of whiteLabelModelCategories) {
    const allowed = new Set(ceiling[category] ?? []);
    const disallowed = (selected[category] ?? []).find((rawKey) => {
      const key = String(rawKey).trim();
      if (!key || allowed.has(key)) return false;
      const { replacement, retired } = resolveRetiredWhiteLabelModelKey(category, key);
      if (replacement && allowed.has(replacement)) return false;
      return !retired;
    });
    if (disallowed) {
      throw new HttpError(409, `${category.toUpperCase()} model ${disallowed} is not allowed by the platform contract.`);
    }
  }
}

export function effectiveWhiteLabelModelAccess(
  selected: WhiteLabelModelAccess | undefined,
  ceiling: WhiteLabelModelAccess | undefined,
) {
  return selected ?? ceiling;
}

type AgentModelStack = {
  pipelineMode?: unknown;
  realtimeProvider?: unknown;
  realtimeModel?: unknown;
  llmProvider?: unknown;
  llmModel?: unknown;
  sttProvider?: unknown;
  sttModel?: unknown;
  ttsProvider?: unknown;
  ttsModel?: unknown;
};

export function assertAgentModelsAllowed(
  access: WhiteLabelModelAccess | undefined,
  agent: AgentModelStack,
) {
  if (!access) return;
  const check = (category: WhiteLabelModelCategory, provider: unknown, model: unknown) => {
    const key = whiteLabelModelKey(String(provider ?? ""), String(model ?? ""));
    const allowed = expandAllowedKeysWithRetired(category, access[category]);
    if (allowed.has(key)) return;
    const { replacement } = resolveRetiredWhiteLabelModelKey(category, key);
    if (replacement && allowed.has(replacement)) return;
    throw new HttpError(403, `${category.toUpperCase()} model ${key} is not included in this customer plan.`);
  };
  if (agent.pipelineMode === "realtime") {
    check("llm", agent.realtimeProvider, agent.realtimeModel);
    return;
  }
  check("stt", agent.sttProvider, agent.sttModel);
  check("llm", agent.llmProvider, agent.llmModel);
  check("tts", agent.ttsProvider, agent.ttsModel);
}

export function defaultAgentModelStack(access: WhiteLabelModelAccess | undefined) {
  const defaults = {
    pipelineMode: "realtime" as const,
    realtimeProvider: "gemini",
    realtimeModel: defaultGeminiRealtimeModel,
    llmProvider: "openai",
    llmModel: "gpt-4.1-mini",
    sttProvider: "openai",
    sttModel: "gpt-4o-mini-transcribe",
    ttsProvider: "openai",
    ttsModel: "gpt-4o-mini-tts",
  };
  if (!access) return defaults;
  const catalog = whiteLabelModelCatalog();
  const allowedLlm = expandAllowedKeysWithRetired("llm", access.llm);
  const allowedStt = expandAllowedKeysWithRetired("stt", access.stt);
  const allowedTts = expandAllowedKeysWithRetired("tts", access.tts);
  const defaultRealtimeKey = whiteLabelModelKey(defaults.realtimeProvider, defaults.realtimeModel);
  const realtime = catalog.llm.find((item) =>
    item.kind === "realtime" && allowedLlm.has(item.key) && item.key === defaultRealtimeKey,
  ) ?? catalog.llm.find((item) => item.kind === "realtime" && allowedLlm.has(item.key));
  if (realtime) {
    return {
      ...defaults,
      realtimeProvider: realtime.provider,
      realtimeModel: realtime.model,
    };
  }
  const stt = catalog.stt.find((item) => allowedStt.has(item.key));
  const llm = catalog.llm.find((item) => item.kind === "pipeline" && allowedLlm.has(item.key));
  const tts = catalog.tts.find((item) => allowedTts.has(item.key));
  if (!stt || !llm || !tts) {
    throw new HttpError(409, "This plan does not contain a complete realtime or STT/LLM/TTS model stack.");
  }
  return {
    ...defaults,
    pipelineMode: "pipeline" as const,
    sttProvider: stt.provider,
    sttModel: stt.model,
    llmProvider: llm.provider,
    llmModel: llm.model,
    ttsProvider: tts.provider,
    ttsModel: tts.model,
  };
}

export function filterModelCatalogForAccess<T>(catalogValue: T, access: WhiteLabelModelAccess | undefined): T {
  if (!access || !catalogValue || typeof catalogValue !== "object") return catalogValue;
  const catalog = catalogValue as Record<string, unknown>;
  const filterProviders = (value: unknown, category: WhiteLabelModelCategory) => {
    if (!Array.isArray(value)) return value;
    const allowed = new Set<string>();
    for (const raw of access[category] ?? []) {
      const key = String(raw).trim();
      if (!key) continue;
      allowed.add(key);
      const { replacement } = resolveRetiredWhiteLabelModelKey(category, key);
      if (replacement) allowed.add(replacement);
    }
    return value.flatMap((rawProvider) => {
      const provider = rawProvider as Record<string, unknown>;
      const providerId = String(provider.provider ?? "");
      const models = Array.isArray(provider.models)
        ? provider.models.filter((model) => allowed.has(whiteLabelModelKey(providerId, String(model))))
        : [];
      return models.length ? [{ ...provider, models }] : [];
    });
  };
  return {
    ...catalog,
    realtime: filterProviders(catalog.realtime, "llm"),
    llm: filterProviders(catalog.llm, "llm"),
    stt: filterProviders(catalog.stt, "stt"),
    tts: filterProviders(catalog.tts, "tts"),
  } as T;
}

function isRealtimeModelKey(
  key: string,
  realtimeKeys: ReadonlySet<string>,
  pipelineLlmKeys: ReadonlySet<string>,
) {
  if (realtimeKeys.has(key)) return true;
  if (pipelineLlmKeys.has(key)) return false;
  const lowerModel = splitModelKey(key).model.toLowerCase();
  return lowerModel.includes("realtime") || lowerModel.includes("live") || lowerModel.includes("native-audio");
}

function activeKeysForAccessCategory(
  category: WhiteLabelModelCategory,
  allowedKeys: readonly string[] | undefined,
  kind?: "realtime" | "pipeline",
) {
  const snapshot = configuredModelCatalogSnapshot().value;
  const realtimeKeys = new Set(
    snapshot.realtime.flatMap((entry) => entry.models.map((model) => whiteLabelModelKey(entry.provider, model))),
  );
  const pipelineLlmKeys = new Set(
    snapshot.llm.flatMap((entry) => entry.models.map((model) => whiteLabelModelKey(entry.provider, model))),
  );
  const active: string[] = [];
  const seen = new Set<string>();
  for (const raw of allowedKeys ?? []) {
    const key = String(raw).trim();
    if (!key) continue;
    const { replacement, retired } = resolveRetiredWhiteLabelModelKey(category, key);
    const resolved = retired ? replacement : key;
    if (!resolved || seen.has(resolved)) continue;
    if (category === "llm" && kind) {
      const isRealtime = isRealtimeModelKey(resolved, realtimeKeys, pipelineLlmKeys);
      if ((kind === "realtime") !== isRealtime) continue;
    }
    seen.add(resolved);
    active.push(resolved);
  }
  return active;
}

function pickActiveReplacementKey(
  category: WhiteLabelModelCategory,
  kind: "realtime" | "pipeline",
  fallbackKey: string,
  access: WhiteLabelModelAccess | undefined,
) {
  if (!access) return fallbackKey;
  const candidates = activeKeysForAccessCategory(category, access[category], category === "llm" ? kind : undefined);
  if (candidates.length === 0) return fallbackKey;
  if (fallbackKey && candidates.includes(fallbackKey)) return fallbackKey;
  const preferredProvider = splitModelKey(fallbackKey).provider;
  if (preferredProvider) {
    const sameProvider = candidates.find((candidate) => splitModelKey(candidate).provider === preferredProvider);
    if (sameProvider) return sameProvider;
  }
  return candidates[0];
}

function setAgentField(agent: Record<string, unknown>, field: string, value: string) {
  const doc = agent as { set?: (key: string, val: string) => void };
  if (typeof doc.set === "function") {
    doc.set(field, value);
    return;
  }
  agent[field] = value;
}

/**
 * Replaces retired or shutdown model IDs on an agent object with active replacements
 * allowed by the white-label plan, leaving active models unchanged.
 */
export function normalizeAgentModels<T extends Record<string, unknown>>(
  agent: T,
  access?: WhiteLabelModelAccess,
): T {
  const slots: Array<{
    category: WhiteLabelModelCategory;
    kind: "realtime" | "pipeline";
    providerField: string;
    modelField: string;
  }> = [
    { category: "llm", kind: "realtime", providerField: "realtimeProvider", modelField: "realtimeModel" },
    { category: "stt", kind: "pipeline", providerField: "sttProvider", modelField: "sttModel" },
    { category: "llm", kind: "pipeline", providerField: "llmProvider", modelField: "llmModel" },
    { category: "tts", kind: "pipeline", providerField: "ttsProvider", modelField: "ttsModel" },
  ];

  for (const slot of slots) {
    const rawProvider = agent[slot.providerField];
    const rawModel = agent[slot.modelField];
    if (typeof rawProvider !== "string" || typeof rawModel !== "string") continue;
    const provider = rawProvider.trim();
    const trimmedModel = rawModel.trim();
    if (!provider || !trimmedModel) continue;

    const cleanModel = provider.toLowerCase() === "gemini" && trimmedModel.startsWith("models/")
      ? trimmedModel.slice("models/".length).trim()
      : trimmedModel;
    const key = whiteLabelModelKey(provider, cleanModel);
    const { replacement, retired } = resolveRetiredWhiteLabelModelKey(slot.category, key);
    if (!retired) continue;

    const nextKey = pickActiveReplacementKey(slot.category, slot.kind, replacement ?? "", access);
    if (!nextKey) continue;
    const next = splitModelKey(nextKey);
    if (next.provider) setAgentField(agent, slot.providerField, next.provider);
    if (next.model) setAgentField(agent, slot.modelField, next.model);
  }
  return agent;
}
