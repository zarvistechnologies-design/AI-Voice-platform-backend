import test, { after } from "node:test";
import assert from "node:assert/strict";
import { ParticipantInfo_Kind } from "@livekit/protocol";

import { shouldActivateCallOnParticipantJoin } from "../src/controllers/livekitWebhookController.js";
import { VoiceAgentModel } from "../src/models/VoiceAgent.js";
import { closeDashboardCache } from "../src/services/dashboardCacheService.js";
import { ensureCallRecordingStarted } from "../src/services/livekitService.js";

after(async () => {
  await closeDashboardCache();
});

test("shouldActivateCallOnParticipantJoin only activates outbound SIP when sip.callStatus is active", () => {
  const roomName = "outbound-call-org-1-room";
  assert.equal(
    shouldActivateCallOnParticipantJoin(roomName, {
      identity: "phone-919651843309-123",
      kind: ParticipantInfo_Kind.SIP,
      attributes: { "sip.callStatus": "dialing" },
    }),
    false,
  );
  assert.equal(
    shouldActivateCallOnParticipantJoin(roomName, {
      identity: "phone-919651843309-123",
      kind: ParticipantInfo_Kind.SIP,
      attributes: { "sip.callStatus": "active" },
    }),
    true,
  );
});

test("ensureCallRecordingStarted skips duplicate starts and agents with recording disabled", async (t) => {
  let queriedAgent = false;
  t.mock.method(VoiceAgentModel, "findById", () => ({
    select() {
      return {
        lean: async () => {
          queriedAgent = true;
          return { callSettings: { recordingEnabled: false } };
        },
      };
    },
  }) as any);

  const alreadyStarting = await ensureCallRecordingStarted("outbound-call-1", {
    _id: "6b22933ab2ae3782cfed9baa",
    agentId: "6b12748aee7e024b0648b3a5",
    recordingStatus: "starting",
  });
  assert.equal(alreadyStarting, null);
  assert.equal(queriedAgent, false);

  const disabled = await ensureCallRecordingStarted("outbound-call-2", {
    _id: "6b22933ab2ae3782cfed9baa",
    agentId: "6b12748aee7e024b0648b3a5",
    recordingStatus: "",
  });
  assert.equal(disabled, null);
  assert.equal(queriedAgent, true);
});
