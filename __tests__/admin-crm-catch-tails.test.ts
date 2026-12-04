import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { IntegrationNotConfiguredError } from "@/lib/integrations";

const requireAdminMock = vi.fn();
const isConfiguredMock = vi.fn();
const listCompaniesMock = vi.fn();
const listContactsMock = vi.fn();
const listDealsMock = vi.fn();
const listOwnersMock = vi.fn();
const listTicketsMock = vi.fn();

vi.mock("@/lib/api-auth", () => ({ requireAdmin: requireAdminMock }));
vi.mock("@/lib/integrations", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@/lib/integrations")>();
  return { ...mod, isConfiguredAsync: vi.fn(async () => true) };
});
const getContact360Mock = vi.fn();
vi.mock("@/lib/crm-contact-360", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@/lib/crm-contact-360")>();
  return { ...mod, getContact360: getContact360Mock };
});
const deleteContactMock = vi.fn();
vi.mock("@/lib/espocrm", () => ({
  isEspoCRMConfigured: isConfiguredMock,
  listCompanies: listCompaniesMock,
  listAllContacts: listContactsMock,
  listDeals: listDealsMock,
  listOwners: listOwnersMock,
  listTickets: listTicketsMock,
  deleteContact: deleteContactMock,
}));

function req(path: string): NextRequest {
  return new NextRequest(`http://localhost:4500${path}`, { method: "GET" });
}

describe("admin crm routes — error mapping tails", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    requireAdminMock.mockReturnValue({ ok: true, user: { sub: "admin" } });
    isConfiguredMock.mockResolvedValue(true);
  });

  const cases = [
    {
      name: "companies",
      path: "/api/admin/crm/companies",
      load: () => import("@/app/api/admin/crm/companies/route"),
      list: () => listCompaniesMock,
      errorText: "Failed to fetch companies.",
    },
    {
      name: "contacts",
      path: "/api/admin/crm/contacts",
      load: () => import("@/app/api/admin/crm/contacts/route"),
      list: () => listContactsMock,
      errorText: "Failed to fetch contacts.",
    },
    {
      name: "deals",
      path: "/api/admin/crm/deals",
      load: () => import("@/app/api/admin/crm/deals/route"),
      list: () => listDealsMock,
      errorText: "Failed to fetch deals.",
    },
    {
      name: "owners",
      path: "/api/admin/crm/owners",
      load: () => import("@/app/api/admin/crm/owners/route"),
      list: () => listOwnersMock,
      errorText: "Failed to fetch owners.",
    },
    {
      name: "tickets",
      path: "/api/admin/crm/tickets",
      load: () => import("@/app/api/admin/crm/tickets/route"),
      list: () => listTicketsMock,
      errorText: "Failed to fetch tickets.",
    },
  ];

  for (const c of cases) {
    it(`${c.name}: IntegrationNotConfiguredError maps via mapIntegrationError`, async () => {
      c.list().mockRejectedValueOnce(new IntegrationNotConfiguredError(["ESPOCRM_URL"]));
      const spy = vi.spyOn(console, "error").mockImplementation(() => {});
      const { GET } = await c.load();
      const res = await GET(req(c.path));
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(res.status).not.toBe(500);
      spy.mockRestore();
    });

    it(`${c.name}: generic error → 500`, async () => {
      c.list().mockRejectedValueOnce(new Error("crm exploded"));
      const spy = vi.spyOn(console, "error").mockImplementation(() => {});
      const { GET } = await c.load();
      const res = await GET(req(c.path));
      const body = await res.json();
      expect(res.status).toBe(500);
      expect(body.error).toBe(c.errorText);
      spy.mockRestore();
    });
  }
});

describe("GET /api/admin/crm/contacts — test-record filter", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    requireAdminMock.mockReturnValue({ ok: true, user: { sub: "admin" } });
    isConfiguredMock.mockResolvedValue(true);
  });

  const CONTACTS = [
    { id: "c1", emailAddress: "real@acme.com", firstName: "Real", lastName: "Person" },
    { id: "t1", emailAddress: "e2e-webhook@cloudless.gr", firstName: "Devin", lastName: "Webhook" },
    {
      id: "t2",
      emailAddress: "baltzakis.themis@gmail.com",
      firstName: "Devin",
      lastName: "E2E Webhook Test",
    },
  ];

  it("hides E2E/test contacts by default and counts them", async () => {
    listContactsMock.mockResolvedValue(CONTACTS);
    const { GET } = await import("@/app/api/admin/crm/contacts/route");
    const res = await GET(req("/api/admin/crm/contacts?limit=50"));
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.contacts.map((c: { id: string }) => c.id)).toEqual(["c1"]);
    expect(body.total).toBe(1);
    expect(body.testContactsHidden).toBe(2);
  });

  it("includeTest=1 returns every contact", async () => {
    listContactsMock.mockResolvedValue(CONTACTS);
    const { GET } = await import("@/app/api/admin/crm/contacts/route");
    const res = await GET(req("/api/admin/crm/contacts?limit=50&includeTest=1"));
    const body = await res.json();
    expect(body.contacts).toHaveLength(3);
    expect(body.testContactsHidden).toBe(0);
  });
});

describe("GET /api/admin/crm/contacts/[id] — catch tails", () => {
  const ESP = { params: Promise.resolve({ id: "68f1a2b3c4d5e6f7" }) };

  it("IntegrationNotConfiguredError maps via mapIntegrationError", async () => {
    getContact360Mock.mockRejectedValue(new IntegrationNotConfiguredError(["ESPOCRM_URL"]));
    const { GET } = await import("@/app/api/admin/crm/contacts/[id]/route");
    const res = await GET(
      new NextRequest("http://localhost:4500/api/admin/crm/contacts/68f1a2b3c4d5e6f7"),
      ESP
    );
    expect(res.status).toBe(503);
    expect((await res.json()).reason).toBe("integration_not_configured");
  });

  it("generic error → 500", async () => {
    getContact360Mock.mockRejectedValue(new Error("espo down"));
    const { GET } = await import("@/app/api/admin/crm/contacts/[id]/route");
    const res = await GET(
      new NextRequest("http://localhost:4500/api/admin/crm/contacts/68f1a2b3c4d5e6f7"),
      ESP
    );
    expect(res.status).toBe(500);
    expect((await res.json()).error).toBe("Failed to fetch contact.");
  });
});

describe("DELETE /api/admin/crm/contacts/[id]", () => {
  const params = { params: Promise.resolve({ id: "abc123def45678901" }) };
  function delReq(path: string): NextRequest {
    return new NextRequest(`http://localhost:4500${path}`, { method: "DELETE" });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    requireAdminMock.mockReturnValue({ ok: true, user: { sub: "admin" } });
    isConfiguredMock.mockResolvedValue(true);
  });

  it("deletes the contact and returns ok", async () => {
    deleteContactMock.mockResolvedValue(true);
    const { DELETE } = await import("@/app/api/admin/crm/contacts/[id]/route");
    const res = await DELETE(delReq("/api/admin/crm/contacts/abc123def45678901"), params);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, id: "abc123def45678901" });
    expect(deleteContactMock).toHaveBeenCalledWith("abc123def45678901");
  });

  it("404 when EspoCRM delete fails", async () => {
    deleteContactMock.mockResolvedValue(false);
    const { DELETE } = await import("@/app/api/admin/crm/contacts/[id]/route");
    const res = await DELETE(delReq("/api/admin/crm/contacts/abc123def45678901"), params);
    expect(res.status).toBe(404);
  });

  it("400 on invalid id", async () => {
    const { DELETE } = await import("@/app/api/admin/crm/contacts/[id]/route");
    const res = await DELETE(delReq("/api/admin/crm/contacts/bad id!"), {
      params: Promise.resolve({ id: "bad id!" }),
    });
    expect(res.status).toBe(400);
    expect(deleteContactMock).not.toHaveBeenCalled();
  });

  it("maps a thrown integration error", async () => {
    deleteContactMock.mockRejectedValue(new IntegrationNotConfiguredError(["ESPOCRM_URL"]));
    const { DELETE } = await import("@/app/api/admin/crm/contacts/[id]/route");
    const res = await DELETE(delReq("/api/admin/crm/contacts/abc123def45678901"), params);
    expect(res.status).toBe(503);
  });

  it("500 on unexpected throw", async () => {
    deleteContactMock.mockRejectedValue(new Error("espo down"));
    const { DELETE } = await import("@/app/api/admin/crm/contacts/[id]/route");
    const res = await DELETE(delReq("/api/admin/crm/contacts/abc123def45678901"), params);
    expect(res.status).toBe(500);
    expect((await res.json()).error).toBe("Failed to delete contact.");
  });
});
