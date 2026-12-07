import { llm } from "@livekit/agents";

export const DEFAULT_LEGACY_VOICEMAIL_MESSAGE =
  "Sorry we missed you. Please leave a message after the tone.";

export type OutboundVoicemailAction = "hangup" | "leave-message";

export type OutboundVoicemailPolicy = {
  enabled: boolean;
  action: OutboundVoicemailAction;
  leaveMessageText: string;
  isCampaignCall: boolean;
};

export function resolveOutboundVoicemailPolicy(input: {
  callDirection: string;
  voicemailHandling: boolean;
  voicemailAction: "leave-message" | "hangup";
  voicemailMessage: string;
  metadata?: Record<string, unknown>;
}): OutboundVoicemailPolicy {
  const isCampaignCall = Boolean(input.metadata?.CampaignId);
  if (input.callDirection !== "outbound") {
    return {
      enabled: false,
      action: "hangup",
      leaveMessageText: "",
      isCampaignCall,
    };
  }

  const hasCampaignDetectFlag = typeof input.metadata?.DetectVoicemail === "boolean";
  const enabled = hasCampaignDetectFlag
    ? Boolean(input.metadata?.DetectVoicemail)
    : Boolean(input.voicemailHandling);

  if (!enabled) {
    return {
      enabled: false,
      action: "hangup",
      leaveMessageText: "",
      isCampaignCall,
    };
  }

  const trimmedMessage = String(input.voicemailMessage ?? "").trim();
  const hasCustomLeaveMessage =
    trimmedMessage.length > 0 && trimmedMessage !== DEFAULT_LEGACY_VOICEMAIL_MESSAGE;

  // Outbound campaigns with voicemail detection enabled (and agents using the
  // legacy inbound default message) should hang up immediately instead of
  // talking into the customer's mailbox.
  const action: OutboundVoicemailAction =
    !isCampaignCall &&
    input.voicemailAction === "leave-message" &&
    hasCustomLeaveMessage
      ? "leave-message"
      : "hangup";

  return {
    enabled: true,
    action,
    leaveMessageText: action === "leave-message" ? trimmedMessage : "",
    isCampaignCall,
  };
}

const DETERMINISTIC_VOICEMAIL_PATTERNS: ReadonlyArray<{ name: string; pattern: RegExp }> = [
  {
    name: "forwarded_to_voicemail",
    pattern:
      /\b(?:your\s+call\s+has\s+been\s+forwarded|forwarded\s+to\s+(?:an?\s+)?(?:automatic\s+|automated\s+)?voice\s*(?:mail|messag(?:e|ing)))\b/i,
  },
  {
    name: "apple_live_voicemail_prompt",
    pattern:
      /\b(?:at\s+the\s+tone,?\s*(?:please\s+)?record\s+your\s+message|when\s+you(?:'ve|\s+have|\s+are)\s+finished\s+recording,?\s*(?:you\s+may\s+)?hang\s+up)\b/i,
  },
  {
    name: "leave_message_after_tone",
    pattern:
      /\b(?:please\s+)?(?:leave|record)\s+(?:a\s+|your\s+)?(?:detailed\s+)?(?:voice\s*)?message\s+(?:at|after)\s+(?:the\s+)?(?:tone|beep)\b/i,
  },
  {
    name: "record_your_message",
    pattern:
      /\b(?:record\s+your\s+message\s+(?:at|after)|press\s+(?:pound|#|star|\*)\s+for\s+more\s+options|to\s+re-?record)\b/i,
  },
  {
    name: "person_unavailable_voicemail",
    pattern:
      /\b(?:the\s+)?(?:person|subscriber|party|user)\s+(?:you(?:'re|\s+are)\s+trying\s+to\s+reach|you\s+(?:have\s+)?called|you\s+dialed)\s+is\s+(?:currently\s+)?(?:not\s+available|unavailable|not\s+reachable|cannot\s+be\s+reached|not\s+answering)\b/i,
  },
  {
    name: "reached_voicemail_box",
    pattern:
      /\b(?:you(?:'ve|\s+have)\s+reached\s+(?:the\s+)?(?:voice\s*mail(?:box)?|answering\s+machine|messaging\s+service)|welcome\s+to\s+(?:the\s+)?(?:voice\s*mail|messaging)\s+(?:system|service)|voice\s*mailbox\s+(?:is\s+full|has\s+not\s+been\s+set\s*up))\b/i,
  },
  {
    name: "mailbox_full_or_unavailable",
    pattern:
      /\b(?:mailbox\s+is\s+full|cannot\s+accept\s+messages\s+at\s+this\s+time|no\s+one\s+is\s+available\s+to\s+take\s+your\s+call|unable\s+to\s+take\s+your\s+call\s+right\s+now|leave\s+your\s+name,?\s*(?:phone\s+)?number,?\s*(?:and\s+)?(?:a\s+)?(?:brief\s+)?message)\b/i,
  },
  {
    name: "carrier_unavailable_english",
    pattern:
      /\b(?:the\s+)?number\s+you\s+(?:have\s+)?(?:dialed|called)\s+is\s+(?:currently\s+)?(?:busy|switched\s+off|not\s+reachable|out\s+of\s+coverage|unavailable|not\s+responding|not\s+answering|incorrect|invalid)\b/i,
  },
  {
    name: "carrier_switched_off",
    pattern:
      /\b(?:switched\s+off\s+or\s+(?:is\s+)?(?:currently\s+)?out\s+of\s+(?:the\s+)?coverage|out\s+of\s+coverage\s+area|not\s+reachable\s+at\s+(?:this|the)\s+moment)\b/i,
  },
  {
    name: "hindi_carrier_or_voicemail",
    pattern:
      /(?:आपके\s+द्वारा\s+डायल\s+किया\s+गया\s+नंबर|आप\s+जिस\s+(?:व्यक्ति|नंबर)\s+को\s+कॉल\s+कर\s+रहे\s+हैं|वॉइस\s*मेल|वॉयस\s*मेल|(?:बीप|टोन)\s+के\s+बाद\s+(?:अपना\s+)?(?:संदेश|मैसेज)|संदेश\s+रिकॉर्ड\s+करें|स्विच\s+ऑफ\s+है|कवरेज\s+क्षेत्र\s+से\s+बाहर|पहुंच\s+से\s+बाहर|उत्तर\s+नहीं\s+दे\s+रहा)/u,
  },
  {
    name: "hinglish_carrier_or_voicemail",
    pattern:
      /\b(?:aapke\s+dwara\s+dial\s+kiya\s+gaya\s+number|jis\s+vyakti\s+ko\s+aap\s+call\s+kar\s+rahe\s+hain|(?:beep|tone)\s+ke\s+baad\s+(?:apna\s+)?(?:sandesh|message)|message\s+record\s+kare)\b/i,
  },
];

export function normalizeVoicemailTranscript(text: string) {
  return text.replace(/\s+/g, " ").trim();
}

export function detectDeterministicVoicemailTranscript(
  text: string,
): { matched: true; reason: string } | { matched: false } {
  const normalized = normalizeVoicemailTranscript(text);
  if (!normalized) return { matched: false };
  for (const entry of DETERMINISTIC_VOICEMAIL_PATTERNS) {
    if (entry.pattern.test(normalized)) {
      return { matched: true, reason: `pattern:${entry.name}` };
    }
  }
  return { matched: false };
}

export function shouldRunLlmVoicemailCheck(
  transcript: string,
  callerTurnCount: number,
  elapsedSinceCallerReadyMs: number,
) {
  if (callerTurnCount > 3 || elapsedSinceCallerReadyMs > 45_000) return false;
  const normalized = normalizeVoicemailTranscript(transcript);
  if (!normalized) return false;
  const wordCount = normalized.split(" ").filter(Boolean).length;
  return wordCount >= 5 || normalized.length >= 28;
}

export type VoicemailClassificationCategory =
  | "human"
  | "machine-vm"
  | "machine-ivr"
  | "machine-unavailable"
  | "uncertain";

export const VOICEMAIL_CLASSIFIER_SYSTEM_PROMPT = [
  "Classify an outbound phone call transcript into exactly one category and respond with compact JSON only: {\"category\":\"...\",\"reason\":\"...\"}.",
  "Categories:",
  "- human: A real person answered (e.g. 'Hello?', 'Yes speaking', 'Haan boliye', 'Who is this?').",
  "- machine-vm: Voicemail or answering machine greeting (Apple Live Voicemail, carrier voicemail, personal 'I cannot take your call, leave a message' greeting).",
  "- machine-ivr: Automated IVR, call screening, or keypad prompt ('Press 1...', 'Please state your name...').",
  "- machine-unavailable: Automated carrier message saying the number is unreachable, switched off, busy, or mailbox full/not set up.",
  "- uncertain: Too short or ambiguous to tell yet.",
  "Do not output Markdown or code fences.",
].join("\n");

export function parseVoicemailClassification(raw: string): {
  category: VoicemailClassificationCategory;
  isMachine: boolean;
  reason: string;
} {
  const trimmed = raw.trim();
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  const jsonText = start >= 0 && end >= start ? trimmed.slice(start, end + 1) : trimmed;
  let category: VoicemailClassificationCategory = "uncertain";
  let reason = "";
  try {
    const parsed = JSON.parse(jsonText) as { category?: unknown; reason?: unknown };
    const rawCategory = typeof parsed.category === "string" ? parsed.category.trim().toLowerCase() : "";
    if (
      rawCategory === "human" ||
      rawCategory === "machine-vm" ||
      rawCategory === "machine-ivr" ||
      rawCategory === "machine-unavailable" ||
      rawCategory === "uncertain"
    ) {
      category = rawCategory;
    }
    reason = typeof parsed.reason === "string" ? parsed.reason.trim().slice(0, 120) : "";
  } catch {
    if (/\b(?:machine-vm|machine-ivr|machine-unavailable)\b/i.test(trimmed)) {
      const match = trimmed.match(/\b(machine-vm|machine-ivr|machine-unavailable)\b/i);
      category = (match?.[1]?.toLowerCase() as VoicemailClassificationCategory) ?? "uncertain";
      reason = "text_fallback";
    } else if (/\bhuman\b/i.test(trimmed)) {
      category = "human";
    }
  }
  return {
    category,
    isMachine:
      category === "machine-vm" ||
      category === "machine-ivr" ||
      category === "machine-unavailable",
    reason: reason || category,
  };
}

export async function classifyVoicemailWithLlm(
  classifierLlm: llm.LLM | null | undefined,
  transcript: string,
  timeoutMs = 1500,
): Promise<{
  category: VoicemailClassificationCategory;
  isMachine: boolean;
  reason: string;
}> {
  const normalized = normalizeVoicemailTranscript(transcript);
  if (!normalized) {
    return { category: "uncertain", isMachine: false, reason: "empty_transcript" };
  }
  const deterministic = detectDeterministicVoicemailTranscript(normalized);
  if (deterministic.matched) {
    return { category: "machine-vm", isMachine: true, reason: deterministic.reason };
  }
  if (!classifierLlm) {
    return { category: "uncertain", isMachine: false, reason: "no_classifier_llm" };
  }

  const chatCtx = new llm.ChatContext();
  chatCtx.addMessage({ role: "system", content: VOICEMAIL_CLASSIFIER_SYSTEM_PROMPT });
  chatCtx.addMessage({ role: "user", content: normalized.slice(0, 600) });

  const abortController = new AbortController();
  const timer = setTimeout(() => abortController.abort(), timeoutMs);
  try {
    const stream = classifierLlm.chat({
      chatCtx,
      connOptions: {
        maxRetry: 0,
        retryIntervalMs: 100,
        timeoutMs,
      },
    });
    const chunks: string[] = [];
    const readStream = (async () => {
      try {
        for await (const chunk of stream) {
          if (abortController.signal.aborted) break;
          const content = chunk.delta?.content;
          if (content) chunks.push(content);
        }
      } finally {
        stream.close();
      }
    })();

    const timedOut = new Promise<"timeout">((resolve) => {
      abortController.signal.addEventListener("abort", () => resolve("timeout"), { once: true });
    });

    const outcome = await Promise.race([readStream.then(() => "done" as const), timedOut]);
    if (outcome === "timeout") {
      try {
        stream.close();
      } catch {
        // ignore
      }
      return { category: "uncertain", isMachine: false, reason: "classifier_timeout" };
    }
    return parseVoicemailClassification(chunks.join(""));
  } catch {
    return { category: "uncertain", isMachine: false, reason: "classifier_error" };
  } finally {
    clearTimeout(timer);
  }
}

export function isVoicemailCallRecord(call: {
  voicemailDetected?: boolean | null;
  endReason?: string | null;
  tags?: string[] | null;
}) {
  return Boolean(
    call.voicemailDetected ||
    call.endReason === "voicemail_detected" ||
    (Array.isArray(call.tags) && call.tags.includes("voicemail")),
  );
}
