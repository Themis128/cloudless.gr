/**
 * GET /api/admin/cost — admin-gated infrastructure cost summary.
 *
 * Two sources:
 *   - AWS: Cloudflare-only frozen snapshot — D1 `aws_cost_daily` →
 *     R2 `lake/aws-cost/cost.json`. Cost Explorer ETL retired (PR-17).
 *   - Cloudflare: live Billing API reads (billable-usage FOCUS rows,
 *     subscriptions, billing history) via `getCloudflareCostSummary`.
 *     Needs an API token with Account → Billing:Read; degrades to
 *     `{ configured: false }` / an `error` string, never 502s the route.
 *
 * Returns the AWS summary fields plus `cloudflare`.
 */
import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/api-auth";
import { getCostSummary } from "@/lib/cost-analytics";
import { getCloudflareCostSummary } from "@/lib/cloudflare-cost";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(req: NextRequest) {
  const auth = await requireAdmin(req);
  if (!auth.ok) return auth.response;

  try {
    const [summary, cloudflare] = await Promise.all([
      getCostSummary(),
      getCloudflareCostSummary().catch((err) => ({
        configured: false,
        error: `cloudflare-cost: ${(err as Error).message}`,
      })),
    ]);
    return NextResponse.json(
      { ...summary, cloudflare },
      {
        headers: { "Cache-Control": "private, max-age=300" },
      }
    );
  } catch (err) {
    const msg = (err as Error).message;
    return NextResponse.json(
      { error: "cost_read_failed", detail: msg.slice(0, 500) },
      { status: 502 }
    );
  }
}
