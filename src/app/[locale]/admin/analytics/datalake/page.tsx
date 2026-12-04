/**
 * Admin → Analytics → Datalake
 *
 * Snapshot-first gold serving: R2 `admin-datalake.json` from
 * materialize-datalake-snapshots, plus D1 hot overlay for acquisition /
 * attribution. Never calls live Stripe / GSC / Sentry / Espo / Postiz / n8n.
 */
"use client";

import { Fragment, useCallback, useEffect, useState } from "react";
import { fetchWithAuth } from "@/lib/fetch-with-auth";
import { downloadCsvFile, rowsToCsv } from "@/lib/csv-export";
import { InsightPanel } from "@/components/admin/InsightPanel";

type Row = Record<string, string | number | null>;

interface SectionResult {
  section: string;
  rows?: Row[];
  rowCount?: number;
  fromCache?: boolean;
  error?: string;
}

interface DatalakeResponse {
  generated_at: string;
  cache: string;
  source?: "gold" | "hot_only" | "empty";
  sections: SectionResult[];
  freshness?: {
    generated_at?: string;
    sources?: Record<
      string,
      { exists?: boolean; last_etl_at?: string | null; size?: number | null }
    >;
  };
}

const SECTION_META: Record<
  string,
  {
    title: string;
    subtitle: string;
    columns: { key: string; label: string; format?: "int" | "money" | "pct" | "decimal" }[];
  }
> = {
  acquisition_funnel: {
    title: "Acquisition funnel — last 30 days",
    subtitle: "Hot path: D1 analytics_events (live product events).",
    columns: [
      { key: "day", label: "Day" },
      { key: "sessions", label: "Sessions", format: "int" },
      { key: "signups", label: "Signups", format: "int" },
      { key: "purchasers", label: "Purchasers", format: "int" },
      { key: "revenue", label: "Revenue", format: "money" },
    ],
  },
  attribution: {
    title: "Attribution by UTM source/medium",
    subtitle: "Hot path: D1 analytics_events (90-day window).",
    columns: [
      { key: "utm_source", label: "Source" },
      { key: "utm_medium", label: "Medium" },
      { key: "utm_campaign", label: "Campaign" },
      { key: "sessions", label: "Sessions", format: "int" },
      { key: "purchases", label: "Purchases", format: "int" },
      { key: "revenue", label: "Revenue", format: "money" },
    ],
  },
  top_keywords: {
    title: "GSC top keywords",
    subtitle: "Gold: R2 snapshot from gsc-to-r2 parquet.",
    columns: [
      { key: "query", label: "Query" },
      { key: "clicks", label: "Clicks", format: "int" },
      { key: "impressions", label: "Impressions", format: "int" },
      { key: "ctr", label: "CTR", format: "pct" },
      { key: "avg_position", label: "Avg pos", format: "decimal" },
    ],
  },
  top_pages: {
    title: "GSC top pages",
    subtitle: "Gold: rolled up from keywords parquet page column.",
    columns: [
      { key: "page", label: "Page" },
      { key: "clicks", label: "Clicks", format: "int" },
      { key: "impressions", label: "Impressions", format: "int" },
      { key: "ctr", label: "CTR", format: "pct" },
      { key: "avg_position", label: "Avg pos", format: "decimal" },
    ],
  },
  gsc_countries: {
    title: "GSC countries",
    subtitle: "Gold: R2 snapshot from gsc-to-r2 countries parquet.",
    columns: [
      { key: "country", label: "Country" },
      { key: "clicks", label: "Clicks", format: "int" },
      { key: "impressions", label: "Impressions", format: "int" },
      { key: "ctr", label: "CTR", format: "pct" },
      { key: "avg_position", label: "Avg pos", format: "decimal" },
    ],
  },
  gsc_devices: {
    title: "GSC devices",
    subtitle: "Gold: R2 snapshot from gsc-to-r2 devices parquet.",
    columns: [
      { key: "device", label: "Device" },
      { key: "clicks", label: "Clicks", format: "int" },
      { key: "impressions", label: "Impressions", format: "int" },
      { key: "ctr", label: "CTR", format: "pct" },
      { key: "avg_position", label: "Avg pos", format: "decimal" },
    ],
  },
  gsc_query_pages: {
    title: "GSC query × page",
    subtitle: "Gold: top query+page pairs from keywords parquet.",
    columns: [
      { key: "query", label: "Query" },
      { key: "page", label: "Page" },
      { key: "clicks", label: "Clicks", format: "int" },
      { key: "impressions", label: "Impressions", format: "int" },
      { key: "ctr", label: "CTR", format: "pct" },
      { key: "position", label: "Pos", format: "decimal" },
    ],
  },
  linkedin_ads: {
    title: "LinkedIn ads — per-campaign aggregate",
    subtitle: "Gold: R2 snapshot from report imports or linkedin-ads-to-r2 parquet.",
    columns: [
      { key: "campaign_name", label: "Campaign" },
      { key: "impressions", label: "Impressions", format: "int" },
      { key: "clicks", label: "Clicks", format: "int" },
      { key: "ctr", label: "CTR", format: "pct" },
      { key: "spend", label: "Spend", format: "money" },
      { key: "conversions", label: "Conv", format: "int" },
      { key: "cpc", label: "CPC", format: "money" },
      { key: "cost_per_conversion", label: "CPA", format: "money" },
    ],
  },
  linkedin_ads_daily: {
    title: "LinkedIn ads — daily",
    subtitle: "Gold: day-level ad rows used for rolling-window ROI.",
    columns: [
      { key: "day", label: "Day" },
      { key: "campaign_name", label: "Campaign" },
      { key: "impressions", label: "Impressions", format: "int" },
      { key: "clicks", label: "Clicks", format: "int" },
      { key: "ctr", label: "CTR", format: "pct" },
      { key: "spend", label: "Spend", format: "money" },
      { key: "leads", label: "Leads", format: "int" },
      { key: "conversions", label: "Conv", format: "int" },
    ],
  },
  top_errors: {
    title: "Top Sentry errors (14-day count)",
    subtitle: "Gold: R2 snapshot from sentry-to-r2 parquet.",
    columns: [
      { key: "short_id", label: "ID" },
      { key: "title", label: "Title" },
      { key: "level", label: "Level" },
      { key: "count_14d", label: "Count 14d", format: "int" },
      { key: "user_count", label: "Users", format: "int" },
      { key: "last_seen", label: "Last seen" },
    ],
  },
  espocrm_funnel: {
    title: "EspoCRM funnel by lead source",
    subtitle: "Gold: contacts plus open/won/lost opportunity rollups from espocrm-to-r2 parquet.",
    columns: [
      { key: "lead_source", label: "Source" },
      { key: "contact_count", label: "Contacts", format: "int" },
      { key: "opportunity_count", label: "Opps", format: "int" },
      { key: "open_opportunities", label: "Open", format: "int" },
      { key: "open_pipeline_value", label: "Open value", format: "money" },
      { key: "closed_won_deals", label: "Won", format: "int" },
      { key: "closed_won_revenue", label: "Won revenue", format: "money" },
      { key: "closed_lost_deals", label: "Lost", format: "int" },
    ],
  },
  espocrm_email: {
    title: "EspoCRM email marketing",
    subtitle: "Gold: contact and campaign engagement rollup from espocrm-to-r2 parquet.",
    columns: [
      { key: "total_contacts", label: "Contacts", format: "int" },
      { key: "total_campaigns", label: "Campaigns", format: "int" },
      { key: "emails_sent", label: "Sent", format: "int" },
      { key: "emails_opened", label: "Opened", format: "int" },
      { key: "emails_clicked", label: "Clicked", format: "int" },
      { key: "avg_open_rate_pct", label: "Open %", format: "decimal" },
      { key: "avg_click_rate_pct", label: "Click %", format: "decimal" },
    ],
  },
  stripe_revenue: {
    title: "Stripe revenue (gold)",
    subtitle: "Gold: R2 snapshot from stripe-to-r2 transactions parquet.",
    columns: [
      { key: "metric", label: "Metric" },
      { key: "value", label: "Count", format: "int" },
      { key: "amount_eur", label: "Amount €", format: "money" },
    ],
  },
  stripe_revenue_daily: {
    title: "Stripe revenue — daily",
    subtitle: "Gold: paid orders by paid/created day; used for rolling-window ROI.",
    columns: [
      { key: "day", label: "Day" },
      { key: "paid_orders", label: "Orders", format: "int" },
      { key: "revenue_eur", label: "Revenue", format: "money" },
    ],
  },
  n8n_ops: {
    title: "n8n operations",
    subtitle: "Gold: R2 snapshot from n8n-to-r2 parquet.",
    columns: [
      { key: "metric", label: "Metric" },
      { key: "value", label: "Value", format: "decimal" },
    ],
  },
  postiz_ops: {
    title: "Postiz operations (legacy)",
    subtitle: "Gold: R2 snapshot from postiz-to-r2 parquet. Superseded by SocialAuto sections.",
    columns: [
      { key: "metric", label: "Metric" },
      { key: "value", label: "Value", format: "int" },
    ],
  },
  socialauto_ops: {
    title: "SocialAuto operations",
    subtitle: "Gold: R2 JSON from SocialAuto datalake_export task (lake/socialauto-*).",
    columns: [
      { key: "metric", label: "Metric" },
      { key: "value", label: "Value", format: "int" },
    ],
  },
  social_engagement: {
    title: "Social engagement by platform",
    subtitle: "Gold: SocialAuto insights engine — official API metrics + benchmarks.",
    columns: [
      { key: "platform", label: "Platform" },
      { key: "focus_tier", label: "Tier" },
      { key: "confidence", label: "Conf" },
      { key: "posts", label: "Posts", format: "int" },
      { key: "impressions", label: "Impressions", format: "int" },
      { key: "engagement", label: "Engagement", format: "int" },
      { key: "median_eng_per_post", label: "Med/post", format: "decimal" },
      { key: "er_wilson_low_pct", label: "ER floor %", format: "decimal" },
      { key: "er_by_followers_pct", label: "ER/foll %", format: "decimal" },
      { key: "benchmark_verdict", label: "Benchmark" },
      { key: "momentum_7d_pct", label: "7d %", format: "decimal" },
      { key: "momentum_7d_engagement_z", label: "z", format: "decimal" },
      { key: "best_hour_athens", label: "Best hr", format: "int" },
      { key: "followers", label: "Followers", format: "int" },
      { key: "follower_net", label: "Net", format: "int" },
      { key: "follower_slope_per_day", label: "Slope/d", format: "decimal" },
      { key: "counter_resets", label: "Resets", format: "int" },
      { key: "data_warnings", label: "Warnings" },
    ],
  },
  social_outliers: {
    title: "Social outliers",
    subtitle: "Gold: IQR-fence outliers (viral / underperformer posts) + follower anomalies.",
    columns: [
      { key: "platform", label: "Platform" },
      { key: "kind", label: "Kind" },
      { key: "post_id", label: "Post" },
      { key: "engagement", label: "Engagement", format: "int" },
      { key: "engagement_rate", label: "ER %", format: "decimal" },
      { key: "platform_median", label: "Median", format: "decimal" },
    ],
  },
  social_recommendations: {
    title: "Social recommendations",
    subtitle: "Gold: deterministic recommendations from the SocialAuto insights engine.",
    columns: [
      { key: "priority", label: "Priority" },
      { key: "type", label: "Type" },
      { key: "platform", label: "Platform" },
      { key: "text", label: "Recommendation" },
    ],
  },
  social_monetization: {
    title: "Social monetization gates",
    subtitle:
      "Gold: creator-program eligibility per active account (lake/socialauto-monetization/gates.json).",
    columns: [
      { key: "platform", label: "Platform" },
      { key: "handle", label: "Account" },
      { key: "program", label: "Program" },
      { key: "role", label: "Role" },
      { key: "followers", label: "Followers", format: "int" },
      { key: "follower_slope_per_day", label: "Slope/d", format: "decimal" },
      { key: "criteria_met", label: "Met", format: "int" },
      { key: "criteria_total", label: "Of", format: "int" },
      { key: "criteria_unknown", label: "?", format: "int" },
    ],
  },
  social_leads: {
    title: "Social leads",
    subtitle:
      "Gold: leads captured via social channels (PII-minimized). Real-time → EspoCRM webhook.",
    columns: [
      { key: "dimension", label: "Dimension" },
      { key: "value", label: "Value" },
      { key: "leads", label: "Leads", format: "int" },
      { key: "espocrm_synced", label: "In CRM", format: "int" },
    ],
  },
  social_attribution: {
    title: "Social attribution (web events)",
    subtitle: "Gold: UTM rollup from SocialAuto web_analytics_events (90-day window).",
    columns: [
      { key: "utm_source", label: "Source" },
      { key: "utm_medium", label: "Medium" },
      { key: "utm_campaign", label: "Campaign" },
      { key: "events", label: "Events", format: "int" },
      { key: "sessions", label: "Sessions", format: "int" },
    ],
  },
  appflowy_activity: {
    title: "AppFlowy activity",
    subtitle: "Gold: R2 snapshot from appflowy-to-r2 parquet.",
    columns: [
      { key: "metric", label: "Metric" },
      { key: "value", label: "Value", format: "int" },
    ],
  },
  rfm_churn: {
    title: "RFM / churn scores",
    subtitle: "Gold: R2 snapshot from ml-parquet scores_rfm + scores_churn (email join).",
    columns: [
      { key: "email", label: "Email" },
      { key: "rfm_score", label: "RFM", format: "decimal" },
      { key: "recency_days", label: "Recency", format: "int" },
      { key: "frequency", label: "Freq", format: "int" },
      { key: "monetary", label: "Monetary", format: "money" },
      { key: "churn_score", label: "Churn", format: "decimal" },
      { key: "risk_band", label: "Risk" },
    ],
  },
  freshness: {
    title: "ETL freshness",
    subtitle: "Gold: last_etl_at / size per silver parquet key (from materialize).",
    columns: [
      { key: "source", label: "Source key" },
      { key: "exists", label: "Exists", format: "int" },
      { key: "last_etl_at", label: "Last ETL" },
      { key: "size", label: "Bytes", format: "int" },
    ],
  },
};

function fmt(v: string | number | null, format?: "int" | "money" | "pct" | "decimal"): string {
  if (v === null || v === undefined || v === "") return "—";
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n) && typeof v === "string") return v;
  if (!Number.isFinite(n)) return String(v);
  if (format === "int") return Math.round(n).toLocaleString();
  if (format === "money") return `€${n.toLocaleString(undefined, { maximumFractionDigits: 2 })}`;
  if (format === "pct") return `${(n * 100).toFixed(2)}%`;
  if (format === "decimal") return n.toFixed(3);
  return String(v);
}

function sourceBadge(source: DatalakeResponse["source"]): string {
  if (source === "gold") return "GOLD SNAPSHOT";
  if (source === "hot_only") return "HOT D1 ONLY";
  return "EMPTY";
}

export default function DatalakeDashboardPage() {
  const [data, setData] = useState<DatalakeResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);

  const load = useCallback(async (refresh = false) => {
    setLoading(true);
    setErr(null);
    try {
      const res = await fetchWithAuth(
        `/api/admin/analytics/datalake${refresh ? "?refresh=1" : ""}`
      );
      if (res.status === 429) {
        throw new Error("Too many admin requests — wait a few seconds and retry.");
      }
      if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
      const body = (await res.json()) as DatalakeResponse;
      setData(body);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const t = setTimeout(() => {
      void load();
    }, 0);
    return () => clearTimeout(t);
  }, [load]);

  const generatedAt = data
    ? new Date(data.generated_at).toLocaleString(undefined, { timeZone: "Europe/Athens" })
    : "—";

  return (
    <div
      className="space-y-6"
      style={{
        color: "var(--ink-primary)",
      }}
    >
      <header
        className="flex flex-wrap items-end justify-between gap-3 pb-4"
        style={{ borderBottom: "1px solid var(--border-subtle)" }}
      >
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Datalake dashboard</h1>
          <p className="text-sm" style={{ color: "var(--ink-muted)" }}>
            Gold serving from R2 snapshot (+ D1 hot funnel). Generated at {generatedAt}.
            {data?.source && (
              <span
                className="ml-2 rounded-full px-2 py-0.5 font-mono text-xs"
                style={{ background: "var(--surface-subtle)" }}
              >
                {sourceBadge(data.source)}
              </span>
            )}
          </p>
        </div>
        <div className="flex gap-2">
          <button
            type="button"
            onClick={() => load(false)}
            disabled={loading}
            className="rounded-md px-3 py-1.5 text-sm disabled:opacity-50"
            style={{
              border: "1px solid var(--border-strong)",
              background: "var(--surface-raised)",
              color: "var(--ink-primary)",
            }}
          >
            Reload
          </button>
          <button
            type="button"
            onClick={() => load(true)}
            disabled={loading}
            className="rounded-md px-3 py-1.5 text-sm disabled:opacity-50"
            style={{
              background: "var(--accent)",
              color: "var(--accent-on)",
            }}
          >
            Re-read gold snapshot
          </button>
        </div>
      </header>

      <InsightPanel domain="executive" />

      {err && (
        <div
          className="rounded-md p-4 text-sm"
          style={{
            border: "1px solid var(--danger)",
            background: "rgb(192 57 43 / 0.08)",
            color: "var(--danger)",
          }}
        >
          <strong>Failed to load:</strong> {err}
        </div>
      )}

      {loading && !data && (
        <div className="text-sm" style={{ color: "var(--ink-muted)" }}>
          Loading gold datalake snapshot…
        </div>
      )}

      {data?.sections.map((s) => {
        const meta = SECTION_META[s.section] ?? {
          title: s.section,
          subtitle: "",
          columns: [],
        };
        return (
          <Fragment key={s.section}>
            {s.section === "social_engagement" && <InsightPanel domain="social" />}
            <section
              key={s.section}
              className="rounded-lg"
              style={{
                border: "1px solid var(--border-subtle)",
                background: "var(--surface-raised)",
                boxShadow: "var(--shadow-sm)",
              }}
            >
              <header
                className="flex items-end justify-between gap-3 px-5 py-4"
                style={{ borderBottom: "1px solid var(--border-subtle)" }}
              >
                <div>
                  <h2 className="text-base font-semibold">{meta.title}</h2>
                  <p className="mt-0.5 text-xs" style={{ color: "var(--ink-muted)" }}>
                    {meta.subtitle}
                  </p>
                </div>
                <div
                  className="flex items-center gap-3 text-xs"
                  style={{ color: "var(--ink-muted)" }}
                >
                  {s.error ? "error" : `${s.rowCount ?? s.rows?.length ?? 0} rows`}
                  {s.fromCache && !s.error && (
                    <span
                      className="rounded px-1.5 py-0.5"
                      style={{ background: "var(--surface-subtle)" }}
                    >
                      gold
                    </span>
                  )}
                  {!s.error && (s.rows?.length ?? 0) > 0 && meta.columns.length > 0 && (
                    <button
                      type="button"
                      className="rounded-md px-2 py-1 font-mono disabled:opacity-50"
                      style={{
                        border: "1px solid var(--border-strong)",
                        background: "var(--surface-subtle)",
                        color: "var(--ink-primary)",
                      }}
                      onClick={() => {
                        const csv = rowsToCsv(meta.columns, s.rows ?? []);
                        const day = (data?.generated_at ?? new Date().toISOString()).slice(0, 10);
                        downloadCsvFile(`datalake-${s.section}-${day}.csv`, csv);
                      }}
                    >
                      Download CSV
                    </button>
                  )}
                </div>
              </header>
              <div className="p-2">
                {s.error ? (
                  <div
                    className="rounded p-3 text-xs"
                    style={{
                      background: "rgb(181 110 0 / 0.08)",
                      color: "var(--warning)",
                    }}
                  >
                    <strong>Section unavailable.</strong> Run the source ETL then{" "}
                    <code>etl-materialize-snapshots</code>. Detail:{" "}
                    <code className="break-all">{s.error}</code>
                  </div>
                ) : s.rows && s.rows.length > 0 ? (
                  <div className="overflow-x-auto">
                    <table className="w-full text-sm">
                      <thead
                        className="text-left text-xs tracking-wide uppercase"
                        style={{
                          borderBottom: "1px solid var(--border-subtle)",
                          color: "var(--ink-muted)",
                        }}
                      >
                        <tr>
                          {meta.columns.map((c) => (
                            <th key={c.key} className="px-3 py-2 font-medium">
                              {c.label}
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {s.rows.map((row, i) => (
                          <tr
                            key={i}
                            className="last:border-0"
                            style={{ borderBottom: "1px solid var(--border-subtle)" }}
                          >
                            {meta.columns.map((c) => (
                              <td key={c.key} className="px-3 py-2 tabular-nums">
                                {fmt(row[c.key], c.format)}
                              </td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <div className="p-4 text-sm" style={{ color: "var(--ink-muted)" }}>
                    No data yet.
                  </div>
                )}
              </div>
            </section>
          </Fragment>
        );
      })}
    </div>
  );
}
