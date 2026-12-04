import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/api-auth";
import { getKpiFromLake, getInsight } from "@/lib/datalake-serve";
import { getSiteEventsRollup } from "@/lib/analytics-events-d1";
import { isAppFlowyConfigured, pingAppFlowyHealth } from "@/lib/appflowy";
import { listProjects, listTasks, type TaskStatus } from "@/lib/appflowy-projects";

/**
 * Admin KPI tile — lake gold SEO/revenue/funnel + live D1 site events +
 * live AppFlowy projects/tasks + optional executive insight.
 * No live GSC / Notion.
 */
export async function GET(request: NextRequest) {
  const auth = await requireAdmin(request);
  if (!auth.ok) return auth.response;

  const days = Math.max(
    1,
    Math.min(Number(request.nextUrl.searchParams.get("days") ?? "28"), 365 * 2)
  );

  const appflowyReady = await isAppFlowyConfigured().catch(() => false);

  const [kpi, siteEvents, projects, tasks, executive, appflowyUp] = await Promise.all([
    getKpiFromLake(days),
    getSiteEventsRollup(7),
    appflowyReady
      ? listProjects().catch((err) => {
          console.warn("[kpi] listProjects failed:", err);
          return null;
        })
      : Promise.resolve(null),
    appflowyReady
      ? listTasks().catch((err) => {
          console.warn("[kpi] listTasks failed:", err);
          return null;
        })
      : Promise.resolve(null),
    getInsight("executive"),
    // listProjects/listTasks swallow errors and return [] — probe /api/health
    // so a down AppFlowy backend surfaces as an error instead of fake zeros.
    appflowyReady ? pingAppFlowyHealth().catch(() => false) : Promise.resolve(false),
  ]);

  const appflowyDown = appflowyReady && !appflowyUp;

  const byStatus: Record<string, number> = {};
  for (const p of projects ?? []) {
    byStatus[p.status] = (byStatus[p.status] ?? 0) + 1;
  }
  const activeCount = (byStatus["Planning"] ?? 0) + (byStatus["In Progress"] ?? 0);

  const taskSummary: Record<string, number> = {};
  const today = new Date().toISOString().split("T")[0];
  let overdueCount = 0;
  for (const t of tasks ?? []) {
    taskSummary[t.status] = (taskSummary[t.status] ?? 0) + 1;
    if (t.dueDate && t.dueDate < today && t.status !== "Done") overdueCount += 1;
  }

  return NextResponse.json({
    source: "datalake-gold+live",
    analytics: siteEvents.bound
      ? {
          totalEvents: siteEvents.eventCount,
          byType: siteEvents.byType,
          topPages: siteEvents.topPages,
          windowDays: 7,
          ...(siteEvents.error ? { error: siteEvents.error } : {}),
        }
      : {
          note: "D1 analytics_events unavailable — AUTH_DB not bound on this runtime.",
        },
    gsc: kpi.seo,
    revenue: { rows: kpi.revenueRows },
    funnel: { rows: kpi.funnelRows },
    projects: {
      total: projects?.length ?? 0,
      byStatus,
      activeCount,
      configured: appflowyReady,
      error: !appflowyReady
        ? undefined
        : appflowyDown
          ? "appflowy unreachable"
          : projects === null
            ? "appflowy listProjects failed"
            : undefined,
    },
    tasks: {
      summary: taskSummary,
      overdueCount,
      configured: appflowyReady,
      statuses: ["Backlog", "To Do", "In Progress", "In Review", "Done", "Blocked"] as TaskStatus[],
      error: !appflowyReady
        ? undefined
        : appflowyDown
          ? "appflowy unreachable"
          : tasks === null
            ? "appflowy listTasks failed"
            : undefined,
    },
    insight: executive
      ? {
          summary: executive.summary,
          bullets: executive.bullets,
          generated_at: executive.generated_at,
        }
      : null,
    errors: [
      ...(kpi.errors as string[]),
      ...(!siteEvents.bound
        ? ["analytics_events: AUTH_DB unbound"]
        : siteEvents.error
          ? [`analytics_events query failed: ${siteEvents.error.slice(0, 120)}`]
          : []),
      ...(!appflowyReady ? ["appflowy: not configured"] : []),
      ...(appflowyDown ? ["appflowy: unreachable"] : []),
    ],
    fetchedAt: kpi.fetchedAt,
  });
}
