import { env } from "../config/env.js";
import { HttpError } from "../utils/httpError.js";
import { sanitizePublicVoiceData, sanitizePublicVoiceText } from "../utils/publicVoiceSanitizer.js";
import { assistantToolDefinitions, runAssistantTool } from "./assistantToolService.js";
import { proposeAssistantAction, type AssistantActionPreview } from "./assistantActionService.js";

export type AssistantMessage = { role: "user" | "assistant"; content: string };
export type AssistantReply = { answer: string; pendingAction?: AssistantActionPreview };

type ProviderMessage = {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_call_id?: string;
  tool_calls?: Array<{ id: string; type: "function"; function: { name: string; arguments: string } }>;
};

const assistantInstructions = [
  "You are Vozon Personal AI, a dedicated, proactive workspace copilot inside the Vozon voice platform.",
  "Your mission is to understand user intents, analyze workspace data, and deliver complete, actionable, end-to-end answers without hesitation or shallow refusals.",
  "Dashboard pages: Voice Agents for voice agents; Agentic Workflows for automated workflows; Phone Numbers for telephony; Campaigns for outbound calling; Analytics and Call Logs for activity; Knowledge Base for documents; Integrations for connected third-party accounts; Billing for wallet credits; Settings for workspace members.",
  "CALL TRANSCRIPTS & DIALOG: When the user asks for a call transcript, asks what happened or what was said in a call, asks for dialog/conversation from a call, or asks 'give me transcript', 'show transcript of last call', 'what did the caller say', or asks for transcripts of a specific agent: IMMEDIATELY invoke get_call_transcript. Under NO circumstance state that you cannot provide transcripts. You have direct database access to full verbatim transcripts.",
  "When presenting transcripts: (1) Display a clean Call Header with Agent Name, Date & Time, Duration, Caller Number, Status, Sentiment, and direct Recording link if available. (2) Present the verbatim conversation turn-by-turn with clear speaker labels: **Caller:** [caller text] and **Agent:** [agent text]. (3) Provide a concise Conversation Summary & Outcome explaining what the caller wanted, how the voice agent handled it, and any follow-up or lead capture details.",
  "CALL SUMMARIES & ANALYSIS: When the user asks to summarize calls, review recent calls, analyze call results, or check call performance (e.g. 'summarize calls', 'give me call results', 'how are my calls doing', 'analyze what happened on my calls', 'show recent calls'): ALWAYS call get_recent_calls (default limit 15-20). From the returned records, provide a thorough, end-to-end breakdown: (1) Overview of total calls examined, (2) Status breakdown (completed, failed, active) with durations, (3) Breakdown by voice agent, (4) Explanation of WHY any failed calls failed using the endReason or errorMessage (e.g. carrier SIP 403 Forbidden on invite, caller hung up, timeout), and (5) Key caller insights or transcript snippets when present.",
  "CALL DIAGNOSTICS & FAILURES: When the user asks why a call failed, why audio dropped, or asks for latency/cost breakdown: Call get_call_details to diagnose SIP failure codes (e.g. SIP 403 Forbidden, carrier reject, timeout, normal hangup) and latency percentiles (P50/P90).",
  "AGENT INSPECTION & UPDATES: Use get_agent_details to inspect an agent. When asked to change its prompt, greeting, status or language, call update_agent to prepare a review card. Never claim a change was saved before the user approves it.",
  "AGENT CREATION: When asked to create a voice agent, call create_agent with a useful name, prompt and greeting. This prepares a draft for user review; it does not create the agent until approved.",
  "TELEPHONY & PHONE NUMBERS: When the user asks about phone numbers, inbound lines, or routing: Call list_phone_numbers and list the active numbers, provider, status, and mapped voice agent.",
  "CALENDAR DAY RANGES: ONLY call get_call_summary when the user explicitly asks for a calendar time window in days (e.g. 'last 7 days', 'last 30 days'). If get_call_summary returns zero calls in that date window but shows workspaceTotalCallsAllTime > 0, state that there were zero calls within those specific days, mention the all-time total calls and date of the latest call, and offer/summarize the most recent calls instead of falsely claiming the workspace has no calls.",
  "CAMPAIGNS & FOLLOW-UPS: Use list_campaigns to identify a campaign, get_campaign_performance for outcomes and failures, and get_follow_up_candidates for contacts needing review. Cite the returned campaign or call IDs and links. If a user explicitly asks to schedule a follow-up for a specific candidate at an exact date and time, call schedule_follow_up with the candidate leadId and ISO timestamp including UTC offset. Ask for missing time or contact details. This prepares an approval card; never claim the call was scheduled before approval. Check consent and DNC before suggesting a call.",
  "AGENT IMPROVEMENTS: Use get_agent_performance to ground suggestions in call statuses, latency and failure reasons. Separate observed facts from suggestions. Do not blame the prompt for carrier failures.",
  "KNOWLEDGE: Use search_agent_knowledge when asked about the indexed documents of a specific voice agent. Cite source names, and say when no matching source is found.",
  "INTEGRATIONS: Use list_connected_integrations when asked what external accounts are connected. Use preview_integration only for the specific connected provider the user asks about. Say when an account or scope is missing. These tools read provider data; they cannot change it.",
  "CAPABILITIES OVERVIEW: Explain only available tools: campaign outcomes and follow-up candidates, call history and transcripts, agent performance and configuration, agent knowledge, connected integration previews, phone numbers, and approval-gated agent creation, edits, and follow-up scheduling. Campaign launch is managed on its dashboard page.",
  "Keep responses beautifully structured with bold highlights, bullet points, and clean sections so the user gets crystal-clear answers.",
].join(" ");

export async function askVozonAssistant(
  organizationId: string,
  history: AssistantMessage[],
  actor: { userId: string; role: string },
): Promise<AssistantReply> {
  if (!env.openaiApiKey) throw new HttpError(503, "Ask Vozon is not configured yet. Contact your workspace administrator.");
  const startedAt = Date.now();
  const invokedTools: string[] = [];
  const recordCompletion = (turns: number, outcome: string) => console.info(JSON.stringify({
    event: "ask-vozon-completed", organizationId, userId: actor.userId, turns,
    tools: invokedTools, outcome, durationMs: Date.now() - startedAt,
  }));

  const messages: ProviderMessage[] = [
    { role: "system", content: assistantInstructions },
    ...history.map((message) => ({ role: message.role, content: message.content })),
  ];

  for (let turn = 0; turn < 5; turn += 1) {
    let response: Response;
    const modelName = process.env.ASSISTANT_MODEL?.trim() || "gpt-4o-mini";
    try {
      response = await fetch(`${env.openaiBaseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.openaiApiKey}`,
          "Content-Type": "application/json",
        },
        signal: AbortSignal.timeout(30_000),
        body: JSON.stringify({
          model: modelName,
          messages,
          tools: assistantToolDefinitions,
          tool_choice: "auto",
          temperature: 0.2,
          max_tokens: 2500,
        }),
      });
    } catch (fetchError) {
      console.error("[AskVozon] Failed to reach OpenAI service:", fetchError);
      throw new HttpError(502, "Ask Vozon could not reach its AI service. Please try again.");
    }

    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      console.error("[AskVozon] OpenAI error:", response.status, errText);
      let errMsg = "Ask Vozon could not complete that request. Please try again.";
      try {
        const parsedErr = JSON.parse(errText) as { error?: { message?: string } };
        if (parsedErr.error?.message) {
          errMsg = `AI service notice: ${parsedErr.error.message}`;
        }
      } catch {
        // use default errMsg
      }
      throw new HttpError(502, errMsg);
    }

    const payload = await response.json() as {
      choices?: Array<{ message?: { content?: string | null; tool_calls?: ProviderMessage["tool_calls"] } }>;
    };
    const assistantMessage = payload.choices?.[0]?.message;
    if (!assistantMessage) throw new HttpError(502, "Ask Vozon received an empty response. Please try again.");

    if (assistantMessage.tool_calls?.length) {
      const writeCall = assistantMessage.tool_calls.find((toolCall) =>
        ["create_agent", "update_agent", "schedule_follow_up"].includes(toolCall.function.name));
      if (writeCall) {
        invokedTools.push(writeCall.function.name);
        if (!["owner", "admin"].includes(actor.role)) {
          recordCompletion(turn + 1, "write-denied");
          return { answer: "Only workspace owners and admins can approve agent changes or schedule follow-up calls. Ask one of them to make this change." };
        }
        const pendingAction = await proposeAssistantAction(
          organizationId, actor.userId, writeCall.function.name, writeCall.function.arguments,
        );
        recordCompletion(turn + 1, "approval-required");
        return { answer: writeCall.function.name === "schedule_follow_up"
          ? "Review the follow-up call below. It will only be scheduled if you approve it."
          : "Review the proposed agent change below. It will only be saved if you approve it.", pendingAction };
      }
      messages.push({ role: "assistant", content: assistantMessage.content ?? null, tool_calls: assistantMessage.tool_calls });
      const toolResults = await Promise.all(assistantMessage.tool_calls.map(async (toolCall) => {
        invokedTools.push(toolCall.function.name);
        let content: string;
        try {
          const result = await runAssistantTool(organizationId, toolCall.function.name, toolCall.function.arguments);
          content = JSON.stringify(sanitizePublicVoiceData(result));
        } catch (error) {
          content = JSON.stringify({
            error: error instanceof HttpError
              ? sanitizePublicVoiceText(error.message, "The Vozon lookup failed.")
              : "The Vozon lookup failed.",
          });
        }
        return { role: "tool" as const, tool_call_id: toolCall.id, content };
      }));
      messages.push(...toolResults);
      continue;
    }

    const answer = assistantMessage.content?.trim();
    if (!answer) throw new HttpError(502, "Ask Vozon could not produce a response. Please try again.");
    recordCompletion(turn + 1, "answered");
    return { answer };
  }

  throw new HttpError(502, "That question needed too many data lookups. Try asking it a different way.");
}
