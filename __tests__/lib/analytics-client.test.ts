import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  fetchWithAuth: vi.fn(),
  connQuery: vi.fn(),
  connClose: vi.fn(),
  registerFileBuffer: vi.fn(),
  dropFile: vi.fn(),
  instantiate: vi.fn(),
}));

vi.mock("@/lib/fetch-with-auth", () => ({ fetchWithAuth: m.fetchWithAuth }));

vi.mock("@duckdb/duckdb-wasm", () => ({
  getJsDelivrBundles: () => ({ mvp: {}, eh: {} }),
  selectBundle: vi.fn(async () => ({
    mainWorker: "https://cdn.example/worker.js",
    mainModule: "https://cdn.example/duckdb.wasm",
    pthreadWorker: undefined,
  })),
  ConsoleLogger: class {},
  LogLevel: { WARNING: 2 },
  AsyncDuckDB: class {
    registerFileBuffer = m.registerFileBuffer;
    dropFile = m.dropFile;
    instantiate = m.instantiate;
    connect = async () => ({ query: m.connQuery, close: m.connClose });
  },
}));

import { isDuckDBAvailable, queryLakeParquet } from "@/lib/analytics-client";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

class FakeWorker {
  constructor(public url: string) {}
}

beforeEach(() => {
  vi.clearAllMocks();
  m.connQuery.mockResolvedValue({ toArray: () => [{ a: 1 }] });
  m.connClose.mockResolvedValue(undefined);
  m.registerFileBuffer.mockResolvedValue(undefined);
  m.dropFile.mockResolvedValue(undefined);
  m.instantiate.mockResolvedValue(undefined);
});

describe("isDuckDBAvailable", () => {
  it("reflects Worker availability in this env", () => {
    const had = typeof Worker !== "undefined";
    expect(isDuckDBAvailable()).toBe(had);
  });
});

describe("queryLakeParquet", () => {
  it("returns [] when Worker is unavailable", async () => {
    const orig = globalThis.Worker;
    // @ts-expect-error — simulate a non-worker env
    delete globalThis.Worker;
    const out = await queryLakeParquet("cat1", "SELECT 1");
    expect(out).toEqual([]);
    globalThis.Worker = orig;
    expect(m.fetchWithAuth).not.toHaveBeenCalled();
  });

  it("throws on a non-ok lake-parquet response", async () => {
    vi.stubGlobal("Worker", FakeWorker);
    m.fetchWithAuth.mockResolvedValue(new Response("x", { status: 500 }));
    await expect(queryLakeParquet("cat1", "SELECT 1")).rejects.toThrow("lake-parquet 500");
  });

  it("loads parquet into duckdb, runs the sql, and closes the conn", async () => {
    vi.stubGlobal("Worker", FakeWorker);
    vi.stubGlobal("URL", {
      ...URL,
      createObjectURL: vi.fn(() => "blob:fake"),
    });
    m.fetchWithAuth.mockResolvedValue(
      new Response(new Uint8Array([80, 65, 82, 49]).buffer, { status: 200 })
    );
    mockFetch.mockResolvedValueOnce(new Response("worker-js", { status: 200 }));

    const rows = await queryLakeParquet("cat/1", "SELECT * FROM lake");
    expect(rows).toEqual([{ a: 1 }]);

    // Worker script was fetched for the blob wrap.
    expect(mockFetch).toHaveBeenCalledWith("https://cdn.example/worker.js");
    // Parquet registered under a sanitized, collision-free name.
    const [name, bytes] = m.registerFileBuffer.mock.calls[0];
    expect(name).toMatch(/^lake_cat_1_[a-z0-9]+_[a-z0-9]{6}\.parquet$/);
    expect(bytes).toBeInstanceOf(Uint8Array);
    // View created + user sql executed (row-capped) + conn closed + file dropped.
    expect(m.connQuery).toHaveBeenNthCalledWith(
      1,
      `CREATE OR REPLACE VIEW lake AS SELECT * FROM read_parquet('${name}')`
    );
    expect(m.connQuery).toHaveBeenNthCalledWith(
      2,
      "SELECT * FROM (SELECT * FROM lake\n) AS _lake_q LIMIT 500"
    );
    expect(m.connClose).toHaveBeenCalled();
    expect(m.dropFile).toHaveBeenCalledWith(name);
    expect(m.fetchWithAuth).toHaveBeenCalledWith("/api/admin/analytics/lake-parquet?id=cat%2F1");
  });

  it("row-caps select queries but leaves a trailing line comment harmless", async () => {
    vi.stubGlobal("Worker", FakeWorker);
    vi.stubGlobal("URL", {
      ...URL,
      createObjectURL: vi.fn(() => "blob:fake"),
    });
    m.fetchWithAuth.mockResolvedValue(
      new Response(new Uint8Array([80, 65, 82, 49]).buffer, { status: 200 })
    );
    mockFetch.mockResolvedValueOnce(new Response("worker-js", { status: 200 }));

    await queryLakeParquet("cat1", "SELECT * FROM lake -- newest first");
    // The `\n` before `)` keeps the `--` comment from swallowing the cap clause.
    expect(m.connQuery).toHaveBeenLastCalledWith(
      "SELECT * FROM (SELECT * FROM lake -- newest first\n) AS _lake_q LIMIT 500"
    );
  });

  it("strips semicolons hidden behind trailing comments", async () => {
    vi.stubGlobal("Worker", FakeWorker);
    vi.stubGlobal("URL", { ...URL, createObjectURL: vi.fn(() => "blob:fake") });
    m.fetchWithAuth.mockResolvedValue(
      new Response(new Uint8Array([80, 65, 82, 49]).buffer, { status: 200 })
    );
    mockFetch.mockResolvedValueOnce(new Response("worker-js", { status: 200 }));

    await queryLakeParquet("cat1", "SELECT * FROM lake; -- note");
    // A `;` inside the subquery is a syntax error in DuckDB — it must be gone.
    expect(m.connQuery).toHaveBeenLastCalledWith(
      "SELECT * FROM (SELECT * FROM lake\n) AS _lake_q LIMIT 500"
    );
  });

  it("does not strip semicolons inside string literals (quote parity)", async () => {
    vi.stubGlobal("Worker", FakeWorker);
    vi.stubGlobal("URL", { ...URL, createObjectURL: vi.fn(() => "blob:fake") });
    m.fetchWithAuth.mockResolvedValue(
      new Response(new Uint8Array([80, 65, 82, 49]).buffer, { status: 200 })
    );
    mockFetch.mockResolvedValueOnce(new Response("worker-js", { status: 200 }));

    await queryLakeParquet("cat1", "SELECT ';' AS x FROM lake;");
    // The inner ';' survives; only the real trailing one is stripped.
    expect(m.connQuery).toHaveBeenLastCalledWith(
      "SELECT * FROM (SELECT ';' AS x FROM lake\n) AS _lake_q LIMIT 500"
    );
  });

  it("leading comments cannot bypass the row cap", async () => {
    vi.stubGlobal("Worker", FakeWorker);
    vi.stubGlobal("URL", { ...URL, createObjectURL: vi.fn(() => "blob:fake") });
    m.fetchWithAuth.mockResolvedValue(
      new Response(new Uint8Array([80, 65, 82, 49]).buffer, { status: 200 })
    );
    mockFetch.mockResolvedValueOnce(new Response("worker-js", { status: 200 }));

    await queryLakeParquet("cat1", "-- header\nSELECT * FROM lake");
    expect(m.connQuery).toHaveBeenLastCalledWith(
      "SELECT * FROM (-- header\nSELECT * FROM lake\n) AS _lake_q LIMIT 500"
    );
  });

  // Table-driven branch coverage for the linear scanners — every input is
  // verified as valid SQL against real DuckDB in the adversarial harness.
  it.each([
    // non-select passthrough — never wrapped, never capped
    ["SHOW TABLES", "SHOW TABLES"],
    // a query that is only a line comment → passthrough (no select inside)
    ["-- nothing but a comment", "-- nothing but a comment"],
    // unterminated leading block comment → not a select → passthrough
    ["/* unterminated SELECT 1", "/* unterminated SELECT 1"],
    // leading line comment ending at EOF inside — still wraps the select
    [
      "/* c1 */ -- c2\nWITH x AS (SELECT 1) SELECT * FROM x",
      "SELECT * FROM (/* c1 */ -- c2\nWITH x AS (SELECT 1) SELECT * FROM x\n) AS _lake_q LIMIT 500",
    ],
    // trailing line comment to EOF after semicolon — semi stripped, comment kept
    ["SELECT 1 -- tail", "SELECT * FROM (SELECT 1 -- tail\n) AS _lake_q LIMIT 500"],
    // semicolon + unterminated trailing block comment → semi NOT stripped
    [
      "SELECT 1; /* unterminated",
      "SELECT * FROM (SELECT 1; /* unterminated\n) AS _lake_q LIMIT 500",
    ],
    // semicolon + terminated trailing block comment → semi stripped
    ["SELECT 1; /* done */", "SELECT * FROM (SELECT 1\n) AS _lake_q LIMIT 500"],
    // nested leading block comment (DuckDB/PG allow nesting) must NOT bypass
    // the cap — a shallow first-*/ scan would leave `*/ SELECT …` and skip it
    [
      "/* outer /* inner */ */ SELECT * FROM lake",
      "SELECT * FROM (/* outer /* inner */ */ SELECT * FROM lake\n) AS _lake_q LIMIT 500",
    ],
    // semicolon + nested trailing block comment → still noise → semi stripped
    ["SELECT 1; /* outer /* inner */ */", "SELECT * FROM (SELECT 1\n) AS _lake_q LIMIT 500"],
    // semicolon followed by real junk → not noise, semi NOT stripped
    ["SELECT 1; SELECT 2", "SELECT * FROM (SELECT 1; SELECT 2\n) AS _lake_q LIMIT 500"],
    // DuckDB from-first syntax is row-returning and must be capped too
    ["FROM lake", "SELECT * FROM (FROM lake\n) AS _lake_q LIMIT 500"],
    // TABLE statement form
    ["TABLE lake", "SELECT * FROM (TABLE lake\n) AS _lake_q LIMIT 500"],
    // VALUES form
    ["VALUES (1), (2)", "SELECT * FROM (VALUES (1), (2)\n) AS _lake_q LIMIT 500"],
    // parenthesized query form
    ["(SELECT 1)", "SELECT * FROM ((SELECT 1)\n) AS _lake_q LIMIT 500"],
    // UNPIVOT is a row-returning DuckDB statement and must be capped too
    [
      "UNPIVOT lake ON val FOR nm IN (a, b)",
      "SELECT * FROM (UNPIVOT lake ON val FOR nm IN (a, b)\n) AS _lake_q LIMIT 500",
    ],
    // multi-line trailing comment noise after semicolon — scanner continues
    // past a newline-terminated line comment inside the tail
    ["SELECT 1; -- a\n-- b", "SELECT * FROM (SELECT 1\n) AS _lake_q LIMIT 500"],
    // escaped quotes and consecutive semicolons and inline block comment
    [
      "SELECT /* inline */ 'it''s' AS x FROM lake;;;",
      "SELECT * FROM (SELECT /* inline */ 'it''s' AS x FROM lake\n) AS _lake_q LIMIT 500",
    ],
    // apostrophe inside a double-quoted identifier must not enter string
    // mode — the trailing semicolon is still stripped
    [
      'SELECT "it\'s" FROM lake;',
      'SELECT * FROM (SELECT "it\'s" FROM lake\n) AS _lake_q LIMIT 500',
    ],
    // semicolon inside a double-quoted identifier is never touched
    ['SELECT "a;b" FROM lake;', 'SELECT * FROM (SELECT "a;b" FROM lake\n) AS _lake_q LIMIT 500'],
    // doubled-quote escape inside an identifier, then trailing semis stripped
    ['SELECT "a""b" FROM lake;;', 'SELECT * FROM (SELECT "a""b" FROM lake\n) AS _lake_q LIMIT 500'],
    // isolated \r terminates a -- comment, so trailing junk is real noise:
    // the semicolon is correctly NOT stripped (conservative)
    ["SELECT 1; -- note\rstuff", "SELECT * FROM (SELECT 1; -- note\rstuff\n) AS _lake_q LIMIT 500"],
    // \r after a leading comment does not hide SELECT from the row cap —
    // the original SQL (comment included) is preserved inside the wrap
    [
      "-- head\rSELECT x FROM lake",
      "SELECT * FROM (-- head\rSELECT x FROM lake\n) AS _lake_q LIMIT 500",
    ],
    // CRLF behaves the same
    [
      "-- head\r\nSELECT x FROM lake;",
      "SELECT * FROM (-- head\r\nSELECT x FROM lake\n) AS _lake_q LIMIT 500",
    ],
    // without the \r fix, `-- head\x00-` style tails would misparse; bare \r
    // at end of comment-only input still yields noise-only tail
    ["SELECT 1; -- tail\r", "SELECT * FROM (SELECT 1\n) AS _lake_q LIMIT 500"],
  ])("wraps correctly: %s", async (input, expected) => {
    vi.stubGlobal("Worker", FakeWorker);
    vi.stubGlobal("URL", { ...URL, createObjectURL: vi.fn(() => "blob:fake") });
    m.fetchWithAuth.mockResolvedValue(
      new Response(new Uint8Array([80, 65, 82, 49]).buffer, { status: 200 })
    );
    mockFetch.mockResolvedValueOnce(new Response("worker-js", { status: 200 }));

    await queryLakeParquet("cat1", input);
    expect(m.connQuery).toHaveBeenLastCalledWith(expected);
  });

  it("block comments cannot bypass the row cap either", async () => {
    vi.stubGlobal("Worker", FakeWorker);
    vi.stubGlobal("URL", { ...URL, createObjectURL: vi.fn(() => "blob:fake") });
    m.fetchWithAuth.mockResolvedValue(
      new Response(new Uint8Array([80, 65, 82, 49]).buffer, { status: 200 })
    );
    mockFetch.mockResolvedValueOnce(new Response("worker-js", { status: 200 }));

    await queryLakeParquet("cat1", "/* header */ SELECT * FROM lake");
    expect(m.connQuery).toHaveBeenLastCalledWith(
      "SELECT * FROM (/* header */ SELECT * FROM lake\n) AS _lake_q LIMIT 500"
    );
  });
});
