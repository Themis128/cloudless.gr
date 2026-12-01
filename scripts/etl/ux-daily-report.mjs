/**
 * Daily UX report — Clarity × GA4 → email.
 *
 * Reads lake gold (ux_friction, ux_decisions) + the materialized LLM insights
 * (lake/snapshots/insights/ux.json), renders a "what to improve today" digest,
 * and sends it via the Resend API to REPORT_TO (default tbaltzakis@cloudless.gr).
 *
 * Never calls live GA4/Clarity APIs — lake gold only.
 *
 * Env:
 *   CF_R2_* / CLOUDFLARE_ACCOUNT_ID / ANALYTICS_BUCKET — lake reads (_r2-config)
 *   RESEND_API_KEY        — mail transport (required)
 *   REPORT_TO             — recipient (default tbaltzakis@cloudless.gr)
 *   REPORT_FROM           — sender (default "Cloudless UX <reports@cloudless.gr>")
 */
import { readFile } from "node:fs/promises";
import { r2Get } from "./_r2-config.mjs";

const GOLD_KEY = process.env.GOLD_KEY || "lake/snapshots/admin-datalake.json";
const UX_INSIGHTS_KEY = process.env.UX_INSIGHTS_KEY || "lake/snapshots/insights/ux.json";

const REPORT_TO = process.env.REPORT_TO || "tbaltzakis@cloudless.gr";
const REPORT_FROM = process.env.REPORT_FROM || "Cloudless UX <reports@cloudless.gr>";

const esc = (s) =>
  String(s ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

const pct = (v) => (v === null || v === undefined ? "—" : `${Math.round(v * 100) / 100}%`);

async function getJson(key) {
  try {
    // file: prefix = local fixture (testing / offline render checks)
    const buf = key.startsWith("file:")
      ? await readFile(key.slice(5))
      : await r2Get(key);
    return JSON.parse(buf.toString("utf8"));
  } catch (e) {
    console.warn(`[ux-report] ${key} unavailable: ${String(e).slice(0, 160)}`);
    return null;
  }
}

function section(gold, name) {
  const s = (gold?.sections ?? []).find((x) => x.section === name);
  if (!s || s.error) return null;
  return s.rows?.[0] ?? null;
}

function severityBadge(sev) {
  const color = sev === "high" ? "#dc2626" : sev === "medium" ? "#d97706" : "#2563eb";
  return `<span style="background:${color};color:#fff;border-radius:4px;padding:1px 7px;font-size:11px;text-transform:uppercase">${esc(sev)}</span>`;
}

function table(headers, rows) {
  if (!rows.length) return "<p style=\"color:#64748b\">No data.</p>";
  const th = headers
    .map((h) => `<th style="text-align:left;padding:6px 10px;border-bottom:2px solid #e2e8f0;font-size:12px;color:#475569">${esc(h)}</th>`)
    .join("");
  const trs = rows
    .map(
      (r, i) =>
        `<tr style="background:${i % 2 ? "#f8fafc" : "#fff"}">${r
          .map((c) => `<td style="padding:6px 10px;font-size:13px;border-bottom:1px solid #f1f5f9">${c}</td>`)
          .join("")}</tr>`
    )
    .join("");
  return `<table style="border-collapse:collapse;width:100%"><thead><tr>${th}</tr></thead><tbody>${trs}</tbody></table>`;
}

const rowFriction = (r) =>
  (r?.dead_clicks ?? r?.dead_click_count ?? 0) +
  (r?.rage_clicks ?? r?.rage_click_count ?? 0) +
  (r?.error_clicks ?? r?.error_click_count ?? 0) +
  (r?.quickbacks ?? r?.quickback_click_count ?? 0);

function buildEmail({ friction, decisions, insight, dateStr }) {
  const d = decisions ?? {};
  const f = friction ?? {};
  const decs = (d.decisions ?? []).slice().sort((a, b) => (a.severity === "high" ? -1 : 1) - (b.severity === "high" ? -1 : 1));
  const highCount = decs.filter((x) => x.severity === "high").length;

  const kpis = [
    ["GA4 sessions (7d)", d.sessions_7d_ga4 ?? "—"],
    ["Clarity sessions", f.sessions ?? "—"],
    ["Clarity window", f.window_days ? `${f.window_days}d` : "—"],
    ["Friction events", (f.by_page ?? []).reduce((a, p) => a + rowFriction(p), 0) || (d.page_friction ?? []).reduce((a, p) => a + p.friction_events, 0)],
    ["Open decisions", decs.length],
  ];

  const decisionRows = decs.slice(0, 10).map((x) => [
    severityBadge(x.severity),
    esc(x.evidence),
    esc(x.action),
  ]);

  const channelRows = (d.channel_health ?? [])
    .filter((c) => (c.ga4_sessions ?? 0) > 0 || (c.clarity_sessions ?? 0) > 0)
    .sort((a, b) => (b.ga4_sessions ?? 0) - (a.ga4_sessions ?? 0))
    .slice(0, 8)
    .map((c) => [
      esc(c.channel_group),
      c.ga4_sessions ?? "—",
      pct(c.engagement_rate == null ? null : c.engagement_rate * 100),
      c.clarity_sessions ?? "—",
      c.friction_per_session ?? "—",
      c.avg_scroll_depth !== null && c.avg_scroll_depth !== undefined ? `${c.avg_scroll_depth}%` : "—",
    ]);

  const pageRows = (d.page_friction ?? [])
    .slice(0, 8)
    .map((p) => [
      esc(String(p.url).slice(0, 60)),
      p.sessions,
      p.friction_events,
      `${p.scroll_depth}%`,
      p.script_errors || "—",
    ]);

  const deviceRows = (d.device_experience ?? [])
    .sort((a, b) => b.sessions - a.sessions)
    .map((x) => [esc(x.value), x.sessions, rowFriction(x), x.scroll_depth !== undefined ? `${x.scroll_depth}%` : "—"]);

  const bullets = (insight?.bullets ?? []).map((b) => `<li style="margin:4px 0">${esc(b)}</li>`).join("");

  const html = `<!DOCTYPE html><html><body style="font-family:-apple-system,Segoe UI,Roboto,sans-serif;max-width:720px;margin:0 auto;color:#0f172a">
<h2 style="margin:0 0 4px">cloudless.gr UX daily — ${esc(dateStr)}</h2>
<p style="color:#64748b;font-size:13px;margin:0 0 16px">Microsoft Clarity (behavior/friction) × GA4 (traffic) — what to improve today.</p>

<table style="border-collapse:collapse;width:100%;margin-bottom:18px"><tr>
${kpis
  .map(
    ([k, v]) =>
      `<td style="background:#f1f5f9;border-radius:8px;padding:10px 12px;text-align:center"><div style="font-size:20px;font-weight:700">${esc(v)}</div><div style="font-size:11px;color:#64748b">${esc(k)}</div></td><td style="width:6px"></td>`
  )
  .join("")}
</tr></table>

<h3 style="margin:18px 0 8px">What to improve</h3>
${table(["", "Evidence", "Action"], decisionRows)}

<h3 style="margin:18px 0 8px">Channel health (GA4 × Clarity)</h3>
${table(["Channel", "GA4 sessions", "Engagement", "Clarity sessions", "Friction/session", "Scroll depth"], channelRows)}

<h3 style="margin:18px 0 8px">Pages with friction</h3>
${table(["URL", "Sessions", "Friction", "Scroll", "JS errors"], pageRows)}

<h3 style="margin:18px 0 8px">Devices</h3>
${table(["Device", "Sessions", "Friction", "Scroll depth"], deviceRows)}

${
  insight?.summary
    ? `<h3 style="margin:18px 0 8px">Analyst read <span style="font-size:11px;color:#64748b">(${esc(insight.provider ?? "")} ${esc(insight.model ?? "")}, confidence: ${esc(insight.confidence ?? "")})</span></h3>
<p style="font-size:14px">${esc(insight.summary)}</p>
<ul style="font-size:13px;color:#334155;padding-left:18px">${bullets}</ul>`
    : ""
}

<p style="color:#94a3b8;font-size:12px;margin-top:24px;border-top:1px solid #e2e8f0;padding-top:12px">
Sources: lake gold <code>ux_decisions</code> + <code>ux_friction</code> (Clarity Data Export API, ${esc(f.fetched_date ?? "pending")}) · GA4 Data API · insights ${insight?.generated_at ?? "pending"}.<br>
Watch recordings: <a href="https://clarity.microsoft.com/projects/view/zjkh7uzevc">Clarity dashboard</a> · Lake Explore: cloudless.gr admin → datalake.
</p>
</body></html>`;

  const textLines = [
    `cloudless.gr UX daily — ${dateStr}`,
    ...kpis.map(([k, v]) => `${k}: ${v}`),
    "",
    "WHAT TO IMPROVE:",
    ...decs.slice(0, 10).map((x) => ` [${x.severity.toUpperCase()}] ${x.evidence} -> ${x.action}`),
    "",
    insight?.summary ? `ANALYST: ${insight.summary}` : "",
    ...(insight?.bullets ?? []).map((b) => ` - ${b}`),
  ];
  return {
    subject: `UX daily ${dateStr} — ${decs.length ? `${decs.length} improvements` : "all clear"}${highCount ? ` (${highCount} high)` : ""} · cloudless.gr`,
    html,
    text: textLines.join("\n"),
  };
}

async function sendResend({ subject, html, text }) {
  const key = process.env.RESEND_API_KEY;
  if (!key) throw new Error("RESEND_API_KEY not set");
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from: REPORT_FROM, to: [REPORT_TO], subject, html, text }),
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`Resend ${res.status}: ${body.slice(0, 300)}`);
  return JSON.parse(body);
}

async function main() {
  const [gold, insight] = await Promise.all([getJson(GOLD_KEY), getJson(UX_INSIGHTS_KEY)]);
  const friction = section(gold, "ux_friction");
  const decisions = section(gold, "ux_decisions");
  if (!friction && !decisions) {
    console.warn("[ux-report] no ux sections in gold — sending an empty-state report anyway");
  }
  const dateStr = new Date().toISOString().slice(0, 10);
  const email = buildEmail({ friction, decisions, insight, dateStr });
  const res = await sendResend(email);
  console.log(`[ux-report] sent → ${REPORT_TO} (id ${res.id ?? "?"})`);
}

main().catch((e) => {
  console.error(`[ux-report] FAILED: ${e?.message || e}`);
  process.exit(1);
});
