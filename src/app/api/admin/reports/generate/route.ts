import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/api-auth";
import { createReport, updateReport, type ReportSection } from "@/lib/reports";
import { isEspoCRMConfigured, getPipelineStats } from "@/lib/espocrm";
import {
  isActiveCampaignConfigured,
  getEmailStats,
} from "@/lib/activecampaign";
import {
  buildGoldGscReportSection,
  buildGoldStripeReportSection,
} from "@/lib/report-gold-sections";
import { generateAdminAiText } from "@/lib/admin-ai";
import { mapIntegrationError } from "@/lib/api-errors";

// Shared AI budget for the whole request: the Pi proxy 502s at ~30s, so all
// section insights share one deadline with headroom for report persistence.
// Each call gets only the remaining budget — once it expires, later sections
// skip AI entirely instead of hanging the request past the proxy deadline.
const AI_BUDGET_MS = 20_000;

async function generateInsights(
  data: Record<string, unknown>,
  section: string,
  scope: string,
  deadline: number,
): Promise<string> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) return "";
  try {
    const { text } = await Promise.race([
      generateAdminAiText(
        `Write 2-3 sentence plain English insights for this ${section} data (${scope}): ${JSON.stringify(data)}. Be specific with numbers and professional.`,
        { maxTokens: 300 }
      ),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("ai-budget-exceeded")), remaining)
      ),
    ]);
    return text;
  } catch {
    return "";
  }
}

export async function POST(request: NextRequest) {
  const auth = await requireAdmin(request);
  if (!auth.ok) return auth.response;

  let clientName: string;
  let dateStart: string;
  let dateEnd: string;
  let includeSections: string[];

  try {
    const body = await request.json() as { clientName?: string; dateStart?: string; dateEnd?: string; includeSections?: string[] };
    clientName = body.clientName!;
    dateStart = body.dateStart!;
    dateEnd = body.dateEnd!;
    includeSections = body.includeSections ?? ["pipeline", "email"];
    if (!clientName || !dateStart || !dateEnd)
      throw new Error("clientName, dateStart, dateEnd required");
  } catch (e) {
    const _r = mapIntegrationError(e); if (_r) return _r;
    // Surface only our own validation message; genericise anything else (e.g.
    // a JSON.parse error) so raw exception text is never reflected to clients.
    const isValidation = e instanceof Error && e.message.includes("required");
    return NextResponse.json(
      { error: isValidation ? (e as Error).message : "Invalid input" },
      { status: 400 },
    );
  }

  const report = await createReport({
    clientName,
    dateStart,
    dateEnd,
    includeSections,
  });

  const period = `${dateStart} to ${dateEnd}`;
  const aiDeadline = Date.now() + AI_BUDGET_MS;

  const sections: ReportSection[] = [];

  // Each section is isolated: a failing or unreachable data source must not
  // 500 the whole generation and wedge the report in "generating" forever
  // (the cleanup cron would otherwise be the only way out).
  async function buildInsights(
    data: Record<string, unknown>,
    section: string,
    scope: string,
  ): Promise<string> {
    return generateInsights(data, section, scope, aiDeadline);
  }

  const failedSections: string[] = [];

  if (includeSections.includes("pipeline") && (await isEspoCRMConfigured())) {
    try {
      const pipelineData = await getPipelineStats({ since: dateStart, until: dateEnd });
      sections.push({
        id: "pipeline",
        title: "Lead Pipeline",
        data: pipelineData as unknown as Record<string, unknown>,
        insights: await buildInsights(
          pipelineData as unknown as Record<string, unknown>,
          "Lead Pipeline",
          `opportunities created during ${period}`,
        ),
      });
    } catch (e) {
      console.error("report generation: pipeline section failed", e);
      failedSections.push("pipeline");
    }
  }

  if (
    includeSections.includes("email") &&
    (await isActiveCampaignConfigured())
  ) {
    try {
      const emailData = await getEmailStats();
      sections.push({
        id: "email",
        title: "Email Marketing",
        data: emailData as unknown as Record<string, unknown>,
        insights: await buildInsights(
          emailData as unknown as Record<string, unknown>,
          "Email Marketing",
          `current all-time totals, not scoped to the report period ${period}`,
        ),
      });
    } catch (e) {
      console.error("report generation: email section failed", e);
      failedSections.push("email");
    }
  }

  if (includeSections.includes("gsc")) {
    try {
      const gsc = await buildGoldGscReportSection(dateStart, dateEnd);
      if (gsc) {
        sections.push({ ...gsc, insights: await buildInsights(gsc.data, "Organic Search (GSC gold)", `period ${period}`) });
      }
    } catch (e) {
      console.error("report generation: gsc section failed", e);
      failedSections.push("gsc");
    }
  }

  if (includeSections.includes("stripe")) {
    try {
      const stripe = await buildGoldStripeReportSection(dateStart, dateEnd);
      if (stripe) {
        sections.push({ ...stripe, insights: await buildInsights(stripe.data, "Revenue (Stripe gold)", `period ${period}`) });
      }
    } catch (e) {
      console.error("report generation: stripe section failed", e);
      failedSections.push("stripe");
    }
  }

  // A report whose requested sections all failed is not "ready" — and even
  // partial failures are recorded on the report so the surface can say so.
  const status = sections.length === 0 && failedSections.length > 0 ? "error" : "ready";
  const updated = await updateReport(report.id, {
    sections,
    status,
    ...(failedSections.length > 0 ? { failedSections } : {}),
  });
  return NextResponse.json({ report: updated }, { status: 201 });
}
