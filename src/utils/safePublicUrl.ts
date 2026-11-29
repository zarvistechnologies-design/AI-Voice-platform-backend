import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { HttpError } from "./httpError.js";

export function isPrivateIpv4(address: string): boolean {
  const parts = address.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return true;
  }
  const [a, b] = parts;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

export function isPrivateIp(address: string): boolean {
  if (isIP(address) === 4) return isPrivateIpv4(address);
  if (isIP(address) !== 6) return true;
  const normalized = address.toLowerCase();
  if (normalized.startsWith("::ffff:")) {
    return isPrivateIpv4(normalized.slice("::ffff:".length));
  }
  return (
    normalized === "::" ||
    normalized === "::1" ||
    normalized.startsWith("fc") ||
    normalized.startsWith("fd") ||
    normalized.startsWith("fe8") ||
    normalized.startsWith("fe9") ||
    normalized.startsWith("fea") ||
    normalized.startsWith("feb")
  );
}

export async function assertSafePublicUrl(
  rawValue: string,
  options: { requireHttps?: boolean; fieldLabel?: string } = {},
): Promise<URL> {
  const label = options.fieldLabel || "URL";
  const trimmed = rawValue.trim();
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new HttpError(400, `Enter a valid ${label}.`);
  }

  const allowedProtocols = options.requireHttps ? ["https:"] : ["http:", "https:"];
  if (!allowedProtocols.includes(url.protocol) || url.username || url.password) {
    throw new HttpError(
      400,
      options.requireHttps
        ? `${label} must be a credential-free HTTPS URL.`
        : `${label} must be a credential-free HTTP or HTTPS URL.`,
    );
  }

  const hostname = url.hostname.toLowerCase();
  if (
    hostname === "localhost" ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal") ||
    hostname.endsWith(".localhost")
  ) {
    throw new HttpError(400, `${label} must resolve to a public internet address.`);
  }

  if (isIP(hostname)) {
    if (isPrivateIp(hostname)) {
      throw new HttpError(400, `${label} must resolve to a public internet address.`);
    }
    return url;
  }

  const addresses = await lookup(hostname, { all: true, verbatim: true }).catch(() => []);
  if (!addresses.length || addresses.some(({ address }) => isPrivateIp(address))) {
    throw new HttpError(400, `${label} must resolve to a public internet address.`);
  }

  return url;
}
