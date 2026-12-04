import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import type { ClientPortal } from "@/app/api/admin/client-portals/route";
import { resetJsonConfigMemory, writeJsonConfig } from "@/lib/app-config-json";

vi.mock("@/lib/api-auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api-auth")>();
  const { NextResponse } = await import("next/server");
  const adminUser = {
    sub: "test-admin-sub",
    email: "admin@cloudless.gr",
    groups: ["admin"],
    email_verified: true,
  };
  const plainUser = {
    sub: "test-user-sub",
    email: "user@cloudless.gr",
    groups: [] as string[],
    email_verified: true,
  };

  function userFromRequest(request: { headers: { get: (k: string) => string | null } }) {
    const h = request.headers.get("authorization") ?? "";
    const token = h.startsWith("Bearer ") ? h.slice(7) : "";
    if (token === "test-admin-session") return adminUser;
    if (token === "test-user-session") return plainUser;
    // Allow email-bearing opaque tokens used by user-route tests: "user-session:<email>"
    if (token.startsWith("user-session:")) {
      const email = token.slice("user-session:".length) || "user@cloudless.gr";
      return { ...plainUser, email, sub: `user-${email}` };
    }
    if (token.startsWith("admin-session:")) {
      const email = token.slice("admin-session:".length) || "admin@cloudless.gr";
      return { ...adminUser, email, sub: `admin-${email}` };
    }
    return null;
  }

  return {
    ...actual,
    requireAuth: async (request: Parameters<typeof actual.requireAuth>[0]) => {
      const user = userFromRequest(request);
      if (user) return { ok: true as const, user };
      return actual.requireAuth(request);
    },
    requireAdmin: async (request: Parameters<typeof actual.requireAdmin>[0]) => {
      const user = userFromRequest(request);
      if (!user) return actual.requireAdmin(request);
      if (!user.groups.includes("admin")) {
        return {
          ok: false as const,
          response: NextResponse.json({ error: "Admin access required" }, { status: 403 }),
        };
      }
      return { ok: true as const, user };
    },
    requireVerifiedAuth: async (request: Parameters<typeof actual.requireVerifiedAuth>[0]) => {
      const user = userFromRequest(request);
      if (user) return { ok: true as const, user };
      return actual.requireVerifiedAuth(request);
    },
  };
});
const CLIENT_PORTALS_URL = "http://localhost/api/admin/client-portals";
const PORTALS_CONFIG_KEY = "CLIENT_PORTALS_JSON";
const TEST_NAME = "Themis";
const ACTION_UPDATE_STEP = "update-step";

vi.mock("jose", async () => {
  const actual = await vi.importActual<typeof import("jose")>("jose");
  return {
    ...actual,
    jwtVerify: async (jwt: string) => {
      const parts = jwt.split(".");
      if (parts.length !== 3) throw new Error("Invalid JWT");
      const payload = JSON.parse(Buffer.from(parts[1], "base64").toString("utf-8"));
      return { payload, protectedHeader: { alg: "RS256" } };
    },
  };
});

// ---------------------------------------------------------------------------
// JWT helpers
// ---------------------------------------------------------------------------
function makeAdminToken(): string {
  return "test-admin-session";
}

function adminReq(url: string, init?: { method?: string; body?: string }): NextRequest {
  const headers = new Headers({ Authorization: `Bearer ${makeAdminToken()}` });
  if (init?.body) headers.set("Content-Type", "application/json");
  return new NextRequest(url, { method: init?.method, body: init?.body, headers });
}

const STEP_ID = "step-uuid-1111-2222-3333-4444444444";
const COMMENT_ID = "cmt-uuid-aaaa-bbbb-cccc-dddddddddddd";

const MOCK_PORTAL: ClientPortal = {
  token: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
  label: "Acme Corp — 2026",
  clientEmail: "acme@example.com",
  clientName: "Jane Doe",
  createdAt: new Date().toISOString(),
  steps: [
    {
      id: STEP_ID,
      name: "Free Audit",
      status: "pending",
      comments: [
        {
          id: COMMENT_ID,
          author: "Cloudless Team",
          text: "Audit scheduled.",
          createdAt: new Date().toISOString(),
        },
      ],
    },
    { id: "step-2", name: "Implementation", status: "pending", comments: [] },
  ],
};

const EXPIRED_PORTAL: ClientPortal = {
  ...MOCK_PORTAL,
  token: "eeeeeeee-ffff-0000-1111-222222222222",
  label: "Defunct Corp",
  clientEmail: "old@example.com",
  expiresAt: "2020-01-01T00:00:00Z",
};

// ---------------------------------------------------------------------------
// Tests — GET
// ---------------------------------------------------------------------------
describe("GET /api/admin/client-portals", () => {
  beforeEach(async () => {
    resetJsonConfigMemory();
    await writeJsonConfig(PORTALS_CONFIG_KEY, [MOCK_PORTAL]);
  });

  it("returns 401 without token", async () => {
    const { GET } = await import("@/app/api/admin/client-portals/route");
    const res = await GET(new NextRequest(CLIENT_PORTALS_URL));
    expect(res.status).toBe(401);
  });

  it("returns portal list for admin", async () => {
    const { GET } = await import("@/app/api/admin/client-portals/route");
    const res = await GET(adminReq(CLIENT_PORTALS_URL));
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(Array.isArray(data.portals)).toBe(true);
    expect(data.portals[0]).toMatchObject({
      label: "Acme Corp — 2026",
      clientEmail: "acme@example.com",
    });
  });

  it("returns empty array when nothing is stored", async () => {
    resetJsonConfigMemory();
    const { GET } = await import("@/app/api/admin/client-portals/route");
    const res = await GET(adminReq(CLIENT_PORTALS_URL));
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.portals).toEqual([]);
  });

  it("annotates each portal with its expired flag", async () => {
    await writeJsonConfig(PORTALS_CONFIG_KEY, [MOCK_PORTAL, EXPIRED_PORTAL]);
    const { GET } = await import("@/app/api/admin/client-portals/route");
    const res = await GET(adminReq(CLIENT_PORTALS_URL));
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.portals.map((p: { expired: boolean }) => p.expired)).toEqual([false, true]);
  });
});

// ---------------------------------------------------------------------------
// Tests — POST (create)
// ---------------------------------------------------------------------------
describe("POST /api/admin/client-portals", () => {
  beforeEach(() => {
    resetJsonConfigMemory();
  });

  it("returns 400 when clientEmail is missing", async () => {
    const { POST } = await import("@/app/api/admin/client-portals/route");
    const res = await POST(
      adminReq(CLIENT_PORTALS_URL, {
        method: "POST",
        body: JSON.stringify({ label: "Test" }),
      })
    );
    expect(res.status).toBe(400);
  });

  it("returns 400 when label is missing", async () => {
    const { POST } = await import("@/app/api/admin/client-portals/route");
    const res = await POST(
      adminReq(CLIENT_PORTALS_URL, {
        method: "POST",
        body: JSON.stringify({ clientEmail: "test@example.com" }),
      })
    );
    expect(res.status).toBe(400);
  });

  it("creates a portal and returns it with a token", async () => {
    const { POST } = await import("@/app/api/admin/client-portals/route");
    const res = await POST(
      adminReq(CLIENT_PORTALS_URL, {
        method: "POST",
        body: JSON.stringify({
          label: "Beta Corp",
          clientEmail: "beta@example.com",
          clientName: "John Beta",
        }),
      })
    );
    expect(res.status).toBe(201);
    const data = await res.json();
    expect(data.portal).toMatchObject({
      label: "Beta Corp",
      clientEmail: "beta@example.com",
      clientName: "John Beta",
    });
    expect(typeof data.portal.token).toBe("string");
    expect(data.portal.token.length).toBeGreaterThan(10);
  });

  it("returns 502 (not an opaque 500) when the config write fails", async () => {
    const appConfig = await import("@/lib/app-config-json");
    vi.spyOn(appConfig, "writeJsonConfig").mockRejectedValueOnce(new Error("store down"));
    const { POST } = await import("@/app/api/admin/client-portals/route");
    const res = await POST(
      adminReq(CLIENT_PORTALS_URL, {
        method: "POST",
        body: JSON.stringify({ label: "Big Corp", clientEmail: "big@example.com" }),
      })
    );
    expect(res.status).toBe(502);
  });
});

// ---------------------------------------------------------------------------
// Tests — POST creates portal with default steps
// ---------------------------------------------------------------------------
it("created portal includes default steps", async () => {
  resetJsonConfigMemory();
  const { POST } = await import("@/app/api/admin/client-portals/route");
  const res = await POST(
    adminReq(CLIENT_PORTALS_URL, {
      method: "POST",
      body: JSON.stringify({ label: "Steps Corp", clientEmail: "steps@example.com" }),
    })
  );
  expect(res.status).toBe(201);
  const data = await res.json();
  expect(Array.isArray(data.portal.steps)).toBe(true);
  expect(data.portal.steps.length).toBeGreaterThan(0);
  expect(data.portal.steps[0]).toMatchObject({ name: "Free Audit", status: "pending" });
});

// ---------------------------------------------------------------------------
// Tests — PATCH (step management)
// ---------------------------------------------------------------------------
describe("PATCH /api/admin/client-portals", () => {
  beforeEach(async () => {
    resetJsonConfigMemory();
    await writeJsonConfig(PORTALS_CONFIG_KEY, [MOCK_PORTAL]);
  });

  it("returns 400 when token is missing", async () => {
    const { PATCH } = await import("@/app/api/admin/client-portals/route");
    const res = await PATCH(
      adminReq(CLIENT_PORTALS_URL, {
        method: "PATCH",
        body: JSON.stringify({ action: ACTION_UPDATE_STEP, stepId: STEP_ID, status: "completed" }),
      })
    );
    expect(res.status).toBe(400);
  });

  it("updates step status to completed", async () => {
    const { PATCH } = await import("@/app/api/admin/client-portals/route");
    const res = await PATCH(
      adminReq(CLIENT_PORTALS_URL, {
        method: "PATCH",
        body: JSON.stringify({
          token: MOCK_PORTAL.token,
          action: ACTION_UPDATE_STEP,
          stepId: STEP_ID,
          status: "completed",
        }),
      })
    );
    expect(res.status).toBe(200);
    const data = await res.json();
    const step = data.portal.steps.find((s: { id: string }) => s.id === STEP_ID);
    expect(step.status).toBe("completed");
    expect(step.completedAt).toBeDefined();
  });

  it("adds a comment to a step", async () => {
    const { PATCH } = await import("@/app/api/admin/client-portals/route");
    const res = await PATCH(
      adminReq(CLIENT_PORTALS_URL, {
        method: "PATCH",
        body: JSON.stringify({
          token: MOCK_PORTAL.token,
          action: "add-comment",
          stepId: STEP_ID,
          author: TEST_NAME,
          text: "Work started on this step.",
        }),
      })
    );
    expect(res.status).toBe(200);
    const data = await res.json();
    const step = data.portal.steps.find((s: { id: string }) => s.id === STEP_ID);
    expect(step.comments).toHaveLength(2);
    expect(step.comments[1]).toMatchObject({
      author: TEST_NAME,
      text: "Work started on this step.",
    });
  });

  it("returns 400 for add-comment with empty text", async () => {
    const { PATCH } = await import("@/app/api/admin/client-portals/route");
    const res = await PATCH(
      adminReq(CLIENT_PORTALS_URL, {
        method: "PATCH",
        body: JSON.stringify({
          token: MOCK_PORTAL.token,
          action: "add-comment",
          stepId: STEP_ID,
          author: TEST_NAME,
          text: "  ",
        }),
      })
    );
    expect(res.status).toBe(400);
  });

  it("deletes a comment from a step", async () => {
    const { PATCH } = await import("@/app/api/admin/client-portals/route");
    const res = await PATCH(
      adminReq(CLIENT_PORTALS_URL, {
        method: "PATCH",
        body: JSON.stringify({
          token: MOCK_PORTAL.token,
          action: "delete-comment",
          stepId: STEP_ID,
          commentId: COMMENT_ID,
        }),
      })
    );
    expect(res.status).toBe(200);
    const data = await res.json();
    const step = data.portal.steps.find((s: { id: string }) => s.id === STEP_ID);
    expect(step.comments).toHaveLength(0);
  });

  it("adds a new custom step", async () => {
    const { PATCH } = await import("@/app/api/admin/client-portals/route");
    const res = await PATCH(
      adminReq(CLIENT_PORTALS_URL, {
        method: "PATCH",
        body: JSON.stringify({
          token: MOCK_PORTAL.token,
          action: "add-step",
          name: "Custom Review",
        }),
      })
    );
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.portal.steps).toHaveLength(3);
    expect(data.portal.steps[2]).toMatchObject({ name: "Custom Review", status: "pending" });
  });

  it("deletes a step", async () => {
    const { PATCH } = await import("@/app/api/admin/client-portals/route");
    const res = await PATCH(
      adminReq(CLIENT_PORTALS_URL, {
        method: "PATCH",
        body: JSON.stringify({
          token: MOCK_PORTAL.token,
          action: "delete-step",
          stepId: STEP_ID,
        }),
      })
    );
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.portal.steps).toHaveLength(1);
    expect(data.portal.steps[0].id).toBe("step-2");
  });

  it("re-setting a step to non-completed clears completedAt", async () => {
    const { PATCH } = await import("@/app/api/admin/client-portals/route");
    await PATCH(
      adminReq(CLIENT_PORTALS_URL, {
        method: "PATCH",
        body: JSON.stringify({
          token: MOCK_PORTAL.token,
          action: ACTION_UPDATE_STEP,
          stepId: STEP_ID,
          status: "completed",
        }),
      })
    );
    const res = await PATCH(
      adminReq(CLIENT_PORTALS_URL, {
        method: "PATCH",
        body: JSON.stringify({
          token: MOCK_PORTAL.token,
          action: ACTION_UPDATE_STEP,
          stepId: STEP_ID,
          status: "in-progress",
        }),
      })
    );
    expect(res.status).toBe(200);
    const data = await res.json();
    const step = data.portal.steps.find((s: { id: string }) => s.id === STEP_ID);
    expect(step.status).toBe("in-progress");
    expect(step.completedAt).toBeUndefined();
  });

  it("re-setting a payment link to non-paid clears paidAt", async () => {
    const { PATCH } = await import("@/app/api/admin/client-portals/route");
    const add = await PATCH(
      adminReq(CLIENT_PORTALS_URL, {
        method: "PATCH",
        body: JSON.stringify({
          token: MOCK_PORTAL.token,
          action: "add-payment-link",
          label: "Invoice 1",
          url: "https://pay.example/i1",
          amountCents: 5000,
          currency: "EUR",
        }),
      })
    );
    const added = await add.json();
    const linkId = added.portal.paymentLinks[0].id;
    const paid = await PATCH(
      adminReq(CLIENT_PORTALS_URL, {
        method: "PATCH",
        body: JSON.stringify({
          token: MOCK_PORTAL.token,
          action: "update-payment-link",
          paymentLinkId: linkId,
          status: "paid",
        }),
      })
    );
    expect((await paid.json()).portal.paymentLinks[0].paidAt).toBeDefined();
    const res = await PATCH(
      adminReq(CLIENT_PORTALS_URL, {
        method: "PATCH",
        body: JSON.stringify({
          token: MOCK_PORTAL.token,
          action: "update-payment-link",
          paymentLinkId: linkId,
          status: "pending",
        }),
      })
    );
    expect(res.status).toBe(200);
    const link = (await res.json()).portal.paymentLinks[0];
    expect(link.status).toBe("pending");
    expect(link.paidAt).toBeUndefined();
  });

  it("returns 404 for unknown portal token", async () => {
    const { PATCH } = await import("@/app/api/admin/client-portals/route");
    const res = await PATCH(
      adminReq(CLIENT_PORTALS_URL, {
        method: "PATCH",
        body: JSON.stringify({
          token: "nonexistent-token-that-does-not-exist",
          action: ACTION_UPDATE_STEP,
          stepId: STEP_ID,
          status: "completed",
        }),
      })
    );
    expect(res.status).toBe(404);
  });
});

// ---------------------------------------------------------------------------
// Tests — DELETE (revoke)
// ---------------------------------------------------------------------------
describe("DELETE /api/admin/client-portals", () => {
  beforeEach(async () => {
    resetJsonConfigMemory();
    await writeJsonConfig(PORTALS_CONFIG_KEY, [MOCK_PORTAL]);
  });

  it("returns 400 when token is missing", async () => {
    const { DELETE } = await import("@/app/api/admin/client-portals/route");
    const res = await DELETE(
      adminReq(CLIENT_PORTALS_URL, {
        method: "DELETE",
        body: JSON.stringify({}),
      })
    );
    expect(res.status).toBe(400);
  });

  it("revokes a portal and returns ok", async () => {
    const { DELETE } = await import("@/app/api/admin/client-portals/route");
    const res = await DELETE(
      adminReq(CLIENT_PORTALS_URL, {
        method: "DELETE",
        body: JSON.stringify({ token: MOCK_PORTAL.token }),
      })
    );
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.ok).toBe(true);
  });

  it("pruneExpired removes only dead portals and reports the count", async () => {
    await writeJsonConfig(PORTALS_CONFIG_KEY, [MOCK_PORTAL, EXPIRED_PORTAL]);
    const { DELETE } = await import("@/app/api/admin/client-portals/route");
    const res = await DELETE(
      adminReq(CLIENT_PORTALS_URL, {
        method: "DELETE",
        body: JSON.stringify({ pruneExpired: true }),
      })
    );
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data).toEqual({ ok: true, removed: 1 });

    const { readJsonConfig } = await import("@/lib/app-config-json");
    const remaining = await readJsonConfig<ClientPortal[]>(PORTALS_CONFIG_KEY, []);
    expect(remaining.map((p) => p.token)).toEqual([MOCK_PORTAL.token]);
  });

  it("pruneExpired with nothing to remove reports zero", async () => {
    const { DELETE } = await import("@/app/api/admin/client-portals/route");
    const res = await DELETE(
      adminReq(CLIENT_PORTALS_URL, {
        method: "DELETE",
        body: JSON.stringify({ pruneExpired: true }),
      })
    );
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.removed).toBe(0);
  });

  it("pruneExpired returns 502 when the config write fails", async () => {
    const appConfig = await import("@/lib/app-config-json");
    vi.spyOn(appConfig, "writeJsonConfig").mockRejectedValueOnce(new Error("store down"));
    const { DELETE } = await import("@/app/api/admin/client-portals/route");
    const res = await DELETE(
      adminReq(CLIENT_PORTALS_URL, {
        method: "DELETE",
        body: JSON.stringify({ pruneExpired: true }),
      })
    );
    expect(res.status).toBe(502);
  });
});
