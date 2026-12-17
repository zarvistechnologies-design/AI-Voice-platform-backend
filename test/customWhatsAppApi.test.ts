import assert from "node:assert/strict";
import test from "node:test";

import {
  isCustomWhatsAppApiMetadata,
  renderCustomWhatsAppPayload,
  sendCustomWhatsAppMessage,
  validateCustomWhatsAppUrl,
} from "../src/services/customWhatsAppApiService.js";
import { getWabaIdsFromToken, getWabaPhoneNumbers } from "../src/services/whatsappService.js";

test("validateCustomWhatsAppUrl allows public HTTPS URLs and blocks HTTP or private hosts", () => {
  assert.equal(
    validateCustomWhatsAppUrl("https://backend.aisensy.com/campaign/t1/api/v2"),
    "https://backend.aisensy.com/campaign/t1/api/v2",
  );
  assert.equal(
    validateCustomWhatsAppUrl("https://live-server-123.wati.io/api/v1/sendTemplateMessage?whatsappNumber={{to}}"),
    "https://live-server-123.wati.io/api/v1/sendTemplateMessage?whatsappNumber={{to}}",
  );
  assert.throws(() => validateCustomWhatsAppUrl("http://api.example.com/send"), /HTTPS/i);
  assert.throws(() => validateCustomWhatsAppUrl("https://localhost:5000/hook"), /not allowed/i);
  assert.throws(() => validateCustomWhatsAppUrl("https://127.0.0.1/hook"), /not allowed/i);
  assert.throws(() => validateCustomWhatsAppUrl("https://169.254.169.254/latest/meta-data"), /not allowed/i);
  assert.throws(() => validateCustomWhatsAppUrl("https://192.168.1.10/send"), /not allowed/i);
});

test("renderCustomWhatsAppPayload safely escapes quotes and renders arrays for AiSensy/Wati/Interakt", () => {
  const aisensyPayload = renderCustomWhatsAppPayload(
    `{"apiKey":"{{api_key}}","campaignName":"{{template_name}}","destination":"{{to}}","userName":"{{var1}}","templateParams":{{variables_json}}}`,
    {
      to: "919876543210",
      toWithPlus: "+919876543210",
      templateName: "clinic_reminder",
      language: "en",
      variables: ['Dr. "A" Sharma', "11:30 AM"],
      message: "Hello",
      apiKey: "secret-key-123",
    },
  );
  const parsedAisensy = JSON.parse(aisensyPayload);
  assert.equal(parsedAisensy.apiKey, "secret-key-123");
  assert.equal(parsedAisensy.campaignName, "clinic_reminder");
  assert.equal(parsedAisensy.destination, "919876543210");
  assert.equal(parsedAisensy.userName, 'Dr. "A" Sharma');
  assert.deepEqual(parsedAisensy.templateParams, ['Dr. "A" Sharma', "11:30 AM"]);

  const watiPayload = renderCustomWhatsAppPayload(
    `{"template_name":"{{template_name}}","parameters":{{wati_parameters_json}}}`,
    {
      to: "919876543210",
      toWithPlus: "+919876543210",
      templateName: "order_confirmed",
      language: "en",
      variables: ["Ravi", "ORD-42"],
      message: "",
      apiKey: "tok",
    },
  );
  const parsedWati = JSON.parse(watiPayload);
  assert.deepEqual(parsedWati.parameters, [
    { name: "1", value: "Ravi" },
    { name: "2", value: "ORD-42" },
  ]);
});

test("sendCustomWhatsAppMessage dispatches template with auth header and extracts message ID", async () => {
  const originalFetch = globalThis.fetch;
  let capturedUrl = "";
  let capturedAuth = "";
  let capturedBody = "";

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    capturedUrl = String(input);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    capturedAuth = headers.Authorization || "";
    capturedBody = String(init?.body ?? "");
    return new Response(JSON.stringify({ result: { id: "bsp_msg_999" } }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;

  try {
    const metadata = {
      connectionType: "custom_api",
      providerName: "Wati",
      apiUrl: "https://live-server-101.wati.io/api/v1/sendTemplateMessage?whatsappNumber={{to}}",
      httpMethod: "POST",
      authType: "bearer",
      authHeaderName: "Authorization",
      payloadTemplate: `{"template_name":"{{template_name}}","parameters":{{wati_parameters_json}}}`,
      defaultLanguage: "en",
    };
    assert.equal(isCustomWhatsAppApiMetadata(metadata), true);

    const res = await sendCustomWhatsAppMessage(metadata, "my-wati-token", "+91 98765 43210", {
      type: "template",
      template: {
        name: "appointment_confirm",
        language: { code: "en" },
        components: [{ type: "body", parameters: [{ type: "text", text: "Amit" }, { type: "text", text: "5 PM" }] }],
      },
    });

    assert.equal(res.messageId, "bsp_msg_999");
    assert.equal(capturedUrl, "https://live-server-101.wati.io/api/v1/sendTemplateMessage?whatsappNumber=919876543210");
    assert.equal(capturedAuth, "Bearer my-wati-token");
    assert.deepEqual(JSON.parse(capturedBody), {
      template_name: "appointment_confirm",
      parameters: [
        { name: "1", value: "Amit" },
        { name: "2", value: "5 PM" },
      ],
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("getWabaIdsFromToken discovers both owned and partner-shared client WABAs without duplicates", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("/debug_token")) {
      return new Response(JSON.stringify({
        data: {
          granular_scopes: [
            { scope: "whatsapp_business_management", target_ids: ["111111111111111"] },
            { scope: "whatsapp_business_messaging", target_ids: ["222222222222222", "111111111111111"] },
          ],
        },
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (url.includes("/me/businesses")) {
      return new Response(JSON.stringify({
        data: [
          {
            id: "biz-1",
            name: "Vozon Partner",
            owned_whatsapp_business_accounts: { data: [{ id: "111111111111111" }] },
            client_whatsapp_business_accounts: { data: [{ id: "222222222222222" }, { id: "333333333333333" }] },
          },
        ],
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (url.includes("/phone_numbers")) {
      return new Response(JSON.stringify({
        data: [
          { id: "999000111222", display_phone_number: "+91 99091 66657", verified_name: "Jyoti 2", quality_rating: "GREEN" },
        ],
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response("{}", { status: 404 });
  }) as typeof fetch;

  try {
    const wabaIds = await getWabaIdsFromToken("test-partner-token");
    assert.deepEqual(wabaIds, ["111111111111111", "222222222222222", "333333333333333"]);

    const phones = await getWabaPhoneNumbers("333333333333333", "test-partner-token");
    assert.equal(phones.length, 1);
    assert.equal(phones[0].id, "999000111222");
    assert.equal(phones[0].quality_rating, "GREEN");
  } finally {
    globalThis.fetch = originalFetch;
  }
});
