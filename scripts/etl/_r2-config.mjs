/**
 * R2 helpers for ETL scripts — aws4fetch (no @aws-sdk/client-s3).
 * Path-style: https://{accountId}.r2.cloudflarestorage.com/{bucket}/{key}
 */
import { AwsClient } from "aws4fetch";

const R2_ACCOUNT_ID = process.env.CLOUDFLARE_ACCOUNT_ID || process.env.CF_ACCOUNT_ID;
const R2_ACCESS_KEY_ID = process.env.CF_R2_ACCESS_KEY_ID || process.env.R2_ACCESS_KEY_ID;
const R2_SECRET_ACCESS_KEY =
  process.env.CF_R2_SECRET_ACCESS_KEY || process.env.R2_SECRET_ACCESS_KEY;

export const BUCKET = process.env.ANALYTICS_BUCKET || "datalake-bucket";

function requireCreds() {
  if (!R2_ACCOUNT_ID || !R2_ACCESS_KEY_ID || !R2_SECRET_ACCESS_KEY) {
    throw new Error(
      "Missing R2 credentials. Set CLOUDFLARE_ACCOUNT_ID (or CF_ACCOUNT_ID), CF_R2_ACCESS_KEY_ID, and CF_R2_SECRET_ACCESS_KEY. " +
        "See https://developers.cloudflare.com/r2/api/s3-api/"
    );
  }
}

/** @returns {AwsClient} */
export function getR2Client() {
  requireCreds();
  return new AwsClient({
    accessKeyId: R2_ACCESS_KEY_ID,
    secretAccessKey: R2_SECRET_ACCESS_KEY,
    service: "s3",
    region: "auto",
  });
}

/** @deprecated use getR2Client — kept name for transitional imports */
export function getS3Client() {
  return getR2Client();
}

export function r2ObjectUrl(key, bucket = BUCKET) {
  requireCreds();
  const encoded = String(key)
    .split("/")
    .map((part) => encodeURIComponent(part))
    .join("/");
  return `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com/${bucket}/${encoded}`;
}

/**
 * @param {string} key
 * @param {Buffer|Uint8Array|string|Blob} body
 * @param {{ contentType?: string, bucket?: string }} [opts]
 */
export async function r2Put(key, body, opts = {}) {
  const client = getR2Client();
  const bucket = opts.bucket || BUCKET;
  const contentType = opts.contentType || "application/octet-stream";
  const res = await client.fetch(r2ObjectUrl(key, bucket), {
    method: "PUT",
    headers: { "Content-Type": contentType },
    body,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`R2 PUT ${bucket}/${key} → ${res.status}: ${text.slice(0, 300)}`);
  }
}

/**
 * List object keys under a prefix (S3 ListObjectsV2).
 * @param {string} prefix
 * @param {{ bucket?: string }} [opts]
 * @returns {Promise<string[]>}
 */
export async function r2List(prefix, opts = {}) {
	const client = getR2Client();
	const bucket = opts.bucket || BUCKET;
	const url = `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com/${bucket}?list-type=2&prefix=${encodeURIComponent(prefix)}`;
	const res = await client.fetch(url, { method: "GET" });
	if (!res.ok) {
		const text = await res.text().catch(() => "");
		throw new Error(`R2 LIST ${bucket}/${prefix} → ${res.status}: ${text.slice(0, 300)}`);
	}
	const xml = await res.text();
	return [...xml.matchAll(/<Key>([^<]+)<\/Key>/g)].map((m) => m[1]);
}

/**
 * @param {string} key
 * @param {{ bucket?: string }} [opts]
 * @returns {Promise<Buffer>}
 */
export async function r2Get(key, opts = {}) {
  const client = getR2Client();
  const bucket = opts.bucket || BUCKET;
  const res = await client.fetch(r2ObjectUrl(key, bucket), { method: "GET" });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`R2 GET ${bucket}/${key} → ${res.status}: ${text.slice(0, 300)}`);
  }
  return Buffer.from(await res.arrayBuffer());
}

/**
 * @param {string} key
 * @param {{ bucket?: string }} [opts]
 * @returns {Promise<{ exists: boolean, lastModified: string | null, size: number | null }>}
 */
export async function r2Head(key, opts = {}) {
  const client = getR2Client();
  const bucket = opts.bucket || BUCKET;
  const url = r2ObjectUrl(key, bucket);
  const res = await client.fetch(url, { method: "HEAD" });
  if (res.status === 404) {
    return { exists: false, lastModified: null, size: null };
  }
  if (!res.ok) {
    throw new Error(`R2 HEAD ${bucket}/${key} → ${res.status}`);
  }
  const lastModified = res.headers.get("last-modified");
  const sizeRaw = res.headers.get("content-length");
  let size = sizeRaw ? Number(sizeRaw) : null;
  if (size == null) {
    // Objects uploaded through the CF REST objects API arrive with
    // content-encoding: gzip and HEAD omits content-length. A 1-byte
    // range GET reports the encoded total via content-range.
    const probe = await client.fetch(url, {
      method: "GET",
      headers: { Range: "bytes=0-0" },
    });
    const range = probe.headers.get("content-range"); // "bytes 0-0/5538"
    const total = range?.split("/")?.[1];
    size = total && total !== "*" ? Number(total) : null;
    await probe.arrayBuffer().catch(() => {});
  }
  return {
    exists: true,
    lastModified: lastModified ? new Date(lastModified).toISOString() : null,
    size,
  };
}

/**
 * Soft medallion schema contracts — required parquet columns per lake key.
 * Used by validate-lake-contracts.mjs after materialize.
 */
export const LAKE_SCHEMA_CONTRACTS = {
  "lake/transactions/transactions.parquet": [
    "transaction_id",
    "email",
    "type",
    "status",
    "amount_cents",
    "currency",
    "created_at",
  ],
  "lake/gsc-keywords/keywords.parquet": [
    "query",
    "page",
    "clicks",
    "impressions",
    "ctr",
    "position",
    "start_date",
    "end_date",
  ],
  "lake/gsc-countries/countries.parquet": [
    "country",
    "clicks",
    "impressions",
    "ctr",
    "position",
    "start_date",
    "end_date",
  ],
  "lake/gsc-devices/devices.parquet": [
    "device",
    "clicks",
    "impressions",
    "ctr",
    "position",
    "start_date",
    "end_date",
  ],
  "lake/gsc-totals/totals.parquet": [
    "start_date",
    "end_date",
    "data_state",
    "clicks",
    "impressions",
    "ctr",
    "position",
  ],
  "lake/gsc-daily/daily.parquet": ["date", "clicks", "impressions", "ctr", "position"],
  "lake/gsc-query-daily/query-daily.parquet": [
    "date",
    "query",
    "clicks",
    "impressions",
    "ctr",
    "position",
  ],
  "lake/gsc-country-daily/country-daily.parquet": [
    "date",
    "country",
    "clicks",
    "impressions",
    "ctr",
    "position",
  ],
  "lake/gsc-device-daily/device-daily.parquet": [
    "date",
    "device",
    "clicks",
    "impressions",
    "ctr",
    "position",
  ],
  "lake/ga4-daily/daily.parquet": ["date", "sessions", "total_users", "page_views"],
  "lake/ga4-channels/channels.parquet": [
    "channel_group",
    "sessions",
    "total_users",
    "page_views",
  ],
  "lake/sentry-issues/issues.parquet": ["issue_id", "title", "level", "status", "count_14d"],
  "lake/linkedin-ads/insights.parquet": ["campaign_id", "day", "impressions", "clicks", "spend"],
  "lake/linkedin-ads/demographics.parquet": ["pivot", "pivot_value", "impressions", "clicks", "spend"],
  "lake/espocrm-contacts/contacts.parquet": ["contact_id", "email"],
  "lake/espocrm-leads/leads.parquet": ["lead_id", "status"],
  "lake/espocrm-opportunities/opportunities.parquet": ["opportunity_id", "stage", "amount"],
  "lake/clients/clients.parquet": ["user_id", "email"],
  "lake/n8n-workflows/workflows.parquet": ["workflow_id", "name", "active"],
  "lake/n8n-executions/executions.parquet": ["execution_id", "status"],
  "lake/postiz-posts/posts.parquet": ["post_id", "state"],
  "lake/appflowy-workspaces/workspaces.parquet": ["workspace_id"],
  "ml-parquet/scores_rfm.parquet": ["email", "rfm_score"],
  "ml-parquet/scores_churn.parquet": ["email", "churn_score"],
};
