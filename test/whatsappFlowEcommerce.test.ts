import assert from "node:assert/strict";
import test from "node:test";
import { ProviderIntegrationModel } from "../src/models/ProviderIntegration.js";
import { AutomationModel, AutomationRunModel } from "../src/models/Automation.js";
import {
  WhatsAppAgentConfigModel,
  WhatsAppContactModel,
  WhatsAppConversationModel,
  WhatsAppCustomAgentModel,
  WhatsAppFlowModel,
  WhatsAppFormModel,
  WhatsAppMessageModel,
} from "../src/models/WhatsAppEntities.js";
import { assertSafePublicUrl } from "../src/utils/safePublicUrl.js";
import { encryptSecret } from "../src/utils/secretCrypto.js";
import {
  connectEcommerceStore,
  fetchEcommerceCatalog,
  lookupEcommerceOrder,
  registerStoreWebhooksForFlow,
} from "../src/services/ecommerceIntegrationService.js";
import {
  buildWhatsAppFlowDraftFromPrompt,
  buildWhatsAppSendOptionsForMessage,
  executeTwoWayApiNode,
  simulateWhatsAppFlowStep,
  validateFormInput,
  type WhatsAppFlowNodeDef,
} from "../src/services/whatsappFlowBuilderService.js";
import {
  executeIncomingEcommerceFlowWebhook,
  processWhatsAppInboundWebhook,
  processDueWhatsAppFlowDelays,
} from "../src/services/whatsappWebhookService.js";

test("assertSafePublicUrl blocks SSRF private/loopback targets and enforces HTTPS", async () => {
  await assert.rejects(() => assertSafePublicUrl("http://127.0.0.1:5000/hook", { requireHttps: true }));
  await assert.rejects(() => assertSafePublicUrl("https://localhost/admin", { requireHttps: true }));
  await assert.rejects(() => assertSafePublicUrl("https://169.254.169.254/latest/meta-data", { requireHttps: true }));
  await assert.rejects(() => assertSafePublicUrl("https://10.0.0.8/orders", { requireHttps: true }));
  const okUrl = await assertSafePublicUrl("https://1.1.1.1/api/orders", { requireHttps: true });
  assert.equal(okUrl.origin, "https://1.1.1.1");
});

test("connectEcommerceStore supports Shopify token mode, WooCommerce REST v3, and Custom Store API", async (context) => {
  const stored: Array<Record<string, unknown>> = [];

  context.mock.method(ProviderIntegrationModel, "findOneAndUpdate", async (filter: { provider?: string }, update: Record<string, unknown>) => {
    const raw = (update.$set && typeof update.$set === "object" ? update.$set : update) as Record<string, unknown>;
    const record = { lastVerifiedAt: new Date(), ...raw, provider: filter.provider, status: "connected" };
    stored.push(record);
    return record;
  });

  context.mock.method(globalThis, "fetch", async (input: URL | RequestInfo, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("myshopify.com/admin/api/")) {
      return new Response(
        JSON.stringify({
          data: {
            shop: {
              name: "Acme Shopify",
              myshopifyDomain: "acme-test.myshopify.com",
              primaryDomain: { url: "https://acme-test.myshopify.com" },
            },
          },
        }),
        { status: 200 },
      );
    }
    if (url.includes("/wp-json/wc/v3/products")) {
      const auth = String((init?.headers as Record<string, string>)?.Authorization || "");
      assert.ok(auth.startsWith("Basic "), "WooCommerce must send Basic auth header");
      return new Response(
        JSON.stringify([{ id: 12, name: "Organic Tea", price: "499", permalink: "https://93.184.216.34/p/tea", status: "publish" }]),
        { status: 200 },
      );
    }
    if (url.includes("/api/custom-products")) {
      return new Response(
        JSON.stringify({ items: [{ id: "p1", title: "Custom Sneaker", price: "2499", currency: "INR", url: "https://93.184.216.34/sneaker" }] }),
        { status: 200 },
      );
    }
    if (url.includes("/api/custom-orders")) {
      return new Response(JSON.stringify({ items: [] }), { status: 200 });
    }
    return new Response("Not Found", { status: 404 });
  });

  const shopify = await connectEcommerceStore("org_1", {
    provider: "shopify",
    storeUrl: "acme-test.myshopify.com",
    accessToken: "shpat_test_123456",
  });
  assert.equal(shopify.connected, true);
  assert.equal(shopify.storeName, "Acme Shopify");

  const woo = await connectEcommerceStore("org_1", {
    provider: "woocommerce",
    storeUrl: "https://93.184.216.34",
    storeName: "Organic Co",
    consumerKey: "ck_123",
    consumerSecret: "cs_456",
  });
  assert.equal(woo.connected, true);
  assert.equal(woo.platformLabel, "WooCommerce");

  const custom = await connectEcommerceStore("org_1", {
    provider: "custom_ecommerce",
    storeUrl: "https://93.184.216.34",
    storeName: "Custom Mall",
    platformLabel: "Magento",
    productsEndpoint: "/api/custom-products",
    ordersEndpoint: "/api/custom-orders",
    accessToken: "secret_api_key",
    mode: "api",
  });
  assert.equal(custom.connected, true);
  assert.equal(custom.platformLabel, "Magento");
  assert.equal(stored.length, 3);
});

test("fetchEcommerceCatalog & lookupEcommerceOrder query live connected Shopify stores", async (context) => {
  const shopCreds = encryptSecret(JSON.stringify({ shop: "brand-live.myshopify.com", accessToken: "shpat_live" }));

  context.mock.method(ProviderIntegrationModel, "exists", async () => ({ _id: "int_1" }));
  context.mock.method(ProviderIntegrationModel, "findOne", () => ({
    select: async () => ({
      ownerId: "org_2",
      provider: "shopify",
      status: "connected",
      accountId: "brand-live.myshopify.com",
      metadata: { authMode: "token" },
      secretEncrypted: shopCreds,
    }),
  }));

  context.mock.method(globalThis, "fetch", async (_input: URL | RequestInfo, init?: RequestInit) => {
    const body = String(init?.body || "");
    if (body.includes("VozonShopifyOrderLookup")) {
      return new Response(
        JSON.stringify({
          data: {
            shop: { name: "Brand Live" },
            orders: {
              edges: [
                {
                  node: {
                    id: "gid://shopify/Order/55",
                    name: "#1055",
                    createdAt: "2026-11-28T10:00:00Z",
                    displayFinancialStatus: "PAID",
                    displayFulfillmentStatus: "FULFILLED",
                    currentTotalPriceSet: { shopMoney: { amount: "2999.00", currencyCode: "INR" } },
                    customer: { displayName: "Aarav", phone: "+919876543210" },
                    lineItems: { edges: [{ node: { title: "Pro Hoodie", quantity: 1 } }] },
                    fulfillments: [{ trackingInfo: [{ number: "BLR-992", url: "https://track.example.com/BLR-992" }] }],
                  },
                },
              ],
            },
          },
        }),
        { status: 200 },
      );
    }
    return new Response(
      JSON.stringify({
        data: {
          shop: { name: "Brand Live", myshopifyDomain: "brand-live.myshopify.com", primaryDomain: { url: "https://brand-live.myshopify.com" } },
          products: {
            edges: [
              {
                node: {
                  id: "gid://shopify/Product/1",
                  title: "Pro Hoodie",
                  handle: "pro-hoodie",
                  status: "ACTIVE",
                  onlineStoreUrl: "https://brand-live.myshopify.com/products/pro-hoodie",
                  priceRangeV2: { minVariantPrice: { amount: "2999.00", currencyCode: "INR" } },
                },
              },
            ],
          },
          orders: { edges: [] },
        },
      }),
      { status: 200 },
    );
  });

  const catalog = await fetchEcommerceCatalog("org_2", { provider: "shopify", limit: 3 });
  assert.equal(catalog.storeName, "Brand Live");
  assert.equal(catalog.products.length, 1);
  assert.equal(catalog.products[0].title, "Pro Hoodie");

  const orderRes = await lookupEcommerceOrder("org_2", { provider: "shopify", orderNumber: "#1055" });
  assert.equal(orderRes.order?.orderNumber, "#1055");
  assert.equal(orderRes.order?.fulfillmentStatus, "FULFILLED");
  assert.equal(orderRes.order?.trackingNumber, "BLR-992");
});

test("buildWhatsAppFlowDraftFromPrompt produces positioned multi-branch DAG and simulateWhatsAppFlowStep executes multi-turn conversation", async (context) => {
  context.mock.method(ProviderIntegrationModel, "exists", async () => null);
  context.mock.method(ProviderIntegrationModel, "find", () => ({
    sort: () => ({ lean: async () => [] }),
  }));

  const draft = await buildWhatsAppFlowDraftFromPrompt("Shopify catalog browser and live order tracking", {
    preferredStore: "shopify",
  });
  assert.ok(draft.nodes.length >= 4);
  assert.ok(draft.nodes.every((n) => typeof n.x === "number" && typeof n.y === "number"));
  assert.equal(draft.nodes[0].type, "trigger");

  const flowNodes: WhatsAppFlowNodeDef[] = [
    { id: "t1", type: "trigger", title: "Start", description: "shop" },
    {
      id: "m1",
      type: "message",
      title: "Menu",
      description: "Welcome! Choose:",
      buttons: ["Browse Catalog", "Track Order"],
    },
    { id: "c1", type: "condition", title: "Choice", description: "Route", conditionMode: "reply" },
    { id: "f1", type: "form", title: "Ask Order", description: "Reply Order #" },
    { id: "a1", type: "action", title: "Lookup", description: "Check order", actionKind: "ecommerce_order_lookup" },
    { id: "m2", type: "message", title: "Order Found", description: "Order {{orderNumber}} status: {{fulfillmentStatus}}" },
    { id: "a2", type: "action", title: "Catalog", description: "Catalog", actionKind: "ecommerce_catalog" },
  ];
  const flowEdges = [
    { from: "t1", to: "m1" },
    { from: "m1", to: "c1" },
    { from: "c1", to: "f1", caseLabel: "Track Order", matchKeywords: "track,order" },
    { from: "c1", to: "a2", caseLabel: "Default", matchKeywords: "default" },
    { from: "f1", to: "a1" },
    { from: "a1", to: "m2" },
  ];

  // Turn 1: Trigger -> Welcome Menu -> pause at Condition c1
  const turn1 = await simulateWhatsAppFlowStep(
    "org_sim",
    { name: "Shop Flow", nodes: flowNodes, edges: flowEdges },
    { messageText: "shop", contactName: "Priya" },
  );
  assert.equal(turn1.awaitingNodeId, "c1");
  assert.equal(turn1.buttons.length, 2);

  // Turn 2: Tap "Track Order" -> Form f1 asks for Order ID
  const turn2 = await simulateWhatsAppFlowStep(
    "org_sim",
    { name: "Shop Flow", nodes: flowNodes, edges: flowEdges },
    { messageText: "Track Order", awaitingNodeId: turn1.awaitingNodeId, flowCtx: turn1.flowCtx },
  );
  assert.equal(turn2.awaitingNodeId, "f1");
  assert.ok(turn2.replyText.includes("Ask Order"));

  // Turn 3: Reply "#1044" -> Order lookup -> final substituted message
  const turn3 = await simulateWhatsAppFlowStep(
    "org_sim",
    { name: "Shop Flow", nodes: flowNodes, edges: flowEdges },
    { messageText: "#1044", awaitingNodeId: turn2.awaitingNodeId, flowCtx: turn2.flowCtx },
  );
  assert.equal(turn3.completed, true);
  assert.ok(turn3.replyText.includes("#1044"));
});

test("interactive property choice is captured before the numeric budget form", async () => {
  const nodes: WhatsAppFlowNodeDef[] = [
    { id: "start", type: "trigger", title: "Property", description: "property" },
    {
      id: "properties",
      type: "message",
      messageMode: "list",
      title: "Property menu",
      description: "Which property interests you?",
      listButtonText: "Choose Property",
      listSections: [{ title: "Residences", rows: [
        { id: "home", title: "2 BHK Smart Homes" },
        { id: "villa", title: "Independent Villas" },
      ] }],
    },
    { id: "budget", type: "form", title: "Budget", description: "Enter your budget in Lakhs", captureField: "budget", validationType: "number" },
    { id: "done", type: "message", title: "Done", description: "{{selectedOption}} at INR {{budget}}L" },
  ];
  const flow = { nodes, edges: [
    { from: "start", to: "properties" },
    { from: "properties", to: "budget" },
    { from: "budget", to: "done" },
  ] };

  const menu = await simulateWhatsAppFlowStep("org_test", flow, { messageText: "property" });
  assert.equal(menu.awaitingNodeId, "properties");
  assert.equal(menu.listSections?.[0]?.rows.length, 2);
  assert.ok(!menu.replyText.includes("Enter your budget"));

  const choice = await simulateWhatsAppFlowStep("org_test", flow, {
    messageText: "Independent Villas", awaitingNodeId: menu.awaitingNodeId, flowCtx: menu.flowCtx,
  });
  assert.equal(choice.awaitingNodeId, "budget");
  assert.equal(choice.flowCtx.selectedOption, "Independent Villas");
  assert.ok(choice.replyText.includes("Enter your budget"));
  assert.ok(!choice.replyText.includes("valid number"));

  const existingConversation = await simulateWhatsAppFlowStep("org_test", flow, {
    messageText: "Independent Villas", awaitingNodeId: "budget", flowCtx: {},
  });
  assert.equal(existingConversation.awaitingNodeId, "budget");
  assert.equal(existingConversation.flowCtx.selectedOption, "Independent Villas");
  assert.ok(existingConversation.replyText.includes("Enter your budget"));
  assert.ok(!existingConversation.replyText.includes("valid number"));

  const budget = await simulateWhatsAppFlowStep("org_test", flow, {
    messageText: "85", awaitingNodeId: choice.awaitingNodeId, flowCtx: choice.flowCtx,
  });
  assert.equal(budget.completed, true);
  assert.equal(budget.flowCtx.budget, "85");
  assert.ok(budget.replyText.includes("Independent Villas at INR 85L"));
});

test("live webhook runs an active property flow without an AI agent or AI auto-reply", async (context) => {
  const sent: Array<Record<string, unknown>> = [];
  const conversation = {
    _id: "conversation_live_test",
    contactName: "Alex",
    mode: "human",
    unreadCount: 0,
    activeFlowId: "",
    activeFlowNodeId: "",
    activeFlowContext: {} as Record<string, string>,
    save: async () => undefined,
  };
  const flow = {
    _id: "flow_live_test",
    ownerId: "org_live_test",
    name: "Property Qualifier",
    status: "active",
    triggerType: "keyword",
    triggerKeyword: "property",
    phoneNumberId: "phone_live_test",
    executionCount: 0,
    nodes: [
      { id: "start", type: "trigger", title: "Start", description: "property" },
      { id: "menu", type: "message", messageMode: "list", title: "Homes", description: "Choose a home", listButtonText: "Choose Property",
        listSections: [{ title: "Residences", rows: [{ id: "villa", title: "Independent Villas" }] }] },
      { id: "budget", type: "form", title: "Budget", description: "Enter budget in Lakhs", captureField: "budget", validationType: "number" },
      { id: "done", type: "message", title: "Done", description: "{{selectedOption}}: INR {{budget}}L" },
    ] as WhatsAppFlowNodeDef[],
    edges: [{ from: "start", to: "menu" }, { from: "menu", to: "budget" }, { from: "budget", to: "done" }],
    save: async () => undefined,
  };
  const integration = {
    ownerId: "org_live_test",
    secretEncrypted: encryptSecret("test_meta_token"),
  };

  context.mock.method(ProviderIntegrationModel, "findOne", () => ({ select: async () => integration }));
  context.mock.method(WhatsAppContactModel, "findOneAndUpdate", async () => null);
  context.mock.method(WhatsAppConversationModel, "findOne", async () => conversation);
  context.mock.method(WhatsAppMessageModel, "exists", async () => null);
  context.mock.method(WhatsAppMessageModel, "create", async () => ({}));
  context.mock.method(WhatsAppMessageModel, "find", () => ({ sort: () => ({ limit: () => ({ select: () => ({ lean: async () => [] }) }) }) }));
  context.mock.method(WhatsAppMessageModel, "findOne", () => ({ sort: async () => null }));
  context.mock.method(WhatsAppAgentConfigModel, "findOne", () => {
    const result = Promise.resolve(null) as Promise<null> & { lean: () => Promise<null> };
    result.lean = async () => null;
    return result;
  });
  context.mock.method(WhatsAppCustomAgentModel, "find", () => ({ sort: async () => [] }));
  context.mock.method(AutomationRunModel, "updateMany", async () => ({ modifiedCount: 0 }));
  context.mock.method(AutomationModel, "find", async () => []);
  context.mock.method(WhatsAppFlowModel, "exists", async () => ({ _id: flow._id }));
  context.mock.method(WhatsAppFlowModel, "find", async () => flow.status === "active" ? [flow] : []);
  context.mock.method(WhatsAppFlowModel, "findOne", async () => flow);
  context.mock.method(WhatsAppFlowModel, "updateOne", async () => ({}));
  context.mock.method(WhatsAppFormModel, "findOne", async () => null);
  context.mock.method(globalThis, "fetch", async (_url: URL | RequestInfo, init?: RequestInit) => {
    sent.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return new Response(JSON.stringify({ messages: [{ id: `sent_${sent.length}` }] }), { status: 200 });
  });

  const receive = async (message: Record<string, unknown>) => processWhatsAppInboundWebhook({
    object: "whatsapp_business_account",
    entry: [{ id: "waba_live_test", changes: [{ field: "messages", value: {
      metadata: { phone_number_id: "phone_live_test" },
      messages: [message],
    } }] }],
  });
  await receive({ id: "in_0", from: "919876543210", type: "text", text: { body: "hello" } });
  assert.equal(conversation.mode, "human");
  assert.equal(sent.length, 0);

  await receive({ id: "in_1", from: "919876543210", type: "text", text: { body: "property" } });
  assert.equal(conversation.activeFlowNodeId, "menu");
  assert.equal(conversation.mode, "ai");
  assert.equal((sent[0]?.interactive as { type?: string })?.type, "list");

  await receive({ id: "in_2", from: "919876543210", type: "interactive", interactive: {
    type: "list_reply", list_reply: { id: "villa", title: "Independent Villas" },
  } });
  assert.equal(conversation.activeFlowNodeId, "budget");
  assert.equal(conversation.activeFlowContext.selectedOption, "Independent Villas");
  assert.match(String((sent[1]?.text as { body?: string })?.body), /Enter budget in Lakhs/);

  await receive({ id: "in_3", from: "919876543210", type: "text", text: { body: "85" } });
  assert.equal(conversation.activeFlowNodeId, "");
  assert.match(String((sent[2]?.text as { body?: string })?.body), /Independent Villas: INR 85L/);

  // Conversations started before this fix may still be waiting at the form.
  conversation.activeFlowId = flow._id;
  conversation.activeFlowNodeId = "budget";
  conversation.activeFlowContext = {};
  await receive({ id: "in_4", from: "919876543210", type: "interactive", interactive: {
    type: "list_reply", list_reply: { id: "villa", title: "Independent Villas" },
  } });
  assert.equal(conversation.activeFlowNodeId, "budget");
  assert.equal(conversation.activeFlowContext.selectedOption, "Independent Villas");
  assert.match(String((sent[3]?.text as { body?: string })?.body), /Enter budget in Lakhs/);

  flow.status = "draft";
  conversation.activeFlowId = flow._id;
  conversation.activeFlowNodeId = "menu";
  conversation.activeFlowContext = { _previewFlow: "true" };
  await receive({ id: "in_5", from: "919876543210", type: "interactive", interactive: {
    type: "list_reply", list_reply: { id: "villa", title: "Independent Villas" },
  } });
  assert.equal(conversation.activeFlowNodeId, "budget");
  assert.equal(conversation.activeFlowContext._previewFlow, "true");
  assert.match(String((sent[4]?.text as { body?: string })?.body), /Enter budget in Lakhs/);
});

test("executeIncomingEcommerceFlowWebhook verifies secret and dispatches Meta WhatsApp message", async (context) => {
  let savedFlowExecs = 0;
  const mockFlowDoc = {
    _id: "flow_wh_1",
    ownerId: "org_wh",
    name: "Shopify Tracking Notify",
    status: "active",
    phoneNumberId: "waba_phone_1",
    ecommerceStoreProvider: "shopify",
    webhookSecret: "sec_123456",
    executionCount: 2,
    nodes: [
      { id: "t1", type: "trigger", title: "Order Fulfilled", description: "Webhook" },
      {
        id: "m1",
        type: "message",
        title: "Shipped Update",
        description: "Hi {{name}}, order {{orderNumber}} ({{orderTotal}}) shipped! Track: {{trackingUrl}}",
      },
    ] as WhatsAppFlowNodeDef[],
    edges: [{ from: "t1", to: "m1" }],
    save: async () => {
      savedFlowExecs = mockFlowDoc.executionCount;
    },
  };

  context.mock.method(WhatsAppFlowModel, "findById", async () => mockFlowDoc);

  await assert.rejects(
    () =>
      executeIncomingEcommerceFlowWebhook({
        flowId: "flow_wh_1",
        rawBody: Buffer.from(JSON.stringify({ phone: "+919876543210" })),
        headerSecret: "wrong",
      }),
    { message: "Invalid WhatsApp Flow webhook secret or signature." },
  );

  const waDoc = {
    ownerId: "org_wh",
    provider: "whatsapp",
    status: "connected",
    accountId: "waba_phone_1",
    metadata: { phoneNumberId: "waba_phone_1", isPrimary: true },
    secretEncrypted: encryptSecret("meta_tok_1"),
  };
  context.mock.method(ProviderIntegrationModel, "find", () => ({
    select: () => ({
      sort: async () => [waDoc],
    }),
  }));
  let previewConversation: (Record<string, unknown> & { mode: string; save: () => Promise<void> }) | null = null;
  context.mock.method(WhatsAppConversationModel, "findOne", async () => previewConversation);
  context.mock.method(WhatsAppConversationModel, "create", async (doc: Record<string, unknown>) => {
    previewConversation = { _id: "conv_1", mode: "ai", ...doc, save: async () => {} };
    return previewConversation;
  });
  context.mock.method(WhatsAppMessageModel, "create", async (doc: Record<string, unknown>) => doc);

  let sentPayload: Record<string, unknown> = {};
  context.mock.method(globalThis, "fetch", async (_input: URL | RequestInfo, init?: RequestInit) => {
    sentPayload = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    return new Response(JSON.stringify({ messages: [{ id: "wamid.test_99" }] }), { status: 200 });
  });

  const res = await executeIncomingEcommerceFlowWebhook({
    flowId: "flow_wh_1",
    rawBody: Buffer.from(
      JSON.stringify({
        customer_name: "Rohan",
        phone: "+919876543210",
        order_number: "#4402",
        total_price: "1999",
        currency: "INR",
        tracking_url: "https://track.example.com/4402",
      }),
    ),
    headerSecret: "sec_123456",
  });

  assert.equal(res.dispatched, true);
  assert.equal(res.messageId, "wamid.test_99");
  assert.equal(savedFlowExecs, 3);
  assert.ok(String((sentPayload.text as { body?: string })?.body || "").includes("Hi Rohan, order #4402"));
  assert.ok(String((sentPayload.text as { body?: string })?.body || "").includes("https://track.example.com/4402"));

  mockFlowDoc.nodes = [
    { id: "t1", type: "trigger", title: "Start", description: "hello" },
    { id: "intro", type: "message", title: "Welcome", description: "Welcome to the flow." },
    { id: "menu", type: "message", messageMode: "buttons", title: "Choose", description: "What would you like?", buttons: ["Book Visit", "Get Details"] },
    { id: "form", type: "form", title: "Details", description: "Tell us more." },
  ];
  mockFlowDoc.edges = [
    { from: "t1", to: "intro" },
    { from: "intro", to: "menu" },
    { from: "menu", to: "form" },
  ];
  if (previewConversation) previewConversation.mode = "human";
  const interactive = await executeIncomingEcommerceFlowWebhook({
    flowId: "flow_wh_1",
    rawBody: Buffer.from(JSON.stringify({ phone: "+919876543210", customer_name: "Rohan" })),
    headerSecret: "sec_123456",
    resetConversationMode: true,
  });
  assert.equal(interactive.awaitingNodeId, "menu");
  assert.equal(previewConversation?.mode, "ai");
  assert.equal(sentPayload.type, "interactive");
  assert.equal((sentPayload.interactive as { type?: string })?.type, "button");
  assert.equal(((sentPayload.interactive as { action?: { buttons?: unknown[] } })?.action?.buttons || []).length, 2);

  mockFlowDoc.status = "draft";
  await assert.rejects(() => executeIncomingEcommerceFlowWebhook({
    flowId: "flow_wh_1",
    rawBody: Buffer.from(JSON.stringify({ phone: "+919876543210" })),
    headerSecret: "sec_123456",
  }), { message: /paused or draft/ });
  const draftPreview = await executeIncomingEcommerceFlowWebhook({
    flowId: "flow_wh_1",
    rawBody: Buffer.from(JSON.stringify({ phone: "+919876543210" })),
    headerSecret: "sec_123456",
    allowDraftPreview: true,
  });
  assert.equal(draftPreview.awaitingNodeId, "menu");
  assert.equal((previewConversation?.activeFlowContext as Record<string, string>)?._previewFlow, "true");
});

test("buildWhatsAppSendOptionsForMessage serializes interactive list, cta_url, and template payloads", () => {
  const listBuilt = buildWhatsAppSendOptionsForMessage({
    bodyText: "Choose a department",
    primaryMessageNode: {
      id: "m_list",
      type: "message",
      title: "Departments",
      description: "Choose a department",
      messageMode: "list",
      headerText: "Clinic Triage",
      footerText: "Replies instant 24x7",
      listButtonText: "Pick Slot",
      listSections: [
        {
          title: "Doctors",
          rows: [{ id: "cardio", title: "Cardiology", description: "Heart care" }],
        },
      ],
    },
    buttonOptions: [],
    flowCtx: {},
    contactName: "Neha",
    contactPhone: "+919876543210",
    inboundText: "hi",
  });

  assert.equal(listBuilt.sendOptions.type, "interactive");
  assert.equal(listBuilt.sendOptions.interactive?.type, "list");
  assert.equal(listBuilt.sendOptions.interactive?.action.button, "Pick Slot");
  assert.equal(listBuilt.sendOptions.interactive?.action.sections?.[0]?.rows[0]?.title, "Cardiology");

  const longButtonBuilt = buildWhatsAppSendOptionsForMessage({
    bodyText: `${"Intro text. ".repeat(110)}Choose an option:`,
    primaryMessageNode: { id: "m_buttons", type: "message", title: "Menu", description: "Choose an option", messageMode: "buttons" },
    buttonOptions: [{ id: "yes", title: "Yes" }, { id: "no", title: "No" }],
    flowCtx: {},
    contactName: "Neha",
    contactPhone: "+919876543210",
    inboundText: "hi",
  });
  assert.equal(longButtonBuilt.sendOptions.interactive?.type, "button");
  assert.equal(longButtonBuilt.sendOptions.interactive?.body.text.length, 1024);
  assert.ok(longButtonBuilt.sendOptions.interactive?.body.text.endsWith("Choose an option:"));

  const ctaBuilt = buildWhatsAppSendOptionsForMessage({
    bodyText: "Track your order",
    primaryMessageNode: {
      id: "m_cta",
      type: "message",
      title: "CTA",
      description: "Track",
      messageMode: "cta_url",
      ctaLabel: "Open Tracker",
      ctaUrl: "https://shop.example.com/orders/{{orderNumber}}",
    },
    buttonOptions: [],
    flowCtx: { orderNumber: "1055" },
    contactName: "Neha",
    contactPhone: "+919876543210",
    inboundText: "track",
  });
  assert.equal(ctaBuilt.sendOptions.interactive?.type, "cta_url");
  assert.equal(ctaBuilt.sendOptions.interactive?.action.parameters?.url, "https://shop.example.com/orders/1055");

  const tplBuilt = buildWhatsAppSendOptionsForMessage({
    bodyText: "Template fallback",
    primaryMessageNode: {
      id: "m_tpl",
      type: "message",
      title: "Tpl",
      description: "",
      messageMode: "template",
      templateName: "order_utility_v2",
      templateLanguage: "en_US",
      templateVariables: "{{name}}, {{orderNumber}}",
    },
    buttonOptions: [],
    flowCtx: { orderNumber: "#44" },
    contactName: "Neha",
    contactPhone: "+919876543210",
    inboundText: "hi",
  });
  assert.equal(tplBuilt.sendOptions.type, "template");
  assert.equal(tplBuilt.sendOptions.template?.name, "order_utility_v2");
  assert.deepEqual(tplBuilt.templatePreview?.variables, ["Neha", "#44"]);
});

test("validateFormInput & simulateWhatsAppFlowStep enforce retry validation and delay fast-forward", async (context) => {
  context.mock.method(ProviderIntegrationModel, "exists", async () => null);
  context.mock.method(ProviderIntegrationModel, "find", () => ({
    sort: () => ({ lean: async () => [] }),
  }));

  const emailBad = validateFormInput(
    { validationType: "email", validationErrorPrompt: "Bad email address." },
    "not-an-email",
  );
  assert.equal(emailBad.valid, false);
  assert.equal(emailBad.errorMessage, "Bad email address.");

  const emailGood = validateFormInput({ validationType: "email" }, "  VIP@Company.COM ");
  assert.equal(emailGood.valid, true);
  assert.equal(emailGood.normalized, "vip@company.com");

  const flowDef = {
    triggerType: "keyword",
    triggerKeyword: "syllabus",
    nodes: [
      { id: "t1", type: "trigger", title: "Start", description: "Trigger" },
      {
        id: "f_email",
        type: "form",
        title: "Ask Email",
        description: "Reply with your email to unlock brochure",
        captureField: "leadEmail",
        validationType: "email" as const,
        validationErrorPrompt: "Please share a valid email like name@domain.com",
      },
      {
        id: "d1",
        type: "delay",
        title: "Wait 15m",
        description: "Nudge after 15 mins",
        delayValue: 15,
        delayUnit: "minutes" as const,
      },
      {
        id: "m_follow",
        type: "message",
        title: "Sent Syllabus",
        description: "Sent syllabus to {{leadEmail}}!",
      },
    ] satisfies WhatsAppFlowNodeDef[],
    edges: [
      { from: "t1", to: "f_email" },
      { from: "f_email", to: "d1" },
      { from: "d1", to: "m_follow" },
    ],
  };

  const step1 = await simulateWhatsAppFlowStep("org_sim", flowDef, {
    messageText: "syllabus",
  });
  assert.equal(step1.awaitingNodeId, "f_email");

  const step2Invalid = await simulateWhatsAppFlowStep("org_sim", flowDef, {
    messageText: "invalid-text",
    awaitingNodeId: step1.awaitingNodeId,
    flowCtx: step1.flowCtx,
  });
  assert.equal(step2Invalid.awaitingNodeId, "f_email");
  assert.ok(step2Invalid.replyText.includes("Please share a valid email"));

  const step3Valid = await simulateWhatsAppFlowStep("org_sim", flowDef, {
    messageText: "student@uni.edu",
    awaitingNodeId: step2Invalid.awaitingNodeId,
    flowCtx: step2Invalid.flowCtx,
  });
  assert.equal(step3Valid.flowCtx.leadEmail, "student@uni.edu");
  assert.equal(step3Valid.awaitingNodeId, "d1");
  assert.equal(step3Valid.awaitingNodeType, "delay");

  const step4Wake = await simulateWhatsAppFlowStep("org_sim", flowDef, {
    messageText: "",
    awaitingNodeId: step3Valid.awaitingNodeId,
    fastForwardDelay: true,
    flowCtx: step3Valid.flowCtx,
  });
  assert.equal(step4Wake.completed, true);
  assert.ok(step4Wake.replyText.includes("Sent syllabus to student@uni.edu!"));
});

test("executeTwoWayApiNode blocks SSRF and extracts JSON response variables", async (context) => {
  await assert.rejects(() =>
    executeTwoWayApiNode(
      { webhookUrl: "https://127.0.0.1/internal", apiMethod: "GET" },
      {},
      { contactName: "Sam", contactPhone: "+919876543210", inboundText: "check" },
    ),
  );

  context.mock.method(globalThis, "fetch", async (_input: URL | RequestInfo, init?: RequestInit) => {
    const parsedBody = JSON.parse(String(init?.body || "{}")) as { phone?: string };
    assert.equal(parsedBody.phone, "+919876543210");
    return new Response(
      JSON.stringify({ data: { eligible: "approved", limitAmount: 250000 } }),
      { status: 200 },
    );
  });

  const ctx: Record<string, string> = {};
  const apiRes = await executeTwoWayApiNode(
    {
      webhookUrl: "https://1.1.1.1/eligibility",
      apiMethod: "POST",
      apiBodyTemplate: '{"phone":"{{phone}}"}',
      responseMappings: [
        { jsonPath: "data.eligible", variableName: "eligibilityStatus" },
        { jsonPath: "data.limitAmount", variableName: "creditLimit" },
      ],
    },
    ctx,
    { contactName: "Sam", contactPhone: "+919876543210", inboundText: "check" },
  );

  assert.equal(apiRes.ok, true);
  assert.equal(ctx._lastApiOk, "true");
  assert.equal(ctx.eligibilityStatus, "approved");
  assert.equal(ctx.creditLimit, "250000");
});

test("processDueWhatsAppFlowDelays claims due conversations and sends delayed messages", async (context) => {
  let savedConv = false;
  const mockConv = {
    _id: "conv_delay_1",
    ownerId: "org_delay",
    contactPhone: "+919876543210",
    contactName: "Priya",
    recipientPhoneNumberId: "waba_phone_1",
    activeFlowId: "flow_delay_1",
    activeFlowNodeId: "delay_1",
    activeFlowContext: { couponCode: "SAVE10" },
    flowResumeAt: null as Date | null,
    lastMessageText: "",
    lastMessageTimestamp: new Date(),
    mode: "ai",
    save: async () => {
      savedConv = true;
    },
  };

  let claimCall = 0;
  context.mock.method(WhatsAppConversationModel, "findOneAndUpdate", async () => {
    claimCall += 1;
    return claimCall === 1 ? mockConv : null;
  });

  context.mock.method(WhatsAppFlowModel, "findOne", async () => ({
    _id: "flow_delay_1",
    ownerId: "org_delay",
    status: "active",
    phoneNumberId: "waba_phone_1",
    nodes: [
      { id: "delay_1", type: "delay", title: "Wait 30m", description: "Wait", delayValue: 30, delayUnit: "minutes" },
      { id: "msg_nudge", type: "message", title: "Nudge", description: "Hi {{name}}, your {{couponCode}} expires soon!" },
    ],
    edges: [{ from: "delay_1", to: "msg_nudge" }],
  }));

  context.mock.method(ProviderIntegrationModel, "find", () => ({
    select: () => ({
      sort: async () => [
        {
          ownerId: "org_delay",
          provider: "whatsapp",
          status: "connected",
          accountId: "waba_phone_1",
          metadata: { phoneNumberId: "waba_phone_1", isPrimary: true },
          secretEncrypted: encryptSecret("meta_tok_delay"),
        },
      ],
    }),
  }));
  context.mock.method(WhatsAppMessageModel, "create", async (doc: Record<string, unknown>) => doc);

  let sentBody = "";
  context.mock.method(globalThis, "fetch", async (_input: URL | RequestInfo, init?: RequestInit) => {
    const payload = JSON.parse(String(init?.body || "{}")) as { text?: { body?: string } };
    sentBody = payload.text?.body || "";
    return new Response(JSON.stringify({ messages: [{ id: "wamid.delay_1" }] }), { status: 200 });
  });

  const res = await processDueWhatsAppFlowDelays(10);
  assert.equal(res.processed, 1);
  assert.equal(savedConv, true);
  assert.equal(mockConv.activeFlowId, "");
  assert.ok(sentBody.includes("Hi Priya, your SAVE10 expires soon!"));
});

test("registerStoreWebhooksForFlow auto-subscribes Shopify store topics to signed flow webhook", async (context) => {
  const shopCreds = encryptSecret(JSON.stringify({ shop: "acme-live.myshopify.com", accessToken: "shpat_live" }));
  context.mock.method(ProviderIntegrationModel, "exists", async () => ({ _id: "int_shop" }));
  context.mock.method(ProviderIntegrationModel, "findOne", () => ({
    select: async () => ({
      ownerId: "org_reg",
      provider: "shopify",
      status: "connected",
      accountId: "acme-live.myshopify.com",
      metadata: { authMode: "token", storeName: "Acme Shopify" },
      secretEncrypted: shopCreds,
    }),
  }));

  const registeredTopics: string[] = [];
  context.mock.method(globalThis, "fetch", async (_input: URL | RequestInfo, init?: RequestInit) => {
    const parsed = JSON.parse(String(init?.body || "{}")) as { variables?: { topic?: string; callbackUrl?: string } };
    if (parsed.variables?.topic) registeredTopics.push(parsed.variables.topic);
    return new Response(
      JSON.stringify({
        data: {
          webhookSubscriptionCreate: {
            webhookSubscription: { id: `gid://shopify/WebhookSubscription/${registeredTopics.length}` },
            userErrors: [],
          },
        },
      }),
      { status: 200 },
    );
  });

  const reg = await registerStoreWebhooksForFlow("org_reg", {
    provider: "shopify",
    webhookUrl: "https://93.184.216.34/api/webhooks/whatsapp-flow/f1?secret=sec_1",
    topics: ["ORDERS_CREATE", "CHECKOUTS_CREATE"],
  });

  assert.equal(reg.provider, "shopify");
  assert.equal(reg.registered.length, 2);
  assert.deepEqual(registeredTopics, ["ORDERS_CREATE", "CHECKOUTS_CREATE"]);
});

test("processDueWhatsAppFlowDelays runs post-delay action nodes (tag phoneNumber + handover)", async (context) => {
  const mockConv = {
    _id: "conv_delay_act",
    ownerId: "org_delay_act",
    contactPhone: "+919876543210",
    contactName: "Maya",
    recipientPhoneNumberId: "waba_phone_1",
    activeFlowId: "flow_delay_act",
    activeFlowNodeId: "delay_1",
    activeFlowContext: {},
    flowResumeAt: null as Date | null,
    flowWaitCancelOnReply: true,
    lastMessageText: "",
    lastMessageTimestamp: new Date(),
    mode: "ai",
    save: async () => {},
  };

  let claimCount = 0;
  context.mock.method(WhatsAppConversationModel, "findOneAndUpdate", async () => {
    claimCount += 1;
    return claimCount === 1 ? mockConv : null;
  });

  const flowDoc = {
    _id: "flow_delay_act",
    ownerId: "org_delay_act",
    name: "VIP Handover Flow",
    status: "active",
    phoneNumberId: "waba_phone_1",
    nodes: [
      { id: "delay_1", type: "delay", title: "Wait 10m", description: "Wait", delayValue: 10, delayUnit: "minutes" },
      { id: "act_tag", type: "action", actionKind: "tag_contact", tagValue: "vip_lead", title: "Tag VIP", description: "Tag" },
      { id: "act_hand", type: "action", actionKind: "handover", title: "Handover Specialist", description: "Transfer" },
      { id: "msg_done", type: "message", title: "Connected", description: "Passing you to {{name}} advisor!" },
    ],
    edges: [
      { from: "delay_1", to: "act_tag" },
      { from: "act_tag", to: "act_hand" },
      { from: "act_hand", to: "msg_done" },
    ],
  };

  context.mock.method(WhatsAppFlowModel, "findOne", async () => flowDoc);
  context.mock.method(WhatsAppFlowModel, "updateOne", async () => ({ acknowledged: true }));
  context.mock.method(ProviderIntegrationModel, "find", () => ({
    select: () => ({
      sort: async () => [
        {
          ownerId: "org_delay_act",
          provider: "whatsapp",
          status: "connected",
          accountId: "waba_phone_1",
          metadata: { phoneNumberId: "waba_phone_1", isPrimary: true },
          secretEncrypted: encryptSecret("meta_tok_delay"),
        },
      ],
    }),
  }));
  context.mock.method(WhatsAppMessageModel, "create", async (doc: Record<string, unknown>) => doc);
  context.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({ messages: [{ id: "wamid.ok" }] }), { status: 200 }));

  const tagFilterQueries: Array<Record<string, unknown>> = [];
  const { WhatsAppContactModel } = await import("../src/models/WhatsAppEntities.js");
  context.mock.method(WhatsAppContactModel, "updateOne", async (filter: Record<string, unknown>) => {
    tagFilterQueries.push(filter);
    return { acknowledged: true };
  });

  const out = await processDueWhatsAppFlowDelays(10);
  assert.equal(out.processed, 1);
  assert.equal(mockConv.mode, "human");
  assert.equal(tagFilterQueries[0]?.phoneNumber, "+919876543210");
});
