/**
 * AudienceSegments component — renders the three strategy lanes with
 * nurture-progress math and the "other" footnote.
 */
import { describe, expect, it, vi } from "vitest";

import { renderToStaticMarkup } from "react-dom/server";
import React, { createElement } from "react";
import { AudienceSegments, type AudienceSegmentsData } from "@/components/admin/AudienceSegments";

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

const SEGMENTS: AudienceSegmentsData = {
  A_emailable: { total: 20, untouched: 15 },
  B_connections: { total: 537, untouched: 537, hot: 155, warm: 246, untaggedTier: 136 },
  C_newsletter: { total: 177, untouched: 100 },
  other: { total: 13 },
  emailable_total: 23,
  total: 747,
};

describe("AudienceSegments", () => {
  it("renders all three lanes with totals and tier breakdown", () => {
    const html = renderToStaticMarkup(createElement(AudienceSegments, { segments: SEGMENTS }));
    expect(html).toContain("A · Emailable");
    expect(html).toContain("B · LinkedIn connections");
    expect(html).toContain("C · Newsletter subscribers");
    expect(html).toContain("537");
    expect(html).toContain("155 hot");
    expect(html).toContain("246 warm");
    expect(html).toContain("136 untagged");
    expect(html).toContain("23 routable mailboxes");
  });

  it("computes nurture progress (touched vs untouched)", () => {
    const html = renderToStaticMarkup(createElement(AudienceSegments, { segments: SEGMENTS }));
    // A: 20 total, 15 untouched → 5 nurtured, 25% coverage
    expect(html).toContain("5 nurtured");
    expect(html).toContain("15 untouched (25% coverage)");
    // C: 177 total, 100 untouched → 77 nurtured
    expect(html).toContain("77 nurtured");
  });

  it("shows the other-leads footnote only when non-zero", () => {
    const html = renderToStaticMarkup(createElement(AudienceSegments, { segments: SEGMENTS }));
    expect(html).toContain("+ 13 other leads");
    const zero: AudienceSegmentsData = { ...SEGMENTS, other: { total: 0 } };
    const html2 = renderToStaticMarkup(createElement(AudienceSegments, { segments: zero }));
    expect(html2).not.toContain("other leads");
  });

  it("handles empty segments without crashing", () => {
    const empty: AudienceSegmentsData = {
      A_emailable: { total: 0, untouched: 0 },
      B_connections: { total: 0, untouched: 0, hot: 0, warm: 0, untaggedTier: 0 },
      C_newsletter: { total: 0, untouched: 0 },
      other: { total: 0 },
      emailable_total: 0,
      total: 0,
    };
    const html = renderToStaticMarkup(createElement(AudienceSegments, { segments: empty }));
    expect(html).toContain("0 nurtured");
    expect(html).toContain("(0% coverage)");
  });
});
