/**
 * Regression tests for src/lib/appflowy-faqs.ts answer parsing —
 * multi-line answers must survive the write→read round trip (sentry:
 * continuation lines were silently truncated on read-back).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  isAppFlowyConfigured: vi.fn(),
  listAllWorkspaces: vi.fn(),
  listAllViewsDeep: vi.fn(),
  fetchViewMarkdownMap: vi.fn(),
}));

vi.mock("@/lib/appflowy", () => ({
  isAppFlowyConfigured: m.isAppFlowyConfigured,
  listAllWorkspaces: m.listAllWorkspaces,
  listAllViewsDeep: m.listAllViewsDeep,
  fetchViewMarkdownMap: m.fetchViewMarkdownMap,
}));

import { getAllFaqsAdmin } from "@/lib/appflowy-faqs";

const FAQ_VIEW = {
  view_id: "faq-1",
  name: "[FAQ] How does billing work?",
  type: "document" as const,
  last_edited_time: "2026-01-01T00:00:00Z",
  parent_view_id: "parent-1",
};

beforeEach(() => {
  vi.clearAllMocks();
  m.isAppFlowyConfigured.mockResolvedValue(true);
  m.listAllWorkspaces.mockResolvedValue([{ workspace_id: "ws-1" }]);
  m.listAllViewsDeep.mockResolvedValue([FAQ_VIEW]);
});

describe("multi-line answer round-trip", () => {
  it("collects continuation paragraphs after the Answer field line", async () => {
    // Write side emits: Answer paragraph, continuation paragraphs, then field paragraphs
    m.fetchViewMarkdownMap.mockResolvedValue(
      new Map([
        [
          "faq-1",
          "**Answer**: First line of the answer.\n\nSecond line continues it.\n\nThird line too.\n\n**Category**: billing\n\n**Published**: true\n\n**Order**: 3",
        ],
      ])
    );
    const faqs = await getAllFaqsAdmin();
    expect(faqs).toHaveLength(1);
    expect(faqs[0].answer).toContain("First line of the answer.");
    expect(faqs[0].answer).toContain("Second line continues it.");
    expect(faqs[0].answer).toContain("Third line too.");
    expect(faqs[0].answer).not.toContain("**Category**");
  });

  it("stops at the first editorial field paragraph", async () => {
    m.fetchViewMarkdownMap.mockResolvedValue(
      new Map([["faq-1", "**Answer**: The answer body.\n\n**Published**: true\n\n**Order**: 1"]])
    );
    const faqs = await getAllFaqsAdmin();
    expect(faqs[0].answer).toBe("The answer body.");
    expect(faqs[0].published).toBe(true);
    expect(faqs[0].order).toBe(1);
  });

  it("single-line answers still parse unchanged", async () => {
    m.fetchViewMarkdownMap.mockResolvedValue(
      new Map([["faq-1", "**Answer**: Short answer.\n\n**Category**: general"]])
    );
    const faqs = await getAllFaqsAdmin();
    expect(faqs[0].answer).toBe("Short answer.");
  });

  it("does not swallow single-newline-joined metadata lines (fallback views)", async () => {
    // fallback extraction joins lines with single \n — no blank line between
    // the answer continuation and the field lines
    m.fetchViewMarkdownMap.mockResolvedValue(
      new Map([
        [
          "faq-1",
          "**Answer**: The answer.\nmore of the answer\n**Category**: billing\n**Order**: 3",
        ],
      ])
    );
    const faqs = await getAllFaqsAdmin();
    expect(faqs[0].answer).toBe("The answer.\nmore of the answer");
    expect(faqs[0].answer).not.toContain("Category");
    expect(faqs[0].category).toBe("billing");
    expect(faqs[0].order).toBe(3);
  });

  it("empty field values do not capture the next paragraph", async () => {
    m.fetchViewMarkdownMap.mockResolvedValue(
      new Map([["faq-1", "**Answer**: Real answer.\n\n**Order**:\n\n**Category**: billing"]])
    );
    const faqs = await getAllFaqsAdmin();
    expect(faqs[0].order).toBeUndefined();
    expect(faqs[0].answer).toBe("Real answer.");
    expect(faqs[0].category).toBe("billing");
  });

  it("keeps field-looking lines inside the answer when real fields trail", async () => {
    // A literal `**Published**:` line in the answer body is not a boundary —
    // only the trailing all-fields block delimits the answer (sentry).
    m.fetchViewMarkdownMap.mockResolvedValue(
      new Map([
        [
          "faq-1",
          "**Answer**: Setup takes **Published**: never mind, read on.\nMore detail here.\n\n**Published**: true\n**Order**: 4",
        ],
      ])
    );
    const faqs = await getAllFaqsAdmin();
    expect(faqs[0].answer).toContain("**Published**: never mind, read on.");
    expect(faqs[0].answer).toContain("More detail here.");
    expect(faqs[0].answer).not.toContain("**Order**");
    expect(faqs[0].published).toBe(true);
    expect(faqs[0].order).toBe(4);
  });

  it("last field occurrence wins over an in-answer lookalike", async () => {
    m.fetchViewMarkdownMap.mockResolvedValue(
      new Map([
        ["faq-1", "**Answer**: text\n**Published**: false\nmore answer\n\n**Published**: true"],
      ])
    );
    const faqs = await getAllFaqsAdmin();
    expect(faqs[0].published).toBe(true);
    expect(faqs[0].answer).toContain("**Published**: false");
  });

  it("does not dump field lines into the answer of a structured doc", async () => {
    m.fetchViewMarkdownMap.mockResolvedValue(
      new Map([["faq-1", "**Answer**: \n\n**Published**: true\n**Order**: 2"]])
    );
    const faqs = await getAllFaqsAdmin();
    expect(faqs[0].answer).toBe("");
    expect(faqs[0].published).toBe(true);
  });

  it("keeps the raw-markdown fallback for unstructured legacy pages", async () => {
    m.fetchViewMarkdownMap.mockResolvedValue(new Map([["faq-1", "Just some freeform body text."]]));
    const faqs = await getAllFaqsAdmin();
    expect(faqs[0].answer).toBe("Just some freeform body text.");
  });
});
