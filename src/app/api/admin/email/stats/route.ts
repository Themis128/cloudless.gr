import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/api-auth";
import {
  countLinkedInNewsletterSubscribers,
  isEspoCRMConfigured,
  listNewsletterSubscribers,
} from "@/lib/espocrm";

export async function GET(request: NextRequest) {
  const auth = await requireAdmin(request);
  if (!auth.ok) return auth.response;

  if (!(await isEspoCRMConfigured())) {
    return NextResponse.json({ error: "EspoCRM not configured." }, { status: 503 });
  }

  const [subscribers, linkedinSubscribers] = await Promise.all([
    listNewsletterSubscribers(),
    countLinkedInNewsletterSubscribers(),
  ]);
  return NextResponse.json({
    totalSubscribers: subscribers.length,
    linkedinSubscribers,
    fetchedAt: new Date().toISOString(),
  });
}
