/**
 * AppFlowy CMS write lane — backs the admin POST/PATCH/DELETE handlers for
 * FAQs / Services / Case Studies / Testimonials.
 *
 * - Create: POST page-view with `page_data` paragraph blocks (same contract
 *   as scripts/generate-weekly-article.ts — view_id === collab_id).
 * - Archive: rename `<prefix> <name>` → `[Archived] <name>` — every
 *   `is*Page` lister stops matching, so the page disappears from admin + site.
 * - Edit: AppFlowy REST has no mid-document write (append-block is end-only,
 *   PATCH page-view is name-only), so an edit creates the replacement page
 *   under the original parent and archives the old one. These docs are pure
 *   metadata paragraphs, so recreate is lossless; the returned `pageId`
 *   is the NEW view_id.
 */

import { randomUUID } from "node:crypto";
import { revalidateTag } from "next/cache";
import {
  createPage,
  updateViewName,
  getWorkspaceFolder,
  listAllWorkspaces,
  type AppFlowyBlock,
} from "./appflowy";

const ARCHIVED_PREFIX = "[Archived]";

export interface CmsWriteSpec {
  /** Page-name prefix, e.g. "[Service]". */
  prefix: string;
  /** Body field used as the page title, e.g. "name". */
  titleField: string;
  /** Preferred parent folder names, tried in order. */
  folderNames: string[];
  /** Serialize a full admin form body into "Key: value" content lines. */
  serialize: (body: Record<string, unknown>) => string[];
  /** unstable_cache tag of the public lister, revalidated after writes. */
  cacheTag?: string;
}

type Body = Record<string, unknown>;

// CMS pages are line-oriented metadata: `Key: value` one paragraph per line,
// and the read side (promoteCmsHeaderFields + parseField regexes) treats a
// newline as the end of both the value and potentially the whole header
// block. A multi-line value would truncate at its first line AND close the
// header early, dropping every subsequent field — collapse whitespace at
// the write boundary so the round-trip is lossless for what the format can
// actually hold.
const str = (v: unknown): string | null =>
  typeof v === "string" && v.trim() ? v.replace(/\s+/g, " ").trim() : null;

const num = (v: unknown): string | null => {
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  // Admin form inputs submit strings — a numeric string like "5" is a
  // legitimate rating/order and must not be silently dropped (sentry).
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    if (Number.isFinite(n)) return String(n);
  }
  return null;
};

const list = (v: unknown, sep: string): string | null => {
  if (!Array.isArray(v)) return null;
  const items = v
    .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
    .map((x) => x.trim());
  return items.length ? items.join(sep) : null;
};

const flag = (v: unknown): string | null => (v === undefined || v === null ? null : v ? "✅" : "☐");

function fieldLines(pairs: Array<[string, string | null]>): string[] {
  return pairs.filter((p): p is [string, string] => p[1] !== null).map(([k, v]) => `${k}: ${v}`);
}

// --- per-surface serializers -------------------------------------------------

function serializeService(body: Body): string[] {
  return fieldLines([
    ["Name", str(body.name)],
    ["Slug", str(body.slug)],
    ["Description", str(body.description)],
    ["Price", str(body.price)],
    ["Category", str(body.category)],
    ["Order", num(body.order)],
    ["Features", list(body.features, "; ")],
    ["CTA", str(body.cta)],
    ["Icon", str(body.icon)],
    ["StripePriceId", str(body.stripePriceId)],
    ["Published", flag(body.published)],
  ]);
}

function serializeFaq(body: Body): string[] {
  return fieldLines([
    ["Question", str(body.question)],
    ["Answer", str(body.answer)],
    ["Category", str(body.category)],
    ["Locale", list(body.locales, ", ")],
    ["Order", num(body.order)],
    ["Published", flag(body.published)],
  ]);
}

function serializeCaseStudy(body: Body): string[] {
  const pairs: Array<[string, string | null]> = [
    ["Title", str(body.title)],
    ["Slug", str(body.slug)],
    ["Client", str(body.client)],
    ["Industry", str(body.industry)],
    ["Summary", str(body.summary)],
    ["Challenge", str(body.challenge)],
    ["Solution", str(body.solution)],
    ["Results", str(body.results)],
    ["Date", str(body.date)],
    ["Services", list(body.services, ", ")],
    ["Tags", list(body.tags, ", ")],
  ];
  if (Array.isArray(body.metrics)) {
    body.metrics.slice(0, 3).forEach((m, i) => {
      const metric = m as { label?: unknown; value?: unknown };
      pairs.push([`Metric${i + 1}Label`, str(metric?.label)]);
      pairs.push([`Metric${i + 1}Value`, str(metric?.value)]);
    });
  }
  pairs.push(
    ["Featured", flag(body.featured)],
    ["Published", flag(body.published)],
    ["CoverImage", str(body.coverImage)]
  );
  return fieldLines(pairs);
}

function serializeTestimonial(body: Body): string[] {
  return fieldLines([
    ["Company", str(body.company)],
    ["Role", str(body.role)],
    ["Quote", str(body.quote)],
    ["Service", str(body.service)],
    ["Rating", num(body.rating)],
    ["Featured", flag(body.featured)],
    ["Avatar", str(body.avatar)],
  ]);
}

export const SERVICE_WRITE_SPEC: CmsWriteSpec = {
  prefix: "[Service]",
  titleField: "name",
  folderNames: ["Services"],
  serialize: serializeService,
};

export const FAQ_WRITE_SPEC: CmsWriteSpec = {
  prefix: "[FAQ]",
  titleField: "question",
  folderNames: ["FAQs"],
  serialize: serializeFaq,
};

export const CASE_STUDY_WRITE_SPEC: CmsWriteSpec = {
  prefix: "[CaseStudy]",
  titleField: "title",
  folderNames: ["Case Studies"],
  serialize: serializeCaseStudy,
};

export const TESTIMONIAL_WRITE_SPEC: CmsWriteSpec = {
  prefix: "[Testimonial]",
  titleField: "name",
  folderNames: ["General"],
  serialize: serializeTestimonial,
  cacheTag: "appflowy-testimonials",
};

// --- folder walk -------------------------------------------------------------

interface WalkView {
  view_id: string;
  name: string;
  parent_id: string;
  isFolder: boolean;
}

function walkFolderTree(node: unknown, parentId: string, out: WalkView[]): void {
  if (!node || typeof node !== "object") return;
  const n = node as { view?: unknown; children?: unknown };
  const v = (n.view ?? n) as {
    view_id?: string;
    name?: string;
    layout?: number;
    has_children?: boolean;
    children?: unknown[];
  };
  const isFolder = Boolean(v.has_children) || v.layout === 1;
  if (v.view_id && v.name) {
    out.push({ view_id: v.view_id, name: v.name, parent_id: parentId, isFolder });
  }
  const selfId = v.view_id ?? parentId;
  if (Array.isArray(v.children)) {
    for (const child of v.children) walkFolderTree(child, selfId, out);
  }
  if (n.view && Array.isArray(n.children)) {
    for (const child of n.children) walkFolderTree(child, selfId, out);
  }
}

interface FolderIndex {
  rootId: string;
  views: WalkView[];
}

// Public listers match prefixes case-insensitively — writes must agree, or a
// page renamed with different casing renders on the site but can't be edited.
const lc = (s: string) => s.toLowerCase();
const hasSpecPrefix = (name: string, spec: CmsWriteSpec) =>
  lc(name).startsWith(`${lc(spec.prefix)} `);
const isArchivedName = (name: string) => lc(name).startsWith(lc(ARCHIVED_PREFIX));

async function folderIndex(workspaceId: string): Promise<FolderIndex | null> {
  const folder = await getWorkspaceFolder(workspaceId, 10);
  if (!folder?.view_id) return null;
  const views: WalkView[] = [];
  walkFolderTree(folder, "", views);
  return { rootId: folder.view_id, views };
}

/** Parent for a new page: an existing sibling's folder, then a named folder,
 *  then "General", then the workspace root. */
function resolveParent(index: FolderIndex, spec: CmsWriteSpec): string {
  const sibling = index.views.find((v) => !v.isFolder && hasSpecPrefix(v.name, spec));
  if (sibling?.parent_id) return sibling.parent_id;
  for (const folderName of [...spec.folderNames, "General"]) {
    const folder = index.views.find(
      (v) => v.isFolder && v.name.trim().toLowerCase() === folderName.toLowerCase()
    );
    if (folder) return folder.view_id;
  }
  return index.rootId;
}

function linesToBlocks(lines: string[]): AppFlowyBlock[] {
  // One paragraph block per field — the CMS field parsers read `Key: value`
  // per block/line; merging lines into one paragraph would hide fields.
  return lines.map((line) => ({ type: "paragraph", data: { delta: [{ insert: line }] } }));
}

// --- ops ---------------------------------------------------------------------

async function primaryWorkspaceId(): Promise<string | null> {
  const workspaces = await listAllWorkspaces();
  return workspaces[0]?.workspace_id ?? null;
}

/**
 * Create a CMS page. Returns `{ view_id }`, or `conflict: true` when a live
 * page with the same prefixed name already exists. `null` on API failure.
 */
export async function createCmsPage(
  spec: CmsWriteSpec,
  body: Body
): Promise<{ view_id: string } | { conflict: true } | null> {
  const title = str(body[spec.titleField]);
  if (!title) return null;
  const workspaceId = await primaryWorkspaceId();
  if (!workspaceId) return null;
  const index = await folderIndex(workspaceId);
  if (!index) return null;

  const pageName = `${spec.prefix} ${title}`;
  if (index.views.some((v) => !v.isFolder && lc(v.name) === lc(pageName))) {
    return { conflict: true };
  }

  const viewId = randomUUID();
  const created = await createPage(workspaceId, {
    parent_view_id: resolveParent(index, spec),
    layout: 0,
    name: pageName,
    page_data: { type: "page", children: linesToBlocks(spec.serialize(body)) },
    view_id: viewId,
    collab_id: viewId,
  });
  return created ? { view_id: created.view_id } : null;
}

/**
 * Edit a CMS page = create the replacement under the same parent, then
 * archive the original. Returns the NEW view_id; `notFound: true` when the
 * old page is gone; `null` on API failure.
 */
export async function replaceCmsPage(
  spec: CmsWriteSpec,
  viewId: string,
  body: Body
): Promise<{ view_id: string } | { notFound: true } | { conflict: true } | null> {
  const title = str(body[spec.titleField]);
  const workspaceId = await primaryWorkspaceId();
  if (!title || !workspaceId) return null;
  const index = await folderIndex(workspaceId);
  if (!index) return null;
  const old = index.views.find((v) => v.view_id === viewId);
  if (!old) return { notFound: true };
  // Only replace a live page of this surface — a stale or already-archived
  // target must not spawn a live duplicate.
  if (!hasSpecPrefix(old.name, spec) || isArchivedName(old.name)) {
    return { notFound: true };
  }

  // Name-conflict guard: the replacement goes live BEFORE the original is
  // archived, so colliding with another live page of this surface would
  // duplicate the title (sentry). The page being replaced is excluded — its
  // own current name legitimately matches when the title is unchanged.
  const replacementName = `${spec.prefix} ${title}`;
  if (
    index.views.some(
      (v) => !v.isFolder && v.view_id !== viewId && lc(v.name) === lc(replacementName)
    )
  ) {
    return { conflict: true };
  }

  const newViewId = randomUUID();
  const created = await createPage(workspaceId, {
    parent_view_id: old.parent_id || index.rootId,
    layout: 0,
    name: replacementName,
    page_data: { type: "page", children: linesToBlocks(spec.serialize(body)) },
    view_id: newViewId,
    collab_id: newViewId,
  });
  if (!created) return null;

  const stripped = old.name.replace(/^\[[A-Za-z]+\]\s*/, "").trim();
  const archived = await updateViewName(workspaceId, viewId, `${ARCHIVED_PREFIX} ${stripped}`);
  if (!archived) {
    // The rename may have committed upstream despite the failed response
    // (timeout/proxy error after apply). Re-read before rolling back —
    // archiving the replacement when the original is already archived
    // would remove the page from every surface.
    const recheck = await folderIndex(workspaceId);
    const nowArchived = recheck?.views.some((v) => v.view_id === viewId && isArchivedName(v.name));
    if (nowArchived) return { view_id: created.view_id };
    // The replacement is live but the original never archived — without a
    // rollback two live pages of the same surface diverge silently (sentry).
    // Best-effort: rename the replacement out of its prefix so the workspace
    // returns to the pre-edit state, then surface the failure either way.
    const rolledBack = await updateViewName(
      workspaceId,
      created.view_id,
      `${ARCHIVED_PREFIX} ${stripped} (rolled back)`
    ).catch(() => false);
    console.error(
      `[cms-write] archive rename failed for ${viewId.replace(/[\r\n]/g, " ")}; ` +
        (rolledBack
          ? "replacement rolled back"
          : "rollback failed — manual cleanup of the duplicate page required")
    );
    return null;
  }
  return { view_id: created.view_id };
}

/**
 * Archive a CMS page by renaming it out of its `[prefix]` (every lister stops
 * matching). `notFound` when the view is gone or already archived.
 */
export async function archiveCmsPage(
  workspaceId: string,
  viewId: string,
  spec: CmsWriteSpec
): Promise<{ ok: true } | { notFound: true } | null> {
  const index = await folderIndex(workspaceId);
  if (!index) return null;
  const view = index.views.find((v) => v.view_id === viewId);
  if (!view) return { notFound: true };
  // Spec-scoped: only archive a live page of this surface — a bare view_id
  // must never let a caller retire arbitrary workspace pages (sentry).
  if (!hasSpecPrefix(view.name, spec) || isArchivedName(view.name)) {
    return { notFound: true };
  }
  const stripped = view.name.replace(/^\[[A-Za-z]+\]\s*/, "").trim();
  const renamed = await updateViewName(workspaceId, viewId, `${ARCHIVED_PREFIX} ${stripped}`);
  return renamed ? { ok: true } : null;
}

/** Adapt a CmsWriteSpec to the generic AppFlowyAdminWrites interface the
 *  shared admin handlers consume — the spec lane does the AppFlowy mechanics,
 *  the handlers stay transport-only. */
export function cmsSpecWrites(spec: CmsWriteSpec): {
  create: (
    body: Record<string, unknown>
  ) => Promise<{ view_id?: string } | { conflict: true } | null>;
  update: (
    pageId: string,
    body: Record<string, unknown>
  ) => Promise<{ view_id?: string } | { notFound: true } | { conflict: true } | null>;
  archive: (pageId: string) => Promise<{ archived: true } | { notFound: true } | null>;
} {
  // Public listers cache behind unstable_cache tags — without revalidation a
  // write is invisible on the site until the revalidate window expires.
  const revalidate = () => {
    if (!spec.cacheTag) return;
    try {
      revalidateTag(spec.cacheTag, "max");
    } catch {
      // Outside a request context revalidation is unavailable; the tag
      // window bounds staleness either way.
    }
  };
  return {
    create: async (body) => {
      const result = await createCmsPage(spec, body as Body);
      if (result && "view_id" in result) revalidate();
      return result;
    },
    update: async (pageId, body) => {
      const result = await replaceCmsPage(spec, pageId, body as Body);
      if (result && "view_id" in result) revalidate();
      return result;
    },
    archive: async (pageId) => {
      const workspaceId = await primaryWorkspaceId();
      if (!workspaceId) return null;
      const result = await archiveCmsPage(workspaceId, pageId, spec);
      if (result === null) return null;
      if ("notFound" in result) return result;
      revalidate();
      return { archived: true as const };
    },
  };
}
