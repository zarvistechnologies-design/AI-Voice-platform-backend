import assert from "node:assert/strict";
import test from "node:test";
import { extractWhatsAppLocation } from "../src/services/whatsappCoexistenceService.js";
import {
  buildWhatsAppSendOptionsForMessage,
  extractJsonPathValue,
  extractWhatsAppFlowFormReply,
  isFlowChoiceMessage,
  simulateWhatsAppFlowStep,
  validateFormInput,
} from "../src/services/whatsappFlowBuilderService.js";

test("extractWhatsAppLocation extracts valid coordinates and rejects invalid ones", () => {
  const valid = extractWhatsAppLocation({
    type: "location",
    location: { latitude: 21.2514, longitude: 81.6296, name: "Raipur", address: "Shankar Nagar" },
  });
  assert.deepEqual(valid, { latitude: 21.2514, longitude: 81.6296, name: "Raipur", address: "Shankar Nagar" });

  assert.equal(extractWhatsAppLocation({ type: "text", text: { body: "hello" } }), null);
  assert.equal(extractWhatsAppLocation({ type: "location", location: { latitude: 200, longitude: 81.6 } }), null);
});

test("validateFormInput enforces WhatsApp location pin coordinates", () => {
  const ok = validateFormInput({ validationType: "location" }, "21.2514,81.6296");
  assert.equal(ok.valid, true);
  assert.equal(ok.normalized, "21.2514,81.6296");

  const bad = validateFormInput({ validationType: "location" }, "Raipur");
  assert.equal(bad.valid, false);
  assert.ok(bad.errorMessage.includes("Location"));
});

test("extractJsonPathValue preserves JSON arrays up to 4000 chars and buildWhatsAppSendOptionsForMessage renders dynamic list", () => {
  const payload = {
    status: true,
    products: [
      { product_id: 1, product_name: "Cow Milk", pack_size: "500 ml" },
      { product_id: 2, product_name: "Buffalo Milk", pack_size: "1 litre" },
    ],
  };
  const extracted = extractJsonPathValue(payload, "products");
  assert.equal(JSON.parse(extracted).length, 2);

  const built = buildWhatsAppSendOptionsForMessage({
    bodyText: "Choose a trial product:",
    primaryMessageNode: {
      id: "pick_product",
      type: "message",
      title: "Trial Products",
      description: "Choose a trial product:",
      messageMode: "list",
      listButtonText: "Select Milk",
      dynamicOptionsVar: "products",
      dynamicOptionIdField: "product_id",
      dynamicOptionTitleField: "product_name",
      dynamicOptionDescField: "pack_size",
    },
    buttonOptions: [],
    flowCtx: { products: extracted },
    contactName: "Rahul",
    contactPhone: "+919876543210",
    inboundText: "TRIAL",
  });

  assert.equal(built.listSections?.length, 1);
  assert.deepEqual(built.listSections?.[0].rows, [
    { id: "1", title: "Cow Milk", description: "500 ml" },
    { id: "2", title: "Buffalo Milk", description: "1 litre" },
  ]);
});

test("Meta WhatsApp Flow CalendarPicker node builds interactive flow message and parses nfm_reply", async () => {
  const flowNode = {
    id: "9",
    type: "message" as const,
    title: "Select Appointment Date",
    description: "Choose a date from the calendar.",
    messageMode: "flow" as const,
    metaFlowId: "1040923695751703",
    metaFlowCta: "Select Date",
    metaFlowScreen: "APPOINTMENT_SCREEN",
    captureField: "preferred_date",
  };
  assert.equal(isFlowChoiceMessage(flowNode), true);

  const built = buildWhatsAppSendOptionsForMessage({
    bodyText: flowNode.description,
    primaryMessageNode: flowNode,
    buttonOptions: [],
    flowCtx: {},
    contactName: "Sumit",
    contactPhone: "+918756824350",
    inboundText: "Sumit",
  });
  assert.equal(built.sendOptions.type, "interactive");
  assert.equal(built.sendOptions.interactive?.type, "flow");
  if (built.sendOptions.interactive?.type === "flow") {
    assert.equal(built.sendOptions.interactive.action.parameters.flow_id, "1040923695751703");
    assert.equal(built.sendOptions.interactive.action.parameters.flow_cta, "Select Date");
    assert.equal(built.sendOptions.interactive.action.parameters.flow_action_payload?.screen, "APPOINTMENT_SCREEN");
  }

  const parsed = extractWhatsAppFlowFormReply('{"appointment_date":"2026-12-20","flow_token":"abc"}');
  assert.equal(parsed.displayText, "Sun, 20 Dec, 2026");
  assert.equal(parsed.rawDate, "2026-12-20");

  const flowDef = {
    name: "Calendar Test",
    nodes: [
      { id: "1", type: "trigger" as const, title: "Start", description: "" },
      flowNode,
      {
        id: "10",
        type: "message" as const,
        title: "Choose Slot",
        description: "Pick slot for {{choice_9}}",
        messageMode: "list" as const,
        listButtonText: "Select Slot",
        listSections: [{ title: "Slots", rows: [{ id: "s1", title: "12:00 PM - 1:00 PM" }] }],
      },
      { id: "11", type: "message" as const, title: "Confirmed", description: "Booked {{choice_9}} at {{choice_10}}" },
    ],
    edges: [{ from: "1", to: "9" }, { from: "9", to: "10" }, { from: "10", to: "11" }],
  };

  const s1 = await simulateWhatsAppFlowStep("owner_1", flowDef, { message: "Hi" });
  assert.equal(s1.awaitingNodeId, "9");

  const s2 = await simulateWhatsAppFlowStep("owner_1", flowDef, {
    awaitingNodeId: "9",
    message: '{"appointment_date":"2026-12-20"}',
    flowCtx: s1.flowCtx,
  });
  assert.equal(s2.awaitingNodeId, "10");
  assert.ok(s2.replyText.includes("Sun, 20 Dec, 2026"));

  const s3 = await simulateWhatsAppFlowStep("owner_1", flowDef, {
    awaitingNodeId: "10",
    message: "12:00 PM - 1:00 PM",
    flowCtx: s2.flowCtx,
  });
  assert.equal(s3.completed, true);
  assert.equal(s3.replyText, "Booked Sun, 20 Dec, 2026 at 12:00 PM - 1:00 PM");
});
