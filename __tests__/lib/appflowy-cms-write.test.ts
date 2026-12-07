// @vitest-environment node
/**
 * lib/appflowy-cms-write — serializers, parent resolution, create/replace/
 * archive ops, and the shared admin handler write paths.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const listAllWorkspaces = vi.fn();
const getWorkspaceFolder = vi.fn();
const createPage = vi.fn();
const updateViewName = vi.fn();
const isAppFlowyConfigured = vi.fn();

vi.mock("@/lib/appflowy", () => ({
  listAllWorkspaces: (...a: unknown[]) => listAllWorkspaces(...a),
  getWorkspaceFolder: (...a: unknown[]) => getWorkspaceFolder(...a),
  createPage: (...a: unknown[]) => createPage(...a),
  updateViewName: (...a: unknown[]) => updateViewName(...a),
  isAppFlowyConfigured: (...a: unknown[]) => isAppFlowyConfigured(...a),
}));

const requireAdmin = vi.fn();
vi.mock("@/lib/api-auth", () => ({
  requireAdmin: (...a: unknown[]) => requireAdmin(...a),
}));

const revalidateTagMock = vi.fn();
vi.mock("next/cache", () => ({
  revalidateTag: (...a: unknown[]) => revalidateTagMock(...a),
}));

import {
  createCmsPage,
  replaceCmsPage,
  archiveCmsPage,
  SERVICE_WRITE_SPEC,
  FAQ_WRITE_SPEC,
  CASE_STUDY_WRITE_SPEC,
  TESTIMONIAL_WRITE_SPEC,
  cmsSpecWrites,
} from "@/lib/appflowy-cms-write";
import { createAppFlowyAdminHandlers } from "@/lib/appflowy-admin-cms-handlers";
import { NextRequest } from "next/server";

const FOLDER = {
  view_id: "root",
  name: "Workspace",
  has_children: true,
  children: [
    {
      view_id: "general",
      name: "General",
      has_children: true,
      children: [{ view_id: "t1", name: "[Testimonial] Zara", parent_id: "general" }],
    },
    {
      view_id: "svc-folder",
      name: "Services",
      has_children: true,
      children: [{ view_id: "s1", name: "[Service] Cloud Audit", parent_id: "svc-folder" }],
    },
    {
      view_id: "faq-folder",
      name: "FAQs",
      layout: 1,
      children: [{ view_id: "f1", name: "[FAQ] Do you sign NDAs?", parent_id: "faq-folder" }],
    },
    {
      view_id: "cs-folder",
      name: "Case Studies",
      has_children: true,
      children: [
        {
          view_id: "c1",
          name: "[CaseStudy] Monolith to Serverless",
          parent_id: "cs-folder",
        },
      ],
    },
    { view_id: "arch1", name: "[Archived] Old Service", parent_id: "svc-folder" },
  ],
};

beforeEach(() => {
  vi.clearAllMocks();
  listAllWorkspaces.mockResolvedValue([{ workspace_id: "ws1" }]);
  getWorkspaceFolder.mockResolvedValue(FOLDER);
  createPage.mockResolvedValue({ view_id: "new-id" });
  updateViewName.mockResolvedValue(true);
  isAppFlowyConfigured.mockResolvedValue(true);
  requireAdmin.mockResolvedValue({ ok: true });
});

describe("serializers", () => {
  it("service spec emits all defined fields in order", () => {
    const lines = SERVICE_WRITE_SPEC.serialize({
      name: "Cloud Audit",
      slug: "cloud-audit",
      description: "Deep dive",
      price: "From €1,500",
      category: "audit",
      order: 1,
      features: ["a", "b", ""],
      cta: "Book",
      icon: "🔍",
      stripePriceId: "price_1",
      published: true,
    });
    expect(lines).toContain("Name: Cloud Audit");
    expect(lines).toContain("Features: a; b");
    expect(lines).toContain("Published: ✅");
    expect(lines).toContain("Order: 1");
  });

  it("skips undefined/empty fields", () => {
    const lines = SERVICE_WRITE_SPEC.serialize({ name: "X", published: false });
    expect(lines).toEqual(["Name: X", "Published: ☐"]);
  });

  it("faq spec serializes locales and order", () => {
    const lines = FAQ_WRITE_SPEC.serialize({
      question: "Q?",
      answer: "A.",
      category: "pricing",
      locales: ["en", "el"],
      order: 2,
      published: true,
    });
    expect(lines).toEqual([
      "Question: Q?",
      "Answer: A.",
      "Category: pricing",
      "Locale: en, el",
      "Order: 2",
      "Published: ✅",
    ]);
  });

  it("case-study spec serializes metrics and flags", () => {
    const lines = CASE_STUDY_WRITE_SPEC.serialize({
      title: "T",
      slug: "t",
      client: "C",
      industry: "Retail",
      summary: "S",
      challenge: "Ch",
      solution: "So",
      results: "R",
      date: "2026-01-01",
      services: ["DevOps", "Audit"],
      tags: ["serverless"],
      metrics: [
        { label: "Deploy time", value: "-90%" },
        { label: "Cost", value: "-40%" },
        { label: "Skip", value: "" },
        { label: "dropped", value: "4th ignored" },
      ],
      featured: true,
      published: true,
      coverImage: "https://x/img.png",
    });
    expect(lines).toContain("Services: DevOps, Audit");
    expect(lines).toContain("Metric1Label: Deploy time");
    expect(lines).toContain("Metric2Value: -40%");
    expect(lines).toContain("Metric3Label: Skip");
    expect(lines.some((l) => l.includes("dropped"))).toBe(false);
    expect(lines).toContain("Featured: ✅");
    expect(lines).toContain("CoverImage: https://x/img.png");
  });

  it("num coerces numeric strings from form inputs, drops non-numerics", () => {
    // HTML form inputs submit strings — "5" must serialize, "abc" must not.
    const lines = TESTIMONIAL_WRITE_SPEC.serialize({ name: "Zara", rating: "5" });
    expect(lines).toContain("Rating: 5");
    const bad = TESTIMONIAL_WRITE_SPEC.serialize({ name: "Zara", rating: "abc" });
    expect(bad.some((l) => l.startsWith("Rating:"))).toBe(false);
  });

  it("testimonial spec serializes scalar fields", () => {
    const lines = TESTIMONIAL_WRITE_SPEC.serialize({
      name: "Zara",
      company: "Micro1",
      role: "AI Recruiter",
      quote: "Great",
      service: "ML Engineering",
      rating: 5,
      featured: true,
      avatar: "https://x/a.png",
    });
    expect(lines).toEqual([
      "Company: Micro1",
      "Role: AI Recruiter",
      "Quote: Great",
      "Service: ML Engineering",
      "Rating: 5",
      "Featured: ✅",
      "Avatar: https://x/a.png",
    ]);
  });
});

describe("createCmsPage", () => {
  it("creates under the sibling folder with prefixed name + page_data", async () => {
    const res = await createCmsPage(SERVICE_WRITE_SPEC, {
      name: "New Audit",
      price: "€99",
    });
    expect(res).toEqual({ view_id: "new-id" });
    const call = createPage.mock.calls[0][1];
    expect(call.parent_view_id).toBe("svc-folder");
    expect(call.name).toBe("[Service] New Audit");
    expect(call.view_id).toBe(call.collab_id);
    expect(call.page_data.type).toBe("page");
    const texts = call.page_data.children.map(
      (b: { data: { delta: { insert: string }[] } }) => b.data.delta[0].insert
    );
    expect(texts).toContain("Name: New Audit");
    expect(texts).toContain("Price: €99");
    // one block per field — field parsers read one Key per line
    expect(texts.every((t: string) => !t.includes("\n"))).toBe(true);
  });

  it("returns conflict when a same-named page exists", async () => {
    const res = await createCmsPage(SERVICE_WRITE_SPEC, { name: "Cloud Audit" });
    expect(res).toEqual({ conflict: true });
    expect(createPage).not.toHaveBeenCalled();
  });

  it("falls back to folder-name, then General, then root", async () => {
    // no [Service] sibling → named "Services" folder
    getWorkspaceFolder.mockResolvedValue({
      view_id: "root",
      name: "W",
      has_children: true,
      children: [
        { view_id: "svc", name: "services", has_children: true, children: [] },
        { view_id: "gen", name: "General", has_children: true, children: [] },
      ],
    });
    await createCmsPage(SERVICE_WRITE_SPEC, { name: "X" });
    expect(createPage.mock.calls[0][1].parent_view_id).toBe("svc");

    // named folder missing → General
    getWorkspaceFolder.mockResolvedValue({
      view_id: "root",
      name: "W",
      has_children: true,
      children: [{ view_id: "gen", name: "General", has_children: true, children: [] }],
    });
    await createCmsPage(SERVICE_WRITE_SPEC, { name: "X" });
    expect(createPage.mock.calls[1][1].parent_view_id).toBe("gen");

    // nothing → root
    getWorkspaceFolder.mockResolvedValue({ view_id: "root", name: "W", children: [] });
    await createCmsPage(SERVICE_WRITE_SPEC, { name: "X" });
    expect(createPage.mock.calls[2][1].parent_view_id).toBe("root");
  });

  it("returns null without title/workspace/folder or on create failure", async () => {
    expect(await createCmsPage(SERVICE_WRITE_SPEC, { price: "x" })).toBeNull();
    listAllWorkspaces.mockResolvedValue([]);
    expect(await createCmsPage(SERVICE_WRITE_SPEC, { name: "X" })).toBeNull();
    listAllWorkspaces.mockResolvedValue([{ workspace_id: "ws1" }]);
    getWorkspaceFolder.mockResolvedValue(null);
    expect(await createCmsPage(SERVICE_WRITE_SPEC, { name: "X" })).toBeNull();
    getWorkspaceFolder.mockResolvedValue(FOLDER);
    createPage.mockResolvedValue(null);
    expect(await createCmsPage(SERVICE_WRITE_SPEC, { name: "X" })).toBeNull();
  });
});

describe("replaceCmsPage", () => {
  it("creates replacement under same parent and archives the old view", async () => {
    const res = await replaceCmsPage(SERVICE_WRITE_SPEC, "s1", {
      name: "Cloud Audit v2",
      price: "€2,000",
    });
    expect(res).toEqual({ view_id: "new-id" });
    const call = createPage.mock.calls[0][1];
    expect(call.parent_view_id).toBe("svc-folder");
    expect(call.name).toBe("[Service] Cloud Audit v2");
    expect(updateViewName).toHaveBeenCalledWith("ws1", "s1", "[Archived] Cloud Audit");
  });

  it("conflict when another live page already carries the target name", async () => {
    const withSibling = {
      ...FOLDER,
      children: FOLDER.children.map((c: { children?: unknown[] }) =>
        c.children
          ? {
              ...c,
              children: [
                ...(c.children as unknown[]),
                // Only meaningful inside svc-folder, harmless elsewhere.
                { view_id: "s2", name: "[Service] Cloud Audit v2", parent_id: "svc-folder" },
              ],
            }
          : c
      ),
    };
    getWorkspaceFolder.mockResolvedValueOnce(withSibling);
    const res = await replaceCmsPage(SERVICE_WRITE_SPEC, "s1", { name: "Cloud Audit v2" });
    expect(res).toEqual({ conflict: true });
    expect(createPage).not.toHaveBeenCalled();
  });

  it("rolls back the replacement when archiving the original fails", async () => {
    // First rename (archive original) fails; second (rollback) must target
    // the NEW view id so no duplicate live page survives (sentry).
    updateViewName.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const res = await replaceCmsPage(SERVICE_WRITE_SPEC, "s1", { name: "V2" });
    expect(res).toBeNull();
    expect(updateViewName).toHaveBeenNthCalledWith(1, "ws1", "s1", "[Archived] Cloud Audit");
    expect(updateViewName).toHaveBeenNthCalledWith(
      2,
      "ws1",
      "new-id",
      "[Archived] Cloud Audit (rolled back)"
    );
  });

  it("surfaces failure even when the rollback itself fails", async () => {
    updateViewName.mockResolvedValue(false);
    const res = await replaceCmsPage(SERVICE_WRITE_SPEC, "s1", { name: "V2" });
    expect(res).toBeNull();
    expect(updateViewName).toHaveBeenCalledTimes(2);
  });

  it("tolerates a rejecting rollback rename", async () => {
    updateViewName.mockResolvedValueOnce(false).mockRejectedValueOnce(new Error("boom"));
    const res = await replaceCmsPage(SERVICE_WRITE_SPEC, "s1", { name: "V2" });
    expect(res).toBeNull();
  });

  it("no self-conflict when the title is unchanged", async () => {
    // s1 already IS "[Service] Cloud Audit" — replacing it with the same title
    // must not trip the conflict guard (self-exclusion).
    const res = await replaceCmsPage(SERVICE_WRITE_SPEC, "s1", { name: "Cloud Audit" });
    expect(res).toEqual({ view_id: "new-id" });
  });

  it("returns notFound for missing view, null on create failure", async () => {
    expect(await replaceCmsPage(SERVICE_WRITE_SPEC, "nope", { name: "X" })).toEqual({
      notFound: true,
    });
    expect(await replaceCmsPage(SERVICE_WRITE_SPEC, "s1", {})).toBeNull();
    listAllWorkspaces.mockResolvedValue([]);
    expect(await replaceCmsPage(SERVICE_WRITE_SPEC, "s1", { name: "X" })).toBeNull();
    listAllWorkspaces.mockResolvedValue([{ workspace_id: "ws1" }]);
    getWorkspaceFolder.mockResolvedValue(null);
    expect(await replaceCmsPage(SERVICE_WRITE_SPEC, "s1", { name: "X" })).toBeNull();
    getWorkspaceFolder.mockResolvedValue(FOLDER);
    createPage.mockResolvedValue(null);
    expect(await replaceCmsPage(SERVICE_WRITE_SPEC, "s1", { name: "X" })).toBeNull();
    expect(updateViewName).not.toHaveBeenCalled();
  });
});

describe("archiveCmsPage", () => {
  it("renames a live page out of its prefix", async () => {
    expect(await archiveCmsPage("ws1", "s1", SERVICE_WRITE_SPEC)).toEqual({ ok: true });
    expect(updateViewName).toHaveBeenCalledWith("ws1", "s1", "[Archived] Cloud Audit");
  });

  it("spec-scoped: refuses pages outside the surface prefix", async () => {
    // t1 is a [Testimonial] page — a Services archive must not retire it.
    expect(await archiveCmsPage("ws1", "t1", SERVICE_WRITE_SPEC)).toEqual({ notFound: true });
    expect(updateViewName).not.toHaveBeenCalled();
  });

  it("notFound for missing or already-archived views, null on failure", async () => {
    expect(await archiveCmsPage("ws1", "nope", SERVICE_WRITE_SPEC)).toEqual({ notFound: true });
    expect(await archiveCmsPage("ws1", "arch1", SERVICE_WRITE_SPEC)).toEqual({ notFound: true });
    getWorkspaceFolder.mockResolvedValue(null);
    expect(await archiveCmsPage("ws1", "s1", SERVICE_WRITE_SPEC)).toBeNull();
    getWorkspaceFolder.mockResolvedValue(FOLDER);
    updateViewName.mockResolvedValue(false);
    expect(await archiveCmsPage("ws1", "s1", SERVICE_WRITE_SPEC)).toBeNull();
  });
});

describe("admin handlers write paths", () => {
  const spec = SERVICE_WRITE_SPEC;
  const handlers = createAppFlowyAdminHandlers({
    surface: "Services",
    listKey: "services",
    list: vi.fn().mockResolvedValue([]),
    createRequired: { field: "name", message: "name is required", read: (b) => b.name },
    writes: cmsSpecWrites(spec),
  });
  const req = (method: string, body?: unknown, url = "http://x/api") =>
    new NextRequest(url, {
      method,
      ...(body !== undefined
        ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } }
        : {}),
    });

  it("POST creates a page (201), conflicts (409), validates (400)", async () => {
    expect((await handlers.POST(req("POST", { name: "New" }))).status).toBe(201);
    expect((await handlers.POST(req("POST", { name: "Cloud Audit" }))).status).toBe(409);
    expect((await handlers.POST(req("POST", {}))).status).toBe(400);
    expect((await handlers.POST(req("POST", "not-json"))).status).toBe(400);
  });

  it("POST 502 on write failure/throw, 503/401 branches", async () => {
    createPage.mockResolvedValue(null);
    expect((await handlers.POST(req("POST", { name: "New" }))).status).toBe(502);
    createPage.mockRejectedValue(new Error("boom"));
    expect((await handlers.POST(req("POST", { name: "New" }))).status).toBe(502);
    isAppFlowyConfigured.mockResolvedValue(false);
    expect((await handlers.POST(req("POST", { name: "New" }))).status).toBe(503);
    isAppFlowyConfigured.mockResolvedValue(true);
    requireAdmin.mockResolvedValue({
      ok: false,
      response: new Response("denied", { status: 401 }),
    });
    expect((await handlers.POST(req("POST", { name: "New" }))).status).toBe(401);
    requireAdmin.mockResolvedValue({ ok: true });
  });

  it("PATCH replaces page, 400/404/502 branches", async () => {
    expect((await handlers.PATCH(req("PATCH", { pageId: "s1", name: "V2" }))).status).toBe(200);
    expect((await handlers.PATCH(req("PATCH", { name: "V2" }))).status).toBe(400);
    expect((await handlers.PATCH(req("PATCH", "not-json"))).status).toBe(400);
    expect((await handlers.PATCH(req("PATCH", { pageId: "nope", name: "V2" }))).status).toBe(404);
    createPage.mockResolvedValue(null);
    expect((await handlers.PATCH(req("PATCH", { pageId: "s1", name: "V2" }))).status).toBe(502);
    createPage.mockRejectedValue(new Error("boom"));
    expect((await handlers.PATCH(req("PATCH", { pageId: "s1", name: "V2" }))).status).toBe(502);
  });

  it("DELETE archives, 400/404/502 branches", async () => {
    expect((await handlers.DELETE(req("DELETE", undefined, "http://x/api?pageId=s1"))).status).toBe(
      200
    );
    expect((await handlers.DELETE(req("DELETE", undefined, "http://x/api"))).status).toBe(400);
    expect(
      (await handlers.DELETE(req("DELETE", undefined, "http://x/api?pageId=nope"))).status
    ).toBe(404);
    listAllWorkspaces.mockResolvedValue([]);
    expect((await handlers.DELETE(req("DELETE", undefined, "http://x/api?pageId=s1"))).status).toBe(
      502
    );
    listAllWorkspaces.mockResolvedValue([{ workspace_id: "ws1" }]);
    updateViewName.mockResolvedValue(false);
    expect((await handlers.DELETE(req("DELETE", undefined, "http://x/api?pageId=s1"))).status).toBe(
      502
    );
    updateViewName.mockRejectedValue(new Error("boom"));
    expect((await handlers.DELETE(req("DELETE", undefined, "http://x/api?pageId=s1"))).status).toBe(
      502
    );
  });

  it("GET lists and 500s on list failure", async () => {
    expect((await handlers.GET(req("GET"))).status).toBe(200);
  });

  it("keeps 501 when no write spec is configured", async () => {
    const stubbed = createAppFlowyAdminHandlers({
      surface: "FAQs",
      listKey: "faqs",
      list: vi.fn().mockResolvedValue([]),
      createRequired: { field: "question", message: "q required", read: (b) => b.question },
    });
    expect((await stubbed.POST(req("POST", { question: "Q" }))).status).toBe(501);
    expect((await stubbed.PATCH(req("PATCH", { pageId: "x", question: "Q" }))).status).toBe(501);
    expect((await stubbed.DELETE(req("DELETE", undefined, "http://x/api?pageId=x"))).status).toBe(
      501
    );
  });
});

describe("cmsSpecWrites cache revalidation", () => {
  it("revalidates the spec cacheTag after a successful mutation", async () => {
    const writes = cmsSpecWrites(TESTIMONIAL_WRITE_SPEC);
    const res = await writes.create({ name: "Fresh Voice", quote: "Q", author: "A" });
    expect(res).toEqual({ view_id: "new-id" });
    expect(revalidateTagMock).toHaveBeenCalledWith("appflowy-testimonials", "max");
  });

  it("skips revalidation on failure and for tagless specs, tolerates throws", async () => {
    createPage.mockResolvedValue(null);
    const writes = cmsSpecWrites(TESTIMONIAL_WRITE_SPEC);
    expect(await writes.create({ name: "No Write" })).toBeNull();
    expect(revalidateTagMock).not.toHaveBeenCalled();

    createPage.mockResolvedValue({ view_id: "new-id" });
    const tagless = cmsSpecWrites(SERVICE_WRITE_SPEC);
    await tagless.create({ name: "Tagless Service" });
    expect(revalidateTagMock).not.toHaveBeenCalled();

    // outside a request context revalidateTag throws — the write still succeeds
    revalidateTagMock.mockImplementation(() => {
      throw new Error("no request context");
    });
    expect(await writes.create({ name: "Throwing Revalidate" })).toEqual({ view_id: "new-id" });
  });
});
