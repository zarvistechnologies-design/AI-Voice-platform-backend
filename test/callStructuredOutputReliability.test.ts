import assert from "node:assert/strict";
import { after, test } from "node:test";

import {
  extractCallerTranscript,
  localStructuredOutput,
  normalizeStructuredOutput,
} from "../src/services/callIntelligenceService.js";
import { closeDashboardCache } from "../src/services/dashboardCacheService.js";

after(() => closeDashboardCache());

const shubhLoanFields = [
  {
    key: "outcome",
    label: "Outcome",
    type: "enum" as const,
    options: ["qualified", "follow_up", "resolved", "missed", "not_interested"],
  },
  {
    key: "priority",
    label: "Priority",
    type: "enum" as const,
    options: ["low", "medium", "high", "urgent"],
  },
  {
    key: "ai_status",
    label: "ai_status",
    type: "enum" as const,
    options: [
      "Interested / Callback Requested",
      "Interested Not Qualified",
      "Cut After Pitch",
      "No Response",
      "Not Interested",
      "Wrong Number",
      "Voicemail",
      "DND",
    ],
  },
  {
    key: "loan_needed_in",
    label: "loan_needed_in",
    type: "enum" as const,
    options: [
      "Immediately",
      "Within 7 days",
      "Within 15 days",
      "Within 30 days",
      "After 30 days",
      "Not decided",
      "Not asked",
    ],
  },
  {
    key: "use_of_fund",
    label: "use_of_fund",
    type: "string" as const,
    options: [],
  },
  {
    key: "fund_category",
    label: "fund_category",
    type: "enum" as const,
    options: ["Business", "Personal", "Not mentioned"],
  },
  {
    key: "senior_callback_agreed",
    label: "senior_callback_agreed",
    type: "enum" as const,
    options: ["Yes", "No", "Not asked"],
  },
  {
    key: "call_summary",
    label: "call_summary",
    type: "string" as const,
    options: [],
  },
];

test("extractCallerTranscript ignores assistant and system pitch lines", () => {
  const transcript = [
    "user: Okay",
    "assistant: क्या मेरी बात सौरभ जी से हो रही है?",
    "user: Twenty",
    "assistant: ICICI BANK से twenty-five lakh तक का loan मिल सकता है, personal या business use के लिए। क्या आप interested हैं?",
  ].join("\n");

  assert.equal(extractCallerTranscript(transcript), "Okay Twenty");
});

test("localStructuredOutput never defaults enums to options[0] or matches assistant speech", () => {
  const transcript = [
    "user: Okay",
    "assistant: क्या मेरी बात सौरभ जी से हो रही है?",
    "assistant: Hello, namaste, main Shubh bol raha hoon.",
    "user: Twenty",
    "assistant: सौरभ जी, आपकी car के relation के base पे ICICI BANK से twenty-five lakh तक का top-up personal loan मिल सकता है, personal या business use के लिए। क्या आप interested हैं?",
  ].join("\n");

  const result = localStructuredOutput(transcript, shubhLoanFields, {
    status: "completed",
    durationSeconds: 32,
  });

  assert.equal(result.outcome, "missed");
  assert.equal(result.priority, "low");
  assert.equal(result.ai_status, "No Response");
  assert.equal(result.loan_needed_in, "Not asked");
  assert.equal(result.fund_category, "Not mentioned");
  assert.equal(result.senior_callback_agreed, "Not asked");
  assert.equal(result.use_of_fund, "");
});

test("localStructuredOutput returns null when enum has no neutral fallback option", () => {
  const fields = [
    {
      key: "plan_tier",
      label: "Plan Tier",
      type: "enum" as const,
      options: ["Enterprise", "Growth", "Starter"],
    },
  ];
  const result = localStructuredOutput("user: hello\nassistant: would you like Enterprise?", fields, {});
  assert.equal(result.plan_tier, null);
});

test("normalizeStructuredOutput canonicalizes options and maps invalid/null enum values to neutral options", () => {
  const normalized = normalizeStructuredOutput(
    {
      outcome: "MISSED",
      priority: null,
      ai_status: "invalid value",
      loan_needed_in: "",
      use_of_fund: "null",
      fund_category: "not mentioned",
      senior_callback_agreed: null,
      call_summary: "  Caller said only Okay and Twenty before call ended. ",
    },
    shubhLoanFields,
  );

  assert.equal(normalized.outcome, "missed");
  assert.equal(normalized.priority, null);
  assert.equal(normalized.ai_status, "No Response");
  assert.equal(normalized.loan_needed_in, "Not asked");
  assert.equal(normalized.use_of_fund, "");
  assert.equal(normalized.fund_category, "Not mentioned");
  assert.equal(normalized.senior_callback_agreed, "Not asked");
  assert.equal(normalized.call_summary, "Caller said only Okay and Twenty before call ended.");
});
