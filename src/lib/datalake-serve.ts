/**
 * Datalake serving facade — gold aggregates + gold insights only.
 * Admin analytics / AI handlers must use this instead of live GSC/Stripe/Espo/ads.
 */

import { getDataLakeBucketFromEnv } from "@/lib/r2-client";
import {
  getDatalakeDashboard,
  loadDatalakeSnapshotFromR2,
  type DatalakeSectionResult,
  type DatalakeDashboardPayload,
} from "@/lib/datalake-r2";
import {
  INSIGHTS_INDEX_KEY,
  insightObjectKey,
  isInsightDomain,
  type DatalakeInsight,
  type DatalakeInsightsIndex,
  type InsightDomain,
} from "@/lib/datalake-insights";
import { mapGoldRowsForGscDimension, type GoldSectionRows } from "@/lib/gsc-dimension-gold";

const GSC_WEEKLY_KEY = "lake/snapshots/gsc-weekly.json";
const DATALAKE_GOLD_SOURCE = "datalake-gold" as const;
const SECTION_STRIPE_REVENUE = "stripe_revenue";
const SECTION_ACQUISITION_FUNNEL = "acquisition_funnel";

/** Gold GSC rows store ctr as a fraction (clicks/impressions); the admin UI
 * contract is percent (6.06 = 6.06%). Scale at this boundary only. */
function goldCtrToPercent(ctr: unknown): number {
  return Math.round((Number(ctr) || 0) * 10000) / 100;
}

interface GscWeeklyReportRow {
  id?: string;
  week?: string;
  date?: string;
  startDate?: string;
  endDate?: string;
  windowDays?: number;
  coveredDays?: number;
  partial?: boolean;
  grain?: string;
  dataState?: string;
  clicks?: number;
  impressions?: number;
  /** Percent (e.g. 1.54 = 1.54%) */
  ctrPct?: number;
  avgPosition?: number;
  keywords?: number;
  [key: string]: unknown;
}

interface GscKeywordStatRow {
  query?: string;
  clicks?: number;
  impressions?: number;
  /** Percent */
  ctr?: number;
  position?: number;
  [key: string]: unknown;
}

interface GscWeeklyGoldShape {
  generated_at?: string;
  window?: {
    days?: number;
    startDate?: string;
    endDate?: string;
    dataState?: string;
    grain?: string;
    [key: string]: unknown;
  };
  snapshot?: {
    clicks?: number;
    impressions?: number;
    /** Percent */
    ctr?: number;
    avgPosition?: number;
    organicKeywords?: number;
    [key: string]: unknown;
  };
  keywords?: unknown[];
  keywordStats?: GscKeywordStatRow[];
  reports?: GscWeeklyReportRow[];
  [key: string]: unknown;
}

export async function getGoldSection(section: string): Promise<DatalakeSectionResult | null> {
  const dash = await getDatalakeDashboard({});
  return dash.sections.find((s) => s.section === section) ?? null;
}

export async function getFreshness(): Promise<DatalakeDashboardPayload["freshness"]> {
  const dash = await getDatalakeDashboard({});
  return dash.freshness;
}

export async function getGoldDashboard(): Promise<DatalakeDashboardPayload> {
  return getDatalakeDashboard({});
}

async function readJsonFromR2<T>(key: string): Promise<T | null> {
  const bucket = getDataLakeBucketFromEnv();
  if (!bucket) return null;
  const object = await bucket.get(key);
  if (!object) return null;
  try {
    return JSON.parse(await object.text()) as T;
  } catch {
    return null;
  }
}

export async function getInsight(domain: string): Promise<DatalakeInsight | null> {
  const key = insightObjectKey(domain);
  return readJsonFromR2<DatalakeInsight>(key);
}

export async function getInsightsIndex(): Promise<DatalakeInsightsIndex | null> {
  return readJsonFromR2<DatalakeInsightsIndex>(INSIGHTS_INDEX_KEY);
}

export async function listInsightDomains(): Promise<DatalakeInsightsIndex> {
  const index = await getInsightsIndex();
  // R2 may hold a stub `{}` or a malformed index — always return a stable shape.
  if (index && Array.isArray(index.domains)) {
    return {
      generated_at:
        typeof index.generated_at === "string" && index.generated_at.length > 0
          ? index.generated_at
          : new Date().toISOString(),
      domains: index.domains,
    };
  }
  return { generated_at: new Date().toISOString(), domains: [] };
}

export function assertInsightDomain(domain: string): InsightDomain | null {
  return isInsightDomain(domain) ? domain : null;
}

/** GSC weekly gold (same object gsc-archive uses). */
export async function getGscWeeklyGold(): Promise<GscWeeklyGoldShape | null> {
  return readJsonFromR2<GscWeeklyGoldShape>(GSC_WEEKLY_KEY);
}

/**
 * Lake-backed SEO payload for /api/admin/analytics/seo (and related).
 * No live GSC calls.
 */
export async function getSeoFromLake(days = 28): Promise<{
  snapshot: {
    clicks: number;
    impressions: number;
    /** Percent (e.g. 1.54 = 1.54%) — admin UI contract. */
    ctr: number;
    avgPosition: number;
    organicKeywords: number;
    days: number;
  };
  window: GscWeeklyGoldShape["window"] | null;
  keywords: Array<{
    query: string;
    clicks: number;
    impressions: number;
    /** Percent */
    ctr: number;
    position: number;
  }>;
  fetchedAt: string;
  source: typeof DATALAKE_GOLD_SOURCE;
  error?: string;
}> {
  const section = await getGoldSection("top_keywords");
  const rows = section?.rows ?? [];
  const keywords = rows.map((r) => ({
    query: String(r.query ?? ""),
    clicks: Number(r.clicks) || 0,
    impressions: Number(r.impressions) || 0,
    ctr: goldCtrToPercent(r.ctr),
    position: Number(r.avg_position ?? r.position) || 0,
  }));

  const [snap, weekly] = await Promise.all([loadDatalakeSnapshotFromR2(), getGscWeeklyGold()]);

  // Headline snapshot: prefer the dedicated gsc-weekly gold object — it holds
  // site-wide totals (top_keywords is capped at 25 rows) with ctr already in
  // percent and a proper avgPosition. Fall back to keyword-derived aggregates
  // (impression-weighted position) when the weekly object is absent.
  const wk = weekly?.snapshot;
  const hasWeeklySnap =
    wk != null && Number.isFinite(Number(wk.clicks)) && Number.isFinite(Number(wk.impressions));

  const windowDays = Math.max(1, Math.floor(Number(weekly?.window?.days) || days));
  let snapshot: {
    clicks: number;
    impressions: number;
    ctr: number;
    avgPosition: number;
    organicKeywords: number;
    days: number;
  };
  if (hasWeeklySnap) {
    snapshot = {
      clicks: Number(wk.clicks),
      impressions: Number(wk.impressions),
      ctr: Number(wk.ctr) || 0,
      avgPosition: Number(wk.avgPosition) || 0,
      organicKeywords: Number(wk.organicKeywords ?? keywords.length) || 0,
      days: windowDays,
    };
  } else {
    const clicks = keywords.reduce((a, k) => a + k.clicks, 0);
    const impressions = keywords.reduce((a, k) => a + k.impressions, 0);
    const posImpressions = keywords.reduce((a, k) => a + (k.impressions || 0), 0);
    const posWeighted = keywords.reduce((a, k) => a + k.position * (k.impressions || 0), 0);
    snapshot = {
      clicks,
      impressions,
      ctr: impressions > 0 ? Math.round((10000 * clicks) / impressions) / 100 : 0,
      avgPosition: posImpressions > 0 ? Math.round((posWeighted / posImpressions) * 100) / 100 : 0,
      organicKeywords: keywords.length,
      days: windowDays,
    };
  }

  return {
    snapshot,
    window: weekly?.window ?? null,
    keywords: keywords.slice(0, 50),
    fetchedAt: weekly?.generated_at ?? snap?.generated_at ?? new Date().toISOString(),
    source: DATALAKE_GOLD_SOURCE,
    error: section?.error,
  };
}

/**
 * Uncapped query-level GSC stats for intent/analysis surfaces.
 * Prefers `keywordStats` in gsc-weekly gold; falls back to the capped
 * top_keywords section for older snapshots.
 */
export async function getGscKeywordStatsFromLake(limit = 1000): Promise<{
  keywords: Array<{
    query: string;
    clicks: number;
    impressions: number;
    /** Percent */
    ctr: number;
    position: number;
  }>;
  fetchedAt: string;
  source: typeof DATALAKE_GOLD_SOURCE;
  error?: string;
}> {
  const weekly = await getGscWeeklyGold();
  if (Array.isArray(weekly?.keywordStats)) {
    return {
      keywords: weekly.keywordStats.slice(0, limit).map((r) => ({
        query: String(r.query ?? ""),
        clicks: Number(r.clicks) || 0,
        impressions: Number(r.impressions) || 0,
        ctr: Number(r.ctr) || 0,
        position: Number(r.position ?? r.avg_position) || 0,
      })),
      fetchedAt: weekly.generated_at ?? new Date().toISOString(),
      source: DATALAKE_GOLD_SOURCE,
    };
  }

  const seo = await getSeoFromLake(28);
  return {
    keywords: seo.keywords.slice(0, limit),
    fetchedAt: seo.fetchedAt,
    source: DATALAKE_GOLD_SOURCE,
    error: seo.error,
  };
}

/**
 * CTR opportunities derived from gold top_keywords (pos 4–20, CTR < 5%, impressions ≥ 20).
 * Shape matches the admin CtrOpportunity contract (keyword + potentialClicks).
 */
export async function getCtrOpportunitiesFromLake(limit = 50): Promise<{
  opportunities: Array<{
    keyword: string;
    clicks: number;
    impressions: number;
    /** Percent */
    ctr: number;
    position: number;
    /** Estimated additional clicks at a 5% CTR */
    potentialClicks: number;
  }>;
  fetchedAt: string;
  source: typeof DATALAKE_GOLD_SOURCE;
  error?: string;
}> {
  const seo = await getSeoFromLake(28);
  const opportunities = seo.keywords
    .filter((k) => k.impressions >= 20 && k.ctr < 5 && k.position >= 4 && k.position <= 20)
    .map((k) => ({
      keyword: k.query,
      clicks: k.clicks,
      impressions: k.impressions,
      ctr: k.ctr,
      position: k.position,
      potentialClicks: Math.max(0, Math.round(k.impressions * 0.05) - k.clicks),
    }))
    .sort((a, b) => b.potentialClicks - a.potentialClicks || b.impressions - a.impressions)
    .slice(0, limit);
  return {
    opportunities,
    fetchedAt: seo.fetchedAt,
    source: DATALAKE_GOLD_SOURCE,
    error: seo.error,
  };
}

/**
 * Generic GSC dimension from gold — never live GSC.
 */
export async function getGscDimensionFromLake(
  dimension: string,
  days = 28
): Promise<{
  dimension: string;
  rows: GoldSectionRows;
  snapshot: Awaited<ReturnType<typeof getSeoFromLake>>["snapshot"];
  window: Awaited<ReturnType<typeof getSeoFromLake>>["window"];
  fetchedAt: string;
  source: typeof DATALAKE_GOLD_SOURCE;
  note: string;
  error?: string;
}> {
  const seo = await getSeoFromLake(days);
  const [top_pages, gsc_countries, gsc_devices, gsc_query_pages] = await Promise.all([
    getGoldSection("top_pages"),
    getGoldSection("gsc_countries"),
    getGoldSection("gsc_devices"),
    getGoldSection("gsc_query_pages"),
  ]);
  const mapped = mapGoldRowsForGscDimension(dimension, {
    top_keywords: seo.keywords.map((k) => ({
      query: k.query,
      clicks: k.clicks,
      impressions: k.impressions,
      ctr: k.ctr,
      avg_position: k.position,
    })),
    top_pages: top_pages?.rows,
    gsc_countries: gsc_countries?.rows,
    gsc_devices: gsc_devices?.rows,
    gsc_query_pages: gsc_query_pages?.rows,
  });
  const sectionErrors = [
    top_pages?.error,
    gsc_countries?.error,
    gsc_devices?.error,
    gsc_query_pages?.error,
    seo.error,
  ].filter(Boolean);
  return {
    dimension,
    rows: mapped.rows,
    snapshot: seo.snapshot,
    window: seo.window,
    fetchedAt: seo.fetchedAt,
    source: DATALAKE_GOLD_SOURCE,
    note: mapped.note,
    error:
      mapped.rows.length === 0 && sectionErrors.length > 0 ? String(sectionErrors[0]) : seo.error,
  };
}

/**
 * Lake-backed unified analytics — compose gold sections; no live vendors.
 */
export async function getUnifiedFromLake(days = 28): Promise<Record<string, unknown>> {
  const dash = await getGoldDashboard();
  const byName = new Map(dash.sections.map((s) => [s.section, s]));
  const seo = await getSeoFromLake(days);
  const stripe = byName.get(SECTION_STRIPE_REVENUE);
  const stripeDaily = byName.get("stripe_revenue_daily");
  const espocrm = byName.get("espocrm_funnel");
  const espocrmEmail = byName.get("espocrm_email");
  const attribution = byName.get("attribution");

  const stripeRows = stripe?.rows ?? [];
  const paidOrders = stripeRows.find((r) => String(r.metric) === "paid_orders");
  const revenue = paidOrders
    ? Number(paidOrders.amount_eur ?? paidOrders.revenue ?? paidOrders.amount) || 0
    : stripeRows.reduce((a, r) => a + (Number(r.amount_eur ?? r.revenue ?? r.amount) || 0), 0);
  const totalOrders = paidOrders
    ? Number(paidOrders.value ?? paidOrders.count) || 0
    : (stripe?.rowCount ?? 0);

  return {
    days,
    fetchedAt: dash.generated_at,
    source: DATALAKE_GOLD_SOURCE,
    lakeSource: dash.source,
    seo: seo.error ? null : seo.snapshot,
    keywords: seo.keywords.slice(0, 10),
    pipeline: espocrm?.error ? null : pipelineFromEspocrmGold(espocrm?.rows ?? []),
    email: espocrmEmail?.error ? null : emailFromEspocrmGold(espocrmEmail?.rows ?? []),
    stripe: stripe?.error
      ? null
      : {
          totalOrders,
          revenue,
          activeSubscriptions: null,
          mrr: null,
          rows: stripeRows.slice(0, 30),
          dailyTrend: (stripeDaily?.rows ?? [])
            .slice(0, 60)
            .map((r) => ({
              day: String(r.day ?? ""),
              revenueMinor: Math.round((Number(r.revenue_eur) || 0) * 100),
              events: Number(r.paid_orders) || 0,
              processed: Number(r.paid_orders) || 0,
              failed: 0,
            }))
            .reverse(),
        },
    attribution: attribution?.error ? null : (attribution?.rows ?? []),
    sectionsMissing: dash.sections.filter((s) => s.error).map((s) => s.section),
  };
}

/** Map gold espocrm_funnel (by lead source) into the Unified pipeline card shape. */
export function pipelineFromEspocrmGold(rows: Record<string, unknown>[]): {
  totalDeals: number;
  totalValue: number;
  byStage: Record<string, { count: number; value: number }>;
} {
  const byStage: Record<string, { count: number; value: number }> = {};
  let totalDeals = 0;
  let totalValue = 0;
  for (const r of rows) {
    const stage = String(r.lead_source ?? "(none)");
    const deals = Number(r.open_opportunities) || 0;
    const value = Number(r.open_pipeline_value) || 0;
    if (deals > 0) byStage[stage] = { count: deals, value };
    totalDeals += deals;
    totalValue += value;
  }
  return {
    totalDeals,
    totalValue,
    byStage,
  };
}

/** Map gold espocrm_email into the Unified email card shape. */
export function emailFromEspocrmGold(rows: Record<string, unknown>[]): {
  totalContacts: number;
  totalCampaigns: number;
  avgOpenRate?: number;
  avgClickRate?: number;
} | null {
  const row = rows[0];
  if (!row) return null;
  const optionalNumber = (value: unknown) => {
    if (value === null || value === undefined || value === "") return undefined;
    const n = Number(value);
    return Number.isFinite(n) ? n : undefined;
  };
  return {
    totalContacts: Number(row.total_contacts) || 0,
    totalCampaigns: Number(row.total_campaigns) || 0,
    avgOpenRate: optionalNumber(row.avg_open_rate_pct),
    avgClickRate: optionalNumber(row.avg_click_rate_pct),
  };
}

/**
 * Lake-backed ROI — day-level LinkedIn ads + Stripe revenue gold only.
 * Other ad channels stay `configured: false` with `status: "not_in_gold"`
 * until a real silver ETL lands. Never calls live `roi.ts` adapters.
 */
export async function getRoiFromLake(days = 30): Promise<Record<string, unknown>> {
  const windowDays = Math.min(Math.max(Math.floor(days) || 30, 1), 365);
  const [linkedinDaily, linkedin, stripeDaily, stripe] = await Promise.all([
    getGoldSection("linkedin_ads_daily"),
    getGoldSection("linkedin_ads"),
    getGoldSection("stripe_revenue_daily"),
    getGoldSection(SECTION_STRIPE_REVENUE),
  ]);
  const cutoffMs = Date.now() - windowDays * 86_400_000;
  const dayInWindow = (value: unknown) => {
    const day = String(value ?? "").slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
    const t = Date.parse(`${day}T00:00:00Z`);
    return Number.isFinite(t) && t >= cutoffMs;
  };
  const aggregateWhollyInWindow = (r: Record<string, unknown>) => {
    // Lifetime campaign aggregates cannot be allocated across partial windows.
    // They may only contribute when their full reported range starts inside
    // the requested window; otherwise including them would mislabel history.
    const first = String(r.first_day ?? "").slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(first)) return false;
    const t = Date.parse(`${first}T00:00:00Z`);
    return Number.isFinite(t) && t >= cutoffMs;
  };

  const linkedinSource = linkedinDaily && !linkedinDaily.error ? linkedinDaily : linkedin;
  const linkedinSourceRows = linkedinSource?.rows ?? [];
  const linkedinRows = linkedinSourceRows.filter(
    (r) => dayInWindow(r.day ?? r.date) || aggregateWhollyInWindow(r)
  );
  const spendCents = linkedinRows.reduce(
    (a, r) => a + Math.round((Number(r.spend_eur ?? r.spend ?? r.cost) || 0) * 100),
    0
  );
  const impressions = linkedinRows.reduce((a, r) => a + (Number(r.impressions) || 0), 0);
  const clicks = linkedinRows.reduce((a, r) => a + (Number(r.clicks) || 0), 0);

  const stripeWindowRows =
    stripeDaily && !stripeDaily.error
      ? (stripeDaily.rows ?? []).filter((r) => dayInWindow(r.day))
      : null;
  const revenueCents = stripeWindowRows
    ? stripeWindowRows.reduce((a, r) => a + Math.round((Number(r.revenue_eur) || 0) * 100), 0)
    : null;

  const linkedinInGold = Boolean(linkedinSource && !linkedinSource.error);
  const linkedinConfigured = linkedinInGold;
  const linkedinStatus = !linkedinInGold
    ? ("empty_gold" as const)
    : linkedinRows.length > 0
      ? ("gold" as const)
      : ("empty_window" as const);
  const notInGold = (channel: string) => ({
    channel,
    configured: false,
    inGold: false as const,
    status: "not_in_gold" as const,
    reason: "no silver parquet / gold section — ETL not wired; live roi.ts adapters stay off admin",
    spendCents: 0,
    impressions: 0,
    clicks: 0,
    platformLeads: 0,
  });

  const channels = [
    {
      channel: "linkedin",
      configured: linkedinConfigured,
      inGold: linkedinInGold,
      status: linkedinStatus,
      reason: linkedinSource?.error
        ? `${linkedinSource.section}: ${linkedinSource.error}`
        : linkedinRows.length > 0
          ? `Served from gold ${linkedinSource?.section} (last ${windowDays}d)`
          : `Gold ${linkedinSource?.section ?? "linkedin_ads_daily"} has no rows in the last ${windowDays}d`,
      spendCents,
      impressions,
      clicks,
      platformLeads: linkedinRows.reduce((a, r) => a + (Number(r.leads ?? r.conversions) || 0), 0),
      error: linkedinSource?.error,
    },
    notInGold("google"),
    notInGold("tiktok"),
    notInGold("x"),
    notInGold("meta"),
  ];

  const totalsSpend = channels.reduce((a, c) => a + c.spendCents, 0);
  const totalsClicks = channels.reduce((a, c) => a + c.clicks, 0);
  const totalsImpressions = channels.reduce((a, c) => a + c.impressions, 0);
  const platformLeads = channels.reduce((a, c) => a + c.platformLeads, 0);

  return {
    windowDays,
    generatedAt: new Date().toISOString(),
    source: DATALAKE_GOLD_SOURCE,
    goldSections: [
      "linkedin_ads_daily",
      "linkedin_ads",
      "stripe_revenue_daily",
      SECTION_STRIPE_REVENUE,
    ],
    channels,
    totals: {
      spendCents: totalsSpend,
      impressions: totalsImpressions,
      clicks: totalsClicks,
      platformLeads,
      newLeads: null,
      revenueCents,
      costPerLeadCents: null,
      roas:
        totalsSpend > 0 && revenueCents !== null
          ? Math.round((revenueCents / totalsSpend) * 100) / 100
          : null,
    },
    notes: [
      "ROI is lake-backed (LinkedIn + Stripe gold). Google/TikTok/X/Meta show as not_in_gold until their ETL exists.",
      "Ad spend and revenue use the same rolling window; undated lifetime aggregates are never included as current-window rows.",
      "Live campaign adapters in roi.ts are not used on admin analytics routes.",
      "newLeads is not in gold ROI (EspoCRM funnel is a separate gold section).",
      revenueCents === null && !stripe?.error
        ? "stripe_revenue_daily is missing from this gold snapshot, so windowed revenue/ROAS is unavailable rather than mislabeled."
        : null,
      linkedinSource?.error ? `${linkedinSource.section}: ${linkedinSource.error}` : null,
      stripeDaily?.error ? `stripe_revenue_daily: ${stripeDaily.error}` : null,
      stripe?.error ? `stripe_revenue: ${stripe.error}` : null,
    ].filter(Boolean),
  };
}

/**
 * KPI from gold SEO + revenue sections.
 */
export async function getKpiFromLake(days = 28): Promise<Record<string, unknown>> {
  const seo = await getSeoFromLake(days);
  const stripe = await getGoldSection(SECTION_STRIPE_REVENUE);
  const funnel = await getGoldSection(SECTION_ACQUISITION_FUNNEL);
  return {
    days,
    fetchedAt: seo.fetchedAt,
    source: DATALAKE_GOLD_SOURCE,
    seo: seo.snapshot,
    keywordsTop: seo.keywords.slice(0, 5),
    revenueRows: stripe?.rows?.slice(0, 14) ?? [],
    funnelRows: funnel?.rows?.slice(0, 14) ?? [],
    errors: [seo.error, stripe?.error, funnel?.error].filter(Boolean),
  };
}

/**
 * Build a StripeAnalyticsSnapshot-compatible object from gold stripe_revenue
 * for orchestration (no live Stripe API; no required D1 scan).
 */
export async function getStripeSnapshotFromLake(windowDays = 30): Promise<{
  windowDays: number;
  generatedAt: string;
  totals: {
    events: number;
    revenueMinor: number;
    processed: number;
    failed: number;
  };
  byCategory: Record<string, { events: number; revenueMinor: number }>;
  byStatus: Record<string, number>;
  byCurrency: Record<string, number>;
  dailyTrend: Array<{
    day: string;
    revenueMinor: number;
    events: number;
    processed: number;
    failed: number;
  }>;
  source: typeof DATALAKE_GOLD_SOURCE;
  error?: string;
}> {
  const section = await getGoldSection(SECTION_STRIPE_REVENUE);
  const rows = section?.rows ?? [];
  // One event-count rule for every aggregate, so the per-category totals add
  // up to the daily-trend totals whichever column alias the parquet uses.
  const rowEvents = (r: (typeof rows)[number]) => Number(r.count ?? r.orders ?? r.events) || 0;
  const dailyTrend = rows.map((r) => {
    const amountMajor = Number(r.revenue ?? r.amount) || 0;
    const events = rowEvents(r);
    return {
      day: String(r.day ?? r.date ?? r.period ?? ""),
      revenueMinor: Math.round(amountMajor * 100),
      events,
      processed: events,
      failed: 0,
    };
  });
  const totals = dailyTrend.reduce(
    (acc, d) => ({
      events: acc.events + d.events,
      revenueMinor: acc.revenueMinor + d.revenueMinor,
      processed: acc.processed + d.processed,
      failed: acc.failed + d.failed,
    }),
    { events: 0, revenueMinor: 0, processed: 0, failed: 0 }
  );
  const byCategory: Record<string, { events: number; revenueMinor: number }> = {};
  for (const r of rows) {
    if (r.category == null) continue;
    const cat = String(r.category);
    const cur = byCategory[cat] ?? { events: 0, revenueMinor: 0 };
    cur.events += rowEvents(r);
    cur.revenueMinor += Math.round((Number(r.revenue ?? r.amount) || 0) * 100);
    byCategory[cat] = cur;
  }
  return {
    windowDays,
    generatedAt: new Date().toISOString(),
    totals,
    byCategory,
    byStatus: {},
    byCurrency: {},
    dailyTrend,
    source: DATALAKE_GOLD_SOURCE,
    error: section?.error,
  };
}
