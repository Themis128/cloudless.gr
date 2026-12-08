/**
 * AppFlowy FAQs CMS adapter.
 *
 * Page naming: `[FAQ] <question>`
 * Optional markdown body:
 *   **Answer**: ...
 *   **Category**: general|pricing|technical|process
 *   **Locale**: en, el, fr
 *   **Published**: true/false
 *   **Order**: number
 */

import { unstable_cache } from "next/cache";
import {
  listAllWorkspaces,
  listAllViewsDeep,
  fetchViewMarkdownMap,
  isAppFlowyConfigured,
} from "./appflowy";
import { staticFaqs, type Faq, type FaqCategory } from "./cms-static";

export type { Faq, FaqCategory, FaqInput } from "./cms-static";
export { staticFaqs } from "./cms-static";

/** AppFlowy FAQ entry — Notion `Faq` plus AppFlowy-specific editorial fields. */
export interface AppFlowyFaq extends Faq {
  published: boolean;
  order?: number;
  /** ISO timestamp of the AppFlowy view's last edit — used for stable ordering. */
  date: string;
}

function stripPrefix(name: string): string {
  return name.replace(/^\[FAQ\]\s*/i, "").trim();
}

function isFaqPage(name: string): boolean {
  return /^\[FAQ\]\s/i.test(name);
}

function parseField(markdown: string, key: string): string {
  // Template literals are not regex literals — escapes must be doubled (\\*, \\s).
  const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`\\*\\*${escapedKey}\\*\\*:[^\\S\\n]*(.+)`, "gi");
  // Fields are positional (trailing block) — the LAST match is the real field;
  // earlier lookalikes inside the answer body must not win (sentry).
  let match: RegExpExecArray | null;
  let last: RegExpExecArray | null = null;
  while ((match = re.exec(markdown)) !== null) last = match;
  return last?.[1]?.trim() ?? "";
}

/** Multi-paragraph answer extraction: the write side emits continuation lines
 *  as separate paragraph blocks after the `**Answer**:` line, so a single-line
 *  parseField lookup truncates every multi-line answer on read-back. Collect
 *  the Answer paragraph plus following paragraphs up to the next editorial
 *  field paragraph (Category/Locale/Published/Order). */
export function parseAnswer(markdown: string): string {
  // Line-based state machine — fallback views join field lines with single
  // newlines (no blank line between paragraphs), so paragraph-splitting on
  // \n\n would swallow trailing metadata lines into the answer. Continuation
  // lines are collected until the next editorial field line; blank lines are
  // preserved as paragraph separators within the answer itself.
  const lines = markdown.split(/\r?\n/);
  const startIdx = lines.findIndex((l) => /^\s*\*\*Answer\*\*:/i.test(l));
  if (startIdx === -1) return "";
  const rest = lines.slice(startIdx + 1);
  // Editorial fields are positional: they only count as fields when they form
  // the trailing block. A `**Published**:`-looking line inside the answer body
  // (literal bold text) must not truncate the answer (sentry).
  const isFieldLine = (l: string) => /^\s*\*\*(?:Category|Locale|Published|Order)\*\*:/i.test(l);
  let fieldStart = rest.length;
  for (let i = rest.length - 1; i >= 0; i--) {
    if (!rest[i].trim()) continue;
    if (isFieldLine(rest[i])) {
      fieldStart = i;
      continue;
    }
    break;
  }
  const first = lines[startIdx].replace(/^\s*\*\*Answer\*\*:[^\S\n]*/i, "");
  const parts: string[] = [];
  if (first.trim()) parts.push(first.trimEnd());
  let pendingBlanks = 0;
  for (let i = 0; i < fieldStart; i++) {
    const line = rest[i];
    if (!line.trim()) {
      pendingBlanks += 1;
      continue;
    }
    if (parts.length > 0 && pendingBlanks > 0) parts.push("");
    pendingBlanks = 0;
    parts.push(line.trimEnd());
  }
  return parts.join("\n").trim();
}

async function getPrimaryWorkspaceId(): Promise<string | null> {
  try {
    const workspaces = await listAllWorkspaces();
    return workspaces[0]?.workspace_id ?? null;
  } catch {
    return null;
  }
}

function mapMarkdownToFaq(
  viewId: string,
  viewName: string,
  markdown: string,
  lastEdited: string
): AppFlowyFaq {
  const localesRaw = parseField(markdown, "Locale");
  const publishedRaw = parseField(markdown, "Published").toLowerCase();
  const orderRaw = parseField(markdown, "Order");
  const locales = localesRaw
    ? localesRaw
        .split(",")
        .map((l) => l.trim())
        .filter(Boolean)
    : [];
  const published = publishedRaw === "true" || publishedRaw === "yes" || publishedRaw === "✅";
  const order = orderRaw ? parseInt(orderRaw, 10) : undefined;
  return {
    id: viewId,
    question: stripPrefix(viewName),
    // Raw-markdown fallback is only for unstructured legacy pages — on a
    // field-delimited doc it would dump every `**Key**:` line in as answer.
    answer:
      parseAnswer(markdown) ||
      parseField(markdown, "Answer") ||
      (/\*\*(?:Category|Locale|Published|Order)\*\*:/.test(markdown) ? "" : markdown) ||
      "",
    category: (parseField(markdown, "Category") || "general") as FaqCategory,
    locales,
    published,
    order,
    date: lastEdited,
  };
}

function sortFaqs(faqs: AppFlowyFaq[]): AppFlowyFaq[] {
  // Sort by order, then by last edited time
  return faqs.sort((a, b) => {
    const orderA = a.order ?? 999999;
    const orderB = b.order ?? 999999;
    if (orderA !== orderB) return orderA - orderB;
    return new Date(b.date || 0).getTime() - new Date(a.date || 0).getTime();
  });
}

async function getFaqsUncached(locale?: string): Promise<AppFlowyFaq[]> {
  if (!(await isAppFlowyConfigured())) return [];

  const workspaceId = await getPrimaryWorkspaceId();
  if (!workspaceId) return [];

  try {
    const views = await listAllViewsDeep(workspaceId);
    const faqViews = views.filter((v) => isFaqPage(v.name));
    const docs = await fetchViewMarkdownMap(workspaceId, faqViews, { preferCollabJson: true });
    const faqs: AppFlowyFaq[] = faqViews
      .map((view) => {
        const mapped = mapMarkdownToFaq(
          view.view_id,
          view.name,
          docs.get(view.view_id) ?? "",
          view.last_edited_time
        );
        // Filter by published status for public API
        if (!mapped.published) return null;
        if (locale && mapped.locales.length > 0 && !mapped.locales.includes(locale)) {
          return null;
        }
        return mapped;
      })
      .filter((f): f is AppFlowyFaq => f !== null);

    return sortFaqs(faqs);
  } catch (err) {
    // Thrown, never []: unstable_cache only stores resolved values, so a
    // transient AppFlowy failure cannot pin an empty FAQ list for the
    // revalidate window (same convention as testimonials/blog).
    throw err instanceof Error ? err : new Error(String(err));
  }
}

// Cached at the Data Cache layer: each call otherwise re-fetches every [FAQ]
// page-view from AppFlowy — the N+1 burst (Sentry CLOUDLESS-GR-M, and part of
// the GET /[locale] fan-out) on every cold pod and every request. Writes
// revalidate the `appflowy-faqs` tag so edits go live immediately.
const getFaqsCached = unstable_cache(getFaqsUncached, ["appflowy-faqs"], {
  revalidate: 300,
  tags: ["appflowy-faqs"],
});

export async function getFaqs(locale?: string): Promise<AppFlowyFaq[]> {
  try {
    return await getFaqsCached(locale);
  } catch {
    return [];
  }
}

export async function getFaqsByCategory(
  category: FaqCategory,
  locale?: string
): Promise<AppFlowyFaq[]> {
  const faqs = await getFaqs(locale);
  return faqs.filter((f) => f.category === category);
}

/**
 * List ALL FAQs for the admin panel (published + unpublished, no locale filtering).
 * Mirrors the Notion getAllFaqsAdmin function.
 */
export async function getAllFaqsAdmin(): Promise<AppFlowyFaq[]> {
  if (!(await isAppFlowyConfigured())) {
    // Convert staticFaqs to AppFlowyFaq format with required fields
    return staticFaqs.map((f) => ({
      ...f,
      published: true,
      date: new Date().toISOString(),
    }));
  }

  const workspaceId = await getPrimaryWorkspaceId();
  if (!workspaceId) return [];

  try {
    const views = await listAllViewsDeep(workspaceId);
    const faqViews = views.filter((v) => isFaqPage(v.name));
    const docs = await fetchViewMarkdownMap(workspaceId, faqViews, { preferCollabJson: true });
    // Admin version: no filtering by published or locale
    const faqs: AppFlowyFaq[] = faqViews.map((view) =>
      mapMarkdownToFaq(view.view_id, view.name, docs.get(view.view_id) ?? "", view.last_edited_time)
    );

    return sortFaqs(faqs);
  } catch {
    // Convert staticFaqs to AppFlowyFaq format with required fields
    return staticFaqs.map((f) => ({
      ...f,
      published: true,
      date: new Date().toISOString(),
    }));
  }
}
