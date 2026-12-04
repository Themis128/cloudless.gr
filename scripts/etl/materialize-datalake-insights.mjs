/**
 * Materialize LLM insights from gold aggregates → R2 JSON.
 *
 * Reads lake/snapshots/admin-datalake.json (prefer) and writes:
 *   lake/snapshots/insights/{domain}.json
 *   lake/snapshots/insights/insights-index.json
 *   lake/snapshots/insights/orchestration.json
 *
 * Never calls live Stripe/GSC/Espo/ads — lake gold only.
 * Workers AI primary, Gemini fallback (same as src/lib/admin-ai.ts).
 */
import { r2Put, r2Get } from "./_r2-config.mjs";

const GOLD_KEY = "lake/snapshots/admin-datalake.json";
const INSIGHTS_PREFIX = "lake/snapshots/insights";
const CONTENT_TYPE_JSON = "application/json";

const DOMAINS = [
  { domain: "seo", sections: ["top_keywords", "gsc_query_pages", "gsc_countries", "gsc_devices", "freshness"] },
  { domain: "revenue", sections: ["stripe_revenue", "stripe_revenue_daily", "acquisition_funnel", "attribution"] },
  { domain: "crm_funnel", sections: ["espocrm_funnel", "espocrm_email", "social_leads"] },
  { domain: "ads", sections: ["linkedin_ads", "linkedin_ads_daily", "linkedin_ads_audience", "ads_funnel"] },
  {
    domain: "social",
    sections: [
      "social_engagement",
      "social_monetization",
      "social_outliers",
      "social_recommendations",
      "telegram_funnel",
      "social_leads",
    ],
  },
  { domain: "ops_errors", sections: ["top_errors"] },
  { domain: "ux", sections: ["ux_friction", "ux_decisions"] },
  {
    domain: "executive",
    sections: [
      "stripe_revenue",
      "stripe_revenue_daily",
      "top_keywords",
      "espocrm_funnel",
      "espocrm_email",
      "social_leads",
      "linkedin_ads",
      "linkedin_ads_daily",
      "ads_funnel",
      "top_errors",
      "acquisition_funnel",
      "attribution",
    ],
  },
  { domain: "orchestration", sections: ["stripe_revenue", "acquisition_funnel", "attribution"] },
];

const WORKERS_MODEL = process.env.WORKERS_AI_CHAT_MODEL || "@cf/meta/llama-3.1-8b-instruct-fast";

const DOMAIN_HINTS = {
	seo: "This domain is ORGANIC Google Search Console data (search queries, clicks, impressions, CTR, average position) — it is NOT paid advertising. Recommend SEO/content actions only (title and meta optimization, content targeting, CTR improvement, position gains); never mention ad spend, ad sets, bids, budgets, or ad creative.",
	ads: "This domain is paid LinkedIn advertising — ad-set/creative/budget advice is appropriate here.",
};

// Paid-ad terminology that must never leak into organic-domain advice.
// Prompt hints are soft; this is the hard filter.
const PAID_AD_ADVICE_RE =
	/\b(ad[ -]?sets?|ad[ -]?creative|ad[ -]?spend|paid[ -]?(ads?|search|campaigns?)|cost per click|cpc|roas|bids?|bidding|(ad|campaign)[ -]?budgets?|google ads|meta ads|linkedin ads)\b/i;

/**
 * Deterministic post-generation guard for organic domains: drop bullets that
 * drift into paid-ad territory and replace a contaminated summary outright.
 */
function sanitizeInsightForDomain(domain, summary, bullets) {
	if (domain !== "seo") return { summary, bullets };
	return {
		summary: PAID_AD_ADVICE_RE.test(summary)
			? "Organic search performance from lake gold — see the cited metrics for the numbers."
			: summary,
		bullets: (bullets ?? []).filter((b) => !PAID_AD_ADVICE_RE.test(b)),
	};
}

async function loadGold() {
  try {
    const buf = await r2Get(GOLD_KEY);
    return JSON.parse(buf.toString("utf8"));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[insights] gold missing: ${message.slice(0, 200)}`);
    return null;
  }
}

const SECTION_TOTAL_SPECS = {
  linkedin_ads: {
    total_spend_eur: ["spend_eur", "spend", "cost"],
    total_impressions: ["impressions"],
    total_clicks: ["clicks"],
    total_leads: ["leads"],
    total_conversions: ["conversions"],
  },
  linkedin_ads_daily: {
    total_spend_eur: ["spend_eur", "spend", "cost"],
    total_impressions: ["impressions"],
    total_clicks: ["clicks"],
    total_leads: ["leads"],
    total_conversions: ["conversions"],
  },
  espocrm_funnel: {
    total_leads: ["lead_count"],
    total_leads_with_email: ["leads_with_email"],
    total_contacts: ["contact_count"],
    total_opportunities: ["opportunity_count"],
    total_open_opportunities: ["open_opportunities"],
    total_open_pipeline_value_eur: ["open_pipeline_value"],
    total_closed_won_deals: ["closed_won_deals"],
    total_closed_won_revenue_eur: ["closed_won_revenue"],
  },
  stripe_revenue_daily: {
    total_paid_orders: ["paid_orders"],
    total_revenue_eur: ["revenue_eur"],
  },
};

const sumMetric = (rows, aliases) =>
  rows.reduce((acc, row) => {
    for (const key of aliases) {
      const n = Number(row?.[key]);
      if (Number.isFinite(n)) return acc + n;
    }
    return acc;
  }, 0);

function sectionTotals(section, rows) {
  const spec = SECTION_TOTAL_SPECS[section];
  if (!spec || !Array.isArray(rows) || rows.length === 0) return undefined;
  const totals = Object.fromEntries(
    Object.entries(spec).map(([outKey, aliases]) => [outKey, roundMetric(sumMetric(rows, aliases))])
  );
  if (section === "linkedin_ads_daily" || section === "stripe_revenue_daily") {
    const cutoffMs = Date.now() - 30 * 86_400_000;
    const rows30d = rows.filter((row) => {
      const day = String(row?.day ?? "").slice(0, 10);
      const t = Date.parse(`${day}T00:00:00Z`);
      return Number.isFinite(t) && t >= cutoffMs;
    });
    for (const [outKey, aliases] of Object.entries(spec)) {
      totals[outKey.replace(/^total_/, "total_30d_")] = roundMetric(sumMetric(rows30d, aliases));
    }
  }
  return totals;
}

function sectionPack(gold, sectionNames) {
  const byName = new Map((gold?.sections ?? []).map((s) => [s.section, s]));
  /** @type {Array<Record<string, any>>} */
  const packs = [];
  for (const name of sectionNames) {
    const section = byName.get(name);
    if (!section) {
      packs.push({ section: name, error: "missing from gold" });
      continue;
    }
    if (section.error) {
      packs.push({ section: name, error: section.error });
      continue;
    }
    packs.push({
      section: name,
      rowCount: section.rowCount ?? section.rows?.length ?? 0,
      totals: sectionTotals(name, section.rows ?? []),
      // Bound row width as well as count — wide sections (social_engagement
      // rows carry ~25 fields) would otherwise blow the prompt budget and
      // truncate the sections after them. First-12-keys convention: section
      // transforms order their highest-signal fields first.
      rows: (section.rows ?? [])
        .slice(0, 15)
        .map((r) =>
          r && typeof r === "object" && !Array.isArray(r)
            ? Object.fromEntries(Object.entries(r).slice(0, 12))
            : r
        ),
    });
  }
  return packs;
}

// Gold GSC sections store ctr as a fraction (0–1); emit ctrPct (percent)
// instead so the model never sees a bare 0.06060606060606061.
const GSC_CTR_SECTIONS = new Set([
  "top_keywords",
  "top_pages",
  "gsc_countries",
  "gsc_devices",
  "gsc_query_pages",
]);

const roundMetric = (v) => Math.round(v * 10000) / 10000;

function extractMetrics(packs) {
  /** @type {Array<{ key: string; value: unknown }>} */
  const metrics = [];

  for (const pack of packs) {
    if (pack.error) {
      metrics.push({ key: `${pack.section}.error`, value: pack.error });
      continue;
    }
    // Emit explicit section-level totals before row samples. Rows are often
    // campaigns/ad sets/segments, so the first row must never be mistaken
    // for an account-level total.
    if (pack.totals && typeof pack.totals === "object") {
      for (const [outKey, value] of Object.entries(pack.totals)) {
        metrics.push({ key: `${pack.section}.${outKey}`, value });
      }
    }
    // NOTE: pack.rowCount is deliberately NOT emitted here. It is structural
    // metadata ("how many rows this section has"), not a business metric —
    // LLMs read `stripe_revenue.rowCount: 1` as "1 paid order" and produce
    // contradictions. Row counts stay visible on the section packs only.
    const first = pack.rows?.[0];
    if (first && typeof first === "object") {
      for (const [k, v] of Object.entries(first).slice(0, 6)) {
        if (v === null || typeof v === "string") {
          metrics.push({ key: `${pack.section}.${k}`, value: v });
        } else if (typeof v === "number") {
          if (k === "ctr" && GSC_CTR_SECTIONS.has(pack.section)) {
            metrics.push({
              key: `${pack.section}.ctrPct`,
              value: Math.round(v * 10000) / 100,
            });
          } else {
            metrics.push({ key: `${pack.section}.${k}`, value: roundMetric(v) });
          }
        }
      }
    }
  }
  return metrics.slice(0, 80);
}

function workersAiUrl(accountId, model) {
  const gatewayId = process.env.CLOUDFLARE_AI_GATEWAY_ID?.trim();
  if (gatewayId) {
    return `https://gateway.ai.cloudflare.com/v1/${accountId}/${gatewayId}/workers-ai/${model}`;
  }
  return `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${model}`;
}

async function callWorkersAi(prompt) {
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID || process.env.CF_ACCOUNT_ID;
  const token = process.env.CLOUDFLARE_API_TOKEN || process.env.CF_API_TOKEN;
  if (!accountId || !token) return null;

  const res = await fetch(workersAiUrl(accountId, WORKERS_MODEL), {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": CONTENT_TYPE_JSON,
    },
    body: JSON.stringify({
      messages: [
        {
          role: "system",
          content:
            "You are a data analyst for cloudless.gr. Reply with ONLY valid JSON matching the schema. No markdown.",
        },
        { role: "user", content: prompt },
      ],
      max_tokens: 900,
    }),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Workers AI ${res.status}: ${text.slice(0, 200)}`);
  }
  const body = await res.json();
  // Handle both legacy format (result.response) and OpenAI-compatible format
  // (result.choices[0].message.content) returned by -fast model variants.
  // The -fast variant may return result.response as empty/whitespace alongside
  // the populated choices array, so check each field for a non-empty trimmed string.
  const choices = body?.result?.choices ?? [];
  const candidates = [body?.result?.response, choices?.[0]?.message?.content, choices?.[0]?.text];
  const text = candidates.find((c) => typeof c === "string" && c.trim()) ?? "";
  if (!text.trim()) {
    throw new Error("Workers AI empty response");
  }
  return { text, provider: "workers-ai", model: WORKERS_MODEL };
}

async function callGemini(prompt) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) return null;
  const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(key)}`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": CONTENT_TYPE_JSON },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { maxOutputTokens: 900, temperature: 0.3 },
    }),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Gemini ${res.status}: ${text.slice(0, 200)}`);
  }
  const body = await res.json();
  const text = body?.candidates?.[0]?.content?.parts?.map((p) => p.text).join("") ?? "";
  if (!text.trim()) throw new Error("Gemini empty response");
  return { text, provider: "gemini", model: "gemini-2.5-flash" };
}

function parseInsightJson(text) {
  const cleaned = text
    .replace(/<thinking>[\s\S]*?<\/thinking>/gi, "")
    .replace(/```json\s*/gi, "")
    .replace(/```/g, "")
    .trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start < 0 || end < start) throw new Error("No JSON object in model output");
  return JSON.parse(cleaned.slice(start, end + 1));
}

function buildPrompt(domain, packs, metrics) {
  return `Domain: ${domain}
${DOMAIN_HINTS[domain] ? `Domain context: ${DOMAIN_HINTS[domain]}\n` : ""}Produce JSON with keys:
  "summary" (string, 1-3 sentences),
  "bullets" (array of 3-7 actionable insight strings),
  "confidence" ("high"|"medium"|"low")

Use ONLY the metrics below. Do not invent numbers not present.
Rules:
- A row with a "metric" field is a KPI: report its "value"/"amount_eur" —
  never report the NUMBER OF ROWS as a business figure (e.g. 1 metrics row
  does NOT mean 1 order).
- Only entities with status "active" are active; "paused"/"completed" are not.
- "spend_eur"/"cost_eur" is money SPENT on ads — never call it revenue.
- Report amounts in EUR (€), not dollars.
- "ctr" metric values are FRACTIONS (0–1): 0.06 means 6%. Keys ending in
  "_pct" or named "ctrPct" are already percentages — do not multiply those.
- If a section has rowCount 0, say its data is empty — do not claim the
  business figure is zero unless a KPI row says so.
- Keys containing "total_" are explicit section-level totals across all rows;
  prefer them for overall performance. Keys containing "total_30d_" are rolling
  30-day totals computed from day-level rows and align with the admin ROI card.
  Rows can be individual campaigns, ad sets, keywords, or lead-source segments —
  never treat the first row as an account-level total when a total_* key exists.

Metrics:
${JSON.stringify(metrics, null, 2)}

Section packs (truncated):
${JSON.stringify(packs, null, 2).slice(0, 8000)}
`;
}

function deterministicFallback(domain, packs, metrics, goldGeneratedAt, error) {
  const usable = packs.filter((p) => !p.error);
  const summary =
    usable.length === 0
      ? `No gold data available for ${domain} yet. Run silver ETL + materialize-datalake-snapshots.`
      : `${domain} snapshot from lake gold (${usable.length} section(s)). LLM unavailable — deterministic summary.`;
  const bullets = usable.slice(0, 5).map((p) => {
    const n = p.rowCount ?? 0;
    return `${p.section}: ${n} row(s) in gold snapshot.`;
  });
  if (bullets.length === 0) {
    bullets.push("Wait for ETL materialize before regenerating insights.");
  }
  return {
    domain,
    generated_at: new Date().toISOString(),
    model: "none",
    provider: "none",
    inputs_ref: {
      gold_generated_at: goldGeneratedAt ?? null,
      sections: packs.map((p) => p.section),
    },
    summary,
    bullets,
    metrics_cited: metrics.slice(0, 20),
    confidence: "low",
    freshness: goldGeneratedAt ?? null,
    error: error ? String(error).slice(0, 300) : undefined,
  };
}

async function generateInsight(domain, packs, metrics, goldGeneratedAt) {
  const prompt = buildPrompt(domain, packs, metrics);
  /** @type {string | null} */
  let lastError = null;

  for (const caller of [callWorkersAi, callGemini]) {
    try {
      const result = await caller(prompt);
      if (!result) continue;
      const parsed = parseInsightJson(result.text);
      const cleaned = sanitizeInsightForDomain(
        domain,
        String(parsed.summary ?? "").slice(0, 2000) || "No summary produced.",
        Array.isArray(parsed.bullets)
          ? parsed.bullets.map((b) => String(b).slice(0, 500)).slice(0, 10)
          : []
      );
      return {
        domain,
        generated_at: new Date().toISOString(),
        model: result.model,
        provider: result.provider,
        inputs_ref: {
          gold_generated_at: goldGeneratedAt ?? null,
          sections: packs.map((p) => p.section),
        },
        summary: cleaned.summary,
        bullets: cleaned.bullets,
        metrics_cited: metrics.slice(0, 30),
        confidence: ["high", "medium", "low"].includes(parsed.confidence)
          ? parsed.confidence
          : "medium",
        freshness: goldGeneratedAt ?? null,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      lastError = message;
      console.warn(`[insights] ${domain} ${caller.name} failed: ${message.slice(0, 160)}`);
    }
  }

  return deterministicFallback(domain, packs, metrics, goldGeneratedAt, lastError);
}

async function main() {
  console.log("[insights] loading gold snapshot…");
  const gold = await loadGold();
  const goldGeneratedAt = gold?.generated_at ?? null;

  /** @type {Array<{ domain: string; generated_at: string; has_error: boolean; summary_preview: string }>} */
  const indexDomains = [];

  for (const { domain, sections } of DOMAINS) {
    console.log(`[insights] generating ${domain}…`);
    const packs = sectionPack(gold, sections);
    const metrics = extractMetrics(packs);
    const insight = await generateInsight(domain, packs, metrics, goldGeneratedAt);
    const key = `${INSIGHTS_PREFIX}/${domain}.json`;
    await r2Put(key, JSON.stringify(insight, null, 2), { contentType: CONTENT_TYPE_JSON });
    console.log(`  wrote ${key} (provider=${insight.provider})`);
    indexDomains.push({
      domain,
      generated_at: insight.generated_at,
      has_error: Boolean("error" in insight && insight.error),
      summary_preview: String(insight.summary ?? "").slice(0, 160),
    });
    // Pace Gemini free tier (15 RPM) — only needed when Workers AI fails and
    // Gemini fallback is used for consecutive domains.
    if (insight.provider !== "workers-ai") {
      await new Promise((r) => setTimeout(r, 4500));
    }
  }

  const index = {
    generated_at: new Date().toISOString(),
    domains: indexDomains,
  };
  const indexKey = `${INSIGHTS_PREFIX}/insights-index.json`;
  await r2Put(indexKey, JSON.stringify(index, null, 2), { contentType: CONTENT_TYPE_JSON });
  console.log(`[insights] wrote ${indexKey}`);
}

// Export for tests — importing this module must not run main().
export { sectionPack, extractMetrics, buildPrompt, parseInsightJson, sanitizeInsightForDomain, DOMAINS };

const isDirectRun =
  typeof process.argv[1] === "string" &&
  import.meta.url === new URL(`file://${process.argv[1]}`).href;

if (isDirectRun) {
  main().catch((error) => {
    console.error("[insights] fatal:", error);
    process.exit(1);
  });
}
