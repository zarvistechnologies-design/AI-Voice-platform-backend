export const CSV_UTF8_BOM = "\uFEFF";

/**
 * Normalizes embedded newlines and escapes double quotes for RFC-4180 Excel CSV cells.
 */
export function escapeCsvCell(value: unknown): string {
  const normalized = String(value ?? "")
    .replace(/\r\n|\r|\n/g, " ")
    .trim();
  return `"${normalized.replaceAll('"', '""')}"`;
}

export function formatCsvRow(cells: unknown[]): string {
  return `${cells.map(escapeCsvCell).join(",")}\r\n`;
}
