"use client";

import { useEffect } from "react";

import { trackGa4Purchase } from "@/lib/ga4-ecommerce";

/**
 * Fires the GA4 `purchase` event once per Stripe Checkout Session id.
 * Render on post-checkout success pages; pass the `session_id` /
 * `order` query param value (the Stripe `cs_...` id).
 */
export default function Ga4PurchaseBeacon({ orderId }: { orderId?: string | null }) {
  useEffect(() => {
    void trackGa4Purchase(orderId);
  }, [orderId]);

  return null;
}
