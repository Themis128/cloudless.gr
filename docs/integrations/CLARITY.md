# Microsoft Clarity

Session recordings + heatmaps on cloudless.gr, plus a daily aggregate pull
into the datalake for GA4-combined UX decisions.

## Two distinct surfaces

| Surface | Where | What |
|---|---|---|
| **Tag** | `src/components/ClarityAnalytics.tsx` | Injects `clarity.ms/tag/<project>` after analytics consent (`consentv2` granularity; tags each session with `clarity("set","locale",…)`). Recordings/heatmaps live only in the Clarity dashboard. |
| **Data Export API** | `scripts/etl/clarity-to-r2.mjs` | Daily pull of all 9 dimensions → `lake/clarity-insights/insights.parquet` → `ux_friction` + `ux_decisions` gold sections → `ux` LLM insights domain. |

Project ID: `zjkh7uzevc` (`NEXT_PUBLIC_CLARITY_PROJECT_ID`).

## Tag-side surface (`src/lib/clarity-client.ts`)

The API only ships aggregates; the richer signals live in the tag. All
helpers are consent-gated (`hasAnalyticsConsent`) and no-op when unloaded:

- **Custom tags** (set automatically in `ClarityAnalytics.tsx`):
  `locale`, `page_type` (home/services/store/blog/case-studies/contact/
  consultation/auth/dashboard/admin/pricing/links/other), `logged_in`.
- **`clarity("identify", username)`** — ties sessions to the site
  username for authed visitors; recordings become attributable per-user.
- **Smart events** (`clarity("event", …)`):
  - all 6 funnel events via `trackFunnelEvent` — `search_query`,
    `search_result`, `search_click`, `search_buy`, `rec_impression`,
    `rec_click`
  - `purchase` (Ga4PurchaseBeacon), `consultation_booked`
    (ConsultationBooking), `contact_submit` (ContactFormSection),
    `signup` (auth/signup)
- **`clarity("upgrade", reason)`** — prioritizes processing of
  `purchase` and `consultation` session recordings.

In the dashboard: filter recordings/heatmaps by tag or event and build
funnels from the smart events. The GA4 property is linked
(Settings → Setup → Google Analytics → `cloudless.gr`, property
`532355790`, enabled 2026-11-29) — GA4 sessions attach Clarity
recordings, and GA audience segments appear as dashboard filters.

## Daily UX report

`.github/workflows/daily-ux-report.yml` (08:05 UTC, after the 07:50 insights
materialize) runs `scripts/etl/ux-daily-report.mjs`: reads the `ux_friction` +
`ux_decisions` gold sections plus `insights/ux.json`, renders a "what to
improve today" digest (decisions by severity, channel health, page friction,
device gaps, LLM analyst read) and emails it via Resend to
`tbaltzakis@cloudless.gr` (override with the `UX_REPORT_TO` repo variable).

## Data Export API budget (hard)

- **10 requests/project/day** — shared with SocialAuto's `clarity-sync`
  beat (1 call/day for the `PageURL×Device×Source` analytics_events copy).
- This ETL spends the other 9: one call per canonical dimension
  (`Browser, Device, Country/Region, OS, Source, Medium, Campaign,
  Channel, URL`).
- `numOfDays` is capped at 3 (rolling 72h) — no historical backfill exists.
- Do not add fan-out calls or raise frequency; ad-hoc pulls on the same
  day return 429.

## Secrets

| Key | Where | Notes |
|---|---|---|
| `CLARITY_API_TOKEN` | GitHub repo secret (ETL) + SocialAuto secret store | JWT, scope `Data.Export`. Regenerate at Clarity → project → Settings → Data Export. Never committed. |

## Parquet schema — `lake/clarity-insights/insights.parquet`

One row per `(fetched_date, dimension, dimension_value)`:

`fetched_date, window_days, dimension, dimension_value,
total_session_count, bot_session_count, distinct_user_count,
pages_per_session, scroll_depth, dead_click_count, rage_click_count,
error_click_count, excessive_scroll_count, quickback_click_count,
script_error_count`

Queryable in Lake Explore (`/admin/analytics/explore`) as
`clarity-insights` (catalog id).

## Gold sections (materialize-datalake-snapshots)

- **`ux_friction`** — per-dimension tables (device, page, source, browser,
  OS, country, channel, medium, campaign) with sessions, scroll depth and
  the friction metric family.
- **`ux_decisions`** — the GA4 × Clarity join for data-driven calls:
  `channel_health` (GA4 channel sessions/engagement × mapped
  Clarity-source friction per session), `page_friction` (top URLs by
  friction events), `device_experience`, and a `decisions[]` flag list
  (page_friction / device_scroll / script_errors / channel_fit) that the
  `ux` insights domain narrates into actions.

GA4 `sessionDefaultChannelGroup` ↔ Clarity `Source` mapping lives in
`SOURCE_TO_CHANNEL` inside `materialize-datalake-snapshots.mjs`
(best-effort referrer→channel bucketing).
