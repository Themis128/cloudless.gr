// @vitest-environment node
/**
 * socialauto.ts analytics helpers — getChannelAnalytics / getTopPosts /
 * getPostMetrics. Covers JWT login flow + endpoint mapping + 404→[] tail.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockGetConfig } = vi.hoisted(() => ({ mockGetConfig: vi.fn() }));
vi.mock("@/lib/ssm-config", () => ({ getConfig: mockGetConfig }));

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

import { getChannelAnalytics, getTopPosts, getPostMetrics } from "@/lib/socialauto";

const CREDS = {
  SOCIALAUTO_ADMIN_EMAIL: "admin@cloudless.gr",
  SOCIALAUTO_ADMIN_PASSWORD: "pw",
};

/** Routes fetch: /auth/login → JWT; everything else → handler. */
function routeApi(handler: (url: string) => Response | Promise<Response>) {
  mockFetch.mockImplementation(async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.includes("/auth/login")) {
      return new Response(JSON.stringify({ access_token: "h.p.s" }), { status: 200 });
    }
    return handler(url);
  });
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

beforeEach(() => {
  mockFetch.mockReset();
  mockGetConfig.mockReset().mockResolvedValue(CREDS);
});

describe("getChannelAnalytics", () => {
  it("maps SaAccountMetrics to PostizAnalyticsMetric rows", async () => {
    routeApi(() =>
      json({
        account_id: "a1",
        platform: "linkedin",
        username: "cloudless",
        followers: 120,
        posts_count: 8,
        total_impressions: 3400,
        total_engagement: 210,
        avg_engagement_rate: 6.175,
        impressions_change_pct: 12.5,
        engagement_change_pct: null,
      })
    );
    const rows = await getChannelAnalytics("a1", 30);
    expect(rows.map((r) => r.label)).toEqual([
      "Followers",
      "Impressions",
      "Engagement",
      "Published posts",
      "Engagement rate %",
    ]);
    expect(rows[0].data[0]).toMatchObject({ total: "120" });
    expect(rows[1].percentageChange).toBe(12.5);
    expect(rows[2].percentageChange).toBe(0); // null → 0
    expect(rows[4].data[0].total).toBe((6.175).toFixed(2));
  });
});

describe("getTopPosts", () => {
  it("clamps days/limit and returns the upstream list", async () => {
    let seenUrl = "";
    routeApi((url) => {
      seenUrl = url;
      return json([{ post_id: "p1", impressions: 10 }]);
    });
    const posts = await getTopPosts(9999, 0);
    expect(seenUrl).toContain("/analytics/top-posts?days=365&limit=1");
    expect(posts).toHaveLength(1);
  });
});

describe("getPostMetrics", () => {
  it("returns rows for a known post", async () => {
    routeApi(() => json([{ post_id: "p1", platform: "linkedin", impressions: 5 }]));
    const rows = await getPostMetrics("p1");
    expect(rows[0].platform).toBe("linkedin");
  });

  it("returns [] on 404 (snapshot-only post)", async () => {
    routeApi(() => json({ detail: "not found" }, 404));
    await expect(getPostMetrics("missing")).resolves.toEqual([]);
  });

  it("rethrows non-404 upstream errors", async () => {
    routeApi(() => json({ detail: "boom" }, 500));
    await expect(getPostMetrics("p1")).rejects.toMatchObject({ status: 500 });
  });
});
