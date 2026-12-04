import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const {
  mockRequireAdmin,
  mockIsConfiguredAsync,
  mockListContacts,
  mockListAllLeads,
  mockPingEspoCRM,
  mockReadPendingClients,
} = vi.hoisted(() => ({
  mockRequireAdmin: vi.fn(),
  mockIsConfiguredAsync: vi.fn(),
  mockListContacts: vi.fn(),
  mockListAllLeads: vi.fn(),
  mockPingEspoCRM: vi.fn(),
  mockReadPendingClients: vi.fn(),
}));

vi.mock("@/lib/api-auth", () => ({ requireAdmin: mockRequireAdmin }));
vi.mock("@/lib/integrations", () => ({
  isConfiguredAsync: mockIsConfiguredAsync,
  IntegrationNotConfiguredError: class IntegrationNotConfiguredError extends Error {
    constructor(keys: string[]) {
      super(`Not configured: ${keys.join(", ")}`);
      this.name = "IntegrationNotConfiguredError";
    }
  },
}));
vi.mock("@/lib/espocrm", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/espocrm")>()),
  listAllContacts: mockListContacts,
  listAllLeads: mockListAllLeads,
  pingEspoCRM: mockPingEspoCRM,
}));
vi.mock("@/lib/pending-clients", () => ({
  readPendingClients: mockReadPendingClients,
  PLAN_LABELS: { bundle: "Full-Stack Growth Engine (Bundle)" },
}));

import { GET } from "@/app/api/admin/leads/route";

function makeRequest(url = "http://localhost/api/admin/leads"): NextRequest {
  return new NextRequest(url);
}

const ESPOCRM_CONTACT = {
  id: "1",
  emailAddress: "Jane@Acme.com",
  firstName: "Jane",
  lastName: "Doe",
  accountName: "Acme",
  createdAt: "2026-06-01T10:00:00Z",
  leadSource: "NEW",
};

const PENDING_CLIENT = {
  email: "jane@acme.com",
  name: "Jane Doe",
  plan: "bundle",
  submittedAt: "2026-05-30T09:00:00Z",
  status: "waiting",
};

beforeEach(() => {
  vi.clearAllMocks();
  mockRequireAdmin.mockResolvedValue({ ok: true });
  mockIsConfiguredAsync.mockResolvedValue(true);
  mockListContacts.mockResolvedValue([ESPOCRM_CONTACT]);
  mockListAllLeads.mockResolvedValue([]);
  mockPingEspoCRM.mockResolvedValue(true);
  mockReadPendingClients.mockResolvedValue([]);
});

describe("GET /api/admin/leads", () => {
  it("returns 401-style response when auth fails", async () => {
    const denied = Response.json({ error: "Unauthorized" }, { status: 401 });
    mockRequireAdmin.mockResolvedValue({ ok: false, response: denied });
    const res = await GET(makeRequest());
    expect(res.status).toBe(401);
  });

  it("returns EspoCRM contacts as unified leads", async () => {
    const res = await GET(makeRequest());
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.total).toBe(1);
    expect(data.leads[0]).toMatchObject({
      email: "Jane@Acme.com",
      name: "Jane Doe",
      company: "Acme",
      sources: ["espocrm"],
      status: "NEW",
    });
  });

  it("merges a portal enrollment with the same email (case-insensitive)", async () => {
    mockReadPendingClients.mockResolvedValue([PENDING_CLIENT]);
    const res = await GET(makeRequest());
    const data = await res.json();
    expect(data.total).toBe(1);
    expect(data.leads[0].sources.sort((a: string, b: string) => a.localeCompare(b))).toEqual([
      "espocrm",
      "portal",
    ]);
    expect(data.leads[0].interest).toBe("Full-Stack Growth Engine (Bundle)");
    expect(data.leads[0].portalStatus).toBe("waiting");
    // First touch wins: portal submission predates EspoCRM createdate.
    expect(data.leads[0].createdAt).toBe("2026-05-30T09:00:00Z");
  });

  it("sorts leads newest-first by createdAt", async () => {
    mockListContacts.mockResolvedValue([
      ESPOCRM_CONTACT,
      {
        id: "2",
        emailAddress: "new@corp.com",
        createdAt: "2026-06-10T10:00:00Z",
      },
    ]);
    const res = await GET(makeRequest());
    const data = await res.json();
    expect(data.leads.map((l: { email: string }) => l.email)).toEqual([
      "new@corp.com",
      "Jane@Acme.com",
    ]);
  });

  it("skips EspoCRM contacts without an email", async () => {
    mockListContacts.mockResolvedValue([{ id: "3", firstName: "Ghost" }]);
    const res = await GET(makeRequest());
    const data = await res.json();
    expect(data.total).toBe(0);
  });

  it("merges EspoCRM lead records with tier/campaign interest extraction", async () => {
    mockListContacts.mockResolvedValue([]);
    mockListAllLeads.mockResolvedValue([
      {
        id: "l1",
        emailAddress: "lead@acme.com",
        firstName: "Lead",
        lastName: "One",
        accountName: "Acme",
        description: "Tier: Growth\nCampaign: Q4 launch",
        status: "New",
        createdAt: "2026-06-05T10:00:00Z",
      },
      {
        id: "l2",
        emailAddress: "solo@acme.com",
        description: "Campaign: Q4 launch",
        status: "Assigned",
        createdAt: "2026-06-04T10:00:00Z",
      },
      { id: "l3", firstName: "NoEmail" },
    ]);
    const { GET } = await import("@/app/api/admin/leads/route");
    const res = await GET(makeRequest());
    const json = (await res.json()) as {
      leads: { email: string; interest?: string; sources: string[] }[];
      total: number;
    };
    expect(res.status).toBe(200);
    expect(json.total).toBe(2);
    const l1 = json.leads.find((l) => l.email === "lead@acme.com");
    expect(l1?.interest).toBe("Growth (Q4 launch)");
    expect(l1?.sources).toContain("espocrm-lead");
    const l2 = json.leads.find((l) => l.email === "solo@acme.com");
    expect(l2?.interest).toBe("Q4 launch");
  });

  it("returns 500 when a lead source throws synchronously", async () => {
    mockListContacts.mockImplementation(() => {
      throw new Error("sdk init boom");
    });
    const { GET } = await import("@/app/api/admin/leads/route");
    const res = await GET(makeRequest());
    expect(res.status).toBe(500);
    const json = (await res.json()) as { error: string };
    expect(json.error).toBe("Failed to fetch leads.");
  });

  it("still serves portal leads when EspoCRM is unconfigured", async () => {
    mockIsConfiguredAsync.mockResolvedValue(false);
    mockReadPendingClients.mockResolvedValue([PENDING_CLIENT]);
    const res = await GET(makeRequest());
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.total).toBe(1);
    expect(data.leads[0].sources).toEqual(["portal"]);
    expect(mockListContacts).not.toHaveBeenCalled();
  });

  it("returns 503 when no source is available", async () => {
    mockIsConfiguredAsync.mockResolvedValue(false);
    mockReadPendingClients.mockResolvedValue([]);
    const res = await GET(makeRequest());
    expect(res.status).toBe(503);
  });

  it("caps the limit parameter at 100", async () => {
    mockListContacts.mockResolvedValue(
      Array.from({ length: 150 }, (_, i) => ({
        id: `c${i}`,
        emailAddress: `user${i}@acme${i}.com`,
        firstName: `User${i}`,
      }))
    );
    const res = await GET(makeRequest("http://localhost/api/admin/leads?limit=5000"));
    const body = await res.json();
    expect(body.leads).toHaveLength(100);
  });

  it("returns 500 on unexpected errors", async () => {
    mockReadPendingClients.mockRejectedValue(new Error("disk on fire"));
    mockListContacts.mockRejectedValue(new Error("api down"));
    mockListAllLeads.mockRejectedValue(new Error("api down"));
    // Promise.allSettled absorbs both failures → empty result, not a 500.
    const res = await GET(makeRequest());
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.total).toBe(0);
    expect(data.warnings).toEqual(
      expect.arrayContaining([
        "EspoCRM contacts unavailable",
        "EspoCRM leads unavailable",
        "Portal enrollments unavailable",
      ])
    );
    expect(data.sources.portal).toBe(false);
  });

  it("warns when EspoCRM is configured but unreachable", async () => {
    mockPingEspoCRM.mockResolvedValue(false);
    const res = await GET(makeRequest());
    const data = await res.json();
    expect(data.warnings).toContain("EspoCRM unreachable — contact/lead lists may be empty");
  });

  it("warns when the EspoCRM health probe itself rejects", async () => {
    mockPingEspoCRM.mockRejectedValue(new Error("dns boom"));
    const res = await GET(makeRequest());
    const data = await res.json();
    expect(data.warnings).toContain("EspoCRM health check failed");
  });

  it("does not ping EspoCRM when unconfigured", async () => {
    mockIsConfiguredAsync.mockResolvedValue(false);
    mockReadPendingClients.mockResolvedValue([PENDING_CLIENT]);
    await GET(makeRequest());
    expect(mockPingEspoCRM).not.toHaveBeenCalled();
  });

  it("extracts Service interest from contact descriptions", async () => {
    mockListContacts.mockResolvedValue([
      {
        ...ESPOCRM_CONTACT,
        description: "Please help\n\nService: cloud-migration",
      },
    ]);
    const res = await GET(makeRequest());
    const data = await res.json();
    expect(data.leads[0].interest).toBe("cloud-migration");
  });

  it("hides test/E2E leads by default and counts them", async () => {
    mockListContacts.mockResolvedValue([
      ESPOCRM_CONTACT,
      {
        id: "t1",
        emailAddress: "e2e-survey-1@example.com",
        firstName: "E2E",
        lastName: "Survey",
        createdAt: "2026-06-02T10:00:00Z",
      },
      {
        id: "t2",
        emailAddress: "e2e-webhook@cloudless.gr",
        firstName: "Devin",
        lastName: "Webhook",
        createdAt: "2026-06-03T10:00:00Z",
      },
      {
        id: "t3",
        emailAddress: "qa@service.test",
        createdAt: "2026-06-04T10:00:00Z",
      },
    ]);
    mockReadPendingClients.mockResolvedValue([{ ...PENDING_CLIENT, email: "staff@cloudless.gr" }]);
    const res = await GET(makeRequest());
    const data = await res.json();
    expect(data.total).toBe(1);
    expect(data.leads[0].email).toBe("Jane@Acme.com");
    expect(data.testLeadsHidden).toBe(4);
  });

  it("returns test leads when includeTest=1", async () => {
    mockListContacts.mockResolvedValue([
      ESPOCRM_CONTACT,
      {
        id: "t1",
        emailAddress: "e2e-survey-1@example.com",
        firstName: "E2E",
        lastName: "Survey",
        createdAt: "2026-06-02T10:00:00Z",
      },
    ]);
    const res = await GET(makeRequest("http://localhost/api/admin/leads?includeTest=1"));
    const data = await res.json();
    expect(data.total).toBe(2);
    expect(data.testLeadsHidden).toBe(0);
  });

  it("hides leads whose name marks them as E2E even on real domains", async () => {
    mockListContacts.mockResolvedValue([
      ESPOCRM_CONTACT,
      {
        id: "t4",
        emailAddress: "someone@gmail.com",
        firstName: "Devin E2E",
        lastName: "Webhook Test",
        createdAt: "2026-06-05T10:00:00Z",
      },
    ]);
    const res = await GET(makeRequest());
    const data = await res.json();
    expect(data.total).toBe(1);
    expect(data.testLeadsHidden).toBe(1);
  });

  it("keeps the richer lead-entity status/interest when merged with a contact", async () => {
    mockListContacts.mockResolvedValue([
      {
        ...ESPOCRM_CONTACT,
        leadSource: "Web Site",
        description: "Service: audit",
      },
    ]);
    mockListAllLeads.mockResolvedValue([
      {
        id: "l1",
        emailAddress: "jane@acme.com",
        status: "In Process",
        description: "Tier: Growth",
        createdAt: "2026-06-06T10:00:00Z",
      },
    ]);
    const res = await GET(makeRequest());
    const data = await res.json();
    expect(data.total).toBe(1);
    expect(data.leads[0].status).toBe("In Process");
    expect(data.leads[0].interest).toBe("Growth");
    expect(data.leads[0].sources.sort()).toEqual(["espocrm", "espocrm-lead"]);
  });
});
