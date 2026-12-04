/**
 * Admin tails: leads unified table (search + sources), cost dashboard,
 * appflowy submissions (status PATCH + expand).
 *
 * @vitest-environment jsdom
 */
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React from "react";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const fetchWithAuthMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/fetch-with-auth", () => ({ fetchWithAuth: fetchWithAuthMock }));
vi.mock("@/lib/use-locale", () => ({ useCurrentLocale: () => ["en", vi.fn()] }));
vi.mock("@/i18n/navigation", () => ({
  Link: ({ href, children }: { href: string; children?: React.ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));
vi.mock("@/components/admin/InsightPanel", () => ({
  InsightPanel: () => <div data-testid="insight-panel" />,
}));

import LeadsPage from "@/app/[locale]/admin/leads/page";
import CostPage from "@/app/[locale]/admin/cost/page";
import AppflowyPage from "@/app/[locale]/admin/appflowy/page";

const okJson = (b: unknown) =>
  new Response(JSON.stringify(b), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });

beforeEach(() => vi.clearAllMocks());
afterEach(() => cleanup());

// ── leads ───────────────────────────────────────────────────────────────────

describe("admin leads", () => {
  const leads = [
    {
      email: "a@x.gr",
      name: "Alice",
      company: "Acme",
      sources: ["espocrm", "portal"],
      interest: "Cloud audit",
      status: "new",
      portalStatus: "active",
      createdAt: "2026-01-10T10:00:00Z",
    },
    {
      email: "b@y.gr",
      name: "Bob",
      sources: ["portal"],
      createdAt: "2026-01-09T10:00:00Z",
    },
  ];

  it("renders the lead table and filters via search", async () => {
    fetchWithAuthMock.mockImplementation(async () => okJson({ leads }));
    const { container, getByPlaceholderText, queryByText } = render(<LeadsPage />);
    await waitFor(() => expect(container.textContent).toContain("Alice"));
    expect(container.textContent).toContain("espocrm");
    expect(container.textContent).toContain("Acme");

    const search = getByPlaceholderText(/search/i);
    await act(async () => fireEvent.change(search, { target: { value: "alice" } }));
    expect(queryByText("Bob")).toBeNull();
    expect(container.textContent).toContain("Alice");
  });

  it("renders warnings, hidden-test count, and combined CRM+portal status", async () => {
    fetchWithAuthMock.mockImplementation(async () =>
      okJson({
        leads,
        warnings: ["EspoCRM unreachable — contact/lead lists may be empty"],
        testLeadsHidden: 3,
      })
    );
    const { container, getByText } = render(<LeadsPage />);
    await waitFor(() => expect(container.textContent).toContain("Alice"));
    expect(getByText("Data warnings")).toBeTruthy();
    expect(container.textContent).toContain("EspoCRM unreachable");
    expect(container.textContent).toContain("(3 hidden)");
    // Alice has status "new" + portalStatus "active" → both shown.
    expect(container.textContent).toContain("new · portal: active");
  });

  it("refetches with includeTest=1 when the test-leads toggle is checked", async () => {
    fetchWithAuthMock.mockImplementation(async () => okJson({ leads }));
    const { container, getByLabelText } = render(<LeadsPage />);
    await waitFor(() => expect(container.textContent).toContain("Alice"));
    await act(async () => {
      fireEvent.click(getByLabelText(/show test leads/i));
    });
    await waitFor(() =>
      expect(fetchWithAuthMock).toHaveBeenCalledWith(expect.stringContaining("includeTest=1"))
    );
  });

  it("shows the error state when the leads fetch fails", async () => {
    fetchWithAuthMock.mockResolvedValue(new Response("x", { status: 500 }));
    const { container } = render(<LeadsPage />);
    await waitFor(() => expect(container.textContent).toContain("HTTP 500"));
  });
});

// ── cost ────────────────────────────────────────────────────────────────────

describe("admin cost", () => {
  it("renders totals, top services and the daily trend", async () => {
    fetchWithAuthMock.mockResolvedValue(
      okJson({
        total_30d: 123.45,
        yesterday: 4.2,
        topServices: [
          { service: "workers-ai", total_usd: 60 },
          { service: "r2", total_usd: 20 },
        ],
        dailyTrend: [
          { cost_date: "2026-01-01", total_usd: 3 },
          { cost_date: "2026-01-02", total_usd: 5 },
        ],
        lastEtlAt: "2026-01-03T00:00:00Z",
      })
    );
    const { container } = render(<CostPage />);
    await waitFor(() => expect(container.textContent).toContain("workers-ai"));
    expect(container.textContent).toContain("$123.45");
    expect(container.textContent).toContain("r2");
  });

  it("shows the unavailable state on non-OK", async () => {
    fetchWithAuthMock.mockResolvedValue(new Response("x", { status: 503 }));
    const { container } = render(<CostPage />);
    await waitFor(() => expect(container.textContent).toContain("No cost snapshot"));
  });

  it("renders the live Cloudflare billing section when configured", async () => {
    fetchWithAuthMock.mockResolvedValue(
      okJson({
        total_30d: 0,
        yesterday: 0,
        topServices: [],
        dailyTrend: [],
        lastEtlAt: null,
        cloudflare: {
          configured: true,
          error: null,
          covered: true,
          accountId: "acct1",
          currentPeriod: {
            start: "2026-11-15",
            end: "2026-12-14",
            total: 12.5,
            currency: "USD",
          },
          total_30d: 9.75,
          yesterday: 0.4,
          topServices: [{ service: "Workers AI", total: 8 }],
          dailyTrend: [{ cost_date: "2026-12-10", total: 0.4 }],
          subscriptions: [
            {
              id: "sub1",
              name: "Pro Plan",
              ratePlan: "pro",
              price: 20,
              currency: "USD",
              periodEnd: "2026-12-14T23:59:59Z",
              frequency: "monthly",
            },
          ],
          recentCharges: [
            {
              description: "December invoice",
              amount: 25,
              amountToPay: 0,
              currency: "USD",
              occurredAt: "2026-12-01T00:00:00Z",
              status: "paid",
            },
          ],
        },
      })
    );
    const { container } = render(<CostPage />);
    await waitFor(() => expect(container.textContent).toContain("CLOUDFLARE · LIVE BILLING"));
    expect(container.textContent).toContain("Pro Plan");
    expect(container.textContent).toContain("$20.00/mo");
    expect(container.textContent).toContain("Workers AI");
    expect(container.textContent).toContain("December invoice");
    expect(container.textContent).toContain("2026-11-15 → 2026-12-14");
  });

  it("shows the billing-API error banner and not-configured fallback", async () => {
    fetchWithAuthMock.mockResolvedValue(
      okJson({
        total_30d: 0,
        yesterday: 0,
        topServices: [],
        dailyTrend: [],
        lastEtlAt: null,
        cloudflare: {
          configured: true,
          error: "partial: billing/history failed",
          covered: null,
          accountId: "acct1",
          currentPeriod: null,
          total_30d: 0,
          yesterday: 0,
          topServices: [],
          dailyTrend: [],
          subscriptions: [],
          recentCharges: [],
        },
      })
    );
    const { container } = render(<CostPage />);
    await waitFor(() => expect(container.textContent).toContain("partial: billing/history failed"));
    expect(container.textContent).toContain("Usage data unavailable");
    expect(container.textContent).toContain("Billing history unavailable.");
  });
});

// ── appflowy submissions ────────────────────────────────────────────────────

describe("admin appflowy submissions", () => {
  const submissions = [
    {
      id: "p1",
      name: "Nikos",
      email: "n@x.gr",
      company: "Beta Ltd",
      service: "Migration",
      message: "Need a quote for the move",
      status: "New",
      source: "contact",
      submittedAt: "2026-01-05T09:00:00Z",
      url: "https://appflowy.example/p1",
    },
    {
      id: "p2",
      name: "Maria",
      email: "m@x.gr",
      company: "Gamma",
      service: "Audit",
      message: "Second message body",
      status: "In Review",
      source: "portal",
      submittedAt: "2026-01-04T09:00:00Z",
      url: "",
    },
  ];

  it("lists submissions, expands the message, and PATCHes a status change", async () => {
    fetchWithAuthMock.mockImplementation(async (_u: unknown, init?: RequestInit) =>
      init?.method === "PATCH" ? okJson({ ok: true }) : okJson({ submissions })
    );
    const { container, getAllByText } = render(<AppflowyPage />);
    await waitFor(() => expect(container.textContent).toContain("Nikos"));

    // expand the first submission
    await act(async () => fireEvent.click(getAllByText("▼ show")[0]));
    expect(container.textContent).toContain("Need a quote for the move");
    expect(container.textContent).toContain("Open in AppFlowy");

    // change status via the per-row select
    const select = container.querySelector("select")!;
    await act(async () => fireEvent.change(select, { target: { value: "Done" } }));
    await waitFor(() =>
      expect(
        fetchWithAuthMock.mock.calls.some(([, i]) => (i as RequestInit)?.method === "PATCH")
      ).toBe(true)
    );
    const patch = fetchWithAuthMock.mock.calls.find(
      ([, i]) => (i as RequestInit)?.method === "PATCH"
    )!;
    expect(JSON.parse((patch[1] as RequestInit).body as string)).toEqual({
      pageId: "p1",
      status: "Done",
    });
  });

  it("shows the error banner when the list fails", async () => {
    fetchWithAuthMock.mockResolvedValue(new Response("x", { status: 500 }));
    const { container } = render(<AppflowyPage />);
    await waitFor(() => expect(container.textContent).toContain("HTTP 500"));
  });
});

describe("admin leads tails", () => {
  it("interval, visibilitychange and manual refresh re-fetch leads", async () => {
    vi.useFakeTimers();
    try {
      fetchWithAuthMock.mockImplementation(async () => okJson({ leads: [] }));
      render(<LeadsPage />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      const initial = fetchWithAuthMock.mock.calls.length;
      expect(initial).toBeGreaterThan(0);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(fetchWithAuthMock.mock.calls.length).toBe(initial + 1);

      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
        await Promise.resolve();
      });
      expect(fetchWithAuthMock.mock.calls.length).toBe(initial + 2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("manual Refresh button triggers a refetch", async () => {
    fetchWithAuthMock.mockImplementation(async () =>
      okJson({ leads: [], fetchedAt: "2026-02-01T10:00:00Z" })
    );
    const { getByText } = render(<LeadsPage />);
    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalled());
    const n = fetchWithAuthMock.mock.calls.length;
    await act(async () => fireEvent.click(getByText("Refresh")));
    await waitFor(() => expect(fetchWithAuthMock.mock.calls.length).toBeGreaterThan(n));
  });
});
