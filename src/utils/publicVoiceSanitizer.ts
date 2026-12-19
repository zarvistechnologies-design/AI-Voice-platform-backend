const privateInfraKeys = /^livekit/i;

/**
 * Replaces internal voice-infrastructure terminology (such as LiveKit, room/dispatch
 * identifiers, and WebSocket URLs) before returning text to external users or MCP clients.
 */
export function sanitizePublicVoiceText(value: unknown, fallback = ""): string {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  if (!trimmed) return fallback;

  return trimmed
    .replace(/\b(?:wss?|sips?):\/\/[^\s"'`]+/gi, "[redacted-endpoint]")
    .replace(/\bOutbound\s+LiveKit\s+room\b/gi, "Outbound voice session")
    .replace(/\bLiveKit\s+room\b/gi, "voice session")
    .replace(/\bLiveKit\s+agent\s+dispatch\b/gi, "voice agent session")
    .replace(/\bLiveKit\s+outbound\s+SIP\s+trunk\b/gi, "outbound SIP trunk")
    .replace(/\bLiveKit\s+voice\s+routing\b/gi, "voice routing")
    .replace(/\bin\s+LiveKit\b/gi, "in the voice routing engine")
    .replace(/\bLiveKit\b/gi, "voice routing");
}

/**
 * Recursively removes private voice-engine keys and scrubs infrastructure names
 * from payloads returned by MCP tools and assistant endpoints.
 */
export function sanitizePublicVoiceData<T>(value: T, depth = 0): T {
  if (typeof value === "string") {
    return sanitizePublicVoiceText(value, value) as unknown as T;
  }
  if (value === null || value === undefined || typeof value !== "object" || depth >= 8) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizePublicVoiceData(item, depth + 1)) as unknown as T;
  }
  if (value instanceof Date) {
    return value;
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    return value;
  }

  const output: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (privateInfraKeys.test(key)) continue;
    output[key] = sanitizePublicVoiceData(item, depth + 1);
  }
  return output as T;
}
