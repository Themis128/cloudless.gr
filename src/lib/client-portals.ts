/**
 * Client portals — shared store + types (Phase 3 of the one-stop-shop roadmap).
 *
 * Portals live in D1 `app_config` key CLIENT_PORTALS_JSON (Cloudflare-first).
 * This module is the single owner; admin + public token routes go through it.
 *
 * Phase 3 additions on top of the original timeline (steps):
 *   - deliverables: links the client reviews and approves/requests changes on
 *   - paymentLinks: Stripe (or other) payment links attached to the project
 *   - reportsEnabled/lastReportAt: monthly status email opt-in + bookkeeping
 */

import { randomUUID, timingSafeEqual } from "node:crypto";
import { readJsonConfig, writeJsonConfig } from "@/lib/app-config-json";

const CONFIG_KEY = "CLIENT_PORTALS_JSON";

export interface PortalComment {
  id: string;
  author: string;
  text: string;
  createdAt: string;
}

export interface PortalStep {
  id: string;
  name: string;
  status: "pending" | "in-progress" | "completed" | "blocked";
  completedAt?: string;
  comments: PortalComment[];
}

export type DeliverableStatus = "draft" | "in_review" | "approved" | "changes_requested";

export interface PortalDeliverable {
  id: string;
  title: string;
  /** Link to the deliverable (Notion page, Figma, staging URL, S3 object, …). */
  url?: string;
  description?: string;
  status: DeliverableStatus;
  createdAt: string;
  updatedAt: string;
  /** Client feedback captured on approve / request-changes. */
  clientComment?: string;
  /** Set when the client acts on the deliverable. */
  respondedAt?: string;
}

export type PaymentLinkStatus = "open" | "paid" | "void";

export interface PortalPaymentLink {
  id: string;
  label: string;
  /** Stripe payment link / checkout URL the client pays through. */
  url: string;
  /** Display amount in cents. */
  amountCents?: number;
  currency?: string;
  status: PaymentLinkStatus;
  createdAt: string;
  paidAt?: string;
}

export interface ClientPortal {
  token: string;
  label: string;
  clientEmail: string;
  clientName: string;
  createdAt: string;
  steps: PortalStep[];
  deliverables?: PortalDeliverable[];
  paymentLinks?: PortalPaymentLink[];
  /** Monthly status email opt-in (cron client-reports). */
  reportsEnabled?: boolean;
  lastReportAt?: string;
  /**
   * Workspace foreign key (multi-tenant link). Stamped on create from the
   * active workspace cookie. Legacy portals without a workspaceId remain
   * accessible to global admins (org-wide), so this is a non-breaking
   * additive change. Industry pattern: organization_id / workspace_id as
   * an indexed FK on every tenant-scoped resource (clockwise / Northflank /
   * flightcontrol 2026 multi-tenant guides). */
  workspaceId?: string;
  /**
   * Token expiry (ISO 8601). When set and in the past, `findPortalByToken`
   * refuses to resolve the portal. Magic-link best practice — tokens are the
   * sole client credential, so long-lived ones are dangerous. Existing
   * portals without an expiry stay valid forever (back-compat); newly
   * created portals default to 90 days. */
  expiresAt?: string;
}

/** Default token lifetime for newly minted portals (90 days). Aligns with
 *  the magic-link / long-lived-link guidance: short enough to bound exposure
 *  if a client forwards the URL, long enough that an active engagement
 *  doesn't re-issue weekly. Adjust per deployment if you want stricter. */
export const DEFAULT_PORTAL_TOKEN_TTL_DAYS = 90;

/**
 * Coerce a stored record into a well-formed portal. Legacy/partial entries
 * (written before deliverables/paymentLinks existed, or hand-edited) can be
 * missing the array fields that scoreClientHealth and the admin route iterate
 * over. Normalizing on read guarantees every consumer sees the arrays it assumes.
 */
function normalizePortal(raw: ClientPortal): ClientPortal {
  const steps = Array.isArray(raw?.steps) ? raw.steps : [];
  return {
    ...raw,
    steps: steps.map((s) => ({ ...s, comments: Array.isArray(s?.comments) ? s.comments : [] })),
    deliverables: Array.isArray(raw?.deliverables) ? raw.deliverables : [],
    paymentLinks: Array.isArray(raw?.paymentLinks) ? raw.paymentLinks : [],
  };
}

export async function readPortals(): Promise<ClientPortal[]> {
  const parsed = await readJsonConfig<unknown>(CONFIG_KEY, []);
  if (!Array.isArray(parsed)) return [];
  return parsed.map((p) => normalizePortal(p as ClientPortal));
}

export async function writePortals(portals: ClientPortal[]): Promise<void> {
  await writeJsonConfig(CONFIG_KEY, portals, "Client portal magic-link store");
}

/** Constant-time token comparison — the token is the portal's sole credential. */
export function tokenMatches(candidate: string, actual: string): boolean {
  try {
    const a = Buffer.from(actual);
    const b = Buffer.from(candidate);
    return a.length === b.length && timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

export async function findPortalByToken(token: string): Promise<ClientPortal | null> {
  const portals = await readPortals();
  const portal = portals.find((p) => tokenMatches(token, p.token));
  if (!portal) return null;
  // Honour expiry — once a token's TTL has passed, treat the portal as if
  // it didn't exist. The admin can re-mint a token (or extend expiresAt)
  // via the existing admin route. Magic-link security best practice: never
  // serve a portal with an expired token, even if the row still exists.
  if (portal.expiresAt) {
    const expiresMs = Date.parse(portal.expiresAt);
    if (Number.isFinite(expiresMs) && Date.now() > expiresMs) return null;
  }
  return portal;
}

/** Filter portals to only those belonging to a workspace. Org-wide portals
 *  (no workspaceId) are always included so the global admin keeps full
 *  visibility regardless of the active workspace context. */
export function filterPortalsByWorkspace(
  portals: ClientPortal[],
  workspaceId: string | null | undefined
): ClientPortal[] {
  if (!workspaceId) return portals;
  return portals.filter((p) => !p.workspaceId || p.workspaceId === workspaceId);
}

/** Compute a portal expiry from "now" plus a TTL in days. */
export function computePortalExpiry(ttlDays: number = DEFAULT_PORTAL_TOKEN_TTL_DAYS): string {
  return new Date(Date.now() + ttlDays * 24 * 60 * 60 * 1000).toISOString();
}

/** Mirrors findPortalByToken's refusal rule: an expiresAt in the past makes
 *  the token dead even though the row still exists. Portals with no expiry
 *  (legacy rows) or an unparseable one are treated as live. */
export function isPortalExpired(portal: ClientPortal, nowMs = Date.now()): boolean {
  if (!portal.expiresAt) return false;
  const expiresMs = Date.parse(portal.expiresAt);
  return Number.isFinite(expiresMs) && nowMs > expiresMs;
}

/** Split portals into live vs expired rows. Admin surfaces sort expired
 *  last and offer a one-click prune; the store itself never auto-deletes. */
export function partitionPortalsByExpiry(
  portals: ClientPortal[],
  nowMs = Date.now()
): { active: ClientPortal[]; expired: ClientPortal[] } {
  const active: ClientPortal[] = [];
  const expired: ClientPortal[] = [];
  for (const p of portals) {
    (isPortalExpired(p, nowMs) ? expired : active).push(p);
  }
  return { active, expired };
}

export function newDeliverable(input: {
  title: string;
  url?: string;
  description?: string;
}): PortalDeliverable {
  const now = new Date().toISOString();
  return {
    id: randomUUID(),
    title: input.title.slice(0, 120),
    url: input.url?.slice(0, 500),
    description: input.description?.slice(0, 1000),
    status: "draft",
    createdAt: now,
    updatedAt: now,
  };
}

export function newPaymentLink(input: {
  label: string;
  url: string;
  amountCents?: number;
  currency?: string;
}): PortalPaymentLink {
  return {
    id: randomUUID(),
    label: input.label.slice(0, 120),
    url: input.url.slice(0, 500),
    amountCents:
      typeof input.amountCents === "number" && input.amountCents >= 0
        ? Math.round(input.amountCents)
        : undefined,
    currency: (input.currency ?? "EUR").slice(0, 3).toUpperCase(),
    status: "open",
    createdAt: new Date().toISOString(),
  };
}

/**
 * Apply a client response to a deliverable. Returns the updated deliverable
 * or an error string. Only deliverables in "in_review" accept responses —
 * drafts aren't client-visible and approved ones are final.
 */
export function applyClientResponse(
  portal: ClientPortal,
  deliverableId: string,
  action: "approve" | "request_changes",
  comment?: string
): PortalDeliverable | string {
  const deliverable = portal.deliverables?.find((d) => d.id === deliverableId);
  if (!deliverable) return "Deliverable not found.";
  if (deliverable.status !== "in_review") {
    return "This deliverable is not awaiting review.";
  }
  deliverable.status = action === "approve" ? "approved" : "changes_requested";
  deliverable.clientComment = comment?.slice(0, 2000);
  deliverable.respondedAt = new Date().toISOString();
  deliverable.updatedAt = deliverable.respondedAt;
  return deliverable;
}

/** Deliverables visible to the client (drafts are internal). */
export function clientVisibleDeliverables(portal: ClientPortal): PortalDeliverable[] {
  return (portal.deliverables ?? []).filter((d) => d.status !== "draft");
}
