/**
 * datalake-serve.ts branch batch — the fallback arms for alternate gold
 * column names (avg_position/position, amount_eur/revenue/amount,
 * count/orders/events, day/date/period, spend/cost, leads/conversions),
 * missing sections, section errors and malformed indexes. Gold parquet
 * schemas have drifted over time, so every alias must keep feeding the
 * admin cards. The R2 dashboard + bucket are faked; the real
 * gsc-dimension-gold mapper runs.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockGetDashboard, mockLoadSnapshot, mockGetBucket } = vi.hoisted(() => ({
  mockGetDashboard: vi.fn(),
  mockLoadSnapshot: vi.fn(),
  mockGetBucket: vi.fn(),
}));

vi.mock("@/lib/datalake-r2", () => ({
  getDatalakeDashboard: mockGetDashboard,
  loadDatalakeSnapshotFromR2: mockLoadSnapshot,
}));
vi.mock("@/lib/r2-client", () => ({ getDataLakeBucketFromEnv: mockGetBucket }));

import {
  getGscDimensionFromLake,
  getGscKeywordStatsFromLake,
  getKpiFromLake,
  getRoiFromLake,
  getSeoFromLake,
  getStripeSnapshotFromLake,
  getUnifiedFromLake,
  listInsightDomains,
  pipelineFromEspocrmGold,
} from "@/lib/datalake-serve";

type Row = Record<string, unknown>;
const section = (name: string, rows: Row[] = [], error?: string) => ({
  section: name,
  rows,
  rowCount: rows.length,
  error,
});
const dash = (...sections: ReturnType<typeof section>[]) =>
  mockGetDashboard.mockResolvedValue({ sections, generated_at: "g1", source: "r2", freshness: {} });

const isoDay = (offsetDays: number) =>
  new Date(Date.now() - offsetDays * 86_400_000).toISOString().slice(0, 10);

beforeEach(() => {
  vi.clearAllMocks();
  dash();
  mockLoadSnapshot.mockResolvedValue(null);
});

describe("listInsightDomains", () => {
  it("keeps the index timestamp when present, stamps now when blank or missing", async () => {
    const put = (body: unknown) =>
      mockGetBucket.mockReturnValue({
        get: vi.fn(async () => ({ text: async () => JSON.stringify(body) })),
      });

    put({ generated_at: "2026-10-01T00:00:00Z", domains: ["seo"] });
    expect(await listInsightDomains()).toEqual({
      generated_at: "2026-10-01T00:00:00Z",
      domains: ["seo"],
    });

    put({ generated_at: "", domains: [] });
    const blank = await listInsightDomains();
    expect(blank.domains).toEqual([]);
    expect(Date.parse(blank.generated_at)).not.toBeNaN();

    put({ domains: "not-an-array" });
    expect((await listInsightDomains()).domains).toEqual([]);
  });

  it("returns an empty index when R2 is unbound", async () => {
    mockGetBucket.mockReturnValue(null);
    expect((await listInsightDomains()).domains).toEqual([]);
  });
});

describe("getSeoFromLake", () => {
  it("zeroes everything when the section is missing", async () => {
    const seo = await getSeoFromLake(7);
    expect(seo.snapshot).toEqual({
      clicks: 0,
      impressions: 0,
      ctr: 0,
      avgPosition: 0,
      organicKeywords: 0,
      days: 7,
    });
    expect(seo.keywords).toEqual([]);
    expect(seo.error).toBeUndefined();
    expect(Date.parse(seo.fetchedAt)).not.toBeNaN();
  });

  it("falls back from avg_position to position and coerces junk to 0", async () => {
    dash(
      section("top_keywords", [
        { query: "a", clicks: 2, impressions: 10, ctr: 0.2, position: 4 },
        { query: null, clicks: "x", impressions: null, ctr: null },
      ])
    );
    mockLoadSnapshot.mockResolvedValue({ generated_at: "snap-1" });
    const seo = await getSeoFromLake();
    // gold ctr fractions are served as percent; avgPosition is
    // impression-weighted (the zero-impression row contributes nothing).
    expect(seo.keywords).toEqual([
      { query: "a", clicks: 2, impressions: 10, ctr: 20, position: 4 },
      { query: "", clicks: 0, impressions: 0, ctr: 0, position: 0 },
    ]);
    expect(seo.snapshot).toMatchObject({
      clicks: 2,
      impressions: 10,
      ctr: 20,
      avgPosition: 4,
      organicKeywords: 2,
    });
    expect(seo.fetchedAt).toBe("snap-1");
  });
});

describe("getGscKeywordStatsFromLake", () => {
  const GSC_WEEKLY_KEY = "lake/snapshots/gsc-weekly.json";
  const bucketWith = (body: unknown) =>
    mockGetBucket.mockReturnValue({
      get: vi.fn(async (key: string) =>
        key === GSC_WEEKLY_KEY ? { text: async () => JSON.stringify(body) } : null
      ),
    });

  it("prefers keywordStats from gsc-weekly gold and maps fields", async () => {
    bucketWith({
      generated_at: "2026-12-01T00:00:00Z",
      keywordStats: [
        { query: "cloud", clicks: 3, impressions: 90, ctr: 3.33, position: 7 },
        { query: "second", clicks: 1, impressions: 4, ctr: 25, avg_position: 12 },
      ],
    });
    const r = await getGscKeywordStatsFromLake(1);
    expect(r).toMatchObject({
      source: "datalake-gold",
      fetchedAt: "2026-12-01T00:00:00Z",
    });
    expect(r.keywords).toEqual([
      { query: "cloud", clicks: 3, impressions: 90, ctr: 3.33, position: 7 },
    ]);
  });

  it("falls back to the capped top_keywords section when keywordStats is absent", async () => {
    mockGetBucket.mockReturnValue(null);
    dash(
      section("top_keywords", [
        { query: "a", clicks: 2, impressions: 10, ctr: 0.2, position: 4 },
      ])
    );
    const r = await getGscKeywordStatsFromLake();
    expect(r.source).toBe("datalake-gold");
    expect(r.keywords).toEqual([
      { query: "a", clicks: 2, impressions: 10, ctr: 20, position: 4 },
    ]);
  });
});

describe("getGscDimensionFromLake", () => {
  it("surfaces the first section error only when no rows mapped", async () => {
    dash(section("top_pages", [], "parquet missing"), section("gsc_countries", [], "stale"));
    const empty = await getGscDimensionFromLake("page");
    expect(empty.rows).toEqual([]);
    expect(empty.error).toBe("parquet missing");

    dash(section("top_pages", [{ page: "/a", clicks: 1 }]), section("gsc_countries", [], "stale"));
    const ok = await getGscDimensionFromLake("page");
    expect(ok.rows).toHaveLength(1);
    expect(ok.error).toBeUndefined();
  });
});

describe("getUnifiedFromLake", () => {
  it("derives revenue/orders from the paid_orders metric, trying each column alias", async () => {
    dash(section("stripe_revenue", [{ metric: "paid_orders", revenue: "120.5", count: 3 }]));
    let u = await getUnifiedFromLake();
    expect(u.stripe).toMatchObject({ totalOrders: 3, revenue: 120.5 });

    dash(
      section("stripe_revenue", [{ metric: "paid_orders", amount: 40, value: null, count: null }])
    );
    u = await getUnifiedFromLake();
    expect(u.stripe).toMatchObject({ totalOrders: 0, revenue: 40 });
  });

  it("sums per-row amounts when there is no paid_orders row, and uses rowCount for orders", async () => {
    dash(
      section("stripe_revenue", [
        { amount_eur: 10 },
        { revenue: 5 },
        { amount: "2" },
        { amount: "junk" },
      ])
    );
    const u = await getUnifiedFromLake();
    expect(u.stripe).toMatchObject({ revenue: 17, totalOrders: 4 });
  });

  it("nulls the cards whose sections errored and lists them as missing", async () => {
    dash(
      section("stripe_revenue", [], "no parquet"),
      section("espocrm_funnel", [], "espo down"),
      section("attribution", [], "empty"),
      section("top_keywords", [], "gsc stale")
    );
    const u = await getUnifiedFromLake();
    expect(u.stripe).toBeNull();
    expect(u.pipeline).toBeNull();
    expect(u.attribution).toBeNull();
    expect(u.seo).toBeNull();
    expect(u.sectionsMissing).toEqual([
      "stripe_revenue",
      "espocrm_funnel",
      "attribution",
      "top_keywords",
    ]);
  });

  it("missing sections give empty-but-present cards", async () => {
    const u = await getUnifiedFromLake();
    expect(u.stripe).toMatchObject({ totalOrders: 0, revenue: 0, rows: [] });
    expect(u.pipeline).toEqual({ totalDeals: 0, totalValue: 0, byStage: {} });
    expect(u.attribution).toEqual([]);
  });

  it("maps stripe_revenue_daily rows into the unified daily trend", async () => {
    dash(
      section("stripe_revenue", [{ metric: "paid_orders", amount_eur: 3, value: 2 }]),
      section("stripe_revenue_daily", [
        { day: "2026-11-02", revenue_eur: "1.25", paid_orders: "2" },
        { day: "2026-11-01", revenue_eur: 2, paid_orders: 1 },
      ])
    );
    const u = await getUnifiedFromLake();
    const stripe = u.stripe as { dailyTrend?: Array<Record<string, unknown>> };
    expect(stripe.dailyTrend).toEqual([
      { day: "2026-11-01", revenueMinor: 200, events: 1, processed: 1, failed: 0 },
      { day: "2026-11-02", revenueMinor: 125, events: 2, processed: 2, failed: 0 },
    ]);
  });
});

describe("pipelineFromEspocrmGold", () => {
  it("labels open pipeline by lead_source and never fabricates deals from contacts", () => {
    expect(
      pipelineFromEspocrmGold([
        { lead_source: "lead", contact_count: 4 },
        { contact_count: "x", closed_won_revenue: null },
        { open_opportunities: "2", open_pipeline_value: "750" },
      ])
    ).toEqual({
      totalDeals: 2,
      totalValue: 750,
      byStage: { "(none)": { count: 2, value: 750 } },
    });
  });
});

describe("getRoiFromLake", () => {
  it("windows LinkedIn daily rows by day/date, excludes undated rows, and uses cost/conversions aliases", async () => {
    dash(
      section("linkedin_ads_daily", [
        { day: isoDay(1), spend: 10, impressions: 100, clicks: 5, leads: 1 },
        { date: isoDay(2), cost: "2.5", impressions: "50", clicks: null, conversions: 2 },
        { date: isoDay(400), spend: 999, impressions: 1, clicks: 1 },
        { spend: 1 },
      ]),
      section("linkedin_ads", [{ spend: 999, impressions: 999, clicks: 999 }]),
      section("stripe_revenue_daily", [
        { day: isoDay(1), revenue_eur: 27, paid_orders: 1 },
        { day: isoDay(400), revenue_eur: 999, paid_orders: 1 },
      ]),
      section("stripe_revenue", [{ metric: "paid_orders", amount_eur: 1026 }])
    );
    const roi = (await getRoiFromLake(30)) as {
      channels: Array<Record<string, unknown>>;
      totals: Record<string, unknown>;
    };
    expect(roi.channels[0]).toMatchObject({
      channel: "linkedin",
      configured: true,
      status: "gold",
      spendCents: 1250,
      impressions: 150,
      clicks: 5,
      platformLeads: 3,
      reason: "Served from gold linkedin_ads_daily (last 30d)",
    });
    expect(roi.totals).toMatchObject({ revenueCents: 2700, roas: 2.16 });
  });

  it("never labels historical or partial lifetime ad aggregates as current-window spend", async () => {
    dash(
      section("linkedin_ads", [
        {
          ad_set_name: "old campaign",
          first_day: isoDay(70),
          last_day: isoDay(45),
          spend: 19.38,
          impressions: 100,
          clicks: 4,
        },
        {
          ad_set_name: "partially overlapping campaign",
          first_day: isoDay(40),
          last_day: isoDay(1),
          spend: 50,
          impressions: 100,
          clicks: 4,
        },
      ]),
      section("stripe_revenue_daily", [])
    );
    const roi = (await getRoiFromLake(30)) as {
      channels: Array<Record<string, unknown>>;
      totals: Record<string, unknown>;
    };
    expect(roi.channels[0]).toMatchObject({
      configured: true,
      status: "empty_window",
      spendCents: 0,
      impressions: 0,
      clicks: 0,
    });
    expect(roi.totals.spendCents).toBe(0);
  });

  it("includes a lifetime aggregate only when its full reported range is inside the window", async () => {
    dash(
      section("linkedin_ads", [
        {
          ad_set_name: "recent campaign",
          first_day: isoDay(10),
          last_day: isoDay(2),
          spend: 20,
          impressions: 100,
          clicks: 4,
        },
      ]),
      section("stripe_revenue_daily", [])
    );
    const roi = (await getRoiFromLake(30)) as {
      channels: Array<Record<string, unknown>>;
    };
    expect(roi.channels[0]).toMatchObject({ status: "gold", spendCents: 2000 });
  });

  it("clamps the window and reports an empty-but-present LinkedIn section", async () => {
    dash(section("linkedin_ads", []), section("stripe_revenue", [{ amount: 5 }]));
    const roi = (await getRoiFromLake(0)) as Record<string, unknown> & {
      channels: Array<Record<string, unknown>>;
      totals: Record<string, unknown>;
    };
    expect(roi.windowDays).toBe(30);
    expect(roi.channels[0]).toMatchObject({
      configured: true,
      status: "empty_window",
      reason: "Gold linkedin_ads has no rows in the last 30d",
    });
    expect(roi.totals).toMatchObject({ revenueCents: null, roas: null });
    expect((await getRoiFromLake(5000)).windowDays).toBe(365);
  });

  it("propagates section errors into reason, totals and notes", async () => {
    dash(section("linkedin_ads", [], "token expired"), section("stripe_revenue", [], "no parquet"));
    const roi = (await getRoiFromLake()) as {
      channels: Array<Record<string, unknown>>;
      totals: Record<string, unknown>;
      notes: string[];
    };
    expect(roi.channels[0].reason).toBe("linkedin_ads: token expired");
    expect(roi.totals.revenueCents).toBeNull();
    expect(roi.notes).toContain("linkedin_ads: token expired");
    expect(roi.notes).toContain("stripe_revenue: no parquet");
  });
});

describe("getKpiFromLake", () => {
  it("defaults rows to [] and collects errors when sections are missing or broken", async () => {
    dash(section("top_keywords", [], "gsc stale"));
    const kpi = await getKpiFromLake();
    expect(kpi).toMatchObject({ revenueRows: [], funnelRows: [], errors: ["gsc stale"] });
  });
});

describe("getStripeSnapshotFromLake", () => {
  it("maps day/date/period, revenue/amount and count/orders/events aliases; skips null categories", async () => {
    dash(
      section("stripe_revenue", [
        { day: "2026-10-01", revenue: 10, count: 2, category: "store" },
        { date: "2026-10-02", amount: "5.5", orders: 1, category: "store" },
        { period: "2026-W40", events: 3 },
        { amount: "junk" },
      ])
    );
    const s = await getStripeSnapshotFromLake(14);
    expect(s.dailyTrend.map((d) => [d.day, d.revenueMinor, d.events])).toEqual([
      ["2026-10-01", 1000, 2],
      ["2026-10-02", 550, 1],
      ["2026-W40", 0, 3],
      ["", 0, 0],
    ]);
    expect(s.totals).toEqual({ events: 6, revenueMinor: 1550, processed: 6, failed: 0 });
    // byCategory uses the same count/orders/events aliases as dailyTrend
    expect(s.byCategory).toEqual({ store: { events: 3, revenueMinor: 1550 } });
    expect(s.windowDays).toBe(14);
  });

  it("per-category event counts add up to the totals for orders-only parquet rows", async () => {
    dash(
      section("stripe_revenue", [
        { day: "2026-10-01", revenue: 20, orders: 4, category: "store" },
        { day: "2026-10-02", revenue: 5, orders: 1, category: "consulting" },
        { day: "2026-10-03", revenue: 7, events: 2, category: "store" },
      ])
    );
    const s = await getStripeSnapshotFromLake();
    expect(s.byCategory).toEqual({
      store: { events: 6, revenueMinor: 2700 },
      consulting: { events: 1, revenueMinor: 500 },
    });
    const catEvents = Object.values(s.byCategory).reduce((n, c) => n + c.events, 0);
    expect(catEvents).toBe(s.totals.events);
    expect(s.totals.events).toBe(7);
  });

  it("returns an empty snapshot with the section error", async () => {
    dash(section("stripe_revenue", [], "no parquet"));
    const s = await getStripeSnapshotFromLake();
    expect(s.dailyTrend).toEqual([]);
    expect(s.error).toBe("no parquet");
  });
});
