import "server-only";

import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/api-auth";
import { getConfig } from "@/lib/ssm-config";
import { parseJsonOrThrow, splitServiceToken } from "@/lib/upstream-client";
import type {
  CreatePostBody,
  PostizAnalyticsMetric,
  PostizIntegration,
  PostizPost,
  UploadedFile,
} from "@/lib/postiz";

/**
 * SocialAuto — the live social-publishing backend (social.cloudless.gr).
 *
 * The /admin/postiz page used to proxy a self-hosted Postiz instance; the
 * real channels, schedule, queue, and analytics now live in SocialAuto, so
 * this module exposes the same shapes the admin UI already renders
 * (PostizIntegration / PostizPost / PostizAnalyticsMetric) backed by the
 * SocialAuto `/api/v1` surface. Routes keep their `/api/admin/postiz/*`
 * paths — only the upstream changes.
 *
 * Auth: the site logs in as the SocialAuto admin user (email + password in
 * config) and caches the returned JWT. Optional Cloudflare Access service
 * token headers are added when configured — same convention as Postiz.
 *
 * Config (SSM / env):
 *   SOCIALAUTO_API_URL            — default https://social.cloudless.gr
 *   SOCIALAUTO_ADMIN_EMAIL        — SocialAuto admin login
 *   SOCIALAUTO_ADMIN_PASSWORD     — SocialAuto admin password
 *   SOCIALAUTO_SERVICE_TOKEN      — CF Access secret, or "client_id:client_secret"
 *   SOCIALAUTO_CF_ACCESS_CLIENT_ID — explicit CF Access client id (optional)
 */

const DEFAULT_BASE_URL = "https://social.cloudless.gr";
const API_PREFIX = "/api/v1";
const TOKEN_REFRESH_MARGIN_MS = 60_000;
const FALLBACK_TOKEN_TTL_MS = 50 * 60_000;

export class SocialAutoNotConfiguredError extends Error {
  constructor() {
    super("SocialAuto admin credentials not configured");
    this.name = "SocialAutoNotConfiguredError";
  }
}

export class SocialAutoApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly body: string
  ) {
    super(`SocialAuto API error ${status}: ${body.slice(0, 200)}`);
    this.name = "SocialAutoApiError";
  }
}

interface SaConfig {
  baseUrl: string;
  email: string;
  password: string;
}

async function getSaConfig(): Promise<SaConfig> {
  const cfg = await getConfig();
  if (!cfg.SOCIALAUTO_ADMIN_EMAIL || !cfg.SOCIALAUTO_ADMIN_PASSWORD) {
    throw new SocialAutoNotConfiguredError();
  }
  return {
    baseUrl: (cfg.SOCIALAUTO_API_URL || DEFAULT_BASE_URL).replace(/\/$/, ""),
    email: cfg.SOCIALAUTO_ADMIN_EMAIL,
    password: cfg.SOCIALAUTO_ADMIN_PASSWORD,
  };
}

/** CF Access service-token creds — same (id, secret) pair convention as
 *  POSTIZ_SERVICE_TOKEN: either SOCIALAUTO_CF_ACCESS_CLIENT_ID +
 *  SOCIALAUTO_SERVICE_TOKEN, or a single "id:secret" token. */
async function readCfAccessCreds(): Promise<{ clientId: string; clientSecret: string } | null> {
  const cfg = await getConfig();
  return splitServiceToken(cfg.SOCIALAUTO_SERVICE_TOKEN, cfg.SOCIALAUTO_CF_ACCESS_CLIENT_ID);
}

// ── JWT cache ──────────────────────────────────────────────────────────────

let cachedToken: { token: string; expiresAt: number } | null = null;
let loginInFlight: Promise<string> | null = null;

function jwtExpiryMs(token: string): number {
  try {
    const payload = JSON.parse(
      Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8")
    ) as { exp?: number };
    return payload.exp ? payload.exp * 1000 : Date.now() + FALLBACK_TOKEN_TTL_MS;
  } catch {
    return Date.now() + FALLBACK_TOKEN_TTL_MS;
  }
}

/** Adds the CF Access service-token headers (when configured) to `headers`. */
async function applyCfAccessHeaders(headers: Headers): Promise<void> {
  const cf = await readCfAccessCreds();
  if (!cf) return;
  headers.set("Cf-Access-Client-Id", cf.clientId);
  headers.set("Cf-Access-Client-Secret", cf.clientSecret);
}

async function saLogin(): Promise<string> {
  if (loginInFlight) return loginInFlight;
  loginInFlight = (async () => {
    const { baseUrl, email, password } = await getSaConfig();
    const headers = new Headers({ "Content-Type": "application/x-www-form-urlencoded" });
    await applyCfAccessHeaders(headers);
    const res = await fetch(`${baseUrl}${API_PREFIX}/auth/login`, {
      method: "POST",
      headers,
      body: new URLSearchParams({ username: email, password }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      throw new SocialAutoApiError(res.status, await res.text().catch(() => ""));
    }
    // CF Access serves its HTML interstitial for requests without a valid
    // service token — res.json() would throw a raw SyntaxError. Treat any
    // non-JSON body as an upstream failure, not a crash.
    const data = (await res.json().catch(() => null)) as { access_token?: string } | null;
    if (!data?.access_token) {
      throw new SocialAutoApiError(res.status, "login response missing access_token");
    }
    cachedToken = {
      token: data.access_token,
      expiresAt: jwtExpiryMs(data.access_token) - TOKEN_REFRESH_MARGIN_MS,
    };
    return data.access_token;
  })().finally(() => {
    loginInFlight = null;
  });
  return loginInFlight;
}

async function saToken(): Promise<string> {
  if (cachedToken && cachedToken.expiresAt > Date.now()) return cachedToken.token;
  return saLogin();
}

export async function saFetch(
  path: string,
  init: RequestInit & { timeoutMs?: number } = {},
  retried = false
): Promise<Response> {
  const { baseUrl } = await getSaConfig();
  const { timeoutMs, ...rest } = init;
  const headers = new Headers(rest.headers);
  headers.set("Authorization", `Bearer ${await saToken()}`);
  await applyCfAccessHeaders(headers);
  if (rest.body && !headers.has("Content-Type") && typeof rest.body === "string") {
    headers.set("Content-Type", "application/json");
  }

  const res = await fetch(`${baseUrl}${API_PREFIX}${path}`, {
    ...rest,
    headers,
    signal: AbortSignal.timeout(timeoutMs ?? 15_000),
  });

  // Token revoked/expired upstream — drop the cache and retry once.
  if (res.status === 401 && !retried) {
    cachedToken = null;
    return saFetch(path, init, true);
  }
  return res;
}

async function callThrowing<T>(
  path: string,
  init: RequestInit & { timeoutMs?: number } = {}
): Promise<T> {
  const res = await saFetch(path, init);
  if (!res.ok) throw new SocialAutoApiError(res.status, await res.text().catch(() => ""));
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  return parseJsonOrThrow<T>(text, (detail) => new SocialAutoApiError(res.status, detail));
}

// ── SocialAuto entity shapes (subset of the API models) ────────────────────

export interface SaAccount {
  id: string;
  platform: string;
  account_id: string;
  username: string | null;
  display_name: string | null;
  avatar_url: string | null;
  status: string;
  account_type?: string;
}

interface SaPostTarget {
  social_account_id: string;
  platform: string;
  username: string | null;
  status: string;
  platform_url?: string | null;
}

interface SaPost {
  id: string;
  status: string;
  content_text: string | null;
  scheduled_at: string | null;
  published_at: string | null;
  created_at: string;
  media_ids: string[];
  targets: SaPostTarget[];
}

interface SaPostList {
  posts: SaPost[];
  total: number;
}

interface SaAccountMetrics {
  account_id: string;
  platform: string;
  username: string;
  followers: number;
  posts_count: number;
  total_impressions: number;
  total_engagement: number;
  avg_engagement_rate: number;
  impressions_change_pct?: number;
  engagement_change_pct?: number;
}

interface SaMediaAsset {
  id: string;
  filename: string | null;
  storage_path: string;
  public_url: string | null;
}

// ── Accounts → PostizIntegration ────────────────────────────────────────────

export async function listAccounts(): Promise<SaAccount[]> {
  return callThrowing<SaAccount[]>("/accounts");
}

// ── Consultation Talk room ──────────────────────────────────────────────────

export interface TalkRoomResult {
  room_url: string | null;
  token: string | null;
  reused: boolean;
}

/** Provision (or reuse) the per-consultation Nextcloud Talk room BEFORE the
 *  Cal.com booking so the guest join link can ride in the booking notes and
 *  the confirmation UI. Best-effort: returns nulls on any failure — the
 *  booking must never block on Talk. */
export async function provisionTalkRoom(data: {
  name: string;
  email: string;
  start: string;
}): Promise<TalkRoomResult | null> {
  try {
    // Bound the WHOLE operation — saFetch's timeoutMs only covers the final
    // fetch; getSaConfig/saLogin (15s, retried once on 401) run before it.
    const res = await Promise.race([
      saFetch("/talk/consult-room", {
        method: "POST",
        body: JSON.stringify(data),
        timeoutMs: 8_000,
      }),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("talk-room provision timed out")), 8_000)
      ),
    ]);
    if (!res.ok) return null;
    return (await res.json()) as TalkRoomResult;
  } catch {
    return null;
  }
}

function accountToIntegration(a: SaAccount): PostizIntegration {
  return {
    id: a.id,
    name: a.display_name || a.username || `${a.platform} account`,
    identifier: a.platform,
    picture: a.avatar_url ?? undefined,
    disabled: a.status !== "active",
  };
}

export async function listAccountsAsIntegrations(): Promise<PostizIntegration[]> {
  const accounts = await listAccounts();
  return accounts.map(accountToIntegration);
}

// ── Posts → PostizPost ──────────────────────────────────────────────────────

const SA_STATUS_TO_POSTIZ_STATE: Record<string, PostizPost["state"]> = {
  draft: "DRAFT",
  scheduled: "QUEUE",
  approved: "QUEUE",
  review: "QUEUE",
  publishing: "QUEUE",
  published: "PUBLISHED",
  failed: "ERROR",
};

function effectiveDate(p: SaPost): string {
  return p.scheduled_at ?? p.published_at ?? p.created_at;
}

const SA_POSTS_PAGE_SIZE = 100;
/** Hard cap per status — 10 pages × 100 posts = 1000/status, far beyond the
 *  ±30d admin window. Prevents an unbounded loop if upstream misreports. */
const SA_POSTS_MAX_PAGES = 10;

async function listStatusPosts(status: string): Promise<SaPost[]> {
  const out: SaPost[] = [];
  for (let page = 1; page <= SA_POSTS_MAX_PAGES; page++) {
    const list = await callThrowing<SaPostList>(
      `/content/posts?status=${status}&page_size=${SA_POSTS_PAGE_SIZE}&page=${page}`
    ).catch(() => ({ posts: [] as SaPost[], total: 0, page, page_size: SA_POSTS_PAGE_SIZE }));
    out.push(...list.posts);
    if (list.posts.length < SA_POSTS_PAGE_SIZE) break;
  }
  return out;
}

/** Fetch every post the admin window can contain: one paginated request set
 *  per status, page_size=100 (the admin window is ±30d — bounded). */
async function listAllPosts(): Promise<SaPost[]> {
  const statuses = [
    "scheduled",
    "published",
    "failed",
    "draft",
    "approved",
    "review",
    "publishing",
  ];
  const lists = await Promise.all(statuses.map(listStatusPosts));
  return lists.flat();
}

/** Posts in a window — exploded per target so each channel shows its own row,
 *  matching the per-integration shape Postiz returned. */
export async function listPostsInWindow(startISO: string, endISO: string): Promise<PostizPost[]> {
  const startMs = new Date(startISO).getTime();
  const endMs = new Date(endISO).getTime();
  const posts = await listAllPosts();
  const out: PostizPost[] = [];
  for (const p of posts) {
    const date = effectiveDate(p);
    const ms = new Date(date).getTime();
    if (ms < startMs || ms > endMs) continue;
    const state = SA_STATUS_TO_POSTIZ_STATE[p.status] ?? "DRAFT";
    if (p.targets.length === 0) {
      out.push({
        id: p.id,
        content: p.content_text ?? "",
        publishDate: date,
        state,
        integration: { id: "", name: "(no channel)", providerIdentifier: "" },
      });
      continue;
    }
    for (const t of p.targets) {
      out.push({
        id: p.id,
        content: p.content_text ?? "",
        publishDate: date,
        state,
        releaseURL: t.platform_url ?? null,
        integration: {
          id: t.social_account_id,
          name: t.username || t.platform,
          providerIdentifier: t.platform,
        },
      });
    }
  }
  out.sort((a, b) => a.publishDate.localeCompare(b.publishDate));
  return out;
}

/** Translate the Postiz create-post body into a SocialAuto post.
 *  `type: now` → create then publish-now; `schedule` → scheduled_at;
 *  `draft` → no scheduled_at. Returns one {postId, integration} entry per
 *  channel to match the Postiz response shape the UI renders. */
export async function createPostFromBody(
  body: CreatePostBody
): Promise<Array<{ postId: string; integration: string }>> {
  const first = body.posts[0];
  const content = first?.value?.[0]?.content ?? "";
  const mediaIds = first?.value?.[0]?.image?.map((i) => i.id).filter(Boolean) ?? [];
  const targetIds = body.posts.map((p) => p.integration.id).filter(Boolean);
  const scheduledAt = body.type === "draft" ? null : body.date;

  const post = await callThrowing<SaPost>("/content/posts", {
    method: "POST",
    body: JSON.stringify({
      content_text: content,
      media_ids: mediaIds,
      scheduled_at: scheduledAt,
      target_account_ids: targetIds,
    }),
  });

  if (body.type === "now") {
    try {
      await callThrowing<SaPost>(`/content/posts/${encodeURIComponent(post.id)}/publish-now`, {
        method: "POST",
      });
    } catch (err) {
      // Don't leave an orphan behind: the post was created with a scheduled_at
      // and would auto-publish later, duplicating whatever the caller retries.
      // Best-effort delete, then surface the original upstream error.
      await callThrowing<void>(`/content/posts/${encodeURIComponent(post.id)}`, {
        method: "DELETE",
      }).catch(() => {});
      throw err;
    }
  }

  return targetIds.map((integration) => ({ postId: post.id, integration }));
}

export async function updatePostFromBody(
  id: string,
  body: CreatePostBody
): Promise<Array<{ postId: string; integration: string }>> {
  const first = body.posts[0];
  const content = first?.value?.[0]?.content;
  const mediaIds = first?.value?.[0]?.image?.map((i) => i.id).filter(Boolean);
  const targetIds = body.posts.map((p) => p.integration.id).filter(Boolean);
  const scheduledAt = body.type === "draft" ? null : body.date;

  await callThrowing<SaPost>(`/content/posts/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify({
      content_text: content,
      media_ids: mediaIds,
      scheduled_at: scheduledAt,
      target_account_ids: targetIds,
    }),
  });
  return targetIds.map((integration) => ({ postId: id, integration }));
}

export async function deletePostById(id: string): Promise<void> {
  try {
    await callThrowing<void>(`/content/posts/${encodeURIComponent(id)}`, { method: "DELETE" });
  } catch (err) {
    if (err instanceof SocialAutoApiError && err.status === 404) return;
    throw err;
  }
}

// ── Media upload → UploadedFile ─────────────────────────────────────────────

export async function uploadFileToSocialAuto(blob: Blob, filename: string): Promise<UploadedFile> {
  const form = new FormData();
  form.append("file", blob, filename);
  const asset = await callThrowing<SaMediaAsset>("/media/upload", {
    method: "POST",
    body: form,
    timeoutMs: 60_000,
  });
  return {
    id: asset.id,
    name: asset.filename ?? filename,
    path: asset.public_url ?? asset.storage_path,
  };
}

/** SocialAuto has no upload-from-url endpoint — fetch the bytes ourselves
 *  (the route layer already blocked private/loopback hosts) and push them
 *  through the same multipart path as a direct file upload. */
export async function uploadFromUrlToSocialAuto(url: string): Promise<UploadedFile> {
  const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new SocialAutoApiError(res.status, `source fetch failed ${res.status}`);
  const blob = await res.blob();
  const filename = url.split("/").pop()?.split("?")[0] || "upload";
  return uploadFileToSocialAuto(blob, filename);
}

/** No slot concept upstream — return the top of the next hour. */
export function nextSlot(_integrationId: string): { date: string } {
  const d = new Date(Date.now() + 60 * 60_000);
  d.setMinutes(0, 0, 0);
  return { date: d.toISOString() };
}

// ── Analytics → PostizAnalyticsMetric ───────────────────────────────────────

export async function getChannelAnalytics(
  accountId: string,
  _lookback: number
): Promise<PostizAnalyticsMetric[]> {
  const m = await callThrowing<SaAccountMetrics>(
    `/analytics/accounts/${encodeURIComponent(accountId)}/metrics?days=${_lookback}`
  );
  const today = new Date().toISOString().slice(0, 10);
  const point = (total: number) => [{ total: String(total), date: today }];
  return [
    { label: "Followers", data: point(m.followers), percentageChange: 0 },
    {
      label: "Impressions",
      data: point(m.total_impressions),
      percentageChange: m.impressions_change_pct ?? 0,
    },
    {
      label: "Engagement",
      data: point(m.total_engagement),
      percentageChange: m.engagement_change_pct ?? 0,
    },
    { label: "Published posts", data: point(m.posts_count), percentageChange: 0 },
    {
      label: "Engagement rate %",
      data: point(Number(m.avg_engagement_rate.toFixed(2))),
      percentageChange: 0,
    },
  ];
}

// ── Top posts / per-post metrics → PostizPostPerformance ────────────────────

export interface SaTopPost {
  post_id: string;
  content_text: string | null;
  platform: string;
  impressions: number;
  engagement: number;
  engagement_rate: number;
  published_at: string | null;
  external_url: string | null;
}

export interface SaPostMetrics {
  post_id: string;
  platform: string;
  impressions: number;
  clicks: number;
  likes: number;
  comments: number;
  shares: number;
  engagement_rate: number;
}

/** Top posts by engagement across the team — `/analytics/top-posts`. */
export async function getTopPosts(days: number, limit = 10): Promise<SaTopPost[]> {
  return callThrowing<SaTopPost[]>(
    `/analytics/top-posts?days=${Math.max(1, Math.min(days, 365))}&limit=${Math.max(1, Math.min(limit, 50))}`
  );
}

/** Per-post metric breakdown — `/analytics/posts/{id}/metrics` returns one
 *  row per channel target. Returns [] for snapshot-only posts that have no
 *  SocialAuto post row (404). */
export async function getPostMetrics(postId: string): Promise<SaPostMetrics[]> {
  try {
    return await callThrowing<SaPostMetrics[]>(
      `/analytics/posts/${encodeURIComponent(postId)}/metrics`
    );
  } catch (err) {
    if (err instanceof SocialAutoApiError && err.status === 404) return [];
    throw err;
  }
}

/** LinkedIn ads control fallback — SocialAuto toggles the ad set through the
 *  Campaign Manager browser sidecar. Used when the site's LinkedIn token
 *  lacks rw_ads. Admin-JWT authed; returns a queued ack (the toggle itself
 *  lands in Slack via the task's notification). */
export async function socialautoAdsControl(
  action: "pause" | "resume" | "status"
): Promise<{ ok: boolean; error?: string }> {
  try {
    await callThrowing("/linkedin/ads-control", {
      method: "POST",
      body: JSON.stringify({ action }),
      timeoutMs: 20_000,
    });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

// ── Publish queue control (Slack buttons → /publishing/*) ──────────────────

/** Requeue a failed publish-queue item. Called by the
 *  `socialauto_retry_queue` Slack button (value = queue item id). */
export async function retryQueueItem(
  queueId: string
): Promise<{ ok: boolean; error?: string; detail?: string }> {
  try {
    await callThrowing(`/publishing/queue/${encodeURIComponent(queueId)}/retry`, {
      method: "POST",
      timeoutMs: 20_000,
    });
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: (err as Error).message,
      detail: err instanceof SocialAutoApiError ? err.body.slice(0, 200) : undefined,
    };
  }
}

/** Cancel a queued/failed publish-queue item. Called by the
 *  `socialauto_cancel_queue` Slack button (value = queue item id). */
export async function cancelQueueItem(queueId: string): Promise<{ ok: boolean; error?: string }> {
  try {
    await callThrowing(`/publishing/queue/${encodeURIComponent(queueId)}/cancel`, {
      method: "POST",
      timeoutMs: 20_000,
    });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

// ── Ops Console ────────────────────────────────────────────────────────────

export interface SaOpsService {
  name: string;
  online: boolean;
  detail: string;
}

export interface SaOpsAccount {
  id: string;
  platform: string;
  username: string | null;
  display_name: string | null;
  status: string;
  account_type: string;
  token_expires_at: string | null;
  audit: Record<string, unknown> | null;
}

export interface SaOpsConsole {
  checked_at: string;
  services: SaOpsService[];
  accounts: SaOpsAccount[];
  publish_queue: Record<string, number>;
  media: {
    ai_generated_assets?: number;
    comfyui_queue?: { pending?: number; running?: number };
  };
  browser_orchestrator: {
    current_platform: string | null;
    queue_length: number;
    lock_held: boolean;
    message: string;
  };
  tiktok_audit: Record<string, unknown> | null;
}

/** GET /ops/console — aggregated service/account/queue/media/audit state. */
export async function getOpsConsole(): Promise<SaOpsConsole> {
  return callThrowing<SaOpsConsole>("/ops/console", { timeoutMs: 20_000 });
}

export type SaOpsAction =
  | { action: "session-heal" }
  | { action: "release-browser-lock" }
  | { action: "set-tiktok-audit"; status: string; reference?: string; detail?: string }
  | { action: "agency-proposal-approve"; id: string }
  | { action: "agency-proposal-reject"; id: string };

/** POST-mapped ops actions — the only mutations the admin UI is allowed to
 *  trigger against the SocialAuto ops surface. Unknown actions 400. */
export async function runOpsAction(action: SaOpsAction): Promise<unknown> {
  switch (action.action) {
    case "session-heal":
      // Must stay under the route's maxDuration (60s) — a longer client-side
      // timeout lets the platform kill the function while the upstream heal
      // is still running, leaving its outcome indeterminate. The heal itself
      // continues server-side on SocialAuto regardless of the response.
      return callThrowing("/ops/session-heal", { method: "POST", timeoutMs: 55_000 });
    case "release-browser-lock":
      return callThrowing("/ops/browser-orchestrator/release", { method: "POST" });
    case "set-tiktok-audit":
      return callThrowing("/ops/tiktok-audit", {
        method: "PUT",
        body: JSON.stringify({
          status: action.status,
          reference: action.reference,
          detail: action.detail,
        }),
      });
    case "agency-proposal-approve":
      return callThrowing(`/agency/proposals/${encodeURIComponent(action.id)}/approve`, {
        method: "POST",
      });
    case "agency-proposal-reject":
      return callThrowing(`/agency/proposals/${encodeURIComponent(action.id)}/reject`, {
        method: "POST",
      });
  }
}

export async function isSocialAutoConfigured(): Promise<boolean> {
  try {
    await getSaConfig();
    return true;
  } catch {
    return false;
  }
}

/** Why a Postiz-shaped create body is invalid, or null when it is valid.
 *  Shared by the single/bulk create routes. */
export function createBodyInvalidDetail(body: CreatePostBody | null | undefined): string | null {
  return !body?.type || !Array.isArray(body.posts) || body.posts.length === 0
    ? "type and posts[] are required"
    : null;
}

/** Shared body validation for the create-post routes — returns a 400
 *  response when the Postiz-shaped body is malformed, null when valid. */
export function invalidCreateBodyResponse(
  body: CreatePostBody | null | undefined
): NextResponse | null {
  const detail = createBodyInvalidDetail(body);
  return detail ? NextResponse.json({ error: "invalid_payload", detail }, { status: 400 }) : null;
}

/** Reads and validates a create-post body — returns the body, or the 400
 *  response the handler should return as-is. */
export async function readCreateBody(req: NextRequest): Promise<CreatePostBody | NextResponse> {
  const body = await readJsonBody<CreatePostBody>(req);
  if (body instanceof NextResponse) return body;
  return invalidCreateBodyResponse(body) ?? body;
}

/** Shared error→response mapping for the /api/admin/postiz/* route handlers —
 *  keeps the SocialAuto upstream contract identical across every route
 *  (503 unconfigured / 429 rate-limit / 502 upstream) without duplicating
 *  the catch block per file. Re-throws anything unexpected. */
export function saErrorToResponse(err: unknown): NextResponse {
  if (err instanceof SocialAutoNotConfiguredError) {
    return NextResponse.json({ error: "socialauto_not_configured" }, { status: 503 });
  }
  if (err instanceof SocialAutoApiError) {
    return NextResponse.json(
      { error: "socialauto_upstream", status: err.status, body: err.body },
      { status: err.status === 429 ? 429 : 502 }
    );
  }
  throw err;
}

/** Entry-point wrapper for the /api/admin/postiz/* routes — admin auth plus
 *  SocialAuto error mapping, so each exported handler holds only its unique
 *  logic instead of repeating the requireAdmin/try-catch boilerplate. */
export function saAdminRoute<C extends { params: Promise<unknown> } = { params: Promise<unknown> }>(
  handler: (_req: NextRequest, _ctx: C) => Promise<NextResponse>
): (_req: NextRequest, _ctx: C) => Promise<NextResponse> {
  return async (req, ctx) => {
    const auth = await requireAdmin(req);
    if (!auth.ok) return auth.response;
    try {
      return await handler(req, ctx);
    } catch (err) {
      return saErrorToResponse(err);
    }
  };
}

/** Parses the request's JSON body — returns the parsed value, or the 400
 *  `invalid_json` response the handler should return as-is. */
export async function readJsonBody<T>(req: NextRequest): Promise<T | NextResponse> {
  try {
    return (await req.json()) as T;
  } catch {
    return NextResponse.json({ error: "invalid_json" }, { status: 400 });
  }
}
