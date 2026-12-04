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

  // gsc-weekly reports are the dated GSC series in gold (7-day finalized
  // windows from daily parquet). ctrPct is already percent.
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
    window: seo.window,
    fetchedAt: seo.fetchedAt,
    source: seo.source,
    note: weekly?.reports?.length
      ? "Served from gsc-weekly gold reports (finalized 7-day windows)."
      : "No dated GSC reports in gold yet — history fills in on the next gsc-to-r2 + materialize run.",
    error: seo.error,
    _filters: { days },
  });
}
