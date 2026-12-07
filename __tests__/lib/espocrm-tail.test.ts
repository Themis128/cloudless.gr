/**
 * espocrm.ts tail coverage — espoFetch 429 Retry-After, espoListAll
 * pagination/stride/error, mapLeadSource via upsertContact payload,
 * upsertContact's 409-resolution chain + phone-retry path,
 * getContact/listCompanies/createLead error branches.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockGetIntegrations } = vi.hoisted(() => ({ mockGetIntegrations: vi.fn() }));

vi.mock("@/lib/integrations", () => ({ getIntegrationsAsync: mockGetIntegrations }));
vi.mock("@/lib/espocrm-cache", () => ({
  ESPO_CACHE_TTL: { list: 60, contact: 60, pipeline: 60 },
  invalidateEspoContactCaches: vi.fn(async () => {}),
  invalidateEspoListCaches: vi.fn(async () => {}),
  readThrough: async (_k: string, _p: unknown, fn: () => Promise<unknown>) => ({
    value: await fn(),
  }),
}));
vi.mock("@/lib/crm-contact-360-shared", () => ({
  isEspoRecordId: (v: unknown) => typeof v === "string" && v.length > 0 && !v.includes(" "),
}));

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
const listResp = (list: unknown[]) => json({ list, total: list.length });
const emailMiss = () => {
  mockFetch.mockResolvedValueOnce(listResp([])).mockResolvedValueOnce(listResp([]));
};

async function lib() {
  return await import("@/lib/espocrm");
}

beforeEach(() => {
  vi.clearAllMocks();
  mockFetch.mockReset();
  vi.resetModules();
  mockGetIntegrations.mockResolvedValue({
    ESPOCRM_BASE_URL: "https://espo.example",
    ESPOCRM_API_KEY: "k",
  });
});

describe("espoFetch retries", () => {
  it("honours Retry-After on 429 then succeeds", async () => {
    const { listLeads } = await lib();
    mockFetch
      .mockResolvedValueOnce(json({}, 429, { "Retry-After": "1" }))
      .mockResolvedValueOnce(listResp([{ id: "c1" }]));
    const out = await listLeads(5);
    expect(out).toEqual([{ id: "c1" }]);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  }, 15_000);

  it("skips the sleep for out-of-range Retry-After values", async () => {
    const { listLeads } = await lib();
    mockFetch
      .mockResolvedValueOnce(json({}, 429, { "Retry-After": "999" }))
      .mockResolvedValueOnce(listResp([{ id: "c1" }]));
    expect(await listLeads(5)).toEqual([{ id: "c1" }]);
  });

  it("throws the last error after MAX_RETRIES on persistent failures", async () => {
    const { listLeads } = await lib();
    mockFetch.mockRejectedValue(new Error("conn dead"));
    // 3 attempts → returns [] via caller's catch
    expect(await listLeads(5)).toEqual([]);
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });
});

describe("espoListAll stride + error", () => {
  it("walks a full page then a partial page", async () => {
    const { listNewsletterSubscribers } = await lib();
    const page1 = Array.from({ length: 100 }, (_, i) => ({ emailAddress: `u${i}@x` }));
    mockFetch
      .mockResolvedValueOnce(listResp(page1))
      .mockResolvedValueOnce(listResp([{ emailAddress: "last@x" }]));
    const out = await listNewsletterSubscribers();
    expect(out).toHaveLength(101);
    expect(String(mockFetch.mock.calls[1][0])).toContain("offset=100");
  });

  it("force-selects id so the dedupe key survives the projection", async () => {
    const { listNewsletterSubscribers } = await lib();
    mockFetch.mockResolvedValueOnce(listResp([]));
    await listNewsletterSubscribers();
    expect(String(mockFetch.mock.calls[0][0])).toContain("select=emailAddress%2Cid");
  });

  it("dedupes rows re-read across page boundaries by id", async () => {
    // createdAt ties + an insert mid-walk shift desc-ordered pages forward,
    // re-reading the tail row of page 1 at the head of page 2. The id dedupe
    // must collapse the duplicate so funnel counts stay exact (sentry).
    const { listNewsletterSubscribers } = await lib();
    const page1 = Array.from({ length: 100 }, (_, i) => ({
      id: `c${i}`,
      emailAddress: `u${i}@x`,
    }));
    mockFetch.mockResolvedValueOnce(listResp(page1)).mockResolvedValueOnce(
      listResp([
        { id: "c99", emailAddress: "u99@x" }, // re-read across the boundary
        { id: "c100", emailAddress: "new@x" },
      ])
    );
    const out = await listNewsletterSubscribers();
    expect(out).toHaveLength(101);
    expect(out.filter((e) => e === "u99@x")).toHaveLength(1);
  });

  it("propagates a non-retryable page error to the caller's catch", async () => {
    const { getDealsByStage } = await lib();
    mockFetch.mockResolvedValueOnce(json({}, 400));
    expect(await getDealsByStage()).toEqual({});
  });
});

describe("upsertContact", () => {
  const contact = { email: "new@x.co", firstname: "New", message: "hi" };

  it("creates a contact with mapped leadSource values", async () => {
    const { upsertContact } = await lib();
    for (const [src, want] of [
      ["website_contact_form", "Web Site"],
      ["newsletter_signup", "Email"],
      ["custom_src", "custom_src"],
    ] as const) {
      emailMiss();
      mockFetch.mockResolvedValueOnce(json({ id: `id-${src}` }));
      const id = await upsertContact({ ...contact, lead_source: src });
      expect(id).toBe(`id-${src}`);
      const body = JSON.parse(mockFetch.mock.calls.at(-1)![1].body as string);
      expect(body.leadSource).toBe(want);
    }
  });

  it("PUTs the payload when the contact already exists", async () => {
    const { upsertContact } = await lib();
    mockFetch.mockResolvedValueOnce(listResp([{ id: "c1" }])).mockResolvedValueOnce(json({}));
    expect(await upsertContact(contact)).toBe("c1");
    expect(mockFetch.mock.calls[1][1].method).toBe("PUT");
  });

  it("409: resolves the matching email from the conflict array", async () => {
    const { upsertContact } = await lib();
    emailMiss();
    mockFetch
      .mockResolvedValueOnce(
        json(
          [
            { id: "dup1", emailAddress: "other@x" },
            { id: "dup2", emailAddress: "new@x.co" },
          ],
          409
        )
      )
      .mockResolvedValueOnce(json({}));
    expect(await upsertContact(contact)).toBe("dup2");
    expect(mockFetch.mock.calls.at(-1)![1].method).toBe("PUT");
  });

  it("409: strips +alias when matching the conflict array", async () => {
    const { upsertContact } = await lib();
    mockFetch
      .mockResolvedValueOnce(listResp([]))
      .mockResolvedValueOnce(listResp([]))
      .mockResolvedValueOnce(listResp([])) // base email candidates also miss
      .mockResolvedValueOnce(listResp([]))
      .mockResolvedValueOnce(json([{ id: "d1", emailAddress: "new@x.co" }], 409))
      .mockResolvedValueOnce(json({}));
    expect(await upsertContact({ ...contact, email: "new+tag@x.co" })).toBe("d1");
  });

  it("409: falls back to email search, then to the first conflict contact", async () => {
    const { upsertContact } = await lib();
    // conflict array has a different email; email search finds the real contact
    emailMiss();
    mockFetch
      .mockResolvedValueOnce(json([{ id: "stranger", emailAddress: "other@x" }], 409))
      .mockResolvedValueOnce(listResp([{ id: "real" }])) // findContactByEmail hit
      .mockResolvedValueOnce(json({}));
    expect(await upsertContact(contact)).toBe("real");

    // email search also misses → use first conflict contact
    mockFetch.mockClear();
    emailMiss();
    mockFetch
      .mockResolvedValueOnce(json([{ id: "first", emailAddress: "other@x" }], 409))
      .mockResolvedValueOnce(listResp([]))
      .mockResolvedValueOnce(listResp([])) // search + textFilter miss
      .mockResolvedValueOnce(json({}));
    expect(await upsertContact(contact)).toBe("first");
  });

  it("409: returns null when nothing resolves", async () => {
    const { upsertContact } = await lib();
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    emailMiss();
    mockFetch
      .mockResolvedValueOnce(json("not json array", 409))
      .mockResolvedValueOnce(listResp([]))
      .mockResolvedValueOnce(listResp([]));
    expect(await upsertContact(contact)).toBeNull();
    expect(err).toHaveBeenCalledWith(
      expect.stringContaining("could not resolve"),
      expect.anything()
    );
    err.mockRestore();
  });

  it("retries without phone when the create rejects phoneNumber", async () => {
    const { upsertContact } = await lib();
    emailMiss();
    mockFetch
      .mockResolvedValueOnce(new Response('{"error":"phoneNumber invalid"}', { status: 400 }))
      .mockResolvedValueOnce(json({ id: "nophone" }));
    expect(await upsertContact({ ...contact, phone: "+30 210 1234567" })).toBe("nophone");
    const retryBody = JSON.parse(mockFetch.mock.calls.at(-1)![1].body as string);
    expect(retryBody.phoneNumber).toBeUndefined();
  });

  it("phone retry 409: resolves via conflict contact then email search", async () => {
    const { upsertContact } = await lib();
    // conflict contact wins
    emailMiss();
    mockFetch
      .mockResolvedValueOnce(new Response("phoneNumber bad", { status: 400 }))
      .mockResolvedValueOnce(json([{ id: "rdup" }], 409))
      .mockResolvedValueOnce(json({}));
    expect(await upsertContact({ ...contact, phone: "+302101234567" })).toBe("rdup");

    // non-JSON 409 → email-search fallback wins
    mockFetch.mockClear();
    emailMiss();
    mockFetch
      .mockResolvedValueOnce(new Response("phoneNumber bad", { status: 400 }))
      .mockResolvedValueOnce(new Response("<html>conflict</html>", { status: 409 }))
      .mockResolvedValueOnce(listResp([{ id: "byemail" }]))
      .mockResolvedValueOnce(json({}));
    expect(await upsertContact({ ...contact, phone: "+302101234567" })).toBe("byemail");

    // nothing resolves → null + error
    mockFetch.mockClear();
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    emailMiss();
    mockFetch
      .mockResolvedValueOnce(new Response("phoneNumber bad", { status: 400 }))
      .mockResolvedValueOnce(json([], 409))
      .mockResolvedValueOnce(listResp([]))
      .mockResolvedValueOnce(listResp([]));
    expect(await upsertContact({ ...contact, phone: "+302101234567" })).toBeNull();
    expect(err).toHaveBeenCalledWith(
      expect.stringContaining("could not resolve"),
      expect.anything()
    );
    err.mockRestore();
  });

  it("non-409, non-phone create failure logs + returns null", async () => {
    const { upsertContact } = await lib();
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    emailMiss();
    mockFetch.mockResolvedValueOnce(new Response("boom", { status: 400 }));
    expect(await upsertContact(contact)).toBeNull();
    expect(err).toHaveBeenCalledWith(expect.stringContaining("create failed"), 400, "boom");
    err.mockRestore();
  });

  it("with a phone, a non-phone create failure still logs the EspoCRM error body", async () => {
    // Regression: the body was read for the phoneNumber check and then read
    // again for the log, which yielded "" on the already-consumed Response.
    const { upsertContact } = await lib();
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    emailMiss();
    mockFetch.mockResolvedValueOnce(new Response('{"error":"lastName required"}', { status: 400 }));
    expect(await upsertContact({ ...contact, phone: "+302101234567" })).toBeNull();
    expect(mockFetch).toHaveBeenCalledTimes(3); // no phone-less retry
    expect(err).toHaveBeenCalledWith(
      expect.stringContaining("create failed"),
      400,
      '{"error":"lastName required"}'
    );
    err.mockRestore();
  });

  it("phone retry that fails without a 409 logs the retry's own error body", async () => {
    const { upsertContact } = await lib();
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    emailMiss();
    mockFetch
      .mockResolvedValueOnce(new Response("phoneNumber bad", { status: 400 }))
      .mockResolvedValueOnce(new Response("retry exploded", { status: 422 }));
    expect(await upsertContact({ ...contact, phone: "+302101234567" })).toBeNull();
    expect(err).toHaveBeenCalledWith(
      expect.stringContaining("create failed"),
      422,
      "retry exploded"
    );
    err.mockRestore();
  });
});

describe("misc error branches", () => {
  it("getContact swallows fetch errors", async () => {
    const { getContact } = await lib();
    mockFetch.mockRejectedValueOnce(new Error("down"));
    expect(await getContact("c1")).toBeNull();
  });

  it("listCompanies: !ok and throw degrade to []", async () => {
    const { listCompanies } = await lib();
    mockFetch.mockResolvedValueOnce(json({}, 400));
    expect(await listCompanies()).toEqual([]);
    mockFetch.mockRejectedValueOnce(new Error("down"));
    expect(await listCompanies()).toEqual([]);
  });

  it("createLead logs + nulls on a non-retryable POST failure", async () => {
    const { createLead } = await lib();
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    mockFetch
      .mockResolvedValueOnce(listResp([])) // dedup search
      .mockResolvedValueOnce(json({}, 400)); // create
    expect(await createLead({ emailAddress: "l@x" })).toBeNull();
    expect(err).toHaveBeenCalledWith(expect.stringContaining("createLead failed"), 400);
    err.mockRestore();
  });
});

describe("deleteContact", () => {
  it("DELETEs the contact and returns true on success", async () => {
    const { deleteContact } = await lib();
    mockFetch.mockResolvedValueOnce(json({}, 200));
    expect(await deleteContact("abc123def45678901")).toBe(true);
    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe("https://espo.example/api/v1/Contact/abc123def45678901");
    expect(init.method).toBe("DELETE");
  });

  it("returns false on 404", async () => {
    const { deleteContact } = await lib();
    mockFetch.mockResolvedValueOnce(json({}, 404));
    expect(await deleteContact("abc123def45678901")).toBe(false);
  });

  it("returns false when the request keeps failing", async () => {
    const { deleteContact } = await lib();
    mockFetch.mockRejectedValue(new Error("conn dead"));
    expect(await deleteContact("abc123def45678901")).toBe(false);
  });
});

describe("espoDateToMs", () => {
  it("parses EspoCRM space-separated UTC datetimes", async () => {
    const { espoDateToMs } = await lib();
    expect(espoDateToMs("2026-11-17 19:53:03")).toBe(Date.UTC(2026, 10, 17, 19, 53, 3));
  });

  it("parses ISO-8601 input unchanged", async () => {
    const { espoDateToMs } = await lib();
    const iso = "2026-11-17T19:53:03.000Z";
    expect(espoDateToMs(iso)).toBe(Date.parse(iso));
  });

  it("returns null for missing or garbage input", async () => {
    const { espoDateToMs } = await lib();
    expect(espoDateToMs(undefined)).toBeNull();
    expect(espoDateToMs("")).toBeNull();
    expect(espoDateToMs("not a date")).toBeNull();
  });

  it("same-day space-format compares correctly against an ISO cutoff", async () => {
    const { espoDateToMs } = await lib();
    const created = espoDateToMs("2026-12-04 23:59:59");
    const since = espoDateToMs("2026-12-04T00:00:00.000Z");
    expect(created).not.toBeNull();
    expect(since).not.toBeNull();
    expect(created! >= since!).toBe(true);
  });
});

describe("listAllLeadNotes", () => {
  it("fetches Post notes for leads, newest first", async () => {
    const { listAllLeadNotes } = await lib();
    mockFetch.mockResolvedValueOnce(
      listResp([{ id: "n1", parentId: "l1", post: "hi", createdAt: "2026-01-01 00:00:00" }])
    );
    const out = await listAllLeadNotes();
    expect(out).toEqual([
      { id: "n1", parentId: "l1", post: "hi", createdAt: "2026-01-01 00:00:00" },
    ]);
    const url = new URL(mockFetch.mock.calls[0][0] as string);
    expect(url.searchParams.get("where[0][value]")).toBe("Lead");
    expect(url.searchParams.get("where[1][attribute]")).toBe("type");
    expect(url.searchParams.get("where[1][value]")).toBe("Post");
  });
  it("rethrows real fetch failures instead of reporting an empty log", async () => {
    const { listAllLeadNotes } = await lib();
    mockFetch.mockRejectedValue(new Error("espo down"));
    await expect(listAllLeadNotes()).rejects.toThrow("espo down");
  }, 15_000);
  it("degrades to [] only when EspoCRM is not configured", async () => {
    const { listAllLeadNotes } = await lib();
    mockGetIntegrations.mockResolvedValueOnce({});
    await expect(listAllLeadNotes()).resolves.toEqual([]);
  });
});
