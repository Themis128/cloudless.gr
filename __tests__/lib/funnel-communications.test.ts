/**
 * funnel-communications.ts — per-lead touch log: kind classification,
 * note joining, ordering (touched first), and the untouched fallback.
 */
import { describe, expect, it } from "vitest";
import { buildLeadCommunications, classifyTouchKind } from "@/lib/funnel-communications";

const conn = "tier:hot | LinkedIn connection export 2026-11-25 | Position: CTO";

describe("classifyTouchKind", () => {
  it("recognizes both LinkedIn lanes", () => {
    expect(classifyTouchKind("Connections nurture (contacted via LinkedIn sidecar).")).toBe(
      "linkedin_connections"
    );
    expect(classifyTouchKind("Newsletter nurture (contacted via LinkedIn sidecar).")).toBe(
      "linkedin_newsletter"
    );
  });

  it("recognizes both email lanes", () => {
    expect(classifyTouchKind('Email campaign sent: "SMB offer validation" — subject: hi')).toBe(
      "email_campaign"
    );
    expect(classifyTouchKind("Email nurture sent: leak_lesson — subject: s")).toBe("email_nurture");
  });
  it("falls back to crm_note/other", () => {
    expect(classifyTouchKind("called them yesterday")).toBe("crm_note");
    expect(classifyTouchKind("")).toBe("other");
    expect(classifyTouchKind(null)).toBe("other");
  });
});

describe("buildLeadCommunications", () => {
  const leads = [
    { id: "l1", firstName: "Hot", lastName: "One", status: "In Process", description: conn },
    { id: "l2", firstName: "Fresh", lastName: "Two", status: "New", description: conn },
    {
      id: "l3",
      firstName: "Mail",
      lastName: "Three",
      status: "New",
      emailAddress: "real@realdomain.com",
    },
  ];
  const notes = [
    {
      parentId: "l1",
      post: "Connections nurture (contacted via LinkedIn sidecar).",
      createdAt: "2026-12-07T08:45:00Z",
    },
    {
      parentId: "l1",
      post: "Connections nurture (contacted via LinkedIn sidecar). earlier",
      createdAt: "2026-12-06T08:45:00Z",
    },
    { parentId: "l9", post: "orphan note — no matching lead", createdAt: "2026-12-01T00:00:00Z" },
  ];

  it("joins notes per lead with newest first", () => {
    const out = buildLeadCommunications(leads, notes);
    const hot = out.find((c) => c.leadId === "l1");
    expect(hot?.touchCount).toBe(2);
    expect(hot?.lastTouchAt).toBe("2026-12-07T08:45:00Z");
    expect(hot?.kinds).toEqual(["linkedin_connections"]);
    expect(hot?.touches[0].at).toBe("2026-12-07T08:45:00Z");
  });

  it("marks untouched leads with zero count and no kinds", () => {
    const out = buildLeadCommunications(leads, notes);
    const fresh = out.find((c) => c.leadId === "l2");
    expect(fresh?.touchCount).toBe(0);
    expect(fresh?.lastTouchAt).toBeNull();
    expect(fresh?.kinds).toEqual([]);
  });

  it("sorts touched leads before untouched", () => {
    const out = buildLeadCommunications(leads, notes);
    expect(out[0].leadId).toBe("l1");
    expect(out[0].touchCount).toBeGreaterThan(0);
  });

  it("carries segment classification through", () => {
    const out = buildLeadCommunications(leads, notes);
    expect(out.find((c) => c.leadId === "l1")?.segment).toBe("B");
    expect(out.find((c) => c.leadId === "l3")?.segment).toBe("A");
  });

  it("extracts profile urls and handles empty inputs", () => {
    const withUrl = [
      {
        id: "x",
        firstName: "P",
        status: "New",
        description: "Profile: https://www.linkedin.com/in/foo",
      },
    ];
    const out = buildLeadCommunications(withUrl, []);
    expect(out[0].profileUrl).toBe("https://www.linkedin.com/in/foo");
    expect(buildLeadCommunications([], [])).toEqual([]);
  });

  it("names unnamed leads", () => {
    const out = buildLeadCommunications([{ id: "z", status: "New" }], []);
    expect(out[0].name).toBe("(unnamed)");
  });

  it("skips parentless notes and orders both touched-touched and touched-untouched pairs", () => {
    const leads = [
      { id: "t1", firstName: "Touched", lastName: "One", status: "In Process" },
      { id: "u1", firstName: "Zulu", lastName: "Lead", status: "New" },
      { id: "t2", firstName: "Touched", lastName: "Two", status: "New" },
    ];
    const notes = [
      { post: "parentless note — skipped", createdAt: "2026-12-07T00:00:00Z" },
      { parentId: "t1", post: "email a", createdAt: "2026-12-07T10:00:00Z" },
      { parentId: "t2", post: "email b", createdAt: "2026-12-06T10:00:00Z" },
    ];
    const out = buildLeadCommunications(leads, notes);
    expect(out.map((c) => c.leadId)).toEqual(["t1", "t2", "u1"]);
    expect(out[2].touchCount).toBe(0);
  });
});
