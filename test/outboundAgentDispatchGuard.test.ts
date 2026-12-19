import assert from "node:assert/strict";
import test, { after } from "node:test";
import { AgentDispatch, Job, JobState, JobStatus, ParticipantInfo_Kind } from "@livekit/protocol";

import { closeDashboardCache } from "../src/services/dashboardCacheService.js";
import { waitForOutboundAgentJoin } from "../src/services/livekitService.js";
import { HttpError } from "../src/utils/httpError.js";

after(async () => {
  await closeDashboardCache();
});

function makeDispatch(id: string, jobStatuses: JobStatus[] = []): AgentDispatch {
  return new AgentDispatch({
    id,
    agentName: "voice-platform-agent",
    room: "room-test",
    state: {
      jobs: jobStatuses.map(
        (status, index) =>
          new Job({
            id: `job-${index + 1}`,
            state: new JobState({
              status,
              error: status === JobStatus.JS_FAILED ? "worker crashed" : "",
              workerId: "AW_test",
            }),
          }),
      ),
    },
  });
}

test("waitForOutboundAgentJoin resolves once an agent participant joins the room", async () => {
  let participantPolls = 0;
  let dispatchPolls = 0;
  const result = await waitForOutboundAgentJoin({
    roomName: "room-test",
    dispatchId: "AD_1",
    agentName: "voice-platform-agent",
    initialDispatch: makeDispatch("AD_1", []),
    timeoutMs: 2000,
    pollIntervalMs: 50,
    sleep: async () => undefined,
    listDispatch: async () => {
      dispatchPolls += 1;
      return [makeDispatch("AD_1", dispatchPolls >= 2 ? [JobStatus.JS_RUNNING] : [])];
    },
    listParticipants: async () => {
      participantPolls += 1;
      if (participantPolls < 2) {
        return [{ kind: ParticipantInfo_Kind.SIP, identity: "phone-1" }];
      }
      return [
        { kind: ParticipantInfo_Kind.SIP, identity: "phone-1" },
        { kind: ParticipantInfo_Kind.AGENT, identity: "agent-1", attributes: { "lk.agent_name": "voice-platform-agent" } },
      ];
    },
  });

  assert.equal(participantPolls, 2);
  assert.equal(result.health.state, "running");
});

test("waitForOutboundAgentJoin fails immediately if the dispatch job fails", async () => {
  let sleeps = 0;
  await assert.rejects(
    () =>
      waitForOutboundAgentJoin({
        roomName: "room-test",
        dispatchId: "AD_2",
        agentName: "voice-platform-agent",
        initialDispatch: makeDispatch("AD_2", []),
        timeoutMs: 5000,
        pollIntervalMs: 50,
        sleep: async () => {
          sleeps += 1;
        },
        listDispatch: async () => [makeDispatch("AD_2", [JobStatus.JS_FAILED])],
        listParticipants: async () => [],
      }),
    (err: unknown) => {
      assert.ok(err instanceof HttpError);
      assert.equal(err.statusCode, 503);
      assert.match(err.message, /worker crashed/);
      return true;
    },
  );
  assert.equal(sleeps, 0);
});

test("waitForOutboundAgentJoin throws 503 before SIP dial when no agent joins before timeout", async () => {
  await assert.rejects(
    () =>
      waitForOutboundAgentJoin({
        roomName: "room-test",
        dispatchId: "AD_3",
        agentName: "voice-platform-agent",
        initialDispatch: makeDispatch("AD_3", []),
        timeoutMs: 120,
        pollIntervalMs: 50,
        listDispatch: async () => [makeDispatch("AD_3", [])],
        listParticipants: async () => [],
      }),
    (err: unknown) => {
      assert.ok(err instanceof HttpError);
      assert.equal(err.statusCode, 503);
      assert.match(err.message, /No available "voice-platform-agent" worker joined the call room/);
      return true;
    },
  );
});

test("waitForOutboundAgentJoin skips waiting when timeoutMs is 0", async () => {
  let called = 0;
  const result = await waitForOutboundAgentJoin({
    roomName: "room-test",
    dispatchId: "AD_4",
    agentName: "voice-platform-agent",
    initialDispatch: makeDispatch("AD_4", []),
    timeoutMs: 0,
    listDispatch: async () => {
      called += 1;
      return [];
    },
    listParticipants: async () => {
      called += 1;
      return [];
    },
  });
  assert.equal(called, 0);
  assert.equal(result.waitedMs, 0);
  assert.equal(result.health.state, "waiting");
});
