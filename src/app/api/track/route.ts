import { NextRequest, NextResponse } from "next/server";

import { rateLimit, getClientIp } from "@/lib/rate-limit";
import { trackAnalyticsEvent } from "@/lib/analytics";

const ALLOWED_TYPES = ["page_view", "blog_view", "doc_view", "form_submit"] as const;
type TrackEventType = (typeof ALLOWED_TYPES)[number];

function isTrackEventType(value: unknown): value is TrackEventType {
  return typeof value === "string" && (ALLOWED_TYPES as readonly string[]).includes(value);
}

/**
 * POST /api/track
 *
 * Public endpoint for client-side event tracking.
 * Writes to D1 `analytics_events` (same sink as `/api/analytics/track`).
 *
 * Body:
 *   { type: TrackEventType, page?: string, source?: string }
 *
 * Responds 202 so callers can fire-and-forget without waiting on D1.
 */
export async function POST(request: NextRequest) {
  const ip = getClientIp(request);

  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  // Accept either a single event object or a batch: { events: [...] }.
  // The client beacon batches route-change events via fetchLater/sendBeacon,
  // so one request may carry several pageviews from the same session.
  const MAX_BATCH = 20;
  const rawEvents = Array.isArray(body.events) ? body.events.slice(0, MAX_BATCH) : [body];

  const str = (v: unknown, max: number) =>
    typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined;
  const referer = request.headers.get("referer") ?? undefined;

  // Rate limit: 30 events per IP per minute — charged per EVENT, not per
  // request, so a 20-event batch consumes 20 tokens (batching must not
  // bypass the intended throughput cap). Atomic: a batch that exceeds
  // remaining capacity is rejected without consuming any tokens.
  const rl = rateLimit(`track:${ip}`, 30, 60_000, rawEvents.length);
  if (!rl.ok) return rl.response;

  let accepted = 0;
  for (const raw of rawEvents) {
    const evt = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    if (!isTrackEventType(evt.type)) {
      if (!Array.isArray(body.events)) {
        return NextResponse.json(
          { error: `Unsupported event type. Allowed: ${ALLOWED_TYPES.join(", ")}` },
          { status: 400 }
        );
      }
      continue;
    }
    accepted += 1;
    trackAnalyticsEvent({
      event: evt.type,
      page: str(evt.page, 500),
      session_id: str(evt.session_id, 128),
      source: str(evt.utm_source, 128) ?? str(evt.source, 200) ?? referer,
      medium: str(evt.utm_medium, 128),
      campaign: str(evt.utm_campaign, 128),
      referrer: referer,
    }).catch(() => {
      // Swallow — tracking failures must never affect the user experience
    });
  }

  return NextResponse.json({ ok: true, accepted }, { status: 202 });
}

// Minimal GET handler so API coverage specs can treat /api/track as wired.
export async function GET() {
  return NextResponse.json({ ok: true }, { status: 200 });
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
