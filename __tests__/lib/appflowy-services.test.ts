// @vitest-environment node
/**
 * lib/appflowy-services — configured-path coverage: workspace/view lookup,
 * per-field markdown parsing, doc-failure fallback, defaults.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const isAppFlowyConfigured = vi.fn();
const listAllWorkspaces = vi.fn();
const listAllViewsDeep = vi.fn();
const getDocument = vi.fn();
const extractDocText = vi.fn();

vi.mock("@/lib/appflowy", () => ({
  isAppFlowyConfigured: (...a: unknown[]) => isAppFlowyConfigured(...a),
  listAllWorkspaces: (...a: unknown[]) => listAllWorkspaces(...a),
  listAllViewsDeep: (...a: unknown[]) => listAllViewsDeep(...a),
  fetchViewMarkdownMap: async (_ws: string, views: { view_id: string }[]) =>
    new Map(
      await Promise.all(
        views.map(async (v) => {
          try {
            return [v.view_id, await extractDocText(await getDocument(_ws, v.view_id))] as const;
          } catch {
            return [v.view_id, null] as const;
          }
        })
      )
    ),
  getDocument: (...a: unknown[]) => getDocument(...a),
  extractDocText: (...a: unknown[]) => extractDocText(...a),
}));

import { getServices } from "@/lib/appflowy-services";

beforeEach(() => {
  vi.clearAllMocks();
  isAppFlowyConfigured.mockResolvedValue(true);
  listAllWorkspaces.mockResolvedValue([{ workspace_id: "ws1" }]);
  listAllViewsDeep.mockResolvedValue([]);
  getDocument.mockResolvedValue({ doc: true });
  extractDocText.mockResolvedValue("");
});

describe("getServices — configured", () => {
  it("returns [] with no workspace", async () => {
    listAllWorkspaces.mockResolvedValue([]);
    expect(await getServices()).toEqual([]);
    listAllWorkspaces.mockRejectedValue(new Error("ws down"));
    expect(await getServices()).toEqual([]);
  });

  it("parses all markdown fields into a service", async () => {
    listAllViewsDeep.mockResolvedValue([
      { view_id: "v1", name: "[Service] Cloud Audit" },
      { view_id: "v2", name: "Not a service" },
    ]);
    extractDocText.mockResolvedValue(
      [
        "**Slug**: audit-2026",
        "**Description**: Deep infra review",
        "**Price**: From €1,500",
        "**Category**: audit",
        "**Features**: one; two; three",
        "**CTA**: Book now",
        "**Icon**: 🔍",
        "**StripePriceId**: price_123",
      ].join("\n")
    );
    const services = await getServices();
    expect(services).toHaveLength(1);
    expect(services[0]).toMatchObject({
      id: "v1",
      slug: "audit-2026",
      name: "Cloud Audit",
      description: "Deep infra review",
      price: "From €1,500",
      category: "audit",
      features: ["one", "two", "three"],
      cta: "Book now",
      icon: "🔍",
      stripePriceId: "price_123",
    });
  });

  it("collects features spread across continuation lines", async () => {
    listAllViewsDeep.mockResolvedValue([{ view_id: "v1", name: "[Service] Cloud Audit" }]);
    extractDocText.mockResolvedValue(
      [
        "**Price**: From €1,500",
        "**Slug**: cloud-audit",
        "**Features**: Full cost breakdown by service and team",
        "Security misconfiguration report",
        "Performance & latency analysis",
        "Prioritised remediation roadmap; 90-day follow-up check",
        "_Source: https://app.notion.com/p/x_",
        "**Description**: Deep infra review",
      ].join("\n")
    );
    const services = await getServices();
    expect(services[0].features).toEqual([
      "Full cost breakdown by service and team",
      "Security misconfiguration report",
      "Performance & latency analysis",
      "Prioritised remediation roadmap",
      "90-day follow-up check",
    ]);
    expect(services[0].slug).toBe("cloud-audit");
  });

  it("collects single-newline continuations up to the next field line", async () => {
    // Blank lines no longer terminate the list: collab-JSON rendering (the
    // primary read path) blank-separates every paragraph block, so genuine
    // list items arrive blank-separated. Field lines still terminate.
    listAllViewsDeep.mockResolvedValue([{ view_id: "v1", name: "[Service] S" }]);
    extractDocText.mockResolvedValue(
      ["**Features**: one", "two", "", "three after blank", "**CTA**: Book"].join("\n")
    );
    expect((await getServices())[0].features).toEqual(["one", "two", "three after blank"]);
  });

  it("returns no features when the Features key is absent", async () => {
    listAllViewsDeep.mockResolvedValue([{ view_id: "v1", name: "[Service] S" }]);
    extractDocText.mockResolvedValue(
      ["plain intro line", "**Price**: €10", "after field"].join("\n")
    );
    expect((await getServices())[0].features).toEqual([]);
  });

  it("applies slugify + defaults when fields are missing", async () => {
    listAllViewsDeep.mockResolvedValue([{ view_id: "v1", name: "[Service] My Cool Service!" }]);
    extractDocText.mockResolvedValue("");
    const services = await getServices();
    expect(services[0].slug).toBe("my-cool-service");
    expect(services[0].category).toBe("consulting");
    expect(services[0].cta).toBe("Contact us");
    expect(services[0].features).toEqual([]);
    expect(services[0].stripePriceId).toBeUndefined();
  });

  it("falls back to empty markdown when doc fetch throws", async () => {
    listAllViewsDeep.mockResolvedValue([{ view_id: "v1", name: "[Service] Thing" }]);
    getDocument.mockRejectedValue(new Error("doc down"));
    const services = await getServices();
    expect(services).toHaveLength(1);
    expect(services[0].slug).toBe("thing");
  });

  it("returns [] when view listing throws", async () => {
    listAllViewsDeep.mockRejectedValue(new Error("views down"));
    expect(await getServices()).toEqual([]);
  });
});

describe("parseListField — migrated multi-line Features", () => {
  it("collects continuation lines until the next field line", async () => {
    listAllViewsDeep.mockResolvedValue([{ view_id: "v1", name: "[Service] Multi" }]);
    extractDocText.mockResolvedValue(
      [
        "**Slug**: multi",
        "**Features**: first; second",
        "third feature on its own line",
        "fourth; fifth",
        "**Price**: €100",
        "**Category**: audit",
      ].join("\n")
    );
    const services = await getServices();
    expect(services).toHaveLength(1);
    expect(services[0].features).toEqual([
      "first",
      "second",
      "third feature on its own line",
      "fourth",
      "fifth",
    ]);
  });

  it("tolerates blank lines between items (collab-JSON paragraph spacing)", async () => {
    // renderCollabJsonDocument separates every paragraph block with a blank
    // line — migrated one-item-per-line lists arrive blank-line-separated
    listAllViewsDeep.mockResolvedValue([{ view_id: "v1", name: "[Service] Blank" }]);
    extractDocText.mockResolvedValue(
      ["**Features**: first", "", "second", "", "third", "", "**Price**: €100"].join("\n")
    );
    const services = await getServices();
    expect(services[0].features).toEqual(["first", "second", "third"]);
    expect(services[0].price).toBe("€100");
  });

  it("stops at underscore meta lines", async () => {
    listAllViewsDeep.mockResolvedValue([{ view_id: "v1", name: "[Service] Meta" }]);
    extractDocText.mockResolvedValue(
      ["**Features**: item", "_edited 2026-01-01", "unreached"].join("\n")
    );
    const services = await getServices();
    expect(services[0].features).toEqual(["item"]);
  });

  it("stops at headings and horizontal rules after the list", async () => {
    listAllViewsDeep.mockResolvedValue([{ view_id: "v1", name: "[Service] Struct" }]);
    extractDocText.mockResolvedValue(
      ["**Features**: alpha", "", "## Details", "prose that is not a feature"].join("\n")
    );
    expect((await getServices())[0].features).toEqual(["alpha"]);

    extractDocText.mockResolvedValue(["**Features**: alpha", "---", "divider tail"].join("\n"));
    expect((await getServices())[0].features).toEqual(["alpha"]);
  });

  it("handles an empty Features line followed by list items", async () => {
    listAllViewsDeep.mockResolvedValue([{ view_id: "v1", name: "[Service] EmptyHead" }]);
    extractDocText.mockResolvedValue(
      ["**Features**: ", "alpha", "_edited 2026-01-01", "beta-never-reached"].join("\n")
    );
    const services = await getServices();
    expect(services[0].features).toEqual(["alpha"]);
  });
});
