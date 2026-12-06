import { NextRequest, NextResponse } from "next/server";
import { timingSafeEqual } from "node:crypto";
import { getConfig } from "@/lib/ssm-config";

const BEARER_PREFIX = "Bearer ";

export function safeEqual(a: string, b: string): boolean {
  const aBuf = Buffer.from(a, "utf-8");
  const bBuf = Buffer.from(b, "utf-8");
  if (aBuf.length !== bBuf.length) return false;
  return timingSafeEqual(aBuf, bBuf);
}

export async function isCronAuthorized(request: NextRequest): Promise<boolean> {
  const config = await getConfig();
  const expected = config.CRON_SECRET || process.env.CRON_SECRET;
  if (!expected) return false;
  const header = request.headers.get("authorization");
  if (!header || !header.startsWith(BEARER_PREFIX)) return false;
  return safeEqual(header.slice(BEARER_PREFIX.length), expected);
}

export function cronUnauthorized(): NextResponse {
  return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
}

/**
 * Shared internal-webhook secret: ADMIN_ALERT_SECRET is canonical,
 * CONTENT_WEBHOOK_SECRET remains as fallback for senders still presenting it.
 * Returns "" when neither is configured so callers can treat falsy uniformly.
 */
export function internalWebhookSecret(cfg: {
  ADMIN_ALERT_SECRET?: string;
  CONTENT_WEBHOOK_SECRET?: string;
}): string {
  return cfg.ADMIN_ALERT_SECRET || cfg.CONTENT_WEBHOOK_SECRET || "";
}

/**
 * All accepted internal-webhook secret values: canonical + CONTENT fallback +
 * DEPRECATED pre-rename NOTION_WEBHOOK_SECRET env value (legacy senders).
 * Use this (not internalWebhookSecret) wherever a presented token is verified.
 */
export function internalWebhookSecrets(cfg: {
  ADMIN_ALERT_SECRET?: string;
  CONTENT_WEBHOOK_SECRET?: string;
}): string[] {
  return [
    cfg.ADMIN_ALERT_SECRET,
    cfg.CONTENT_WEBHOOK_SECRET,
    process.env.NOTION_WEBHOOK_SECRET,
  ].filter((s): s is string => Boolean(s));
}

/**
 * Header-secret check for internal webhooks: compares the named header
 * against internalWebhookSecret() with a timing-safe comparison.
 */
export async function internalWebhookAuthorized(
  req: NextRequest,
  headerName: string
): Promise<boolean> {
  const cfg = await getConfig();
  const got = req.headers.get(headerName);
  if (!got) return false;
  return internalWebhookSecrets(cfg).some((expected) => safeEqual(got, expected));
}
