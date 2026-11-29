"use client";

import { useEffect, useRef } from "react";
import { fireCampaignConversion } from "@/lib/fire-campaign-conversion";
import { trackGa4Purchase } from "@/lib/ga4-ecommerce";

/**
 * Dual-fires the LinkedIn conversion exactly once:
 *   1. Browser: window.lintrk("track", { conversion_id })
 *   2. Server:  POST /api/campaigns/conversion → LinkedIn CAPI mirror
 *
 * LinkedIn dedupes the two arrivals by eventId (= the Stripe order ID), so
 * the customer is counted once even if both paths succeed. Reload-safe via
 * the React 18 strict-mode-aware ref guard.
 */
export default function ThanksConversion({
  conversionId,
  campaign,
  tier,
  orderId,
}: {
  conversionId: number | null;
  campaign: string;
  tier: string | null;
  orderId: string | null;
}) {
  const firedRef = useRef(false);

  useEffect(() => {
    if (firedRef.current) return;
    firedRef.current = true;

    fireCampaignConversion({
      campaign,
      tier,
      orderId,
      conversionId,
    });

    // GA4 `purchase` — orderId is the Stripe Checkout Session id; the
    // helper dedupes per session and resolves value/currency itself.
    // Skipped for fit-call signups (no Stripe session).
    if (orderId) void trackGa4Purchase(orderId);
  }, [conversionId, campaign, tier, orderId]);

  return null;
}
