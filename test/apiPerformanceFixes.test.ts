import test, { after } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";

import { CampaignModel } from "../src/models/Campaign.js";
import { CampaignLeadModel } from "../src/models/CampaignLead.js";
import { ContactSuppressionModel } from "../src/models/ContactSuppression.js";
import { VoiceAgentModel } from "../src/models/VoiceAgent.js";
import { addCampaignLeadsForOrg } from "../src/controllers/campaignController.js";
import { listAgents } from "../src/controllers/voiceController.js";
import {
  cachedDashboardRead,
  closeDashboardCache,
  invalidateDashboardCache,
} from "../src/services/dashboardCacheService.js";

after(async () => {
  await closeDashboardCache();
});

test("cachedDashboardRead serves fast in-memory cache hits and respects invalidateDashboardCache", async () => {
  const orgId = "6b2390000000000000000001";
  let loadCalls = 0;

  const first = await cachedDashboardRead(orgId, "agents-list", async () => {
    loadCalls += 1;
    return { count: loadCalls };
  });
  const second = await cachedDashboardRead(orgId, "agents-list", async () => {
    loadCalls += 1;
    return { count: loadCalls };
  });

  assert.equal(first.count, 1);
  assert.equal(second.count, 1);
  assert.equal(loadCalls, 1);

  await invalidateDashboardCache(orgId);
  const third = await cachedDashboardRead(orgId, "agents-list", async () => {
    loadCalls += 1;
    return { count: loadCalls };
  });

  assert.equal(third.count, 2);
  assert.equal(loadCalls, 2);
});

test("addCampaignLeadsForOrg avoids write-lock transaction storms and tracks inserted, duplicate, total, and suppressed counts", async (t) => {
  const orgId = "6b2390000000000000000010";
  const campaignId = new mongoose.Types.ObjectId();
  let startSessionCalled = false;
  let totalLeadsStored = 10;

  t.mock.method(mongoose, "startSession", async () => {
    startSessionCalled = true;
    throw new Error("startSession must not be called in addCampaignLeadsForOrg");
  });

  t.mock.method(CampaignModel, "findOne", () => ({
    select() {
      return {
        lean: async () => ({
          _id: campaignId,
          ownerId: orgId,
          status: "draft",
          totalLeads: totalLeadsStored,
          cancellationRequestedAt: null,
        }),
      };
    },
  }) as any);

  t.mock.method(ContactSuppressionModel, "find", () => ({
    select() {
      return {
        lean: async () => [{ phone: "+919900000002", reason: "Previously opted out" }],
      };
    },
  }) as any);

  t.mock.method(CampaignLeadModel, "bulkWrite", async (ops: any[]) => {
    assert.equal(ops.length, 2);
    return { upsertedCount: 2, upsertedIds: { 0: new mongoose.Types.ObjectId(), 1: new mongoose.Types.ObjectId() } } as any;
  });

  t.mock.method(CampaignModel, "findOneAndUpdate", (_filter: unknown, update: { $inc?: { totalLeads?: number } }) => {
    totalLeadsStored += update.$inc?.totalLeads ?? 0;
    return {
      lean: async () => ({ _id: campaignId, totalLeads: totalLeadsStored }),
    };
  });

  t.mock.method(CampaignLeadModel, "countDocuments", async (filter: { status?: string }) => {
    assert.equal(filter.status, "suppressed");
    return 1;
  });

  const result = await addCampaignLeadsForOrg(orgId, String(campaignId), [
    { phone: "+919900000001", name: "Alice" },
    { phone: "+919900000002", name: "Bob" },
  ]);

  assert.equal(startSessionCalled, false);
  assert.deepEqual(result, {
    inserted: 2,
    duplicates: 0,
    total: 12,
    suppressed: 1,
  });
});

test("addCampaignLeadsForOrg rolls back upserted leads if campaign leaves draft mid-import", async (t) => {
  const orgId = "6b2390000000000000000011";
  const campaignId = new mongoose.Types.ObjectId();
  const insertedLeadId = new mongoose.Types.ObjectId();
  let deletedIds: unknown[] = [];

  t.mock.method(CampaignModel, "findOne", () => ({
    select() {
      return {
        lean: async () => ({
          _id: campaignId,
          ownerId: orgId,
          status: "draft",
          totalLeads: 0,
          cancellationRequestedAt: null,
        }),
      };
    },
  }) as any);

  t.mock.method(ContactSuppressionModel, "find", () => ({
    select: () => ({ lean: async () => [] }),
  }) as any);

  t.mock.method(CampaignLeadModel, "bulkWrite", async () => ({
    upsertedCount: 1,
    upsertedIds: { 0: insertedLeadId },
  }) as any);

  t.mock.method(CampaignModel, "findOneAndUpdate", () => ({
    lean: async () => null,
  }));

  t.mock.method(CampaignLeadModel, "countDocuments", async () => 0);
  t.mock.method(CampaignLeadModel, "deleteMany", async (filter: { _id?: { $in?: unknown[] } }) => {
    deletedIds = filter._id?.$in ?? [];
    return { deletedCount: deletedIds.length } as any;
  });

  await assert.rejects(
    () => addCampaignLeadsForOrg(orgId, String(campaignId), [{ phone: "+919900000099", name: "Race Lead" }]),
    /The campaign changed while leads were being imported/i,
  );
  assert.deepEqual(deletedIds, [insertedLeadId]);
});

test("listAgents uses lean queries and caches full agent list reads per organization", async (t) => {
  const orgId = "6b2390000000000000000020";
  await invalidateDashboardCache(orgId);
  let dbQueries = 0;

  t.mock.method(VoiceAgentModel, "find", () => {
    dbQueries += 1;
    return {
      sort() {
        return {
          select() {
            return this;
          },
          lean: async () => [
            {
              _id: new mongoose.Types.ObjectId(),
              ownerId: orgId,
              name: "Fast Agent",
              team: "Sales",
              status: "Live",
              phone: "",
              realtimeProvider: "gemini",
              realtimeModel: "gemini-3.1-flash-live-preview",
              version: 1,
            },
          ],
        };
      },
    } as any;
  });

  const makeReqRes = () => {
    let payload: unknown;
    const req: any = {
      user: { id: "user-1" },
      organization: { id: orgId, name: "Org", slug: "org", role: "owner" },
      query: {},
    };
    const res: any = {
      json(body: unknown) {
        payload = body;
      },
    };
    return { req, res, getPayload: () => payload as { agents: Array<{ name: string }> } };
  };

  const first = makeReqRes();
  await listAgents(first.req, first.res);
  const second = makeReqRes();
  await listAgents(second.req, second.res);

  assert.equal(dbQueries, 1);
  assert.equal(first.getPayload().agents.length, 1);
  assert.equal(first.getPayload().agents[0].name, "Fast Agent");
  assert.equal(second.getPayload().agents[0].name, "Fast Agent");
});
