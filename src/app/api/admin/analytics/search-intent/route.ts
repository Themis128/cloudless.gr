import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/api-auth";
import { getGscKeywordStatsFromLake, getSeoFromLake } from "@/lib/datalake-serve";
import { classifyKeywordsByIntent } from "@/lib/search-intent";

export async function GET(request: NextRequest) {
  const auth = await requireAdmin(request);
  if (!auth.ok) return auth.response;

  const requestedDays = Math.max(
    1,
    Math.min(Number(request.nextUrl.searchParams.get("days") ?? "28"), 365 * 2)
  );
  const [seo, keywordStats] = await Promise.all([
    getSeoFromLake(requestedDays),
    getGscKeywordStatsFromLake(1000),
  ]);
  return NextResponse.json({
    intent: classifyKeywordsByIntent(keywordStats.keywords),
    intents: [],
    keywords: seo.keywords,
    keywordStats: keywordStats.keywords,
    snapshot: seo.snapshot,
    window: seo.window,
    fetchedAt: seo.fetchedAt,
    source: seo.source,
    note: "Intent buckets are heuristic over uncapped lake-gold keyword stats. No live GSC.",
    error: seo.error ?? keywordStats.error,
    _filters: { days: requestedDays },
  });
}
