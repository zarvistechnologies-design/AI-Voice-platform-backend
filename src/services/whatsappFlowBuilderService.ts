import { env } from "../config/env.js";
import { assertSafePublicUrl } from "../utils/safePublicUrl.js";
import { fetchEcommerceCatalog, lookupEcommerceOrder } from "./ecommerceIntegrationService.js";
import {
  buildWhatsAppTemplateComponents,
  type WhatsAppInteractiveListSection,
  type WhatsAppSendMessageOptions,
} from "./whatsappService.js";

export type WhatsAppFlowTriggerType =
  | "keyword"
  | "any_message"
  | "new_contact"
  | "campaign_response"
  | "manual"
  | "webhook"
  | "ctwa_ad"
  | "order_created"
  | "cart_abandoned"
  | "order_shipped"
  | "cod_confirmation"
  | "order_delivered";

export type WhatsAppFlowListSectionDef = {
  title: string;
  rows: Array<{ id: string; title: string; description?: string }>;
};

export type WhatsAppFlowApiMapping = {
  jsonPath: string;
  variableName: string;
};

export type WhatsAppFlowNodeDef = {
  id: string;
  type: "trigger" | "message" | "form" | "condition" | "action" | "delay" | "api_request";
  title: string;
  description: string;
  x?: number;
  y?: number;
  mediaType?: "image" | "document";
  mediaUrl?: string;
  buttons?: string[];
  messageMode?: "text" | "buttons" | "list" | "cta_url" | "template" | "catalog" | "flow";
  headerText?: string;
  footerText?: string;
  listButtonText?: string;
  listSections?: WhatsAppFlowListSectionDef[];
  dynamicOptionsVar?: string;
  dynamicOptionIdField?: string;
  dynamicOptionTitleField?: string;
  dynamicOptionDescField?: string;
  ctaLabel?: string;
  ctaUrl?: string;
  metaFlowId?: string;
  metaFlowCta?: string;
  metaFlowScreen?: string;
  metaFlowAction?: "navigate" | "data_exchange";
  templateName?: string;
  templateLanguage?: string;
  templateVariables?: string;
  catalogId?: string;
  productRetailerIds?: string;
  triggerAdId?: string;
  captureField?: string;
  validationType?: "none" | "email" | "number" | "phone" | "date" | "regex" | "location";
  validationPattern?: string;
  validationErrorPrompt?: string;
  delayValue?: number;
  delayUnit?: "minutes" | "hours" | "days";
  cancelOnReply?: boolean;
  apiMethod?: "GET" | "POST" | "PUT";
  apiHeadersJson?: string;
  apiBodyTemplate?: string;
  responseMappings?: WhatsAppFlowApiMapping[];
  compareVariable?: string;
  conditionMode?: "reply" | "case_status" | "case_priority" | "order_status" | "tag" | "api_status" | "variable";
  caseAction?: "create" | "lookup" | "update_status" | "escalate";
  caseSlaMinutes?: number;
  caseSubject?: string;
  caseCategory?: string;
  casePriority?: "low" | "medium" | "high" | "urgent";
  caseStatus?: "open" | "in_progress" | "resolved";
  actionKind?:
  | "ecommerce_catalog"
  | "ecommerce_order_lookup"
  | "ecommerce_cart_recovery"
  | "ecommerce_cod_confirm"
  | "razorpay"
  | "calendar"
  | "crm"
  | "slack"
  | "voice"
  | "support_case"
  | "handover"
  | "tag_contact"
  | "webhook"
  | "api_request"
  | "appointment_reminder";
  reminderHoursBefore?: number;
  reminderDateField?: string;
  reminderSlotField?: string;
  reminderTimezoneOffsetMinutes?: number;
  ecommerceProvider?: "auto" | "shopify" | "woocommerce" | "custom_ecommerce";
  ecommerceQuery?: string;
  ecommerceLimit?: number;
  ecommerceDiscountCode?: string;
  paymentAmount?: number;
  paymentCurrency?: string;
  paymentDescription?: string;
  crmStage?: string;
  crmTag?: string;
  tagValue?: string;
  webhookUrl?: string;
};

export type WhatsAppFlowEdgeDef = {
  from: string;
  to: string;
  caseLabel?: string;
  matchKeywords?: string;
};

export type WhatsAppFlowSimTraceStep = {
  nodeId: string;
  nodeType: string;
  title: string;
  outcome: string;
  detail?: string;
  mode?: "live_store" | "simulated" | "logic";
  usedSampleData?: boolean;
};

export type WhatsAppFlowNodeData = WhatsAppFlowNodeDef;
export type WhatsAppFlowEdgeData = WhatsAppFlowEdgeDef;
export type WhatsAppFlowDefinition = {
  _id?: string;
  name: string;
  description?: string;
  triggerType?: string;
  triggerKeyword?: string;
  ecommerceStoreProvider?: string;
  nodes: WhatsAppFlowNodeDef[];
  edges: WhatsAppFlowEdgeDef[];
};

export type WhatsAppFlowSimResult = {
  replySegments: string[];
  replyText: string;
  buttons: Array<{ id: string; title: string }>;
  listButtonText?: string;
  listSections?: WhatsAppInteractiveListSection[];
  ctaButton?: { label: string; url: string } | null;
  templatePreview?: { name: string; language: string; variables: string[] } | null;
  awaitingDelayLabel?: string;
  media: { type: "image" | "document"; url: string } | null;
  awaitingNodeId: string;
  awaitingNodeType: string;
  awaitingNodeTitle: string;
  flowCtx: Record<string, string>;
  switchToHuman: boolean;
  traceSteps: WhatsAppFlowSimTraceStep[];
  completed: boolean;
};

export function applyWhatsAppFlowVariables(
  text: string,
  flowCtx: Record<string, string>,
  contactName: string,
  contactPhone: string,
  inboundText: string,
): string {
  const substituted = String(text || "")
    .replace(/\{\{\s*name\s*\}\}/gi, flowCtx.name || contactName || "there")
    .replace(/\{\{\s*phone\s*\}\}/gi, flowCtx.phone || contactPhone || "")
    .replace(/\{\{\s*message\s*\}\}/gi, inboundText || "")
    .replace(/\{\{\s*paymentLink\s*\}\}/gi, flowCtx.paymentLink || "")
    .replace(/\{\{\s*calendlyLink\s*\}\}/gi, flowCtx.calendlyLink || "")
    .replace(/\{\{\s*caseNumber\s*\}\}/gi, flowCtx.caseNumber || "")
    .replace(/\{\{\s*caseStatus\s*\}\}/gi, flowCtx.caseStatus || "")
    .replace(/\{\{\s*casePriority\s*\}\}/gi, flowCtx.casePriority || "")
    .replace(/\{\{\s*caseSubject\s*\}\}/gi, flowCtx.caseSubject || "")
    .replace(/\{\{\s*orderNumber\s*\}\}/gi, flowCtx.orderNumber || "")
    .replace(/\{\{\s*orderStatus\s*\}\}/gi, flowCtx.orderStatus || "")
    .replace(/\{\{\s*fulfillmentStatus\s*\}\}/gi, flowCtx.fulfillmentStatus || "")
    .replace(/\{\{\s*orderTotal\s*\}\}/gi, flowCtx.orderTotal || "")
    .replace(/\{\{\s*trackingNumber\s*\}\}/gi, flowCtx.trackingNumber || "")
    .replace(/\{\{\s*trackingUrl\s*\}\}/gi, flowCtx.trackingUrl || "")
    .replace(/\{\{\s*productName\s*\}\}/gi, flowCtx.productName || "")
    .replace(/\{\{\s*productPrice\s*\}\}/gi, flowCtx.productPrice || "")
    .replace(/\{\{\s*productUrl\s*\}\}/gi, flowCtx.productUrl || "")
    .replace(/\{\{\s*cartUrl\s*\}\}/gi, flowCtx.cartUrl || "")
    .replace(/\{\{\s*couponCode\s*\}\}/gi, flowCtx.couponCode || "")
    .replace(/\{\{\s*itemsSummary\s*\}\}/gi, flowCtx.itemsSummary || "")
    .replace(/\{\{\s*storeName\s*\}\}/gi, flowCtx.storeName || "");

  return substituted.replace(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g, (_match, key: string) => {
    const val = flowCtx[key] ?? flowCtx[key.toLowerCase()];
    return typeof val === "string" ? val : "";
  });
}

export function substituteFlowPlaceholders(
  rawText: string,
  ctx: Record<string, string>,
  fallback: { contactName?: string; contactPhone?: string; inboundMessage?: string },
): string {
  return applyWhatsAppFlowVariables(
    rawText,
    ctx,
    fallback.contactName || "there",
    fallback.contactPhone || "",
    fallback.inboundMessage || "",
  );
}

export function extractFlowButtonOptions(
  node: Pick<WhatsAppFlowNodeDef, "id" | "buttons">,
  msgText: string,
  existingButtons: Array<{ id: string; title: string }> = [],
): Array<{ id: string; title: string }> {
  const buttons = [...existingButtons];
  const optionMatches = msgText.match(/^(?:[1-3]️⃣|[1-3][.)])\s+(.+)$/gm) || [];
  if (optionMatches.length >= 2 && buttons.length === 0) {
    for (const line of optionMatches.slice(0, 3)) {
      const cleanOpt = line.replace(/^(?:[1-3]️⃣|[1-3][.)])\s+/, "").trim().slice(0, 20);
      if (cleanOpt) {
        buttons.push({ id: `opt_${buttons.length + 1}`, title: cleanOpt });
      }
    }
  }
  if (Array.isArray(node.buttons) && node.buttons.length > 0 && buttons.length === 0) {
    for (const [index, title] of node.buttons.slice(0, 3).entries()) {
      const cleanTitle = String(title || "").trim().slice(0, 20);
      if (cleanTitle) {
        buttons.push({ id: `flow_${node.id || "step"}_${index + 1}`, title: cleanTitle });
      }
    }
  }
  return buttons;
}

export function isNonWaitingConditionNode(node: WhatsAppFlowNodeDef | undefined): boolean {
  return (
    node?.type === "condition" &&
    (node.conditionMode === "case_status" ||
      node.conditionMode === "case_priority" ||
      node.conditionMode === "order_status" ||
      node.conditionMode === "tag" ||
      node.conditionMode === "api_status" ||
      node.conditionMode === "variable")
  );
}

export function validateFormInput(
  node: Pick<WhatsAppFlowNodeDef, "validationType" | "validationPattern" | "validationErrorPrompt">,
  rawValue: string,
): { valid: boolean; normalized: string; errorMessage: string } {
  const trimmed = String(rawValue || "").trim();
  const mode = node.validationType || "none";
  const customErr = String(node.validationErrorPrompt || "").trim();

  if (!trimmed) {
    return { valid: false, normalized: "", errorMessage: customErr || "Please enter a reply to continue." };
  }
  if (mode === "email") {
    const ok = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(trimmed);
    return ok
      ? { valid: true, normalized: trimmed.toLowerCase(), errorMessage: "" }
      : { valid: false, normalized: trimmed, errorMessage: customErr || "Please enter a valid email address (for example alex@company.com)." };
  }
  if (mode === "number") {
    const num = Number(trimmed.replace(/[,$\s]/g, ""));
    const ok = Number.isFinite(num);
    return ok
      ? { valid: true, normalized: String(num), errorMessage: "" }
      : { valid: false, normalized: trimmed, errorMessage: customErr || "Please reply with a valid number." };
  }
  if (mode === "phone") {
    const digits = trimmed.replace(/\D/g, "");
    const ok = digits.length >= 7 && digits.length <= 15;
    return ok
      ? { valid: true, normalized: `+${digits}`, errorMessage: "" }
      : { valid: false, normalized: trimmed, errorMessage: customErr || "Please enter a valid phone number including country code." };
  }
  if (mode === "date") {
    const ok = /^(\d{4}-\d{2}-\d{2}|\d{1,2}[/-]\d{1,2}[/-]\d{2,4})$/.test(trimmed);
    return ok
      ? { valid: true, normalized: trimmed, errorMessage: "" }
      : { valid: false, normalized: trimmed, errorMessage: customErr || "Please enter a date like YYYY-MM-DD or DD/MM/YYYY." };
  }
  if (mode === "location") {
    const parts = trimmed.split(",").map((p) => Number(p.trim()));
    const ok = parts.length === 2 && Number.isFinite(parts[0]) && Number.isFinite(parts[1])
      && Math.abs(parts[0]) <= 90 && Math.abs(parts[1]) <= 180;
    return ok
      ? { valid: true, normalized: `${parts[0]},${parts[1]}`, errorMessage: "" }
      : { valid: false, normalized: "", errorMessage: customErr || "Please share your location using WhatsApp's Location attachment." };
  }
  if (mode === "regex" && node.validationPattern) {
    try {
      const pattern = String(node.validationPattern).slice(0, 120);
      const re = new RegExp(pattern, "i");
      if (!re.test(trimmed)) {
        return { valid: false, normalized: trimmed, errorMessage: customErr || "That reply didn't match the expected format. Please try again." };
      }
    } catch {
      /* Ignore malformed regex and allow value */
    }
  }
  return { valid: true, normalized: trimmed, errorMessage: "" };
}

export function computeDelayMs(node: Pick<WhatsAppFlowNodeDef, "delayValue" | "delayUnit">): {
  ms: number;
  label: string;
} {
  const val = Math.max(1, Number(node.delayValue) || 15);
  const unit = node.delayUnit || "minutes";
  const mult = unit === "days" ? 86_400_000 : unit === "hours" ? 3_600_000 : 60_000;
  const maxMs = 30 * 86_400_000;
  const ms = Math.min(maxMs, Math.max(60_000, val * mult));
  return { ms, label: `${val} ${val === 1 ? unit.replace(/s$/, "") : unit}` };
}

export function extractJsonPathValue(source: unknown, path: string): string {
  const parts = String(path || "")
    .replace(/\[(\d+)\]/g, ".$1")
    .split(".")
    .map((p) => p.trim())
    .filter(Boolean);
  let cursor: unknown = source;
  for (const part of parts) {
    if (cursor === null || cursor === undefined || typeof cursor !== "object") return "";
    cursor = (cursor as Record<string, unknown>)[part];
  }
  if (cursor === null || cursor === undefined) return "";
  if (Array.isArray(cursor)) return JSON.stringify(cursor).slice(0, 4000);
  if (typeof cursor === "object") return JSON.stringify(cursor).slice(0, 200);
  return String(cursor);
}

export async function executeTwoWayApiNode(
  node: Pick<WhatsAppFlowNodeDef, "webhookUrl" | "apiMethod" | "apiHeadersJson" | "apiBodyTemplate" | "responseMappings">,
  flowCtx: Record<string, string>,
  fallback: { contactName: string; contactPhone: string; inboundText: string },
): Promise<{ ok: boolean; statusCode: number; extracted: Record<string, string>; responseJson: unknown; errorMessage?: string }> {
  const rawUrl = applyWhatsAppFlowVariables(String(node.webhookUrl || "").trim(), flowCtx, fallback.contactName, fallback.contactPhone, fallback.inboundText);
  if (!rawUrl) {
    flowCtx._lastApiOk = "false";
    flowCtx._lastApiStatus = "0";
    return { ok: false, statusCode: 0, extracted: {}, responseJson: null, errorMessage: "API URL is missing." };
  }

  const parsedTarget = await assertSafePublicUrl(rawUrl, {
    requireHttps: true,
    fieldLabel: "WhatsApp Flow API Request URL",
  });
  const method = (node.apiMethod || "POST").toUpperCase();
  const headers: Record<string, string> = { Accept: "application/json" };
  if (node.apiHeadersJson?.trim()) {
    try {
      const custom = JSON.parse(applyWhatsAppFlowVariables(node.apiHeadersJson, flowCtx, fallback.contactName, fallback.contactPhone, fallback.inboundText)) as Record<string, unknown>;
      for (const [k, v] of Object.entries(custom)) {
        if (/^[A-Za-z0-9-]{1,64}$/.test(k) && typeof v === "string") {
          headers[k] = v;
        }
      }
    } catch {
      /* Ignore invalid JSON headers */
    }
  }
  const init: RequestInit = {
    method,
    headers,
    redirect: "error",
    signal: AbortSignal.timeout(12_000),
  };
  if (method !== "GET" && method !== "HEAD") {
    headers["Content-Type"] = headers["Content-Type"] || "application/json";
    init.body = node.apiBodyTemplate?.trim()
      ? applyWhatsAppFlowVariables(node.apiBodyTemplate, flowCtx, fallback.contactName, fallback.contactPhone, fallback.inboundText)
      : JSON.stringify({
        phone: fallback.contactPhone,
        name: fallback.contactName,
        message: fallback.inboundText,
        context: flowCtx,
      });
  }

  let response: globalThis.Response;
  try {
    response = await fetch(parsedTarget.toString(), init);
  } catch (err) {
    flowCtx._lastApiOk = "false";
    flowCtx._lastApiStatus = "0";
    return {
      ok: false,
      statusCode: 0,
      extracted: {},
      responseJson: null,
      errorMessage: err instanceof Error ? err.message : "Network request failed.",
    };
  }

  const rawText = await response.text().catch(() => "");
  let parsedBody: unknown = rawText;
  try {
    parsedBody = rawText ? JSON.parse(rawText) : {};
  } catch {
    /* Non-JSON body preserved as string */
  }

  const extracted: Record<string, string> = {};
  if (Array.isArray(node.responseMappings)) {
    for (const mapItem of node.responseMappings) {
      const varName = String(mapItem?.variableName || "").trim().replace(/[^A-Za-z0-9_]/g, "");
      const jsonPath = String(mapItem?.jsonPath || "").trim();
      if (varName && jsonPath) {
        const val = extractJsonPathValue(parsedBody, jsonPath);
        flowCtx[varName] = val;
        extracted[varName] = val;
      }
    }
  }

  flowCtx._lastApiOk = response.ok ? "true" : "false";
  flowCtx._lastApiStatus = String(response.status);
  return {
    ok: response.ok,
    statusCode: response.status,
    extracted,
    responseJson: parsedBody,
  };
}

export function formatFlowIsoDateLabel(rawDate: string): string {
  const trimmed = String(rawDate || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
  const parsed = new Date(`${trimmed}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime())) return trimmed;
  return new Intl.DateTimeFormat("en-IN", {
    weekday: "short",
    day: "2-digit",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  }).format(parsed);
}

export function extractWhatsAppFlowFormReply(rawPayload: string): {
  displayText: string;
  rawDate: string;
  fields: Record<string, string>;
} {
  const raw = String(rawPayload || "").trim();
  if (!raw) return { displayText: "", rawDate: "", fields: {} };
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { displayText: formatFlowIsoDateLabel(raw), rawDate: /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : "", fields: {} };
    }
    const fields: Record<string, string> = {};
    let rawDate = "";
    const summaryParts: string[] = [];
    for (const [k, v] of Object.entries(parsed)) {
      if (k === "flow_token") continue;
      if (v === null || v === undefined) continue;
      const strVal = typeof v === "string" || typeof v === "number" || typeof v === "boolean"
        ? String(v).trim()
        : JSON.stringify(v);
      if (!strVal) continue;
      fields[k] = strVal;
      if (!rawDate && /^\d{4}-\d{2}-\d{2}$/.test(strVal)) {
        rawDate = strVal;
      }
      summaryParts.push(/^\d{4}-\d{2}-\d{2}$/.test(strVal) ? formatFlowIsoDateLabel(strVal) : strVal);
    }
    return {
      displayText: summaryParts.join(", ") || raw,
      rawDate,
      fields,
    };
  } catch {
    return {
      displayText: formatFlowIsoDateLabel(raw),
      rawDate: /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : "",
      fields: {},
    };
  }
}

export function computeAppointmentReminderTime(params: {
  dateIso?: string;
  dateText?: string;
  slotText?: string;
  hoursBefore?: number;
  nowMs?: number;
  tzOffsetMinutes?: number;
}): { appointmentAt: Date; remindAt: Date; shouldSchedule: boolean } | null {
  const nowMs = params.nowMs ?? Date.now();
  const tzOffsetMs = (params.tzOffsetMinutes ?? 330) * 60_000;
  const hoursBefore = Math.max(0.25, Math.min(72, Number(params.hoursBefore ?? 4)));

  let year = 0;
  let month = 0;
  let day = 0;

  const iso = String(params.dateIso || "").trim();
  const isoMatch = iso.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (isoMatch) {
    year = Number(isoMatch[1]);
    month = Number(isoMatch[2]);
    day = Number(isoMatch[3]);
  } else {
    const dtText = String(params.dateText || "").trim();
    const dmyTextMatch = dtText.match(/(\d{1,2})\s+([A-Za-z]{3,9}),?\s+(\d{4})/);
    const slashMatch = dtText.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
    const monthNames = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
    if (dmyTextMatch) {
      day = Number(dmyTextMatch[1]);
      const monIdx = monthNames.indexOf(dmyTextMatch[2].slice(0, 3).toLowerCase());
      if (monIdx >= 0) month = monIdx + 1;
      year = Number(dmyTextMatch[3]);
    } else if (slashMatch) {
      day = Number(slashMatch[1]);
      month = Number(slashMatch[2]);
      year = Number(slashMatch[3]);
    }
  }
  if (!year || month < 1 || month > 12 || day < 1 || day > 31) return null;

  const slot = String(params.slotText || "").trim();
  const timeMatch = slot.match(/(\d{1,2})(?::(\d{2}))?\s*(AM|PM)?/i);
  if (!timeMatch) return null;

  let hour = Number(timeMatch[1]);
  const minute = Number(timeMatch[2] || "0");
  const meridiem = (timeMatch[3] || "").toUpperCase();
  if (meridiem === "PM" && hour < 12) hour += 12;
  if (meridiem === "AM" && hour === 12) hour = 0;
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;

  const appointmentUtcMs = Date.UTC(year, month - 1, day, hour, minute, 0) - tzOffsetMs;
  const remindUtcMs = appointmentUtcMs - hoursBefore * 3_600_000;
  return {
    appointmentAt: new Date(appointmentUtcMs),
    remindAt: new Date(remindUtcMs),
    shouldSchedule: remindUtcMs > nowMs + 60_000,
  };
}

export function resolveAppointmentReminderContext(
  flowCtx: Record<string, string>,
  node?: Pick<WhatsAppFlowNodeDef, "reminderDateField" | "reminderSlotField">,
): { dateIso: string; dateText: string; slotText: string } {
  const dateField = String(node?.reminderDateField || "").trim();
  const slotField = String(node?.reminderSlotField || "").trim();

  const dateIso =
    (dateField && /^\d{4}-\d{2}-\d{2}$/.test(flowCtx[dateField] || "") ? flowCtx[dateField] : "") ||
    flowCtx.appointmentDateIso ||
    Object.values(flowCtx).find((v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || "").trim())) ||
    "";

  const dateText =
    (dateField ? flowCtx[dateField] : "") ||
    flowCtx.preferred_date ||
    flowCtx.visitDate ||
    flowCtx.appointment_date ||
    flowCtx.date ||
    Object.values(flowCtx).find((v) => /(\d{1,2}\s+[A-Za-z]{3,9},?\s+\d{4}|\d{1,2}[/-]\d{1,2}[/-]\d{4})/.test(String(v || ""))) ||
    "";

  const slotText =
    (slotField ? flowCtx[slotField] : "") ||
    flowCtx.preferred_slot ||
    flowCtx.time_slot ||
    flowCtx.slot ||
    flowCtx.time ||
    Object.values(flowCtx).find((v) => /\d{1,2}(?::\d{2})?\s*(?:AM|PM)/i.test(String(v || ""))) ||
    "";

  return {
    dateIso: String(dateIso || "").trim(),
    dateText: String(dateText || "").trim(),
    slotText: String(slotText || "").trim(),
  };
}

export function buildWhatsAppSendOptionsForMessage(params: {
  bodyText: string;
  primaryMessageNode?: WhatsAppFlowNodeDef;
  buttonOptions: Array<{ id: string; title: string }>;
  flowCtx: Record<string, string>;
  contactName: string;
  contactPhone: string;
  inboundText: string;
}): {
  sendOptions: WhatsAppSendMessageOptions;
  listButtonText?: string;
  listSections?: WhatsAppInteractiveListSection[];
  ctaButton?: { label: string; url: string } | null;
  templatePreview?: { name: string; language: string; variables: string[] } | null;
} {
  const node = params.primaryMessageNode;
  const mode = node?.messageMode;
  const headerText = node?.headerText
    ? applyWhatsAppFlowVariables(node.headerText, params.flowCtx, params.contactName, params.contactPhone, params.inboundText).slice(0, 60)
    : undefined;
  const footerText = node?.footerText
    ? applyWhatsAppFlowVariables(node.footerText, params.flowCtx, params.contactName, params.contactPhone, params.inboundText).slice(0, 60)
    : undefined;

  if (mode === "template" && node?.templateName) {
    const rawVars = String(node.templateVariables || "")
      .split(",")
      .map((v) => v.trim())
      .filter(Boolean)
      .map((v) => applyWhatsAppFlowVariables(v, params.flowCtx, params.contactName, params.contactPhone, params.inboundText));
    const resolvedMediaUrl = node.mediaUrl
      ? applyWhatsAppFlowVariables(node.mediaUrl, params.flowCtx, params.contactName, params.contactPhone, params.inboundText)
      : undefined;
    const headerFormat = node.mediaType
      ? node.mediaType.toUpperCase()
      : resolvedMediaUrl
        ? "IMAGE"
        : "NONE";
    const built = buildWhatsAppTemplateComponents({
      headerFormat,
      headerMediaUrl: resolvedMediaUrl,
      bodyVariables: rawVars,
    });
    return {
      sendOptions: {
        type: "template",
        template: {
          name: node.templateName.trim(),
          language: { code: (node.templateLanguage || "en_US").trim() },
          ...(built.components ? { components: built.components } : {}),
        },
      },
      templatePreview: {
        name: node.templateName.trim(),
        language: (node.templateLanguage || "en_US").trim(),
        variables: rawVars,
      },
    };
  }

  if (mode === "list") {
    const dynamicVar = String(node?.dynamicOptionsVar || "").trim();
    let dynamicRows: Array<{ id: string; title: string; description?: string }> = [];
    if (dynamicVar && params.flowCtx[dynamicVar]) {
      try {
        const parsed = JSON.parse(params.flowCtx[dynamicVar]);
        if (Array.isArray(parsed)) {
          const idKey = String(node?.dynamicOptionIdField || "").trim();
          const titleKey = String(node?.dynamicOptionTitleField || "").trim();
          const descKey = String(node?.dynamicOptionDescField || "").trim();
          dynamicRows = parsed
            .slice(0, 10)
            .map((item, idx) => {
              if (typeof item === "string" || typeof item === "number") {
                const text = String(item).trim();
                return text ? { id: text.slice(0, 200), title: text.slice(0, 24) } : null;
              }
              if (!item || typeof item !== "object") return null;
              const rec = item as Record<string, unknown>;
              const rawTitle = (titleKey ? rec[titleKey] : undefined) ?? rec.title ?? rec.name ?? rec.product_name ?? rec.label ?? rec.id;
              const title = String(rawTitle ?? "").trim().slice(0, 24);
              if (!title) return null;
              const rawId = (idKey ? rec[idKey] : undefined) ?? rec.id ?? rec.product_id ?? rec.value ?? `dyn_${idx}`;
              const rawDesc = (descKey ? rec[descKey] : undefined) ?? rec.description ?? rec.pack_size ?? "";
              const desc = String(rawDesc ?? "").trim().slice(0, 72);
              return {
                id: String(rawId).trim().slice(0, 200) || `dyn_${idx}`,
                title,
                ...(desc ? { description: desc } : {}),
              };
            })
            .filter((row): row is { id: string; title: string; description?: string } => Boolean(row));
        }
      } catch {
        // Fallback to static listSections if dynamic variable is not valid JSON array.
      }
    }

    const cleanSections: WhatsAppInteractiveListSection[] = dynamicRows.length > 0
      ? [{ title: String(node?.title || "Options").trim().slice(0, 24) || "Options", rows: dynamicRows }]
      : (Array.isArray(node?.listSections) ? node.listSections : [])
        .slice(0, 10)
        .map((sec, sIdx) => ({
          title: (sec.title || `Options ${sIdx + 1}`).slice(0, 24),
          rows: (sec.rows || [])
            .slice(0, 10)
            .filter((r) => String(r.title || "").trim())
            .map((r, rIdx) => ({
              id: String(r.id || `row_${sIdx}_${rIdx}`).slice(0, 200),
              title: String(r.title).trim().slice(0, 24),
              ...(r.description ? { description: String(r.description).trim().slice(0, 72) } : {}),
            })),
        }))
        .filter((sec) => sec.rows.length > 0);

    if (cleanSections.length > 0) {
      const buttonLabel = String(node?.listButtonText || "View Options").trim().slice(0, 20) || "View Options";
      return {
        sendOptions: {
          type: "interactive",
          interactive: {
            type: "list",
            ...(headerText ? { header: { type: "text", text: headerText } } : {}),
            body: { text: params.bodyText.slice(0, 1024) },
            ...(footerText ? { footer: { text: footerText } } : {}),
            action: {
              button: buttonLabel,
              sections: cleanSections,
            },
          },
        },
        listButtonText: buttonLabel,
        listSections: cleanSections,
      };
    }
  }

  if (mode === "flow" && node?.metaFlowId) {
    const flowId = applyWhatsAppFlowVariables(node.metaFlowId, params.flowCtx, params.contactName, params.contactPhone, params.inboundText).trim();
    if (flowId) {
      const ctaLabel = String(node.metaFlowCta || "Select Date").trim().slice(0, 20) || "Select Date";
      const flowAction = node.metaFlowAction === "data_exchange" ? "data_exchange" : "navigate";
      const screenId = String(node.metaFlowScreen || "").trim();
      const tokenPhone = params.contactPhone.replace(/\D/g, "") || "contact";
      return {
        sendOptions: {
          type: "interactive",
          interactive: {
            type: "flow",
            ...(headerText ? { header: { type: "text", text: headerText } } : {}),
            body: { text: params.bodyText.slice(0, 1024) },
            ...(footerText ? { footer: { text: footerText } } : {}),
            action: {
              name: "flow",
              parameters: {
                flow_message_version: "3",
                flow_token: `vzn_${node.id || "flow"}_${tokenPhone}`,
                flow_id: flowId,
                flow_cta: ctaLabel,
                flow_action: flowAction,
                ...(flowAction === "navigate" && screenId
                  ? { flow_action_payload: { screen: screenId } }
                  : {}),
              },
            },
          },
        },
        ctaButton: { label: ctaLabel, url: `meta-flow://${flowId}` },
      };
    }
  }

  if (mode === "cta_url" && node?.ctaUrl) {
    const resolvedUrl = applyWhatsAppFlowVariables(node.ctaUrl, params.flowCtx, params.contactName, params.contactPhone, params.inboundText).trim();
    const ctaLabel = String(node.ctaLabel || "Open Link").trim().slice(0, 20) || "Open Link";
    if (/^https?:\/\//i.test(resolvedUrl)) {
      return {
        sendOptions: {
          type: "interactive",
          interactive: {
            type: "cta_url",
            ...(headerText ? { header: { type: "text", text: headerText } } : {}),
            body: { text: params.bodyText.slice(0, 1024) },
            ...(footerText ? { footer: { text: footerText } } : {}),
            action: {
              name: "cta_url",
              parameters: {
                display_text: ctaLabel,
                url: resolvedUrl,
              },
            },
          },
        },
        ctaButton: { label: ctaLabel, url: resolvedUrl },
      };
    }
  }

  if (mode === "catalog" && node?.catalogId) {
    const skus = String(node.productRetailerIds || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (skus.length === 1) {
      return {
        sendOptions: {
          type: "interactive",
          interactive: {
            type: "product",
            body: { text: params.bodyText.slice(0, 1024) },
            ...(footerText ? { footer: { text: footerText } } : {}),
            action: {
              catalog_id: node.catalogId.trim(),
              product_retailer_id: skus[0],
            },
          },
        },
      };
    }
    if (skus.length > 1) {
      return {
        sendOptions: {
          type: "interactive",
          interactive: {
            type: "product_list",
            header: { type: "text", text: headerText || "Featured Products" },
            body: { text: params.bodyText.slice(0, 1024) },
            ...(footerText ? { footer: { text: footerText } } : {}),
            action: {
              catalog_id: node.catalogId.trim(),
              sections: [
                {
                  title: "Products",
                  product_items: skus.slice(0, 10).map((product_retailer_id) => ({ product_retailer_id })),
                },
              ],
            },
          },
        },
      };
    }
  }

  if (params.buttonOptions.length > 0 && params.buttonOptions.length <= 3) {
    return {
      sendOptions: {
        type: "interactive",
        interactive: {
          type: "button",
          ...(headerText ? { header: { type: "text", text: headerText } } : {}),
          body: { text: params.bodyText.slice(-1024) },
          ...(footerText ? { footer: { text: footerText } } : {}),
          action: {
            buttons: params.buttonOptions.map((b) => ({ type: "reply", reply: b })),
          },
        },
      },
    };
  }

  return { sendOptions: { type: "text", text: params.bodyText } };
}

function autoPositionFlowNodes(
  nodes: WhatsAppFlowNodeDef[],
  edges: WhatsAppFlowEdgeDef[],
): WhatsAppFlowNodeDef[] {
  if (nodes.length === 0) return [];
  const allHavePositions = nodes.every(
    (n) => typeof n.x === "number" && Number.isFinite(n.x) && typeof n.y === "number" && Number.isFinite(n.y),
  );
  if (allHavePositions) return nodes;

  const depths = new Map<string, number>();
  const root = nodes.find((n) => n.type === "trigger") || nodes[0];
  if (root) {
    const queue: Array<{ id: string; depth: number }> = [{ id: root.id, depth: 0 }];
    while (queue.length > 0) {
      const current = queue.shift()!;
      if ((depths.get(current.id) ?? -1) >= current.depth) continue;
      depths.set(current.id, current.depth);
      for (const edge of edges) {
        if (edge.from === current.id && edge.to !== current.id) {
          queue.push({ id: edge.to, depth: current.depth + 1 });
        }
      }
    }
  }

  const colBuckets = new Map<number, WhatsAppFlowNodeDef[]>();
  nodes.forEach((node, index) => {
    const col = depths.get(node.id) ?? index;
    const list = colBuckets.get(col) || [];
    list.push(node);
    colBuckets.set(col, list);
  });

  const positioned = new Map<string, { x: number; y: number }>();
  for (const [col, bucket] of colBuckets.entries()) {
    const startY = Math.max(80, 220 - ((bucket.length - 1) * 110));
    bucket.forEach((node, row) => {
      positioned.set(node.id, {
        x: 60 + col * 340,
        y: startY + row * 220,
      });
    });
  }

  return nodes.map((node) => {
    const pos = positioned.get(node.id);
    return {
      ...node,
      x: typeof node.x === "number" && Number.isFinite(node.x) ? node.x : pos?.x ?? 60,
      y: typeof node.y === "number" && Number.isFinite(node.y) ? node.y : pos?.y ?? 180,
    };
  });
}

export function buildFallbackWhatsAppFlowFromPrompt(prompt: string): {
  name: string;
  description: string;
  triggerType: WhatsAppFlowTriggerType;
  triggerKeyword: string;
  nodes: WhatsAppFlowNodeDef[];
  edges: WhatsAppFlowEdgeDef[];
} {
  const lower = prompt.toLowerCase();
  const mentionsCart = /\b(cart|abandon|checkout|recover)\b/.test(lower);
  const mentionsOrder = /\b(order|track|shipment|shipping|fulfill|delivery)\b/.test(lower);
  const mentionsCod = /\b(cod|cash on delivery|verify order|confirm order)\b/.test(lower);
  const mentionsShopCatalog = /\b(shopify|woocommerce|woo|store|catalog|product|shop|ecom|storefront|buy)\b/.test(lower);

  if (mentionsCart) {
    const nodes: WhatsAppFlowNodeDef[] = [
      {
        id: "1",
        type: "trigger",
        title: "Checkout Abandoned",
        description: "Runs when an e-commerce store sends cart_abandoned or customer sends CART",
        x: 60,
        y: 200,
      },
      {
        id: "2",
        type: "action",
        title: "Build Cart Recovery Offer",
        description: "Pulls abandoned items and checkout URL with incentive code SAVE10",
        actionKind: "ecommerce_cart_recovery",
        ecommerceProvider: "auto",
        ecommerceDiscountCode: "SAVE10",
        x: 400,
        y: 200,
      },
      {
        id: "3",
        type: "message",
        title: "Send Cart Reminder + Buttons",
        description: "Hi {{name}}, you left {{itemsSummary}} in your cart at {{storeName}}. Complete checkout now with code *{{couponCode}}*: {{cartUrl}}",
        buttons: ["Complete Order", "Ask a Question", "No Thanks"],
        x: 740,
        y: 200,
      },
      {
        id: "4",
        type: "condition",
        title: "Route Customer Choice",
        description: "Branches on button reply from cart reminder",
        conditionMode: "reply",
        x: 1080,
        y: 200,
      },
      {
        id: "5",
        type: "action",
        title: "Create Razorpay Express Link",
        description: "Generates an instant payment link so customer can check out in one tap",
        actionKind: "razorpay",
        paymentAmount: 999,
        paymentCurrency: "INR",
        paymentDescription: "Cart Checkout",
        x: 1440,
        y: 80,
      },
      {
        id: "6",
        type: "action",
        title: "Handover to Support Agent",
        description: "Assigns conversation to live human chat if buyer has sizing or shipping questions",
        actionKind: "handover",
        x: 1440,
        y: 300,
      },
    ];
    const edges: WhatsAppFlowEdgeDef[] = [
      { from: "1", to: "2" },
      { from: "2", to: "3" },
      { from: "3", to: "4" },
      { from: "4", to: "5", caseLabel: "Complete Order", matchKeywords: "complete order, complete, pay, buy, yes" },
      { from: "4", to: "6", caseLabel: "Default / Question", matchKeywords: "default" },
    ];
    return {
      name: "Abandoned Cart Recovery Flow",
      description: "Recovers abandoned Shopify/WooCommerce carts with discount code, quick replies, and instant payment.",
      triggerType: "cart_abandoned",
      triggerKeyword: "CART",
      nodes,
      edges,
    };
  }

  if (mentionsCod) {
    const nodes: WhatsAppFlowNodeDef[] = [
      {
        id: "1",
        type: "trigger",
        title: "COD Order Placed",
        description: "Fires on Cash-on-Delivery order webhook or keyword COD",
        x: 60,
        y: 200,
      },
      {
        id: "2",
        type: "message",
        title: "Confirm COD Order",
        description: "Hi {{name}}, please confirm your Cash on Delivery order {{orderNumber}} ({{orderTotal}}) so we can dispatch immediately.",
        buttons: ["Confirm COD", "Pay Online", "Cancel Order"],
        x: 400,
        y: 200,
      },
      {
        id: "3",
        type: "condition",
        title: "Check Buyer Response",
        description: "Routes confirmation vs prepaid upgrade vs cancellation",
        conditionMode: "reply",
        x: 740,
        y: 200,
      },
      {
        id: "4",
        type: "action",
        title: "Verify COD Dispatch",
        description: "Tags order as COD Verified and updates CRM",
        actionKind: "ecommerce_cod_confirm",
        crmTag: "cod_verified",
        x: 1100,
        y: 80,
      },
      {
        id: "5",
        type: "action",
        title: "Switch to Prepaid Razorpay",
        description: "Sends a Razorpay payment link to convert COD to prepaid",
        actionKind: "razorpay",
        paymentAmount: 1499,
        paymentCurrency: "INR",
        x: 1100,
        y: 260,
      },
      {
        id: "6",
        type: "action",
        title: "Open Cancellation Ticket",
        description: "Creates urgent support case for fulfillment hold",
        actionKind: "support_case",
        caseAction: "create",
        caseCategory: "Order Cancel",
        casePriority: "high",
        x: 1100,
        y: 440,
      },
    ];
    const edges: WhatsAppFlowEdgeDef[] = [
      { from: "1", to: "2" },
      { from: "2", to: "3" },
      { from: "3", to: "4", caseLabel: "Confirm COD", matchKeywords: "confirm, confirm cod, yes, 1" },
      { from: "3", to: "5", caseLabel: "Pay Online", matchKeywords: "pay, online, prepaid, 2" },
      { from: "3", to: "6", caseLabel: "Default / Cancel", matchKeywords: "default" },
    ];
    return {
      name: "COD Order Verification Flow",
      description: "Reduces RTO by verifying Cash-on-Delivery orders or converting them to prepaid WhatsApp payments.",
      triggerType: "cod_confirmation",
      triggerKeyword: "COD",
      nodes,
      edges,
    };
  }

  if (mentionsOrder) {
    const nodes: WhatsAppFlowNodeDef[] = [
      {
        id: "1",
        type: "trigger",
        title: "Customer Asks About Order",
        description: "Matches keywords ORDER, TRACK, WHERE IS MY ORDER",
        x: 60,
        y: 200,
      },
      {
        id: "2",
        type: "form",
        title: "Collect Order Number",
        description: "Please reply with your order number (for example #1042) to fetch live shipment status.",
        x: 400,
        y: 200,
      },
      {
        id: "3",
        type: "action",
        title: "Lookup Connected Store Order",
        description: "Queries Shopify, WooCommerce, or Custom Store API by order number or customer phone",
        actionKind: "ecommerce_order_lookup",
        ecommerceProvider: "auto",
        x: 740,
        y: 200,
      },
      {
        id: "4",
        type: "condition",
        title: "Branch on Fulfillment Status",
        description: "Routes differently if order is fulfilled/shipped vs processing",
        conditionMode: "order_status",
        x: 1080,
        y: 200,
      },
      {
        id: "5",
        type: "message",
        title: "Send Tracking Details",
        description: "Great news {{name}}! Order *{{orderNumber}}* is {{fulfillmentStatus}}. Tracking: {{trackingUrl}}",
        x: 1440,
        y: 90,
      },
      {
        id: "6",
        type: "message",
        title: "Processing Update + Support",
        description: "Hi {{name}}, order *{{orderNumber}}* is currently *{{fulfillmentStatus}}*. Reply HUMAN anytime for live support.",
        buttons: ["Speak to Support", "Browse Products"],
        x: 1440,
        y: 310,
      },
    ];
    const edges: WhatsAppFlowEdgeDef[] = [
      { from: "1", to: "2" },
      { from: "2", to: "3" },
      { from: "3", to: "4" },
      { from: "4", to: "5", caseLabel: "Fulfilled / Shipped", matchKeywords: "fulfilled, shipped, delivered, in transit" },
      { from: "4", to: "6", caseLabel: "Default / Processing", matchKeywords: "default" },
    ];
    return {
      name: "E-Commerce Order & Shipment Tracker",
      description: "Fetches live Shopify, WooCommerce, or Custom Store order status and tracking links directly inside WhatsApp.",
      triggerType: "keyword",
      triggerKeyword: "ORDER",
      nodes,
      edges,
    };
  }

  if (mentionsShopCatalog) {
    const nodes: WhatsAppFlowNodeDef[] = [
      {
        id: "1",
        type: "trigger",
        title: "Shopper Sends SHOP",
        description: "Triggers store catalog discovery flow",
        x: 60,
        y: 200,
      },
      {
        id: "2",
        type: "message",
        title: "Welcome & Browse Options",
        description: "Welcome to our store, {{name}}! Choose what you want to do today:",
        buttons: ["Top Products", "Track Order", "Talk to Stylist"],
        x: 400,
        y: 200,
      },
      {
        id: "3",
        type: "condition",
        title: "Route Storefront Intent",
        description: "Branches between Catalog, Order Tracking, and Live Agent",
        conditionMode: "reply",
        x: 740,
        y: 200,
      },
      {
        id: "4",
        type: "action",
        title: "Send Top Store Products",
        description: "Fetches live products from your connected e-commerce store",
        actionKind: "ecommerce_catalog",
        ecommerceProvider: "auto",
        ecommerceLimit: 4,
        x: 1100,
        y: 60,
      },
      {
        id: "5",
        type: "action",
        title: "Lookup Recent Order",
        description: "Looks up the shopper's latest order status",
        actionKind: "ecommerce_order_lookup",
        ecommerceProvider: "auto",
        x: 1100,
        y: 230,
      },
      {
        id: "6",
        type: "action",
        title: "Connect Human Agent",
        description: "Hands off chat to human specialist + notifies Slack",
        actionKind: "handover",
        x: 1100,
        y: 400,
      },
    ];
    const edges: WhatsAppFlowEdgeDef[] = [
      { from: "1", to: "2" },
      { from: "2", to: "3" },
      { from: "3", to: "4", caseLabel: "Top Products", matchKeywords: "top products, products, catalog, shop, 1" },
      { from: "3", to: "5", caseLabel: "Track Order", matchKeywords: "track, order, track order, 2" },
      { from: "3", to: "6", caseLabel: "Default / Stylist", matchKeywords: "default" },
    ];
    return {
      name: "Interactive Storefront & Product Catalog",
      description: "Multi-branch WhatsApp shopping assistant with live store catalog, order status, and human stylist handover.",
      triggerType: "keyword",
      triggerKeyword: "SHOP",
      nodes,
      edges,
    };
  }

  const keywordMatch = lower.match(/(?:keyword|word)\s+['"]?([a-z0-9_-]{2,18})['"]?/i);
  const triggerKeyword = keywordMatch ? keywordMatch[1].toUpperCase() : "HI";
  const wantsBooking = /\b(book|calendar|calendly|appointment|demo|consult|slot)\b/.test(lower);
  const wantsSupport = /\b(support|ticket|case|helpdesk|issue)\b/.test(lower);
  const wantsPayment = /\b(pay|payment|razorpay|invoice|checkout)\b/.test(lower);
  const wantsVoice = /\b(call|voice|phone|ring)\b/.test(lower);

  const nodes: WhatsAppFlowNodeDef[] = [
    {
      id: "1",
      type: "trigger",
      title: `Inbound '${triggerKeyword}' Trigger`,
      description: `Starts when customer messages '${triggerKeyword}'`,
      x: 60,
      y: 200,
    },
    {
      id: "2",
      type: "message",
      title: "Interactive Welcome Menu",
      description: "Hi {{name}}! Thanks for reaching out. Choose an option below:",
      buttons: [wantsBooking ? "Book Slot" : "Get Started", wantsSupport ? "Open Ticket" : "Pricing", "Talk to Team"],
      x: 400,
      y: 200,
    },
    {
      id: "3",
      type: "condition",
      title: "Route Customer Reply",
      description: "Branches based on customer's reply button",
      conditionMode: "reply",
      x: 740,
      y: 200,
    },
    {
      id: "4",
      type: "form",
      title: "Capture Request Details",
      description: "Please share your name, email, or preferred time so we can assist immediately.",
      x: 1080,
      y: 90,
    },
    {
      id: "5",
      type: "action",
      title: wantsBooking
        ? "Schedule Calendar Slot"
        : wantsSupport
          ? "Create Support Ticket"
          : wantsPayment
            ? "Create Razorpay Link"
            : wantsVoice
              ? "Trigger AI Voice Callback"
              : "Sync CRM & Notify Team",
      description: wantsBooking
        ? "Books Calendly/Google Calendar link and sends confirmation"
        : wantsSupport
          ? "Opens tracked WhatsApp support case"
          : wantsPayment
            ? "Generates Razorpay checkout link"
            : wantsVoice
              ? "Places instant Vozon AI voice callback"
              : "Logs lead to CRM and alerts Slack",
      actionKind: wantsBooking
        ? "calendar"
        : wantsSupport
          ? "support_case"
          : wantsPayment
            ? "razorpay"
            : wantsVoice
              ? "voice"
              : "crm",
      caseAction: wantsSupport ? "create" : undefined,
      casePriority: "medium",
      paymentAmount: wantsPayment ? 999 : undefined,
      paymentCurrency: "INR",
      crmStage: "WhatsApp Qualified",
      x: 1420,
      y: 90,
    },
    {
      id: "6",
      type: "action",
      title: "Escalate to Human Agent",
      description: "Transfers chat to Live Chat inbox",
      actionKind: "handover",
      x: 1080,
      y: 310,
    },
  ];
  const edges: WhatsAppFlowEdgeDef[] = [
    { from: "1", to: "2" },
    { from: "2", to: "3" },
    { from: "3", to: "4", caseLabel: "Primary Path", matchKeywords: "book, started, start, open, ticket, pricing, 1, 2, yes" },
    { from: "4", to: "5" },
    { from: "3", to: "6", caseLabel: "Default / Human", matchKeywords: "default" },
  ];

  return {
    name: prompt.trim().slice(0, 56) || "Automated WhatsApp Flow",
    description: `Visual workflow generated from: ${prompt.trim().slice(0, 140)}`,
    triggerType: "keyword",
    triggerKeyword,
    nodes,
    edges,
  };
}

function sanitizeAiGeneratedFlow(
  raw: Record<string, unknown>,
  fallbackPrompt: string,
): ReturnType<typeof buildFallbackWhatsAppFlowFromPrompt> {
  const validNodeTypes = new Set(["trigger", "message", "form", "condition", "action", "delay", "api_request"]);
  const rawNodes = Array.isArray(raw.nodes) ? raw.nodes : [];
  const rawEdges = Array.isArray(raw.edges) ? raw.edges : [];

  const nodes: WhatsAppFlowNodeDef[] = rawNodes
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
    .slice(0, 18)
    .map((n, index) => {
      const nodeType = validNodeTypes.has(String(n.type))
        ? (String(n.type) as WhatsAppFlowNodeDef["type"])
        : index === 0
          ? "trigger"
          : "message";
      return {
        id: String(n.id || index + 1),
        type: nodeType,
        title: String(n.title || `Step ${index + 1}`).slice(0, 80),
        description: String(n.description || "").slice(0, 1000),
        ...(typeof n.x === "number" && Number.isFinite(n.x) ? { x: n.x } : {}),
        ...(typeof n.y === "number" && Number.isFinite(n.y) ? { y: n.y } : {}),
        ...(Array.isArray(n.buttons)
          ? { buttons: n.buttons.map((b) => String(b || "").trim().slice(0, 20)).filter(Boolean).slice(0, 3) }
          : {}),
        ...(typeof n.messageMode === "string" ? { messageMode: n.messageMode as WhatsAppFlowNodeDef["messageMode"] } : {}),
        ...(typeof n.headerText === "string" ? { headerText: n.headerText.slice(0, 60) } : {}),
        ...(typeof n.footerText === "string" ? { footerText: n.footerText.slice(0, 60) } : {}),
        ...(typeof n.listButtonText === "string" ? { listButtonText: n.listButtonText.slice(0, 20) } : {}),
        ...(Array.isArray(n.listSections) ? { listSections: n.listSections as WhatsAppFlowListSectionDef[] } : {}),
        ...(typeof n.ctaLabel === "string" ? { ctaLabel: n.ctaLabel.slice(0, 20) } : {}),
        ...(typeof n.ctaUrl === "string" ? { ctaUrl: n.ctaUrl } : {}),
        ...(typeof n.templateName === "string" ? { templateName: n.templateName } : {}),
        ...(typeof n.templateLanguage === "string" ? { templateLanguage: n.templateLanguage } : {}),
        ...(typeof n.templateVariables === "string" ? { templateVariables: n.templateVariables } : {}),
        ...(typeof n.captureField === "string" ? { captureField: n.captureField } : {}),
        ...(typeof n.validationType === "string" ? { validationType: n.validationType as WhatsAppFlowNodeDef["validationType"] } : {}),
        ...(typeof n.validationErrorPrompt === "string" ? { validationErrorPrompt: n.validationErrorPrompt } : {}),
        ...(typeof n.delayValue === "number" ? { delayValue: n.delayValue } : {}),
        ...(typeof n.delayUnit === "string" ? { delayUnit: n.delayUnit as WhatsAppFlowNodeDef["delayUnit"] } : {}),
        ...(typeof n.cancelOnReply === "boolean" ? { cancelOnReply: n.cancelOnReply } : {}),
        ...(typeof n.apiMethod === "string" ? { apiMethod: n.apiMethod as WhatsAppFlowNodeDef["apiMethod"] } : {}),
        ...(typeof n.webhookUrl === "string" ? { webhookUrl: n.webhookUrl } : {}),
        ...(Array.isArray(n.responseMappings) ? { responseMappings: n.responseMappings as WhatsAppFlowApiMapping[] } : {}),
        ...(typeof n.compareVariable === "string" ? { compareVariable: n.compareVariable } : {}),
        ...(typeof n.conditionMode === "string" ? { conditionMode: n.conditionMode as WhatsAppFlowNodeDef["conditionMode"] } : {}),
        ...(typeof n.actionKind === "string" ? { actionKind: n.actionKind as WhatsAppFlowNodeDef["actionKind"] } : {}),
        ...(typeof n.caseAction === "string" ? { caseAction: n.caseAction as WhatsAppFlowNodeDef["caseAction"] } : {}),
        ...(typeof n.ecommerceProvider === "string"
          ? { ecommerceProvider: n.ecommerceProvider as WhatsAppFlowNodeDef["ecommerceProvider"] }
          : {}),
        ...(typeof n.ecommerceQuery === "string" ? { ecommerceQuery: n.ecommerceQuery } : {}),
        ...(typeof n.ecommerceDiscountCode === "string" ? { ecommerceDiscountCode: n.ecommerceDiscountCode } : {}),
        ...(typeof n.paymentAmount === "number" ? { paymentAmount: n.paymentAmount } : {}),
      };
    });

  if (nodes.length < 2) {
    return buildFallbackWhatsAppFlowFromPrompt(fallbackPrompt);
  }

  const nodeIds = new Set(nodes.map((n) => n.id));
  const edges: WhatsAppFlowEdgeDef[] = rawEdges
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
    .map((e) => ({
      from: String(e.from || ""),
      to: String(e.to || ""),
      ...(typeof e.caseLabel === "string" ? { caseLabel: e.caseLabel } : {}),
      ...(typeof e.matchKeywords === "string" ? { matchKeywords: e.matchKeywords } : {}),
    }))
    .filter((e) => nodeIds.has(e.from) && nodeIds.has(e.to) && e.from !== e.to);

  if (edges.length === 0) {
    for (let i = 0; i < nodes.length - 1; i += 1) {
      edges.push({ from: nodes[i].id, to: nodes[i + 1].id });
    }
  }

  const allowedTriggers = new Set<WhatsAppFlowTriggerType>([
    "keyword",
    "any_message",
    "new_contact",
    "campaign_response",
    "manual",
    "webhook",
    "ctwa_ad",
    "order_created",
    "cart_abandoned",
    "order_shipped",
    "cod_confirmation",
    "order_delivered",
  ]);
  const triggerType = allowedTriggers.has(String(raw.triggerType) as WhatsAppFlowTriggerType)
    ? (String(raw.triggerType) as WhatsAppFlowTriggerType)
    : "keyword";

  return {
    name: String(raw.name || "AI WhatsApp Flow").slice(0, 80),
    description: String(raw.description || "").slice(0, 240),
    triggerType,
    triggerKeyword: String(raw.triggerKeyword || "HI").toUpperCase().slice(0, 40),
    nodes: autoPositionFlowNodes(nodes, edges),
    edges,
  };
}

export async function buildWhatsAppFlowFromPrompt(
  prompt: string,
  context: { connectedStores?: string[] } = {},
): Promise<{
  source: "openai" | "gemini" | "blueprint";
  flow: ReturnType<typeof buildFallbackWhatsAppFlowFromPrompt>;
}> {
  const cleanedPrompt = prompt.trim();
  if (!cleanedPrompt) {
    return {
      source: "blueprint",
      flow: buildFallbackWhatsAppFlowFromPrompt("welcome menu with booking"),
    };
  }

  const systemPrompt = [
    "You design production WhatsApp Flows for an enterprise customer communication platform (comparable to WATI / AiSensy).",
    "Return ONLY valid JSON with keys: name, description, triggerType, triggerKeyword, nodes, edges.",
    "triggerType must be one of: keyword, any_message, new_contact, campaign_response, manual, webhook, order_created, cart_abandoned, order_shipped, cod_confirmation, order_delivered.",
    "Node types must be one of: trigger, message, form, condition, action.",
    "Rule: First node must have type 'trigger'. Keep message quick reply buttons <= 3 and <= 20 characters each.",
    "Rule: Action nodes can include actionKind: ecommerce_catalog | ecommerce_order_lookup | ecommerce_cart_recovery | ecommerce_cod_confirm | razorpay | calendar | crm | slack | voice | support_case | handover | tag_contact.",
    "Rule: Condition nodes with >=2 outgoing edges must set one edge matchKeywords to 'default'.",
    context.connectedStores?.length
      ? `Connected e-commerce stores in this workspace: ${context.connectedStores.join(", ")}.`
      : "No live stores verified yet; still include realistic e-commerce action nodes when requested.",
  ].join(" ");

  if (env.openaiApiKey) {
    try {
      const response = await fetch(`${env.openaiBaseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${env.openaiApiKey}`,
        },
        signal: AbortSignal.timeout(15_000),
        body: JSON.stringify({
          model: "gpt-4o-mini",
          temperature: 0.2,
          response_format: { type: "json_object" },
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: cleanedPrompt },
          ],
        }),
      });
      if (response.ok) {
        const data = (await response.json()) as { choices?: Array<{ message?: { content?: string } }> };
        const rawText = data.choices?.[0]?.message?.content || "";
        if (rawText) {
          const parsed = JSON.parse(rawText) as Record<string, unknown>;
          return {
            source: "openai",
            flow: sanitizeAiGeneratedFlow(parsed, cleanedPrompt),
          };
        }
      }
    } catch {
      // Fall back to Gemini or deterministic blueprint below.
    }
  }

  if (env.googleApiKey) {
    try {
      const response = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(env.googleApiKey)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: AbortSignal.timeout(15_000),
          body: JSON.stringify({
            contents: [{ role: "user", parts: [{ text: `${systemPrompt}\n\nUser request: ${cleanedPrompt}` }] }],
            generationConfig: { responseMimeType: "application/json", temperature: 0.2 },
          }),
        },
      );
      if (response.ok) {
        const data = (await response.json()) as {
          candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
        };
        const rawText = data.candidates?.[0]?.content?.parts?.[0]?.text || "";
        if (rawText) {
          const parsed = JSON.parse(rawText) as Record<string, unknown>;
          return {
            source: "gemini",
            flow: sanitizeAiGeneratedFlow(parsed, cleanedPrompt),
          };
        }
      }
    } catch {
      // Fall back to deterministic blueprint.
    }
  }

  return {
    source: "blueprint",
    flow: buildFallbackWhatsAppFlowFromPrompt(cleanedPrompt),
  };
}

export async function buildWhatsAppFlowDraftFromPrompt(
  prompt: string,
  context: { preferredStore?: string; storeName?: string } = {},
) {
  const connectedStores = [context.storeName || context.preferredStore].filter(Boolean) as string[];
  const generated = await buildWhatsAppFlowFromPrompt(prompt, { connectedStores });
  return {
    ...generated.flow,
    ecommerceStoreProvider: context.preferredStore || "",
    source: generated.source,
  };
}

export function nextFlowNodeAfter(
  nodes: WhatsAppFlowNodeDef[],
  edges: WhatsAppFlowEdgeDef[],
  currentId?: string,
  replyText?: string,
): WhatsAppFlowNodeDef | undefined {
  if (!currentId) return undefined;
  const outgoing = edges.filter((e) => e.from === currentId);
  if (outgoing.length > 0) {
    if (replyText && outgoing.length > 1) {
      const normalizedReply = replyText.trim().toLowerCase();
      const matchedEdge = outgoing.find((e) => {
        const kwList = String(e.matchKeywords || e.caseLabel || "")
          .split(",")
          .map((k) => k.trim().toLowerCase())
          .filter((k) => k && k !== "default" && k !== "else");
        return kwList.some((kw) => normalizedReply === kw || normalizedReply.includes(kw));
      });
      if (matchedEdge?.to) return nodes.find((n) => n.id === matchedEdge.to);

      const fallbackEdge = outgoing.find((e) => {
        const kw = String(e.matchKeywords || e.caseLabel || "").trim().toLowerCase();
        return kw === "default" || kw === "else" || kw === "*";
      });
      if (fallbackEdge?.to) return nodes.find((n) => n.id === fallbackEdge.to);
    }
    const firstTarget = outgoing[0]?.to;
    if (firstTarget) return nodes.find((n) => n.id === firstTarget);
  }
  const idx = nodes.findIndex((n) => n.id === currentId);
  return idx >= 0 && idx + 1 < nodes.length ? nodes[idx + 1] : undefined;
}

export function isFlowChoiceMessage(node: WhatsAppFlowNodeDef | undefined, buttonCount = 0): boolean {
  if (node?.type !== "message") return false;
  return (node.messageMode === "list" &&
    ((node.listSections || []).some((section) => section.rows?.length > 0) || Boolean(node.dynamicOptionsVar?.trim()))) ||
    (node.messageMode === "flow" && Boolean(node.metaFlowId?.trim())) ||
    buttonCount > 0 ||
    (node.buttons || []).length > 0;
}

export function findChoiceBeforeForm(
  nodes: WhatsAppFlowNodeDef[],
  edges: WhatsAppFlowEdgeDef[],
  formId: string,
  replyText: string,
): string | undefined {
  const normalized = replyText.trim().toLowerCase();
  if (!normalized) return undefined;
  for (const edge of edges.filter((candidate) => candidate.to === formId)) {
    const message = nodes.find((node) => node.id === edge.from);
    if (!message || !isFlowChoiceMessage(message)) continue;
    const options = [
      ...(message.buttons || []),
      ...(message.listSections || []).flatMap((section) =>
        (section.rows || []).flatMap((row) => [row.id, row.title])),
    ];
    if (options.some((option) => String(option).trim().toLowerCase() === normalized)) return message.id;
  }
  return undefined;
}

export async function simulateWhatsAppFlowStep(
  ownerId: string,
  flow: {
    name?: string;
    nodes?: WhatsAppFlowNodeDef[];
    edges?: WhatsAppFlowEdgeDef[];
  },
  input: {
    message?: string;
    messageText?: string;
    contactName?: string;
    contactPhone?: string;
    awaitingNodeId?: string;
    fastForwardDelay?: boolean;
    flowCtx?: Record<string, string>;
  },
): Promise<WhatsAppFlowSimResult> {
  const nodes = Array.isArray(flow.nodes) ? flow.nodes : [];
  const edges = Array.isArray(flow.edges) ? flow.edges : [];
  const content = (input.messageText || input.message || "HI").trim();
  const contactName = (input.contactName || "Alex Rivera").trim();
  const contactPhone = (input.contactPhone || "+919876543210").trim();
  const flowCtx: Record<string, string> = { ...(input.flowCtx || {}) };
  const traceSteps: WhatsAppFlowSimTraceStep[] = [];

  let currentNode = input.awaitingNodeId
    ? nodes.find((n) => n.id === input.awaitingNodeId)
    : nodes.find((n) => n.type === "trigger") || nodes[0];

  let validationRetryMsg = "";

  if (input.awaitingNodeId && currentNode) {
    if (currentNode.type === "message") {
      const formReply = currentNode.messageMode === "flow"
        ? extractWhatsAppFlowFormReply(content)
        : null;
      const choiceValue = formReply?.displayText || content;
      flowCtx[`choice_${currentNode.id}`] = choiceValue;
      const captureField = String(currentNode.captureField || "").trim().replace(/[^A-Za-z0-9_]/g, "");
      if (captureField) flowCtx[captureField] = choiceValue;
      if (formReply) {
        Object.assign(flowCtx, formReply.fields);
        if (formReply.rawDate) flowCtx.appointmentDateIso = formReply.rawDate;
      }
      flowCtx.selectedOption = choiceValue;
      traceSteps.push({
        nodeId: currentNode.id,
        nodeType: "message",
        title: currentNode.title,
        outcome: `Selected option: "${choiceValue}"`,
      });
      currentNode = nextFlowNodeAfter(nodes, edges, currentNode.id, choiceValue);
      if (currentNode?.type === "condition" && !isNonWaitingConditionNode(currentNode)) {
        flowCtx[`choice_${currentNode.id}`] = choiceValue;
        currentNode = nextFlowNodeAfter(nodes, edges, currentNode.id, choiceValue);
      }
    } else if (currentNode.type === "form") {
      const check = validateFormInput(currentNode, content);
      if (!check.valid) {
        const priorChoiceId = findChoiceBeforeForm(nodes, edges, currentNode.id, content);
        if (priorChoiceId) {
          flowCtx[`choice_${priorChoiceId}`] = content;
          flowCtx.selectedOption = content;
        } else {
          validationRetryMsg = check.errorMessage;
          traceSteps.push({
            nodeId: currentNode.id,
            nodeType: currentNode.type,
            title: currentNode.title,
            outcome: `Validation failed (${currentNode.validationType || "format"}): re-prompted customer`,
          });
        }
      } else {
        flowCtx[`form_${currentNode.id}`] = check.normalized;
        const captureVar = String(currentNode.captureField || "").trim().replace(/[^A-Za-z0-9_]/g, "");
        if (captureVar) flowCtx[captureVar] = check.normalized;
        const orderNum = check.normalized.match(/#?(\d{3,10})/)?.[1];
        if (orderNum) flowCtx.orderNumber = `#${orderNum}`;
        traceSteps.push({
          nodeId: currentNode.id,
          nodeType: currentNode.type,
          title: currentNode.title,
          outcome: captureVar
            ? `Saved validated reply into {{${captureVar}}} = "${check.normalized}"`
            : `Captured form reply: "${check.normalized}"`,
        });
        currentNode = nextFlowNodeAfter(nodes, edges, currentNode.id);
      }
    } else if (currentNode.type === "delay") {
      const targetBranch = input.fastForwardDelay ? "timeout" : content;
      traceSteps.push({
        nodeId: currentNode.id,
        nodeType: "delay",
        title: currentNode.title,
        outcome: input.fastForwardDelay
          ? "Fast-forwarded wait timer to follow-up step"
          : `Customer replied early ("${content}") during delay`,
      });
      currentNode = nextFlowNodeAfter(nodes, edges, currentNode.id, targetBranch);
    } else if (currentNode.type === "condition" && !isNonWaitingConditionNode(currentNode)) {
      flowCtx[`choice_${currentNode.id}`] = content;
      traceSteps.push({
        nodeId: currentNode.id,
        nodeType: currentNode.type,
        title: currentNode.title,
        outcome: `Evaluated reply branch for "${content}"`,
      });
      currentNode = nextFlowNodeAfter(nodes, edges, currentNode.id, content);
    }
  } else if (currentNode?.type === "trigger") {
    traceSteps.push({
      nodeId: currentNode.id,
      nodeType: currentNode.type,
      title: currentNode.title,
      outcome: `Started flow (${currentNode.title}) on "${content}"`,
    });
    currentNode = nextFlowNodeAfter(nodes, edges, currentNode.id);
  }

  const replySegments: string[] = [];
  const buttonOptions: Array<{ id: string; title: string }> = [];
  let media: { type: "image" | "document"; url: string } | null = null;
  let primaryMessageNode: WhatsAppFlowNodeDef | undefined;
  let awaitingNodeId = "";
  let awaitingNodeType = "";
  let awaitingNodeTitle = "";
  let awaitingDelayLabel = "";
  let switchToHuman = false;

  if (validationRetryMsg && currentNode?.type === "form") {
    replySegments.push(`⚠️ ${validationRetryMsg}`);
    awaitingNodeId = currentNode.id || "";
    awaitingNodeType = "form";
    awaitingNodeTitle = currentNode.title || "";
    currentNode = undefined;
  }

  for (let hop = 0; hop < 14 && currentNode; hop += 1) {
    const nodeText = `${currentNode.title || ""} ${currentNode.description || ""}`;
    const lowerNodeText = nodeText.toLowerCase();

    if (currentNode.type === "message") {
      if (!primaryMessageNode || (currentNode.messageMode && currentNode.messageMode !== "text") || (currentNode.buttons || []).length > 0) {
        primaryMessageNode = currentNode;
      }
      const msgText = applyWhatsAppFlowVariables(
        String(currentNode.description || currentNode.title || "").trim(),
        flowCtx,
        contactName,
        contactPhone,
        content,
      );

      const optionMatches = msgText.match(/^(?:[1-3]️⃣|[1-3][.)])\s+(.+)$/gm) || [];
      if (optionMatches.length >= 2 && buttonOptions.length === 0) {
        for (const line of optionMatches.slice(0, 3)) {
          const cleanOpt = line.replace(/^(?:[1-3]️⃣|[1-3][.)])\s+/, "").trim().slice(0, 20);
          if (cleanOpt) buttonOptions.push({ id: `opt_${buttonOptions.length + 1}`, title: cleanOpt });
        }
      }
      if (Array.isArray(currentNode.buttons) && currentNode.buttons.length > 0 && buttonOptions.length === 0) {
        currentNode.buttons.slice(0, 3).forEach((title, idx) => {
          const cleanTitle = String(title || "").trim().slice(0, 20);
          if (cleanTitle) buttonOptions.push({ id: `flow_${currentNode?.id || "step"}_${idx + 1}`, title: cleanTitle });
        });
      }
      if (currentNode.mediaType && currentNode.mediaUrl) {
        try {
          const parsedUrl = new URL(currentNode.mediaUrl);
          if (parsedUrl.protocol === "https:" || parsedUrl.protocol === "http:") {
            media = { type: currentNode.mediaType, url: parsedUrl.toString() };
          }
        } catch {
          // Ignore malformed preview media URLs.
        }
      }
      if (msgText) replySegments.push(msgText);
      traceSteps.push({
        nodeId: currentNode.id,
        nodeType: "message",
        title: currentNode.title,
        outcome:
          currentNode.messageMode === "list"
            ? `Queued Interactive List (${currentNode.listSections?.reduce((s, sec) => s + (sec.rows?.length || 0), 0) || 0} rows)`
            : currentNode.messageMode === "flow"
              ? `Queued Meta WhatsApp Flow (${currentNode.metaFlowCta || "Open Calendar"})`
            : currentNode.messageMode === "cta_url"
              ? `Queued CTA URL button (${currentNode.ctaLabel || "Open"})`
              : currentNode.messageMode === "template"
                ? `Queued WABA Template (${currentNode.templateName || "template"})`
                : buttonOptions.length > 0
                  ? `Queued message with ${buttonOptions.length} button(s)`
                  : "Queued WhatsApp message",
      });

      const upcoming = nextFlowNodeAfter(nodes, edges, currentNode.id);
      if (isFlowChoiceMessage(currentNode, buttonOptions.length) &&
        !(upcoming?.type === "condition" && !isNonWaitingConditionNode(upcoming))) {
        awaitingNodeId = currentNode.id || "";
        awaitingNodeType = "message";
        awaitingNodeTitle = currentNode.title || "";
        traceSteps.push({
          nodeId: currentNode.id,
          nodeType: "message",
          title: currentNode.title,
          outcome: "Waiting for customer to select an option",
        });
        break;
      }
      const waitsForCustomer =
        upcoming?.type === "form" ||
        upcoming?.type === "delay" ||
        (upcoming?.type === "condition" && !isNonWaitingConditionNode(upcoming));
      if (upcoming && waitsForCustomer) {
        awaitingNodeId = upcoming.id || "";
        awaitingNodeType = upcoming.type;
        awaitingNodeTitle = upcoming.title || "";
        if (upcoming.type === "delay") {
          const delayInfo = computeDelayMs(upcoming);
          awaitingDelayLabel = delayInfo.label;
          traceSteps.push({
            nodeId: upcoming.id,
            nodeType: "delay",
            title: upcoming.title,
            outcome: `Scheduled wait timer (${delayInfo.label}) — click Fast-Forward Delay to preview follow-up`,
          });
        } else {
          traceSteps.push({
            nodeId: upcoming.id,
            nodeType: upcoming.type,
            title: upcoming.title,
            outcome: "Waiting for customer reply before advancing",
          });
        }
        break;
      }
      currentNode = upcoming;
    } else if (currentNode.type === "delay") {
      const delayInfo = computeDelayMs(currentNode);
      awaitingNodeId = currentNode.id || "";
      awaitingNodeType = "delay";
      awaitingNodeTitle = currentNode.title || "";
      awaitingDelayLabel = delayInfo.label;
      traceSteps.push({
        nodeId: currentNode.id,
        nodeType: "delay",
        title: currentNode.title,
        outcome: `Scheduled wait timer (${delayInfo.label}) — use Fast-Forward Delay in simulator`,
      });
      break;
    } else if (currentNode.type === "api_request" || (currentNode.type === "action" && currentNode.actionKind === "api_request")) {
      const hasUrl = Boolean(String(currentNode.webhookUrl || "").trim().startsWith("https://"));
      flowCtx._lastApiOk = "true";
      flowCtx._lastApiStatus = "200";
      if (Array.isArray(currentNode.responseMappings)) {
        for (const mapping of currentNode.responseMappings) {
          const v = String(mapping?.variableName || "").trim();
          if (v && !flowCtx[v]) flowCtx[v] = `sample_${v}`;
        }
      }
      traceSteps.push({
        nodeId: currentNode.id,
        nodeType: currentNode.type,
        title: currentNode.title,
        outcome: hasUrl
          ? `[Dry Run] Simulated ${currentNode.apiMethod || "POST"} ${currentNode.webhookUrl} -> 200 OK`
          : "Simulated API call -> 200 OK (add https:// endpoint to test live)",
        usedSampleData: true,
      });
      currentNode = nextFlowNodeAfter(nodes, edges, currentNode.id);
    } else if (currentNode.type === "form") {
      replySegments.push(
        `📝 ${currentNode.title || "Quick Details"}:\n${currentNode.description || "Please reply with your details to proceed."}`,
      );
      awaitingNodeId = currentNode.id || "";
      awaitingNodeType = "form";
      awaitingNodeTitle = currentNode.title || "";
      traceSteps.push({
        nodeId: currentNode.id,
        nodeType: "form",
        title: currentNode.title,
        outcome: `Prompted customer${currentNode.captureField ? ` (saves {{${currentNode.captureField}}})` : ""}`,
      });
      break;
    } else if (currentNode.type === "condition") {
      const mode = currentNode.conditionMode || "reply";
      if (isNonWaitingConditionNode(currentNode)) {
        const fieldValue = String(
          mode === "case_status"
            ? flowCtx.caseStatus || ""
            : mode === "case_priority"
              ? flowCtx.casePriority || ""
              : mode === "order_status"
                ? flowCtx.fulfillmentStatus || flowCtx.orderStatus || ""
                : mode === "api_status"
                  ? (flowCtx._lastApiOk === "true" ? "success" : "error")
                  : mode === "variable" && currentNode.compareVariable
                    ? flowCtx[currentNode.compareVariable] || ""
                    : flowCtx.contactTag || "",
        )
          .toLowerCase()
          .replace(/_/g, " ")
          .trim();
        const outgoing = edges.filter((edge) => edge.from === currentNode?.id);
        const matchedEdge = fieldValue
          ? outgoing.find((edge) => {
            const values = String(edge.matchKeywords || edge.caseLabel || "")
              .split(",")
              .map((v) => v.toLowerCase().replace(/_/g, " ").trim())
              .filter((v) => v && v !== "default" && v !== "else");
            return values.some((v) => fieldValue === v || fieldValue.includes(v));
          })
          : undefined;
        const fallbackEdge = outgoing.find((edge) => {
          const v = String(edge.matchKeywords || edge.caseLabel || "").toLowerCase().trim();
          return v === "default" || v === "else" || v === "*";
        });
        const targetId = matchedEdge?.to || fallbackEdge?.to;
        const nextNode = targetId ? nodes.find((node) => node.id === targetId) : undefined;
        traceSteps.push({
          nodeId: currentNode.id,
          nodeType: "condition",
          title: currentNode.title,
          outcome: nextNode
            ? `Evaluated ${mode} ("${fieldValue || "empty"}") -> "${nextNode.title}"`
            : `No matching branch for ${mode}="${fieldValue || "empty"}"`,
        });
        currentNode = nextNode;
        if (!currentNode) {
          replySegments.push(`No matching branch found for ${mode} (${fieldValue || "unset"}).`);
          break;
        }
        continue;
      }
      awaitingNodeId = currentNode.id || "";
      awaitingNodeType = "condition";
      awaitingNodeTitle = currentNode.title || "";
      traceSteps.push({
        nodeId: currentNode.id,
        nodeType: "condition",
        title: currentNode.title,
        outcome: "Paused for customer reply to evaluate branch",
      });
      break;
    } else if (currentNode.type === "action") {
      const actionKind = currentNode.actionKind;
      if (
        actionKind === "ecommerce_catalog" ||
        (!actionKind && (lowerNodeText.includes("catalog") || lowerNodeText.includes("top products")))
      ) {
        const provider = currentNode.ecommerceProvider && currentNode.ecommerceProvider !== "auto"
          ? currentNode.ecommerceProvider
          : undefined;
        const catalog = await fetchEcommerceCatalog(ownerId, {
          provider,
          query: currentNode.ecommerceQuery,
          limit: currentNode.ecommerceLimit || 4,
        }).catch(() => ({ provider: null, storeName: "", products: [] }));

        if (catalog.products.length > 0) {
          flowCtx.storeName = catalog.storeName || flowCtx.storeName || "Your Store";
          flowCtx.productName = catalog.products[0].title;
          flowCtx.productPrice = `${catalog.products[0].currency} ${catalog.products[0].price}`;
          flowCtx.productUrl = catalog.products[0].url;
          const lines = catalog.products.map(
            (p, i) => `${i + 1}. *${p.title}* — ${p.currency} ${p.price}\n${p.url}`,
          );
          replySegments.push(`🛍️ *${flowCtx.storeName} Catalog*\n\n${lines.join("\n\n")}`);
          traceSteps.push({
            nodeId: currentNode.id,
            nodeType: "action",
            title: currentNode.title,
            outcome: `Loaded ${catalog.products.length} live product(s) from ${catalog.provider}`,
          });
        } else {
          flowCtx.storeName = flowCtx.storeName || "Demo Store (Preview)";
          flowCtx.productName = "Signature Essential Tee";
          flowCtx.productPrice = "INR 1299";
          flowCtx.productUrl = "https://store.example.com/products/essential-tee";
          replySegments.push(
            `🛍️ *${flowCtx.storeName}*\n1. *Signature Essential Tee* — INR 1299\n2. *Aero Knit Sneakers* — INR 3499\n_(Connect Shopify/WooCommerce/Custom Store in the E-Commerce Hub to stream live items.)_`,
          );
          traceSteps.push({
            nodeId: currentNode.id,
            nodeType: "action",
            title: currentNode.title,
            outcome: "Rendered sample storefront catalog (no live store connected)",
            usedSampleData: true,
          });
        }
      } else if (
        actionKind === "ecommerce_order_lookup" ||
        (!actionKind && lowerNodeText.includes("order") && lowerNodeText.includes("lookup"))
      ) {
        const requestedOrder = content.match(/#?([A-Za-z0-9-]{3,16})/)?.[1] || flowCtx.orderNumber;
        const provider = currentNode.ecommerceProvider && currentNode.ecommerceProvider !== "auto"
          ? currentNode.ecommerceProvider
          : undefined;
        const found = await lookupEcommerceOrder(ownerId, {
          provider,
          orderNumber: requestedOrder,
          customerPhone: contactPhone,
        }).catch(() => ({ provider: null, storeName: "", order: null }));

        if (found.order) {
          flowCtx.storeName = found.storeName;
          flowCtx.orderNumber = found.order.orderNumber;
          flowCtx.orderStatus = found.order.financialStatus;
          flowCtx.fulfillmentStatus = found.order.fulfillmentStatus;
          flowCtx.orderTotal = `${found.order.currency} ${found.order.total}`;
          flowCtx.trackingNumber = found.order.trackingNumber || "";
          flowCtx.trackingUrl = found.order.trackingUrl || "";
          flowCtx.itemsSummary = found.order.itemsSummary || "";
          replySegments.push(
            `📦 *Order ${found.order.orderNumber}* (${found.storeName})\nPayment: ${found.order.financialStatus} · Fulfillment: *${found.order.fulfillmentStatus}*\nTotal: ${flowCtx.orderTotal}${found.order.trackingUrl ? `\nTrack: ${found.order.trackingUrl}` : ""}`,
          );
          traceSteps.push({
            nodeId: currentNode.id,
            nodeType: "action",
            title: currentNode.title,
            outcome: `Fetched live order ${found.order.orderNumber} from ${found.provider}`,
          });
        } else {
          const sampleNum = requestedOrder ? `#${requestedOrder.replace(/^#/, "")}` : "#1042";
          flowCtx.orderNumber = sampleNum;
          flowCtx.orderStatus = "PAID";
          flowCtx.fulfillmentStatus = "FULFILLED";
          flowCtx.orderTotal = "INR 1499";
          flowCtx.trackingNumber = "AWB99182736";
          flowCtx.trackingUrl = `https://track.example.com/${sampleNum.replace(/^#/, "")}`;
          replySegments.push(
            `📦 *Sample Order ${sampleNum}*\nPayment: PAID · Fulfillment: *FULFILLED*\nTracking: ${flowCtx.trackingUrl}\n_(Sample preview data — connect your store for real orders.)_`,
          );
          traceSteps.push({
            nodeId: currentNode.id,
            nodeType: "action",
            title: currentNode.title,
            outcome: `Simulated order lookup for ${sampleNum} using sample data`,
            usedSampleData: true,
          });
        }
      } else if (actionKind === "appointment_reminder") {
        const hours = Number(currentNode.reminderHoursBefore ?? 4);
        traceSteps.push({
          nodeId: currentNode.id,
          nodeType: "action",
          title: currentNode.title,
          outcome: `Scheduled WhatsApp reminder ${hours}h before appointment (${currentNode.templateName || "text"})`,
        });
      } else if (actionKind === "ecommerce_cart_recovery") {
        flowCtx.storeName = flowCtx.storeName || "Your Store";
        flowCtx.itemsSummary = flowCtx.itemsSummary || "2 items in bag";
        flowCtx.couponCode = currentNode.ecommerceDiscountCode || flowCtx.couponCode || "SAVE10";
        flowCtx.cartUrl = flowCtx.cartUrl || "https://store.example.com/checkout/recover";
        traceSteps.push({
          nodeId: currentNode.id,
          nodeType: "action",
          title: currentNode.title,
          outcome: `Prepared cart recovery context with coupon ${flowCtx.couponCode}`,
        });
      } else if (actionKind === "ecommerce_cod_confirm") {
        flowCtx.contactTag = currentNode.crmTag || "cod_verified";
        flowCtx.fulfillmentStatus = "CONFIRMED";
        replySegments.push(
          `✅ Order *${flowCtx.orderNumber || "#1042"}* Cash-on-Delivery has been confirmed for dispatch!`,
        );
        traceSteps.push({
          nodeId: currentNode.id,
          nodeType: "action",
          title: currentNode.title,
          outcome: `Confirmed COD dispatch and tagged contact (${flowCtx.contactTag})`,
        });
      } else if (actionKind === "razorpay" || lowerNodeText.includes("razorpay") || lowerNodeText.includes("payment")) {
        const amount = Number(currentNode.paymentAmount) || 999;
        const currency = currentNode.paymentCurrency || "INR";
        flowCtx.paymentLink = `https://rzp.io/i/sim_${amount}`;
        replySegments.push(`💳 [Dry Run] Razorpay Payment Link (${currency} ${amount}):\n${flowCtx.paymentLink}`);
        traceSteps.push({
          nodeId: currentNode.id,
          nodeType: "action",
          title: currentNode.title,
          outcome: `Simulated Razorpay link (${currency} ${amount})`,
        });
      } else if (actionKind === "calendar" || lowerNodeText.includes("calendar") || lowerNodeText.includes("calendly")) {
        flowCtx.calendlyLink = "https://cal.example.com/demo-slot";
        replySegments.push(`📅 [Dry Run] Booking link:\n${flowCtx.calendlyLink}`);
        traceSteps.push({
          nodeId: currentNode.id,
          nodeType: "action",
          title: currentNode.title,
          outcome: "Simulated calendar booking link",
        });
      } else if (actionKind === "tag_contact") {
        flowCtx.contactTag = currentNode.tagValue || currentNode.crmTag || flow.name || "tagged";
        traceSteps.push({
          nodeId: currentNode.id,
          nodeType: "action",
          title: currentNode.title,
          outcome: `Tagged contact "${flowCtx.contactTag}"`,
        });
      } else if (currentNode.caseAction || actionKind === "support_case" || lowerNodeText.includes("support case") || lowerNodeText.includes("ticket")) {
        flowCtx.caseNumber = flowCtx.caseNumber || "CASE-1042";
        flowCtx.caseStatus = currentNode.caseStatus || "open";
        flowCtx.casePriority = currentNode.casePriority || "medium";
        replySegments.push(`🎫 [Dry Run] Support Case *${flowCtx.caseNumber}* (${flowCtx.caseStatus} · ${flowCtx.casePriority})`);
        traceSteps.push({
          nodeId: currentNode.id,
          nodeType: "action",
          title: currentNode.title,
          outcome: `Simulated support case (${currentNode.caseAction || "create"})`,
        });
      } else if (actionKind === "handover" || lowerNodeText.includes("handover") || lowerNodeText.includes("human")) {
        switchToHuman = true;
        replySegments.push("👤 [Dry Run] Conversation transferred to a human specialist in Live Chat.");
        traceSteps.push({
          nodeId: currentNode.id,
          nodeType: "action",
          title: currentNode.title,
          outcome: "Switched conversation mode to human handover",
        });
      } else {
        traceSteps.push({
          nodeId: currentNode.id,
          nodeType: "action",
          title: currentNode.title,
          outcome: `Executed action (${actionKind || "integration"}) in dry-run mode`,
        });
      }

      currentNode = nextFlowNodeAfter(nodes, edges, currentNode.id);
    } else {
      currentNode = nextFlowNodeAfter(nodes, edges, currentNode.id);
    }
  }

  const combined = replySegments.join("\n\n").trim() ||
    (awaitingDelayLabel
      ? `⏳ Flow paused on "${awaitingNodeTitle || "Wait"}" (${awaitingDelayLabel}). Click Fast-Forward Delay to preview the follow-up message.`
      : `Thank you for messaging ${flow.name || "our team"}! How can we assist you today?`);

  const finalBodyText = applyWhatsAppFlowVariables(combined, flowCtx, contactName, contactPhone, content);
  const interactiveBuilt = buildWhatsAppSendOptionsForMessage({
    bodyText: finalBodyText,
    primaryMessageNode,
    buttonOptions,
    flowCtx,
    contactName,
    contactPhone,
    inboundText: content,
  });

  const enrichedSteps = traceSteps.map((step) => ({
    ...step,
    detail: step.detail || step.outcome,
    mode:
      step.mode ||
      (step.usedSampleData
        ? ("simulated" as const)
        : step.outcome.toLowerCase().includes("live")
          ? ("live_store" as const)
          : step.outcome.includes("[Dry Run]")
            ? ("simulated" as const)
            : ("logic" as const)),
  }));

  return {
    replySegments,
    replyText: finalBodyText,
    buttons: buttonOptions,
    listButtonText: interactiveBuilt.listButtonText,
    listSections: interactiveBuilt.listSections,
    ctaButton: interactiveBuilt.ctaButton,
    templatePreview: interactiveBuilt.templatePreview,
    awaitingDelayLabel: awaitingDelayLabel || undefined,
    media,
    awaitingNodeId,
    awaitingNodeType,
    awaitingNodeTitle,
    flowCtx,
    switchToHuman,
    traceSteps: enrichedSteps,
    completed: !awaitingNodeId,
  };
}
