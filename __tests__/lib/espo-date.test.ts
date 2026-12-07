/**
 * espo-date.ts — EspoCRM "YYYY-MM-DD HH:MM:SS" (UTC, space-separated)
 * datetime normalisation used by both server code and client pages.
 */
import { describe, expect, it } from "vitest";
import { espoDateToMs } from "@/lib/espo-date";

describe("espoDateToMs", () => {
  it("parses EspoCRM space-separated datetimes as UTC", () => {
    expect(espoDateToMs("2026-12-01 14:30:00")).toBe(Date.parse("2026-12-01T14:30:00Z"));
  });
  it("passes ISO strings through unchanged", () => {
    expect(espoDateToMs("2026-12-01T14:30:00Z")).toBe(Date.parse("2026-12-01T14:30:00Z"));
    expect(espoDateToMs("2026-12-01T14:30:00+02:00")).toBe(
      Date.parse("2026-12-01T14:30:00+02:00")
    );
  });
  it("returns null for nullish or empty input", () => {
    expect(espoDateToMs(null)).toBeNull();
    expect(espoDateToMs(undefined)).toBeNull();
    expect(espoDateToMs("")).toBeNull();
  });
  it("returns null for unparseable input", () => {
    expect(espoDateToMs("not-a-date")).toBeNull();
  });
});
