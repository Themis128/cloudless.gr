import { describe, it, expect, vi, beforeEach } from "vitest";

// Regression tests for the cache-degradation contract (Sentry review on the
// render-cache PR): a transient CMS failure must NEVER be written to the
// Data Cache — otherwise an empty/degraded blog listing is pinned for the
// whole revalidate window. This mock reproduces the real unstable_cache
// semantics the plain passthrough mocks hide: RESOLUTIONS are cached,
// REJECTIONS are not.
const { cacheStore } = vi.hoisted(() => ({
  cacheStore: new Map<string, unknown>(),
}));

vi.mock("next/cache", () => ({
  unstable_cache:
    (fn: (...args: unknown[]) => unknown, key: string[]) =>
    async (...args: unknown[]) => {
      const k = key.join("/");
      if (cacheStore.has(k)) return cacheStore.get(k);
      const v = await fn(...args); // rejections propagate uncached, like real unstable_cache
      cacheStore.set(k, v);
      return v;
    },
}));

const mocks = vi.hoisted(() => ({
  listAllWorkspaces: vi.fn(),
  listAllViewsDeep: vi.fn(),
  fetchViewMarkdownMap: vi.fn(),
  markdownToHtml: vi.fn(),
  isAppFlowyConfigured: vi.fn(),
  getR2BlogPosts: vi.fn(),
  getR2BlogPostBySlug: vi.fn(),
}));

vi.mock("@/lib/appflowy", () => ({
  listAllWorkspaces: (...a: unknown[]) => mocks.listAllWorkspaces(...a),
  listAllViewsDeep: (...a: unknown[]) => mocks.listAllViewsDeep(...a),
  fetchViewMarkdownMap: (...a: unknown[]) => mocks.fetchViewMarkdownMap(...a),
  markdownToHtml: (...a: unknown[]) => mocks.markdownToHtml(...a),
  isAppFlowyConfigured: (...a: unknown[]) => mocks.isAppFlowyConfigured(...a),
}));

vi.mock("@/lib/blog-r2", () => ({
  getR2BlogPosts: (...a: unknown[]) => mocks.getR2BlogPosts(...a),
  getR2BlogPostBySlug: (...a: unknown[]) => mocks.getR2BlogPostBySlug(...a),
}));

beforeEach(() => {
  vi.resetModules();
  cacheStore.clear();
  vi.clearAllMocks();
  // Realistic default: fetchViewMarkdownMap always emits one entry per view
  // (markdown string on success, null only when that doc's fetch failed).
  mocks.fetchViewMarkdownMap.mockImplementation(
    async (_ws: string, views: { view_id: string }[]) =>
      new Map(views.map((v) => [v.view_id, "# body"] as const))
  );
  mocks.markdownToHtml.mockResolvedValue("");
  mocks.getR2BlogPosts.mockResolvedValue([]);
  mocks.getR2BlogPostBySlug.mockResolvedValue(null);
});

describe("appflowy-blog cache degradation", () => {
  it("a transient workspace lookup failure is not cached — the next call retries", async () => {
    mocks.isAppFlowyConfigured.mockResolvedValue(true);
    // First sweep: AppFlowy API is having a bad moment — no workspace resolves.
    mocks.listAllWorkspaces.mockRejectedValueOnce(new Error("connection reset"));

    const { getPosts } = await import("@/lib/appflowy-blog");
    expect(await getPosts()).toEqual([]); // per-request degradation, fine

    // AppFlowy recovers. If the empty result had been cached (the bug), this
    // second call would still return [] for the whole revalidate window.
    mocks.listAllWorkspaces.mockResolvedValue([{ workspace_id: "ws1" }]);
    mocks.listAllViewsDeep.mockResolvedValue([
      { view_id: "a", name: "[Blog] Recovered Post", last_edited_time: "2026-12-01" },
    ]);
    const posts = await getPosts();
    expect(posts.map((p) => p.slug)).toContain("recovered-post");
  });

  it("a successful empty workspace IS cached (legitimate state, not an error)", async () => {
    mocks.isAppFlowyConfigured.mockResolvedValue(true);
    mocks.listAllWorkspaces.mockResolvedValue([{ workspace_id: "ws1" }]);
    mocks.listAllViewsDeep.mockResolvedValue([]); // no blog pages exist — legitimate

    const { getPosts } = await import("@/lib/appflowy-blog");
    expect(await getPosts()).toEqual([]);
    // Second call must hit the cache — listAllViewsDeep is not queried again.
    expect(await getPosts()).toEqual([]);
    expect(mocks.listAllViewsDeep).toHaveBeenCalledTimes(1);
  });
});

describe("blog-source cache degradation", () => {
  it("a transient appflowy failure does not pin a degraded merged listing", async () => {
    mocks.isAppFlowyConfigured.mockResolvedValue(true);
    // First render: the whole workspace API is down.
    mocks.listAllWorkspaces.mockRejectedValueOnce(new Error("timeout"));

    const { getBlogPostsWithSource } = await import("@/lib/blog-source");
    const first = await getBlogPostsWithSource();
    expect(first.source).toBe("static"); // per-request fallback, pages never 500

    // AppFlowy recovers — the cached entry must NOT be the degraded merge.
    mocks.listAllWorkspaces.mockResolvedValue([{ workspace_id: "ws1" }]);
    mocks.listAllViewsDeep.mockResolvedValue([
      { view_id: "a", name: "[Blog] AppFlowy Post", last_edited_time: "2026-12-01" },
    ]);
    const second = await getBlogPostsWithSource();
    expect(second.source).toBe("appflowy");
    expect(second.posts.some((p) => p.slug === "appflowy-post")).toBe(true);
  });

  it("an r2 failure degrades per-request but is not cached either", async () => {
    mocks.isAppFlowyConfigured.mockResolvedValue(false);
    mocks.getR2BlogPosts.mockRejectedValueOnce(new Error("r2 unreachable"));

    const { getBlogPostsWithSource } = await import("@/lib/blog-source");
    const first = await getBlogPostsWithSource();
    expect(first.source).toBe("static");

    mocks.getR2BlogPosts.mockResolvedValue([
      {
        slug: "2099-01-01-r2-back",
        title: "R2 is back",
        excerpt: "x",
        date: "2099-01-01",
        readTime: "5 min read",
        category: "Cloud",
        content: "body",
      },
    ]);
    const second = await getBlogPostsWithSource();
    expect(second.posts.some((p) => p.slug === "2099-01-01-r2-back")).toBe(true);
  });
});

describe("appflowy partial outage (document fetches fail)", () => {
  it("all-failed document fetches are treated as an outage, not cacheable posts", async () => {
    mocks.isAppFlowyConfigured.mockResolvedValue(true);
    mocks.listAllWorkspaces.mockResolvedValue([{ workspace_id: "ws1" }]);
    mocks.listAllViewsDeep.mockResolvedValue([
      { view_id: "a", name: "[Blog] Post A", last_edited_time: "2026-12-01" },
      { view_id: "b", name: "[Blog] Post B", last_edited_time: "2026-12-01" },
    ]);
    // Views list fine, but every document fetch transiently fails → null markdown.
    mocks.fetchViewMarkdownMap.mockResolvedValueOnce(
      new Map([
        ["a", null],
        ["b", null],
      ])
    );

    const { getPosts } = await import("@/lib/appflowy-blog");
    expect(await getPosts()).toEqual([]); // per-request degradation

    // Recovery: documents fetch fine — the degraded empty-html posts must not
    // have been cached.
    mocks.fetchViewMarkdownMap.mockResolvedValue(
      new Map([
        ["a", "# A body"],
        ["b", "# B body"],
      ])
    );
    const posts = await getPosts();
    expect(posts).toHaveLength(2);
  });

  it("a single failed document among healthy ones does NOT break the blog", async () => {
    mocks.isAppFlowyConfigured.mockResolvedValue(true);
    mocks.listAllWorkspaces.mockResolvedValue([{ workspace_id: "ws1" }]);
    mocks.listAllViewsDeep.mockResolvedValue([
      { view_id: "a", name: "[Blog] Healthy", last_edited_time: "2026-12-01" },
      { view_id: "b", name: "[Blog] Broken Doc", last_edited_time: "2026-12-01" },
    ]);
    mocks.fetchViewMarkdownMap.mockResolvedValue(
      new Map([
        ["a", "# Healthy body"],
        ["b", null],
      ])
    );

    const { getPosts } = await import("@/lib/appflowy-blog");
    const posts = await getPosts();
    // One permanently-broken doc must not take down the whole blog.
    expect(posts).toHaveLength(2);
    expect(posts.find((p) => p.slug === "healthy")).toBeDefined();
  });
});

describe("timeout degradation (fake timers)", () => {
  it("a hanging cms lookup rejects after the timeout and degrades per-request", async () => {
    vi.useFakeTimers();
    try {
      mocks.isAppFlowyConfigured.mockResolvedValue(true);
      // AppFlowy API hangs forever — never resolves, never rejects.
      mocks.listAllWorkspaces.mockReturnValue(new Promise(() => {}));

      const { getBlogPostsWithSource } = await import("@/lib/blog-source");
      const pending = getBlogPostsWithSource();
      await vi.advanceTimersByTimeAsync(9_000); // past the 8s CMS_LOOKUP_MS
      const result = await pending;
      // The request still completes with the static fallback — no 500, no hang.
      expect(result.source).toBe("static");
      expect(result.posts.length).toBeGreaterThan(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("recovery after a timeout is immediate — nothing degraded was cached", async () => {
    vi.useFakeTimers();
    try {
      mocks.isAppFlowyConfigured.mockResolvedValue(true);
      mocks.listAllWorkspaces.mockReturnValueOnce(new Promise(() => {}));

      const { getBlogPostsWithSource } = await import("@/lib/blog-source");
      const first = getBlogPostsWithSource();
      await vi.advanceTimersByTimeAsync(9_000);
      expect((await first).source).toBe("static");

      mocks.listAllWorkspaces.mockResolvedValue([{ workspace_id: "ws1" }]);
      mocks.listAllViewsDeep.mockResolvedValue([
        { view_id: "a", name: "[Blog] Timeout Recovery", last_edited_time: "2026-12-01" },
      ]);
      const second = await getBlogPostsWithSource();
      expect(second.posts.some((p) => p.slug === "timeout-recovery")).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("dual failure", () => {
  it("appflowy AND r2 down at once → static fallback, then full recovery", async () => {
    mocks.isAppFlowyConfigured.mockResolvedValue(true);
    mocks.listAllWorkspaces.mockRejectedValueOnce(new Error("appflowy down"));
    // Note: when the appflowy lookup throws, the merge short-circuits before
    // R2 is even queried — an appflowy outage alone forces the static fallback.

    const { getBlogPostsWithSource } = await import("@/lib/blog-source");
    const first = await getBlogPostsWithSource();
    expect(first.source).toBe("static");
    expect(first.posts.length).toBeGreaterThan(0);

    mocks.listAllWorkspaces.mockResolvedValue([{ workspace_id: "ws1" }]);
    mocks.listAllViewsDeep.mockResolvedValue([
      { view_id: "a", name: "[Blog] Back Online", last_edited_time: "2026-12-01" },
    ]);
    mocks.getR2BlogPosts.mockResolvedValue([]);
    const second = await getBlogPostsWithSource();
    expect(second.posts.some((p) => p.slug === "back-online")).toBe(true);
  });
});
