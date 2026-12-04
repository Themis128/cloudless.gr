import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/api-auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api-auth")>();
  const { NextResponse } = await import("next/server");
  const adminUser = {
    sub: "test-admin-sub",
    email: "admin@cloudless.gr",
    groups: ["admin"],
    email_verified: true,
  };
  const plainUser = {
    sub: "test-user-sub",
    email: "user@cloudless.gr",
    groups: [] as string[],
    email_verified: true,
  };

  function userFromRequest(request: { headers: { get: (k: string) => string | null } }) {
    const h = request.headers.get("authorization") ?? "";
    const token = h.startsWith("Bearer ") ? h.slice(7) : "";
    if (token === "test-admin-session") return adminUser;
    if (token === "test-user-session") return plainUser;
    if (token.startsWith("user-session:")) {
      const email = token.slice("user-session:".length) || "user@cloudless.gr";
      return { ...plainUser, email, sub: `user-${email}` };
    }
    if (token.startsWith("admin-session:")) {
      const email = token.slice("admin-session:".length) || "admin@cloudless.gr";
      return { ...adminUser, email, sub: `admin-${email}` };
    }
    return null;
  }

  return {
    ...actual,
    requireAuth: async (request: Parameters<typeof actual.requireAuth>[0]) => {
      const user = userFromRequest(request);
      if (user) return { ok: true as const, user };
      return actual.requireAuth(request);
    },
    requireAdmin: async (request: Parameters<typeof actual.requireAdmin>[0]) => {
      const user = userFromRequest(request);
      if (!user) return actual.requireAdmin(request);
      if (!user.groups.includes("admin")) {
        return {
          ok: false as const,
          response: NextResponse.json({ error: "Admin access required" }, { status: 403 }),
        };
      }
      return { ok: true as const, user };
    },
    requireVerifiedAuth: async (request: Parameters<typeof actual.requireVerifiedAuth>[0]) => {
      const user = userFromRequest(request);
      if (user) return { ok: true as const, user };
      return actual.requireVerifiedAuth(request);
    },
  };
});

const {
  mockGetKpiFromLake,
  mockGetInsight,
  mockGetSiteEventsRollup,
  mockIsAppFlowyConfigured,
  mockPingAppFlowyHealth,
  mockListProjects,
  mockListTasks,
} = vi.hoisted(() => ({
  mockGetKpiFromLake: vi.fn(),
  mockGetInsight: vi.fn(),
  mockGetSiteEventsRollup: vi.fn(),
  mockIsAppFlowyConfigured: vi.fn(),
  mockPingAppFlowyHealth: vi.fn(),
  mockListProjects: vi.fn(),
  mockListTasks: vi.fn(),
}));

vi.mock("jose", async () => {
  const actual = await vi.importActual<typeof import("jose")>("jose");
  return {
    ...actual,
    jwtVerify: async (jwt: string) => {
      const parts = jwt.split(".");
      if (parts.length !== 3) throw new Error("Invalid JWT");
      const payload = JSON.parse(Buffer.from(parts[1], "base64").toString("utf-8"));
      if (payload.exp && Date.now() >= payload.exp * 1000) throw new Error("expired");
      return { payload, protectedHeader: { alg: "RS256" } };
    },
  };
});

vi.mock("@/lib/datalake-serve", () => ({
  getKpiFromLake: (...a: unknown[]) => mockGetKpiFromLake(...a),
  getInsight: (...a: unknown[]) => mockGetInsight(...a),
}));

vi.mock("@/lib/analytics-events-d1", () => ({
  getSiteEventsRollup: (...a: unknown[]) => mockGetSiteEventsRollup(...a),
}));

vi.mock("@/lib/appflowy", () => ({
  isAppFlowyConfigured: (...a: unknown[]) => mockIsAppFlowyConfigured(...a),
  pingAppFlowyHealth: (...a: unknown[]) => mockPingAppFlowyHealth(...a),
}));

vi.mock("@/lib/appflowy-projects", () => ({
  listProjects: (...a: unknown[]) => mockListProjects(...a),
  listTasks: (...a: unknown[]) => mockListTasks(...a),
}));

function makeToken(groupsOrAdmin: string[] | boolean = false): string {
  const isAdmin = Array.isArray(groupsOrAdmin)
    ? groupsOrAdmin.includes("admin")
    : Boolean(groupsOrAdmin);
  return isAdmin ? "test-admin-session" : "test-user-session";
}

function adminReq(url: string): NextRequest {
  return new NextRequest(url, {
    headers: { Authorization: `Bearer ${makeToken(["admin"])}` },
  });
}

function userReq(url: string): NextRequest {
  return new NextRequest(url, {
    headers: { Authorization: `Bearer ${makeToken([])}` },
  });
}

const BASE = "http://localhost/api/admin/kpi";

const SAMPLE_KPI = {
  days: 28,
  fetchedAt: "2026-08-13T12:00:00.000Z",
  source: "datalake-gold",
  seo: {
    clicks: 300,
    impressions: 5000,
    ctr: 0.06,
    position: 14.2,
    days: 28,
  },
  keywordsTop: [{ query: "cloudless", clicks: 40 }],
  revenueRows: [{ day: "2026-08-01", revenue: 120 }],
  funnelRows: [{ step: "visit", count: 1000 }],
  errors: [],
};

const SAMPLE_PROJECTS = [
  { id: "p1", name: "Alpha", status: "In Progress" },
  { id: "p2", name: "Beta", status: "Completed" },
  { id: "p3", name: "Gamma", status: "Planning" },
  { id: "p4", name: "Delta", status: "On Hold" },
];

const SAMPLE_TASKS = [
  { id: "t1", status: "In Progress", dueDate: "2999-01-01" },
  { id: "t2", status: "To Do", dueDate: "2000-01-01" },
  { id: "t3", status: "Done", dueDate: "2000-01-01" },
  { id: "t4", status: "Blocked", dueDate: "" },
];

const SAMPLE_SITE_EVENTS = {
  bound: true,
  eventCount: 42,
  byType: { page_view: 30, blog_view: 5, signup: 2, contact_submit: 1 },
  topPages: [{ page: "/en", count: 20 }],
};

const SAMPLE_INSIGHT = {
  domain: "executive",
  summary: "Traffic is up week over week.",
  bullets: ["Clicks +12%", "Revenue stable"],
  generated_at: "2026-08-13T11:00:00.000Z",
};

describe("GET /api/admin/kpi", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetKpiFromLake.mockResolvedValue(SAMPLE_KPI);
    mockGetInsight.mockResolvedValue(SAMPLE_INSIGHT);
    mockGetSiteEventsRollup.mockResolvedValue(SAMPLE_SITE_EVENTS);
    mockIsAppFlowyConfigured.mockResolvedValue(true);
    mockPingAppFlowyHealth.mockResolvedValue(true);
    mockListProjects.mockResolvedValue(SAMPLE_PROJECTS);
    mockListTasks.mockResolvedValue(SAMPLE_TASKS);
  });

  it("returns 401 without a token", async () => {
    const { GET } = await import("@/app/api/admin/kpi/route");
    const res = await GET(new NextRequest(BASE));
    expect(res.status).toBe(401);
  });

  it("returns 403 for a non-admin user", async () => {
    const { GET } = await import("@/app/api/admin/kpi/route");
    const res = await GET(userReq(BASE));
    expect(res.status).toBe(403);
  });

  it("returns 200 with lake + live sources", async () => {
    const { GET } = await import("@/app/api/admin/kpi/route");
    const res = await GET(adminReq(BASE));
    expect(res.status).toBe(200);

    const data = await res.json();
    expect(data.source).toBe("datalake-gold+live");
    expect(data).toHaveProperty("analytics");
    expect(data).toHaveProperty("gsc");
    expect(data).toHaveProperty("revenue");
    expect(data).toHaveProperty("funnel");
    expect(data).toHaveProperty("projects");
    expect(data).toHaveProperty("tasks");
    expect(data).toHaveProperty("insight");
    expect(typeof data.fetchedAt).toBe("string");
    expect(mockGetKpiFromLake).toHaveBeenCalledWith(28);
    expect(mockGetSiteEventsRollup).toHaveBeenCalledWith(7);
    expect(mockGetInsight).toHaveBeenCalledWith("executive");
  });

  it("passes days query to getKpiFromLake", async () => {
    const { GET } = await import("@/app/api/admin/kpi/route");
    await GET(adminReq(`${BASE}?days=14`));
    expect(mockGetKpiFromLake).toHaveBeenCalledWith(14);
  });

  it("returns SEO snapshot as gsc and revenue/funnel rows", async () => {
    const { GET } = await import("@/app/api/admin/kpi/route");
    const res = await GET(adminReq(BASE));
    const data = await res.json();

    expect(data.gsc.clicks).toBe(300);
    expect(data.gsc.impressions).toBe(5000);
    expect(data.revenue.rows).toEqual(SAMPLE_KPI.revenueRows);
    expect(data.funnel.rows).toEqual(SAMPLE_KPI.funnelRows);
  });

  it("serves live D1 site events in analytics", async () => {
    const { GET } = await import("@/app/api/admin/kpi/route");
    const res = await GET(adminReq(BASE));
    const data = await res.json();

    expect(data.analytics.totalEvents).toBe(42);
    expect(data.analytics.byType.page_view).toBe(30);
    expect(data.analytics.topPages).toEqual([{ page: "/en", count: 20 }]);
    expect(data.analytics.windowDays).toBe(7);
  });

  it("returns analytics note when D1 is unbound", async () => {
    mockGetSiteEventsRollup.mockResolvedValue({
      bound: false,
      eventCount: 0,
      byType: {},
      topPages: [],
    });
    const { GET } = await import("@/app/api/admin/kpi/route");
    const res = await GET(adminReq(BASE));
    const data = await res.json();

    expect(data.analytics.note).toContain("analytics_events");
    expect(data.analytics.byType).toBeUndefined();
  });

  it("surfaces a D1 query failure instead of silent zeros", async () => {
    mockGetSiteEventsRollup.mockResolvedValue({
      bound: true,
      eventCount: 0,
      byType: {},
      topPages: [],
      error: "D1 down",
    });
    const { GET } = await import("@/app/api/admin/kpi/route");
    const res = await GET(adminReq(BASE));
    const data = await res.json();

    expect(data.analytics.error).toBe("D1 down");
    expect(data.errors).toContain("analytics_events query failed: D1 down");
  });

  it("maps live AppFlowy projects into status counts", async () => {
    const { GET } = await import("@/app/api/admin/kpi/route");
    const res = await GET(adminReq(BASE));
    const data = await res.json();

    expect(data.projects.total).toBe(4);
    expect(data.projects.byStatus["In Progress"]).toBe(1);
    expect(data.projects.byStatus.Completed).toBe(1);
    expect(data.projects.byStatus["On Hold"]).toBe(1);
    // Planning + In Progress = 2 active
    expect(data.projects.activeCount).toBe(2);
    expect(data.projects.configured).toBe(true);
  });

  it("computes task summary and overdue count from live tasks", async () => {
    const { GET } = await import("@/app/api/admin/kpi/route");
    const res = await GET(adminReq(BASE));
    const data = await res.json();

    expect(data.tasks.summary["In Progress"]).toBe(1);
    expect(data.tasks.summary["To Do"]).toBe(1);
    expect(data.tasks.summary.Done).toBe(1);
    expect(data.tasks.summary.Blocked).toBe(1);
    // Only t2 is overdue (past dueDate, not Done); t3 is Done so excluded.
    expect(data.tasks.overdueCount).toBe(1);
    expect(data.tasks.configured).toBe(true);
  });

  it("skips AppFlowy calls and zeroes projects/tasks when not configured", async () => {
    mockIsAppFlowyConfigured.mockResolvedValue(false);
    const { GET } = await import("@/app/api/admin/kpi/route");
    const res = await GET(adminReq(BASE));
    const data = await res.json();

    expect(mockListProjects).not.toHaveBeenCalled();
    expect(mockListTasks).not.toHaveBeenCalled();
    expect(data.projects.total).toBe(0);
    expect(data.projects.configured).toBe(false);
    expect(data.tasks.summary).toEqual({});
    expect(data.tasks.configured).toBe(false);
    expect(data.errors).toContain("appflowy: not configured");
  });

  it("returns executive insight when present", async () => {
    const { GET } = await import("@/app/api/admin/kpi/route");
    const res = await GET(adminReq(BASE));
    const data = await res.json();

    expect(data.insight).toEqual({
      summary: SAMPLE_INSIGHT.summary,
      bullets: SAMPLE_INSIGHT.bullets,
      generated_at: SAMPLE_INSIGHT.generated_at,
    });
  });

  it("returns null insight when getInsight returns null", async () => {
    mockGetInsight.mockResolvedValue(null);
    const { GET } = await import("@/app/api/admin/kpi/route");
    const res = await GET(adminReq(BASE));
    const data = await res.json();
    expect(data.insight).toBeNull();
  });

  it("surfaces AppFlowy list failures as section errors", async () => {
    mockListProjects.mockRejectedValue(new Error("appflowy down"));
    mockListTasks.mockRejectedValue(new Error("appflowy down"));
    const { GET } = await import("@/app/api/admin/kpi/route");
    const res = await GET(adminReq(BASE));
    const data = await res.json();

    expect(data.projects.total).toBe(0);
    expect(data.projects.error).toBe("appflowy listProjects failed");
    expect(data.tasks.summary).toEqual({});
    expect(data.tasks.error).toBe("appflowy listTasks failed");
  });

  it("marks AppFlowy sections unreachable when the health probe fails", async () => {
    mockPingAppFlowyHealth.mockResolvedValue(false);
    mockListProjects.mockResolvedValue([]);
    mockListTasks.mockResolvedValue([]);
    const { GET } = await import("@/app/api/admin/kpi/route");
    const res = await GET(adminReq(BASE));
    const data = await res.json();

    expect(data.projects.error).toBe("appflowy unreachable");
    expect(data.tasks.error).toBe("appflowy unreachable");
    expect(data.errors).toContain("appflowy: unreachable");
  });

  it("treats a throwing isAppFlowyConfigured as unconfigured", async () => {
    mockIsAppFlowyConfigured.mockRejectedValue(new Error("config db down"));
    const { GET } = await import("@/app/api/admin/kpi/route");
    const res = await GET(adminReq(BASE));
    const data = await res.json();

    expect(mockListProjects).not.toHaveBeenCalled();
    expect(data.projects.configured).toBe(false);
    expect(data.errors).toContain("appflowy: not configured");
  });
});
