import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  isAppFlowyConfigured: vi.fn(),
  listAllWorkspaces: vi.fn(),
  listAllViewsDeep: vi.fn(),
  getDocument: vi.fn(),
  extractDocText: vi.fn(),
  markdownToHtml: vi.fn(),
  fetchViewMarkdownMap: vi.fn(),
}));

// unstable_cache short-circuits outside a Next request scope — pass through
// so the wrapped callbacks run under tests (same pattern as links-page tests).
vi.mock("next/cache", () => ({
  unstable_cache:
    (fn: (...args: unknown[]) => unknown) =>
    (...args: unknown[]) =>
      fn(...args),
}));

vi.mock("@/lib/appflowy", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/appflowy")>();
  return {
    ...actual,
    isAppFlowyConfigured: m.isAppFlowyConfigured,
    listAllWorkspaces: m.listAllWorkspaces,
    listAllViewsDeep: m.listAllViewsDeep,
    getDocument: m.getDocument,
    extractDocText: m.extractDocText,
    markdownToHtml: m.markdownToHtml,
    fetchViewMarkdownMap: m.fetchViewMarkdownMap,
  };
});

import * as blog from "@/lib/appflowy-blog";
import * as docs from "@/lib/appflowy-docs";
import * as studies from "@/lib/appflowy-case-studies";
import * as services from "@/lib/appflowy-services";
import { staticCaseStudies } from "@/lib/cms-static";

const view = (name: string, id = name, edited = "2026-01-02T00:00:00.000Z") => ({
  view_id: id,
  name,
  last_edited_time: edited,
});

function configured(views: ReturnType<typeof view>[]) {
  m.isAppFlowyConfigured.mockResolvedValue(true);
  m.listAllWorkspaces.mockResolvedValue([{ workspace_id: "ws1" }]);
  m.listAllViewsDeep.mockResolvedValue(views);
  m.getDocument.mockResolvedValue({ data: {} });
  m.extractDocText.mockResolvedValue("");
  m.fetchViewMarkdownMap.mockImplementation(
    async (_ws: string, views: { view_id: string }[]) =>
      new Map(
        await Promise.all(
          views.map(async (v) => {
            try {
              return [
                v.view_id,
                await m.extractDocText(await m.getDocument(_ws, v.view_id)),
              ] as const;
            } catch {
              return [v.view_id, null] as const;
            }
          })
        )
      )
  );
  m.markdownToHtml.mockResolvedValue("<p>x</p>");
}

beforeEach(() => {
  vi.clearAllMocks();
  configured([]);
});

describe("appflowy-blog", () => {
  it("returns [] when not configured / no workspace", async () => {
    m.isAppFlowyConfigured.mockResolvedValue(false);
    expect(await blog.getPosts()).toEqual([]);
    m.isAppFlowyConfigured.mockResolvedValue(true);
    m.listAllWorkspaces.mockResolvedValue([]);
    expect(await blog.getPosts()).toEqual([]);
    m.listAllWorkspaces.mockRejectedValue(new Error("x"));
    expect(await blog.getPosts()).toEqual([]);
  });

  it("maps [Blog]/[Review] pages, sorts by edited desc, tolerates partial doc failures", async () => {
    configured([
      view("[Blog] First Post!", "v1", "2026-01-01"),
      view("[Review] Second Post", "v2", "2026-02-01"),
      view("Not a post", "v3"),
    ]);
    // v1's document fetch fails; v2 is healthy. A single broken doc must not
    // break the blog — the healthy post keeps its content, the broken one
    // degrades to an empty body.
    m.getDocument.mockImplementation(async (_ws: string, id: string) => {
      if (id === "v1") throw new Error("doc fail");
      return { data: {} };
    });
    m.extractDocText.mockImplementation(async (doc: { data?: object } | null) =>
      doc == null ? "" : "# content"
    );
    const posts = await blog.getPosts();
    expect(posts).toHaveLength(2);
    expect(posts[0].slug).toBe("second-post");
    expect(posts[0].published).toBe(false);
    expect(posts[1].slug).toBe("first-post");
    expect(posts[1].published).toBe(true);
    expect(posts[1].html).toBe("");
  });

  it("uses CMS metadata for slugs, dates, taxonomy, read time, flags, SEO, and draft state", async () => {
    configured([
      view("[Blog] Published View Title", "published", "2026-08-13T23:32:06Z"),
      view("[Blog] Draft View Title", "draft", "2026-08-13T23:32:00Z"),
    ]);
    const publishedMarkdown = [
      "**Title**: Metadata Title",
      // Non-blog CMS fields must not end the header — later blog fields
      // (Slug, Status, …) still have to parse.
      "**Summary**: Internal summary",
      "**Slug**: custom-slug",
      "**Excerpt**: Explicit excerpt",
      "**Date**: 2026-03-28",
      "**Author**: Editorial Team",
      "**Category**: Serverless",
      "**Tags**: alpha, beta",
      "**Published**: ✅",
      "**Featured**: ✅",
      "**Cover Image**: https://images.example/cover.png",
      "**Read Time**: 6 min read",
      "**SEO Title**: SEO override",
      "**SEO Description**: SEO description",
      "**Status**: Published",
      "",
      "---",
      "",
      "Intro paragraph.",
      "",
      "## Body heading",
    ].join("\n");
    const draftMarkdown = [
      "**Title**: Draft Metadata Title",
      "**Slug**: draft-slug",
      "**Date**: ",
      "**Category**: Cloud",
      "**Published**: ☐",
      "**ReadTime**: 11 min read",
      "**Status**: Draft",
      "",
      "Draft body.",
    ].join("\n");
    m.fetchViewMarkdownMap.mockResolvedValue(
      new Map([
        ["published", publishedMarkdown],
        ["draft", draftMarkdown],
      ])
    );
    m.markdownToHtml.mockImplementation(async (markdown: string) => `<p>${markdown}</p>`);

    const posts = await blog.getPosts();
    const published = posts.find((post) => post.id === "published");
    expect(published).toMatchObject({
      slug: "custom-slug",
      title: "Metadata Title",
      excerpt: "Explicit excerpt",
      date: "2026-03-28",
      author: "Editorial Team",
      category: "Serverless",
      tags: ["alpha", "beta"],
      published: true,
      featured: true,
      coverImage: "https://images.example/cover.png",
      readTime: "6 min read",
      seoTitle: "SEO override",
      seoDescription: "SEO description",
    });
    expect(published?.html).toContain("Intro paragraph.");
    expect(published?.html).not.toContain("**Date**");
    expect(published?.html).not.toContain("SEO override");
    // Non-blog CMS header fields are consumed as metadata, not body text.
    expect(published?.html).not.toContain("Internal summary");

    const draft = posts.find((post) => post.id === "draft");
    expect(draft).toMatchObject({
      slug: "draft-slug",
      title: "Draft Metadata Title",
      date: "2026-08-13T23:32:00Z",
      category: "Cloud",
      published: false,
      featured: false,
      readTime: "11 min read",
    });
  });

  it("keeps [Draft]/[Archived] unpublished despite stale body metadata, and preserves metadata-like lines inside code fences", async () => {
    configured([
      view("[Draft] Stale Meta", "v1"),
      view("[Blog] Coder", "v2"),
      view("[Blog] Longread", "v3", "not-a-date"),
    ]);
    m.fetchViewMarkdownMap.mockResolvedValue(
      new Map([
        [
          "v1",
          [
            "_Notion page ID: abc123_",
            "**Title**: Stale",
            "**Status**: Published",
            "**Published**: ☐",
            "",
            "Body.",
          ].join("\n"),
        ],
        [
          "v2",
          ["**Title**: Coder", "", "```", "Status: not metadata", "```", "", "Real body."].join(
            "\n"
          ),
        ],
        [
          "v3",
          [
            "**Title**: Longread",
            "**Date**: not-a-real-date",
            "**Published**: maybe",
            "",
            "word ".repeat(80).trim(),
          ].join("\n"),
        ],
      ])
    );
    m.markdownToHtml.mockImplementation(async (markdown: string) => `<p>${markdown}</p>`);

    const posts = await blog.getPosts();
    expect(await blog.getPostsOrThrow()).toHaveLength(posts.length);
    expect(posts.find((p) => p.id === "v1")?.published).toBe(false);
    expect(posts.find((p) => p.id === "v1")?.html).not.toContain("Notion page ID");
    const coder = posts.find((p) => p.id === "v2");
    expect(coder?.published).toBe(true);
    expect(coder?.html).toContain("Status: not metadata");
    expect(coder?.html).not.toContain("**Title**");
    const longread = posts.find((p) => p.id === "v3");
    expect(longread?.excerpt.endsWith("…")).toBe(true);
    expect(longread?.readTime).toBe("1 min read");
  });

  it("treats ALL document fetches failing as an outage — degrades to []", async () => {
    configured([view("[Blog] First Post!", "v1"), view("[Blog] Second Post", "v2")]);
    // Views list fine but every document fetch fails: partial AppFlowy outage.
    // Returning empty-body posts here would let unstable_cache pin them for
    // the whole revalidate window — the uncached path throws instead.
    m.extractDocText.mockRejectedValue(new Error("doc fail"));
    expect(await blog.getPosts()).toEqual([]);
  });

  it("returns [] when the view listing throws", async () => {
    m.listAllViewsDeep.mockRejectedValue(new Error("views fail"));
    expect(await blog.getPosts()).toEqual([]);
  });

  it("helper queries filter the same post set", async () => {
    configured([view("[Blog] Alpha Cloud", "v1"), view("[Blog] Beta Edge", "v2")]);
    expect(await blog.getPostBySlug("alpha-cloud")).toMatchObject({ title: "Alpha Cloud" });
    expect(await blog.getPostBySlug("nope")).toBeNull();
    expect(await blog.getAllSlugs()).toContain("beta-edge");
    expect(await blog.getFeaturedPosts()).toEqual([]);
    expect(await blog.getCategories()).toEqual(["Cloud"]);
    expect(await blog.getTags()).toEqual([]);
    expect((await blog.getPostsByCategory("Cloud")).length).toBe(2);
    expect(await blog.getPostsByTag("x")).toEqual([]);
    expect(await blog.searchPosts("alpha")).toHaveLength(1);
    expect((await blog.getRelatedPosts((await blog.getPosts())[0])).length).toBe(1);
  });

  it("getPostBySlug prefers the published post when a newer draft shares the slug", async () => {
    configured([
      view("[Blog] Shadowed Post", "pub", "2026-01-01T00:00:00.000Z"),
      view("[Draft] Shadowed Post", "draft", "2026-02-01T00:00:00.000Z"),
    ]);
    const post = await blog.getPostBySlug("shadowed-post");
    expect(post?.id).toBe("pub");
    expect(post?.published).toBe(true);
  });

  it("does not treat unbolded leading Key: lines as CMS metadata", async () => {
    configured([view("[Blog] Prose First", "v1")]);
    m.fetchViewMarkdownMap.mockResolvedValue(
      new Map([
        [
          "v1",
          ["Status: still drafting", "Published: not yet", "", "Real opening line."].join("\n"),
        ],
      ])
    );
    m.markdownToHtml.mockImplementation(async (markdown: string) => `<p>${markdown}</p>`);
    const posts = await blog.getPosts();
    const post = posts.find((p) => p.id === "v1");
    // Unbolded lines are prose: they stay in the body and cannot flip state.
    expect(post?.published).toBe(true);
    expect(post?.html).toContain("Status: still drafting");
    expect(post?.html).toContain("Real opening line.");
  });

  it("parses metadata after a leading heading but preserves headings when no fields follow", async () => {
    configured([view("[Blog] Headed", "v1"), view("[Blog] Plain Head", "v2")]);
    m.fetchViewMarkdownMap.mockResolvedValue(
      new Map([
        [
          "v1",
          [
            "# Display Title",
            "**Name**: Field Title",
            "**Status**: Published",
            "",
            "Body copy.",
          ].join("\n"),
        ],
        ["v2", ["# Solo Heading", "", "Just body text."].join("\n")],
      ])
    );
    m.markdownToHtml.mockImplementation(async (markdown: string) => `<p>${markdown}</p>`);
    const posts = await blog.getPosts();
    const headed = posts.find((p) => p.id === "v1");
    expect(headed?.title).toBe("Field Title");
    expect(headed?.html).not.toContain("Display Title");
    expect(headed?.html).toContain("Body copy.");
    const plain = posts.find((p) => p.id === "v2");
    expect(plain?.html).toContain("# Solo Heading");
    expect(plain?.html).toContain("Just body text.");
  });

  it("negative checkbox glyphs beat positive keywords in Published metadata", async () => {
    configured([view("[Blog] Glyph Post", "v1")]);
    m.fetchViewMarkdownMap.mockResolvedValue(
      new Map([
        [
          "v1",
          ["**Title**: Glyph Post", "**Published**: ☐ not yet published", "", "Body."].join("\n"),
        ],
      ])
    );
    m.markdownToHtml.mockImplementation(async (markdown: string) => `<p>${markdown}</p>`);
    const posts = await blog.getPosts();
    expect(posts.find((p) => p.id === "v1")?.published).toBe(false);
  });
});

describe("appflowy-docs", () => {
  it("parses category from [bracket] and slash naming", () => {
    expect(docs.parseAppFlowyDocCategory("[Docs][Contracts] MSA")).toEqual({
      category: "Contracts",
      title: "MSA",
    });
    expect(docs.parseAppFlowyDocCategory("[Docs] Contracts / MSA")).toEqual({
      category: "Contracts",
      title: "MSA",
    });
    expect(docs.parseAppFlowyDocCategory("[Docs] Getting started").category).toBe("General");
  });

  it("getDocs filters [Docs] pages and sorts by order then title", async () => {
    configured([
      view("[Docs] B doc", "v2"),
      view("[Docs] A doc", "v1"),
      view("[Blog] not a doc", "v3"),
    ]);
    const list = await docs.getDocs();
    expect(list.map((d) => d.title)).toEqual(["A doc", "B doc"]);
    expect(list[0].url).toBe("/appflowy/view/v1");
    expect(await docs.getDocBySlug("b-doc")).toMatchObject({ id: "v2" });
    expect((await docs.searchDocs("a doc"))[0].title).toBe("A doc");
    expect(await docs.searchDocs("  ")).toEqual([]);
    const grouped = await docs.groupDocsByCategory();
    expect(Object.keys(grouped)).toEqual(["General"]);
  });

  it("getDocs returns [] when views throw / not configured", async () => {
    m.isAppFlowyConfigured.mockResolvedValue(false);
    expect(await docs.getDocs()).toEqual([]);
    m.isAppFlowyConfigured.mockResolvedValue(true);
    m.listAllViewsDeep.mockRejectedValue(new Error("x"));
    expect(await docs.getDocs()).toEqual([]);
  });

  it("getDocContentWithToc builds a deduped toc from markdown headings", async () => {
    m.extractDocText.mockResolvedValue(
      "## Intro\n\nbody\n\n### Details *here*\n\n## Intro\n\n#### skipped\n"
    );
    const out = await docs.getDocContentWithToc("v1");
    expect(out.html).toBe("<p>x</p>");
    expect(out.toc).toEqual([
      { blockId: "intro", text: "Intro", level: 2 },
      { blockId: "details-here", text: "Details here", level: 3 },
      { blockId: "intro-2", text: "Intro", level: 2 },
    ]);
  });

  it("getDocContentWithToc returns empty when no workspace", async () => {
    m.listAllWorkspaces.mockResolvedValue([]);
    expect(await docs.getDocContentWithToc("v1")).toEqual({ html: "", toc: [] });
  });
});

describe("appflowy-case-studies", () => {
  const MD = [
    "**Slug**: acme-win",
    "**Client**: Acme",
    "**Industry**: Retail",
    "**Services**: Cloud, SEO",
    "**Tags**: a, b",
    "**Featured**: ✅",
    "**Summary**: s",
    "**Challenge**: c",
    "**Solution**: sol",
    "**Results**: r",
    "**Metric1Label**: uptime",
    "**Metric1Value**: 99.9%",
    "**Metric2Label**: cost",
    "**Metric2Value**: -40%",
    "**CoverImage**: /x.png",
    "**Date**: 2026-03-01",
  ].join("\n");

  it("maps markdown fields into a CaseStudy and sorts desc", async () => {
    configured([
      view("[CaseStudy] Acme Win", "v1", "2026-01-01"),
      view("[CaseStudy] Zeta", "v2", "2026-02-01"),
      view("Other page", "v3"),
    ]);
    m.getDocument.mockImplementation(async (_ws: string, id: string) => ({ id }));
    m.extractDocText.mockImplementation(async (doc: { id: string }) => (doc.id === "v1" ? MD : ""));
    const all = await studies.getCaseStudies();
    expect(all).toHaveLength(2);
    const acme = all.find((c) => c.slug === "acme-win")!;
    expect(acme.featured).toBe(true);
    expect(acme.services).toEqual(["Cloud", "SEO"]);
    expect(acme.metrics).toEqual([
      { label: "uptime", value: "99.9%" },
      { label: "cost", value: "-40%" },
    ]);
    expect(acme.coverImage).toBe("/x.png");
    const zeta = all.find((c) => c.id === "v2")!;
    expect(zeta.slug).toBe("zeta");
    expect(all[0].id).toBe("v1"); // **Date** field (2026-03-01) beats v2's last_edited
    expect(await studies.getFeaturedCaseStudies()).toHaveLength(1);
  });

  it("tolerates per-doc failures and outer throws", async () => {
    configured([view("[CaseStudy] X", "v1")]);
    m.getDocument.mockRejectedValue(new Error("doc"));
    const all = await studies.getCaseStudies();
    expect(all[0].slug).toBe("x");
    m.listAllViewsDeep.mockRejectedValue(new Error("views"));
    expect(await studies.getCaseStudies()).toEqual([]);
  });

  it("getCaseStudyBySlug returns the match with html, null otherwise", async () => {
    configured([view("[CaseStudy] Acme Win", "v1")]);
    m.extractDocText.mockResolvedValue(MD);
    const hit = await studies.getCaseStudyBySlug("acme-win");
    expect(hit?.html).toBe("<p>x</p>");
    expect(await studies.getCaseStudyBySlug("missing")).toBeNull();
    m.isAppFlowyConfigured.mockResolvedValue(false);
    expect(await studies.getCaseStudyBySlug("acme-win")).toBeNull();
  });

  it("admin list falls back to static when not configured or on throw", async () => {
    m.isAppFlowyConfigured.mockResolvedValue(false);
    expect(await studies.getAllCaseStudiesAdmin()).toBe(staticCaseStudies);
    m.isAppFlowyConfigured.mockResolvedValue(true);
    m.listAllViewsDeep.mockRejectedValue(new Error("views"));
    expect(await studies.getAllCaseStudiesAdmin()).toBe(staticCaseStudies);
    configured([view("[CaseStudy] Live", "v1")]);
    const live = await studies.getAllCaseStudiesAdmin();
    expect(live[0].slug).toBe("live");
  });
});

describe("appflowy-services", () => {
  const MD = [
    "**Slug**: cloud-audit",
    "**Description**: Find the waste",
    "**Price**: From €1,500",
    "**Category**: audit",
    "**Features**: feature one; feature two; feature three",
    "**CTA**: Book an audit",
    "**Icon**: 🔍",
    "**StripePriceId**: price_123",
  ].join("\n");

  it("returns [] when not configured or no workspace exists", async () => {
    m.isAppFlowyConfigured.mockResolvedValue(false);
    expect(await services.getServices()).toEqual([]);
    m.isAppFlowyConfigured.mockResolvedValue(true);
    m.listAllWorkspaces.mockResolvedValue([]);
    expect(await services.getServices()).toEqual([]);
    m.listAllWorkspaces.mockRejectedValue(new Error("ws"));
    expect(await services.getServices()).toEqual([]);
  });

  it("maps every markdown field onto the CloudlessService shape", async () => {
    configured([view("[Service] Cloud Audit", "v1"), view("[Blog] not a service", "v2")]);
    m.extractDocText.mockResolvedValue(MD);
    const all = await services.getServices();
    expect(all).toHaveLength(1);
    expect(all[0]).toEqual({
      id: "v1",
      slug: "cloud-audit",
      name: "Cloud Audit",
      description: "Find the waste",
      price: "From €1,500",
      category: "audit",
      features: ["feature one", "feature two", "feature three"],
      cta: "Book an audit",
      icon: "🔍",
      stripePriceId: "price_123",
    });
  });

  it("falls back to slugified name, consulting category, and default CTA/icon", async () => {
    configured([view("[Service] Managed Edge!", "v1")]);
    const all = await services.getServices();
    expect(all[0].slug).toBe("managed-edge");
    expect(all[0].category).toBe("consulting");
    expect(all[0].cta).toBe("Contact us");
    expect(all[0].icon).toBe("⚡");
    expect(all[0].features).toEqual([]);
    expect(all[0].stripePriceId).toBeUndefined();
  });

  it("tolerates a per-doc failure and outer view-listing throws", async () => {
    configured([view("[Service] X", "v1")]);
    m.getDocument.mockRejectedValue(new Error("doc"));
    const all = await services.getServices();
    expect(all[0].name).toBe("X");
    expect(all[0].slug).toBe("x");
    m.listAllViewsDeep.mockRejectedValue(new Error("views"));
    expect(await services.getServices()).toEqual([]);
  });
});
