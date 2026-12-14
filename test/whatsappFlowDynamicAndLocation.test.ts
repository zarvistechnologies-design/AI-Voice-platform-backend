import assert from "node:assert/strict";
import test from "node:test";
import { extractWhatsAppLocation } from "../src/services/whatsappCoexistenceService.js";
import {
  buildWhatsAppSendOptionsForMessage,
  computeAppointmentReminderTime,
  extractJsonPathValue,
  extractWhatsAppFlowFormReply,
  isFlowChoiceMessage,
  resolveAppointmentReminderContext,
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

test("computeAppointmentReminderTime and resolveAppointmentReminderContext calculate 4h prior in IST across formats", () => {
  const nowMs = Date.parse("2026-12-14T11:30:00Z"); // 5:00 PM IST on Dec 14
  const isoRes = computeAppointmentReminderTime({
    dateIso: "2026-12-20",
    slotText: "1:00 PM - 2:00 PM",
    hoursBefore: 4,
    nowMs,
  });
  assert.ok(isoRes);
  assert.equal(isoRes.appointmentAt.toISOString(), "2026-12-20T07:30:00.000Z"); // 1:00 PM IST
  assert.equal(isoRes.remindAt.toISOString(), "2026-12-20T03:30:00.000Z"); // 9:00 AM IST (4h before)
  assert.equal(isoRes.shouldSchedule, true);

  const humanRes = computeAppointmentReminderTime({
    dateText: "Wed, 16 Dec, 2026",
    slotText: "10:00 AM - 11:00 AM",
    hoursBefore: 4,
    nowMs,
  });
  assert.ok(humanRes);
  assert.equal(humanRes.remindAt.toISOString(), "2026-12-16T00:30:00.000Z"); // 6:00 AM IST

  const slashRes = computeAppointmentReminderTime({
    dateText: "18/12/2026",
    slotText: "16:30",
    hoursBefore: 2,
    nowMs,
  });
  assert.ok(slashRes);
  assert.equal(slashRes.remindAt.toISOString(), "2026-12-18T09:00:00.000Z"); // 2:30 PM IST

  // Booking within <4 hours of slot should not double-fire
  const tooSoon = computeAppointmentReminderTime({
    dateIso: "2026-12-14",
    slotText: "7:00 PM - 8:00 PM",
    hoursBefore: 4,
    nowMs, // 5:00 PM IST -> 2h before slot, 4h before already passed
  });
  assert.ok(tooSoon);
  assert.equal(tooSoon.shouldSchedule, false);

  const autoCtx = resolveAppointmentReminderContext({
    choice_9: "Sun, 20 Dec, 2026",
    appointmentDateIso: "2026-12-20",
    choice_10: "1:00 PM - 2:00 PM",
  });
  assert.equal(autoCtx.dateIso, "2026-12-20");
  assert.equal(autoCtx.slotText, "1:00 PM - 2:00 PM");
});
