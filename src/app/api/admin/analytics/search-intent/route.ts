import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/api-auth";
import { getSeoFromLake } from "@/lib/datalake-serve";
import { classifyKeywordsByIntent } from "@/lib/search-intent";

export async function GET(request: NextRequest) {
  const auth = await requireAdmin(request);
  if (!auth.ok) return auth.response;

  const days = Math.max(
    1,
    Math.min(Number(request.nextUrl.searchParams.get("days") ?? "28"), 365 * 2)
  );
  const seo = await getSeoFromLake(days);
  return NextResponse.json({
    intent: classifyKeywordsByIntent(seo.keywords),
    intents: [],
    keywords: seo.keywords,
    snapshot: seo.snapshot,
    fetchedAt: seo.fetchedAt,
    source: seo.source,
    note: "Intent buckets are heuristic (brand/product/informational/navigational) over gold top_keywords. No live GSC.",
    error: seo.error,
    _filters: { days },
  });
}
