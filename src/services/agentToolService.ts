import { digitalBotAppointmentWebhookKind } from "./digitalBotToolPolicy.js";
import { executeNativeAppointmentTool, isNativeAppointmentTool } from "./nativeAppointmentService.js";
import { executeNativeWorkflowTool, isNativeWorkflowTool } from "./nativeWorkflowService.js";

export type AgentWebhookTool = {
  name: string;
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  url: string;
  headers?: Record<string, string>;
  timeoutSeconds: number;
  excludeSessionId?: boolean;
  managedBy?: string;
};

export type AgentToolRunResult = {
  ok: boolean;
  status: number;
  elapsedMs: number;
  responseText: string;
};

export function objectArgs(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  return value as Record<string, unknown>;
}

function normalizedHeaders(value: AgentWebhookTool["headers"]) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value)
      .map(([key, headerValue]) => [key.trim(), String(headerValue ?? "").trim()] as const)
      .filter(([key, headerValue]) => key && headerValue),
  );
}

function webhookRequestHeaders(value: AgentWebhookTool["headers"]) {
  const headers = new Headers(normalizedHeaders(value));
  headers.set("Content-Type", "application/json");
  return headers;
}

const urlTemplatePattern = /\{\{([a-zA-Z0-9_.-]+)\}\}|\{([a-zA-Z0-9_.-]+)\}|%7[bB]%7[bB]([a-zA-Z0-9_.-]+)%7[dD]%7[dD]|%7[bB]([a-zA-Z0-9_.-]+)%7[dD]/g;

function templatePrimitiveString(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return undefined;
}

function buildWebhookTemplateLookup(variables: Record<string, unknown>) {
  const exact = new Map<string, string>();
  const lower = new Map<string, string>();
  const recordEntry = (key: string, value: unknown) => {
    const resolved = templatePrimitiveString(value);
    if (resolved === undefined) return;
    if (!exact.has(key)) exact.set(key, resolved);
    const normalized = key.toLowerCase();
    if (!lower.has(normalized)) lower.set(normalized, resolved);
  };

  for (const [key, value] of Object.entries(variables)) {
    recordEntry(key, value);
  }
  for (const nestedKey of ["customFields", "metadata", "variables"] as const) {
    const nested = objectArgs(variables[nestedKey]);
    for (const [key, value] of Object.entries(nested)) {
      recordEntry(key, value);
    }
  }
  return { exact, lower };
}

function replaceTemplatePlaceholders(
  input: string,
  lookup: { exact: Map<string, string>; lower: Map<string, string> },
  encodeValue: boolean,
) {
  return input.replace(urlTemplatePattern, (match, doubleKey, singleKey, encodedDoubleKey, encodedSingleKey) => {
    const rawKey = String(doubleKey ?? singleKey ?? encodedDoubleKey ?? encodedSingleKey ?? "").trim();
    if (!rawKey) return match;
    const value = lookup.exact.get(rawKey) ?? lookup.lower.get(rawKey.toLowerCase());
    if (value === undefined) return match;
    return encodeValue ? encodeURIComponent(value) : value;
  });
}

export function interpolateWebhookUrl(
  rawUrl: string,
  variables: Record<string, unknown> = {},
): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  const url = new URL(trimmed);
  const lookup = buildWebhookTemplateLookup(variables);
  url.pathname = replaceTemplatePlaceholders(url.pathname, lookup, true);
  if (url.search) {
    const nextParams = new URLSearchParams();
    for (const [paramKey, paramValue] of url.searchParams.entries()) {
      const nextKey = replaceTemplatePlaceholders(paramKey, lookup, false);
      const nextValue = replaceTemplatePlaceholders(paramValue, lookup, false);
      nextParams.append(nextKey, nextValue);
    }
    const serialized = nextParams.toString();
    url.search = serialized ? `?${serialized}` : "";
  }
  if (url.hash) {
    url.hash = replaceTemplatePlaceholders(url.hash, lookup, true);
  }
  return url.toString();
}

function unresolvedVariableReference(value: string) {
  return /^\{\{\s*[a-zA-Z][a-zA-Z0-9_/-]{0,140}\s*\}\}$/.test(value)
    || /^\{[a-zA-Z][a-zA-Z0-9_/-]{0,140}\}$/.test(value);
}

function cleanToolValue(value: unknown): unknown {
  if (value === undefined || value === null) return undefined;

  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    if (trimmed.toLowerCase() === "undefined" || trimmed.toLowerCase() === "null") {
      return undefined;
    }
    if (unresolvedVariableReference(trimmed)) return undefined;
    return value;
  }

  if (Array.isArray(value)) {
    const cleaned = value
      .map((item) => cleanToolValue(item))
      .filter((item) => item !== undefined);
    return cleaned.length ? cleaned : undefined;
  }

  if (typeof value === "object") {
    const cleaned = Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .map(([key, item]) => [key, cleanToolValue(item)] as const)
        .filter(([, item]) => item !== undefined),
    );
    return Object.keys(cleaned).length ? cleaned : undefined;
  }

  return value;
}

function cleanToolArgs(value: Record<string, unknown>) {
  return Object.fromEntries(
    Object.entries(value)
      .map(([key, item]) => [key, cleanToolValue(item)] as const)
      .filter(([key, item]) => key && item !== undefined),
  );
}

function setAlias(target: Record<string, unknown>, key: string, value: unknown) {
  if (target[key] !== undefined && target[key] !== "") return;
  const cleaned = cleanToolValue(value);
  if (cleaned !== undefined) target[key] = cleaned;
}

function snakeToCamel(key: string) {
  if (!/^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/.test(key)) return "";
  return key.replace(/_([a-z0-9])/g, (_match, letter: string) => letter.toUpperCase());
}

function addGenericAliases(args: Record<string, unknown>) {
  const aliased = { ...args };

  for (const [key, value] of Object.entries(args)) {
    const camelKey = snakeToCamel(key);
    if (camelKey) setAlias(aliased, camelKey, value);
  }

  return aliased;
}

function isDigitalBotAvailabilityTool(tool: AgentWebhookTool) {
  return digitalBotAppointmentWebhookKind(tool) === "availability";
}

function toolResponseLimit(tool: AgentWebhookTool) {
  return isDigitalBotAvailabilityTool(tool) ? 250_000 : 10_000;
}

function transientAvailabilityFailure(status: number, responseText: string) {
  if (status === 408 || status === 429 || status >= 500) return true;
  try {
    const data = JSON.parse(responseText) as Record<string, unknown>;
    const message = [data.error, data.message, data.reason]
      .filter((value): value is string => typeof value === "string")
      .join(" ");
    return data.success === false
      && /fetch failed|temporar|timeout|timed out|unavailable|connection|socket|network/i.test(message);
  } catch {
    return false;
  }
}

export async function executeWebhookTool(
  tool: AgentWebhookTool,
  args: Record<string, unknown>,
  context: Record<string, unknown> = {},
): Promise<AgentToolRunResult> {
  if (isNativeAppointmentTool(tool)) {
    return executeNativeAppointmentTool(tool, cleanToolArgs(args), cleanToolArgs(context));
  }
  if (isNativeWorkflowTool(tool)) {
    return executeNativeWorkflowTool(tool, cleanToolArgs(args), cleanToolArgs(context));
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), tool.timeoutSeconds * 1000);
  const startedAt = Date.now();

  try {
    const cleanContext = cleanToolArgs(context);
    const cleanArgs = cleanToolArgs(args);
    const mergedArgs = tool.excludeSessionId === false || digitalBotAppointmentWebhookKind(tool) !== null
      ? { ...cleanContext, ...cleanArgs }
      : cleanArgs;
    const requestArgs = addGenericAliases(mergedArgs);
    const url = new URL(interpolateWebhookUrl(tool.url, { ...cleanContext, ...requestArgs }));
    if (tool.method === "GET") {
      for (const [key, value] of Object.entries(requestArgs)) {
        url.searchParams.set(key, typeof value === "string" ? value : JSON.stringify(value));
      }
    }

    const attempts = isDigitalBotAvailabilityTool(tool) ? 2 : 1;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      const init: RequestInit = {
        method: tool.method,
        signal: controller.signal,
        headers: webhookRequestHeaders(tool.headers),
        ...(tool.method === "GET" ? {} : { body: JSON.stringify(requestArgs) }),
      };
      const response = await fetch(url, init);
      const responseText = (await response.text()).slice(0, toolResponseLimit(tool));
      if (attempt < attempts && transientAvailabilityFailure(response.status, responseText)) {
        await new Promise((resolve) => setTimeout(resolve, 150));
        continue;
      }
      return {
        ok: response.ok,
        status: response.status,
        elapsedMs: Date.now() - startedAt,
        responseText,
      };
    }
    throw new Error(`${tool.name} did not return a response.`);
  } finally {
    clearTimeout(timeout);
  }
}
