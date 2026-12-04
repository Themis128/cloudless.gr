import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/api-auth";
import {
  getChannelAnalytics,
  getPostMetrics,
  getTopPosts,
  isSocialAutoConfigured,
  listAccounts,
  saErrorToResponse,
} from "@/lib/socialauto";

export const dynamic = "force-dynamic";

interface ChannelSummary {
  id: string;
  name: string;
  platform: string;
  metrics: Record<string, number>;
  percentageChanges: Record<string, number>;
}

interface PostPerformance {
  id: string;
  platform: string;
  content: string;
  publishDate: string;
  likes: number;
  comments: number;
  impressions: number;
  engagement: number;
  /** Present only when per-post target metrics resolved — nulls render as "—". */
  engagementRate?: number | null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function GET(req: NextRequest) {
  const auth = await requireAdmin(req);
  if (!auth.ok) return auth.response;

  const url = new URL(req.url);
  const lookback = Math.min(Math.max(Number(url.searchParams.get("days") || "30") || 30, 1), 90);

  try {
    if (!(await isSocialAutoConfigured())) {
      return NextResponse.json({ error: "socialauto_not_configured" }, { status: 503 });
    }

    const accounts = await listAccounts();
    const active = accounts.filter((a) => a.status === "active");

    const channels: ChannelSummary[] = [];
    const totals: Record<string, number> = {};

    await Promise.all(
      active.map(async (acct) => {
        try {
          const metrics = await getChannelAnalytics(acct.id, lookback);
          const channelMetrics: Record<string, number> = {};
          const channelChanges: Record<string, number> = {};
          for (const m of metrics) {
            const latest = m.data.at(-1);
            const val = Number(latest?.total ?? 0);
            channelMetrics[m.label] = val;
            channelChanges[m.label] = m.percentageChange;
            totals[m.label] = (totals[m.label] ?? 0) + val;
          }
          channels.push({
            id: acct.id,
            name: acct.display_name || acct.username || `${acct.platform} account`,
            platform: acct.platform,
            metrics: channelMetrics,
            percentageChanges: channelChanges,
          });
        } catch {
          // skip accounts that don't expose analytics
        }
      })
    );
    channels.sort((a, b) => a.name.localeCompare(b.name));

    let topPosts: PostPerformance[] = [];
    try {
      const posts = await getTopPosts(lookback, 10);
      topPosts = await Promise.all(
        posts.map(async (p) => {
          // Per-target likes/comments only exist for real SocialAuto post rows;
          // snapshot-only posts 404 and keep the aggregate engagement numbers.
          const detail = UUID_RE.test(p.post_id)
            ? await getPostMetrics(p.post_id).catch(() => [])
            : [];
          const likes = detail.reduce((n, m) => n + (m.likes ?? 0), 0);
          const comments = detail.reduce((n, m) => n + (m.comments ?? 0), 0);
          const impressions =
            detail.length > 0
              ? detail.reduce((n, m) => n + (m.impressions ?? 0), 0)
              : (p.impressions ?? 0);
          return {
            id: p.post_id,
            platform: p.platform,
            content: (p.content_text ?? "").slice(0, 120),
            publishDate: p.published_at ?? "",
            likes,
            comments,
            impressions,
            engagement: p.engagement ?? 0,
            engagementRate: detail.length > 0 ? detail[0].engagement_rate : p.engagement_rate,
          };
        })
      );
    } catch {
      // top-posts listing failed — channels still render
    }

    return NextResponse.json({ channels, topPosts, totals, lookbackDays: lookback });
  } catch (err) {
    return saErrorToResponse(err);
  }
}
