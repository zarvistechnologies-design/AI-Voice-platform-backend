export type ZonedClockParts = {
  year: string;
  month: string;
  day: string;
  hour: string;
  minute: string;
  second: string;
};

/**
 * Returns zero-padded local calendar and clock parts for an instant in an IANA timezone.
 */
export function zonedClockParts(date: Date, timezone: string): ZonedClockParts {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(date)
      .map((part) => [part.type, part.value]),
  );
  return {
    year: parts.year ?? "1970",
    month: parts.month ?? "01",
    day: parts.day ?? "01",
    hour: parts.hour ?? "00",
    minute: parts.minute ?? "00",
    second: parts.second ?? "00",
  };
}

/**
 * Resolves a local YYYY-MM-DD date and HH:mm clock in an IANA timezone to a UTC Date.
 */
export function resolveZonedDate(date: string, time: string, timezone: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date.trim());
  const clock = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(time.trim());
  if (!match || !clock) return null;
  const desired = Date.UTC(+match[1], +match[2] - 1, +match[3], +clock[1], +clock[2]);
  let candidate = desired;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const parts = zonedClockParts(new Date(candidate), timezone);
    const represented = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
    candidate += desired - represented;
  }
  const result = new Date(candidate);
  const final = zonedClockParts(result, timezone);
  if (`${final.year}-${final.month}-${final.day}` !== date.trim() || `${final.hour}:${final.minute}` !== time.trim()) {
    return null;
  }
  return result;
}

export function addIsoDays(isoDate: string, days: number): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate.trim());
  if (!match) return isoDate;
  const dt = new Date(Date.UTC(+match[1], +match[2] - 1, +match[3] + days));
  return dt.toISOString().slice(0, 10);
}

export function safeIanaTimezone(value: unknown, fallback = "Asia/Kolkata"): string {
  const tz = typeof value === "string" ? value.trim() : "";
  if (!tz) return fallback;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz }).format(new Date());
    return tz;
  } catch {
    return fallback;
  }
}
