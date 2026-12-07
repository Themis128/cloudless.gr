/**
 * Parse an EspoCRM datetime to epoch millis. EspoCRM renders DATETIME fields
 * as "YYYY-MM-DD HH:MM:SS" (UTC, space-separated) while most callers compare
 * against `toISOString()` output — naive string comparison drops same-day
 * records because " " sorts before "T". Returns null for unparseable input.
 *
 * Client-safe: pure function with no server imports, so "use client"
 * components may import it directly (@/lib/espocrm itself is server-only).
 */
export function espoDateToMs(value: string | undefined | null): number | null {
  if (!value) return null;
  const normalized = value.includes("T") ? value : value.replace(" ", "T") + "Z";
  const ms = Date.parse(normalized);
  return Number.isNaN(ms) ? null : ms;
}
