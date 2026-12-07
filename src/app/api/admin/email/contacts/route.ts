import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/api-auth";
import { isEspoCRMConfigured, searchContacts, listAllContacts } from "@/lib/espocrm";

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
      return NextResponse.json({
        contacts: data.results.slice(0, limit),
        total: data.total,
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
