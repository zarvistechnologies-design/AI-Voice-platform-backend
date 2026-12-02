import assert from "node:assert/strict";
import test from "node:test";

import {
  analyzeCallLead,
  DEFAULT_LEAD_ANALYZER_PROMPT,
  localLeadAnalysis,
  normalizeLeadAnalysisPayload,
  sanitizeExtractedDetails,
} from "../src/services/leadAnalyzerService.js";

test("normalizeLeadAnalysisPayload normalizes temperature, score, and dynamic extractedDetails", () => {
  const result = normalizeLeadAnalysisPayload({
    temperature: "HOT LEAD",
    score: 120,
    summary: "Caller wants a 3BHK visit tomorrow.",
    reason: "Confirmed budget and visit date.",
    extractedDetails: {
      "property type": "3BHK Apartment",
      budget: "₹1.8 Cr",
      empty_field: "",
      null_field: null,
      none_text: "N/A",
    },
  });

  assert.equal(result.temperature, "hot");
  assert.equal(result.score, 100);
  assert.equal(result.summary, "Caller wants a 3BHK visit tomorrow.");
  assert.deepEqual(result.extractedDetails, {
    property_type: "3BHK Apartment",
    budget: "₹1.8 Cr",
  });
});

test("sanitizeExtractedDetails drops empty/null noise and preserves scalars and arrays", () => {
  const cleaned = sanitizeExtractedDetails({
    caller_name: "Rohan",
    budget_inr: 2500000,
    wants_demo: true,
    preferred_cities: ["Pune", "Mumbai"],
    ignored_null: null,
    ignored_unknown: "unknown",
  });

  assert.deepEqual(cleaned, {
    caller_name: "Rohan",
    budget_inr: 2500000,
    wants_demo: true,
    preferred_cities: "Pune, Mumbai",
  });
});

test("localLeadAnalysis classifies hot, warm, and cold transcripts accurately", () => {
  const hot = localLeadAnalysis(
    "assistant: Hello\nuser: My name is Priya, my budget is 50 lakh and I want to book a demo tomorrow.",
  );
  assert.equal(hot.temperature, "hot");
  assert.ok(hot.score >= 75);
  assert.equal(hot.extractedDetails.caller_name, "Priya");
  assert.equal(hot.extractedDetails.timeline, "tomorrow");

  const warm = localLeadAnalysis(
    "assistant: Hello\nuser: Please send details on WhatsApp, I will check and follow up next week.",
  );
  assert.equal(warm.temperature, "warm");
  assert.ok(warm.score >= 40 && warm.score < 75);

  const cold = localLeadAnalysis(
    "assistant: Hello\nuser: Not interested, please do not call again.",
  );
  assert.equal(cold.temperature, "cold");
  assert.ok(cold.score < 40);
});

test("analyzeCallLead uses default prompt when custom prompt is empty", async () => {
  const res = await analyzeCallLead("assistant: Hi\nuser: No thanks, not interested.", "");
  assert.equal(res.temperature, "cold");
  assert.ok(DEFAULT_LEAD_ANALYZER_PROMPT.includes("Hot"));
});
