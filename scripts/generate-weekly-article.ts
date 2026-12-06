/**
 * Weekly Article Generator
 *
 * Picks the least-recently-used Category from AppFlowy blog pages,
 * asks our /api/internal/ai/generate endpoint to author a fresh article in
 * that category (avoiding topic repetition with recent posts), and inserts
 * the result as a Draft page in AppFlowy for human review. Slack-pings the
 * editor with a link.
 *
 * The generation endpoint tries Cloudflare Workers AI first (free tier) and
 * falls back to AWS Bedrock Claude — so this cron does NOT depend on an
 * Anthropic.com account or its credit balance.
 *
 * Designed to run from .github/workflows/weekly-article-draft.yml on
 * Monday 06:00 UTC. Self-contained — reads env directly, talks to AppFlowy
 * via raw fetch and to Cloudflare Workers AI over HTTPS.
 *
 * AI generation strategy:
 *   1. If CLOUDFLARE_ACCOUNT_ID + CLOUDFLARE_API_TOKEN are set, call the
 *      Workers AI REST API directly. This is the preferred path — it
 *      bypasses the cloudless.gr Cloudflare Worker (which has a 10s CPU
 *      limit on the Free plan) and lets the 70B model finish a 4096-token
 *      generation that typically takes 20-30s.
 *   2. Otherwise fall back to /api/internal/ai/generate, which itself
 *      tries Workers AI then Bedrock. Used for local dev or when the
 *      runner cannot hold CF creds.
 *
 * Required env:
 *   APPFLOWY_API_URL             AppFlowy self-hosted base URL
 *   APPFLOWY_EMAIL               AppFlowy login email
 *   APPFLOWY_PASSWORD            AppFlowy login password
 *
 * Path A (direct, preferred) — supply both:
 *   CLOUDFLARE_ACCOUNT_ID        Account id (currently inlined in deploy.yml)
 *   CLOUDFLARE_API_TOKEN         Token with Workers AI Read + Write
 *
 * Path B (route fallback) — supply both:
 *   AI_GENERATE_SECRET           Shared secret for /api/internal/ai/generate
 *   SITE_URL                     Base URL of the Lambda/pod hosting the route
 *
 *   SLACK_WEBHOOK_URL            (optional) pings the team on success
 *
 * Exit codes:
 *   0  draft created (or Slack-pinged failure that we want to surface)
 *   1  hard failure (config error, AppFlowy API down, bad JSON)
 *
 * Quality gates (Layer 1 + Layer 2 — see scripts/article-quality-gates.ts):
 *   After generation we run deterministic gates (word count, structure,
 *   slug uniqueness, banned phrases, title novelty, forbidden topics) and
 *   an LLM critic (Cloudflare llama-3.1-8b). If ALL gates pass AND the
 *   critic verdict is "pass" with overall ≥ 7.0, the draft is created with
 *   the name prefix "[Review]" — this is the auto-promote path; the Monday
 *   09:00 UTC publisher cron sends it without any human touch. Otherwise the
 *   draft is created with the "[Draft]" prefix and the operator is DM'd with
 *   the exact reasons + critic feedback. (The prefix is required — pages
 *   without [Blog]/[Review]/[Draft]/[Archived] are invisible to the site.)
 */

import { randomUUID } from "node:crypto";
import { runGates, type AutoPromoteVerdict } from "./article-quality-gates";

const SITE_URL_DEFAULT = "https://cloudless.gr";
/** Cloudflare Workers AI model. Route will fall back to llama-3-70b and then
 *  Bedrock Claude 3.5 Haiku if this model errors or is rate-limited. */
const CF_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";

export const CATEGORIES = ["Cloud", "Serverless", "Analytics", "AI Marketing"] as const;
export type Category = (typeof CATEGORIES)[number];

function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) {
    console.error(`[generate-weekly-article] missing env var: ${name}`);
    process.exit(1);
  }
  return v;
}

export interface RecentPost {
  title: string;
  category: Category;
  /** ISO date the publisher set, falls back to created_at */
  date: string;
  slug: string;
}

// ── AppFlowy (self-hosted Notion replacement) ─────────────────────────────────

function slugify(name: string): string {
  return name.toLowerCase().replace(/\s+/g, "-").replace(/[^a-z0-9-]/g, "").replace(/-+/g, "-").replace(/^-|-$/g, "");
}

async function appflowyLogin(): Promise<{ token: string; workspaceId: string; base: string }> {
  const base = requireEnv("APPFLOWY_API_URL").replace(/\/$/, "");
  const email = requireEnv("APPFLOWY_EMAIL");
  const password = requireEnv("APPFLOWY_PASSWORD");
  const res = await fetch(`${base}/gotrue/token?grant_type=password`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  if (!res.ok) throw new Error(`AppFlowy login failed: ${res.status}`);
  const data = (await res.json()) as { access_token: string };
  const token = data.access_token;
  const wsRes = await fetch(`${base}/api/workspace`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!wsRes.ok) throw new Error(`AppFlowy workspace fetch failed: ${wsRes.status}`);
  const wsData = (await wsRes.json()) as { data: Array<{ workspace_id: string }> };
  const workspaceId = wsData.data[0]?.workspace_id ?? "";
  if (!workspaceId) throw new Error("No AppFlowy workspace found");
  return { token, workspaceId, base };
}

// AppFlowy-Cloud 0.17.x has no /search endpoint (it returned 404 every run
// since mid-Aug). The app-side equivalent walks /workspace/{id}/folder?depth=10
// and filters client-side — same approach here: documents under the "Blog"
// folder are the blog posts.
type FolderNode = {
  view_id?: string;
  name?: string;
  layout?: number;
  last_edited_time?: string;
  has_children?: boolean;
  children?: FolderNode[];
  view?: FolderNode;
};

export interface FlatView {
  view_id: string;
  name: string;
  isFolder: boolean;
  lastEdited: string;
  inBlogFolder: boolean;
}

export function flattenFolderViews(
  node: unknown,
  inBlog = false,
  out: FlatView[] = []
): FlatView[] {
  if (!node) return out;
  if (Array.isArray(node)) {
    for (const child of node) flattenFolderViews(child, inBlog, out);
    return out;
  }
  if (typeof node !== "object") return out;
  const n = node as FolderNode;
  const view = n.view ?? n;
  const isFolder = Boolean(view.has_children) || view.layout === 1;
  // Blog posts live under both "Blog" and "Blog Posts" folders.
  const childInBlog =
    inBlog || (isFolder && /^blog\b/i.test(view.name?.trim() ?? ""));
  if (view.view_id && view.name) {
    out.push({
      view_id: view.view_id,
      name: view.name,
      isFolder,
      lastEdited: view.last_edited_time ?? "",
      inBlogFolder: inBlog,
    });
  }
  if (Array.isArray(view.children))
    flattenFolderViews(view.children, childInBlog, out);
  if (n !== view && Array.isArray(n.children))
    flattenFolderViews(n.children, childInBlog, out);
  return out;
}

/**
 * Pull the 12 most-recent blog Document pages from AppFlowy for:
 *   1. computing LRU category
 *   2. sending recent titles to Claude so it doesn't repeat topics
 *
 * AppFlowy pages don't have typed Category/Date properties.
 * Category is inferred from the page name (first matching keyword wins).
 * Date is the page's last_edited_time.
 */
async function fetchRecentPosts(): Promise<RecentPost[]> {
  const { token, workspaceId, base } = await appflowyLogin();
  const res = await fetch(
    `${base}/api/workspace/${workspaceId}/folder?depth=10`,
    { headers: { Authorization: `Bearer ${token}` } }
  );
  // Fresh workspaces can 404 on /folder (AppFlowy-Cloud#1507) — treat as empty.
  if (res.status === 404 || res.status === 400) return [];
  if (!res.ok) throw new Error(`AppFlowy folder list failed: ${res.status}`);
  const data = (await res.json()) as { data: unknown };
  const views = flattenFolderViews(data.data);
  const byId = new Map<string, FlatView>();
  for (const v of views) byId.set(v.view_id, v);
  const posts = Array.from(byId.values()).filter(
    (v) => !v.isFolder && v.inBlogFolder
  );
  posts.sort((a, b) => b.lastEdited.localeCompare(a.lastEdited));
  return posts.slice(0, 12).map((v) => {
    // Strip the editorial prefix — "[Blog] X".slugify() would produce
    // "blog-x" and break slug-dedup in the quality gates.
    const cleanName = v.name.replace(/^\[(Blog|Review|Draft|Archived)\]\s*/i, "");
    const lower = cleanName.toLowerCase();
    const cat = CATEGORIES.find((c) => lower.includes(c.toLowerCase())) ?? "Cloud";
    return {
      title: cleanName,
      category: cat as Category,
      date: v.lastEdited,
      slug: slugify(cleanName),
    };
  });
}

/**
 * Pick the category that hasn't been used in the longest time.
 * If a category is missing from recent posts entirely, it wins outright.
 */
export function pickLruCategory(recent: RecentPost[]): Category {
  const lastSeen = new Map<Category, string>();
  for (const post of recent) {
    const prev = lastSeen.get(post.category);
    if (!prev || post.date > prev) lastSeen.set(post.category, post.date);
  }
  for (const cat of CATEGORIES) {
    if (!lastSeen.has(cat)) return cat;
  }
  return CATEGORIES.toSorted((a, b) =>
    (lastSeen.get(a) ?? "").localeCompare(lastSeen.get(b) ?? "")
  )[0];
}

export interface GeneratedArticle {
  title: string;
  slug: string;
  excerpt: string;
  readTime: string;
  /** Markdown body — no front-matter, no title (title is in `title`). */
  content: string;
}

/**
 * Brand-voice system prompt. Cached because it's identical every week —
 * `cache_control: ephemeral` lets Anthropic cache it for ~5 min, but the
 * weekly cadence means each run is a cold cache. The flag is harmless and
 * future-proofs against same-day reruns.
 */
const SYSTEM_PROMPT = `You are the senior content editor at Cloudless, a cloud consulting and AI marketing firm based in Greece serving startups and SMBs across the EU.

Brand voice:
- Direct and practical. No buzzword soup. No hedging.
- Written for technical decision-makers (startup CTOs, founders, SMB owners) — assume they're busy and skeptical of hype.
- Specific over abstract. Real numbers, real trade-offs, named tools and services.
- Greek-EU sensibility — GDPR, EU regions (eu-central-1, eu-west-1) over US-defaults.

Article structure:
- 800–1200 words.
- 4–6 H2 sections (## headings).
- Open with the problem, not a generic intro.
- The article LEADS, not just informs (Visibility Era 3-part arc): name the
  exact situation the reader is stuck in, deliver ONE clear shift in how
  they see it, then show what becomes possible after the shift. The reader
  must end somewhere different from where they started.
- Close with a concrete next step the reader can take this week.

Output format — strict JSON, no prose, no markdown fences. EVERY field
is a STRING (not an array, not an object). The "content" field is ONE
long string holding the full markdown body, with embedded \\n newlines
between paragraphs and headings. Never a list of sections.

Worked example (use this exact shape, your own topic):
{
  "title": "Cutting AWS Lambda Cold Starts: A Production Playbook",
  "slug": "aws-lambda-cold-starts-playbook",
  "excerpt": "How we trimmed p99 invocation latency by 78% across three Lambda services using provisioned concurrency, ARM, and SnapStart — with the numbers.",
  "readTime": "9 min read",
  "content": "## The pattern that bit us in production\\nWe ran a serverless image resizer on Lambda for an EU media customer ...\\n\\n## SnapStart on Java 21 ...\\n\\n## The next step you can take this week\\n..."
}`;

function buildUserMessage(category: Category, avoidTitles: string[]): string {
  return [
    `Write this week's blog post for the **${category}** category.`,
    "",
    "Recent posts (avoid repeating these topics):",
    avoidTitles.length ? avoidTitles.map((t) => `- ${t}`).join("\n") : "- (none)",
    "",
    "Pick a fresh angle that hasn't been covered. Output the JSON object only.",
  ].join("\n");
}

/** Direct Cloudflare Workers AI REST call. Bypasses the cloudless.gr Worker
 *  (10s CPU limit on Free plan) so a 4096-token 70B generation can finish. */
async function generateViaCloudflare(
  accountId: string,
  apiToken: string,
  category: Category,
  avoidTitles: string[]
): Promise<{ text: string; model: string }> {
  // Force schema-valid JSON. Without this, llama-3.3-70b will sometimes
  // emit `"content": [## Heading\nbody...]` — an array with unquoted
  // markdown — which JSON.parse rejects. The strict schema makes the
  // model server-side-validate before returning.
  const articleSchema = {
    type: "object",
    properties: {
      title: { type: "string" },
      slug: { type: "string" },
      excerpt: { type: "string" },
      readTime: { type: "string" },
      content: { type: "string" },
    },
    required: ["title", "slug", "excerpt", "readTime", "content"],
    additionalProperties: false,
  } as const;

  const res = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${CF_MODEL}`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        messages: [
          { role: "system", content: SYSTEM_PROMPT },
          { role: "user", content: buildUserMessage(category, avoidTitles) },
        ],
        max_tokens: 4096,
        response_format: {
          type: "json_schema",
          json_schema: { name: "article", schema: articleSchema, strict: true },
        },
      }),
    }
  );
  if (!res.ok) {
    throw new Error(
      `Cloudflare Workers AI failed: ${res.status} ${await res.text().catch(() => "")}`
    );
  }
  const data = (await res.json()) as {
    result?: { response?: unknown };
    errors?: { message?: string }[];
    success?: boolean;
  };
  if (!data.success) {
    throw new Error(
      `Cloudflare Workers AI rejected the request: ${data.errors?.[0]?.message ?? "unknown"}`
    );
  }
  const raw = data.result?.response;
  const text = typeof raw === "string" ? raw : raw == null ? "" : JSON.stringify(raw);
  return { text, model: CF_MODEL };
}

/** Fallback: call our own /api/internal/ai/generate route. Used for local dev
 *  and any environment where CF creds can't be held by the cron runner. */
async function generateViaRoute(
  category: Category,
  avoidTitles: string[]
): Promise<{ text: string; model: string; source: string }> {
  const secret = requireEnv("AI_GENERATE_SECRET");
  const siteUrl = (process.env.SITE_URL || SITE_URL_DEFAULT).replace(/\/$/, "");
  const res = await fetch(`${siteUrl}/api/internal/ai/generate`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-internal-secret": secret,
    },
    body: JSON.stringify({
      model: CF_MODEL,
      maxTokens: 4096,
      system: SYSTEM_PROMPT,
      messages: [{ role: "user", content: buildUserMessage(category, avoidTitles) }],
    }),
  });
  if (!res.ok) {
    throw new Error(
      `Internal AI generation failed: ${res.status} ${await res.text().catch(() => "")}`
    );
  }
  const data = (await res.json()) as {
    result?: string;
    source?: "cloudflare" | "bedrock";
    model?: string;
  };
  return {
    text: data.result ?? "",
    model: data.model ?? "?",
    source: data.source ?? "unknown",
  };
}

/**
 * Robust JSON parser for model output.
 *
 * Tries strict JSON.parse first. On failure, attempts to extract the largest
 * balanced `{ ... }` block from the text and parse that — this rescues cases
 * where the model wraps the JSON in prose or appends a trailing explanation
 * despite the json_schema response_format. Throws with a truncated raw
 * payload on total failure so the GH Actions log stays readable.
 */
export function parseArticleJson(raw: string): GeneratedArticle {
  try {
    return JSON.parse(raw) as GeneratedArticle;
  } catch {
    const start = raw.indexOf("{");
    const end = raw.lastIndexOf("}");
    if (start !== -1 && end > start) {
      const candidate = raw.slice(start, end + 1);
      try {
        return JSON.parse(candidate) as GeneratedArticle;
      } catch (err2) {
        throw new Error(
          `Could not parse article JSON (after extraction). Raw: ${candidate.slice(0, 500)}`,
          { cause: err2 }
        );
      }
    }
    throw new Error(`Could not parse article JSON. Raw: ${raw.slice(0, 500)}`);
  }
}

async function generateArticle(
  category: Category,
  avoidTitles: string[]
): Promise<GeneratedArticle> {
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  const apiToken = process.env.CLOUDFLARE_API_TOKEN;

  let text: string;
  if (accountId && apiToken) {
    const r = await generateViaCloudflare(accountId, apiToken, category, avoidTitles);
    text = r.text;
    console.log(`[generate-weekly-article] generated via cloudflare-direct (${r.model})`);
  } else {
    const r = await generateViaRoute(category, avoidTitles);
    text = r.text;
    console.log(`[generate-weekly-article] generated via ${r.source} (${r.model})`);
  }

  // Strip ```json fences if the model adds them despite instructions.
  const cleaned = text
    .replace(/^```(?:json)?\s*\n?/i, "")
    .replace(/\n?```\s*$/i, "")
    .trim();

  const parsed = parseArticleJson(cleaned);

  const record = parsed as unknown as Record<string, unknown>;
  // Some endpoints return `content` as an array of paragraphs or block
  // objects (`{type, text}`). Join, don't crash.
  if (Array.isArray(record.content)) {
    record.content = (record.content as unknown[])
      .map((item) => {
        if (typeof item === "string") return item;
        if (item && typeof item === "object") {
          const obj = item as Record<string, unknown>;
          return typeof obj.text === "string" ? obj.text : JSON.stringify(obj);
        }
        return String(item ?? "");
      })
      .join("\n\n");
  }

  for (const key of ["title", "slug", "excerpt", "readTime", "content"]) {
    const v = record[key];
    if (typeof v !== "string" || !v.trim()) {
      throw new Error(`Generated article missing field: ${key}`);
    }
  }
  parsed.slug = parsed.slug
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return parsed;
}

/**
 * Inline markdown → AppFlowy delta ops (`code`, **bold**, *italic*, [links]).
 * Mirrors scripts/lib/appflowy-page-content.mjs so generated pages carry the
 * same rich-text shape the migration and uploader produce.
 */
const INLINE_RE =
  /(`[^`]+`)|(\[[^\]]+\]\([^)]+\))|(\*\*[^*]+\*\*)|(~~[^~]+~~)|(\*[^*]+\*)/g;

function parseRichText(text: string): Array<Record<string, unknown>> {
  if (text === "") return [{ insert: "" }];
  const deltas: Array<Record<string, unknown>> = [];
  let last = 0;
  for (const match of text.matchAll(INLINE_RE)) {
    const [full, code, link, bold, strike, italic] = match;
    const start = match.index ?? 0;
    if (start > last) deltas.push({ insert: text.slice(last, start) });

    let content = full;
    const attributes: Record<string, unknown> = {};
    if (code) {
      content = code.slice(1, -1);
      attributes.code = true;
    } else if (link) {
      const m = /\[([^\]]+)\]\(([^)]+)\)/.exec(link);
      if (m) {
        content = m[1];
        attributes.href = m[2];
      }
    } else if (bold) {
      content = bold.slice(2, -2);
      attributes.bold = true;
    } else if (strike) {
      content = strike.slice(2, -2);
      attributes.strikethrough = true;
    } else if (italic) {
      content = italic.slice(1, -1);
      attributes.italic = true;
    }

    const delta: Record<string, unknown> = { insert: content };
    if (Object.keys(attributes).length > 0) delta.attributes = attributes;
    deltas.push(delta);
    last = start + full.length;
  }
  if (last < text.length) deltas.push({ insert: text.slice(last) });
  return deltas;
}

function paragraphBlock(text: string): AppFlowyBlock {
  return { type: "paragraph", data: { delta: parseRichText(text) } };
}
function headingBlock(level: 1 | 2 | 3, text: string): AppFlowyBlock {
  return { type: "heading", data: { level, delta: parseRichText(text) } };
}
function bulletBlock(text: string): AppFlowyBlock {
  return { type: "bulleted_list", data: { delta: parseRichText(text) } };
}
function numberedBlock(text: string): AppFlowyBlock {
  return { type: "numbered_list", data: { delta: parseRichText(text) } };
}

/**
 * Markdown → AppFlowy editor blocks (`{type, data:{delta:[...]}}`).
 * Fed into `page_data.children` on POST /page-view — NOT the retired Notion
 * block shape (`{paragraph: {rich_text}}`) this file used before AppFlowy.
 */
export function markdownToAppFlowyBlocks(md: string): AppFlowyBlock[] {
  const blocks: AppFlowyBlock[] = [];
  const lines = md.split(/\r?\n/);
  let paragraph: string[] = [];
  let codeLines: string[] = [];
  let codeLang = "";
  let inCode = false;

  const flushParagraph = () => {
    if (!paragraph.length) return;
    const text = paragraph.join(" ").trim();
    if (text) blocks.push(paragraphBlock(text));
    paragraph = [];
  };

  for (const raw of lines) {
    const line = raw.trimEnd();
    const trimmed = line.trim();

    if (trimmed.startsWith("```")) {
      flushParagraph();
      if (inCode) {
        blocks.push({
          type: "code",
          data: { language: codeLang || "text", delta: [{ insert: codeLines.join("\n") }] },
        });
        codeLines = [];
        codeLang = "";
        inCode = false;
      } else {
        codeLang = trimmed.slice(3).trim();
        inCode = true;
      }
      continue;
    }
    if (inCode) {
      codeLines.push(line);
      continue;
    }
    if (!trimmed) {
      flushParagraph();
      continue;
    }
    if (trimmed === "---" || trimmed === "***") {
      flushParagraph();
      blocks.push({ type: "divider", data: {} });
      continue;
    }
    const h = /^(#{1,3})\s+(.*)$/.exec(trimmed);
    if (h) {
      flushParagraph();
      blocks.push(headingBlock(h[1].length as 1 | 2 | 3, h[2].trim()));
      continue;
    }
    const bullet = /^[-*]\s+(.*)$/.exec(trimmed);
    if (bullet) {
      flushParagraph();
      blocks.push(bulletBlock(bullet[1].trim()));
      continue;
    }
    const numbered = /^\d+\.\s+(.*)$/.exec(trimmed);
    if (numbered) {
      flushParagraph();
      blocks.push(numberedBlock(numbered[1].trim()));
      continue;
    }
    const quote = /^>\s+(.*)$/.exec(trimmed);
    if (quote) {
      flushParagraph();
      blocks.push({ type: "quote", data: { delta: parseRichText(quote[1].trim()) } });
      continue;
    }
    paragraph.push(trimmed);
  }
  flushParagraph();
  if (inCode && codeLines.length > 0) {
    blocks.push({
      type: "code",
      data: { language: codeLang || "text", delta: [{ insert: codeLines.join("\n") }] },
    });
  }
  return blocks;
}

/**
 * Build the leading CMS metadata block the site adapters parse
 * (src/lib/appflowy.ts `matchCmsFieldLine` + `promoteCmsHeaderFields` bold
 * plain `Key:` lines for parsing). These keys are what /api/blog/posts and
 * the admin blog table read — omit them and the post renders empty/broken.
 * `Date`, `Status` and `Published` are deliberately omitted: editorial state
 * lives ONLY in the page-name prefix ([Draft]/[Review] → unpublished,
 * [Blog] → published). A vetoing body field (e.g. `Status: Draft`) survives
 * the publish rename to [Blog] and keeps the post hidden — that's the stuck
 * state we hit with the Aug-14 draft. Date falls back to last_edited_time.
 */
export function buildMetadataMarkdown(article: GeneratedArticle, category: Category): string {
  const tags = category
    .toLowerCase()
    .split(" ")
    .join(", ");
  return [
    `Slug: ${article.slug}`,
    `Excerpt: ${article.excerpt}`,
    `Author: Cloudless Team`,
    `Category: ${category}`,
    `Read Time: ${article.readTime}`,
    `Locale: en`,
    `Tags: ${tags}`,
    `GeneratedBy: weekly-article-draft`,
  // Blank-line separated: markdownToAppFlowyBlocks joins consecutive lines
  // into ONE paragraph block, and the site's CMS field parser only reads
  // leading `Key: value` lines — each field must be its own block.
  ].join("\n\n");
}

export async function createDraftPage(
  article: GeneratedArticle,
  category: Category,
  initialStatus: "Draft" | "In Review" = "Draft"
): Promise<{ id: string; url: string }> {
  const { token, workspaceId, base } = await appflowyLogin();

  // Posts must live under the blog folder — a page parented at the workspace
  // root is a stray doc the editorial flow never sees. Prefer "Blog Posts"
  // (where generated articles land) and fall back to "Blog", then root.
  // depth=3 because "Blog" also exists nested under "General" — a top-level
  // scan misses it and silently falls back to the root.
  const folderRes = await fetch(
    `${base}/api/workspace/${workspaceId}/folder?depth=3`,
    { headers: { Authorization: `Bearer ${token}` } }
  );
  if (!folderRes.ok) throw new Error(`AppFlowy folder fetch failed: ${folderRes.status}`);
  const folderData = (await folderRes.json()) as {
    data: { view_id?: string; children?: FolderNode[] };
  };
  const rootId = folderData.data?.view_id ?? "";
  if (!rootId) throw new Error("AppFlowy workspace has no root view");
  const allViews = flattenFolderViews(folderData.data);
  const parentId =
    allViews.find((v) => v.isFolder && v.name?.trim().toLowerCase() === "blog posts")?.view_id ??
    allViews.find((v) => v.isFolder && v.name?.trim().toLowerCase() === "blog")?.view_id ??
    rootId;

  // Editorial state is encoded in the page-name prefix — src/lib/appflowy-blog.ts
  // only surfaces [Blog]/[Review]/[Draft]/[Archived] pages. A bare title is
  // invisible to both the public blog and the admin table.
  const pageName = `[${initialStatus === "In Review" ? "Review" : "Draft"}] ${article.title}`;

  const viewId = randomUUID();
  const pageMarkdown = `${buildMetadataMarkdown(article, category)}\n\n${article.content}`;
  const createRes = await fetch(
    `${base}/api/workspace/${workspaceId}/page-view`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        parent_view_id: parentId,
        layout: 0,
        name: pageName,
        page_data: {
          type: "page",
          children: markdownToAppFlowyBlocks(pageMarkdown),
        },
        // view_id + collab_id must match so the page and its document collab
        // share one id — same contract as scripts/lib/appflowy-page-content.mjs
        view_id: viewId,
        collab_id: viewId,
      }),
    }
  );
  if (!createRes.ok) {
    throw new Error(
      `AppFlowy create page failed: ${createRes.status} ${await createRes.text().catch(() => "")}`
    );
  }
  const created = (await createRes.json()) as { data: { view_id: string }; code?: number; message?: string };
  if (created.code != null && created.code !== 0) {
    throw new Error(`AppFlowy create page error: ${created.message ?? "unknown"} (code ${created.code})`);
  }
  const createdViewId = created.data?.view_id ?? viewId;

  const afUrl = `${requireEnv("APPFLOWY_API_URL").replace(/\/$/, "")}/view/${createdViewId}`;
  return { id: createdViewId, url: afUrl };
}

/**
 * Direct-message the operator (bot DM). Best path for "needs your eyes"
 * notifications — bypasses #newsletter noise. Requires SLACK_BOT_TOKEN and
 * SLACK_OPS_USER_ID; both must be set in the cron secrets. Falls back to a
 * regular slackPing if either is missing.
 */
async function slackDM(text: string): Promise<void> {
  const botToken = process.env.SLACK_BOT_TOKEN;
  const userId = process.env.SLACK_OPS_USER_ID;
  if (!botToken || !userId) {
    await slackPing(text);
    return;
  }
  try {
    // conversations.open is idempotent — returns the existing DM channel id.
    const open = await fetch("https://slack.com/api/conversations.open", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${botToken}`,
        "Content-Type": "application/json; charset=utf-8",
      },
      body: JSON.stringify({ users: userId }),
    });
    const openData = (await open.json().catch(() => ({}))) as {
      ok?: boolean;
      channel?: { id?: string };
      error?: string;
    };
    const dmCh = openData.channel?.id;
    if (!openData.ok || !dmCh) {
      console.warn(
        `[generate-weekly-article] conversations.open failed (${openData.error}), falling back to channel ping`
      );
      await slackPing(text);
      return;
    }
    const r = await fetch("https://slack.com/api/chat.postMessage", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${botToken}`,
        "Content-Type": "application/json; charset=utf-8",
      },
      body: JSON.stringify({ channel: dmCh, text }),
    });
    const data = (await r.json().catch(() => ({}))) as { ok?: boolean; error?: string };
    if (data.ok) {
      console.log("[generate-weekly-article] DM sent to operator");
      return;
    }
    console.warn(
      `[generate-weekly-article] DM rejected (${data.error}), falling back to channel ping`
    );
    await slackPing(text);
  } catch (err) {
    console.warn("[generate-weekly-article] DM failed, falling back to channel ping:", err);
    await slackPing(text);
  }
}

async function slackPing(text: string): Promise<void> {
  // Prefer the bot-token path when both NEWSLETTER_SLACK_CHANNEL_ID and
  // SLACK_BOT_TOKEN are set — keeps editorial pings scoped to #newsletter
  // instead of fanning out via the generic incoming webhook.
  const botToken = process.env.SLACK_BOT_TOKEN;
  const channelId = process.env.NEWSLETTER_SLACK_CHANNEL_ID;
  if (botToken && channelId) {
    try {
      const r = await fetch("https://slack.com/api/chat.postMessage", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${botToken}`,
          "Content-Type": "application/json; charset=utf-8",
        },
        body: JSON.stringify({ channel: channelId, text }),
      });
      const data = (await r.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (data.ok) {
        console.log(
          `[generate-weekly-article] Slack ping posted to ${channelId} via chat.postMessage`
        );
        return;
      }
      console.warn(
        `[generate-weekly-article] chat.postMessage rejected (${data.error}), falling back to webhook`
      );
    } catch (err) {
      console.warn(
        "[generate-weekly-article] chat.postMessage failed, falling back to webhook:",
        err
      );
    }
  }
  const url = process.env.SLACK_WEBHOOK_URL;
  if (!url) {
    console.warn(
      "[generate-weekly-article] no Slack destination configured " +
        "(NEWSLETTER_SLACK_CHANNEL_ID + SLACK_BOT_TOKEN unset, SLACK_WEBHOOK_URL also unset) — ping skipped"
    );
    return;
  }
  try {
    await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text }),
    });
    console.log("[generate-weekly-article] Slack ping posted via SLACK_WEBHOOK_URL");
  } catch (err) {
    console.warn("[generate-weekly-article] Slack ping failed:", err);
  }
}

function formatVerdict(verdict: AutoPromoteVerdict): string {
  const lines: string[] = [];
  lines.push("*Layer 1 — deterministic gates*");
  for (const g of verdict.gates) {
    const tick = g.pass ? ":white_check_mark:" : ":x:";
    lines.push(`  ${tick} \`${g.name}\` — ${g.detail ?? ""}`);
  }
  if ("critic" in verdict && verdict.critic) {
    const c = verdict.critic;
    lines.push("");
    lines.push("*Layer 2 — LLM critic*");
    lines.push(`  overall: *${c.overall.toFixed(1)}/10* · verdict: \`${c.verdict}\``);
    lines.push(
      `  scores: factual=${c.scores.factual_credibility}, voice=${c.scores.brand_voice}, structure=${c.scores.structure}, originality=${c.scores.originality}, tech=${c.scores.technical_accuracy}`
    );
    if (c.issues.length > 0) {
      lines.push(
        `  issues: ${c.issues
          .slice(0, 5)
          .map((i) => `_${i}_`)
          .join("; ")}`
      );
    }
  }
  if (!verdict.promote && verdict.reason === "critic_unavailable") {
    lines.push("");
    lines.push("*Layer 2 — LLM critic*");
    lines.push(`  :warning: skipped (${verdict.criticError ?? "credentials missing"})`);
  }
  return lines.join("\n");
}

async function main(): Promise<void> {
  console.log("[generate-weekly-article] starting");
  const recent = await fetchRecentPosts();
  const category = pickLruCategory(recent);
  const avoidTitles = recent.slice(0, 8).map((p) => p.title);
  const existingSlugs = recent.map((p) => p.slug).filter(Boolean);
  console.log(
    `[generate-weekly-article] picked category=${category}; avoiding ${avoidTitles.length} recent titles`
  );

  const article = await generateArticle(category, avoidTitles);
  console.log(`[generate-weekly-article] generated: "${article.title}" (${article.slug})`);

  // Run quality gates BEFORE creating the AppFlowy page so we know which
  // status prefix to use. This avoids needing a rename after-create.
  console.log("[generate-weekly-article] running quality gates...");
  const verdict = await runGates({
    draft: {
      title: article.title,
      slug: article.slug,
      excerpt: article.excerpt,
      readTime: article.readTime,
      content: article.content,
    },
    recentTitles: avoidTitles,
    existingSlugs,
    cloudflareAccountId: process.env.CLOUDFLARE_ACCOUNT_ID,
    cloudflareApiToken: process.env.CLOUDFLARE_API_TOKEN,
  });

  const initialStatus = verdict.promote ? "In Review" : "Draft";
  console.log(
    `[generate-weekly-article] gates verdict: ${verdict.promote ? "AUTO-PROMOTE" : `HOLD (${verdict.reason})`} — page name prefix will be "${initialStatus}"`
  );

  const page = await createDraftPage(article, category, initialStatus);
  console.log(`[generate-weekly-article] page created: ${page.url}`);

  // Channel ping (visible to everyone in #newsletter)
  const headline = verdict.promote
    ? `:rocket: *AUTO-PROMOTED* — Weekly draft passed all gates, will publish + send Mon 09:00 UTC.`
    : `:eyes: *NEEDS REVIEW* — Weekly draft created but did NOT auto-pass quality gates.`;
  const channelMsg = `${headline}\n\n*${article.title}* — ${category} · ${article.readTime}\n${page.url}`;
  await slackPing(channelMsg);

  // Direct DM the operator the full verdict so the channel stays tidy.
  const dmBody = [
    headline,
    "",
    `*${article.title}*`,
    `_${article.excerpt}_`,
    `${category} · ${article.readTime} · slug \`${article.slug}\``,
    page.url,
    "",
    formatVerdict(verdict),
    "",
    verdict.promote
      ? ":information_source: No action needed. To cancel, rename the page in AppFlowy to remove the `[Review]` prefix before Mon 09:00 UTC, or run `/cloudless-newsletter unpublish " +
        article.slug +
        "` after send."
      : ":pencil2: To approve manually: open the AppFlowy page, edit if needed, rename it to add the `[Review]` prefix. The publisher will pick it up on Mon 09:00 UTC OR you can run `/cloudless-newsletter send " +
        article.slug +
        "` to send immediately.",
  ].join("\n");
  await slackDM(dmBody);
}

// Only auto-run when invoked directly (skip during vitest imports).
if (process.argv[1]?.includes("generate-weekly-article")) {
  main().catch(async (err) => {
    console.error("[generate-weekly-article] FAILED:", err);
    await slackPing(
      `:warning: Weekly article generator FAILED: \`${String((err as Error)?.message ?? err).slice(
        0,
        500
      )}\``
    );
    process.exit(1);
  });
}

// AppFlowy editor block — `{type, data:{delta:[{insert,attributes?}]}}`.
type AppFlowyBlock = Record<string, unknown>;
