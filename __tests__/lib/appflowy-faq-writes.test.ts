/**
 * Tests for src/lib/appflowy-faq-writes.ts — FAQ admin write paths
 * (create / update-as-replace / archive) plus input normalization.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  isAppFlowyConfigured: vi.fn(),
  listAllWorkspaces: vi.fn(),
  listAllViewsDeep: vi.fn(),
  createPage: vi.fn(),
  movePageToTrash: vi.fn(),
  updateViewName: vi.fn(),
  fetchViewMarkdownMap: vi.fn(),
}));

vi.mock("@/lib/appflowy", () => ({
  isAppFlowyConfigured: m.isAppFlowyConfigured,
  listAllWorkspaces: m.listAllWorkspaces,
  listAllViewsDeep: m.listAllViewsDeep,
  createPage: m.createPage,
  movePageToTrash: m.movePageToTrash,
  updateViewName: m.updateViewName,
  fetchViewMarkdownMap: m.fetchViewMarkdownMap,
}));

import { archiveFaq, createFaq, updateFaq } from "@/lib/appflowy-faq-writes";

const WS = "ws-1";
const FAQ_VIEW = {
  view_id: "faq-1",
  name: "[FAQ] Old question?",
  type: "document" as const,
  last_edited_time: "2026-01-01T00:00:00Z",
  parent_view_id: "parent-1",
};

function configured() {
  m.isAppFlowyConfigured.mockResolvedValue(true);
  m.listAllWorkspaces.mockResolvedValue([{ workspace_id: WS }]);
}

beforeEach(() => {
  vi.clearAllMocks();
  m.isAppFlowyConfigured.mockResolvedValue(false);
  m.fetchViewMarkdownMap.mockResolvedValue(
    new Map([[FAQ_VIEW.view_id, "**Answer**: orig\n**Published**: true\n**Order**: 3"]])
  );
});

describe("createFaq", () => {
  it("returns null when AppFlowy is not configured", async () => {
    expect(await createFaq({ question: "Q?" })).toBeNull();
  });

  it("returns null when the account has no workspace", async () => {
    m.isAppFlowyConfigured.mockResolvedValue(true);
    m.listAllWorkspaces.mockResolvedValue([]);
    expect(await createFaq({ question: "Q?" })).toBeNull();
  });

  it("returns null for a missing/blank question", async () => {
    configured();
    m.listAllViewsDeep.mockResolvedValue([]);
    expect(await createFaq({})).toBeNull();
    expect(await createFaq({ question: "   " })).toBeNull();
  });

  it("creates a [FAQ] page under the existing FAQ parent with field blocks", async () => {
    configured();
    m.listAllViewsDeep.mockResolvedValue([FAQ_VIEW]);
    m.createPage.mockResolvedValue({ view_id: "new-1" });
    const out = await createFaq({
      question: "New question?",
      answer: "Line one.\nLine two.",
      category: "pricing",
      locales: ["en", "el"],
      published: true,
      order: 3,
    });
    expect(out).toEqual({ view_id: "new-1" });
    const [wid, params] = m.createPage.mock.calls[0];
    expect(wid).toBe(WS);
    expect(params.parent_view_id).toBe("parent-1");
    expect(params.name).toBe("[FAQ] New question?");
    expect(params.view_id).toBe(params.collab_id);
    const texts = params.page_data.children.map(
      (b: { data: { delta: { insert: string }[] } }) => b.data.delta[0].insert
    );
    expect(texts).toEqual([
      "**Answer**: Line one.",
      "Line two.",
      "**Category**: pricing",
      "**Locale**: en, el",
      "**Published**: true",
      "**Order**: 3",
    ]);
  });

  it("falls back to a faq-named folder, then workspace root, for the parent", async () => {
    configured();
    m.listAllViewsDeep.mockResolvedValue([
      { view_id: "f-faq", name: "FAQs", type: "folder", last_edited_time: "" },
    ]);
    m.createPage.mockResolvedValue({ view_id: "n1" });
    await createFaq({ question: "Q?" });
    expect(m.createPage.mock.calls[0][1].parent_view_id).toBe("f-faq");

    m.listAllViewsDeep.mockResolvedValue([]);
    m.createPage.mockClear();
    m.createPage.mockResolvedValue({ view_id: "n2" });
    await createFaq({ question: "Q?" });
    expect(m.createPage.mock.calls[0][1].parent_view_id).toBe(WS);
  });

  it("accepts locales as a comma-separated string", async () => {
    configured();
    m.listAllViewsDeep.mockResolvedValue([]);
    m.createPage.mockResolvedValue({ view_id: "n-loc" });
    await createFaq({ question: "Q?", locales: "en, el,,fr" });
    const texts = m.createPage.mock.calls[0][1].page_data.children.map(
      (b: { data: { delta: { insert: string }[] } }) => b.data.delta[0].insert
    );
    expect(texts).toContain("**Locale**: en, el, fr");
  });

  it("always emits the **Answer** delimiter even with an empty answer", async () => {
    configured();
    m.listAllWorkspaces.mockResolvedValue([{ workspace_id: WS }]);
    m.listAllViewsDeep.mockResolvedValue([]);
    m.createPage.mockResolvedValue({ view_id: "v-1" });
    const out = await createFaq({ question: "Q?" });
    expect(out).toEqual({ view_id: "v-1" });
    const children = m.createPage.mock.calls[0][1].page_data.children;
    const texts = children.map(
      (b: { data: { delta: { insert: string }[] } }) => b.data.delta[0].insert
    );
    expect(texts[0]).toBe("**Answer**: ");
    expect(texts).toContain("**Published**: false");
  });

  it("returns null when createPage yields no view_id", async () => {
    configured();
    m.listAllViewsDeep.mockResolvedValue([]);
    m.createPage.mockResolvedValue(null);
    expect(await createFaq({ question: "Q?" })).toBeNull();
  });
});

describe("updateFaq", () => {
  it("returns notFound when the pageId is unknown", async () => {
    configured();
    m.listAllViewsDeep.mockResolvedValue([FAQ_VIEW]);
    // distinguished from backend failure (null) so the route can 404 vs 502
    expect(await updateFaq("missing", { question: "Q?" })).toEqual({ notFound: true });
    expect(m.createPage).not.toHaveBeenCalled();
  });

  it("creates a replacement under the old parent and trashes the original", async () => {
    configured();
    m.listAllViewsDeep.mockResolvedValue([FAQ_VIEW]);
    m.createPage.mockResolvedValue({ view_id: "new-9" });
    m.movePageToTrash.mockResolvedValue(true);
    const out = await updateFaq("faq-1", {
      question: "Edited?",
      answer: "New answer",
      published: false,
    });
    expect(out).toEqual({ view_id: "new-9" });
    expect(m.createPage.mock.calls[0][1].parent_view_id).toBe("parent-1");
    expect(m.movePageToTrash).toHaveBeenCalledWith(WS, "faq-1");
    expect(m.updateViewName).not.toHaveBeenCalled();
  });

  it("renames the original to [Archived] when trash is unavailable", async () => {
    configured();
    m.listAllViewsDeep.mockResolvedValue([FAQ_VIEW]);
    m.createPage.mockResolvedValue({ view_id: "new-9" });
    m.movePageToTrash.mockResolvedValue(false);
    m.updateViewName.mockResolvedValue(true);
    const out = await updateFaq("faq-1", { question: "Edited?" });
    expect(out).toEqual({ view_id: "new-9" });
    expect(m.updateViewName).toHaveBeenCalledWith(WS, "faq-1", "[Archived] [FAQ] Old question?");
  });

  it("returns null when replacement creation fails", async () => {
    configured();
    m.listAllViewsDeep.mockResolvedValue([FAQ_VIEW]);
    m.createPage.mockResolvedValue(null);
    expect(await updateFaq("faq-1", { question: "Q?" })).toBeNull();
    expect(m.movePageToTrash).not.toHaveBeenCalled();
  });

  it("returns null for a missing question and when unconfigured", async () => {
    configured();
    m.listAllViewsDeep.mockResolvedValue([]);
    expect(await updateFaq("faq-1", {})).toBeNull();
    // absent from the views list -> notFound, not a write failure
    expect(await updateFaq("x", { question: "Q?" })).toEqual({ notFound: true });
    m.isAppFlowyConfigured.mockResolvedValue(false);
    expect(await updateFaq("x", { question: "Q?" })).toBeNull();
  });

  it("preserves order/published from the original page when the edit omits them", async () => {
    configured();
    m.listAllViewsDeep.mockResolvedValue([FAQ_VIEW]);
    m.fetchViewMarkdownMap.mockResolvedValue(
      new Map([
        [
          "faq-1",
          "**Answer**: Original answer\n\n**Category**: Billing\n\n**Locale**: en, el\n\n**Published**: true\n\n**Order**: 7",
        ],
      ])
    );
    m.createPage.mockResolvedValue({ view_id: "new-9" });
    m.movePageToTrash.mockResolvedValue(true);
    const out = await updateFaq("faq-1", { question: "Edited?", answer: "New answer" });
    expect(out).toEqual({ view_id: "new-9" });
    const children = m.createPage.mock.calls[0][1].page_data.children;
    const text = JSON.stringify(children);
    expect(text).toContain("**Order**: 7");
    expect(text).toContain("**Published**: true");
    expect(text).toContain("**Category**: Billing");
  });

  it("uses payload values over the original when both are present", async () => {
    configured();
    m.listAllViewsDeep.mockResolvedValue([FAQ_VIEW]);
    m.fetchViewMarkdownMap.mockResolvedValue(
      new Map([["faq-1", "**Published**: true\n\n**Order**: 7"]])
    );
    m.createPage.mockResolvedValue({ view_id: "new-9" });
    m.movePageToTrash.mockResolvedValue(true);
    await updateFaq("faq-1", { question: "Edited?", answer: "A", published: false, order: 2 });
    const text = JSON.stringify(m.createPage.mock.calls[0][1].page_data.children);
    expect(text).toContain("**Order**: 2");
    expect(text).toContain("**Published**: false");
    expect(text).not.toContain("**Order**: 7");
  });

  it("aborts rather than data-loss when reading the original fails", async () => {
    configured();
    m.listAllViewsDeep.mockResolvedValue([FAQ_VIEW]);
    m.fetchViewMarkdownMap.mockRejectedValue(new Error("collab down"));
    m.createPage.mockResolvedValue({ view_id: "new-9" });
    m.movePageToTrash.mockResolvedValue(true);
    // A failed read returns no original fields — proceeding would build a
    // payload-only replacement and archive the original, silently dropping
    // every omitted field (sentry). The update must surface failure instead.
    const out = await updateFaq("faq-1", { question: "Edited?", answer: "A", published: true });
    expect(out).toBeNull();
    expect(m.createPage).not.toHaveBeenCalled();
    expect(m.movePageToTrash).not.toHaveBeenCalled();
  });

  it("aborts when the original view is missing from the markdown map", async () => {
    configured();
    m.listAllViewsDeep.mockResolvedValue([FAQ_VIEW]);
    m.fetchViewMarkdownMap.mockResolvedValue(new Map());
    const out = await updateFaq("faq-1", { question: "Edited?" });
    expect(out).toBeNull();
    expect(m.createPage).not.toHaveBeenCalled();
  });

  it("aborts when the markdown map stores null for the page", async () => {
    configured();
    m.listAllViewsDeep.mockResolvedValue([FAQ_VIEW]);
    // fetchViewMarkdownMap stores null for docs that failed to load — that is
    // a read failure, not a genuinely empty page (sentry).
    m.fetchViewMarkdownMap.mockResolvedValue(new Map([["faq-1", null]]));
    const out = await updateFaq("faq-1", { question: "Edited?" });
    expect(out).toBeNull();
    expect(m.createPage).not.toHaveBeenCalled();
  });

  it("preserves the original answer when the edit omits it", async () => {
    configured();
    m.listAllViewsDeep.mockResolvedValue([FAQ_VIEW]);
    m.fetchViewMarkdownMap.mockResolvedValue(
      new Map([
        [
          "faq-1",
          "**Answer**: Original first line.\nOriginal second line.\n\n**Published**: true\n\n**Order**: 3",
        ],
      ])
    );
    m.createPage.mockResolvedValue({ view_id: "new-9" });
    m.movePageToTrash.mockResolvedValue(true);
    await updateFaq("faq-1", { question: "Edited?" });
    const children = m.createPage.mock.calls[0][1].page_data.children;
    const texts = children.map(
      (b: { data: { delta: { insert: string }[] } }) => b.data.delta[0].insert
    );
    expect(texts).toContain("**Answer**: Original first line.");
    expect(texts).toContain("Original second line.");
  });

  it("ignores field-looking lines inside the answer when preserving fields", async () => {
    configured();
    m.listAllViewsDeep.mockResolvedValue([FAQ_VIEW]);
    m.fetchViewMarkdownMap.mockResolvedValue(
      new Map([
        [
          "faq-1",
          "**Answer**: Body mentions **Published**: false inline.\n\nTrailing text.\n\n**Published**: true\n**Order**: 3",
        ],
      ])
    );
    m.createPage.mockResolvedValue({ view_id: "new-9" });
    m.movePageToTrash.mockResolvedValue(true);
    await updateFaq("faq-1", { question: "Edited?" });
    const children = m.createPage.mock.calls[0][1].page_data.children;
    const texts = children.map(
      (b: { data: { delta: { insert: string }[] } }) => b.data.delta[0].insert
    );
    // The lookalike stays inside the preserved answer; the real trailing field wins.
    expect(texts.some((t: string) => t.includes("**Published**: false inline."))).toBe(true);
    expect(texts).toContain("**Published**: true");
    expect(texts).toContain("**Order**: 3");
    expect(texts.some((t: string) => t === "**Published**: false")).toBe(false);
  });

  it("rolls back the replacement when the old page cannot be archived", async () => {
    configured();
    m.listAllViewsDeep.mockResolvedValue([FAQ_VIEW]);
    m.createPage.mockResolvedValue({ view_id: "new-9" });
    // Trash fails for the old page but succeeds for the rollback target.
    m.movePageToTrash.mockImplementation((_ws: string, id: string) =>
      Promise.resolve(id === "new-9")
    );
    m.updateViewName.mockResolvedValue(false);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const out = await updateFaq("faq-1", { question: "Edited?" });
    expect(out).toBeNull();
    expect(m.movePageToTrash).toHaveBeenCalledWith(WS, "new-9");
    err.mockRestore();
  });

  it("still reports failure when the rollback archive also fails", async () => {
    configured();
    m.listAllViewsDeep.mockResolvedValue([FAQ_VIEW]);
    m.createPage.mockResolvedValue({ view_id: "new-9" });
    m.movePageToTrash.mockResolvedValue(false);
    m.updateViewName.mockResolvedValue(false);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const out = await updateFaq("faq-1", { question: "Edited?" });
    expect(out).toBeNull();
    expect(err).toHaveBeenCalledWith(
      "[AppFlowy FAQs] replacement created but old page could not be archived;",
      "rolled back new page:",
      "faq-1",
      "(rollback also failed — manual cleanup needed)"
    );
    err.mockRestore();
  });
});

describe("archiveFaq", () => {
  it("trashes the view when found", async () => {
    configured();
    m.listAllViewsDeep.mockResolvedValue([FAQ_VIEW]);
    m.movePageToTrash.mockResolvedValue(true);
    expect(await archiveFaq("faq-1")).toEqual({ archived: true });
    expect(m.movePageToTrash).toHaveBeenCalledWith(WS, "faq-1");
  });

  it("falls back to [Archived] rename for known pages", async () => {
    configured();
    m.listAllViewsDeep.mockResolvedValue([FAQ_VIEW]);
    m.movePageToTrash.mockResolvedValue(false);
    m.updateViewName.mockResolvedValue(true);
    expect(await archiveFaq("faq-1")).toEqual({ archived: true });
    expect(m.updateViewName).toHaveBeenCalledWith(WS, "faq-1", "[Archived] [FAQ] Old question?");
  });

  it("distinguishes notFound from backend/archive failure", async () => {
    configured();
    m.listAllViewsDeep.mockResolvedValue([FAQ_VIEW]);
    expect(await archiveFaq("nope")).toEqual({ notFound: true });
    // archive op itself fails → null (502), not notFound
    m.movePageToTrash.mockResolvedValue(false);
    m.updateViewName.mockResolvedValue(false);
    expect(await archiveFaq("faq-1")).toBeNull();
    // unconfigured → null too
    m.isAppFlowyConfigured.mockResolvedValue(false);
    expect(await archiveFaq("faq-1")).toBeNull();
  });
});
