/**
 * GA4 recommended ecommerce events — client-side helpers.
 *
 * Fires the standard GA4 event names (`begin_checkout`, `purchase`) through
 * `trackClientEvent`, which already routes to gtag/GTM (plus Plausible, Meta
 * Pixel and the SocialAuto hub). Marking these as GA4 key events turns them
 * into the conversions Google Ads can optimize toward once the property is
 * linked.
 *
 * All functions are SSR-safe and fire-and-forget — analytics must never
 * break checkout or throw during render.
 */

import { trackClientEvent } from "@/lib/track-client-event";
import { clarityEvent, clarityUpgrade } from "@/lib/clarity-client";
import { trackFunnelEvent } from "@/lib/funnel-client";

/** sessionStorage guard so React strict-mode / reloads can't double-fire. */
const FIRED_KEY = "ga4_purchase_fired";

function alreadyFired(orderId: string): boolean {
  try {
    const raw = sessionStorage.getItem(FIRED_KEY);
    const fired: string[] = raw ? JSON.parse(raw) : [];
    if (fired.includes(orderId)) return true;
    fired.push(orderId);
    sessionStorage.setItem(FIRED_KEY, JSON.stringify(fired.slice(-20)));
    return false;
  } catch {
    return false;
  }
}

interface AcpSessionSummary {
  status?: string;
  currency?: string;
  totals?: Array<{ type?: string; amount?: number }>;
}

/**
 * Fire GA4 `purchase` for a completed Stripe Checkout Session.
 *
 * `orderId` is the Stripe `checkout.session` id (`cs_...`), which doubles as
 * the GA4 `transaction_id` — GA4 dedupes repeat hits on it.
 *
 * Value/currency are looked up from the public ACP session endpoint
 * (`/api/acp/checkout_sessions/{id}`); if the lookup fails we still fire the
 * event with just the transaction id rather than losing the conversion.
 */
export async function trackGa4Purchase(orderId: string | null | undefined): Promise<void> {
  if (typeof window === "undefined" || !orderId || orderId.startsWith("{")) return;
  if (alreadyFired(orderId)) return;

  let value: number | undefined;
  let currency: string | undefined;
  try {
    const res = await fetch(`/api/acp/checkout_sessions/${encodeURIComponent(orderId)}`, {
      cache: "no-store",
    });
    if (res.ok) {
      const data = (await res.json()) as AcpSessionSummary;
      const total = data.totals?.find((t) => t.type === "total") ?? data.totals?.at(-1);
      if (typeof total?.amount === "number" && total.amount > 0) {
        value = total.amount / 100; // catalog prices are in cents
      }
      if (typeof data.currency === "string" && data.currency) {
        currency = data.currency.toUpperCase();
      }
    }
  } catch {
    // Fall through — fire without value rather than drop the conversion.
  }

  trackClientEvent("purchase", {
    transaction_id: orderId,
    ...(value !== undefined ? { value, currency } : {}),
  });

  // Clarity smart event + recording upgrade for every purchase path that
  // funnels through this helper (store + campaign thanks pages).
  clarityEvent("purchase");
  clarityUpgrade("purchase");

  // Close the search_click -> search_buy edge only for sessions that
  // actually clicked a search result (deduped by alreadyFired above).
  try {
    const clicked = sessionStorage.getItem("funnel_search_click");
    if (clicked !== null) {
      sessionStorage.removeItem("funnel_search_click");
      trackFunnelEvent("search_buy", {
        ...(clicked ? { product_id: clicked } : {}),
        order_id: orderId,
      });
    }
  } catch {
    // sessionStorage unavailable — skip the funnel join
  }
}

/** Fire GA4 `begin_checkout` when the buyer is redirected to Stripe. */
export function trackGa4BeginCheckout(params: {
  value?: number;
  currency?: string;
  itemCount?: number;
}): void {
  trackClientEvent("begin_checkout", {
    ...(params.value !== undefined ? { value: params.value } : {}),
    ...(params.currency ? { currency: params.currency } : {}),
    ...(params.itemCount !== undefined ? { item_count: params.itemCount } : {}),
  });
}
