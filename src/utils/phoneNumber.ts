export const e164Pattern = /^\+[1-9]\d{7,14}$/;

/**
 * Converts common international display/dialing formats to canonical E.164.
 * A country code is always required; local numbers are deliberately not
 * guessed because the organization or caller can be in any country.
 */
export function normalizeE164(value: unknown) {
  if (typeof value !== "string") return "";
  const input = value.trim();
  if (!input) return "";

  const internationalPrefix = input.startsWith("+")
    ? "+"
    : input.startsWith("00")
      ? "00"
      : "";
  if (!internationalPrefix) return "";

  const body = input.slice(internationalPrefix.length).trim();
  // Accept formatting characters people commonly paste from address books,
  // while rejecting extensions, letters, and ambiguous punctuation.
  if (!/^[\d\s().-]+$/.test(body)) return "";

  const normalized = `+${body.replace(/\D/g, "")}`;
  return e164Pattern.test(normalized) ? normalized : "";
}

export type SipOutboundDialFormat = "" | "e164" | "strip_plus" | "national_10";

function inferNationalCountryCode(fromNumber: string, explicitCode?: string) {
  const cleanedExplicit = (explicitCode ?? "").replace(/\D/g, "");
  if (cleanedExplicit) return cleanedExplicit;
  const fromDigits = fromNumber.trim();
  if (/^\+91\d{10}$/.test(fromDigits)) return "91";
  if (/^\+1\d{10}$/.test(fromDigits)) return "1";
  return "";
}

/**
 * Formats an E.164 destination number for SIP INVITE signaling when a custom
 * SIP trunk requires local 10-digit dialing or digits without a leading '+'.
 */
export function formatSipOutboundDestination(
  destination: string,
  options: {
    fromNumber?: string;
    outboundDialFormat?: SipOutboundDialFormat | string | null;
    outboundCountryCode?: string | null;
  } = {},
) {
  const trimmed = destination.trim();
  if (!trimmed) return "";

  const format = (options.outboundDialFormat ?? "").trim();
  if (!format || format === "e164") return trimmed;
  if (format === "strip_plus") return trimmed.startsWith("+") ? trimmed.slice(1) : trimmed;

  if (format === "national_10") {
    const countryCode = inferNationalCountryCode(
      options.fromNumber ?? "",
      options.outboundCountryCode ?? "",
    );
    const digits = trimmed.startsWith("+") ? trimmed.slice(1).replace(/\D/g, "") : trimmed.replace(/\D/g, "");
    if (countryCode && digits.startsWith(countryCode)) {
      const localDigits = digits.slice(countryCode.length);
      if (localDigits.length === 10) return localDigits;
    }
    return trimmed;
  }

  return trimmed;
}

/**
 * Resolves the SIP From user/number for outbound INVITE signaling. Custom SIP
 * extension accounts (such as VoxKonnect user IDs) may require their SIP
 * username in the From header while keeping the DID number on the CDR.
 */
export function resolveSipOutboundFromNumber(
  fromNumber: string,
  outboundFromNumber?: string | null,
) {
  const override = (outboundFromNumber ?? "").trim();
  return override || fromNumber;
}
