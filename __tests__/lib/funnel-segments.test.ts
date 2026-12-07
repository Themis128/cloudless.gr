/**
 * funnel-segments.ts — the three-channel audience classification
 * (funnel-strategies-2026-12-07): exclusive precedence B > C > A,
 * routable-email rules, tier parsing, untouched/nurture-progress math.
 */
import { describe, expect, it } from "vitest";
import {
  classifyFunnelSegments,
  classifyLead,
  hasRoutableEmail,
  leadTier,
} from "@/lib/funnel-segments";

const conn = (extra = "") =>
  `tier:hot | LinkedIn connection export 2026-11-25 | Position: CTO | Company: Acme${extra}`;
const news = "LinkedIn newsletter subscriber — 'The Cloudless Build Log'.\nProfile: https://x";

describe("hasRoutableEmail", () => {
  it("accepts real mailboxes", () => {
    expect(hasRoutableEmail("anna@example.gr".replace("example.gr", "realdomain.gr"))).toBe(true);
  });
  it("rejects missing/empty", () => {
    expect(hasRoutableEmail(null)).toBe(false);
    expect(hasRoutableEmail(undefined)).toBe(false);
    expect(hasRoutableEmail("")).toBe(false);
  });
  it("rejects synthetic .local placeholders", () => {
    expect(hasRoutableEmail("psid.abc@messenger.local")).toBe(false);
    expect(hasRoutableEmail("X@ANYTHING.LOCAL")).toBe(false);
  });
  it("rejects test-lead addresses", () => {
    expect(hasRoutableEmail("e2e-foo@realdomain.com")).toBe(false);
    expect(hasRoutableEmail("a@cloudless.gr")).toBe(false);
    expect(hasRoutableEmail("a@b.test")).toBe(false);
  });
});

describe("leadTier", () => {
  it("parses hot/warm", () => {
    expect(leadTier(conn())).toBe("hot");
    expect(leadTier("tier:warm | rest")).toBe("warm");
  });
  it("returns null when untagged", () => {
    expect(leadTier("no tier here")).toBeNull();
    expect(leadTier(null)).toBeNull();
    expect(leadTier(undefined)).toBeNull();
  });
});

describe("classifyLead precedence", () => {
  it("B beats A even when the connection carries an email", () => {
    expect(classifyLead({ description: conn(), emailAddress: "real@realdomain.com" })).toBe("B");
  });
  it("C beats A", () => {
    expect(classifyLead({ description: news, emailAddress: "real@realdomain.com" })).toBe("C");
  });
  it("A requires a routable email and no LinkedIn marks", () => {
    expect(
      classifyLead({ description: "organic contact", emailAddress: "real@realdomain.com" })
    ).toBe("A");
  });
  it("other for email-less organic leads", () => {
    expect(classifyLead({ description: "", emailAddress: null })).toBe("other");
    expect(classifyLead({})).toBe("other");
  });
  it("synthetic/test emails never make a lead emailable", () => {
    expect(classifyLead({ emailAddress: "psid.x@messenger.local" })).toBe("other");
  });
});

describe("classifyFunnelSegments", () => {
  it("aggregates counts, tiers, and nurture progress", () => {
    const leads = [
      { status: "New", description: conn() },
      { status: "In Process", description: conn() },
      { status: "New", description: "tier:warm | LinkedIn connection export x" },
      { status: "New", description: "LinkedIn connection export no-tier" },
      { status: "New", description: news },
      { status: "Converted", description: news },
      { status: "New", emailAddress: "real@realdomain.com", description: "" },
      { status: "New", emailAddress: "psid.q@messenger.local" },
      { status: "Dead" },
    ];
    const s = classifyFunnelSegments(leads);
    expect(s.total).toBe(9);
    expect(s.B_connections.total).toBe(4);
    expect(s.B_connections.hot).toBe(2);
    expect(s.B_connections.warm).toBe(1);
    expect(s.B_connections.untaggedTier).toBe(1);
    expect(s.B_connections.untouched).toBe(3);
    expect(s.C_newsletter.total).toBe(2);
    expect(s.C_newsletter.untouched).toBe(1);
    expect(s.A_emailable.total).toBe(1);
    expect(s.A_emailable.untouched).toBe(1);
    expect(s.other.total).toBe(2);
    expect(s.emailable_total).toBe(1);
  });
  it("handles empty input", () => {
    const s = classifyFunnelSegments([]);
    expect(s.total).toBe(0);
    expect(s.B_connections.total).toBe(0);
    expect(s.emailable_total).toBe(0);
  });
  it("missing status counts as not-untouched only when not New", () => {
    const s = classifyFunnelSegments([{ description: conn() }]);
    expect(s.B_connections.untouched).toBe(0);
  });
});

describe("classifyFunnelSegments dead leads", () => {
  it("counts Dead per segment, excluded from untouched", () => {
    const s = classifyFunnelSegments([
      { status: "Dead", description: conn() },
      { status: "Dead", description: news },
      { status: "Dead", emailAddress: "real@realdomain.com", description: "" },
    ]);
    expect(s.B_connections.dead).toBe(1);
    expect(s.C_newsletter.dead).toBe(1);
    expect(s.A_emailable.dead).toBe(1);
    expect(s.B_connections.untouched).toBe(0);
    expect(s.C_newsletter.untouched).toBe(0);
    expect(s.A_emailable.untouched).toBe(0);
  });
});
