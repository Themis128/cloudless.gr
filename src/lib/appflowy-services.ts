/**
 * AppFlowy Services CMS adapter.
 *
 * Page naming: `[Service] <name>`
 * Optional markdown body may include key/value lines:
 *   **Slug**: cloud-audit
 *   **Description**: ...
 *   **Price**: From €1,500
 *   **Category**: audit
 *   **Features**: feature one; feature two
 *   (migrated docs also spread one feature per following line)
 *   **CTA**: Book an audit
 *   **Icon**: 🔍
 */

import {
  listAllWorkspaces,
  listAllViewsDeep,
  fetchViewMarkdownMap,
  isAppFlowyConfigured,
} from "./appflowy";
import type { CloudlessService, ServiceCategory } from "./cms-static";
import { staticServices } from "./cms-static";

function slugify(name: string): string {
  return name
    .toLowerCase()
    .replace(/[\s_]+/g, "-")
    .replace(/[^a-z0-9-]/g, "")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

function stripPrefix(name: string): string {
  return name.replace(/^\[Service\]\s*/i, "").trim();
}

function isServicePage(name: string): boolean {
  return /^\[Service\]\s/i.test(name);
}

function parseField(markdown: string, key: string): string {
  const re = new RegExp(`\\*\\*${key}\\*\\*:\\s*(.+)`, "i");
  const match = re.exec(markdown);
  return match?.[1]?.trim() ?? "";
}

const FIELD_LINE_RE = /\*\*[^*\n]+\*\*:/;

/**
 * Migrated docs store each list item on its own paragraph line — only the
 * first sits on the `Features:` line itself. Collect that line's values plus
 * every following plain-text line until the next field/meta line — blank
 * lines are tolerated because collab-JSON renders one paragraph per block.
 */
function parseListField(markdown: string, key: string): string[] {
  // [^\S\n]* not \s* — an empty field value must not eat the newline and
  // capture the next line's content. Blank lines are tolerated between list
  // items: collab-JSON rendering separates every paragraph block with a
  // blank line, so list items arrive blank-line-separated there. Parsing
  // stops only at the next field line or an underscore meta line.
  const keyRe = new RegExp(`\\*\\*${key}\\*\\*:[^\\S\\n]*(.*)`, "i");
  const items: string[] = [];
  let inList = false;
  for (const line of markdown.split("\n")) {
    const match = keyRe.exec(line);
    if (match) {
      inList = true;
      items.push(
        ...match[1]
          .split(";")
          .map((s) => s.trim())
          .filter(Boolean)
      );
      continue;
    }
    if (!inList) continue;
    const t = line.trim();
    if (!t) continue;
    // Field lines and meta lines terminate — but so do document-structure
    // lines (headings, dash-rules): without them an unterminated list would
    // absorb trailing prose/dividers as phantom features.
    if (
      FIELD_LINE_RE.test(t) ||
      t.startsWith("_") ||
      t.startsWith("#") ||
      /^-{3,}$/.test(t) ||
      /^\*{3,}$/.test(t)
    )
      break;
    items.push(
      ...t
        .split(";")
        .map((s) => s.trim())
        .filter(Boolean)
    );
  }
  return items;
}

async function getPrimaryWorkspaceId(): Promise<string | null> {
  try {
    const workspaces = await listAllWorkspaces();
    return workspaces[0]?.workspace_id ?? null;
  } catch {
    return null;
  }
}

export async function getServices(): Promise<CloudlessService[]> {
  if (!(await isAppFlowyConfigured())) return [];

  const workspaceId = await getPrimaryWorkspaceId();
  if (!workspaceId) return [];

  try {
    const views = await listAllViewsDeep(workspaceId);
    const serviceViews = views.filter((v) => isServicePage(v.name));
    const docs = await fetchViewMarkdownMap(workspaceId, serviceViews, { preferCollabJson: true });
    const services: CloudlessService[] = serviceViews.map((view) => {
      const title = stripPrefix(view.name);
      const markdown = docs.get(view.view_id) ?? "";

      const category = (parseField(markdown, "Category") || "consulting") as ServiceCategory;
      return {
        id: view.view_id,
        slug: parseField(markdown, "Slug") || slugify(title),
        name: title,
        description: parseField(markdown, "Description") || "",
        price: parseField(markdown, "Price") || "",
        category,
        features: parseListField(markdown, "Features"),
        cta: parseField(markdown, "CTA") || "Contact us",
        icon: parseField(markdown, "Icon") || "⚡",
        stripePriceId: parseField(markdown, "StripePriceId") || undefined,
      };
    });

    return services;
  } catch {
    return [];
  }
}

export type { CloudlessService, ServiceInput, ServiceCategory } from "./cms-static";
export { staticServices };
