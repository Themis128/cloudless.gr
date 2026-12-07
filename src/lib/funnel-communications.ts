/**
 * Per-lead communication log — answers "when and what kind of communication
 * has been sent to each person in the funnel" (owner requirement 2026-12-07).
 *
 * Source of truth: EspoCRM Notes attached to Lead records. Both LinkedIn
 * nurture lanes write a note per touch ("Connections nurture …" /
 * "Newsletter nurture …"); manual CRM notes surface as their own kind.
 * Joined live against the lead set and the funnel-segment classifier, so
 * the log reclassifies and extends itself as lanes run and leads join.
 *
 * Email-lane visibility: since cu130-slim#3181 the campaign + nurture
 * lanes write per-send notes ("Email campaign sent: …" / "Email nurture
 * sent: …"), classified here as their own kinds. Email sends pre-dating
 * that change remain invisible — no backfill exists.
 */

import { classifyLead, type SegmentId, type SegmentLeadRow } from "./funnel-segments";

export interface LeadNoteRow {
  parentId?: string | null;
  post?: string | null;
  createdAt?: string | null;
}

export type TouchKind =
  | "linkedin_connections"
  | "linkedin_newsletter"
  | "email_campaign"
  | "email_nurture"
  | "crm_note"
  | "other";

export interface LeadTouch {
  at: string | null;
  kind: TouchKind;
  excerpt: string;
}

export interface LeadCommunication {
  leadId: string;
  name: string;
  segment: SegmentId;
  status: string;
  profileUrl: string | null;
  emailAddress: string | null;
  touchCount: number;
  lastTouchAt: string | null;
  kinds: TouchKind[];
  touches: LeadTouch[];
}

export interface CommLeadRow extends SegmentLeadRow {
  id?: string;
  firstName?: string | null;
  lastName?: string | null;
}

export function classifyTouchKind(post: string | null | undefined): TouchKind {
  const p = post ?? "";
  if (p.startsWith("Connections nurture")) return "linkedin_connections";
  if (p.startsWith("Newsletter nurture")) return "linkedin_newsletter";
  if (p.startsWith("Email campaign sent:")) return "email_campaign";
  if (p.startsWith("Email nurture sent:")) return "email_nurture";
  if (p.trim().length > 0) return "crm_note";
  return "other";
}

function profileUrlOf(description: string | null | undefined): string | null {
  const m = /(https?:\/\/(?:www\.)?linkedin\.com\/in\/\S+)/.exec(description ?? "");
  return m ? m[1] : null;
}

const MAX_EXCERPT = 140;
const MAX_TOUCHES_KEPT = 20;

/** Join paginated Lead notes onto the lead set — pure, unit-testable. */
export function buildLeadCommunications(
  leads: CommLeadRow[],
  notes: LeadNoteRow[]
): LeadCommunication[] {
  const byLead = new Map<string, LeadTouch[]>();
  for (const note of notes) {
    const leadId = note.parentId;
    if (!leadId) continue;
    const list = byLead.get(leadId) ?? [];
    list.push({
      at: note.createdAt ?? null,
      kind: classifyTouchKind(note.post),
      excerpt: (note.post ?? "").replace(/\s+/g, " ").trim().slice(0, MAX_EXCERPT),
    });
    byLead.set(leadId, list);
  }

  const out: LeadCommunication[] = [];
  for (const lead of leads) {
    // Count/kinds come from the FULL touch list — slicing first would cap
    // touchCount at MAX_TOUCHES_KEPT and drop older kinds silently.
    const allTouches = (byLead.get(lead.id ?? "") ?? []).sort((a, b) =>
      (b.at ?? "").localeCompare(a.at ?? "")
    );
    const touches = allTouches.slice(0, MAX_TOUCHES_KEPT);
    const kinds = [...new Set(allTouches.map((t) => t.kind))];
    out.push({
      leadId: lead.id ?? "",
      name: [lead.firstName, lead.lastName].filter(Boolean).join(" ").trim() || "(unnamed)",
      segment: classifyLead(lead),
      status: lead.status ?? "",
      profileUrl: profileUrlOf(lead.description),
      emailAddress: lead.emailAddress ?? null,
      touchCount: allTouches.length,
      lastTouchAt: allTouches[0]?.at ?? null,
      kinds,
      touches,
    });
  }
  // Most-recently-touched first; untouched leads after, alphabetical-ish stable.
  return out.sort((a, b) => {
    if (a.lastTouchAt && b.lastTouchAt) return b.lastTouchAt.localeCompare(a.lastTouchAt);
    if (a.lastTouchAt) return -1;
    if (b.lastTouchAt) return 1;
    return a.name.localeCompare(b.name);
  });
}
