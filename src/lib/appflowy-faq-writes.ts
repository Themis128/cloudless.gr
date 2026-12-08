/**
 * AppFlowy FAQ admin writes — POST/PATCH/DELETE backing for
 * /api/admin/appflowy/faqs.
 *
 * AppFlowy-Cloud's REST surface cannot edit document content in place
 * (content syncs over the collab websocket), so "edit" is implemented as
 * create-replacement + archive-original: the new `[FAQ] <question>` page is
 * created with the full field set, then the old page is moved to trash
 * (recoverable) — falling back to an `[Archived] ` name prefix when the
 * move-to-trash route is unavailable on older builds.
 *
 * Page body convention (parsed by mapMarkdownToFaq in appflowy-faqs.ts):
 *   **Answer**: ...
 *   **Category**: general|pricing|technical|process
 *   **Locale**: en, el, fr   (comma-separated, optional)
 *   **Published**: true|false
 *   **Order**: number        (optional)
 */

import { randomUUID } from "node:crypto";
import {
  listAllWorkspaces,
  listAllViewsDeep,
  createPage,
  movePageToTrash,
  updateViewName,
  fetchViewMarkdownMap,
  isAppFlowyConfigured,
  type AppFlowyBlock,
  type AppFlowyView,
} from "./appflowy";
import { revalidateTag } from "next/cache";
import { parseAnswer } from "./appflowy-faqs";
const FAQ_PREFIX = "[FAQ]";
const ARCHIVED_PREFIX = "[Archived]";

// The public lister caches behind this unstable_cache tag — without
// revalidation a write stays invisible until the revalidate window expires.
function revalidateFaqList() {
  try {
    revalidateTag("appflowy-faqs", "max");
  } catch {
    // Outside a request context revalidation is unavailable; the tag window
    // bounds staleness either way.
  }
}

interface FaqWriteInput {
  question: string;
  answer?: string;
  category?: string;
  locales?: string[];
  published?: boolean;
  order?: number;
}

function normalizeInput(body: Record<string, unknown>): FaqWriteInput | null {
  const question = typeof body.question === "string" ? body.question.trim() : "";
  if (!question) return null;
  const locales = Array.isArray(body.locales)
    ? body.locales.filter((l): l is string => typeof l === "string" && l.trim().length > 0)
    : typeof body.locales === "string"
      ? body.locales
          .split(",")
          .map((l) => l.trim())
          .filter(Boolean)
      : [];
  return {
    question,
    answer: typeof body.answer === "string" ? body.answer : "",
    category: typeof body.category === "string" ? body.category : "general",
    locales,
    published: body.published === true,
    order: typeof body.order === "number" && Number.isFinite(body.order) ? body.order : undefined,
  };
}

/** Field lines + answer body → AppFlowy paragraph blocks (literal `**Key**:` text). */
function faqToBlocks(input: FaqWriteInput): AppFlowyBlock[] {
  const lines: string[] = [];
  const answer = (input.answer ?? "").trim();
  // Always emit the delimiter — without it the whole field block reads back
  // as answer text via the raw-markdown fallback (sentry).
  const [first, ...rest] = answer ? answer.split(/\r?\n/) : [""];
  lines.push(`**Answer**: ${first.trim()}`);
  for (const extra of rest) {
    const t = extra.trim();
    if (t) lines.push(t);
  }
  lines.push(`**Category**: ${input.category || "general"}`);
  if (input.locales && input.locales.length > 0) {
    lines.push(`**Locale**: ${input.locales.join(", ")}`);
  }
  lines.push(`**Published**: ${input.published ? "true" : "false"}`);
  if (input.order !== undefined) {
    lines.push(`**Order**: ${input.order}`);
  }
  return lines.map((line) => ({
    type: "paragraph",
    data: { delta: [{ insert: line }] },
  }));
}

async function getWorkspaceAndViews(): Promise<{
  workspaceId: string;
  views: AppFlowyView[];
} | null> {
  if (!(await isAppFlowyConfigured())) return null;
  const workspaces = await listAllWorkspaces();
  const workspaceId = workspaces[0]?.workspace_id;
  if (!workspaceId) return null;
  const views = await listAllViewsDeep(workspaceId);
  return { workspaceId, views };
}

/** Parent folder for FAQ pages: reuse an existing FAQ's parent, else a folder
 *  named like "faq", else the workspace root (accepted as parent_view_id). */
function resolveFaqParent(workspaceId: string, views: AppFlowyView[]): string {
  const existing = views.find((v) => /^\[FAQ\]\s/i.test(v.name));
  if (existing?.parent_view_id) return existing.parent_view_id;
  const folder = views.find((v) => v.type === "folder" && /faq/i.test(v.name));
  if (folder) return folder.view_id;
  return workspaceId;
}

async function findView(
  workspaceId: string,
  views: AppFlowyView[],
  pageId: string
): Promise<AppFlowyView | null> {
  // Restrict mutations to live [FAQ] pages — an arbitrary workspace view_id
  // must not be editable/archivable through the FAQ admin lane.
  return views.find((v) => v.view_id === pageId && /^\[FAQ\]\s/i.test(v.name)) ?? null;
}

/** Remove a page from the CMS listing: trash it, else prefix-rename as archived. */
async function archiveView(
  workspaceId: string,
  view: { view_id: string; name: string }
): Promise<boolean> {
  if (await movePageToTrash(workspaceId, view.view_id)) return true;
  const name = view.name.startsWith(ARCHIVED_PREFIX)
    ? view.name
    : `${ARCHIVED_PREFIX} ${view.name}`;
  return updateViewName(workspaceId, view.view_id, name);
}

export async function createFaq(body: Record<string, unknown>): Promise<{
  view_id?: string;
} | null> {
  const input = normalizeInput(body);
  if (!input) return null;
  const ctx = await getWorkspaceAndViews();
  if (!ctx) return null;
  const parentViewId = resolveFaqParent(ctx.workspaceId, ctx.views);
  const viewId = randomUUID();
  const page = await createPage(ctx.workspaceId, {
    parent_view_id: parentViewId,
    layout: 0,
    name: `${FAQ_PREFIX} ${input.question}`,
    page_data: { type: "page", children: faqToBlocks(input) },
    view_id: viewId,
    collab_id: viewId,
  });
  if (!page?.view_id) return null;
  revalidateFaqList();
  return { view_id: page.view_id };
}

/** Minimal single-line field reader matching the page body convention. */
function readField(markdown: string, key: string): string {
  const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`\\*\\*${escapedKey}\\*\\*:[^\\S\\n]*(.+)`, "gi");
  // Last match wins: real fields live in the trailing block, so lookalikes
  // inside the answer body must not shadow them (sentry).
  let match: RegExpExecArray | null;
  let last: RegExpExecArray | null = null;
  while ((match = re.exec(markdown)) !== null) last = match;
  return last?.[1]?.trim() ?? "";
}

interface OriginalFaqFields {
  answer?: string;
  published?: boolean;
  order?: number;
  category?: string;
  locales?: string[];
}

/** Read the editorial fields of the page being replaced so updateFaq can
 *  preserve whatever the edit payload does not carry — the replacement is
 *  built from scratch, so anything not merged here is silently lost (sentry:
 *  dropped order + drafts silently published). */
async function readOriginalFields(
  workspaceId: string,
  view: AppFlowyView
): Promise<OriginalFaqFields | null> {
  try {
    const docs = await fetchViewMarkdownMap(workspaceId, [view], { preferCollabJson: true });
    const markdown = docs.get(view.view_id);
    // null/undefined = read failed (the map stores null for docs that would
    // not load). A failed read must NOT collapse to {} — the merge would then
    // treat every original field as absent and the replacement would silently
    // drop them (order reset, drafts published).
    if (markdown == null) return null;
    if (!markdown) return {};
    const publishedRaw = readField(markdown, "Published").toLowerCase();
    const orderRaw = readField(markdown, "Order");
    const localesRaw = readField(markdown, "Locale");
    return {
      answer: parseAnswer(markdown) || undefined,
      published: publishedRaw
        ? publishedRaw === "true" || publishedRaw === "yes" || publishedRaw === "\u2705"
        : undefined,
      order:
        orderRaw && Number.isFinite(parseInt(orderRaw, 10)) ? parseInt(orderRaw, 10) : undefined,
      category: readField(markdown, "Category") || undefined,
      locales: localesRaw
        ? localesRaw
            .split(",")
            .map((l) => l.trim())
            .filter(Boolean)
        : undefined,
    };
  } catch {
    return null;
  }
}

export async function updateFaq(
  pageId: string,
  body: Record<string, unknown>
): Promise<{ view_id?: string } | { notFound: true } | null> {
  const input = normalizeInput(body);
  if (!input) return null;
  const ctx = await getWorkspaceAndViews();
  if (!ctx) return null;
  const old = await findView(ctx.workspaceId, ctx.views, pageId);
  // Distinguish a genuinely missing page (404) from backend write failure
  // (502) — both used to collapse into the same null.
  if (!old) return { notFound: true };
  const original = await readOriginalFields(ctx.workspaceId, old);
  // Abort rather than data-loss: when the original page cannot be read back,
  // there is nothing to merge — proceeding would archive the original and
  // replace it with a payload-only skeleton. Surfaced as 502 (write failure).
  if (original === null) return null;
  const merged: FaqWriteInput = {
    ...input,
    published: "published" in body ? input.published : (original.published ?? input.published),
    order: input.order !== undefined ? input.order : original.order,
    category:
      typeof body.category === "string" ? input.category : (original.category ?? input.category),
    locales:
      Array.isArray(body.locales) || typeof body.locales === "string"
        ? input.locales
        : (original.locales ?? input.locales),
    answer: typeof body.answer === "string" ? input.answer : (original.answer ?? input.answer),
  };
  const parentViewId = old.parent_view_id ?? resolveFaqParent(ctx.workspaceId, ctx.views);
  const viewId = randomUUID();
  const page = await createPage(ctx.workspaceId, {
    parent_view_id: parentViewId,
    layout: 0,
    name: `${FAQ_PREFIX} ${input.question}`,
    page_data: { type: "page", children: faqToBlocks(merged) },
    view_id: viewId,
    collab_id: viewId,
  });
  if (!page?.view_id) return null;
  // Replacement created — retire the original so the CMS never lists both.
  const archived = await archiveView(ctx.workspaceId, old);
  if (!archived) {
    // A live duplicate is worse than a failed edit: roll back by retiring the
    // replacement too, then surface the failure instead of reporting success
    // with two [FAQ] entries in the folder (sentry).
    const rolledBack = await archiveView(ctx.workspaceId, {
      view_id: page.view_id,
      name: `${FAQ_PREFIX} ${input.question}`,
    });
    console.error(
      "[AppFlowy FAQs] replacement created but old page could not be archived;",
      "rolled back new page:",
      pageId,
      rolledBack ? "" : "(rollback also failed — manual cleanup needed)"
    );
    return null;
  }
  revalidateFaqList();
  return { view_id: page.view_id };
}

export async function archiveFaq(
  pageId: string
): Promise<{ archived: true } | { notFound: true } | null> {
  const ctx = await getWorkspaceAndViews();
  // null = backend failure (unconfigured/no workspace) → 502, distinct from
  // a genuinely missing page → 404 (sentry).
  if (!ctx) return null;
  const view = await findView(ctx.workspaceId, ctx.views, pageId);
  if (!view) return { notFound: true };
  const archived = await archiveView(ctx.workspaceId, view);
  if (!archived) return null;
  revalidateFaqList();
  return { archived: true };
}
