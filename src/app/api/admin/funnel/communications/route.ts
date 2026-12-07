import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/api-auth";
import { isEspoCRMConfigured, listAllLeads, listAllLeadNotes } from "@/lib/espocrm";
import {
  buildLeadCommunications,
  type CommLeadRow,
  type LeadNoteRow,
} from "@/lib/funnel-communications";

export const dynamic = "force-dynamic";

/**
 * GET /api/admin/funnel/communications
 * Per-lead communication log — when and what kind of communication each
 * funnel lead has received, joined live from EspoCRM Lead notes.
 * ?segment=A|B|C|other filters; ?untouched=1 lists only never-touched leads.
 * ?limit= (1..1000, default 200) + ?offset= page the result set.
 */
export async function GET(request: NextRequest) {
  const auth = await requireAdmin(request);
  if (!auth.ok) return auth.response;

  if (!(await isEspoCRMConfigured())) {
    return NextResponse.json({ error: "EspoCRM not configured." }, { status: 503 });
  }

  const { searchParams } = new URL(request.url);
  const segment = searchParams.get("segment");
  const untouchedOnly = searchParams.get("untouched") === "1";
  // NaN-safe paging: a non-numeric ?limit falls back to the default
  // rather than clamping to NaN -> slice(0, NaN) -> empty list.
  const parsedLimit = Number.parseInt(searchParams.get("limit") ?? "", 10);
  const limit = Number.isNaN(parsedLimit)
    ? 200
    : Math.min(Math.max(1, parsedLimit), 1000);
  const parsedOffset = Number.parseInt(searchParams.get("offset") ?? "", 10);
  const offset = Number.isNaN(parsedOffset) ? 0 : Math.max(0, parsedOffset);

  try {
    const [leads, notes] = await Promise.all([listAllLeads(), listAllLeadNotes()]);
    let comms = buildLeadCommunications(leads as CommLeadRow[], notes as LeadNoteRow[]);
    if (segment) comms = comms.filter((c) => c.segment === segment);
    if (untouchedOnly) comms = comms.filter((c) => c.touchCount === 0);
    const total = comms.length;
    return NextResponse.json({
      leads: comms.slice(offset, offset + limit),
      total,
      scope:
        "CRM-logged touches: LinkedIn nurture lanes, email campaign/nurture sends " +
        "(since cu130-slim#3181), and manual notes. Email sends pre-dating the " +
        "write-back are not shown — no backfill exists.",
      fetchedAt: new Date().toISOString(),
    });
  } catch (err) {
    console.error("[funnel-communications] fetch failed:", err);
    return NextResponse.json({ error: "Failed to fetch communications" }, { status: 500 });
  }
}
