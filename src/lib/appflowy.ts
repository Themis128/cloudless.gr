/**
 * AppFlowy Cloud HTTP client — read-side surface for CMS dual-run,
 * /admin/integrations, and the appflowy-to-lake ETL.
 *
 * Auth modes (tried in order for CMS reads):
 *
 * 1. **User JWT** — GoTrue password grant with APPFLOWY_EMAIL /
 *    APPFLOWY_PASSWORD. Uses `/api/workspace` + `/folder` + `/page-view`
 *    (the surface that works on our self-hosted build).
 * 2. **Service-role JWT** — HS256 with GOTRUE_JWT_SECRET (`role:
 *    supabase_admin`). Targets `/api/admin/*` when that admin surface is
 *    enabled (not available on all AppFlowy Cloud builds).
 *
 * Config (SSM or env):
 * APPFLOWY_API_URL base URL, e.g. https://appflowy.cloudless.gr
 * APPFLOWY_EMAIL + APPFLOWY_PASSWORD for user-JWT reads (preferred)
 * APPFLOWY_JWT_SECRET same value as cluster Secret GOTRUE_JWT_SECRET —
 *   minted service tokens ALSO need APPFLOWY_USER_UUID (the af_user.uuid of
 *   APPFLOWY_EMAIL): GoTrue decodes the full user-JWT claim set and resolves
 *   `sub` against af_user, so a bare supabase_admin token 401s.
 *
 * Both unconfigured → typed `AppFlowyNotConfiguredError` so callers can fall
 * back to "not wired yet" without crashing.
 */
import { createHmac } from "node:crypto";
import { getConfig } from "@/lib/ssm-config";

export class AppFlowyNotConfiguredError extends Error {
  constructor() {
    super(
      "AppFlowy API not configured (APPFLOWY_API_URL plus user credentials or JWT secret missing)"
    );
    this.name = "AppFlowyNotConfiguredError";
  }
}

export class AppFlowyApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly body: string
  ) {
    super(`AppFlowy API error ${status}: ${body.slice(0, 200)}`);
    this.name = "AppFlowyApiError";
  }
}

interface AppFlowyConfig {
  baseUrl: string;
  jwtSecret: string;
  /** af_user.uuid of APPFLOWY_EMAIL — required for the jwtSecret mint lane. */
  userUuid: string;
  email: string;
  password: string;
}

let cachedUserToken: { token: string; expiresAtMs: number } | null = null;
// Time-boxed rather than sticky: a self-signed JWT that GoTrue rejected once
// (e.g. rotated APPFLOWY_JWT_SECRET) stops being offered for the cooldown —
// but a transient 401 (GoTrue restart, clock skew, per-route quirk) must not
// permanently demote every call to the slower password grant.
const SERVICE_JWT_RETRY_COOLDOWN_MS = 15 * 60_000;
let serviceJwtRejectedUntilMs = 0;
const serviceJwtRejected = () => Date.now() < serviceJwtRejectedUntilMs;
const VIEWS_TTL_MS = 60_000;
const WORKSPACES_TTL_MS = 60_000;
let cachedWorkspaces: { value: AppFlowyWorkspace[]; expiresAtMs: number } | null = null;
const cachedViewsByWorkspace = new Map<string, { value: AppFlowyView[]; expiresAtMs: number }>();

async function getAppFlowyConfig(): Promise<AppFlowyConfig> {
  const cfg = await getConfig();
  const baseUrl = (cfg.APPFLOWY_API_URL ?? "").replace(/\/$/, "");
  const jwtSecret = cfg.APPFLOWY_JWT_SECRET ?? "";
  const userUuid = cfg.APPFLOWY_USER_UUID ?? "";
  const email = cfg.APPFLOWY_EMAIL ?? "";
  const password = cfg.APPFLOWY_PASSWORD ?? "";
  if (!baseUrl || (!jwtSecret && !(email && password))) {
    throw new AppFlowyNotConfiguredError();
  }
  return { baseUrl, jwtSecret, userUuid, email, password };
}

function b64url(input: Buffer | string): string {
  return Buffer.from(input)
    .toString("base64")
    .replace(/=+$/, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

// The deployed GoTrue build decodes the full user-JWT claim set —
// `sub` must be a real af_user.uuid (server-side user lookup), and
// email/app_metadata/user_metadata/phone/aal/is_anonymous are required
// fields or the middleware 401s with "fail to decode token". A bare
// supabase_admin-role token is rejected.
function signServiceJwt(cfg: AppFlowyConfig): string | null {
  if (!cfg.userUuid || !cfg.email) return null;
  const header = { alg: "HS256", typ: "JWT" };
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    sub: cfg.userUuid,
    aud: "",
    email: cfg.email,
    phone: "",
    app_metadata: {},
    user_metadata: { email_verified: true },
    role: "authenticated",
    aal: "aal1",
    is_anonymous: false,
    iat: now,
    exp: now + 300,
  };
  const head = b64url(JSON.stringify(header));
  const body = b64url(JSON.stringify(payload));
  const sig = b64url(createHmac("sha256", cfg.jwtSecret).update(`${head}.${body}`).digest());
  return `${head}.${body}.${sig}`;
}

async function getUserAccessToken(cfg: AppFlowyConfig): Promise<string | null> {
  if (!cfg.email || !cfg.password) return null;
  const now = Date.now();
  if (cachedUserToken && cachedUserToken.expiresAtMs > now + 30_000) {
    return cachedUserToken.token;
  }

  // GoTrue on AppFlowy Cloud rejects body-only grant_type with
  // unsupported_grant_type; the grant must be in the query string.
  const res = await fetch(`${cfg.baseUrl}/gotrue/token?grant_type=password`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: cfg.email, password: cfg.password }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    throw new AppFlowyApiError(res.status, await res.text().catch(() => ""));
  }
  const body = (await res.json()) as { access_token?: string; expires_in?: number };
  if (!body.access_token) {
    throw new AppFlowyApiError(res.status, "GoTrue response missing access_token");
  }
  const expiresInSec = typeof body.expires_in === "number" ? body.expires_in : 3600;
  cachedUserToken = {
    token: body.access_token,
    expiresAtMs: now + expiresInSec * 1000,
  };
  return body.access_token;
}

async function resolveBearerToken(cfg: AppFlowyConfig): Promise<string> {
  // Prefer the locally-signed service JWT: HS256 minting is free, while the
  // GoTrue password grant costs a network round-trip (~2.7s on the Pi) on
  // every cold render and each token expiry — and asserts the same identity.
  if (!serviceJwtRejected()) {
    const serviceToken = cfg.jwtSecret ? signServiceJwt(cfg) : null;
    if (serviceToken) return serviceToken;
  }
  const userToken = await getUserAccessToken(cfg);
  if (userToken) return userToken;
  if (cfg.jwtSecret) {
    const serviceToken = signServiceJwt(cfg);
    if (serviceToken) return serviceToken;
  }
  throw new AppFlowyNotConfiguredError();
}

function appflowyRequest(
  cfg: AppFlowyConfig,
  path: string,
  token: string,
  init: RequestInit & { timeoutMs?: number }
): Promise<Response> {
  const { timeoutMs, headers, ...rest } = init;
  return fetch(`${cfg.baseUrl}/api${path}`, {
    ...rest,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      ...headers,
    },
    signal: AbortSignal.timeout(timeoutMs ?? 15_000),
  });
}

async function appflowyFetch(
  path: string,
  init: RequestInit & { timeoutMs?: number } = {}
): Promise<Response> {
  const cfg = await getAppFlowyConfig();
  const usedServiceJwt = !serviceJwtRejected() && cfg.jwtSecret && signServiceJwt(cfg) !== null;
  const res = await appflowyRequest(cfg, path, await resolveBearerToken(cfg), init);
  // A rejected self-signed JWT must not take the CMS down while password
  // credentials still work: fall back to the GoTrue grant once, permanently.
  if (res.status === 401 && usedServiceJwt && cfg.email && cfg.password) {
    serviceJwtRejectedUntilMs = Date.now() + SERVICE_JWT_RETRY_COOLDOWN_MS;
    cachedUserToken = null;
    return appflowyRequest(cfg, path, await resolveBearerToken(cfg), init);
  }
  return res;
}

async function callThrowing<T>(
  path: string,
  init: RequestInit & { timeoutMs?: number } = {}
): Promise<T> {
  const res = await appflowyFetch(path, init);
  if (!res.ok) throw new AppFlowyApiError(res.status, await res.text().catch(() => ""));
  return (await res.json()) as T;
}

export async function isAppFlowyConfigured(): Promise<boolean> {
  try {
    const cfg = await getAppFlowyConfig();
    // Config presence is not enough: with only APPFLOWY_JWT_SECRET set, every
    // call still fails because signServiceJwt needs the user uuid + email for
    // the deployed GoTrue. "Configured" must mean a bearer token is resolvable
    // — structurally, without a network probe: either the user-login path has
    // credentials or the service-JWT triple is complete.
    return Boolean((cfg.email && cfg.password) || (cfg.jwtSecret && cfg.userUuid && cfg.email));
  } catch {
    return false;
  }
}

/** GET /api/health — public, no auth. Returns true if AC pod is responsive. */
export async function pingAppFlowyHealth(): Promise<boolean> {
  try {
    const cfg = await getAppFlowyConfig();
    const r = await fetch(`${cfg.baseUrl}/api/health`, {
      signal: AbortSignal.timeout(5_000),
    });
    return r.ok;
  } catch {
    return false;
  }
}

export interface AppFlowyWorkspace {
  workspace_id: string;
  workspace_name: string;
  owner_uid: number;
  member_count: number;
  created_at: string;
}

export interface AppFlowyUserSummary {
  uid: number;
  uuid: string;
  email: string;
  name: string;
  created_at: string;
}

export async function listAllWorkspaces(): Promise<AppFlowyWorkspace[]> {
  const now = Date.now();
  if (cachedWorkspaces && cachedWorkspaces.expiresAtMs > now) {
    return cachedWorkspaces.value;
  }

  try {
    // User API (works on self-hosted cloudless build)
    const r = await callThrowing<{ data: AppFlowyWorkspace[] }>("/workspace");
    if (r.data?.length) {
      cachedWorkspaces = { value: r.data, expiresAtMs: now + WORKSPACES_TTL_MS };
      return r.data;
    }
  } catch (e) {
    if (e instanceof AppFlowyNotConfiguredError) return [];
    // Fall through to admin surface when user path fails.
  }

  try {
    const r = await callThrowing<{ data: AppFlowyWorkspace[] }>("/admin/workspace");
    const value = r.data ?? [];
    cachedWorkspaces = { value, expiresAtMs: now + WORKSPACES_TTL_MS };
    return value;
  } catch (e) {
    if (e instanceof AppFlowyNotConfiguredError) return [];
    throw e;
  }
}

export async function listAllUsers(): Promise<AppFlowyUserSummary[]> {
  try {
    const r = await callThrowing<{ data: AppFlowyUserSummary[] }>("/admin/user");
    return r.data ?? [];
  } catch (e) {
    if (e instanceof AppFlowyNotConfiguredError) return [];
    throw e;
  }
}

export async function getAppFlowySummary(): Promise<{
  configured: boolean;
  healthy: boolean;
  workspaceCount: number;
  userCount: number;
}> {
  const configured = await isAppFlowyConfigured();
  if (!configured) return { configured: false, healthy: false, workspaceCount: 0, userCount: 0 };
  const [healthy, workspaces, users] = await Promise.all([
    pingAppFlowyHealth(),
    listAllWorkspaces().catch(() => [] as AppFlowyWorkspace[]),
    listAllUsers().catch(() => [] as AppFlowyUserSummary[]),
  ]);
  return {
    configured: true,
    healthy,
    workspaceCount: workspaces.length,
    userCount: users.length,
  };
}

export interface AppFlowyView {
  view_id: string;
  name: string;
  type: "document" | "folder";
  document_id?: string;
  last_edited_time: string;
  cover_image?: string;
  parent_view_id?: string;
}

type FolderNode = {
  view_id?: string;
  name?: string;
  layout?: number;
  last_edited_time?: string;
  has_children?: boolean;
  children?: FolderNode[];
  view?: FolderNode;
};

function flattenFolderViews(
  node: unknown,
  out: AppFlowyView[] = [],
  parentViewId?: string
): AppFlowyView[] {
  if (!node) return out;
  if (Array.isArray(node)) {
    for (const child of node) flattenFolderViews(child, out, parentViewId);
    return out;
  }
  if (typeof node !== "object") return out;

  const n = node as FolderNode;
  const view = n.view ?? n;
  const viewId = view.view_id;
  const name = view.name;
  if (viewId && name) {
    const isFolder = Boolean(view.has_children) || view.layout === 1;
    out.push({
      view_id: viewId,
      name,
      type: isFolder ? "folder" : "document",
      last_edited_time: view.last_edited_time ?? "",
      parent_view_id: parentViewId,
    });
  }
  const childParent = viewId ?? parentViewId;
  if (Array.isArray(view.children)) {
    flattenFolderViews(view.children, out, childParent);
  }
  if (n !== view && Array.isArray(n.children)) {
    flattenFolderViews(n.children, out, childParent);
  }
  return out;
}

export async function listAllViewsDeep(workspaceId: string): Promise<AppFlowyView[]> {
  const now = Date.now();
  const cached = cachedViewsByWorkspace.get(workspaceId);
  if (cached && cached.expiresAtMs > now) {
    return cached.value;
  }

  try {
    const r = await callThrowing<{ data: unknown }>(`/workspace/${workspaceId}/folder?depth=10`, {
      timeoutMs: 30_000,
    });
    const views = flattenFolderViews(r.data);
    if (views.length > 0) {
      // Deduplicate by view_id (folder walk can revisit parents).
      const byId = new Map<string, AppFlowyView>();
      for (const v of views) byId.set(v.view_id, v);
      const value = Array.from(byId.values());
      cachedViewsByWorkspace.set(workspaceId, {
        value,
        expiresAtMs: now + VIEWS_TTL_MS,
      });
      return value;
    }
  } catch (e) {
    if (e instanceof AppFlowyNotConfiguredError) return [];
    // Fresh workspaces often 404 on /folder until the first page exists
    // (AppFlowy-Cloud#1507). Treat as empty rather than a hard failure.
    if (e instanceof AppFlowyApiError && (e.status === 404 || e.status === 400)) {
      cachedViewsByWorkspace.set(workspaceId, {
        value: [],
        expiresAtMs: now + VIEWS_TTL_MS,
      });
      return [];
    }
    // Fall through to admin API.
  }

  try {
    const r = await callThrowing<{ data: AppFlowyView[] }>(`/admin/workspace/${workspaceId}/views`);
    const value = r.data ?? [];
    cachedViewsByWorkspace.set(workspaceId, {
      value,
      expiresAtMs: now + VIEWS_TTL_MS,
    });
    return value;
  } catch (e) {
    if (e instanceof AppFlowyNotConfiguredError) return [];
    if (e instanceof AppFlowyApiError && (e.status === 404 || e.status === 400)) {
      return [];
    }
    throw e;
  }
}

/** Keys adapters parse from CMS page bodies (longest-first to avoid Price⊂StripePriceId). */
const CMS_FIELD_KEYS = [
  "SEO Description",
  "StripePriceId",
  "PublishedAt",
  "Cover Image",
  "Description",
  "CoverImage",
  "GeneratedBy",
  "SEO Title",
  "Read Time",
  "Challenge",
  "Solution",
  "ReadTime",
  "Results",
  "Category",
  "Features",
  "Industry",
  "Summary",
  "Services",
  "Company",
  "Service",
  "Metric1Label",
  "Metric1Value",
  "Metric2Label",
  "Metric2Value",
  "Metric3Label",
  "Metric3Value",
  "Featured",
  "Published",
  "Excerpt",
  "Locale",
  "Answer",
  "Author",
  "Client",
  "Rating",
  "Status",
  "Quote",
  "Price",
  "Order",
  "Slug",
  "Icon",
  "Name",
  "Role",
  "Tags",
  "Date",
  "Title",
  "CTA",
  "Avatar",
  "Question",
] as const;

// Keys whose values are short scalars/tokens — eligible for the tail-delta
// fallback when no `'` terminator follows the value in the collab blob.
const SCALAR_CMS_KEYS = new Set<string>([
  "Metric1Value",
  "Metric2Value",
  "Metric3Value",
  "Featured",
  "Published",
  "Status",
  "Rating",
  "Price",
  "Order",
  "Date",
  "Locale",
  "Role",
  "Company",
]);

function extractStringsFromCollab(encoded: unknown): string {
  if (!encoded) return "";
  let blob: Buffer;
  if (Array.isArray(encoded)) {
    blob = Buffer.from(encoded as number[]);
  } else if (typeof encoded === "string") {
    // Buffer.from(str, "base64") never throws — invalid input decodes leniently.
    blob = Buffer.from(encoded, "base64");
  } else if (Buffer.isBuffer(encoded)) {
    blob = encoded;
  } else {
    return "";
  }

  const latin = blob.toString("latin1");
  // Markdown `**Key**: value` is stored as rich-text bold(Key) + ": value".
  // Reconstruct from CRDT bytes where the key string sits near `: value'`.
  const fields: string[] = [];
  for (const key of CMS_FIELD_KEYS) {
    const keyRe = new RegExp(`(?:^|[^A-Za-z])${key}(?![A-Za-z])`, "g");
    let match: RegExpExecArray | null;
    while ((match = keyRe.exec(latin)) !== null) {
      // Reject keys embedded in a longer key name — e.g. "Description" inside
      // "SEO Description": the boundary char is a space but the char before
      // it is still a letter, so this isn't a standalone key occurrence.
      // Only apply when the boundary is a literal space: in binary CRDT
      // framing the byte before a non-space boundary can coincidentally be
      // an ASCII letter and would wrongly drop a real field.
      const boundaryChar = latin[match.index];
      const beforeBoundary = match.index === 0 ? "" : latin[match.index - 1];
      if (boundaryChar === " " && beforeBoundary && /[A-Za-z]/.test(beforeBoundary)) {
        continue;
      }
      const window = latin.slice(
        match.index + match[0].length,
        match.index + match[0].length + 900
      );
      // The `'` terminator is the next delta's length byte — a field whose
      // value is the LAST delta in the collab text_map has no `'` after it
      // (observed live: `**Featured**: true` tail delta silently parsed as
      // featured=false). For scalar keys the bounded printable-char
      // pattern runs FIRST: it stops at control bytes/quotes, preserves
      // decimals and hyphens, and can't be fooled by a stray `'` into junk
      // capture. The attempt is anchored to the FIRST `:` in the window
      // (the field's own delimiter) — a rejected long value falls through
      // to the quoted pattern instead of skipping to an internal or
      // next-field colon.
      // Between a real `**Key**` and its `:` sit only binary CRDT framing
      // bytes. A gap that is mostly readable text containing spaces means
      // this key occurrence is part of a sentence (e.g. the word "Title"
      // followed by more words), not a field — skip it however far away
      // the next colon happens to be. Requiring a space too keeps larger
      // binary framings (whose coincidental printable bytes rarely include
      // 0x20) from being dropped.
      const colonIdx = window.indexOf(":");
      if (colonIdx < 0) continue;
      const gap = window.slice(0, colonIdx);
      const gapPrintable = gap.replace(/[^\x20-\x7e]/g, "").length;
      if (gapPrintable > 8 && gap.includes(" ")) continue;
      const fieldWindow = window.slice(colonIdx);
      let valueMatch: RegExpExecArray | null = null;
      if (SCALAR_CMS_KEYS.has(key)) {
        valueMatch = /^:\s*([^\x00-\x1f\x7f']{1,59})(?![^\x00-\x1f\x7f'])/.exec(fieldWindow);
      }
      valueMatch ??= /:\s*([^']{1,800})'/.exec(fieldWindow);
      if (valueMatch?.[1]) {
        const value = Buffer.from(valueMatch[1], "latin1")
          .toString("utf8")
          .replace(/[\u0000-\u001f\u007f-\u009f\ufffd]+/g, "")
          .replace(/[^\w\s.,;:!?'"€$%()/%+\-–—/]+$/u, "")
          .replace(/\s+/g, " ")
          .trim();
        if (value) {
          fields.push(`**${key}**: ${value}`);
          break;
        }
      }
    }
  }
  if (fields.length > 0) {
    return Array.from(new Set(fields)).join("\n");
  }

  const matches = latin.match(/[\x20-\x7e]{4,}/g) ?? [];
  const skip = new Set([
    "data",
    "document",
    "blocks",
    "meta",
    "children_map",
    "text_map",
    "page_id",
    "page",
    "parent",
    "children",
    "external_id",
    "external_type",
    "paragraph",
    "text",
    "bold",
    "true",
    "null",
  ]);
  return matches
    .map((raw) => raw.replace(/'+$/g, "").trim())
    .filter((s) => {
      if (!s || skip.has(s)) return false;
      if (s.startsWith("$") || s.startsWith("w$")) return false;
      if (/^[A-Za-z0-9_-]{6,14}\(?$/.test(s)) return false;
      if (/^\*\*[A-Za-z][^*]+\*\*:/.test(s)) return true;
      if (s.includes(" ") && s.length >= 24) return true;
      return false;
    })
    .join("\n");
}

type AppFlowyCollabJsonBlock = {
  id?: string;
  ty?: string;
  data?: unknown;
  external_id?: string | null;
  external_type?: string | null;
  parent?: string | null;
  children?: string | null;
};

type AppFlowyCollabJsonDocument = {
  page_id?: string;
  blocks?: Record<string, AppFlowyCollabJsonBlock>;
  meta?: {
    children_map?: Record<string, unknown>;
    text_map?: Record<string, unknown>;
  };
};

export interface GetDocumentOptions {
  /** Prefer the structured collab JSON endpoint (AppFlowy Cloud >=0.19). */
  preferCollabJson?: boolean;
}

const CMS_FIELD_KEY_SET = new Set<string>(CMS_FIELD_KEYS);

// Normalized (lowercase, space/underscore/hyphen-stripped) → canonical key.
// Collab docs aren't guaranteed to use canonical casing/spacing (`status:`,
// `SEOTitle:`); matching loosely here and emitting the canonical `**Key**`
// keeps the blog parser's normalizeMetadataKey symmetric with the renderer.
const CMS_FIELD_KEY_LOOKUP = new Map<string, string>();
for (const cmsKey of CMS_FIELD_KEYS) {
  CMS_FIELD_KEY_LOOKUP.set(cmsKey.toLowerCase().replace(/[\s_-]+/g, ""), cmsKey);
}

/** True when `key` (any casing/spacing) names a known CMS field — used by
 *  adapters to skip non-blog CMS fields in a leading metadata block. */
export function isCmsMetadataKey(key: string): boolean {
  return CMS_FIELD_KEY_LOOKUP.has(key.toLowerCase().replace(/[\s_-]+/g, ""));
}

function childIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.length > 0);
}

function insertToText(insert: unknown): string {
  if (insert == null) return "";
  // `insert` is usually a string but can nest delta shapes — recurse so an
  // object never stringifies to "[object Object]".
  if (typeof insert === "object") return textMapValueToPlainText(insert);
  if (typeof insert === "string") return insert;
  if (typeof insert === "number" || typeof insert === "boolean") return String(insert);
  return "";
}

function deltaPartToText(part: unknown): string {
  if (typeof part === "string") return part;
  if (part && typeof part === "object" && "insert" in part) {
    return insertToText((part as { insert: unknown }).insert);
  }
  return "";
}

function looksLikeDelta(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.some(
      (part) =>
        part !== null &&
        typeof part === "object" &&
        ("insert" in part || "delete" in part || "retain" in part)
    );
  }
  return value !== null && typeof value === "object" && ("insert" in value || "delta" in value);
}

function textMapValueToPlainText(value: unknown): string {
  if (typeof value === "string") {
    // Some collab builds serialize deltas as JSON strings — parse those so
    // raw `[{"insert":...}]` payloads don't leak into rendered documents.
    // Only recurse when the parsed value is actually a delta shape, so a
    // literal `"[]"`/`"[1]"` string isn't silently dropped.
    const trimmed = value.trim();
    if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (looksLikeDelta(parsed)) return textMapValueToPlainText(parsed);
      } catch {
        // Not JSON — fall through and return verbatim.
      }
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(deltaPartToText).join("");
  }
  if (value && typeof value === "object") {
    if ("insert" in value) return insertToText((value as { insert: unknown }).insert);
    if ("delta" in value) return textMapValueToPlainText((value as { delta: unknown }).delta);
  }
  return "";
}

function parseBlockData(data: unknown): Record<string, unknown> {
  if (data && typeof data === "object" && !Array.isArray(data)) {
    return data as Record<string, unknown>;
  }
  if (typeof data !== "string" || !data.trim()) return {};
  try {
    const parsed = JSON.parse(data) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function matchCmsFieldLine(line: string): { key: string; value: string } | null {
  // Manual `Key: value` split — the bounded-charset regex form trips Sonar's
  // super-linear-backtracking analysis; keys never contain a colon. The raw
  // (untrimmed) slice must match so indented/list lines can't pose as fields.
  const colon = line.indexOf(":");
  if (colon <= 0) return null;
  const keyRaw = line.slice(0, colon);
  if (!/^[A-Za-z][A-Za-z0-9 ]{0,60}$/.test(keyRaw)) return null;
  const keyTrimmed = keyRaw.trim();
  const key = CMS_FIELD_KEY_SET.has(keyTrimmed)
    ? keyTrimmed
    : CMS_FIELD_KEY_LOOKUP.get(keyTrimmed.toLowerCase().replace(/[\s_-]+/g, ""));
  if (!key) return null;
  return { key, value: line.slice(colon + 1).trim() };
}

function formatCollabBlockLine(
  block: AppFlowyCollabJsonBlock,
  text: string,
  depth: number
): string {
  const type = (block.ty ?? "").toLowerCase();
  const data = parseBlockData(block.data);
  const indent = depth > 0 ? "  ".repeat(depth) : "";
  const trimmed = text.trim();

  if (type === "divider") return "---";
  if (!trimmed) return "";
  if (type === "heading") {
    const rawLevel = Number(data.level);
    const level = Number.isFinite(rawLevel) ? Math.min(6, Math.max(1, Math.round(rawLevel))) : 2;
    return `${"#".repeat(level)} ${trimmed}`;
  }
  if (type === "quote" || type === "quote_block") return `${indent}> ${trimmed}`;
  if (type.includes("bullet")) return `${indent}- ${trimmed}`;
  if (type.includes("numbered")) return `${indent}1. ${trimmed}`;
  if (type.includes("todo")) {
    const checked = data.checked === true || data.done === true ? "x" : " ";
    return `${indent}- [${checked}] ${trimmed}`;
  }
  if (type === "code" || type === "code_block") return `\`\`\`\n${text.trim()}\n\`\`\``;
  return `${indent}${trimmed}`;
}

/** Prefix for lines after a soft break inside one block — keeps list/quote
 *  formatting intact instead of letting continuations render as paragraphs. */
function collabContinuationPrefix(type: string, depth: number): string {
  const indent = depth > 0 ? "  ".repeat(depth) : "";
  if (type === "quote" || type === "quote_block") return `${indent}> `;
  if (type.includes("bullet")) return `${indent}  `;
  if (type.includes("numbered")) return `${indent}   `;
  if (type.includes("todo")) return `${indent}      `;
  return indent;
}

/**
 * Render the AppFlowy collab JSON tree into the same markdown-ish text shape
 * the CMS adapters already consume. The JSON endpoint exposes ordered blocks
 * and plain text, unlike the byte-level heuristic fallback below.
 */
type CollabWalkContext = {
  blocks: Record<string, AppFlowyCollabJsonBlock>;
  childrenMap: Record<string, unknown>;
  textMap: Record<string, unknown>;
  lines: string[];
  seen: Set<string>;
};

function walkCollabBlock(blockId: string, depth: number, ctx: CollabWalkContext): void {
  if (ctx.seen.has(blockId)) return;
  ctx.seen.add(blockId);
  const block = ctx.blocks[blockId];
  if (!block) return;
  const externalId = typeof block.external_id === "string" ? block.external_id : "";
  const text = externalId ? textMapValueToPlainText(ctx.textMap[externalId]) : "";
  const type = (block.ty ?? "").toLowerCase();
  const isCode = type === "code" || type === "code_block";
  // Soft breaks (Shift+Enter) put `\n` inside a single block's text — CMS
  // fields stacked that way (`Date: x\nStatus: Draft`) must still parse
  // line-by-line. Code blocks keep their newlines as content; other types
  // get continuation markers so list/quote formatting survives the split.
  const segments = isCode ? [text] : text.split("\n");
  const firstLine = formatCollabBlockLine(block, segments[0] ?? "", depth);
  if (firstLine) ctx.lines.push(firstLine);
  if (!isCode) {
    for (const seg of segments.slice(1)) {
      const trimmedSeg = seg.trim();
      if (trimmedSeg) {
        ctx.lines.push(`${collabContinuationPrefix(type, depth)}${trimmedSeg}`);
      }
    }
  }
  const nested = block.children ? childIds(ctx.childrenMap[block.children]) : [];
  for (const childId of nested) walkCollabBlock(childId, depth + 1, ctx);
}

/** CMS fields only count inside the leading metadata block — bolding a
 *  `Key: value` line that appears in body prose would let the adapters'
 *  field parsers mistake it for real metadata (and the blog parser would
 *  strip/unpublish on it). `---` fences and `_Notion…_` notes are
 *  transparent throughout the header; headings are transparent only
 *  BEFORE the first field — mirroring cmsBodyStart in appflowy-blog. */
function promoteCmsHeaderFields(lines: string[]): string[] {
  const rendered: string[] = [];
  let headerOpen = true;
  let sawField = false;
  for (const line of lines) {
    if (headerOpen) {
      if (/^-{3,}$/.test(line) || /^_(?:Notion page ID|Created|Source):/i.test(line)) {
        rendered.push(line);
        continue;
      }
      if (!sawField && /^#{1,6} /.test(line)) {
        rendered.push(line);
        continue;
      }
      const field = matchCmsFieldLine(line);
      if (field) {
        sawField = true;
        rendered.push(`**${field.key}**: ${field.value}`.trimEnd());
        continue;
      }
      headerOpen = false;
    }
    rendered.push(line);
  }
  return rendered;
}

function renderCollabJsonDocument(document: unknown): string {
  if (!document || typeof document !== "object") return "";
  const doc = document as AppFlowyCollabJsonDocument;
  const blocks = doc.blocks && typeof doc.blocks === "object" ? doc.blocks : {};
  const childrenMap = doc.meta?.children_map ?? {};
  const textMap = doc.meta?.text_map ?? {};
  const pageId = typeof doc.page_id === "string" ? doc.page_id : "";
  const root =
    (pageId ? blocks[pageId] : undefined) ??
    Object.values(blocks).find((block) => block.ty === "page");
  if (!root) return "";

  const rootId = root.id ?? pageId;
  const rootChildren = root.children ? childIds(childrenMap[root.children]) : [];
  const orderedRootChildren =
    rootChildren.length > 0
      ? rootChildren
      : Object.values(blocks)
          .filter((block) => block.parent === rootId && typeof block.id === "string")
          .map((block) => block.id as string);

  const ctx: CollabWalkContext = {
    blocks,
    childrenMap,
    textMap,
    lines: [],
    seen: new Set<string>(),
  };
  for (const blockId of orderedRootChildren) walkCollabBlock(blockId, 0, ctx);
  return promoteCmsHeaderFields(ctx.lines).join("\n\n");
}

function collabJsonDocumentFromPayload(payload: unknown): unknown {
  if (!payload || typeof payload !== "object") return null;
  const data = (payload as { data?: unknown }).data;
  if (!data || typeof data !== "object") return null;
  const collab = (data as { collab?: unknown }).collab;
  if (collab && typeof collab === "object" && "document" in collab) {
    return (collab as { document?: unknown }).document ?? null;
  }
  if ("document" in data) return (data as { document?: unknown }).document ?? null;
  return null;
}

/** The collab JSON endpoint answered but the payload/document shape isn't
 *  recognized — older self-hosted builds may differ, so callers may fall
 *  back to the page-view heuristic for these (unlike transient failures). */
class CollabJsonShapeError extends Error {}

async function getDocumentFromCollabJson(workspaceId: string, viewId: string): Promise<unknown> {
  const response = await callThrowing<unknown>(
    `/workspace/v1/${encodeURIComponent(workspaceId)}/collab/${encodeURIComponent(viewId)}/json?collab_type=0`,
    { timeoutMs: 15_000 }
  );
  const document = collabJsonDocumentFromPayload(response);
  if (!document) throw new CollabJsonShapeError("appflowy collab json response missing document");
  const text = renderCollabJsonDocument(document);
  // A malformed/unexpected document shape renders as "" — treat that as a
  // fetch failure so callers fall back to the page-view endpoint instead of
  // caching an empty body.
  if (!text.trim()) {
    throw new CollabJsonShapeError("appflowy collab json rendered empty document");
  }
  return { text, content: [text], raw: response, extraction: "collab-json" };
}

/** Try the structured collab-JSON endpoint; returns null only when it is
 *  genuinely absent (older/self-hosted builds: 4xx) or returns an
 *  unrecognized shape — those degrade to the page-view heuristic. Transient
 *  failures (5xx, timeouts, network) propagate: degrading to the heuristic
 *  for those can cache a metadata-only document for 24h via
 *  getDocumentAtRevision. */
async function getDocumentViaCollabJson(workspaceId: string, viewId: string): Promise<unknown> {
  try {
    return await getDocumentFromCollabJson(workspaceId, viewId);
  } catch (e) {
    if (e instanceof AppFlowyNotConfiguredError) throw e;
    const endpointMissing =
      e instanceof AppFlowyApiError && [400, 404, 405, 501].includes(e.status);
    if (!endpointMissing && !(e instanceof CollabJsonShapeError)) throw e;
    return null;
  }
}

export async function getDocument(
  workspaceId: string,
  viewId: string,
  options: GetDocumentOptions = {}
): Promise<unknown> {
  if (options.preferCollabJson) {
    const viaCollabJson = await getDocumentViaCollabJson(workspaceId, viewId);
    if (viaCollabJson) return viaCollabJson;
  }

  try {
    const r = await callThrowing<{
      data?: {
        view?: AppFlowyView;
        data?: { encoded_collab?: unknown; row_data?: unknown };
      };
    }>(`/workspace/${workspaceId}/page-view/${viewId}`);
    const encoded = r.data?.data?.encoded_collab;
    const text = extractStringsFromCollab(encoded);
    return { text, content: text ? [text] : [], raw: r.data, extraction: "page-view" };
  } catch (e) {
    if (e instanceof AppFlowyNotConfiguredError) throw e;
    // Fall through to admin document endpoint.
  }

  const r = await callThrowing<{ data: unknown }>(
    `/admin/workspace/${encodeURIComponent(workspaceId)}/document/${encodeURIComponent(viewId)}`
  );
  return r.data;
}

/**
 * Revision-aware in-process document cache. `last_edited_time` is part of the
 * cache key: an AppFlowy edit creates a fresh key, while unchanged pages are
 * served from memory instead of re-fetching every CMS document on each ISR
 * render. This deliberately does not use `unstable_cache` — the public
 * blog/testimonial lists already use it, and nested unstable_cache entries
 * bypass the Data Cache. The Pi runtime is a long-lived Node process, so the
 * same process-local pattern as the workspace/view/token caches above is the
 * effective layer. Failed fetches are not cached.
 */
const DOCUMENT_REVISION_TTL_MS = 24 * 60 * 60 * 1000;
const cachedDocumentsByRevision = new Map<
  string,
  { value: Promise<unknown>; expiresAtMs: number }
>();

export async function getDocumentAtRevision(
  workspaceId: string,
  viewId: string,
  revision: string,
  options: GetDocumentOptions = {}
): Promise<unknown> {
  const extractionMode = options.preferCollabJson ? "collab-json" : "page-view";
  const key = `${workspaceId}:${viewId}:${revision}:${extractionMode}`;
  const now = Date.now();
  const cached = cachedDocumentsByRevision.get(key);
  if (cached && cached.expiresAtMs > now) return cached.value;

  const value = getDocument(workspaceId, viewId, options)
    .then(async (doc) => {
      if (await shouldDropCachedDocument(doc, options)) {
        cachedDocumentsByRevision.delete(key);
      }
      return doc;
    })
    .catch((error) => {
      cachedDocumentsByRevision.delete(key);
      throw error;
    });
  if (cachedDocumentsByRevision.size > 500) {
    for (const [k, entry] of cachedDocumentsByRevision) {
      if (entry.expiresAtMs <= now) cachedDocumentsByRevision.delete(k);
    }
  }
  cachedDocumentsByRevision.set(key, {
    value,
    expiresAtMs: now + DOCUMENT_REVISION_TTL_MS,
  });
  return value;
}

/** A cached entry is dropped when the doc is empty, or when it was served by
 *  a fallback path rather than the requested one: a `preferCollabJson` fetch
 *  that degraded to the page-view heuristic yields metadata-stub text, and
 *  persisting it for 24h would mask the collab endpoint when it recovers. */
async function shouldDropCachedDocument(
  doc: unknown,
  options: GetDocumentOptions
): Promise<boolean> {
  if (!(await extractDocText(doc)).trim()) return true;
  if (!options.preferCollabJson) return false;
  const extraction =
    doc && typeof doc === "object" ? (doc as { extraction?: unknown }).extraction : undefined;
  return extraction !== "collab-json";
}

// Lines written into every page by the Notion→AppFlowy migration. They are
// metadata noise for readers and must not render on public surfaces.
const MIGRATION_FOOTER_RE =
  /^_(?:Notion page ID:|Source:\s*https?:\/\/[^\s]*notion\.|Created:\s*\d{4}-\d{2}-\d{2}T)[^\n]*_\s*$/gim;

function stripMigrationFooters(markdown: string): string {
  const stripped = markdown.replace(MIGRATION_FOOTER_RE, "");
  return (stripped === markdown ? stripped : stripped.replace(/\n{3,}/g, "\n\n")).trim();
}

export async function extractDocText(doc: unknown): Promise<string> {
  try {
    const data = doc as { text?: string; content?: unknown[] };
    if (data.text) return stripMigrationFooters(data.text);
    if (Array.isArray(data.content)) {
      return stripMigrationFooters(
        data.content
          .map((c) => {
            if (typeof c === "string") return c;
            if (c && typeof c === "object" && "text" in c)
              return String((c as { text: unknown }).text);
            return "";
          })
          .join("\n")
      );
    }
    return "";
  } catch {
    return "";
  }
}

/**
 * Fetch and extract document markdown for many views concurrently.
 * Failed documents resolve to null — callers decide whether to keep
 * the view with empty markdown or skip it entirely.
 */
export async function fetchViewMarkdownMap(
  workspaceId: string,
  views: AppFlowyView[],
  options: GetDocumentOptions = {}
): Promise<Map<string, string | null>> {
  const entries = await Promise.all(
    views.map(async (view) => {
      try {
        const doc = view.last_edited_time
          ? await getDocumentAtRevision(workspaceId, view.view_id, view.last_edited_time, options)
          : await getDocument(workspaceId, view.view_id, options);
        return [view.view_id, await extractDocText(doc)] as const;
      } catch {
        return [view.view_id, null] as const;
      }
    })
  );
  return new Map(entries);
}

export async function markdownToHtml(markdown: string): Promise<string> {
  return markdown
    .replace(/^# (.*$)/gm, "<h1>$1</h1>")
    .replace(/^## (.*$)/gm, "<h2>$1</h2>")
    .replace(/^### (.*$)/gm, "<h3>$1</h3>")
    .replace(/\*\*(.*?)\*\*/g, "<strong>$1</strong>")
    .replace(/\*(.*?)\*/g, "<em>$1</em>")
    .replace(/`(.*?)`/g, "<code>$1</code>")
    .replace(/\n\n/g, "</p><p>")
    .replace(/\n/g, "<br/>");
}

export async function listWorkspaceViews(workspaceId: string): Promise<AppFlowyView[]> {
  return listAllViewsDeep(workspaceId);
}

export async function searchDocuments(workspaceId: string, query: string): Promise<AppFlowyView[]> {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  try {
    const views = await listAllViewsDeep(workspaceId);
    return views.filter((v) => v.name.toLowerCase().includes(q));
  } catch (e) {
    if (e instanceof AppFlowyNotConfiguredError) return [];
    throw e;
  }
}

export interface AppFlowyFolderView {
  view_id: string;
  parent_view_id?: string;
  name: string;
  is_space?: boolean;
  layout: number;
  children?: AppFlowyFolderView[];
  last_edited_time?: string;
}

export interface CreatePageParams {
  parent_view_id: string;
  layout?: number;
  name?: string;
  page_data?: unknown;
  view_id?: string;
  collab_id?: string;
}

export interface AppFlowyBlock {
  type: string;
  data?: Record<string, unknown>;
}

/**
 * Return the workspace folder tree (root + children). The root view is the
 * workspace root; its children are typically spaces such as "General".
 */
export async function getWorkspaceFolder(
  workspaceId: string,
  depth = 2
): Promise<AppFlowyFolderView | null> {
  try {
    const r = await callThrowing<{ data: AppFlowyFolderView }>(
      `/workspace/${workspaceId}/folder?depth=${depth}`,
      { timeoutMs: 30_000 }
    );
    return r.data ?? null;
  } catch (e) {
    if (e instanceof AppFlowyNotConfiguredError) return null;
    if (e instanceof AppFlowyApiError && (e.status === 404 || e.status === 400)) return null;
    throw e;
  }
}

/**
 * Create a new page under a parent view. Returns the new page view_id.
 */
export async function createPage(
  workspaceId: string,
  params: CreatePageParams
): Promise<{ view_id: string } | null> {
  try {
    const r = await callThrowing<{ data: { view_id: string } }>(
      `/workspace/${workspaceId}/page-view`,
      {
        method: "POST",
        body: JSON.stringify({
          layout: params.layout ?? 0,
          ...params,
        }),
      }
    );
    // Invalidate cached views for this workspace.
    cachedViewsByWorkspace.delete(workspaceId);
    return r.data ?? null;
  } catch (e) {
    if (e instanceof AppFlowyNotConfiguredError) return null;
    console.error("[appflowy] createPage failed:", e);
    return null;
  }
}

/**
 * Append blocks to the end of a document page.
 */
export async function appendBlockToPage(
  workspaceId: string,
  viewId: string,
  blocks: AppFlowyBlock[]
): Promise<boolean> {
  try {
    const r = await appflowyFetch(`/workspace/${workspaceId}/page-view/${viewId}/append-block`, {
      method: "POST",
      body: JSON.stringify({ blocks }),
    });
    if (!r.ok) {
      const body = await r.text().catch(() => "");
      console.error("[appflowy] appendBlockToPage failed:", r.status, body.slice(0, 200));
      return false;
    }
    cachedViewsByWorkspace.delete(workspaceId);
    return true;
  } catch (e) {
    if (e instanceof AppFlowyNotConfiguredError) return false;
    console.error("[appflowy] appendBlockToPage failed:", e);
    return false;
  }
}

/** Move a page/view to the workspace trash (AppFlowy "archive" — recoverable). */
export async function movePageToTrash(workspaceId: string, viewId: string): Promise<boolean> {
  try {
    const res = await appflowyFetch(`/workspace/${workspaceId}/page-view/${viewId}/move-to-trash`, {
      method: "POST",
      body: JSON.stringify({}),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      console.error("[appflowy] movePageToTrash failed:", res.status, body.slice(0, 200));
      return false;
    }
    cachedViewsByWorkspace.delete(workspaceId);
    return true;
  } catch (e) {
    if (e instanceof AppFlowyNotConfiguredError) return false;
    console.error("[appflowy] movePageToTrash failed:", e);
    return false;
  }
}

/** Rename a page/view (used for editorial status via [Draft]/[Review]/[Archived] prefixes). */
export async function updateViewName(
  workspaceId: string,
  viewId: string,
  name: string
): Promise<boolean> {
  try {
    // PATCH on the collection resource is 405 — the route is /page-view/{id}.
    const res = await appflowyFetch(`/workspace/${workspaceId}/page-view/${viewId}`, {
      method: "PATCH",
      body: JSON.stringify({ name }),
    });
    cachedViewsByWorkspace.delete(workspaceId);
    return res.ok;
  } catch (e) {
    if (e instanceof AppFlowyNotConfiguredError) return false;
    console.error("[appflowy] updateViewName failed:", e);
    return false;
  }
}
