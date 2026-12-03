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
  if (!/^(select|with)\b/i.test(uncommented)) return trimmed;
  // Newline before the close paren: a trailing `--` line comment in the
  // user's SQL would otherwise comment out `) AS _lake_q LIMIT …`.
  return `SELECT * FROM (${trimmed}\n) AS _lake_q LIMIT ${MAX_RESULT_ROWS}`;
}

/** Drop leading whitespace and `--`/`/* *\/` comments so the select/with
 * test cannot be bypassed (an uncommented look would skip the row cap). */
function trimLeadingComments(sql: string): string {
  return sql.replace(/^(\s|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)+/, "");
}

/** Strip trailing semicolons even when followed only by whitespace or
 * comments (`SELECT x; -- note` is invalid inside a subquery otherwise).
 * Quote parity guards the edge: an odd number of `'` before the match means
 * the semicolon sits inside a string literal (SQL escapes quotes by
 * doubling, which preserves parity) and must not be touched. */
function stripTrailingSemicolons(sql: string): string {
  let out = sql;
  for (;;) {
    const m = /;+(\s|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*$/.exec(out);
    if (!m) return out;
    const before = out.slice(0, m.index);
    const quotes = (before.match(/'/g) ?? []).length;
    if (quotes % 2 === 1) return out;
    out = before;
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
