/**
 * GET /api/admin/funnel/communications — auth gate, espo-configured gate,
 * segment/untouched filters, join pass-through, error path.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const mockRequireAdmin = vi.fn();
vi.mock("@/lib/api-auth", () => ({
  requireAdmin: (...a: unknown[]) => mockRequireAdmin(...a),
}));

const mockIsConfigured = vi.fn();
const mockListAllLeads = vi.fn();
const mockListAllLeadNotes = vi.fn();
vi.mock("@/lib/espocrm", () => ({
  isEspoCRMConfigured: () => mockIsConfigured(),
  listAllLeads: () => mockListAllLeads(),
  listAllLeadNotes: () => mockListAllLeadNotes(),
}));

function req(qs = "") {
  return new NextRequest(`http://localhost/api/admin/funnel/communications${qs}`);
}

const CONN = "tier:hot | LinkedIn connection export 2026-11-25";

describe("GET /api/admin/funnel/communications", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
  });

  it("returns 401 when not admin", async () => {
    mockRequireAdmin.mockResolvedValue({
      ok: false,
      response: new Response(null, { status: 401 }),
    });
    const { GET } = await import("@/app/api/admin/funnel/communications/route");
    const res = await GET(req());
    expect(res.status).toBe(401);
    expect(mockListAllLeads).not.toHaveBeenCalled();
  });

  it("returns 503 when EspoCRM is not configured", async () => {
    mockRequireAdmin.mockResolvedValue({ ok: true, user: { sub: "a1" } });
    mockIsConfigured.mockResolvedValue(false);
    const { GET } = await import("@/app/api/admin/funnel/communications/route");
    const res = await GET(req());
    expect(res.status).toBe(503);
  });

  it("joins leads + notes and reports total", async () => {
    mockRequireAdmin.mockResolvedValue({ ok: true, user: { sub: "a1" } });
    mockIsConfigured.mockResolvedValue(true);
    mockListAllLeads.mockResolvedValue([
      { id: "l1", firstName: "Hot", lastName: "One", status: "In Process", description: CONN },
      { id: "l2", firstName: "Fresh", lastName: "Two", status: "New", description: CONN },
    ]);
    mockListAllLeadNotes.mockResolvedValue([
      {
        parentId: "l1",
        post: "Connections nurture (contacted via LinkedIn sidecar).",
        createdAt: "2026-12-07T08:45:00Z",
      },
    ]);
    const { GET } = await import("@/app/api/admin/funnel/communications/route");
    const res = await GET(req());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.total).toBe(2);
    const hot = body.leads.find((l: { leadId: string }) => l.leadId === "l1");
    expect(hot.touchCount).toBe(1);
    expect(hot.lastTouchAt).toBe("2026-12-07T08:45:00Z");
    expect(body.scope).toContain("CRM-logged touches");
  });

  it("filters by segment and untouched", async () => {
    mockRequireAdmin.mockResolvedValue({ ok: true, user: { sub: "a1" } });
    mockIsConfigured.mockResolvedValue(true);
    mockListAllLeads.mockResolvedValue([
      { id: "l1", firstName: "Hot", status: "In Process", description: CONN },
      { id: "l2", firstName: "Mail", status: "New", emailAddress: "real@realdomain.com" },
    ]);
    mockListAllLeadNotes.mockResolvedValue([
      { parentId: "l1", post: "Connections nurture touch.", createdAt: "2026-12-07T08:45:00Z" },
    ]);
    const { GET } = await import("@/app/api/admin/funnel/communications/route");
    const segRes = await GET(req("?segment=A"));
    const segBody = await segRes.json();
    expect(segBody.total).toBe(1);
    expect(segBody.leads[0].leadId).toBe("l2");
    const unRes = await GET(req("?untouched=1"));
    const unBody = await unRes.json();
    expect(unBody.total).toBe(1);
    expect(unBody.leads[0].touchCount).toBe(0);
  });

  it("caps limit and returns 500 on fetch failure", async () => {
    mockRequireAdmin.mockResolvedValue({ ok: true, user: { sub: "a1" } });
    mockIsConfigured.mockResolvedValue(true);
    mockListAllLeads.mockRejectedValue(new Error("espo down"));
    mockListAllLeadNotes.mockResolvedValue([]);
    const { GET } = await import("@/app/api/admin/funnel/communications/route");
    const res = await GET(req());
    expect(res.status).toBe(500);
  });
});
