import { NextRequest } from "next/server";
import { requireAdmin } from "@/lib/api-auth";
import { NextResponse } from "next/server";
import { isConfiguredAsync } from "@/lib/integrations";
import { listAllContacts } from "@/lib/espocrm";
import { isTestLead } from "@/lib/test-leads";
import { mapIntegrationError } from "@/lib/api-errors";

interface EspoContactRecord {
  emailAddress?: string;
  firstName?: string;
  lastName?: string;
}

export async function GET(request: NextRequest) {
  const auth = await requireAdmin(request);
  if (!auth.ok) return auth.response;
  if (!(await isConfiguredAsync("ESPOCRM_API_KEY"))) {
    return NextResponse.json({ error: "EspoCRM not configured." }, { status: 503 });
  }

  try {
    const { searchParams } = new URL(request.url);
    const limit = Math.min(Number(searchParams.get("limit") ?? 20), 100);
    const includeTest = searchParams.get("includeTest") === "1";

    const all = (await listAllContacts()) as EspoContactRecord[];
    // E2E/webhook suites write real EspoCRM contacts — hide them like the
    // Lead Inbox does; ?includeTest=1 opts back in.
    const filtered = includeTest
      ? all
      : all.filter(
          (c) =>
            !isTestLead({
              email: c.emailAddress,
              name: [c.firstName, c.lastName].filter(Boolean).join(" "),
            })
        );
    const contacts = filtered.slice(0, limit);

    return NextResponse.json({
      contacts,
      total: filtered.length,
      testContactsHidden: all.length - filtered.length,
      fetchedAt: new Date().toISOString(),
    });
  } catch (err) {
    const _r = mapIntegrationError(err);
    if (_r) return _r;
    console.error("[EspoCRM] Error listing contacts:", err);
    return NextResponse.json({ error: "Failed to fetch contacts." }, { status: 500 });
  }
}
