import { isIP } from "node:net";
import { HttpError } from "../utils/httpError.js";
import { cleanPhoneNumber, type WhatsAppSendMessageOptions } from "./whatsappService.js";

export type CustomWhatsAppAuthType = "bearer" | "header" | "body" | "query";

export type CustomWhatsAppApiConfig = {
  connectionType: "custom_api";
  providerName: string;
  apiUrl: string;
  httpMethod: "POST" | "PUT";
  authType: CustomWhatsAppAuthType;
  authHeaderName: string;
  authQueryParam: string;
  extraHeaders: Record<string, string>;
  payloadTemplate: string;
  defaultTemplateName: string;
  defaultLanguage: string;
};

export const DEFAULT_CUSTOM_WHATSAPP_PAYLOAD = JSON.stringify(
  {
    to: "{{to}}",
    templateName: "{{template_name}}",
    language: "{{language}}",
    variables: "{{variables_json}}",
    message: "{{message}}",
  },
  null,
  2,
).replace('"{{variables_json}}"', "{{variables_json}}");

function isPrivateOrBlockedHost(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!lower) return true;
  if (
    lower === "localhost"
    || lower.endsWith(".localhost")
    || lower.endsWith(".local")
    || lower.endsWith(".internal")
    || lower === "metadata.google.internal"
  ) {
    return true;
  }

  const ipVersion = isIP(lower);
  if (ipVersion === 4) {
    const parts = lower.split(".").map((n) => Number(n));
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }

  if (ipVersion === 6) {
    const normalized = lower.toLowerCase();
    if (
      normalized === "::1"
      || normalized === "::"
      || normalized.startsWith("fc")
      || normalized.startsWith("fd")
      || normalized.startsWith("fe80")
      || normalized.startsWith("::ffff:127.")
      || normalized.startsWith("::ffff:10.")
      || normalized.startsWith("::ffff:192.168.")
      || normalized.startsWith("::ffff:169.254.")
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Validates that a third-party WhatsApp API endpoint is a safe public HTTPS URL.
 * Placeholders like {{to}} or {{api_key}} in query/path are allowed during validation.
 */
export function validateCustomWhatsAppUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new HttpError(400, "API endpoint URL is required.");
  }
  const probeUrl = trimmed.replace(/\{\{[a-z0-9_]+\}\}/gi, "placeholder");
  let parsed: URL;
  try {
    parsed = new URL(probeUrl);
  } catch {
    throw new HttpError(400, "Enter a valid HTTPS API endpoint URL.");
  }
  if (parsed.protocol !== "https:") {
    throw new HttpError(400, "Third-party WhatsApp API endpoint must use HTTPS.");
  }
  if (parsed.username || parsed.password) {
    throw new HttpError(400, "Do not include embedded credentials in the API URL. Use the API Key field instead.");
  }
  if (isPrivateOrBlockedHost(parsed.hostname)) {
    throw new HttpError(400, "Private, localhost, or internal API URLs are not allowed.");
  }
  return trimmed;
}

export function isCustomWhatsAppApiMetadata(metadata: unknown): metadata is Record<string, unknown> & { connectionType: "custom_api" } {
  return Boolean(
    metadata
    && typeof metadata === "object"
    && (metadata as Record<string, unknown>).connectionType === "custom_api",
  );
}

export function parseCustomWhatsAppApiConfig(metadata: Record<string, unknown>): CustomWhatsAppApiConfig {
  const authTypeRaw = String(metadata.authType || "bearer").trim().toLowerCase();
  const authType: CustomWhatsAppAuthType =
    authTypeRaw === "header" || authTypeRaw === "body" || authTypeRaw === "query"
      ? authTypeRaw
      : "bearer";

  const httpMethodRaw = String(metadata.httpMethod || "POST").trim().toUpperCase();
  const httpMethod: "POST" | "PUT" = httpMethodRaw === "PUT" ? "PUT" : "POST";

  const extraHeaders: Record<string, string> = {};
  if (metadata.extraHeaders && typeof metadata.extraHeaders === "object" && !Array.isArray(metadata.extraHeaders)) {
    for (const [k, v] of Object.entries(metadata.extraHeaders as Record<string, unknown>)) {
      const key = k.trim();
      if (!key || key.length > 100 || /[\r\n:]/.test(key)) continue;
      extraHeaders[key] = String(v ?? "").trim().slice(0, 1000);
    }
  }

  return {
    connectionType: "custom_api",
    providerName: String(metadata.providerName || metadata.verifiedName || "Custom WhatsApp API").trim(),
    apiUrl: String(metadata.apiUrl || "").trim(),
    httpMethod,
    authType,
    authHeaderName: String(metadata.authHeaderName || (authType === "header" ? "X-API-Key" : "Authorization")).trim(),
    authQueryParam: String(metadata.authQueryParam || "apiKey").trim(),
    extraHeaders,
    payloadTemplate: String(metadata.payloadTemplate || DEFAULT_CUSTOM_WHATSAPP_PAYLOAD).trim(),
    defaultTemplateName: String(metadata.defaultTemplateName || "").trim(),
    defaultLanguage: String(metadata.defaultLanguage || "en").trim() || "en",
  };
}

function jsonStringEscape(value: string): string {
  // JSON.stringify wraps in quotes; slice off leading and trailing quotes
  return JSON.stringify(value).slice(1, -1);
}

export type CustomWhatsAppRenderContext = {
  to: string;
  toWithPlus: string;
  templateName: string;
  language: string;
  variables: string[];
  message: string;
  apiKey: string;
  displayPhoneNumber?: string;
};

/**
 * Renders the user-configured JSON payload template with safe JSON escaping
 * for string placeholders and valid JSON arrays for list placeholders.
 */
export function renderCustomWhatsAppPayload(
  templateJson: string,
  ctx: CustomWhatsAppRenderContext,
): string {
  const vars = ctx.variables.map((v) => String(v ?? ""));
  const watiParams = vars.map((value, idx) => ({ name: String(idx + 1), value }));

  const scalarMap: Record<string, string> = {
    to: ctx.to,
    phone: ctx.to,
    phone_number: ctx.to,
    to_with_plus: ctx.toWithPlus,
    template_name: ctx.templateName,
    template: ctx.templateName,
    language: ctx.language,
    message: ctx.message,
    text: ctx.message,
    api_key: ctx.apiKey,
    apikey: ctx.apiKey,
    sender_phone: ctx.displayPhoneNumber || "",
  };
  for (let i = 0; i < 10; i += 1) {
    scalarMap[`var${i + 1}`] = vars[i] ?? "";
  }

  // Replace raw JSON array tokens first (support both quoted and unquoted forms in user template)
  let rendered = templateJson
    .replace(/"\{\{variables_json\}\}"|\{\{variables_json\}\}/gi, () => JSON.stringify(vars))
    .replace(/"\{\{wati_parameters_json\}\}"|\{\{wati_parameters_json\}\}/gi, () => JSON.stringify(watiParams));

  // Replace scalar placeholders safely escaped for JSON string context
  rendered = rendered.replace(/\{\{([a-z0-9_]+)\}\}/gi, (_match, rawKey: string) => {
    const key = rawKey.toLowerCase();
    const val = Object.prototype.hasOwnProperty.call(scalarMap, key) ? scalarMap[key] : "";
    return jsonStringEscape(val);
  });

  // Verify final JSON is valid before sending
  try {
    JSON.parse(rendered);
  } catch (err) {
    throw new HttpError(
      400,
      `Custom WhatsApp payload template produced invalid JSON: ${err instanceof Error ? err.message : "syntax error"}`,
    );
  }

  return rendered;
}

function interpolateCustomApiUrl(rawUrl: string, ctx: CustomWhatsAppRenderContext, config: CustomWhatsAppApiConfig): string {
  const replacements: Record<string, string> = {
    to: ctx.to,
    phone: ctx.to,
    to_with_plus: ctx.toWithPlus,
    template_name: ctx.templateName,
    language: ctx.language,
    api_key: ctx.apiKey,
    apikey: ctx.apiKey,
  };
  const interpolated = rawUrl.replace(/\{\{([a-z0-9_]+)\}\}/gi, (_match, rawKey: string) => {
    const val = replacements[rawKey.toLowerCase()] ?? "";
    return encodeURIComponent(val);
  });

  const url = new URL(interpolated);
  if (config.authType === "query" && ctx.apiKey) {
    const paramName = config.authQueryParam || "apiKey";
    if (!url.searchParams.has(paramName)) {
      url.searchParams.set(paramName, ctx.apiKey);
    }
  }
  return url.toString();
}

function extractVariablesFromOptions(options: WhatsAppSendMessageOptions): string[] {
  if (options.type === "template" && options.template?.components && Array.isArray(options.template.components)) {
    const out: string[] = [];
    for (const comp of options.template.components) {
      if (!comp || typeof comp !== "object") continue;
      const params = (comp as { parameters?: unknown }).parameters;
      if (!Array.isArray(params)) continue;
      for (const param of params) {
        if (!param || typeof param !== "object") continue;
        const p = param as { text?: unknown; payload?: unknown };
        if (typeof p.text === "string") out.push(p.text);
        else if (typeof p.payload === "string") out.push(p.payload);
      }
    }
    return out;
  }
  return [];
}

function extractMessageIdFromResponse(data: unknown): string {
  if (data && typeof data === "object") {
    const obj = data as Record<string, unknown>;
    const directCandidates = [
      obj.messageId,
      obj.message_id,
      obj.id,
      obj.sid,
      obj.requestId,
      obj.request_id,
    ];
    for (const candidate of directCandidates) {
      if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
      if (typeof candidate === "number" && Number.isFinite(candidate)) return String(candidate);
    }
    if (Array.isArray(obj.messages) && obj.messages[0] && typeof obj.messages[0] === "object") {
      const first = obj.messages[0] as Record<string, unknown>;
      if (typeof first.id === "string" && first.id.trim()) return first.id.trim();
      if (typeof first.messageId === "string" && first.messageId.trim()) return first.messageId.trim();
    }
    for (const nestedKey of ["data", "result", "response"]) {
      const nested = obj[nestedKey];
      if (nested && typeof nested === "object") {
        const nestedId = extractMessageIdFromResponse(nested);
        if (nestedId) return nestedId;
      }
    }
  }
  return "";
}

/**
 * Dispatches a WhatsApp template or text message through a client's configured
 * Third-Party / Custom WhatsApp API (Wati, AiSensy, Interakt, DoubleTick, or any REST BSP).
 */
export async function sendCustomWhatsAppMessage(
  metadata: Record<string, unknown>,
  apiKey: string,
  to: string,
  options: WhatsAppSendMessageOptions & { variables?: string[] },
): Promise<{ messageId: string; statusCode: number }> {
  const recipient = cleanPhoneNumber(to);
  if (!recipient || recipient.length < 10) {
    throw new HttpError(400, "Invalid recipient phone number.");
  }

  const config = parseCustomWhatsAppApiConfig(metadata);
  validateCustomWhatsAppUrl(config.apiUrl);

  const templateName =
    options.type === "template" && options.template?.name
      ? options.template.name
      : config.defaultTemplateName || "";
  const language =
    options.type === "template" && options.template?.language?.code
      ? options.template.language.code
      : config.defaultLanguage || "en";
  const variables = Array.isArray(options.variables) && options.variables.length > 0
    ? options.variables.map((v) => String(v ?? ""))
    : extractVariablesFromOptions(options);
  const messageText = options.text || (templateName ? `[Template: ${templateName}]` : "Hello!");

  const renderCtx: CustomWhatsAppRenderContext = {
    to: recipient,
    toWithPlus: `+${recipient}`,
    templateName,
    language,
    variables,
    message: messageText,
    apiKey: apiKey.trim(),
    displayPhoneNumber: String(metadata.displayPhoneNumber || ""),
  };

  const finalUrl = interpolateCustomApiUrl(config.apiUrl, renderCtx, config);
  const bodyString = renderCustomWhatsAppPayload(config.payloadTemplate, renderCtx);

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...config.extraHeaders,
  };

  if (config.authType === "bearer" && renderCtx.apiKey) {
    const headerName = config.authHeaderName || "Authorization";
    headers[headerName] = /^bearer\s+/i.test(renderCtx.apiKey)
      ? renderCtx.apiKey
      : `Bearer ${renderCtx.apiKey}`;
  } else if (config.authType === "header" && renderCtx.apiKey) {
    const headerName = config.authHeaderName || "X-API-Key";
    headers[headerName] = renderCtx.apiKey;
  }

  const response = await fetch(finalUrl, {
    method: config.httpMethod,
    signal: AbortSignal.timeout(20_000),
    headers,
    body: bodyString,
  });

  const rawText = await response.text().catch(() => "");
  let parsed: unknown = null;
  try {
    parsed = rawText ? JSON.parse(rawText) : null;
  } catch {
    parsed = null;
  }

  if (!response.ok) {
    const errorMsg =
      (parsed && typeof parsed === "object" && "message" in parsed && String((parsed as { message?: unknown }).message))
      || (parsed && typeof parsed === "object" && "error" in parsed && (
        typeof (parsed as { error?: unknown }).error === "string"
          ? String((parsed as { error?: unknown }).error)
          : String(((parsed as { error?: { message?: unknown } }).error)?.message ?? "")
      ))
      || rawText.slice(0, 240)
      || `HTTP ${response.status}`;
    throw new HttpError(
      response.status >= 400 && response.status < 600 ? response.status : 502,
      `${config.providerName} API error (${response.status}): ${errorMsg}`,
    );
  }

  const extractedId = extractMessageIdFromResponse(parsed);
  return {
    messageId: extractedId || `custom_wa_${Date.now()}`,
    statusCode: response.status,
  };
}
