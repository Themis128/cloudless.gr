/**
 * Client helper: consent-gated Microsoft Clarity calls.
 *
 * Clarity's data side (9-dim export → lake) is covered by the ETL; these
 * helpers cover the tag-side surface the API can't reach: smart events,
 * custom tags, session upgrades and user identification. Every call is
 * gated on analytics consent and no-ops when the tag hasn't loaded —
 * `window.clarity` is queue-safe (the stub buffers pre-load calls).
 */

import { hasAnalyticsConsent } from "@/lib/funnel-client";

declare global {
  interface Window {
    clarity?: ((...args: unknown[]) => void) & { q?: unknown[][] };
  }
}

function call(...args: unknown[]): void {
  if (typeof window === "undefined") return;
  try {
    if (!hasAnalyticsConsent()) return;
    window.clarity?.(...args);
  } catch {
    // clarity stub/rate-limit — instrumentation must never break UX
  }
}

/** Smart event — shows up as a filterable funnel/event in the dashboard. */
export function clarityEvent(name: string): void {
  call("event", name);
}

/** Custom tag — segments recordings/heatmaps/funnels (max ~17 tags/session). */
export function clarityTag(key: string, value: string): void {
  call("set", key, value);
}

/**
 * Tie the session to a known user — `customId` should be stable and
 * non-PII (site username, never email). Makes recordings attributable
 * per-user in the dashboard.
 */
export function clarityIdentify(customId: string): void {
  call("identify", customId);
}

/** Prioritize this session's recording/processing (e.g. conversion paths). */
export function clarityUpgrade(reason: string): void {
  call("upgrade", reason);
}
