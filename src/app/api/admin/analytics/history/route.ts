import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/api-auth";
import { getGscWeeklyGold, getSeoFromLake } from "@/lib/datalake-serve";

export async function GET(request: NextRequest) {
  const auth = await requireAdmin(request);
  if (!auth.ok) return auth.response;

  const days = Math.max(
    1,
    Math.min(Number(request.nextUrl.searchParams.get("days") ?? "28"), 365 * 2)
  );
  const [seo, weekly] = await Promise.all([getSeoFromLake(days), getGscWeeklyGold()]);

  // gsc-weekly reports are the only dated GSC series in gold (one row per
  // parquet end_date — currently a single 90-day aggregate). ctrPct is
  // already percent; map into the HistoryPoint contract.
  const history = (weekly?.reports ?? []).map((r) => ({
    date: String(r.date ?? r.id ?? ""),
    clicks: Number(r.clicks) || 0,
    impressions: Number(r.impressions) || 0,
    ctr: Number(r.ctrPct ?? r.ctr) || 0,
    position: Number(r.avgPosition) || 0,
  }));

  return NextResponse.json({
    history,
    snapshot: seo.snapshot,
    fetchedAt: seo.fetchedAt,
    source: seo.source,
    note: weekly?.reports?.length
      ? "Served from gsc-weekly gold reports (one row per ETL window)."
      : "No dated GSC reports in gold yet — history fills in on the next gsc-to-r2 + materialize run.",
    error: seo.error,
    _filters: { days },
  });
}
