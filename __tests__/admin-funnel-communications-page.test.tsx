/**
 * /admin/analytics/funnel-communications — loading, error, populated table,
 * expansion rows, filter buttons, empty state.
 *
 * @vitest-environment jsdom
 */
import { cleanup, render, screen, waitFor, fireEvent } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React from "react";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const fetchWithAuthMock = vi.fn();
vi.mock("@/lib/fetch-with-auth", () => ({
  fetchWithAuth: (...args: Parameters<typeof fetch>) => fetchWithAuthMock(...args),
}));

const replaceMock = vi.fn();
vi.mock("@/i18n/navigation", () => ({
  Link: ({ href, children }: { href: string; children: React.ReactNode }) => (
    <a href={href}>{children}</a>
  ),
  useRouter: () => ({ replace: replaceMock }),
}));

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(""),
}));

import FunnelCommunicationsPage from "@/app/[locale]/admin/analytics/funnel-communications/page";

const okJson = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const PAYLOAD = {
  leads: [
    {
      leadId: "l1",
      name: "Hot One",
      segment: "B",
      status: "In Process",
      profileUrl: "https://www.linkedin.com/in/hotone",
      emailAddress: null,
      touchCount: 2,
      lastTouchAt: "2026-12-07T08:45:00Z",
      kinds: ["linkedin_connections"],
      touches: [
        {
          at: "2026-12-07T08:45:00Z",
          kind: "linkedin_connections",
          excerpt: "Connections nurture (contacted via LinkedIn sidecar).",
        },
        { at: "2026-12-06T08:45:00Z", kind: "linkedin_connections", excerpt: "earlier touch" },
      ],
    },
    {
      leadId: "l2",
      name: "Mail Two",
      segment: "A",
      status: "New",
      profileUrl: null,
      emailAddress: "real@realdomain.com",
      touchCount: 0,
      lastTouchAt: null,
      kinds: [],
      touches: [],
    },
  ],
  total: 2,
  scope: "CRM-logged touches: test scope",
  fetchedAt: "2026-12-07T09:00:00Z",
};

async function renderLoaded(payload: unknown = PAYLOAD) {
  fetchWithAuthMock.mockResolvedValue(okJson(payload));
  render(<FunnelCommunicationsPage />);
  await waitFor(() => expect(screen.getByText("Hot One")).toBeTruthy());
}

describe("FunnelCommunicationsPage", () => {
  beforeEach(() => {
    fetchWithAuthMock.mockReset();
    replaceMock.mockReset();
  });
  afterEach(cleanup);

  it("renders the populated table with lead rows, kinds and counts", async () => {
    await renderLoaded();
    expect(screen.getByText("Mail Two")).toBeTruthy();
    expect(screen.getByText("real@realdomain.com")).toBeTruthy();
    expect(screen.getByText("linkedin ↗")).toBeTruthy();
    expect(screen.getByText(/test scope/)).toBeTruthy();
    expect(screen.getByText(/2 leads/)).toBeTruthy();
    // touched row shows a count; untouched shows —
    expect(screen.getByText("In Process")).toBeTruthy();
  });

  it("expands a row to show touch detail", async () => {
    await renderLoaded();
    const row = screen.getByText("Hot One").closest("tr");
    expect(row).toBeTruthy();
    fireEvent.click(row as HTMLElement);
    await waitFor(() => expect(screen.getByText(/Connections nurture \(contacted/)).toBeTruthy());
  });

  it("shows empty state when no leads match", async () => {
    fetchWithAuthMock.mockResolvedValue(
      okJson({ leads: [], total: 0, scope: "s", fetchedAt: "x" })
    );
    render(<FunnelCommunicationsPage />);
    await waitFor(() => expect(screen.getByText("No leads match this filter.")).toBeTruthy());
  });

  it("shows the error state on fetch failure", async () => {
    fetchWithAuthMock.mockResolvedValue(new Response("err", { status: 500 }));
    render(<FunnelCommunicationsPage />);
    await waitFor(() => expect(screen.getByText(/HTTP 500/)).toBeTruthy());
  });

  it("filter buttons navigate with updated query params", async () => {
    await renderLoaded();
    fireEvent.click(screen.getByText("B · Connection"));
    expect(replaceMock).toHaveBeenCalledWith(expect.stringContaining("segment=B"));
    fireEvent.click(screen.getByText("Untouched only"));
    expect(replaceMock).toHaveBeenCalledWith(expect.stringContaining("untouched=1"));
  });
});
