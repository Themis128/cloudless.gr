import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/api-auth";
import { isEspoCRMConfigured, searchContacts, listAllContacts, listAllLeads } from "@/lib/espocrm";
import { isTestLead } from "@/lib/test-leads";

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;

export async function GET(request: NextRequest) {
  const auth = await requireAdmin(request);
  if (!auth.ok) return auth.response;

  if (!(await isEspoCRMConfigured())) {
    return NextResponse.json({ error: "EspoCRM not configured." }, { status: 503 });
  }

  const { searchParams } = new URL(request.url);
  const tab = searchParams.get("tab") ?? "subscribers";
  const limit = Math.min(
    Math.max(1, Number.parseInt(searchParams.get("limit") ?? String(DEFAULT_LIMIT), 10)),
    MAX_LIMIT,
  );

  try {
    if (tab === "subscribers") {
      // Newsletter subscribers: EspoCRM Contacts with leadSource = "Email" —
      // the convention setNewsletterStatus writes and countNewsletterSubscribers /
      // listNewsletterSubscribers read. (This endpoint previously searched the
      // never-written literal "newsletter_signup", so the surface showed 0 forever.)
      const data = await searchContacts("leadSource", "Email");
      // searchContacts nests row fields under `properties` — flatten to the
      // same top-level shape the leads branch returns, or the admin table
      // renders empty/placeholder cells.
      return NextResponse.json({
        contacts: data.results.slice(0, limit).map((c) => ({ id: c.id, ...c.properties })),
        total: data.total,
        fetchedAt: new Date().toISOString(),
      });
    }

    if (tab === "leads") {
      // CRM Leads — the real top-of-funnel audience (700+ rows vs a handful of
      // Contacts). Only leads with a resolved emailAddress are emailable
      // (Lead email is an entity_email_address join — most leads lack one).
      // Test/E2E records are hidden per src/lib/test-leads.ts; the count is
      // exposed so the surface never silently understates.
      const allLeads = (await listAllLeads()) as Array<Record<string, unknown>>;
      // Synthetic routing placeholders (Messenger PSIDs etc.) end in .local —
      // they are not routable mailboxes and must not count as emailable.
      const emailable = allLeads.filter(
        (l) =>
          typeof l.emailAddress === "string" &&
          l.emailAddress.length > 0 &&
          !l.emailAddress.toLowerCase().endsWith(".local"),
      );
      const visible = emailable.filter(
        (l) =>
          !isTestLead({
            email: l.emailAddress as string,
            name: [l.firstName, l.lastName].filter(Boolean).join(" "),
          }),
      );
      const rows = visible.slice(0, limit).map((l) => ({
        id: l.id,
        emailAddress: l.emailAddress,
        firstName: l.firstName,
        lastName: l.lastName,
        leadSource: l.source,
        createdAt: l.createdAt,
      }));
      return NextResponse.json({
        contacts: rows,
        total: visible.length,
        testLeadsHidden: emailable.length - visible.length,
        fetchedAt: new Date().toISOString(),
      });
    }

    // All contacts (CRM) — paginated full set, sliced to the requested limit.
    const contacts = (await listAllContacts()).slice(0, limit);
    return NextResponse.json({
      contacts,
      total: contacts.length,
      fetchedAt: new Date().toISOString(),
    });
  } catch (err) {
    console.error("[EspoCRM] Error fetching email contacts:", err);
    return NextResponse.json(
      { error: "Failed to fetch contacts" },
      { status: 500 },
    );
  }
}
