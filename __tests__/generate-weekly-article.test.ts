/**
 * Unit tests for the pure helpers in scripts/generate-weekly-article.ts.
 *
 * Focus on the two pieces of real business logic that are easy to break and
 * hard to notice in production:
 *   - pickLruCategory chooses the right next-up topic
 *   - markdownToAppFlowyBlocks converts the model's markdown output to the
 *     AppFlowy editor block shape (`{type, data:{delta:[...]}}`)
 */

import { describe, it, expect } from "vitest";
import {
  CATEGORIES,
  pickLruCategory,
  markdownToAppFlowyBlocks,
  buildMetadataMarkdown,
  flattenFolderViews,
  type GeneratedArticle,
  type RecentPost,
} from "../scripts/generate-weekly-article";

describe("pickLruCategory", () => {
  it("returns the first never-used category when one is missing from history", () => {
    const recent: RecentPost[] = [
      { title: "a", category: "Cloud", date: "2026-05-20" },
      { title: "b", category: "Serverless", date: "2026-05-13" },
      { title: "c", category: "AI Marketing", date: "2026-05-06" },
    ];
    expect(pickLruCategory(recent)).toBe("Analytics");
  });

  it("returns the least-recently-used category when all four have been used", () => {
    const recent: RecentPost[] = [
      { title: "a", category: "Cloud", date: "2026-05-20" },
      { title: "b", category: "Serverless", date: "2026-05-13" },
      { title: "c", category: "Analytics", date: "2026-04-29" },
      { title: "d", category: "AI Marketing", date: "2026-05-06" },
    ];
    expect(pickLruCategory(recent)).toBe("Analytics");
  });

  it("uses the most recent date when a category appears multiple times", () => {
    const recent: RecentPost[] = [
      { title: "a1", category: "Cloud", date: "2026-05-20" },
      { title: "a2", category: "Cloud", date: "2026-04-01" },
      { title: "b", category: "Serverless", date: "2026-05-13" },
      { title: "c", category: "Analytics", date: "2026-04-29" },
      { title: "d", category: "AI Marketing", date: "2026-05-06" },
    ];
    expect(pickLruCategory(recent)).toBe("Analytics");
  });

  it("returns the first category from the declared list when history is empty", () => {
    expect(pickLruCategory([])).toBe(CATEGORIES[0]);
  });
});

describe("markdownToAppFlowyBlocks", () => {
  it("renders an empty string as zero blocks", () => {
    expect(markdownToAppFlowyBlocks("")).toEqual([]);
  });

  it("turns one paragraph line into a single paragraph block", () => {
    const blocks = markdownToAppFlowyBlocks("Hello world");
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({
      type: "paragraph",
      data: { delta: [{ insert: "Hello world" }] },
    });
  });

  it("joins consecutive non-empty lines into the same paragraph", () => {
    const blocks = markdownToAppFlowyBlocks("line one\nline two");
    expect(blocks).toHaveLength(1);
    expect(
      (blocks[0] as { data: { delta: { insert: string }[] } }).data.delta[0].insert
    ).toBe("line one line two");
  });

  it("starts a new paragraph after a blank line", () => {
    const blocks = markdownToAppFlowyBlocks("first\n\nsecond");
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toMatchObject({ type: "paragraph" });
    expect(blocks[1]).toMatchObject({ type: "paragraph" });
  });

  it("recognises H1, H2, and H3 headings", () => {
    const blocks = markdownToAppFlowyBlocks("# A\n## B\n### C");
    expect(
      blocks.map((b) => `${(b as { type: string }).type}:${(b as { data: { level: number } }).data.level}`)
    ).toEqual(["heading:1", "heading:2", "heading:3"]);
  });

  it("flushes a buffered paragraph before a heading", () => {
    const blocks = markdownToAppFlowyBlocks("intro line\n# Heading\nmore");
    expect(blocks.map((b) => (b as { type: string }).type)).toEqual([
      "paragraph",
      "heading",
      "paragraph",
    ]);
  });

  it("converts dash and asterisk bullets to bulleted_list", () => {
    const blocks = markdownToAppFlowyBlocks("- one\n* two");
    expect(blocks).toHaveLength(2);
    expect(blocks.every((b) => (b as { type: string }).type === "bulleted_list")).toBe(true);
  });

  it("converts ordered list items to numbered_list", () => {
    const blocks = markdownToAppFlowyBlocks("1. first\n2. second");
    expect(blocks).toHaveLength(2);
    expect(blocks.every((b) => (b as { type: string }).type === "numbered_list")).toBe(true);
  });

  it("handles a realistic mixed article", () => {
    const md = [
      "# Title",
      "",
      "Intro paragraph that spans",
      "two lines.",
      "",
      "## Section",
      "- bullet a",
      "- bullet b",
      "",
      "1. step one",
      "2. step two",
      "",
      "Closing thought.",
    ].join("\n");
    const types = markdownToAppFlowyBlocks(md).map((b) => (b as { type: string }).type);
    expect(types).toEqual([
      "heading",
      "paragraph",
      "heading",
      "bulleted_list",
      "bulleted_list",
      "numbered_list",
      "numbered_list",
      "paragraph",
    ]);
  });
});

describe("flattenFolderViews", () => {
  it("marks documents under the Blog folder as inBlogFolder", () => {
    const tree = {
      view: {
        view_id: "root",
        name: "Workspace",
        has_children: true,
        layout: 1,
        children: [
          {
            view: {
              view_id: "blog-folder",
              name: "Blog",
              has_children: true,
              layout: 1,
              children: [
                {
                  view: {
                    view_id: "post-1",
                    name: "First post",
                    layout: 0,
                    last_edited_time: "2026-09-20",
                  },
                },
                {
                  view: {
                    view_id: "post-2",
                    name: "Second post",
                    layout: 0,
                    last_edited_time: "2026-09-21",
                  },
                },
              ],
            },
          },
          {
            view: {
              view_id: "other-doc",
              name: "Docs page",
              layout: 0,
              last_edited_time: "2026-09-22",
            },
          },
        ],
      },
    };
    const flat = flattenFolderViews(tree);
    const post = flat.find((v) => v.view_id === "post-1");
    const other = flat.find((v) => v.view_id === "other-doc");
    expect(post?.inBlogFolder).toBe(true);
    expect(post?.isFolder).toBe(false);
    expect(post?.lastEdited).toBe("2026-09-20");
    expect(other?.inBlogFolder).toBe(false);
    expect(flat.find((v) => v.view_id === "blog-folder")?.isFolder).toBe(true);
  });

  it("handles nodes without a `view` wrapper and nested blog subfolders", () => {
    const tree = [
      {
        view_id: "blog",
        name: "blog",
        layout: 1,
        children: [
          {
            view_id: "sub",
            name: "Archive",
            layout: 1,
            children: [
              { view_id: "old-post", name: "Old post", layout: 0, last_edited_time: "2026-01-01" },
            ],
          },
        ],
      },
    ];
    const flat = flattenFolderViews(tree);
    expect(flat.find((v) => v.view_id === "old-post")?.inBlogFolder).toBe(true);
    expect(flat.find((v) => v.view_id === "sub")?.inBlogFolder).toBe(true);
  });

  it("returns an empty array for nullish input", () => {
    expect(flattenFolderViews(null)).toEqual([]);
    expect(flattenFolderViews(undefined)).toEqual([]);
  });
});

describe("buildMetadataMarkdown", () => {
  const article: GeneratedArticle = {
    title: "Test Post",
    slug: "test-post",
    excerpt: "An excerpt.",
    readTime: "5 min read",
    content: "Body",
  };

  it("emits each CMS field as its own paragraph block", () => {
    // The CMS header parser reads leading `Key: value` lines — fields joined
    // by a bare \n collapse into one paragraph block and every field is lost
    // (Seer/HIGH on #2573).
    const blocks = markdownToAppFlowyBlocks(buildMetadataMarkdown(article, "AI Marketing"));
    expect(blocks.length).toBe(8);
    expect(blocks[0]).toMatchObject({
      type: "paragraph",
      data: { delta: [{ insert: "Slug: test-post" }] },
    });
    const keys = blocks.map(
      (b) => String((b.data.delta as Array<{ insert: string }>)[0].insert).split(":")[0]
    );
    expect(keys).toEqual([
      "Slug",
      "Excerpt",
      "Author",
      "Category",
      "Read Time",
      "Locale",
      "Tags",
      "GeneratedBy",
    ]);
  });
});
