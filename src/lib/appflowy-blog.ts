/**
 * AppFlowy Blog CMS adapter.
 *
 * Reads blog posts from AppFlowy workspace Document pages.
 * Falls back to an empty result when AppFlowy is not configured.
 *
 * Page naming convention:
 *   [Blog] <title>   - published post, title becomes slug
 *   [Review] <title> - queued for newsletter publishing
 */

import { unstable_cache } from "next/cache";
import {
  isCmsMetadataKey,
  listAllWorkspaces,
  listAllViewsDeep,
  markdownToHtml,
  fetchViewMarkdownMap,
} from "./appflowy";
import { isAppFlowyConfigured } from "./appflowy";

export type TocEntry = {
  id?: string;
  blockId: string;
  text: string;
  level: number;
};

export interface AppFlowyPost {
  toc?: TocEntry[];
  id: string;
  slug: string;
  title: string;
  excerpt: string;
  date: string;
  author: string;
  category: string;
  tags: string[];
  published: boolean;
  featured: boolean;
  coverImage?: string;
  readTime: string;
  seoTitle?: string;
  seoDescription?: string;
  html: string;
}

function slugify(name: string): string {
  return name
    .toLowerCase()
    .replace(/[\s_]+/g, "-")
    .replace(/[^a-z0-9-]/g, "")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

function stripPrefix(name: string): string {
  return name
    .replace(/^\[Blog\]\s*/i, "")
    .replace(/^\[Review\]\s*/i, "")
    .replace(/^\[Draft\]\s*/i, "")
    .replace(/^\[Archived\]\s*/i, "")
    .trim();
}

function isBlogPage(name: string): boolean {
  return /^\[(Blog|Review|Draft|Archived)\]\s/i.test(name);
}

function isPublished(name: string): boolean {
  return /^\[Blog\]\s/i.test(name);
}

async function getPrimaryWorkspaceId(): Promise<string | null> {
  try {
    const workspaces = await listAllWorkspaces();
    return workspaces[0]?.workspace_id ?? null;
  } catch {
    return null;
  }
}

const BLOG_METADATA_KEYS = new Set([
  "title",
  "name",
  "slug",
  "excerpt",
  "date",
  "author",
  "category",
  "tags",
  "published",
  "publishedat",
  "featured",
  "coverimage",
  "readtime",
  "seotitle",
  "seodescription",
  "status",
  "generatedby",
]);

function normalizeMetadataKey(key: string): string {
  return key.toLowerCase().replace(/[\s_-]+/g, "");
}

function boldKeyFromLine(line: string): string | null {
  // Manual parse instead of a regex — a `Key:` pattern with optional **
  // wrappers and bounded charset is ambiguous enough for Sonar's
  // backtracking analysis, and every caller only needs the normalized key.
  // Bold is REQUIRED: every producer (collab renderer, page-view extractor)
  // emits `**Key**: value`, so an unbolded `Status: on it` line is prose,
  // not CMS metadata — treating it as such could strip body text or flip
  // the published state.
  const trimmed = line.trim();
  if (!trimmed.startsWith("**")) return null;
  const colon = trimmed.indexOf(":");
  if (colon <= 0) return null;
  const keyRaw = trimmed.slice(0, colon);
  if (!keyRaw.endsWith("**")) return null;
  const keyPart = keyRaw.slice(2, -2).trim();
  if (!/^[A-Za-z][A-Za-z0-9 ]{0,60}$/.test(keyPart)) return null;
  return normalizeMetadataKey(keyPart);
}

function metadataKeyFromLine(line: string): string | null {
  const key = boldKeyFromLine(line);
  return key && BLOG_METADATA_KEYS.has(key) ? key : null;
}

const CMS_RULE_LINE = /^-{3,}\s*$/;
const CMS_NOTE_LINE = /^_(?:Notion page ID|Created|Source):/i;

/** CMS metadata lives in a leading block of `**Key**: value` lines, optionally
 *  fenced by `---` rules, `_Notion…_` notes, and a leading title heading.
 *  Returns the index of the first real body line — anything after it
 *  (including fenced code) is content. */
function cmsBodyStart(lines: string[]): number {
  let i = 0;
  let sawMetadata = false;
  let firstReal = -1;
  while (i < lines.length) {
    const trimmed = lines[i].trim();
    if (!trimmed || CMS_RULE_LINE.test(trimmed) || CMS_NOTE_LINE.test(trimmed)) {
      i++;
      continue;
    }
    if (firstReal < 0) firstReal = i;
    // Headings are transparent only before the first metadata field — CMS
    // pages may open with a title heading, but a heading with no fields
    // after it (or after fields have started) is content and must survive.
    if (!sawMetadata && /^#{1,6} /.test(trimmed)) {
      i++;
      continue;
    }
    // Any bold `**Key**:` line naming a CMS field stays inside the header —
    // the collab renderer bolds the full CMS_FIELD_KEYS set (Summary,
    // Description, …), not just blog keys. Stopping at a non-blog CMS field
    // would strand later blog fields in the body and leak the header.
    const key = boldKeyFromLine(trimmed);
    if (key && (BLOG_METADATA_KEYS.has(key) || isCmsMetadataKey(key))) {
      sawMetadata = true;
      i++;
      continue;
    }
    break;
  }
  if (!sawMetadata) return firstReal < 0 ? lines.length : firstReal;
  return i;
}

/** Parse CMS metadata lines in either `**Key**: value` or `Key: value` form. */
function parseMarkdownFields(markdown: string | null | undefined): Record<string, string> {
  const fields: Record<string, string> = {};
  if (!markdown) return fields;
  const lines = markdown.split(/\r?\n/);
  for (const line of lines.slice(0, cmsBodyStart(lines))) {
    const key = metadataKeyFromLine(line);
    if (!key) continue;
    // metadataKeyFromLine guarantees a `Key:` prefix — value is everything
    // after the first colon (keys never contain one).
    const value = line.slice(line.indexOf(":") + 1).trim();
    if (!(key in fields) || value) fields[key] = value;
  }
  return fields;
}

function parseTagList(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(",")
    .map((tag) => tag.trim())
    .filter(Boolean);
}

function parseCheckbox(value: string | undefined): boolean | undefined {
  if (!value?.trim()) return undefined;
  // Negative indicators first: `☐ not yet published` contains the word
  // "published" but the unchecked glyph must win over keyword matching.
  if (/[☐□✗✘]|\b(false|no|draft|unchecked|0)\b/i.test(value)) return false;
  if (/[✅☑✔]|\b(true|yes|published|checked|1)\b/i.test(value)) return true;
  return undefined;
}

function validDateValue(value: string | undefined): string {
  if (!value?.trim()) return "";
  const time = new Date(value).getTime();
  return Number.isFinite(time) ? value.trim() : "";
}

function firstValidDate(...values: Array<string | undefined>): string {
  for (const value of values) {
    const valid = validDateValue(value);
    if (valid) return valid;
  }
  return "";
}

function stripCmsMetadata(markdown: string | null | undefined): string {
  if (!markdown) return "";
  const lines = markdown.split(/\r?\n/);
  // Drop only the leading metadata block — body lines (incl. fenced code)
  // that happen to look like `Key: value` must survive verbatim. cmsBodyStart
  // already consumed leading blanks/`---` rules, so no fence-strip is needed.
  return lines.slice(cmsBodyStart(lines)).join("\n").trim();
}

function collapseWhitespace(text: string): string {
  // Char-loop instead of /\s+/ — a quantified whitespace class trips Sonar's
  // super-linear-backtracking analysis on global replaces.
  let out = "";
  let pendingSpace = false;
  for (const ch of text) {
    if (/\s/.test(ch)) {
      pendingSpace = out.length > 0;
      continue;
    }
    if (pendingSpace) out += " ";
    pendingSpace = false;
    out += ch;
  }
  return out.trim();
}

function plainTextFromMarkdown(markdown: string): string {
  const stripped = markdown
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^#{1,6}[ \t]+/gm, "")
    .replace(/^>[ \t]?/gm, "")
    .replace(/^[ \t]*[-*+][ \t]+/gm, "")
    .replace(/^[ \t]*\d+\.[ \t]+/gm, "")
    .replace(/[*_`~]+/g, "");
  return collapseWhitespace(stripped);
}

function deriveExcerpt(contentMarkdown: string, maxLength = 180): string {
  const plain = plainTextFromMarkdown(contentMarkdown);
  if (!plain) return "";
  if (plain.length <= maxLength) return plain;
  const cut = plain.slice(0, maxLength + 1);
  const boundary = cut.lastIndexOf(" ");
  return `${cut.slice(0, boundary > 80 ? boundary : maxLength).trimEnd()}…`;
}

function estimateReadTime(contentMarkdown: string): string {
  const words = plainTextFromMarkdown(contentMarkdown).split(" ").filter(Boolean).length;
  const minutes = Math.max(1, Math.round(words / 200));
  return `${minutes} min read`;
}

function resolvePublishedState(viewName: string, fields: Record<string, string>): boolean {
  const status = (fields.status ?? "").trim().toLowerCase();
  if (status && /draft|review|archived|unpublished/.test(status)) return false;
  if (parseCheckbox(fields.published) === false) return false;
  // The view-name prefix is the editorial state — the admin tool flips
  // [Draft]/[Review]/[Archived]/[Blog] without touching the body. Body
  // metadata may unpublish a [Blog] post but can never publish a
  // non-[Blog] one (stale `Status: Published` lines must not leak drafts).
  return isPublished(viewName);
}

function mapViewToPost(
  view: {
    view_id: string;
    name: string;
    last_edited_time: string;
  },
  markdown: string | null | undefined
): Omit<AppFlowyPost, "html"> & { contentMarkdown: string } {
  const fields = parseMarkdownFields(markdown);
  const fallbackTitle = stripPrefix(view.name);
  const title = fields.title || fields.name || fallbackTitle;
  const slug = slugify(fields.slug || title) || slugify(fallbackTitle) || view.view_id;
  const contentMarkdown = stripCmsMetadata(markdown);
  const explicitReadTime = (fields.readtime ?? "").trim();
  const date =
    firstValidDate(fields.date, fields.publishedat, view.last_edited_time) || view.last_edited_time;

  return {
    id: view.view_id,
    slug,
    title,
    excerpt: fields.excerpt || deriveExcerpt(contentMarkdown),
    date,
    author: fields.author || "Cloudless Team",
    category: fields.category || "Cloud",
    tags: parseTagList(fields.tags),
    published: resolvePublishedState(view.name, fields),
    featured: parseCheckbox(fields.featured) ?? false,
    coverImage: fields.coverimage || undefined,
    readTime: explicitReadTime || estimateReadTime(contentMarkdown),
    seoTitle: fields.seotitle || undefined,
    seoDescription: fields.seodescription || undefined,
    contentMarkdown,
  };
}

async function getPostsUncached(): Promise<AppFlowyPost[]> {
  if (!(await isAppFlowyConfigured())) return [];

  const workspaceId = await getPrimaryWorkspaceId();
  if (!workspaceId) {
    // Configured but no workspace resolved — almost always a transient
    // AppFlowy outage. Throw so unstable_cache does not pin an empty blog
    // for the whole revalidate window; the exported wrappers still degrade
    // to [] for this one request.
    throw new Error("appflowy workspace lookup returned no workspace");
  }

  const views = await listAllViewsDeep(workspaceId);
  const blogViews = views.filter((v) => isBlogPage(v.name));

  const docs = await fetchViewMarkdownMap(workspaceId, blogViews, { preferCollabJson: true });
  if (blogViews.length > 0 && blogViews.every((v) => docs.get(v.view_id) == null)) {
    // Every document fetch failed while the view listing succeeded — a
    // partial AppFlowy outage. fetchViewMarkdownMap swallows per-doc errors
    // to null, so without this check the posts would resolve with empty
    // bodies and unstable_cache would pin them for the revalidate window.
    // Docs fetch in parallel, so a systemic failure hits all of them; a
    // single broken document among healthy ones still degrades gracefully.
    throw new Error("appflowy document fetches failed for all blog views");
  }
  const posts: AppFlowyPost[] = await Promise.all(
    blogViews.map(async (view) => {
      const markdown = docs.get(view.view_id);
      const { contentMarkdown, ...post } = mapViewToPost(view, markdown);
      return {
        ...post,
        html: markdown == null ? "" : await markdownToHtml(contentMarkdown),
      };
    })
  );

  return posts.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
}

// Cached at the Data Cache layer: every call otherwise re-fetches the full
// document of EVERY [Blog]/[Review] page-view (N+1 AppFlowy API calls) plus
// markdown→HTML conversion — the multi-second tail latency on /{locale} ISR
// regens. Thrown errors are not cached, so a transient AppFlowy outage cannot
// pin an empty blog for the revalidate window (same pattern as testimonials).
const getPostsCached = unstable_cache(getPostsUncached, ["appflowy-blog-posts"], {
  revalidate: 300,
  tags: ["appflowy-blog-posts"],
});

export async function getPosts(): Promise<AppFlowyPost[]> {
  try {
    return await getPostsCached();
  } catch {
    return [];
  }
}

/**
 * Strict variant for callers that must distinguish "no blog posts exist"
 * from "AppFlowy is unreachable right now" — e.g. the cached merged listing
 * in blog-source, which must let transient failures propagate so nothing
 * degraded is written to the Data Cache.
 */
export function getPostsOrThrow(): Promise<AppFlowyPost[]> {
  return getPostsCached();
}

export async function getPostBySlug(slug: string): Promise<AppFlowyPost | null> {
  const posts = await getPosts();
  // Posts sort newest-first, so an unpublished [Draft]/[Archived] page can
  // shadow an older published post with the same slug. Prefer the published
  // match; only fall back to an unpublished one when nothing else exists.
  return (
    posts.find((p) => p.slug === slug && p.published) ?? posts.find((p) => p.slug === slug) ?? null
  );
}

export async function getAllSlugs(): Promise<string[]> {
  const posts = await getPosts();
  return posts.map((p) => p.slug);
}

export async function getFeaturedPosts(): Promise<AppFlowyPost[]> {
  const posts = await getPosts();
  return posts.filter((p) => p.featured);
}

export async function getCategories(): Promise<string[]> {
  const posts = await getPosts();
  const set = new Set(posts.map((p) => p.category));
  return Array.from(set).sort();
}

export async function getTags(): Promise<string[]> {
  const posts = await getPosts();
  const set = new Set<string>();
  for (const p of posts) {
    for (const t of p.tags) set.add(t);
  }
  return Array.from(set).sort();
}

export async function getPostsByCategory(category: string): Promise<AppFlowyPost[]> {
  const posts = await getPosts();
  return posts.filter((p) => p.category === category);
}

export async function getPostsByTag(tag: string): Promise<AppFlowyPost[]> {
  const posts = await getPosts();
  return posts.filter((p) => p.tags.includes(tag));
}

export async function searchPosts(query: string): Promise<AppFlowyPost[]> {
  const posts = await getPosts();
  const q = query.toLowerCase();
  return posts.filter(
    (p) =>
      p.title.toLowerCase().includes(q) ||
      p.excerpt.toLowerCase().includes(q) ||
      p.tags.some((t) => t.toLowerCase().includes(q))
  );
}

export async function getRelatedPosts(post: AppFlowyPost, limit = 3): Promise<AppFlowyPost[]> {
  const allPosts = await getPosts();
  const others = allPosts.filter((p) => p.id !== post.id);
  const scored = others.map((p) => {
    let score = 0;
    if (p.category === post.category) score += 2;
    for (const tag of p.tags) {
      if (post.tags.includes(tag)) score += 1;
    }
    return { post: p, score };
  });
  return scored
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((s) => s.post);
}
