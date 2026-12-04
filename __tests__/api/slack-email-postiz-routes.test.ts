/**
 * Tests for POST /api/slack/inbound-email and
 * GET /api/admin/postiz/analytics/summary.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";

const hoisted = vi.hoisted(() => ({
  rateOk: true,
  slackSecret: "ingest-secret",
  adminSecret: "fallback-secret",
  classify: { cls: "human", channel: "#inbox", score: 1, reasons: ["direct"] },
  slackPosted: true,
}));

vi.mock("@/lib/ssm-config", () => ({
  getConfig: vi.fn(async () => ({
    SLACK_EMAIL_INGEST_SECRET: hoisted.slackSecret,
    ADMIN_ALERT_SECRET: hoisted.adminSecret,
  })),
}));

vi.mock("@/lib/slack-notify", () => ({
  SlackClient: vi.fn().mockImplementation(function () {
    return { post: vi.fn(async () => hoisted.slackPosted) };
  }),
}));

vi.mock("@/lib/slack-rate-limit", () => ({
  checkSlackRateLimit: vi.fn(() => hoisted.rateOk),
}));

vi.mock("@/lib/mail-to-slack", () => ({
  classifyEmail: vi.fn(() => hoisted.classify),
}));

const apiAuth = vi.hoisted(() => ({ ok: true }));
vi.mock("@/lib/api-auth", () => ({
  requireAdmin: vi.fn(async () =>
    apiAuth.ok
      ? { ok: true, user: { id: "u1" } }
      : { ok: false, response: NextResponse.json({ error: "no" }, { status: 401 }) }
  ),
}));

const postiz = vi.hoisted(() => ({
  listPostizIntegrations: vi.fn(),
  getIntegrationAnalytics: vi.fn(),
  listPosts: vi.fn(),
  getPostStats: vi.fn(),
}));
vi.mock("@/lib/postiz", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/postiz")>();
  return {
    ...actual,
    listPostizIntegrations: postiz.listPostizIntegrations,
    getIntegrationAnalytics: postiz.getIntegrationAnalytics,
    listPosts: postiz.listPosts,
    getPostStats: postiz.getPostStats,
  };
});

const sa = vi.hoisted(() => ({
  isSocialAutoConfigured: vi.fn(),
  listAccounts: vi.fn(),
  getChannelAnalytics: vi.fn(),
  getTopPosts: vi.fn(),
  getPostMetrics: vi.fn(),
}));
vi.mock("@/lib/socialauto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/socialauto")>();
  return {
    ...actual,
    isSocialAutoConfigured: sa.isSocialAutoConfigured,
    listAccounts: sa.listAccounts,
    getChannelAnalytics: sa.getChannelAnalytics,
    getTopPosts: sa.getTopPosts,
    getPostMetrics: sa.getPostMetrics,
  };
});

import { POST as inboundEmail } from "@/app/api/slack/inbound-email/route";
import { GET as postizSummary } from "@/app/api/admin/postiz/analytics/summary/route";
import { SlackClient } from "@/lib/slack-notify";

const INBOUND = "http://localhost/api/slack/inbound-email";
const SUMMARY = "http://localhost/api/admin/postiz/analytics/summary";

function emailReq(body: unknown, secret = "ingest-secret") {
  return new NextRequest(INBOUND, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-mail-to-slack-secret": secret,
      "x-forwarded-for": "1.2.3.4",
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

describe("POST /api/slack/inbound-email", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hoisted.rateOk = true;
    hoisted.slackSecret = "ingest-secret";
    hoisted.adminSecret = "fallback-secret";
    hoisted.classify = { cls: "human", channel: "#inbox", score: 1, reasons: ["direct"] };
    hoisted.slackPosted = true;
  });

  it("429s when rate limited", async () => {
    hoisted.rateOk = false;
    expect((await inboundEmail(emailReq({}))).status).toBe(429);
  });

  it("503s when no ingest secret is configured", async () => {
    hoisted.slackSecret = "";
    hoisted.adminSecret = "";
    const res = await inboundEmail(emailReq({}, ""));
    expect(res.status).toBe(503);
  });

  it("falls back to ADMIN_ALERT_SECRET", async () => {
    hoisted.slackSecret = "";
    const res = await inboundEmail(emailReq({ from: "a@b" }, "fallback-secret"));
    expect(res.status).toBe(200);
  });

  it("401s on missing/wrong secret (incl. length mismatch)", async () => {
    expect((await inboundEmail(emailReq({}, ""))).status).toBe(401);
    expect((await inboundEmail(emailReq({}, "wrong-length-x"))).status).toBe(401);
    expect((await inboundEmail(emailReq({}, "ingest-secret"))).status).toBe(200);
  });

  it("400s on invalid JSON", async () => {
    const res = await inboundEmail(emailReq("{bad json"));
    expect(res.status).toBe(400);
  });

  it("dedups on message_id", async () => {
    const mid = `mid-${Date.now()}-dedup`;
    const body = { message_id: mid, from: "a@b", subject: "s", text: "t" };
    expect((await inboundEmail(emailReq(body))).status).toBe(200);
    const dup = await (await inboundEmail(emailReq(body))).json();
    expect(dup.duplicate).toBe(true);
  });

  it("evicts expired message_ids from the dedup map on the next insert", async () => {
    const first = { message_id: `mid-${Date.now()}-ttl`, from: "a@b", subject: "s", text: "t" };
    expect((await inboundEmail(emailReq(first))).status).toBe(200);
    // Advance the clock past SEEN_TTL_MS (6h) so the entry expires.
    vi.setSystemTime(Date.now() + 7 * 60 * 60 * 1000);
    try {
      const res = await inboundEmail(
        emailReq({ message_id: `mid-${Date.now()}-new`, from: "c@d", subject: "s", text: "t" })
      );
      expect(res.status).toBe(200);
      // The expired id no longer dedups.
      expect((await inboundEmail(emailReq(first))).status).toBe(200);
      const dup = await (await inboundEmail(emailReq(first))).json();
      expect(dup.duplicate).toBe(true);
    } finally {
      vi.setSystemTime(vi.getRealSystemTime());
    }
  });

  it("suppresses bulk mail without a Slack post", async () => {
    hoisted.classify = { cls: "bulk", channel: "#bulk", score: -1, reasons: [] };
    const j = await (await inboundEmail(emailReq({ from: "n@x" }))).json();
    expect(j.suppressed).toBe(true);
    expect(j.cls).toBe("bulk");
  });

  it("posts human mail and returns its class", async () => {
    const j = await (
      await inboundEmail(
        emailReq({
          from: "a@b",
          to: "slack@cloudless.gr",
          subject: "hi <there> & bye",
          text: "first line\n> quoted reply\n-- \nsig",
          spam_score: 2,
        })
      )
    ).json();
    expect(j.ok).toBe(true);
    expect(j.cls).toBe("human");
    const post = vi.mocked(SlackClient).mock.results[0].value.post;
    const blocks = post.mock.calls[0][0].blocks as Array<Record<string, unknown>>;
    const context = blocks.find((b) => b.type === "context")!;
    const ctxText = (context.elements as Array<{ text: string }>)[0].text;
    expect(ctxText).toContain("class=human");
    expect(ctxText).toContain("spam 2");
    expect(ctxText).toContain("direct");
  });

  it("omits the excerpt section and context extras when absent", async () => {
    hoisted.classify = { cls: "alert", channel: "#ops", score: 9, reasons: [] };
    const j = await (await inboundEmail(emailReq({ from: "mon@x", subject: "cpu" }))).json();
    expect(j.cls).toBe("alert");
    const post = vi.mocked(SlackClient).mock.results[0].value.post;
    const blocks = post.mock.calls[0][0].blocks as Array<Record<string, unknown>>;
    expect(
      blocks.filter((b) => b.type === "section" && !(b as { fields?: unknown }).fields)
    ).toHaveLength(0);
    const header = blocks.find((b) => b.type === "header")!;
    expect((header.text as { text: string }).text).toContain("Mail alert");
    const ctxText = (
      blocks.find((b) => b.type === "context")!.elements as Array<{
        text: string;
      }>
    )[0].text;
    expect(ctxText).not.toContain("spam");
  });

  it("502s when the Slack post fails", async () => {
    hoisted.slackPosted = false;
    const res = await inboundEmail(emailReq({ from: "a@b" }));
    expect(res.status).toBe(502);
  });
});

describe("GET /api/admin/postiz/analytics/summary", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    apiAuth.ok = true;
    sa.isSocialAutoConfigured.mockResolvedValue(true);
    sa.listAccounts.mockResolvedValue([]);
    sa.getChannelAnalytics.mockResolvedValue([]);
    sa.getTopPosts.mockResolvedValue([]);
    sa.getPostMetrics.mockResolvedValue([]);
  });

  it("requires admin", async () => {
    apiAuth.ok = false;
    expect((await postizSummary(new NextRequest(SUMMARY))).status).toBe(401);
  });

  it("returns empty when no accounts", async () => {
    const j = await (await postizSummary(new NextRequest(SUMMARY))).json();
    expect(j).toEqual({ channels: [], topPosts: [], totals: {}, lookbackDays: 30 });
  });

  it("aggregates channel metrics, skipping inactive + failing accounts", async () => {
    sa.listAccounts.mockResolvedValue([
      { id: "a1", platform: "linkedin", username: "li", display_name: "LI", status: "active" },
      { id: "a2", platform: "x", username: "x", display_name: "X", status: "revoked" },
      { id: "a3", platform: "ig", username: "ig", display_name: "IG", status: "active" },
    ]);
    sa.getChannelAnalytics.mockImplementation(async (id: string) => {
      if (id === "a3") throw new Error("no analytics");
      return [
        {
          label: "Followers",
          percentageChange: 5,
          data: [
            { total: "10", date: "d" },
            { total: "20", date: "d" },
          ],
        },
        { label: "Posts", percentageChange: 0, data: [] },
      ];
    });
    const j = await (await postizSummary(new NextRequest(SUMMARY))).json();
    expect(j.channels).toHaveLength(1);
    expect(j.channels[0].metrics).toEqual({ Followers: 20, Posts: 0 });
    expect(j.totals).toEqual({ Followers: 20, Posts: 0 });
    expect(j.lookbackDays).toBe(30);
    expect(sa.getChannelAnalytics).toHaveBeenCalledWith("a1", 30);
  });

  it("builds topPosts with per-post detail for UUID ids", async () => {
    sa.listAccounts.mockResolvedValue([
      { id: "a1", platform: "linkedin", username: "li", display_name: "LI", status: "active" },
    ]);
    sa.getTopPosts.mockResolvedValue([
      {
        post_id: "snap-1", // non-UUID → no detail fetch
        content_text: "snap",
        platform: "instagram",
        impressions: 300,
        engagement: 30,
        engagement_rate: 10,
        published_at: "2026-01-01T00:00:00Z",
        external_url: null,
      },
      {
        post_id: "3fa85f64-5717-4562-b3fc-2c963f66afa6",
        content_text: "real post",
        platform: "linkedin",
        impressions: 999,
        engagement: 60,
        engagement_rate: 6,
        published_at: "2026-01-02T00:00:00Z",
        external_url: null,
      },
    ]);
    sa.getPostMetrics.mockResolvedValue([
      {
        post_id: "3fa85f64-5717-4562-b3fc-2c963f66afa6",
        platform: "linkedin",
        impressions: 400,
        clicks: 2,
        likes: 40,
        comments: 8,
        shares: 4,
        engagement_rate: 12.5,
      },
    ]);
    const j = await (await postizSummary(new NextRequest(SUMMARY))).json();
    expect(j.topPosts).toHaveLength(2);
    expect(sa.getPostMetrics).toHaveBeenCalledTimes(1);
    const uuidPost = j.topPosts.find((p: { id: string }) => p.id.includes("3fa8"));
    expect(uuidPost.likes).toBe(40);
    expect(uuidPost.comments).toBe(8);
    expect(uuidPost.impressions).toBe(400); // detail rows win over aggregate
    expect(uuidPost.engagementRate).toBe(12.5);
    const snap = j.topPosts.find((p: { id: string }) => p.id === "snap-1");
    expect(snap.impressions).toBe(300); // aggregate fallback
    expect(snap.engagementRate).toBe(10);
  });

  it("clamps the days param at 90", async () => {
    sa.getTopPosts.mockResolvedValue([]);
    await postizSummary(new NextRequest(`${SUMMARY}?days=200`));
    expect(sa.getTopPosts).toHaveBeenCalledWith(90, 10);
    expect(sa.getChannelAnalytics).not.toHaveBeenCalled();
  });

  it("returns topPosts [] when getTopPosts fails", async () => {
    sa.listAccounts.mockResolvedValue([
      { id: "a1", platform: "linkedin", username: "li", display_name: "LI", status: "active" },
    ]);
    sa.getTopPosts.mockRejectedValue(new Error("api down"));
    const j = await (await postizSummary(new NextRequest(SUMMARY))).json();
    expect(j.topPosts).toEqual([]);
    expect(j.channels).toHaveLength(1);
  });

  it("503s when SocialAuto is not configured", async () => {
    sa.isSocialAutoConfigured.mockResolvedValue(false);
    const res = await postizSummary(new NextRequest(SUMMARY));
    expect(res.status).toBe(503);
    expect((await res.json()).error).toBe("socialauto_not_configured");
    expect(sa.listAccounts).not.toHaveBeenCalled();
  });
});
