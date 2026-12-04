/**
 * Regression tests for scripts/etl/materialize-datalake-insights.mjs.
 *
 * Bug fixed: extractMetrics emitted `<section>.rowCount` as a metric. The
 * LLM read `stripe_revenue.rowCount: 1` (one KPI row) as "1 paid order",
 * producing a Weekly Digest whose executive summary said "1 paid order"
 * while the revenue section said "paid orders: 0".
 */
import { describe, expect, it } from "vitest";

import {
  extractMetrics,
  sectionPack,
  buildPrompt,
  parseInsightJson,
  sanitizeInsightForDomain,
  DOMAINS,
  // @ts-expect-error - untyped .mjs module
} from "../scripts/etl/materialize-datalake-insights.mjs";

const gold = {
  generated_at: "2026-10-05T22:55:46.086Z",
  sections: [
    {
      section: "stripe_revenue",
      rowCount: 1,
      rows: [{ metric: "paid_orders", value: 0, amount_eur: 0 }],
    },
    {
      section: "linkedin_ads",
      rowCount: 2,
      rows: [
        {
          ad_set_name: "Cloudless boost",
          status: "active",
          spend_eur: 50.74,
          impressions: 2564,
          clicks: 97,
        },
        {
          ad_set_name: "Boost Post Engagement",
          status: "paused",
          spend_eur: 19.38,
          impressions: 3850,
          clicks: 118,
        },
      ],
    },
    { section: "espocrm_funnel", rowCount: 0, rows: [] },
    {
      section: "social_leads",
      rowCount: 1,
      rows: [{ dimension: "source", value: "website", leads: 13, espocrm_synced: 0 }],
    },
    {
      section: "top_keywords",
      rowCount: 1,
      rows: [
        {
          query: "cloudless",
          clicks: 2,
          impressions: 33,
          ctr: 0.06060606060606061,
          avg_position: 17.6,
        },
      ],
    },
  ],
};

describe("extractMetrics", () => {
  it("never emits section rowCount as a metric — row counts are not business figures", () => {
    const packs = sectionPack(gold, ["stripe_revenue", "linkedin_ads"]);
    const metrics = extractMetrics(packs);
    expect(metrics.some((m: { key: string }) => m.key.endsWith(".rowCount"))).toBe(false);
    // The KPI row's real values still surface
    expect(metrics).toContainEqual({ key: "stripe_revenue.value", value: 0 });
    expect(metrics).toContainEqual({ key: "stripe_revenue.amount_eur", value: 0 });
  });

  it("emits explicit section totals so one ad-set row is not mistaken for account totals", () => {
    const packs = sectionPack(gold, ["linkedin_ads"]);
    const metrics = extractMetrics(packs);
    expect(metrics).toContainEqual({ key: "linkedin_ads.total_spend_eur", value: 70.12 });
    expect(metrics).toContainEqual({ key: "linkedin_ads.total_impressions", value: 6414 });
    expect(metrics).toContainEqual({ key: "linkedin_ads.total_clicks", value: 215 });
  });

  it("computes totals from all gold rows, not only the truncated prompt sample", () => {
    const manyRowsGold = {
      sections: [
        {
          section: "linkedin_ads",
          rowCount: 20,
          rows: Array.from({ length: 20 }, (_, i) => ({
            ad_set_name: `set-${i}`,
            spend_eur: 1,
            impressions: 10,
            clicks: 1,
          })),
        },
      ],
    };
    const packs = sectionPack(manyRowsGold, ["linkedin_ads"]);
    expect(packs[0].rows).toHaveLength(15);
    const metrics = extractMetrics(packs);
    expect(metrics).toContainEqual({ key: "linkedin_ads.total_spend_eur", value: 20 });
    expect(metrics).toContainEqual({ key: "linkedin_ads.total_impressions", value: 200 });
    expect(metrics).toContainEqual({ key: "linkedin_ads.total_clicks", value: 20 });
  });

  it("emits rolling 30-day totals for day-level ads and revenue sections", () => {
    const day = (offset: number) => new Date(Date.now() - offset * 86_400_000).toISOString().slice(0, 10);
    const dailyGold = {
      sections: [
        {
          section: "linkedin_ads_daily",
          rowCount: 2,
          rows: [
            { day: day(1), spend_eur: 10, impressions: 100, clicks: 5, leads: 1, conversions: 1 },
            { day: day(60), spend_eur: 90, impressions: 900, clicks: 45, leads: 9, conversions: 9 },
          ],
        },
        {
          section: "stripe_revenue_daily",
          rowCount: 2,
          rows: [
            { day: day(1), revenue_eur: 20, paid_orders: 2 },
            { day: day(60), revenue_eur: 80, paid_orders: 8 },
          ],
        },
      ],
    };
    const metrics = extractMetrics(sectionPack(dailyGold, ["linkedin_ads_daily", "stripe_revenue_daily"]));
    expect(metrics).toContainEqual({ key: "linkedin_ads_daily.total_spend_eur", value: 100 });
    expect(metrics).toContainEqual({ key: "linkedin_ads_daily.total_30d_spend_eur", value: 10 });
    expect(metrics).toContainEqual({ key: "stripe_revenue_daily.total_revenue_eur", value: 100 });
    expect(metrics).toContainEqual({ key: "stripe_revenue_daily.total_30d_revenue_eur", value: 20 });
    expect(metrics).toContainEqual({ key: "stripe_revenue_daily.total_30d_paid_orders", value: 2 });
  });

  it("emits error entries for missing/errored sections", () => {
    const packs = sectionPack(gold, ["nonexistent_section"]);
    const metrics = extractMetrics(packs);
    expect(metrics).toContainEqual({ key: "nonexistent_section.error", value: "missing from gold" });
  });

  it("converts gold GSC ctr fractions to ctrPct percent and rounds floats", () => {
    const packs = sectionPack(gold, ["top_keywords"]);
    const metrics = extractMetrics(packs);
    // 0.060606… fraction → 6.06 percent under a self-describing key
    expect(metrics).toContainEqual({ key: "top_keywords.ctrPct", value: 6.06 });
    expect(metrics).toContainEqual({ key: "top_keywords.clicks", value: 2 });
    expect(metrics).toContainEqual({ key: "top_keywords.impressions", value: 33 });
    expect(metrics.some((m: { key: string }) => m.key === "top_keywords.ctr")).toBe(false);
  });
});

describe("sectionPack", () => {
  it("flags missing sections with an error pack", () => {
    const packs = sectionPack(gold, ["stripe_revenue", "missing_thing"]);
    expect(packs[1]).toEqual({ section: "missing_thing", error: "missing from gold" });
  });
});

describe("DOMAINS", () => {
  it("crm_funnel includes social_leads so empty funnel is not misread as zero leads", () => {
    const crm = DOMAINS.find((d: { domain: string }) => d.domain === "crm_funnel");
    expect(crm.sections).toContain("social_leads");
  });

  it("seo feeds query/country/device context, not just top_keywords", () => {
    const seo = DOMAINS.find((d: { domain: string }) => d.domain === "seo");
    for (const s of ["top_keywords", "gsc_query_pages", "gsc_countries", "gsc_devices"]) {
      expect(seo.sections).toContain(s);
    }
  });
});

describe("buildPrompt", () => {
  it("instructs the model not to treat row counts as business figures", () => {
    const prompt = buildPrompt("revenue", [], []);
    expect(prompt).toMatch(/NUMBER OF ROWS/i);
    expect(prompt).toMatch(/status "active"/i);
    expect(prompt).toMatch(/total_\*/i);
    expect(prompt).toMatch(/never treat the first row as/i);
  });

  it("frames the seo domain as organic GSC so it cannot produce paid-ad advice", () => {
    const prompt = buildPrompt("seo", [], []);
    expect(prompt).toMatch(/ORGANIC Google Search Console/i);
    expect(prompt).toMatch(/never mention ad spend/i);
  });
});

describe("sanitizeInsightForDomain", () => {
  it("strips paid-ad bullets and replaces a contaminated summary for seo", () => {
    const out = sanitizeInsightForDomain("seo", "Increase the ad set budget to win position.", [
      "Optimize titles/meta for high-impression queries.",
      "Update the ad creative to improve ad relevance.",
      "Add more keywords to the ad set to reduce costs.",
    ]);
    expect(out.summary).not.toMatch(/ad set|budget/i);
    expect(out.bullets).toEqual(["Optimize titles/meta for high-impression queries."]);
  });

  it("keeps legit organic phrases like 'crawl budget'", () => {
    const bullets = ["Improve internal linking so the crawl budget reaches deep pages."];
    const out = sanitizeInsightForDomain("seo", "Summary.", bullets);
    expect(out.bullets).toEqual(bullets);
  });

  it("leaves other domains untouched", () => {
    const bullets = ["Raise the ad set budget on winners."];
    const out = sanitizeInsightForDomain("ads", "Paid spend summary.", bullets);
    expect(out.summary).toBe("Paid spend summary.");
    expect(out.bullets).toEqual(bullets);
  });
});

describe("parseInsightJson", () => {
  it("parses fenced/thinking-wrapped model output", () => {
    const parsed = parseInsightJson(
      '<thinking>blah</thinking>```json\n{"summary":"s","bullets":["b"],"confidence":"high"}\n```'
    );
    expect(parsed.summary).toBe("s");
  });
});
