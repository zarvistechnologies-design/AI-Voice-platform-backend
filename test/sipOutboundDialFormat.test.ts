import assert from "node:assert/strict";
import test from "node:test";

import { formatSipOutboundDestination, resolveSipOutboundFromNumber } from "../src/utils/phoneNumber.js";

test("formatSipOutboundDestination keeps E.164 when no override or e164 is configured", () => {
  assert.equal(formatSipOutboundDestination("+917738760590"), "+917738760590");
  assert.equal(
    formatSipOutboundDestination("+917738760590", { outboundDialFormat: "e164" }),
    "+917738760590",
  );
});

test("formatSipOutboundDestination strips leading plus for strip_plus format", () => {
  assert.equal(
    formatSipOutboundDestination("+917738760590", { outboundDialFormat: "strip_plus" }),
    "917738760590",
  );
  assert.equal(
    formatSipOutboundDestination("+917300655336", { outboundDialFormat: "strip_plus" }),
    "917300655336",
  );
});

test("resolveSipOutboundFromNumber overrides From only when configured", () => {
  assert.equal(resolveSipOutboundFromNumber("+918071028819"), "+918071028819");
  assert.equal(resolveSipOutboundFromNumber("+918071028819", ""), "+918071028819");
  assert.equal(resolveSipOutboundFromNumber("+918071028819", " 32960 "), "32960");
});

test("formatSipOutboundDestination formats domestic numbers as 10 digits for national_10", () => {
  assert.equal(
    formatSipOutboundDestination("+917738760590", {
      fromNumber: "+918071208394",
      outboundDialFormat: "national_10",
    }),
    "7738760590",
  );
  assert.equal(
    formatSipOutboundDestination("+917300655336", {
      outboundDialFormat: "national_10",
      outboundCountryCode: "91",
    }),
    "7300655336",
  );
  // Non-matching country codes stay canonical E.164.
  assert.equal(
    formatSipOutboundDestination("+12525550123", {
      outboundDialFormat: "national_10",
      outboundCountryCode: "91",
    }),
    "+12525550123",
  );
});
