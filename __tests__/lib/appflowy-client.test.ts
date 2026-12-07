import { describe, it, expect, beforeEach, vi } from "vitest";

/**
 * Real-code tests for src/lib/appflowy.ts — the AppFlowy Cloud HTTP client.
 *
 * Fakes only at the boundaries: `@/lib/ssm-config` getConfig and global fetch.
 * The full client logic (GoTrue token caching, HS256 service-JWT signing,
 * folder flattening, collab-string extraction, fallbacks, error classes)
 * executes for real.
 */

const getConfig = vi.fn();
vi.mock("@/lib/ssm-config", () => ({ getConfig }));

const BASE = "https://appflowy.test";
const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

function jsonRes(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  } as Response;
}

type Mod = typeof import("@/lib/appflowy");

async function load(cfg: Record<string, string>): Promise<Mod> {
  vi.resetModules();
  getConfig.mockResolvedValue(cfg);
  return import("@/lib/appflowy");
}

const USER_CFG = { APPFLOWY_API_URL: BASE, APPFLOWY_EMAIL: "u@x.co", APPFLOWY_PASSWORD: "pw" };
const JWT_CFG = {
  APPFLOWY_API_URL: BASE,
  APPFLOWY_JWT_SECRET: "jwt-secret",
  APPFLOWY_USER_UUID: "u-uuid",
  APPFLOWY_EMAIL: "u@x.co",
};

function tokenOk(token = "tok-1") {
  return jsonRes({ access_token: token, expires_in: 3600 });
}

function workspaceBody(n = 2) {
  return {
    data: Array.from({ length: n }, (_, i) => ({
      workspace_id: `w${i}`,
      workspace_name: `W${i}`,
      owner_uid: i,
      member_count: 1,
      created_at: "2026",
    })),
  };
}

beforeEach(() => {
  mockFetch.mockReset();
  getConfig.mockReset();
});

describe("config + health", () => {
  it("isAppFlowyConfigured is false without base URL or credentials", async () => {
    const m = await load({});
    expect(await m.isAppFlowyConfigured()).toBe(false);
    await expect(m.listAllUsers()).resolves.toEqual([]);
    expect(m.AppFlowyNotConfiguredError).toBeDefined();
  });

  it("isAppFlowyConfigured true with user creds or jwt secret", async () => {
    expect(await (await load(USER_CFG)).isAppFlowyConfigured()).toBe(true);
    expect(await (await load(JWT_CFG)).isAppFlowyConfigured()).toBe(true);
  });

  it("pingAppFlowyHealth hits /api/health unauthenticated and degrades on errors", async () => {
    const m = await load(USER_CFG);
    mockFetch.mockResolvedValueOnce(jsonRes({ ok: true }));
    expect(await m.pingAppFlowyHealth()).toBe(true);
    const url = mockFetch.mock.calls[0]![0] as string;
    expect(url).toBe(`${BASE}/api/health`);
    mockFetch.mockResolvedValueOnce(jsonRes("x", 503));
    expect(await m.pingAppFlowyHealth()).toBe(false);
    mockFetch.mockRejectedValueOnce(new Error("net"));
    expect(await m.pingAppFlowyHealth()).toBe(false);
    expect(await (await load({})).pingAppFlowyHealth()).toBe(false);
  });

  it("getAppFlowySummary reports unconfigured without fetching", async () => {
    const m = await load({});
    expect(await m.getAppFlowySummary()).toEqual({
      configured: false,
      healthy: false,
      workspaceCount: 0,
      userCount: 0,
    });
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

describe("auth: GoTrue user token + service JWT", () => {
  it("password grant goes to /gotrue/token?grant_type=password and caches the token", async () => {
    const m = await load(USER_CFG);
    mockFetch
      .mockResolvedValueOnce(tokenOk("tok-a"))
      .mockResolvedValueOnce(jsonRes({ data: [] }))
      .mockResolvedValueOnce(jsonRes({ data: [] }));
    await m.listAllUsers();
    await m.listAllUsers(); // second call reuses the cached token

    const tokenCalls = mockFetch.mock.calls.filter((c) => String(c[0]).includes("/gotrue/token"));
    expect(tokenCalls).toHaveLength(1);
    expect(String(tokenCalls[0]![0])).toBe(`${BASE}/gotrue/token?grant_type=password`);
    const init = tokenCalls[0]![1] as RequestInit;
    expect(JSON.parse(init.body as string)).toEqual({ email: "u@x.co", password: "pw" });
    // /api/* calls carry the user token
    const apiCall = mockFetch.mock.calls.find((c) => String(c[0]).includes("/api/admin/user"));
    expect((apiCall![1] as RequestInit).headers).toMatchObject({ Authorization: "Bearer tok-a" });
  });

  it("GoTrue error becomes AppFlowyApiError", async () => {
    const m = await load(USER_CFG);
    mockFetch.mockResolvedValueOnce(jsonRes("bad grant", 400));
    await expect(m.listAllUsers()).rejects.toThrow(/AppFlowy API error 400/);
  });

  it("GoTrue response without access_token throws", async () => {
    const m = await load(USER_CFG);
    mockFetch.mockResolvedValueOnce(jsonRes({}));
    await expect(m.listAllUsers()).rejects.toThrow(/missing access_token/);
  });

  it("service JWT path signs HS256 with the full GoTrue claim set when no user creds", async () => {
    const m = await load(JWT_CFG);
    mockFetch.mockResolvedValueOnce(jsonRes({ data: [] }));
    await m.listAllUsers();
    const auth = (mockFetch.mock.calls[0]![1] as RequestInit).headers as Record<string, string>;
    const [head, body, sig] = auth.Authorization.replace("Bearer ", "").split(".");
    const dec = (s: string) =>
      JSON.parse(Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString());
    expect(dec(head).alg).toBe("HS256");
    expect(dec(body)).toMatchObject({ role: "authenticated", sub: "u-uuid", email: "u@x.co" });
    expect(sig).toMatch(/^[A-Za-z0-9_-]+$/);
  });
});

describe("workspaces / users / views", () => {
  it("listAllWorkspaces uses the user API then caches for 60s", async () => {
    const m = await load(USER_CFG);
    mockFetch.mockResolvedValueOnce(tokenOk()).mockResolvedValueOnce(jsonRes(workspaceBody(3)));
    const ws = await m.listAllWorkspaces();
    expect(ws).toHaveLength(3);
    mockFetch.mockClear();
    expect(await m.listAllWorkspaces()).toHaveLength(3); // cache hit
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("listAllWorkspaces falls back to /admin/workspace when user path 404s", async () => {
    const m = await load(JWT_CFG);
    mockFetch
      .mockResolvedValueOnce(jsonRes("nf", 404))
      .mockResolvedValueOnce(jsonRes(workspaceBody(1)));
    expect(await m.listAllWorkspaces()).toHaveLength(1);
    expect(String(mockFetch.mock.calls[1]![0])).toContain("/api/admin/workspace");
  });

  it("listAllViewsDeep flattens nested folder trees, dedupes, and caches", async () => {
    const m = await load(USER_CFG);
    const tree = {
      view: { view_id: "root", name: "Root", layout: 1 },
      children: [
        { view_id: "v1", name: "Doc A" },
        {
          view_id: "v2",
          name: "Folder",
          has_children: true,
          children: [{ view_id: "v3", name: "Deep" }],
        },
        { view_id: "v1", name: "Doc A" },
      ],
    };
    mockFetch.mockResolvedValueOnce(tokenOk()).mockResolvedValueOnce(jsonRes({ data: tree }));
    const views = await m.listAllViewsDeep("w1");
    expect(views.map((v) => v.view_id).sort()).toEqual(["root", "v1", "v2", "v3"]);
    expect(views.find((v) => v.view_id === "v2")!.type).toBe("folder");
    expect(views.find((v) => v.view_id === "v1")!.type).toBe("document");
    mockFetch.mockClear();
    await m.listAllViewsDeep("w1"); // cached
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("listAllViewsDeep treats fresh-workspace 404 as empty and falls back to admin on other errors", async () => {
    const m = await load(JWT_CFG);
    mockFetch.mockResolvedValueOnce(jsonRes("nf", 404));
    expect(await m.listAllViewsDeep("w-fresh")).toEqual([]);
    mockFetch.mockReset();
    mockFetch
      .mockResolvedValueOnce(jsonRes("boom", 500))
      .mockResolvedValueOnce(jsonRes({ data: [{ view_id: "a", name: "A" }] }));
    expect(await m.listAllViewsDeep("w2")).toHaveLength(1);
    expect(String(mockFetch.mock.calls[1]![0])).toContain("/api/admin/workspace/w2/views");
  });

  it("searchDocuments filters by name and returns [] unconfigured", async () => {
    const m = await load(USER_CFG);
    expect(await m.searchDocuments("w", "  ")).toEqual([]);
    mockFetch.mockResolvedValueOnce(tokenOk()).mockResolvedValueOnce(
      jsonRes({
        data: {
          view: { view_id: "r", name: "R" },
          children: [
            { view_id: "x", name: "Guide A" },
            { view_id: "y", name: "Other" },
          ],
        },
      })
    );
    const hits = await m.searchDocuments("w-s", "guide");
    expect(hits.map((v) => v.view_id)).toEqual(["x"]);
  });

  it("getWorkspaceFolder returns the tree, null on 404, and rethrows real errors", async () => {
    const m = await load(JWT_CFG);
    mockFetch.mockResolvedValueOnce(jsonRes({ data: { view_id: "root", name: "R", layout: 1 } }));
    expect((await m.getWorkspaceFolder("w"))?.view_id).toBe("root");
    mockFetch.mockResolvedValueOnce(jsonRes("nf", 404));
    expect(await m.getWorkspaceFolder("w")).toBeNull();
    mockFetch.mockResolvedValueOnce(jsonRes("err", 500));
    await expect(m.getWorkspaceFolder("w")).rejects.toThrow(/500/);
  });
});

describe("documents + collab extraction", () => {
  it("getDocument preferCollabJson reads ordered structured blocks and CMS metadata", async () => {
    const m = await load(USER_CFG);
    const payload = {
      data: {
        collab: {
          document: {
            page_id: "root",
            blocks: {
              root: { id: "root", ty: "page", children: "rootChildren", parent: "" },
              dateBlock: {
                id: "dateBlock",
                ty: "paragraph",
                children: "dateChildren",
                external_id: "dateText",
                parent: "root",
                data: "{}",
              },
              bodyBlock: {
                id: "bodyBlock",
                ty: "paragraph",
                children: "bodyChildren",
                external_id: "bodyText",
                parent: "root",
                data: "{}",
              },
            },
            meta: {
              children_map: {
                rootChildren: ["dateBlock", "bodyBlock"],
                dateChildren: [],
                bodyChildren: [],
              },
              text_map: {
                dateText: "Date: 2026-03-28",
                bodyText: "Body text with a complete apostrophe sentence.",
              },
            },
          },
        },
      },
    };
    mockFetch.mockResolvedValueOnce(tokenOk()).mockResolvedValueOnce(jsonRes(payload));

    const doc = (await m.getDocument("w", "v", { preferCollabJson: true })) as { text: string };
    expect(String(mockFetch.mock.calls[1]![0])).toContain(
      "/api/workspace/v1/w/collab/v/json?collab_type=0"
    );
    expect(doc.text).toContain("**Date**: 2026-03-28");
    expect(doc.text).toContain("Body text with a complete apostrophe sentence.");
    expect(doc.text.indexOf("**Date**")).toBeLessThan(doc.text.indexOf("Body text"));
  });

  it("getDocument preferCollabJson falls back to page-view when the collab document renders empty", async () => {
    const m = await load(USER_CFG);
    const collab = Buffer.from("**Name**: Fallback Doc'junk", "latin1");
    mockFetch
      .mockResolvedValueOnce(tokenOk())
      .mockResolvedValueOnce(jsonRes({ data: { collab: { document: "malformed" } } }))
      .mockResolvedValueOnce(
        jsonRes({
          data: {
            view: { view_id: "v", name: "V" },
            data: { encoded_collab: Array.from(collab) },
          },
        })
      );

    const doc = (await m.getDocument("w", "v", { preferCollabJson: true })) as {
      text: string;
    };
    expect(doc.text).toContain("Fallback Doc");
  });

  it("getDocument preferCollabJson parses JSON-serialized text_map deltas", async () => {
    const m = await load(USER_CFG);
    const payload = {
      data: {
        collab: {
          document: {
            page_id: "root",
            blocks: {
              root: { id: "root", ty: "page", children: "rootChildren", parent: "" },
              bodyBlock: {
                id: "bodyBlock",
                ty: "paragraph",
                children: "bodyChildren",
                external_id: "bodyText",
                parent: "root",
                data: "{}",
              },
            },
            meta: {
              children_map: { rootChildren: ["bodyBlock"], bodyChildren: [] },
              text_map: {
                bodyText: JSON.stringify([{ insert: "Delta body text." }]),
              },
            },
          },
        },
      },
    };
    mockFetch.mockResolvedValueOnce(tokenOk()).mockResolvedValueOnce(jsonRes(payload));

    const doc = (await m.getDocument("w", "v", { preferCollabJson: true })) as {
      text: string;
    };
    expect(doc.text).toContain("Delta body text.");
    expect(doc.text).not.toContain('"insert"');
  });

  it("getDocument preferCollabJson renders all block types, nesting, and text_map shapes", async () => {
    const m = await load(USER_CFG);
    const block = (
      id: string,
      ty: string,
      external_id: string | null,
      parent: string,
      children: string | null = null,
      data: unknown = "{}"
    ) => ({ id, ty, external_id, parent, children, data });
    const payload = {
      data: {
        collab: {
          document: {
            page_id: "root",
            blocks: {
              root: block("root", "page", null, "", "rootCh"),
              h: block("h", "heading", "hT", "root", null, { level: 1 }),
              q: block("q", "quote", "qT", "root"),
              b: block("b", "bulleted", "bT", "root", "bCh"),
              n: block("n", "numbered", "nT", "root"),
              // "Note" is not a CMS field — it must render unbolded.
              // (defined below via text_map)
              t1: block("t1", "todo", "t1T", "root", null, { checked: true }),
              t2: block("t2", "todo", "t2T", "root", null, "not-json"),
              c: block("c", "code", "cT", "root"),
              d: block("d", "divider", null, "root"),
              empty: block("empty", "paragraph", null, "root", null, ""),
              z: block("z", "paragraph", "zT", "root"),
              p: block("p", "paragraph", "pT", "b", null, '{"x":1}'),
            },
            meta: {
              children_map: {
                // "ghost" resolves to no block; "q" repeats to hit `seen`.
                rootCh: ["h", "q", "b", "n", "t1", "t2", "c", "d", "empty", "z", "ghost", "q"],
                bCh: ["p"],
              },
              text_map: {
                hT: "Title Heading",
                qT: [{ insert: "Quote text" }],
                bT: { insert: "Bullet item" },
                nT: { delta: [{ insert: "Note: numbered item" }] },
                t1T: "Done task",
                t2T: "Open task",
                cT: "code line",
                pT: JSON.stringify([{ insert: "Nested para" }]),
                // Object without insert/delta keys — renders as empty text.
                zT: { foo: 1 },
              },
            },
          },
        },
      },
    };
    mockFetch.mockResolvedValueOnce(tokenOk()).mockResolvedValueOnce(jsonRes(payload));

    const doc = (await m.getDocument("w", "v", { preferCollabJson: true })) as {
      text: string;
    };
    expect(doc.text).toContain("# Title Heading");
    expect(doc.text).toContain("> Quote text");
    expect(doc.text).toContain("- Bullet item");
    expect(doc.text).toContain("1. Note: numbered item");
    expect(doc.text).toContain("- [x] Done task");
    expect(doc.text).toContain("- [ ] Open task");
    expect(doc.text).toContain("```\ncode line\n```");
    expect(doc.text).toContain("---");
    expect(doc.text).toContain("  Nested para");
    expect(doc.text.indexOf("Bullet item")).toBeLessThan(doc.text.indexOf("Nested para"));
  });

  it("getDocument preferCollabJson only bolds CMS fields inside the leading metadata block", async () => {
    const m = await load(USER_CFG);
    const block = (
      id: string,
      ty: string,
      external_id: string | null,
      parent: string,
      children: string | null = null
    ) => ({ id, ty, external_id, parent, children, data: "{}" });
    const payload = {
      data: {
        collab: {
          document: {
            page_id: "root",
            blocks: {
              root: block("root", "page", null, "", "ch"),
              // Leading heading + `---` fence + `_Notion…_` note are all
              // transparent inside the header; fields after them bold.
              head: block("head", "heading", "headT", "root"),
              div: block("div", "divider", null, "root"),
              note: block("note", "paragraph", "noteT", "root"),
              // Non-canonical casing still bolds — emitted with the
              // canonical key so the parser's normalizeMetadataKey matches.
              lc: block("lc", "paragraph", "lcT", "root"),
              name: block("name", "paragraph", "nameT", "root"),
              // A heading AFTER a field closes the header — a `Key: value`
              // line beyond it is body prose, not metadata.
              sect: block("sect", "heading", "sectT", "root"),
              late: block("late", "paragraph", "lateT", "root"),
              body: block("body", "paragraph", "bodyT", "root"),
              // Mid-body `Key: value` prose must NOT be bolded into a field.
              prose: block("prose", "paragraph", "proseT", "root"),
              // Literal JSON-looking strings that aren't deltas must survive.
              weird: block("weird", "paragraph", "weirdT", "root"),
            },
            meta: {
              children_map: {
                ch: ["head", "div", "note", "lc", "name", "sect", "late", "body", "prose", "weird"],
              },
              text_map: {
                headT: "Doc Heading",
                sectT: "Section",
                lateT: "Status: Published",
                noteT: "_Notion page ID: abc123_",
                lcT: "excerpt: Short summary",
                // Soft break inside one block — each visual line is a field.
                nameT: "Name: Doc Title\nSlug: soft-slug",
                bodyT: "Body line.",
                proseT: "Status: draft notes for later",
                weirdT: "[]",
              },
            },
          },
        },
      },
    };
    mockFetch.mockResolvedValueOnce(tokenOk()).mockResolvedValueOnce(jsonRes(payload));

    const doc = (await m.getDocument("w", "v", { preferCollabJson: true })) as {
      text: string;
    };
    expect(doc.text).toContain("**Excerpt**: Short summary");
    expect(doc.text).toContain("**Name**: Doc Title");
    expect(doc.text).toContain("**Slug**: soft-slug");
    expect(doc.text).toContain("Status: Published");
    expect(doc.text).toContain("Status: draft notes for later");
    expect(doc.text).not.toContain("**Status**");
    // "[]" is valid JSON but not a delta — it must render literally.
    expect(doc.text).toContain("[]");
  });

  it("getDocument preferCollabJson falls back to parent-ordering and tolerates odd text_map values", async () => {
    const m = await load(USER_CFG);
    const block = (
      id: string,
      ty: string,
      external_id: string | null,
      parent: string,
      children: string | null = null,
      data: unknown = "{}"
    ) => ({ id, ty, external_id, parent, children, data });
    const payload = {
      data: {
        collab: {
          document: {
            // No page_id and no root children key — exercises the
            // find-by-type + parent-filter ordering fallbacks.
            blocks: {
              pg: block("pg", "page", null, "", "pgCh"),
              a: block("a", "paragraph", "aT", "pg"),
              b2: block("b2", "paragraph", "bT", "pg"),
            },
            meta: {
              // Non-array children_map value → childIds early return, then
              // the parent-filter ordering fallback takes over.
              children_map: { pgCh: "not-an-array" },
              text_map: {
                aT: "[unclosed json",
                bT: [{ insert: { insert: "deep" } }, " tail", 42, { insert: null }],
              },
            },
          },
        },
      },
    };
    mockFetch.mockResolvedValueOnce(tokenOk()).mockResolvedValueOnce(jsonRes(payload));

    const doc = (await m.getDocument("w", "v", { preferCollabJson: true })) as {
      text: string;
    };
    expect(doc.text).toContain("[unclosed json");
    expect(doc.text).toContain("deep");
    expect(doc.text).toContain("tail");
    expect(doc.text.indexOf("[unclosed")).toBeLessThan(doc.text.indexOf("deep"));
  });

  it("getDocument preferCollabJson accepts a document at data.document without the collab wrapper", async () => {
    const m = await load(USER_CFG);
    const payload = {
      data: {
        document: {
          page_id: "root",
          blocks: {
            root: { id: "root", ty: "page", children: "c", parent: "" },
            p: {
              id: "p",
              ty: "paragraph",
              children: null,
              external_id: "t",
              parent: "root",
              data: "{}",
            },
          },
          meta: { children_map: { c: ["p"] }, text_map: { t: "Flat doc body." } },
        },
      },
    };
    mockFetch.mockResolvedValueOnce(tokenOk()).mockResolvedValueOnce(jsonRes(payload));
    const doc = (await m.getDocument("w", "v", { preferCollabJson: true })) as {
      text: string;
    };
    expect(doc.text).toContain("Flat doc body.");
  });

  it("getDocument preferCollabJson falls back when the payload has no document at all", async () => {
    const m = await load(USER_CFG);
    const collab = Buffer.from("**Name**: NoDoc'junk", "latin1");
    mockFetch
      .mockResolvedValueOnce(tokenOk())
      .mockResolvedValueOnce(jsonRes({ data: {} }))
      .mockResolvedValueOnce(
        jsonRes({
          data: {
            view: { view_id: "v", name: "V" },
            data: { encoded_collab: Array.from(collab) },
          },
        })
      );
    const doc = (await m.getDocument("w", "v", { preferCollabJson: true })) as {
      text: string;
    };
    expect(doc.text).toContain("NoDoc");
  });

  it.each([
    ["a null payload", null],
    ["a payload without data", {}],
    [
      "a document with no root block",
      {
        data: {
          collab: {
            document: {
              page_id: "missing",
              blocks: {
                p: { id: "p", ty: "paragraph", children: null, parent: "" },
              },
              meta: { children_map: {}, text_map: {} },
            },
          },
        },
      },
    ],
  ])("getDocument preferCollabJson falls back to page-view for %s", async (_label, payload) => {
    const m = await load(USER_CFG);
    const collab = Buffer.from("**Name**: ShapeDoc'junk", "latin1");
    mockFetch
      .mockResolvedValueOnce(tokenOk())
      .mockResolvedValueOnce(jsonRes(payload))
      .mockResolvedValueOnce(
        jsonRes({
          data: {
            view: { view_id: "v", name: "V" },
            data: { encoded_collab: Array.from(collab) },
          },
        })
      );
    const doc = (await m.getDocument("w", "v", { preferCollabJson: true })) as {
      text: string;
    };
    expect(doc.text).toContain("ShapeDoc");
  });

  it("getDocument rethrows AppFlowyNotConfiguredError from the collab-json path", async () => {
    const m = await load({});
    await expect(m.getDocument("w", "v", { preferCollabJson: true })).rejects.toThrow(
      m.AppFlowyNotConfiguredError
    );
  });

  it("getDocument rethrows AppFlowyNotConfiguredError from the page-view path", async () => {
    const m = await load({});
    await expect(m.getDocument("w", "v")).rejects.toThrow(m.AppFlowyNotConfiguredError);
  });

  it("getDocument preferCollabJson falls back to page-view extraction on older AppFlowy builds", async () => {
    const m = await load(USER_CFG);
    const collab = Buffer.from("\x00binary**Name**: Legacy Guide'junk", "latin1");
    mockFetch
      .mockResolvedValueOnce(tokenOk())
      .mockResolvedValueOnce(jsonRes("missing", 404))
      .mockResolvedValueOnce(jsonRes({ data: { data: { encoded_collab: Array.from(collab) } } }));

    const doc = (await m.getDocument("w", "legacy", { preferCollabJson: true })) as {
      text: string;
    };
    expect(doc.text).toContain("**Name**: Legacy Guide");
  });

  it("getDocument preferCollabJson does NOT fall back on transient collab-json failures", async () => {
    const m = await load(USER_CFG);
    mockFetch.mockResolvedValueOnce(tokenOk()).mockResolvedValueOnce(jsonRes("boom", 500));
    // A 5xx must propagate — falling back to the page-view heuristic could
    // cache a degraded metadata-only document for 24h.
    await expect(m.getDocument("w", "v", { preferCollabJson: true })).rejects.toThrow(
      m.AppFlowyApiError
    );
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("getDocument extracts CMS fields from encoded_collab bytes", async () => {
    const m = await load(USER_CFG);
    // CRDT dump shape: **Key**: value' — the value runs until a ' terminator.
    const collab = Buffer.from(
      "\x00binary**Name**: Cloud Guide'junk**Summary**: A short sum'pad",
      "latin1"
    );
    mockFetch.mockResolvedValueOnce(tokenOk()).mockResolvedValueOnce(
      jsonRes({
        data: { view: { view_id: "v", name: "V" }, data: { encoded_collab: Array.from(collab) } },
      })
    );
    const doc = (await m.getDocument("w", "v")) as { text: string };
    expect(doc.text).toContain("**Name**: Cloud Guide");
    expect(doc.text).toContain("**Summary**: A short sum");
  });

  it("getDocument does not fabricate CMS fields from prose keys with distant colons", async () => {
    const m = await load(USER_CFG);
    // "Title" appears in prose followed by a readable gap before the next
    // ':' — the extractor must not fabricate a `**Title**` field from it.
    const collab = Buffer.from(`xx Title ${"a".repeat(60)}: not a field'yy`, "latin1");
    mockFetch.mockResolvedValueOnce(tokenOk()).mockResolvedValueOnce(
      jsonRes({
        data: { view: { view_id: "v", name: "V" }, data: { encoded_collab: Array.from(collab) } },
      })
    );
    const doc = (await m.getDocument("w", "v")) as { text: string };
    expect(doc.text).not.toContain("**Title**");
    expect(doc.text).toContain("Title");
  });

  it("getDocument falls back to printable-string extraction and the admin endpoint", async () => {
    const m = await load(USER_CFG);
    mockFetch.mockResolvedValueOnce(tokenOk()).mockResolvedValueOnce(
      jsonRes({
        data: {
          data: {
            encoded_collab: Buffer.from(
              "paragraph noisy 1234abcd This is a long readable sentence worth keeping",
              "latin1"
            ).toString("base64"),
          },
        },
      })
    );
    const doc = (await m.getDocument("w", "v2")) as { text: string };
    expect(doc.text).toContain("This is a long readable sentence worth keeping");

    // Fresh module: the user-token cache from above would skew call ordering.
    const m2 = await load(JWT_CFG);
    mockFetch.mockReset();
    mockFetch
      .mockResolvedValueOnce(jsonRes("err", 500))
      .mockResolvedValueOnce(jsonRes({ data: { admin: true } }));
    expect(await m2.getDocument("w", "v3")).toEqual({ admin: true });
  });

  it("fetchViewMarkdownMap caches unchanged document revisions and refetches edited ones", async () => {
    const m = await load(USER_CFG);
    const collab = Buffer.from(
      "paragraph noisy 1234abcd This is a long readable sentence worth keeping",
      "latin1"
    ).toString("base64");
    mockFetch.mockImplementation(async (url) => {
      if (String(url).includes("/gotrue/token")) return tokenOk();
      return jsonRes({ data: { data: { encoded_collab: collab } } });
    });
    const view = {
      view_id: "doc-1",
      name: "[Testimonial] Example",
      type: "document" as const,
      last_edited_time: "rev-1",
    };

    await m.fetchViewMarkdownMap("w", [view]);
    const initialCalls = mockFetch.mock.calls.length;
    expect(initialCalls).toBe(2); // GoTrue token + first page-view fetch

    await m.fetchViewMarkdownMap("w", [view]);
    expect(mockFetch.mock.calls.length).toBe(initialCalls);

    await m.fetchViewMarkdownMap("w", [{ ...view, last_edited_time: "rev-2" }]);
    expect(mockFetch.mock.calls.length).toBe(initialCalls + 1);

    const undated = { ...view, view_id: "doc-undated", last_edited_time: "" };
    await m.fetchViewMarkdownMap("w", [undated]);
    const undatedCalls = mockFetch.mock.calls.length;
    await m.fetchViewMarkdownMap("w", [undated]);
    expect(mockFetch.mock.calls.length).toBe(undatedCalls + 1);
  });

  it("does not cache empty document revisions", async () => {
    const m = await load(USER_CFG);
    mockFetch.mockImplementation(async (url) => {
      if (String(url).includes("/gotrue/token")) return tokenOk();
      return jsonRes({ data: { data: { encoded_collab: [] } } });
    });
    const view = {
      view_id: "doc-empty",
      name: "[Testimonial] Empty",
      type: "document" as const,
      last_edited_time: "rev-empty",
    };

    await m.fetchViewMarkdownMap("w", [view]);
    const initialCalls = mockFetch.mock.calls.length;
    await m.fetchViewMarkdownMap("w", [view]);
    expect(mockFetch.mock.calls.length).toBe(initialCalls + 1);
  });

  it("does not cache failed document revision fetches", async () => {
    const m = await load(USER_CFG);
    mockFetch.mockImplementation(async (url) => {
      if (String(url).includes("/gotrue/token")) return tokenOk();
      return jsonRes("upstream down", 500);
    });
    const view = {
      view_id: "doc-failing",
      name: "[Testimonial] Failing",
      type: "document" as const,
      last_edited_time: "rev-failing",
    };

    expect((await m.fetchViewMarkdownMap("w", [view])).get("doc-failing")).toBeNull();
    const initialCalls = mockFetch.mock.calls.length;
    expect(initialCalls).toBe(3); // token + page-view + admin fallback

    expect((await m.fetchViewMarkdownMap("w", [view])).get("doc-failing")).toBeNull();
    expect(mockFetch.mock.calls.length).toBe(initialCalls + 2);
  });

  it("evicts expired revision entries once the document cache exceeds 500 entries", async () => {
    const m = await load(JWT_CFG);
    const collab = Buffer.from(
      "paragraph noisy 1234abcd This is a long readable sentence worth keeping",
      "latin1"
    ).toString("base64");
    mockFetch.mockImplementation(async () =>
      jsonRes({ data: { data: { encoded_collab: collab } } })
    );
    const view = (id: string) => ({
      view_id: id,
      name: `[Testimonial] ${id}`,
      type: "document" as const,
      last_edited_time: "rev-1",
    });
    const startMs = 1_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(startMs);
    try {
      const original = Array.from({ length: 501 }, (_, i) => view(`doc-${i}`));
      await m.fetchViewMarkdownMap("w", original);
      expect(mockFetch.mock.calls.length).toBe(501);

      nowSpy.mockReturnValue(startMs + 24 * 60 * 60 * 1000 + 1);
      await m.fetchViewMarkdownMap("w", [view("doc-trigger")]);
      expect(mockFetch.mock.calls.length).toBe(502);

      await m.fetchViewMarkdownMap("w", [original[0]!]);
      expect(mockFetch.mock.calls.length).toBe(503);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("extractDocText handles text, content arrays, and garbage", async () => {
    const m = await load(JWT_CFG);
    expect(await m.extractDocText({ text: "hi" })).toBe("hi");
    expect(await m.extractDocText({ content: ["a", { text: "b" }] })).toBe("a\nb");
    expect(await m.extractDocText(null)).toBe("");
    expect(await m.extractDocText({})).toBe("");
  });

  it("markdownToHtml converts headings, emphasis, code, and paragraphs", async () => {
    const m = await load(JWT_CFG);
    const html = await m.markdownToHtml("# T\n\n## S\nsome **bold** and `code` and *em*");
    expect(html).toContain("<h1>T</h1>");
    expect(html).toContain("<h2>S</h2>");
    expect(html).toContain("<strong>bold</strong>");
    expect(html).toContain("<code>code</code>");
    expect(html).toContain("<em>em</em>");
  });
});

describe("writes", () => {
  it("createPage POSTs and invalidates the views cache; errors → null", async () => {
    const m = await load(JWT_CFG);
    mockFetch
      .mockResolvedValueOnce(jsonRes({ data: [{ view_id: "r", name: "R" }] })) // admin views (prime cache)
      .mockResolvedValueOnce(jsonRes({ data: { view_id: "new-1" } }));
    await m.listAllViewsDeep("w");
    const res = await m.createPage("w", { parent_view_id: "r", name: "P" });
    expect(res?.view_id).toBe("new-1");
    const createCall = mockFetch.mock.calls[1]!;
    expect(String(createCall[0])).toContain("/api/workspace/w/page-view");
    expect(JSON.parse((createCall[1] as RequestInit).body as string)).toMatchObject({
      layout: 0,
      name: "P",
    });
    // Cache invalidated → next listAllViewsDeep fetches again
    mockFetch.mockResolvedValueOnce(jsonRes({ data: { view: { view_id: "x2", name: "X2" } } }));
    await m.listAllViewsDeep("w");
    expect(mockFetch).toHaveBeenCalledTimes(3);

    mockFetch.mockReset();
    mockFetch.mockResolvedValueOnce(jsonRes("err", 500));
    expect(await m.createPage("w", { parent_view_id: "r" })).toBeNull();
  });

  it("appendBlockToPage POSTs blocks; !ok and exceptions → false", async () => {
    const m = await load(JWT_CFG);
    mockFetch.mockResolvedValueOnce(jsonRes({}));
    expect(await m.appendBlockToPage("w", "v", [{ type: "paragraph" }])).toBe(true);
    expect(String(mockFetch.mock.calls[0]![0])).toContain("/page-view/v/append-block");
    mockFetch.mockResolvedValueOnce(jsonRes("err", 500));
    expect(await m.appendBlockToPage("w", "v", [])).toBe(false);
    mockFetch.mockRejectedValueOnce(new Error("net"));
    expect(await m.appendBlockToPage("w", "v", [])).toBe(false);
  });

  it("updateViewName PATCHes and reports res.ok", async () => {
    const m = await load(JWT_CFG);
    mockFetch.mockResolvedValueOnce(jsonRes({}));
    expect(await m.updateViewName("w", "v", "[Draft] X")).toBe(true);
    const init = mockFetch.mock.calls[0]![1] as RequestInit;
    expect(init.method).toBe("PATCH");
    expect(String(mockFetch.mock.calls[0]![0])).toContain("/page-view/v");
    expect(JSON.parse(init.body as string)).toEqual({ name: "[Draft] X" });
    mockFetch.mockResolvedValueOnce(jsonRes("e", 403));
    expect(await m.updateViewName("w", "v", "N")).toBe(false);
    expect(await (await load({})).updateViewName("w", "v", "N")).toBe(false);
  });
});
