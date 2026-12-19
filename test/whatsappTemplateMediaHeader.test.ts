import assert from "node:assert/strict";
import { after, test } from "node:test";

import { whatsAppTemplateIssues } from "../src/services/automationDefinitionService.js";
import { closeDashboardCache } from "../src/services/dashboardCacheService.js";
import { buildWhatsAppSendOptionsForMessage } from "../src/services/whatsappFlowBuilderService.js";
import { buildWhatsAppTemplateComponents } from "../src/services/whatsappService.js";

after(() => closeDashboardCache());

test("buildWhatsAppTemplateComponents attaches image header before body parameters", () => {
  const built = buildWhatsAppTemplateComponents({
    headerFormat: "IMAGE",
    headerMediaUrl: "https://res.cloudinary.com/demo/image/upload/poster.jpg",
    bodyVariables: ["Romit", "Ambuja Utalika"],
  });

  assert.equal(built.usesMediaHeader, true);
  assert.equal(built.resolvedHeaderMediaUrl, "https://res.cloudinary.com/demo/image/upload/poster.jpg");
  assert.deepEqual(built.components, [
    {
      type: "header",
      parameters: [{ type: "image", image: { link: "https://res.cloudinary.com/demo/image/upload/poster.jpg" } }],
    },
    {
      type: "body",
      parameters: [
        { type: "text", text: "Romit" },
        { type: "text", text: "Ambuja Utalika" },
      ],
    },
  ]);
});

test("whatsAppTemplateIssues accepts IMAGE header templates when media URL or Meta example handle is present", () => {
  const baseNode = {
    id: "wa_1",
    type: "whatsapp" as const,
    title: "Send Brochure",
    x: 100,
    y: 100,
    config: {
      messageMode: "template",
      templateName: "prop_ambuja_utalika",
      language: "en_US",
      headerMediaUrl: "https://res.cloudinary.com/o8vjxqcn/image/upload/v1797412963/vozon/white-label/pp_utalika.jpg",
    },
  };
  const metaTemplate = {
    name: "prop_ambuja_utalika",
    language: "en_US",
    status: "APPROVED",
    components: [
      { type: "HEADER", format: "IMAGE" },
      { type: "BODY", text: "Ambuja Utalika details" },
      { type: "BUTTONS", buttons: [{ type: "QUICK_REPLY", text: "Talk to Expert" }] },
    ],
  };

  assert.deepEqual(whatsAppTemplateIssues(baseNode, metaTemplate), []);

  const missingUrlNode = {
    ...baseNode,
    config: { messageMode: "template", templateName: "prop_ambuja_utalika", language: "en_US" },
  };
  assert.equal(whatsAppTemplateIssues(missingUrlNode, metaTemplate).length, 1);
});

test("buildWhatsAppSendOptionsForMessage includes image header parameter in Flow Builder template mode", () => {
  const built = buildWhatsAppSendOptionsForMessage({
    bodyText: "Brochure",
    primaryMessageNode: {
      id: "m1",
      type: "message",
      title: "Brochure",
      messageMode: "template",
      templateName: "prop_meghmani",
      templateLanguage: "en_US",
      mediaType: "image",
      mediaUrl: "https://res.cloudinary.com/o8vjxqcn/image/upload/v1797412968/vozon/white-label/pp_meghmani.jpg",
    },
    buttonOptions: [],
    flowCtx: {},
    contactName: "Saurabh",
    contactPhone: "+919876543210",
    inboundText: "meghmani",
  });

  assert.equal(built.sendOptions.type, "template");
  assert.deepEqual(built.sendOptions.template?.components, [
    {
      type: "header",
      parameters: [
        {
          type: "image",
          image: { link: "https://res.cloudinary.com/o8vjxqcn/image/upload/v1797412968/vozon/white-label/pp_meghmani.jpg" },
        },
      ],
    },
  ]);
});
