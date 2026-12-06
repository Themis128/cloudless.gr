import { describe, it, expect, vi, beforeEach } from "vitest";
import * as appflowy from "@/lib/appflowy";

vi.mock("@/lib/appflowy", () => ({
  isAppFlowyConfigured: vi.fn().mockResolvedValue(false),
  listWorkspaceViews: vi.fn().mockResolvedValue([]),
  listAllWorkspaces: vi.fn().mockRejectedValue(new Error("not configured")),
  getDocument: vi.fn().mockResolvedValue(null),
  getDocumentAtRevision: vi.fn().mockResolvedValue(null),
  extractDocText: vi.fn().mockResolvedValue(""),
  markdownToHtml: vi.fn().mockResolvedValue(""),
}));
vi.mock("@/lib/ssm-config", () => ({
  getConfig: vi.fn().mockResolvedValue({ APPFLOWY_API_URL: "" }),
}));

import {
  parseAppFlowyDocCategory,
  getDocs,
  getDocBySlug,
  searchDocs,
  groupDocsByCategory,
  getDocContentWithToc,
} from "@/lib/appflowy-docs";

describe("parseAppFlowyDocCategory", () => {
  it("parses 'Category / Title' format", () => {
    const result = parseAppFlowyDocCategory("Getting Started / Installation Guide");
    expect(result.category).toBe("Getting Started");
    expect(result.title).toBe("Installation Guide");
  });

  it("returns the full name as title when there is no separator", () => {
    const result = parseAppFlowyDocCategory("SimplePage");
    expect(result.title).toBe("SimplePage");
    expect(result.category).toBeTruthy();
  });
});

describe("appflowy-docs (AppFlowy not configured)", () => {
  it("getDocs returns []", async () => {
    expect(await getDocs()).toEqual([]);
  });

  it("getDocBySlug returns null", async () => {
    expect(await getDocBySlug("any-slug")).toBeNull();
  });

  it("searchDocs returns []", async () => {
    expect(await searchDocs("query")).toEqual([]);
  });

  it("groupDocsByCategory returns empty object", async () => {
    const result = await groupDocsByCategory();
    expect(typeof result).toBe("object");
    expect(Object.keys(result)).toHaveLength(0);
  });

  it("getDocContentWithToc returns empty html and toc when not configured", async () => {
    const result = await getDocContentWithToc("any-id");
    expect(result.html).toBe("");
    expect(Array.isArray(result.toc)).toBe(true);
    expect(result.toc).toHaveLength(0);
  });
});

describe("getDocContentWithToc (configured)", () => {
  beforeEach(() => vi.clearAllMocks());

  it("uses the revision-aware collab-json path when a revision is provided", async () => {
    vi.mocked(appflowy.listAllWorkspaces).mockResolvedValueOnce([
      { workspace_id: "ws-1" } as never,
    ]);
    vi.mocked(appflowy.getDocumentAtRevision).mockResolvedValueOnce({
      text: "raw",
      content: [],
      raw: {},
    });
    vi.mocked(appflowy.extractDocText).mockResolvedValueOnce("## Heading\n\nBody");
    vi.mocked(appflowy.markdownToHtml).mockResolvedValueOnce("<h2>Heading</h2><p>Body</p>");

    const result = await getDocContentWithToc("doc-1", "rev-9");

    expect(appflowy.getDocumentAtRevision).toHaveBeenCalledWith("ws-1", "doc-1", "rev-9", {
      preferCollabJson: true,
    });
    expect(appflowy.getDocument).not.toHaveBeenCalled();
    expect(result.html).toBe("<h2>Heading</h2><p>Body</p>");
    expect(result.toc).toEqual([{ blockId: "heading", text: "Heading", level: 2 }]);
  });

  it("falls back to uncached getDocument when no revision is provided", async () => {
    vi.mocked(appflowy.listAllWorkspaces).mockResolvedValueOnce([
      { workspace_id: "ws-1" } as never,
    ]);
    vi.mocked(appflowy.getDocument).mockResolvedValueOnce({ text: "raw" });
    vi.mocked(appflowy.extractDocText).mockResolvedValueOnce("Body only");
    vi.mocked(appflowy.markdownToHtml).mockResolvedValueOnce("<p>Body only</p>");

    const result = await getDocContentWithToc("doc-2");

    expect(appflowy.getDocument).toHaveBeenCalledWith("ws-1", "doc-2", {
      preferCollabJson: true,
    });
    expect(appflowy.getDocumentAtRevision).not.toHaveBeenCalled();
    expect(result.html).toBe("<p>Body only</p>");
    expect(result.toc).toHaveLength(0);
  });
});
