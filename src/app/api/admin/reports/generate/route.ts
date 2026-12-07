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
import { getConfig } from "@/lib/ssm-config";
import { mapIntegrationError } from "@/lib/api-errors";

async function generateInsights(
  data: Record<string, unknown>,
  section: string,
  period: string,
  apiKey: string,
): Promise<string> {
  try {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: "claude-sonnet-4-6",
        max_tokens: 300,
        messages: [
          {
            role: "user",
            content: `Write 2-3 sentence plain English insights for this ${section} data from ${period}: ${JSON.stringify(data)}. Be specific with numbers and professional.`,
          },
        ],
      }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) return "";
    const d = await res.json() as { content?: Array<{ text?: string }> };
    return d.content?.[0]?.text ?? "";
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

  const cfg = await getConfig();
  const anthropicKey =
    cfg.ANTHROPIC_API_KEY || process.env.ANTHROPIC_API_KEY || "";
  const period = `${dateStart} to ${dateEnd}`;

  const sections: ReportSection[] = [];

  // Each section is isolated: a failing or unreachable data source must not
  // 500 the whole generation and wedge the report in "generating" forever
  // (the cleanup cron would otherwise be the only way out).
  async function buildInsights(
    data: Record<string, unknown>,
    section: string,
  ): Promise<string> {
    if (!anthropicKey) return "";
    return generateInsights(data, section, period, anthropicKey);
  }

  const failedSections: string[] = [];

  if (includeSections.includes("pipeline") && (await isEspoCRMConfigured())) {
    try {
      const pipelineData = await getPipelineStats();
      sections.push({
        id: "pipeline",
        title: "Lead Pipeline",
        data: pipelineData as unknown as Record<string, unknown>,
        insights: await buildInsights(
          pipelineData as unknown as Record<string, unknown>,
          "Lead Pipeline",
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
        sections.push({ ...gsc, insights: await buildInsights(gsc.data, "Organic Search (GSC gold)") });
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
        sections.push({ ...stripe, insights: await buildInsights(stripe.data, "Revenue (Stripe gold)") });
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
