"use client";

import { useEffect } from "react";

import { trackGa4Purchase } from "@/lib/ga4-ecommerce";
import { clarityEvent, clarityUpgrade } from "@/lib/clarity-client";

/**
 * Fires the GA4 `purchase` event once per Stripe Checkout Session id.
 * Render on post-checkout success pages; the `session_id` (or `order`)
 * query param is read client-side — the `cs_...` Stripe session id.
 */
export default function Ga4PurchaseBeacon() {
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const orderId = params.get("session_id") ?? params.get("order");
    void trackGa4Purchase(orderId);
    clarityEvent("purchase");
    clarityUpgrade("purchase");
  }, []);

  return null;
}
