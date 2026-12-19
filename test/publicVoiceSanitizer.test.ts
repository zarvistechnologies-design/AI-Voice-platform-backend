import assert from "node:assert/strict";
import test from "node:test";

import { assistantToolDefinitions } from "../src/services/assistantToolService.js";
import { webhookData } from "../src/services/outboundWebhookService.js";
import { sanitizePublicVoiceData, sanitizePublicVoiceText } from "../src/utils/publicVoiceSanitizer.js";

test("sanitizePublicVoiceText removes LiveKit mentions and internal websocket endpoints", () => {
  assert.equal(
    sanitizePublicVoiceText("Configured outbound SIP trunk was not found in LiveKit."),
    "Configured outbound SIP trunk was not found in the voice routing engine.",
  );
  assert.equal(
    sanitizePublicVoiceText("LiveKit room no longer exists while call record was still open."),
    "voice session no longer exists while call record was still open.",
  );
  assert.equal(
    sanitizePublicVoiceText("LiveKit voice routing failed on wss://example.livekit.cloud/rtc"),
    "voice routing failed on [redacted-endpoint]",
  );
});

test("sanitizePublicVoiceData strips LiveKit-named keys and preserves dispatch/participant IDs", () => {
  const cleaned = sanitizePublicVoiceData({
    callId: "call_123",
    roomName: "outbound-call-1",
    dispatchId: "disp_1",
    dispatch: { workerId: "w_1", message: "No LiveKit agent dispatch was found." },
    participantId: "part_1",
    livekitRoomName: "room_1",
    errorMessage: "No LiveKit agent dispatch was found for this room.",
    metadata: {
      lead_key: "L1",
      livekitSid: "RM_123",
    },
  });

  assert.deepEqual(cleaned, {
    callId: "call_123",
    roomName: "outbound-call-1",
    dispatchId: "disp_1",
    dispatch: { workerId: "w_1", message: "No voice agent session was found." },
    participantId: "part_1",
    errorMessage: "No voice agent session was found for this room.",
    metadata: {
      lead_key: "L1",
    },
  });
});

test("assistantToolDefinitions never expose LiveKit in tool schemas or descriptions", () => {
  const serialized = JSON.stringify(assistantToolDefinitions);
  assert.equal(/livekit/i.test(serialized), false);
});

test("webhookData omits livekit-prefixed keys and preserves session, dispatch, and participant IDs", () => {
  const payload = webhookData({
    livekitRoomName: "outbound-call-room-1",
    livekitDispatchId: "disp_1",
    livekitParticipantId: "part_1",
    direction: "outbound",
    callerNumber: "+911122334455",
    calledNumber: "+919988776655",
    errorMessage: "LiveKit room stayed empty while call record was still open.",
    customFields: { lead_key: "LK-1" },
  }) as Record<string, unknown>;

  assert.equal("livekitRoomName" in payload, false);
  assert.equal("livekitDispatchId" in payload, false);
  assert.equal("livekitParticipantId" in payload, false);
  assert.equal(payload.sessionId, "outbound-call-room-1");
  assert.equal(payload.dispatchId, "disp_1");
  assert.equal(payload.participantId, "part_1");
  assert.equal(payload.errorMessage, "voice session stayed empty while call record was still open.");
  assert.deepEqual(payload.customFields, { lead_key: "LK-1" });
});
