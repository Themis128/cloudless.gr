import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

// ---------------------------------------------------------------------------
// Hoist mock variables so vi.mock() factories can reference them safely.
// ---------------------------------------------------------------------------

const {
  mockRequireAdmin,
  mockIsHubSpotConfigured,
  mockListNewsletterSubscribers,
  mockCountLinkedInNewsletterSubscribers,
  mockSearchContacts,
  mockListContacts,
  mockListAllLeads,
  mockIsActiveCampaignConfigured,
  mockListACLists,
  mockListAutomations,
  mockListCampaigns,
  mockGetConfig,
  mockFetch,
} = vi.hoisted(() => ({
  mockRequireAdmin: vi.fn(),
  mockIsHubSpotConfigured: vi.fn(),
  mockListNewsletterSubscribers: vi.fn(),
  mockCountLinkedInNewsletterSubscribers: vi.fn(),
  mockSearchContacts: vi.fn(),
  mockListContacts: vi.fn(),
  mockListAllLeads: vi.fn(),
  mockIsActiveCampaignConfigured: vi.fn(),
  mockListACLists: vi.fn(),
  mockListAutomations: vi.fn(),
  mockListCampaigns: vi.fn(),
  mockGetConfig: vi.fn(),
  mockFetch: vi.fn(),
}));

vi.mock("@/lib/api-auth", () => ({ requireAdmin: mockRequireAdmin }));

vi.mock("@/lib/espocrm", () => ({
  // src/lib/espocrm.ts renamed the configured-check to isEspoCRMConfigured;
  // route imports the new name. Keep the old mock variable as the backing
  // implementation so behavior tests don't need to be re-written.
  isEspoCRMConfigured: mockIsHubSpotConfigured,
  isEspoCRMConfigured: mockIsHubSpotConfigured,
  listNewsletterSubscribers: mockListNewsletterSubscribers,
  countLinkedInNewsletterSubscribers: mockCountLinkedInNewsletterSubscribers,
  // /api/admin/email/contacts switched from raw fetch → searchContacts /
  // listContacts (lib/espocrm) after the EspoCRM decom. Mock both so the
  // route's `try { … }` branch resolves instead of throwing → 500.
  searchContacts: mockSearchContacts,
  listAllContacts: mockListContacts,
  listAllLeads: mockListAllLeads,
}));

vi.mock("@/lib/activecampaign", () => ({
  isActiveCampaignConfigured: mockIsActiveCampaignConfigured,
  listACLists: mockListACLists,
  listAutomations: mockListAutomations,
  listCampaigns: mockListCampaigns,
}));

vi.mock("@/lib/ssm-config", () => ({
  getConfig: mockGetConfig,
  resetSsmCache: vi.fn(),
}));

function makeGet(path: string): NextRequest {
  return new NextRequest(`http://localhost:4500${path}`, { method: "GET" });
}

describe("Admin Email API routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRequireAdmin.mockReturnValue({ ok: true, user: { sub: "admin" } });
    mockIsHubSpotConfigured.mockResolvedValue(true);
    mockIsActiveCampaignConfigured.mockResolvedValue(true);
    mockGetConfig.mockResolvedValue({});
    vi.stubGlobal("fetch", mockFetch);
  });

  // ── GET /api/admin/email/campaigns ───────────────────────────────────────────
  // ActiveCampaign-backed; soft-returns configured:false when unbound.

  describe("GET /api/admin/email/campaigns", () => {
    it("returns 200 with configured:false when ActiveCampaign not configured", async () => {
      mockIsActiveCampaignConfigured.mockResolvedValueOnce(false);
      const { GET } = await import("@/app/api/admin/email/campaigns/route");
      const res = await GET(makeGet("/api/admin/email/campaigns"));
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.configured).toBe(false);
      expect(data.campaigns).toEqual([]);
      expect(mockListCampaigns).not.toHaveBeenCalled();
    });

    it("returns campaigns from ActiveCampaign when configured", async () => {
      mockListCampaigns.mockResolvedValueOnce([
        { id: "9", name: "Welcome", subject: "Hi", status: "1", send_amt: "10" },
      ]);
      const { GET } = await import("@/app/api/admin/email/campaigns/route");
      const res = await GET(makeGet("/api/admin/email/campaigns"));
      const data = await res.json();
      expect(res.status).toBe(200);
      expect(data.configured).toBe(true);
      expect(data.total).toBe(1);
      expect(data.campaigns[0].name).toBe("Welcome");
    });
  });

  // ── GET /api/admin/email/stats ───────────────────────────────────────────────
  // Route uses EspoCRM: isEspoCRMConfigured + listNewsletterSubscribers.

  describe("GET /api/admin/email/stats", () => {
    it("returns 503 when EspoCRM not configured", async () => {
      mockIsHubSpotConfigured.mockResolvedValueOnce(false);
      const { GET } = await import("@/app/api/admin/email/stats/route");
      const res = await GET(makeGet("/api/admin/email/stats"));
      expect(res.status).toBe(503);
    });

    it("returns subscriber stats", async () => {
      mockListNewsletterSubscribers.mockResolvedValueOnce([{ id: "1" }, { id: "2" }, { id: "3" }]);
      mockCountLinkedInNewsletterSubscribers.mockResolvedValueOnce(7);
      const { GET } = await import("@/app/api/admin/email/stats/route");
      const res = await GET(makeGet("/api/admin/email/stats"));
      const data = await res.json();
      expect(res.status).toBe(200);
      expect(data.totalSubscribers).toBe(3);
      expect(data.linkedinSubscribers).toBe(7);
      expect(data.fetchedAt).toBeTruthy();
    });
  });

  // ── GET /api/admin/email/contacts ────────────────────────────────────────────
  // Route uses EspoCRM: isEspoCRMConfigured + getConfig + raw fetch to EspoCRM API.

  describe("GET /api/admin/email/contacts", () => {
    it("returns 503 when EspoCRM not configured", async () => {
      mockIsHubSpotConfigured.mockResolvedValueOnce(false);
      const { GET } = await import("@/app/api/admin/email/contacts/route");
      const res = await GET(makeGet("/api/admin/email/contacts"));
      expect(res.status).toBe(503);
    });

    it("returns contacts from EspoCRM (subscribers tab → searchContacts)", async () => {
      // Route at `?tab=subscribers` calls searchContacts("leadSource",
      // "Email") — the convention setNewsletterStatus writes — and returns
      // the .results slice + .total.
      // Rows are flattened to the top-level shape the admin table reads
      // (emailAddress/firstName/leadSource) — the raw nested properties
      // object rendered every cell as a placeholder.
      mockSearchContacts.mockResolvedValueOnce({
        results: [
          { id: "1", properties: { emailAddress: "a@b.com", firstName: "A", leadSource: "Email" } },
        ],
        total: 1,
      });
      const { GET } = await import("@/app/api/admin/email/contacts/route");
      const res = await GET(makeGet("/api/admin/email/contacts?tab=subscribers"));
      const data = await res.json();
      expect(res.status).toBe(200);
      expect(data.contacts).toHaveLength(1);
      expect(data.contacts[0].emailAddress).toBe("a@b.com");
      expect(data.contacts[0].firstName).toBe("A");
      expect(data.contacts[0].properties).toBeUndefined();
      expect(mockSearchContacts).toHaveBeenCalledWith("leadSource", "Email");
    });

    it("leads tab returns only emailable non-test leads", async () => {
      mockListAllLeads.mockResolvedValueOnce([
        {
          id: "l1",
          emailAddress: "real@prospect.com",
          firstName: "Real",
          lastName: "Prospect",
          source: "Web Site",
          createdAt: "2026-01-01",
        },
        { id: "l2", firstName: "No", lastName: "Email" },
        {
          id: "l4",
          emailAddress: "psid.abc@messenger.local",
          firstName: "Messenger",
          lastName: "Lead",
        },
        { id: "l3", emailAddress: "e2e-test@example.com", firstName: "E2E" },
      ]);
      const { GET } = await import("@/app/api/admin/email/contacts/route");
      const res = await GET(makeGet("/api/admin/email/contacts?tab=leads"));
      const data = await res.json();
      expect(res.status).toBe(200);
      expect(data.contacts).toHaveLength(1);
      expect(data.contacts[0].emailAddress).toBe("real@prospect.com");
      expect(data.contacts[0].leadSource).toBe("Web Site");
      expect(data.total).toBe(1);
      expect(data.testLeadsHidden).toBe(1);
    });

    it("leads tab surfaces empty set when no leads are emailable", async () => {
      mockListAllLeads.mockResolvedValueOnce([{ id: "l1", firstName: "NoEmail" }]);
      const { GET } = await import("@/app/api/admin/email/contacts/route");
      const res = await GET(makeGet("/api/admin/email/contacts?tab=leads"));
      const data = await res.json();
      expect(res.status).toBe(200);
      expect(data.contacts).toHaveLength(0);
      expect(data.total).toBe(0);
      expect(data.testLeadsHidden).toBe(0);
    });
  });

  // ── GET /api/admin/email/lists ───────────────────────────────────────────────
  // Route uses ActiveCampaign: isActiveCampaignConfigured + listACLists.

  describe("GET /api/admin/email/lists", () => {
    it("returns 200 with configured:false when ActiveCampaign not configured", async () => {
      mockIsActiveCampaignConfigured.mockResolvedValueOnce(false);
      const { GET } = await import("@/app/api/admin/email/lists/route");
      const res = await GET(makeGet("/api/admin/email/lists"));
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.configured).toBe(false);
      expect(data.lists).toEqual([]);
    });

    it("returns lists", async () => {
      mockListACLists.mockResolvedValueOnce([{ id: "1", name: "Main", subscriber_count: "200" }]);
      const { GET } = await import("@/app/api/admin/email/lists/route");
      const res = await GET(makeGet("/api/admin/email/lists"));
      const data = await res.json();
      expect(res.status).toBe(200);
      expect(data.lists[0].name).toBe("Main");
    });
  });

  // ── GET /api/admin/email/automations ─────────────────────────────────────────
  // Route uses ActiveCampaign: isActiveCampaignConfigured + listAutomations.

  describe("GET /api/admin/email/automations", () => {
    it("returns 200 with configured:false when ActiveCampaign not configured", async () => {
      mockIsActiveCampaignConfigured.mockResolvedValueOnce(false);
      const { GET } = await import("@/app/api/admin/email/automations/route");
      const res = await GET(makeGet("/api/admin/email/automations"));
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.configured).toBe(false);
      expect(data.automations).toEqual([]);
      expect(mockListAutomations).not.toHaveBeenCalled();
    });

    it("returns real automations from ActiveCampaign", async () => {
      mockListAutomations.mockResolvedValueOnce([
        { id: "7", name: "Welcome series", status: "1", entered: "120", exited: "95" },
      ]);
      const { GET } = await import("@/app/api/admin/email/automations/route");
      const res = await GET(makeGet("/api/admin/email/automations"));
      const data = await res.json();
      expect(res.status).toBe(200);
      expect(data.total).toBe(1);
      expect(data.automations[0].name).toBe("Welcome series");
    });
  });
});
