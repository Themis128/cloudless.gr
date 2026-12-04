// @vitest-environment jsdom
/**
 * KPI dashboard page — covers the live-source render branches:
 * GSC present/absent, D1 site-events rollup vs note, AppFlowy
 * configured/unconfigured sections, and the fetch error path.
 */
import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React from "react";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const fetchMock = vi.fn();
vi.mock("@/lib/fetch-with-auth", () => ({
  fetchWithAuth: (...args: Parameters<typeof fetch>) => fetchMock(...args),
}));

vi.mock("@/i18n/navigation", () => ({
  Link: ({
    href,
    children,
    ...props
  }: {
    href: string;
    children: React.ReactNode;
    [k: string]: unknown;
  }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));

vi.mock("@/components/admin/InsightPanel", () => ({
  InsightPanel: () => <div data-testid="insight-panel" />,
}));

import KpiDashboard from "@/app/[locale]/admin/kpi/page";

const okJson = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });

const FULL = {
  source: "datalake-gold+live",
  analytics: {
    totalEvents: 128,
    byType: {
      page_view: 80,
      blog_view: 10,
      doc_view: 5,
      signup: 3,
      contact_submit: 2,
      newsletter_signup: 1,
    },
    topPages: [
      { page: "/en", count: 60 },
      { page: "", count: 5 },
    ],
    windowDays: 7,
  },
  gsc: { clicks: 4, impressions: 291, ctr: 1.37, avgPosition: 27.2, organicKeywords: 39 },
  revenue: { rows: [] },
  funnel: { rows: [] },
  projects: {
    total: 3,
    byStatus: { Planning: 1, "In Progress": 1, Completed: 1 },
    activeCount: 2,
    configured: true,
  },
  tasks: {
    summary: { "In Progress": 2, "To Do": 1, Done: 4, Blocked: 1 },
    overdueCount: 2,
    configured: true,
    statuses: [],
  },
  insight: null,
  errors: [],
  fetchedAt: "2026-12-04T12:00:00.000Z",
};

beforeEach(() => {
  fetchMock.mockReset();
});

afterEach(cleanup);

describe("KpiDashboard", () => {
  it("renders live D1 events, GSC cards and AppFlowy sections", async () => {
    fetchMock.mockResolvedValue(okJson(FULL));
    const { container } = render(<KpiDashboard />);

    await waitFor(() => expect(container.textContent).toContain("Total Events"));
    expect(container.textContent).toContain("128");
    expect(container.textContent).toContain("Page Views");
    expect(container.textContent).toContain("Content Views"); // blog_view + doc_view
    expect(container.textContent).toContain("Leads & Signups"); // 3+2+1
    expect(container.textContent).toContain("page_view · 80"); // byType chips
    expect(container.textContent).toContain("Top Pages");
    expect(container.textContent).toContain("Organic Clicks");
    expect(container.textContent).toContain("Total Projects");
    expect(container.textContent).toContain("Overdue");
    expect(fetchMock).toHaveBeenCalledWith("/api/admin/kpi");
  });

  it("shows fallback notes when sources are unconfigured", async () => {
    fetchMock.mockResolvedValue(
      okJson({
        ...FULL,
        analytics: { note: "D1 analytics_events unavailable — AUTH_DB not bound." },
        gsc: null,
        projects: { total: 0, byStatus: {}, activeCount: 0, configured: false },
        tasks: { summary: {}, overdueCount: 0, configured: false },
      })
    );
    const { container } = render(<KpiDashboard />);

    await waitFor(() => expect(container.textContent).toContain("AppFlowy not configured"));
    expect(container.textContent).toContain("Google Search Console not configured");
    expect(container.textContent).toContain("AUTH_DB not bound");
    expect(container.textContent).not.toContain("Total Events");
  });

  it("renders data warnings and per-section errors", async () => {
    fetchMock.mockResolvedValue(
      okJson({
        ...FULL,
        errors: ["appflowy: unreachable", "analytics_events: AUTH_DB unbound"],
        projects: { ...FULL.projects, error: "appflowy unreachable" },
        tasks: { ...FULL.tasks, error: "appflowy unreachable" },
      })
    );
    const { container } = render(<KpiDashboard />);

    await waitFor(() => expect(container.textContent).toContain("Data warnings"));
    expect(container.textContent).toContain("appflowy: unreachable");
    expect(container.textContent).toContain("analytics_events: AUTH_DB unbound");
    // Section error replaces the KPI cards for that section.
    expect(container.textContent).not.toContain("Total Projects");
    expect(container.textContent).not.toContain("In Progress");
  });

  it("shows the empty state when the D1 rollup has zero events", async () => {
    fetchMock.mockResolvedValue(
      okJson({
        ...FULL,
        analytics: { totalEvents: 0, byType: {}, topPages: [], windowDays: 7 },
      })
    );
    const { container } = render(<KpiDashboard />);

    await waitFor(() =>
      expect(container.textContent).toContain("No site events recorded in the last 7 days")
    );
    expect(container.textContent).not.toContain("Total Events");
  });

  it("shows the fetch error banner on non-OK responses", async () => {
    fetchMock.mockResolvedValue(new Response("nope", { status: 500 }));
    const { container } = render(<KpiDashboard />);

    await waitFor(() => expect(container.textContent).toContain("HTTP 500"));
  });
});
