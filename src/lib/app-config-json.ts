/**
 * JSON blobs formerly stored in AWS SSM String parameters.
 * Cloudflare-first: D1 `app_config` when AUTH_DB is bound, else in-memory
 * (dev/E2E) so admin routes keep working without AWS.
 */

import { getAuthDbFromEnv, type AuthDatabase } from "@/lib/auth-d1";

const memory = new Map<string, string>();

function getDb(): AuthDatabase | null {
  try {
    return getAuthDbFromEnv();
  } catch {
    return null;
  }
}

export async function readJsonConfig<T>(key: string, fallback: T): Promise<T> {
  const db = getDb();
  if (db) {
    try {
      const row = await db
        .prepare("SELECT value FROM app_config WHERE key = ?")
        .bind(key)
        .first<{ value: string }>();
      if (!row?.value) return fallback;
      return JSON.parse(row.value) as T;
    } catch {
      return fallback;
    }
  }
  const raw = memory.get(key);
  if (!raw) return fallback;
  /* v8 ignore start -- unreachable: memory map only stores JSON.stringify output */
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
  /* v8 ignore stop -- lib-app-config-json */
}

/**
 * Strict variant for read-modify-write stores: throws on DB/parse failure
 * instead of silently substituting the fallback. A transient read failure
 * must never look like an empty store — the lenient variant plus one write
 * is exactly how a full store gets overwritten with a single new entry.
 * The fallback is still returned when the key is genuinely absent.
 */
export async function readJsonConfigStrict<T>(key: string, fallback: T): Promise<T> {
  const db = getDb();
  if (db) {
    const row = await db
      .prepare("SELECT value FROM app_config WHERE key = ?")
      .bind(key)
      .first<{ value: string }>();
    if (!row?.value) return fallback;
    return JSON.parse(row.value) as T;
  }
  const raw = memory.get(key);
  if (!raw) return fallback;
  return JSON.parse(raw) as T;
}

export async function writeJsonConfig(
  key: string,
  value: unknown,
  description?: string
): Promise<void> {
  const json = JSON.stringify(value);
  const db = getDb();
  if (db) {
    await db
      .prepare(
        `INSERT OR REPLACE INTO app_config (key, value, description, updated_at)
         VALUES (?, ?, ?, strftime('%s', 'now'))`
      )
      .bind(key, json, description ?? "")
      .run();
    return;
  }
  memory.set(key, json);
}

/** Test helper — clear in-memory store. */
export function resetJsonConfigMemory(): void {
  memory.clear();
}
