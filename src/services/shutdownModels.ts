// Confirmed unavailable as of 2026-12-05. Do not add models merely because
// they are deprecated or have a future shutdown date.
// Sources: developers.openai.com/api/docs/deprecations,
// ai.google.dev/gemini-api/docs/deprecations, docs.sarvam.ai/changelog/2026/8/18,
// docs.sarvam.ai/api/api-guides-tutorials/text-to-speech/how-to/choose-a-model,
// learn.microsoft.com/azure/foundry/foundry-models/concepts/models-sold-directly-by-azure.
const shutdown: Record<string, readonly string[]> = {
  openai: [
    "gpt-4", "gpt-4-turbo", "gpt-3.5-turbo", "gpt-4.1-nano",
    "gpt-4o-2024-05-13", "gpt-4o-realtime-preview", "gpt-4o-mini-realtime-preview",
  ],
  gemini: [
    "gemini-1.5-flash", "gemini-1.5-pro", "gemini-2.0-flash",
    "gemini-2.0-flash-001", "gemini-2.0-flash-lite", "gemini-2.0-flash-lite-001",
    "gemini-2.0-flash-exp", "gemini-2.0-flash-live-001",
  ],
  sarvam: ["sarvam-m", "sarvam-30b", "bulbul:v2"],
  azure: ["gpt-4-turbo", "gpt-35-turbo"],
};

function providerKey(provider: string): string {
  const key = provider.toLowerCase().replace(/[^a-z]/g, "");
  if (key.startsWith("azure")) return "azure";
  if (key.startsWith("openai")) return "openai";
  if (key.includes("gemini")) return "gemini";
  if (key.startsWith("sarvam")) return "sarvam";
  return key;
}

export function isShutdownModel(provider: string, model: string): boolean {
  const id = model.trim().replace(/^models\//, "");
  return (shutdown[providerKey(provider)] ?? []).some((base) =>
    id === base || id.startsWith(`${base}-20`),
  );
}

export function availableModelIds(provider: string, models: readonly string[]): string[] {
  return models.filter((model) => !isShutdownModel(provider, model));
}

export function normalizeOpenAILlmModel(model: string): string {
  return isShutdownModel("openai", model) ? "gpt-4.1-mini" : model;
}
