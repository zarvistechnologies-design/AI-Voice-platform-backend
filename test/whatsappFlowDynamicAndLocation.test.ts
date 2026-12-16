import assert from "node:assert/strict";
import test from "node:test";
import { extractWhatsAppLocation } from "../src/services/whatsappCoexistenceService.js";
import {
  buildWhatsAppSendOptionsForMessage,
  extractJsonPathValue,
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
