import { describe, expect, it } from "vitest";

import {
  buildGscWeeklyGold,
  espocrmEmail,
  espocrmFunnel,
  isTestEspoContact,
  linkedinAdsDailyTruth,
  stripeRevenueDaily,
  // @ts-expect-error - untyped .mjs module
} from "../scripts/etl/materialize-datalake-snapshots.mjs";

describe("espocrmFunnel gold semantics", () => {
  it("counts open opportunities separately from contacts and closed-won deals", () => {
    const rows = espocrmFunnel(
      [
        { contact_id: "c1", lead_source: "LinkedIn" },
        { contact_id: "c2", lead_source: "LinkedIn" },
        { contact_id: "c3", lead_source: "Direct" },
      ],
      [
        { opportunity_id: "o1", lead_source: "LinkedIn", stage: "Prospecting", amount: 1200 },
        { opportunity_id: "o2", lead_source: "LinkedIn", stage: "Negotiation", amount: 800 },
        { opportunity_id: "o3", lead_source: "LinkedIn", stage: "Closed Won", amount: 5000 },
        { opportunity_id: "o4", lead_source: "Direct", stage: "Closed Lost", amount: 300 },
      ]
    );

    const linkedin = rows.find((r: { lead_source: string }) => r.lead_source === "LinkedIn");
    expect(linkedin).toMatchObject({
      contact_count: 2,
      opportunity_count: 3,
      open_opportunities: 2,
      open_pipeline_value: 2000,
      closed_won_deals: 1,
      closed_won_revenue: 5000,
      closed_lost_deals: 0,
    });
    const direct = rows.find((r: { lead_source: string }) => r.lead_source === "Direct");
    expect(direct).toMatchObject({
      contact_count: 1,
      opportunity_count: 1,
      open_opportunities: 0,
      open_pipeline_value: 0,
      closed_lost_deals: 1,
    });
  });

  it("contacts without opportunities do not become open deals", () => {
    const rows = espocrmFunnel([{ contact_id: "c1", lead_source: "Organic" }], []);
    expect(rows[0]).toMatchObject({
      contact_count: 1,
      open_opportunities: 0,
      open_pipeline_value: 0,
    });
  });

  it("excludes E2E/test contacts from funnel counts", () => {
    const rows = espocrmFunnel(
      [
        { contact_id: "c1", lead_source: "Web Site", email: "real@acme.com" },
        { contact_id: "t1", lead_source: "Web Site", email: "e2e-survey-1@example.com" },
        { contact_id: "t2", lead_source: "Web Site", email: "e2e-webhook@cloudless.gr" },
        {
          contact_id: "t3",
          lead_source: "Web Site",
          email: "someone@gmail.com",
          first_name: "Devin E2E",
          last_name: "Webhook Test",
        },
      ],
      []
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ lead_source: "Web Site", contact_count: 1 });
  });

  it("counts Lead entities per source and flags emailable ones", () => {
    const rows = espocrmFunnel(
      [{ contact_id: "c1", lead_source: "Web Site" }],
      [],
      [
        { lead_id: "l1", source: "Newsletter", email: "a@acme.com" },
        { lead_id: "l2", source: "Newsletter" },
        { lead_id: "l3", source: "Web Site", email: "b@acme.com" },
        { lead_id: "l4", source: "Web Site", email: "e2e-x@example.com" },
      ]
    );
    const newsletter = rows.find((r: { lead_source: string }) => r.lead_source === "Newsletter");
    expect(newsletter).toMatchObject({ lead_count: 2, leads_with_email: 1 });
    const web = rows.find((r: { lead_source: string }) => r.lead_source === "Web Site");
    expect(web).toMatchObject({
      lead_count: 1,
      leads_with_email: 1,
      contact_count: 1,
    });
  });

  it("returns a leads-only funnel when contacts and opportunities are absent", () => {
    const rows = espocrmFunnel(null, null, [
      { lead_id: "l1", source: "Partner", email: "p@acme.com" },
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      lead_source: "Partner",
      lead_count: 1,
      leads_with_email: 1,
    });
  });

  it("keeps every lead source so downstream section totals are not truncated", () => {
    const contacts = Array.from({ length: 25 }, (_, i) => ({
      contact_id: `c${i}`,
      lead_source: `Source ${i}`,
    }));
    const opportunities = Array.from({ length: 25 }, (_, i) => ({
      opportunity_id: `o${i}`,
      lead_source: `Source ${i}`,
      stage: "Prospecting",
      amount: 100,
    }));
    const rows = espocrmFunnel(contacts, opportunities);
    expect(rows).toHaveLength(25);
    expect(
      rows.reduce(
        (sum: number, r: { open_pipeline_value: number }) => sum + r.open_pipeline_value,
        0
      )
    ).toBe(2500);
  });
});

describe("espocrmEmail gold semantics", () => {
  it("aggregates only email/newsletter campaigns and derives rates from sent mail", () => {
    const rows = espocrmEmail(
      [{ contact_id: "c1" }, { contact_id: "c2" }],
      [
        { campaign_id: "e1", type: "Email", sent_count: 100, opened_count: 40, clicked_count: 8 },
        {
          campaign_id: "n1",
          type: "Newsletter",
          sent_count: 50,
          opened_count: 10,
          clicked_count: 2,
        },
        {
          campaign_id: "a1",
          type: "Advertising",
          sent_count: 999,
          opened_count: 999,
          clicked_count: 999,
        },
      ]
    );
    expect(rows[0]).toEqual({
      total_leads: 0,
      leads_with_email: 0,
      total_contacts: 2,
      total_campaigns: 2,
      emails_sent: 150,
      emails_opened: 50,
      emails_clicked: 10,
      avg_open_rate_pct: 33.33,
      avg_click_rate_pct: 6.67,
    });
  });

  it("excludes test contacts from total_contacts", () => {
    const rows = espocrmEmail(
      [
        { contact_id: "c1", email: "real@acme.com" },
        { contact_id: "t1", email: "qa@service.test" },
      ],
      [{ campaign_id: "e1", type: "Email", sent_count: 10, opened_count: 5, clicked_count: 1 }]
    );
    expect(rows[0].total_contacts).toBe(1);
  });

  it("counts leads and emailable leads, excluding test records", () => {
    const rows = espocrmEmail(
      [],
      [],
      [
        { lead_id: "l1", email: "real@acme.com" },
        { lead_id: "l2" },
        { lead_id: "l3", email: "e2e-survey-1@example.com" },
      ]
    );
    expect(rows[0]).toMatchObject({ total_leads: 2, leads_with_email: 1 });
  });
});

describe("isTestEspoContact", () => {
  it("flags reserved domains, e2e localparts, staff domain, and E2E names", () => {
    expect(isTestEspoContact({ email: "a@example.com" })).toBe(true);
    expect(isTestEspoContact({ email: "a@foo.test" })).toBe(true);
    expect(isTestEspoContact({ email: "e2e-x@acme.com" })).toBe(true);
    expect(isTestEspoContact({ email: "x+e2e@acme.com" })).toBe(true);
    expect(isTestEspoContact({ email: "staff@cloudless.gr" })).toBe(true);
    expect(isTestEspoContact({ email: "a@gmail.com", first_name: "Devin E2E" })).toBe(true);
    expect(isTestEspoContact({ email: "real@acme.com" })).toBe(false);
    expect(isTestEspoContact({ contact_id: "c1" })).toBe(false);
  });
});

describe("linkedinAdsDailyTruth", () => {
  it("falls back to LinkedIn API rows when imported daily rows have no campaign performance", () => {
    const rows = linkedinAdsDailyTruth(
      [{ report_type: "demographics", day: "2026-11-03", spend_eur: 99 }],
      [
        {
          campaign_id: "c1",
          campaign_name: "API Campaign",
          day: "2026-11-03",
          spend: 4.25,
          impressions: 50,
          clicks: 2,
          conversions: 3,
        },
      ]
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      campaign_name: "API Campaign",
      spend_eur: 4.25,
      leads: 3,
      conversions: 3,
    });
  });

  it("keeps only dated campaign-performance rows and normalizes spend aliases", () => {
    const rows = linkedinAdsDailyTruth(
      [
        {
          report_type: "campaign_performance",
          day: "2026-11-02",
          ad_set_id: "a1",
          ad_set_name: "Set 1",
          campaign_name: "Campaign",
          spend_eur: 2.5,
          impressions: 100,
          clicks: 4,
          leads: 1,
        },
        { report_type: "demographics", day: "2026-11-03", spend_eur: 99 },
        { report_type: "campaign_performance", ad_set_id: "bad", spend_eur: 99 },
      ],
      null
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      day: "2026-11-02",
      spend_eur: 2.5,
      spend: 2.5,
      impressions: 100,
      clicks: 4,
      leads: 1,
      ctr: 0.04,
    });
  });
  it("does not truncate long daily histories", () => {
    const input = Array.from({ length: 501 }, (_, i) => ({
      report_type: "campaign_performance",
      day: new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10),
      ad_set_id: `a${i}`,
      spend_eur: 1,
    }));
    expect(linkedinAdsDailyTruth(input, null)).toHaveLength(501);
  });
});

describe("stripeRevenueDaily", () => {
  it("groups paid non-test transactions by day in euros", () => {
    const rows = stripeRevenueDaily([
      {
        transaction_id: "t1",
        stripe_id: "cs_live_1",
        status: "paid",
        amount_cents: 1200,
        paid_at: "2026-11-02T10:00:00Z",
      },
      {
        transaction_id: "t2",
        stripe_id: "in_live_1",
        status: "paid",
        amount_cents: 300,
        created_at: "2026-11-02T11:00:00Z",
      },
      {
        transaction_id: "t3",
        stripe_id: "cs_test_1",
        status: "paid",
        amount_cents: 99900,
        paid_at: "2026-11-02T12:00:00Z",
      },
      {
        transaction_id: "t4",
        stripe_id: "cs_live_2",
        status: "open",
        amount_cents: 99900,
        paid_at: "2026-11-02T12:00:00Z",
      },
    ]);
    expect(rows).toEqual([{ day: "2026-11-02", paid_orders: 2, revenue_eur: 15 }]);
  });
});

describe("buildGscWeeklyGold", () => {
  it("uses property totals for the snapshot and builds finalized 7-day reports from daily parquet", () => {
    const daily = Array.from({ length: 14 }, (_, i) => {
      const day = String(i + 1).padStart(2, "0");
      return { date: `2026-11-${day}`, clicks: 1, impressions: 10, ctr: 0.1, position: 10 };
    });
    const queryDaily = [
      { date: "2026-11-02", query: "alpha", clicks: 1, impressions: 10, ctr: 0.1, position: 5 },
      { date: "2026-11-10", query: "alpha", clicks: 1, impressions: 10, ctr: 0.1, position: 5 },
      { date: "2026-11-10", query: "beta", clicks: 0, impressions: 5, ctr: 0, position: 20 },
      { date: "2026-11-11", query: "gamma", clicks: 1, impressions: 15, ctr: 0.0667, position: 8 },
    ];
    const countryDaily = [
      { date: "2026-11-10", country: "grc", clicks: 1, impressions: 10, ctr: 0.1, position: 8 },
    ];
    const deviceDaily = [
      { date: "2026-11-10", device: "MOBILE", clicks: 2, impressions: 20, ctr: 0.1, position: 8 },
      { date: "2026-11-10", device: "DESKTOP", clicks: 1, impressions: 10, ctr: 0.1, position: 8 },
    ];

    const gold = buildGscWeeklyGold({
      keywords: [],
      countries: [],
      devices: [],
      totals: [
        {
          start_date: "2026-11-01",
          end_date: "2026-11-28",
          data_state: "final",
          clicks: 100,
          impressions: 1000,
          ctr: 0.1,
          position: 12.5,
        },
      ],
      daily,
      queryDaily,
      countryDaily,
      deviceDaily,
    });

    expect(gold.window).toMatchObject({
      days: 28,
      startDate: "2026-11-01",
      endDate: "2026-11-28",
      dataState: "final",
      grain: "window",
    });
    expect(gold.snapshot).toMatchObject({
      clicks: 100,
      impressions: 1000,
      ctr: 10,
      avgPosition: 12.5,
      organicKeywords: 3,
    });
    expect(gold.reports).toHaveLength(2);
    expect(gold.reports[0]).toMatchObject({
      week: "Week ending 2026-11-14",
      startDate: "2026-11-08",
      endDate: "2026-11-14",
      windowDays: 7,
      coveredDays: 7,
      partial: false,
      grain: "week",
      dataState: "final",
      clicks: 7,
      impressions: 70,
      avgPosition: 10,
      keywords: 3,
      topCountry: "grc",
      mobilePct: 66.7,
    });
    expect(gold.reports[1]).toMatchObject({
      endDate: "2026-11-07",
      clicks: 7,
      impressions: 70,
      keywords: 1,
    });
  });

  it("falls back to impression-weighted keyword aggregates when only legacy window rows exist", () => {
    const gold = buildGscWeeklyGold({
      keywords: [
        {
          query: "alpha",
          page: "/a",
          clicks: 1,
          impressions: 10,
          ctr: 0.1,
          position: 5,
          start_date: "2026-11-01",
          end_date: "2026-11-28",
        },
        {
          query: "alpha",
          page: "/b",
          clicks: 1,
          impressions: 30,
          ctr: 0.033,
          position: 15,
          start_date: "2026-11-01",
          end_date: "2026-11-28",
        },
        {
          query: "beta",
          page: "/a",
          clicks: 0,
          impressions: 5,
          ctr: 0,
          position: 20,
          start_date: "2026-11-01",
          end_date: "2026-11-28",
        },
      ],
      countries: [],
      devices: [],
    });

    expect(gold.snapshot).toMatchObject({
      clicks: 2,
      impressions: 45,
      avgPosition: 13.3,
      organicKeywords: 2,
    });
    expect(gold.keywordStats).toHaveLength(2);
    expect(gold.reports[0]).toMatchObject({
      grain: "window",
      dataState: "legacy",
      keywords: 2,
    });
  });
});
