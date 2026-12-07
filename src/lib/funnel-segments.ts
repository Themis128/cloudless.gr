/**
 * Funnel audience segmentation — the three-channel strategy from serena
 * memory funnel-strategies-2026-12-07, computed live over EspoCRM leads:
 *
 *   A emailable   — leads with a real routable email (not LinkedIn-sourced)
 *   B connections — LinkedIn Connections.csv export (tier:hot/warm tagged)
 *   C newsletter  — LinkedIn newsletter subscribers (names + profile only)
 *   other         — everything else (organic without email, unmatched)
 *
 * Classification is exclusive with precedence B > C > A: a connection who
 * also carries an export email still belongs to the LinkedIn DM lane — the
 * strategy forbids crossing streams. `emailable_total` is the cross-cutting
 * count of routable mailboxes regardless of segment.
 *
 * "Untouched" = status New — no nurture lane has contacted them yet.
 * "Dead" leads are counted separately so the cards' "nurtured" figure
 * (total − untouched − dead) matches the funnel-stage audit, which
 * excludes Dead leads. Counts are live: any lead joining/leaving
 * EspoCRM reclassifies on the next read.
 */

import { isTestLeadEmail } from "./test-leads";

export interface SegmentLeadRow {
  status?: string | null;
  source?: string | null;
  description?: string | null;
  emailAddress?: string | null;
}

export interface SegmentCounts {
  total: number;
  untouched: number;
  dead: number;
}

export interface FunnelSegments {
  A_emailable: SegmentCounts;
  B_connections: SegmentCounts & { hot: number; warm: number; untaggedTier: number };
  C_newsletter: SegmentCounts;
  other: { total: number };
  emailable_total: number;
  total: number;
}

const CONNECTION_MARK = "LinkedIn connection export";
const NEWSLETTER_MARK = "LinkedIn newsletter subscriber";

export function hasRoutableEmail(email: string | null | undefined): boolean {
  if (!email) return false;
  const lower = email.toLowerCase();
  if (lower.endsWith(".local")) return false;
  return !isTestLeadEmail(email);
}

export function leadTier(description: string | null | undefined): "hot" | "warm" | null {
  const m = /tier:(hot|warm)/.exec(description ?? "");
  return m ? (m[1] as "hot" | "warm") : null;
}

export type SegmentId = "A" | "B" | "C" | "other";

export function classifyLead(lead: SegmentLeadRow): SegmentId {
  const desc = lead.description ?? "";
  if (desc.includes(CONNECTION_MARK)) return "B";
  if (desc.includes(NEWSLETTER_MARK)) return "C";
  if (hasRoutableEmail(lead.emailAddress)) return "A";
  return "other";
}

function isUntouched(status: string | null | undefined): boolean {
  return (status ?? "").toLowerCase() === "new";
}

function isDead(status: string | null | undefined): boolean {
  return (status ?? "").toLowerCase() === "dead";
}

export function classifyFunnelSegments(leads: SegmentLeadRow[]): FunnelSegments {
  const out: FunnelSegments = {
    A_emailable: { total: 0, untouched: 0, dead: 0 },
    B_connections: { total: 0, untouched: 0, dead: 0, hot: 0, warm: 0, untaggedTier: 0 },
    C_newsletter: { total: 0, untouched: 0, dead: 0 },
    other: { total: 0 },
    emailable_total: 0,
    total: leads.length,
  };
  for (const lead of leads) {
    const seg = classifyLead(lead);
    const untouched = isUntouched(lead.status);
    const dead = isDead(lead.status);
    if (seg === "B") {
      out.B_connections.total += 1;
      if (untouched) out.B_connections.untouched += 1;
      if (dead) out.B_connections.dead += 1;
      const tier = leadTier(lead.description);
      if (tier === "hot") out.B_connections.hot += 1;
      else if (tier === "warm") out.B_connections.warm += 1;
      else out.B_connections.untaggedTier += 1;
    } else if (seg === "C") {
      out.C_newsletter.total += 1;
      if (untouched) out.C_newsletter.untouched += 1;
      if (dead) out.C_newsletter.dead += 1;
    } else if (seg === "A") {
      out.A_emailable.total += 1;
      if (untouched) out.A_emailable.untouched += 1;
      if (dead) out.A_emailable.dead += 1;
    } else {
      out.other.total += 1;
    }
    if (hasRoutableEmail(lead.emailAddress)) out.emailable_total += 1;
  }
  return out;
}
