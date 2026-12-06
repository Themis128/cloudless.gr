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
}));

vi.mock("@/lib/appflowy", () => ({
  isAppFlowyConfigured: m.isAppFlowyConfigured,
  listAllWorkspaces: m.listAllWorkspaces,
  listAllViewsDeep: m.listAllViewsDeep,
  createPage: m.createPage,
  movePageToTrash: m.movePageToTrash,
  updateViewName: m.updateViewName,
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

  it("returns null when createPage yields no view_id", async () => {
    configured();
    m.listAllViewsDeep.mockResolvedValue([]);
    m.createPage.mockResolvedValue(null);
    expect(await createFaq({ question: "Q?" })).toBeNull();
  });
});

describe("updateFaq", () => {
  it("returns null when the pageId is unknown", async () => {
    configured();
    m.listAllViewsDeep.mockResolvedValue([FAQ_VIEW]);
    expect(await updateFaq("missing", { question: "Q?" })).toBeNull();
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
    expect(await updateFaq("x", { question: "Q?" })).toBeNull();
    m.isAppFlowyConfigured.mockResolvedValue(false);
    expect(await updateFaq("x", { question: "Q?" })).toBeNull();
  });

  it("still returns the new view_id when the old page cannot be archived", async () => {
    configured();
    m.listAllViewsDeep.mockResolvedValue([FAQ_VIEW]);
    m.createPage.mockResolvedValue({ view_id: "new-9" });
    m.movePageToTrash.mockResolvedValue(false);
    m.updateViewName.mockResolvedValue(false);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const out = await updateFaq("faq-1", { question: "Edited?" });
    expect(out).toEqual({ view_id: "new-9" });
    expect(err).toHaveBeenCalledWith(
      "[AppFlowy FAQs] replacement created but old page could not be archived:",
      "faq-1"
    );
    err.mockRestore();
  });
});

describe("archiveFaq", () => {
  it("trashes the view when found", async () => {
    configured();
    m.listAllViewsDeep.mockResolvedValue([FAQ_VIEW]);
    m.movePageToTrash.mockResolvedValue(true);
    expect(await archiveFaq("faq-1")).toBe(true);
    expect(m.movePageToTrash).toHaveBeenCalledWith(WS, "faq-1");
  });

  it("falls back to [Archived] rename and returns false for unknown pages", async () => {
    configured();
    m.listAllViewsDeep.mockResolvedValue([FAQ_VIEW]);
    m.movePageToTrash.mockResolvedValue(false);
    m.updateViewName.mockResolvedValue(true);
    expect(await archiveFaq("faq-1")).toBe(true);
    expect(m.updateViewName).toHaveBeenCalledWith(WS, "faq-1", "[Archived] [FAQ] Old question?");

    expect(await archiveFaq("nope")).toBe(false);
    m.isAppFlowyConfigured.mockResolvedValue(false);
    expect(await archiveFaq("faq-1")).toBe(false);
  });
});
