import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/api-auth";
import { isConfiguredAsync } from "@/lib/integrations";
import { listContacts, listLeads, pingEspoCRM } from "@/lib/espocrm";
import { readPendingClients, PLAN_LABELS } from "@/lib/pending-clients";
import { mapIntegrationError } from "@/lib/api-errors";

/**
 * Unified lead inbox — joins EspoCRM contacts with portal enrollment
 * requests (pending clients) into one email-keyed list, newest first.
 *
 * EspoCRM is the primary source; the route still returns portal leads when
 * EspoCRM is unconfigured (and 503 only when no source is available).
 */

export interface UnifiedLead {
  email: string;
  name: string;
  company?: string;
  sources: string[];
  /** Plan/service interest, when known. */
  interest?: string;
  /** EspoCRM leadSource (for contacts) or lead status (for Lead entities). */
  status?: string;
  /** Portal enrollment status, when present. */
  portalStatus?: string;
  createdAt?: string;
}

// EspoCRM returns flat records — these match the actual API response shapes.
interface EspoCRMContactRecord {
  id: string;
  emailAddress?: string;
  firstName?: string;
  lastName?: string;
  accountName?: string;
  leadSource?: string;
  description?: string;
  createdAt?: string;
}

interface EspoCRMLeadRecord {
  id: string;
  emailAddress?: string;
  firstName?: string;
  lastName?: string;
  accountName?: string;
  source?: string;
  status?: string;
  description?: string;
  createdAt?: string;
}

function extractLeadInterest(description?: string): string | undefined {
  if (!description) return undefined;
  const tier = description.match(/^Tier:\s*(.+)$/m)?.[1]?.trim();
  const campaign = description.match(/^Campaign:\s*(.+)$/m)?.[1]?.trim();
  if (tier && campaign) return `${tier} (${campaign})`;
  return tier ?? campaign;
}

/** upsertContact/toEspoContactPayload append `Service: <slug>` to the description. */
function extractServiceInterest(description?: string): string | undefined {
  const service = description?.match(/^Service:\s*(.+)$/m)?.[1]?.trim();
  return service || undefined;
}

// E2E suites and manual webhook tests write real records into production
// EspoCRM (e2e-survey-*@example.com, e2e-webhook*@cloudless.gr, "Devin E2E …"
// names). They can never be real prospects, so the inbox hides them by
// default; ?includeTest=1 opts back in.
const RESERVED_EMAIL_DOMAINS = new Set([
  "example.com",
  "example.org",
  "example.net",
  "example.edu",
  "localhost",
  "invalid",
  "test",
]);
const RESERVED_TLDS = new Set(["test", "invalid", "localhost", "example"]);

function isTestEmail(email: string): boolean {
  const at = email.lastIndexOf("@");
  if (at < 0) return false;
  const local = email.slice(0, at).toLowerCase();
  const domain = email.slice(at + 1).toLowerCase();
  if (domain === "cloudless.gr" || RESERVED_EMAIL_DOMAINS.has(domain)) return true;
  if (RESERVED_TLDS.has(domain.split(".").pop() ?? "")) return true;
  return /^e2e([-.]|$)/.test(local) || /[+.](e2e|test)([-.]|$)/.test(local);
}

function isTestLead(lead: UnifiedLead): boolean {
  return isTestEmail(lead.email) || /\be2e\b/i.test(lead.name);
}

function mergeLead(map: Map<string, UnifiedLead>, lead: UnifiedLead): void {
  const key = lead.email.toLowerCase();
  const existing = map.get(key);
  if (!existing) {
    map.set(key, lead);
    return;
  }
  existing.sources = [...new Set([...existing.sources, ...lead.sources])];
  existing.name = existing.name || lead.name;
  existing.company = existing.company ?? lead.company;
  existing.interest = existing.interest ?? lead.interest;
  existing.status = existing.status ?? lead.status;
  existing.portalStatus = existing.portalStatus ?? lead.portalStatus;
  // Keep the earliest creation date (first touch).
  if (lead.createdAt && (!existing.createdAt || lead.createdAt < existing.createdAt)) {
    existing.createdAt = lead.createdAt;
  }
}

export async function GET(request: NextRequest) {
  const auth = await requireAdmin(request);
  if (!auth.ok) return auth.response;

  const espocrmConfigured = await isConfiguredAsync("ESPOCRM_API_KEY");

  try {
    const { searchParams } = new URL(request.url);
    const limit = Math.min(Number(searchParams.get("limit") ?? 50), 100);
    const includeTest = searchParams.get("includeTest") === "1";

    const [contactsResult, leadsResult, pendingResult, espoPing] = await Promise.allSettled([
      espocrmConfigured ? listContacts(limit) : Promise.resolve([]),
      espocrmConfigured ? listLeads(limit) : Promise.resolve([]),
      readPendingClients(),
      espocrmConfigured ? pingEspoCRM() : Promise.resolve(false),
    ]);

    const contacts =
      contactsResult.status === "fulfilled" ? (contactsResult.value as EspoCRMContactRecord[]) : [];
    const espoLeads =
      leadsResult.status === "fulfilled" ? (leadsResult.value as EspoCRMLeadRecord[]) : [];
    const pending = pendingResult.status === "fulfilled" ? pendingResult.value : [];

    const warnings: string[] = [];
    if (contactsResult.status === "rejected") warnings.push("EspoCRM contacts unavailable");
    if (leadsResult.status === "rejected") warnings.push("EspoCRM leads unavailable");
    if (pendingResult.status === "rejected") warnings.push("Portal enrollments unavailable");
    if (espocrmConfigured && espoPing.status === "fulfilled" && !espoPing.value) {
      // listContacts/listLeads return [] on failure — the probe is the only
      // way to tell "EspoCRM empty" apart from "EspoCRM down".
      warnings.push("EspoCRM unreachable — contact/lead lists may be empty");
    }
    if (espocrmConfigured && espoPing.status === "rejected") {
      warnings.push("EspoCRM health check failed");
    }

    if (!espocrmConfigured && pending.length === 0) {
      return NextResponse.json(
        { error: "No lead source configured (EspoCRM key missing, no portal leads)." },
        { status: 503 }
      );
    }

    const map = new Map<string, UnifiedLead>();

    // Lead entities first: their funnel status and Tier/Campaign interest are
    // richer than the contact's leadSource / Service: description line, and
    // mergeLead keeps the first non-empty value.
    for (const lead of espoLeads) {
      if (!lead.emailAddress) continue;
      mergeLead(map, {
        email: lead.emailAddress,
        name: [lead.firstName, lead.lastName].filter(Boolean).join(" "),
        company: lead.accountName || undefined,
        sources: ["espocrm-lead"],
        interest: extractLeadInterest(lead.description),
        status: lead.status || undefined,
        createdAt: lead.createdAt || undefined,
      });
    }

    for (const contact of contacts) {
      if (!contact.emailAddress) continue;
      mergeLead(map, {
        email: contact.emailAddress,
        name: [contact.firstName, contact.lastName].filter(Boolean).join(" "),
        company: contact.accountName || undefined,
        sources: ["espocrm"],
        interest: extractServiceInterest(contact.description),
        status: contact.leadSource || undefined,
        createdAt: contact.createdAt || undefined,
      });
    }

    for (const client of pending) {
      mergeLead(map, {
        email: client.email,
        name: client.name ?? "",
        sources: ["portal"],
        interest: client.planLabel ?? PLAN_LABELS[client.plan] ?? client.plan,
        portalStatus: client.status,
        createdAt: client.submittedAt,
      });
    }

    const all = [...map.values()];
    const visible = includeTest ? all : all.filter((lead) => !isTestLead(lead));
    const leads = visible.sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? ""));

    return NextResponse.json({
      leads,
      total: leads.length,
      testLeadsHidden: all.length - visible.length,
      warnings: warnings.length > 0 ? warnings : undefined,
      sources: {
        espocrm: espocrmConfigured,
        espocrm_leads: espocrmConfigured,
        portal: pendingResult.status === "fulfilled",
      },
      fetchedAt: new Date().toISOString(),
    });
  } catch (err) {
    const _r = mapIntegrationError(err);
    if (_r) return _r;
    console.error("[Leads] Error building unified inbox:", err);
    return NextResponse.json({ error: "Failed to fetch leads." }, { status: 500 });
  }
}
