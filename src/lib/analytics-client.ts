/**
 * Client-side DuckDB-Wasm over R2 lake parquet (catalog allowlist only).
 */
"use client";

import { fetchWithAuth } from "@/lib/fetch-with-auth";

export { LAKE_PARQUET_CATALOG } from "@/lib/lake-parquet-catalog";

type DuckConn = {
  query: (sql: string) => Promise<{ toArray: () => Record<string, unknown>[] }>;
  close: () => Promise<void>;
};

type DuckRuntime = {
  registerFileBuffer: (name: string, buffer: Uint8Array) => Promise<void>;
  dropFile?: (name: string) => Promise<void>;
  connect: () => Promise<DuckConn>;
};

type DuckdbWasmModule = {
  getJsDelivrBundles: () => unknown;
  selectBundle: (bundles: unknown) => Promise<{
    mainWorker?: string;
    mainModule: string;
    pthreadWorker?: string;
  }>;
  ConsoleLogger: new (level?: number) => unknown;
  LogLevel: { WARNING: number };
  AsyncDuckDB: new (
    logger: unknown,
    worker: Worker
  ) => DuckRuntime & {
    instantiate: (mainModule: string, pthreadWorker?: string | null) => Promise<void>;
  };
};

let dbPromise: Promise<DuckRuntime> | null = null;

async function getDuckDB(): Promise<DuckRuntime> {
  if (dbPromise) return dbPromise;
  dbPromise = (async () => {
    const duckdb = (await import("@duckdb/duckdb-wasm")) as unknown as DuckdbWasmModule;
    const bundles = duckdb.getJsDelivrBundles();
    const bundle = await duckdb.selectBundle(bundles);
    if (!bundle.mainWorker) throw new Error("DuckDB worker URL missing");
    // Browsers block new Worker() with cross-origin CDN URLs (same-origin
    // enforcement applies regardless of CSP). Fetch the worker script and wrap
    // it in a blob: URL so construction succeeds.
    const workerResp = await fetch(bundle.mainWorker);
    const workerText = await workerResp.text();
    const blobUrl = URL.createObjectURL(new Blob([workerText], { type: "application/javascript" }));
    const worker = new Worker(blobUrl);
    const logger = new duckdb.ConsoleLogger(duckdb.LogLevel.WARNING);
    const db = new duckdb.AsyncDuckDB(logger, worker);
    await db.instantiate(bundle.mainModule, bundle.pthreadWorker ?? null);
    return db;
  })();
  dbPromise.catch(() => {
    dbPromise = null;
  });
  return dbPromise;
}

export function isDuckDBAvailable(): boolean {
  return Boolean(
    typeof window !== "undefined" &&
    typeof Worker !== "undefined" &&
    typeof crypto !== "undefined" &&
    typeof crypto.subtle !== "undefined"
  );
}

const MAX_RESULT_ROWS = 500;

function capQueryRows(sql: string): string {
  const trimmed = stripTrailingSemicolons(sql.trim());
  const uncommented = trimLeadingComments(trimmed);
  // Row-returning forms in DuckDB: SELECT/WITH plus the alternative syntaxes
  // (from-first `FROM t`, `TABLE t`, `VALUES …`, `PIVOT`/`UNPIVOT …`) and parenthesized
  // queries — anything else passes through uncapped (SHOW/DESCRIBE/EXPLAIN
  // are not valid subqueries and their output is inherently small).
  if (
    !/^(select|with|from|table|values|pivot|unpivot)\b/i.test(uncommented) &&
    !uncommented.startsWith("(")
  )
    return trimmed;
  // Newline before the close paren: a trailing `--` line comment in the
  // user's SQL would otherwise comment out `) AS _lake_q LIMIT …`.
  return `SELECT * FROM (${trimmed}\n) AS _lake_q LIMIT ${MAX_RESULT_ROWS}`;
}

/** Index of the first `\r` or `\n` at/after `from`, -1 when neither exists.
 * Isolated `\r` line endings must terminate `--` comments too — otherwise
 * tail noise after them is misparsed (fail-closed, but confusing errors). */
function lineBreakIndex(s: string, from: number): number {
  const r = s.indexOf("\r", from);
  const n = s.indexOf("\n", from);
  if (r === -1) return n;
  if (n === -1) return r;
  return Math.min(r, n);
}

/** Index just past the close of the block comment starting at `i` — depth-aware because
 * DuckDB/PostgreSQL allow nested block comments. -1 when unclosed. */
function blockCommentEnd(s: string, i: number): number {
  let depth = 0;
  let j = i;
  while (j < s.length) {
    if (s.startsWith("/*", j)) {
      depth++;
      j += 2;
    } else if (s.startsWith("*/", j)) {
      depth--;
      j += 2;
      if (depth === 0) return j;
    } else {
      j++;
    }
  }
  return -1;
}

/** Drop leading whitespace and `--`/`/* *\/` comments so the select/with
 * test cannot be bypassed (an uncommented look would skip the row cap).
 * Linear scan — no regex, so no backtracking surface (js/redos). */
function trimLeadingComments(sql: string): string {
  let i = 0;
  for (;;) {
    while (i < sql.length && /\s/.test(sql[i])) i++;
    if (sql.startsWith("--", i)) {
      const nl = lineBreakIndex(sql, i + 2);
      if (nl === -1) return "";
      i = nl + 1;
    } else if (sql.startsWith("/*", i)) {
      const end = blockCommentEnd(sql, i);
      if (end === -1) return sql.slice(i);
      i = end;
    } else {
      return sql.slice(i);
    }
  }
}

/** True when `s` is nothing but whitespace and comments. Linear scan. */
function noiseOnlyTail(s: string): boolean {
  let i = 0;
  while (i < s.length) {
    if (/\s/.test(s[i])) {
      i++;
    } else if (s.startsWith("--", i)) {
      const nl = lineBreakIndex(s, i + 2);
      if (nl === -1) return true;
      i = nl + 1;
    } else if (s.startsWith("/*", i)) {
      const end = blockCommentEnd(s, i);
      if (end === -1) return false;
      i = end;
    } else {
      return false;
    }
  }
  return true;
}

/** Index just past the `'`-literal or `"`-identifier opened at `i` —
 * doubling the quote char is the escape. `s.length` when unterminated. */
function quotedEnd(s: string, i: number, q: string): number {
  for (let j = i + 1; j < s.length; j++) {
    if (s[j] !== q) continue;
    if (s[j + 1] === q) j++;
    else return j + 1;
  }
  return s.length;
}

/** Index just past a `'` literal, `"` identifier, or `--`/block comment
 * starting at `i`; -1 when `i` starts none of those. Unterminated spans
 * run to `s.length`, which ends the caller's scan like the old `break`. */
function skippableEnd(s: string, i: number): number {
  const ch = s[i];
  if (ch === "'" || ch === '"') return quotedEnd(s, i, ch);
  if (s.startsWith("--", i)) {
    const nl = lineBreakIndex(s, i + 2);
    return nl === -1 ? s.length : nl + 1;
  }
  if (s.startsWith("/*", i)) {
    const end = blockCommentEnd(s, i);
    return end === -1 ? s.length : end;
  }
  return -1;
}

/** Strip trailing semicolons even when followed only by whitespace or
 * comments (`SELECT x; -- note` is invalid inside a subquery otherwise).
 * Semicolons inside string literals, quoted identifiers, or comments are
 * never touched — `skippableEnd` hops over all three, honoring doubling
 * escapes. Linear scan — no regex, so no backtracking surface (js/redos). */
function stripTrailingSemicolons(sql: string): string {
  let out = sql;
  for (;;) {
    let lastSemi = -1;
    let i = 0;
    while (i < out.length) {
      const end = skippableEnd(out, i);
      if (end === -1) {
        if (out[i] === ";") lastSemi = i;
        i++;
      } else {
        i = end;
      }
    }
    if (lastSemi === -1 || !noiseOnlyTail(out.slice(lastSemi + 1))) return out;
    while (lastSemi > 0 && out[lastSemi - 1] === ";") lastSemi--;
    out = out.slice(0, lastSemi);
  }
}

export async function queryLakeParquet(
  catalogId: string,
  sql: string
): Promise<Record<string, unknown>[]> {
  if (!isDuckDBAvailable()) return [];
  const res = await fetchWithAuth(
    `/api/admin/analytics/lake-parquet?id=${encodeURIComponent(catalogId)}`
  );
  if (!res.ok) throw new Error(`lake-parquet ${res.status}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  const db = await getDuckDB();
  const name = `lake_${catalogId.replace(/[^a-z0-9]/gi, "_")}_${Date.now().toString(36)}_${globalThis.crypto
    .randomUUID()
    .replace(/-/g, "")
    .slice(0, 6)}.parquet`;
  await db.registerFileBuffer(name, bytes);
  const conn = await db.connect();
  try {
    await conn.query(`CREATE OR REPLACE VIEW lake AS SELECT * FROM read_parquet('${name}')`);
    const result = await conn.query(capQueryRows(sql));
    return result.toArray();
  } finally {
    await conn.close();
    await db.dropFile?.(name).catch(() => {});
  }
}
