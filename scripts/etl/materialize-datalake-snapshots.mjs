/**
 * Materialize admin datalake dashboard sections from R2 parquet → JSON snapshots.
 * Writes:
 *   - lake/snapshots/admin-datalake.json
 *   - lake/snapshots/gsc-weekly.json (weekly GSC rollups)
 */
import { ParquetReader } from "@dsnp/parquetjs";
import { mkdtempSync, writeFileSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { BUCKET, r2Put, r2Get, r2List } from "./_r2-config.mjs";
import { telegramFunnel } from "./_telegram-funnel.mjs";
import {
	socialEngagement,
	socialOutliers,
	socialRecommendations,
	socialMonetization,
	socialDevapps,
	socialChannelActions,
} from "./_social-sections.mjs";

const SNAPSHOT_KEY = "lake/snapshots/admin-datalake.json";
const GSC_WEEKLY_KEY = "lake/snapshots/gsc-weekly.json";

async function readParquet(key) {
	const buf = await r2Get(key);
	const dir = mkdtempSync(join(tmpdir(), "datalake-snap-"));
	const tmp = join(dir, "data.parquet");
	writeFileSync(tmp, buf);
	try {
		const reader = await ParquetReader.openFile(tmp);
		const cursor = reader.getCursor();
		const rows = [];
		let row;
		while ((row = await cursor.next())) {
			const plain = {};
			for (const [k, v] of Object.entries(row)) {
				plain[k] = typeof v === "bigint" ? Number(v) : v;
			}
			rows.push(plain);
		}
		await reader.close();
		return rows;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

async function safeParquet(key) {
	try {
		return await readParquet(key);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		console.warn(`  skip ${key}: ${message.slice(0, 160)}`);
		return null;
	}
}

async function safeJson(key) {
	try {
		const buf = await r2Get(key);
		return JSON.parse(buf.toString("utf8"));
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		console.warn(`  skip ${key}: ${message.slice(0, 160)}`);
		return null;
	}
}

function sectionOk(section, rows) {
	return { section, rows, rowCount: rows.length, fromCache: false };
}

function surveyFunnel(rows) {
	// Flat survey_responses → per-question answer distribution + audit funnel.
	const byQ = {};
	const auditYes = rows.filter((r) =>
		/(?:^y|\byes\b|\btell me\b)/i.test(String((r.answers || {}).audit_interest || ""))
	);
	for (const r of rows) {
		for (const [q, a] of Object.entries(r.answers || {})) {
			const k = `${q}::${String(a).slice(0, 80)}`;
			byQ[k] = (byQ[k] || 0) + 1;
		}
	}
	const dist = Object.entries(byQ).map(([k, n]) => {
		const [question, answer] = k.split("::");
		return { question, answer, count: n };
	});
	return [
		{ metric: "responses_total", value: rows.length },
		{ metric: "audit_interest_yes", value: auditYes.length },
		{ metric: "audit_rate_pct", value: rows.length ? Math.round((auditYes.length / rows.length) * 100) : 0 },
		...dist,
	];
}

// ── D1 hot-overlay sections ────────────────────────────────────────────
// acquisition_funnel + attribution are served live from D1 analytics_events
// (see datalake-r2.ts HOT_D1_SECTIONS). Materialize the same queries into
// gold so the batch insights pipeline and cold-cache fallback see them too.
const AUTH_D1_DATABASE_ID =
	process.env.CLOUDFLARE_D1_DATABASE_ID?.trim() ||
	process.env.AUTH_D1_DATABASE_ID?.trim() ||
	"7ca74513-23c3-412a-b9ca-b0c55835973d";

async function d1Query(sql, params = []) {
	const account =
		process.env.CLOUDFLARE_ACCOUNT_ID?.trim() || process.env.CF_ACCOUNT_ID?.trim();
	const token = process.env.CLOUDFLARE_API_TOKEN?.trim();
	if (!account || !token) return null;
	const url = `https://api.cloudflare.com/client/v4/accounts/${account}/d1/database/${AUTH_D1_DATABASE_ID}/query`;
	const res = await fetch(url, {
		method: "POST",
		headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
		body: JSON.stringify({ sql, params }),
		signal: AbortSignal.timeout(15_000),
	});
	const body = await res.json().catch(() => null);
	if (!res.ok || body?.success === false) {
		const msg =
			body?.errors?.map((e) => e.message).filter(Boolean).join("; ") ||
			res.statusText;
		throw new Error(`d1 query failed (${res.status}): ${msg}`);
	}
	return body?.result?.[0]?.results ?? [];
}

const daysAgoUnix = (days) => Math.floor(Date.now() / 1000) - days * 86400;

// Mirrors acquisitionFromD1 in src/lib/datalake-r2.ts (30-day window).
async function acquisitionFunnelD1() {
	const rows = await d1Query(
		`SELECT date(created_at, 'unixepoch') AS day,
		        COUNT(DISTINCT CASE WHEN event = 'page_view' THEN session_id END) AS sessions,
		        COUNT(DISTINCT CASE WHEN event = 'signup' THEN user_id END) AS signups,
		        COUNT(DISTINCT CASE WHEN event = 'purchase' THEN user_id END) AS purchasers,
		        SUM(CASE WHEN event = 'purchase'
		                 THEN COALESCE(json_extract(properties_json, '$.amount'), 0)
		                 ELSE 0 END) AS revenue
		 FROM analytics_events
		 WHERE created_at >= ?
		 GROUP BY 1
		 ORDER BY 1 DESC`,
		[daysAgoUnix(30)]
	);
	return rows;
}

// Mirrors attributionFromD1 in src/lib/datalake-r2.ts (90-day window).
async function attributionD1() {
	const rows = await d1Query(
		`SELECT COALESCE(source, '(direct)') AS utm_source,
		        COALESCE(medium, '(none)') AS utm_medium,
		        COALESCE(campaign, '(none)') AS utm_campaign,
		        COUNT(DISTINCT CASE WHEN event = 'page_view' THEN session_id END) AS sessions,
		        COUNT(DISTINCT CASE WHEN event = 'signup' THEN user_id END) AS signups,
		        SUM(CASE WHEN event = 'purchase' THEN 1 ELSE 0 END) AS purchases,
		        SUM(CASE WHEN event = 'purchase'
		                 THEN COALESCE(json_extract(properties_json, '$.amount'), 0)
		                 ELSE 0 END) AS revenue
		 FROM analytics_events
		 WHERE created_at >= ?
		 GROUP BY 1, 2, 3
		 HAVING COUNT(*) > 1
		 ORDER BY revenue DESC, sessions DESC
		 LIMIT 25`,
		[daysAgoUnix(90)]
	);
	return rows;
}


function sectionErr(section, error) {
	return { section, error: String(error).slice(0, 300) };
}

function toNumber(value) {
	const n = Number(value);
	return Number.isFinite(n) ? n : 0;
}

function round1(value) {
	return Math.round(value * 10) / 10;
}

function round2(value) {
	return Math.round(value * 100) / 100;
}

function emptyMetrics() {
	return { clicks: 0, impressions: 0, positionWeighted: 0, positionWeight: 0 };
}

function addMetricRow(acc, row) {
	acc.clicks += toNumber(row.clicks);
	acc.impressions += toNumber(row.impressions);
	const impressions = toNumber(row.impressions);
	const position = toNumber(row.position ?? row.avg_position);
	if (impressions > 0 && position > 0) {
		acc.positionWeighted += position * impressions;
		acc.positionWeight += impressions;
	}
}

function metricValues(acc) {
	const impressions = acc.impressions;
	return {
		clicks: acc.clicks,
		impressions,
		ctr: impressions > 0 ? acc.clicks / impressions : 0,
		avg_position:
			acc.positionWeight > 0 ? round1(acc.positionWeighted / acc.positionWeight) : 0,
	};
}

function byPerformance(a, b) {
	return (
		b.clicks - a.clicks ||
		b.impressions - a.impressions ||
		String(a.key ?? a.query ?? "").localeCompare(String(b.key ?? b.query ?? ""))
	);
}

function aggregateRows(rows, keyOf) {
	const byKey = new Map();
	for (const row of rows ?? []) {
		const key = String(keyOf(row) ?? "(unknown)");
		let acc = byKey.get(key);
		if (!acc) {
			acc = { key, ...emptyMetrics() };
			byKey.set(key, acc);
		}
		addMetricRow(acc, row);
	}
	return [...byKey.values()]
		.map((acc) => ({ key: acc.key, ...metricValues(acc) }))
		.sort(byPerformance);
}

function aggregateQueries(rows) {
	return aggregateRows(rows, (r) => r.query).map(({ key, ...rest }) => ({
		query: key,
		...rest,
	}));
}

function aggregatePages(rows) {
	return aggregateRows(rows, (r) => r.page).map(({ key, ...rest }) => ({
		page: key,
		...rest,
	}));
}

function aggregateDimension(rows, field) {
	return aggregateRows(rows, (r) => r[field]).map(({ key, ...rest }) => ({
		[field]: key,
		...rest,
	}));
}

function sumRows(rows) {
	const acc = emptyMetrics();
	for (const row of rows ?? []) addMetricRow(acc, row);
	return metricValues(acc);
}

function topKeywords(rows, limit = 25) {
	return aggregateQueries(rows)
		.slice(0, limit)
		.map((r) => ({
			query: r.query,
			clicks: r.clicks,
			impressions: r.impressions,
			ctr: r.ctr,
			avg_position: r.avg_position,
		}));
}

function keywordStats(rows, limit = 2000) {
	return aggregateQueries(rows).slice(0, limit);
}

function topPages(rows, limit = 25) {
	return aggregatePages(rows)
		.slice(0, limit)
		.map((r) => ({
			page: r.page,
			clicks: r.clicks,
			impressions: r.impressions,
			ctr: r.ctr,
			avg_position: r.avg_position,
		}));
}

function gscQueryPages(rows) {
	return [...(rows ?? [])]
		.map((r) => ({
			query: String(r.query ?? ""),
			page: String(r.page ?? ""),
			clicks: toNumber(r.clicks),
			impressions: toNumber(r.impressions),
			ctr: toNumber(r.impressions) > 0 ? toNumber(r.clicks) / toNumber(r.impressions) : toNumber(r.ctr),
			position: round1(toNumber(r.position)),
		}))
		.sort((a, b) => b.clicks - a.clicks || b.impressions - a.impressions)
		.slice(0, 50);
}

function gscCountries(rows, limit = 100) {
	return aggregateDimension(rows, "country")
		.slice(0, limit)
		.map((r) => ({
			country: r.country,
			clicks: r.clicks,
			impressions: r.impressions,
			ctr: r.ctr,
			avg_position: r.avg_position,
		}));
}

function gscDevices(rows) {
	return aggregateDimension(rows, "device").map((r) => ({
		device: r.device,
		clicks: r.clicks,
		impressions: r.impressions,
		ctr: r.ctr,
		avg_position: r.avg_position,
	}));
}

function dateOnly(value) {
	return String(value ?? "").slice(0, 10);
}

function validDate(value) {
	const date = dateOnly(value);
	return /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : "";
}

function addDaysISO(iso, days) {
	const d = new Date(`${iso}T00:00:00Z`);
	d.setUTCDate(d.getUTCDate() + days);
	return d.toISOString().slice(0, 10);
}

function daysInclusive(start, end) {
	const startMs = Date.parse(`${start}T00:00:00Z`);
	const endMs = Date.parse(`${end}T00:00:00Z`);
	if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) return 0;
	return Math.round((endMs - startMs) / 86_400_000) + 1;
}

function rowsInWindow(rows, start, end, dateField = "date") {
	return (rows ?? []).filter((row) => {
		const date = validDate(row[dateField]);
		return date && date >= start && date <= end;
	});
}

function collapseDailyByDate(rows) {
	return aggregateRows(rows, (r) => r.date)
		.map(({ key, ...rest }) => ({ date: key, ...rest }))
		.sort((a, b) => a.date.localeCompare(b.date));
}

function mobilePctForWindow(deviceRows, start, end) {
	const rows = aggregateDimension(rowsInWindow(deviceRows, start, end), "device");
	const totalClicks = rows.reduce((a, r) => a + r.clicks, 0);
	const mobileClicks = rows
		.filter((r) => String(r.device).toUpperCase() === "MOBILE")
		.reduce((a, r) => a + r.clicks, 0);
	return totalClicks > 0 ? round1((100 * mobileClicks) / totalClicks) : 0;
}

function topCountryForWindow(countryRows, start, end) {
	const rows = aggregateDimension(rowsInWindow(countryRows, start, end), "country");
	return String(rows[0]?.country ?? "");
}

function queryWindowStats(queryRows, start, end) {
	const rows = aggregateQueries(rowsInWindow(queryRows, start, end));
	return {
		rows,
		keywords: rows.length,
		ctrOpportunities: rows.filter((r) => r.impressions >= 20 && r.ctr < 0.02).length,
		topKeywords: rows.slice(0, 5).map((r) => ({ q: r.query, clicks: r.clicks, ctr: r.ctr })),
	};
}

function gscDailyReports(dailyRows, queryDailyRows, countryDailyRows, deviceDailyRows, maxWeeks = 26) {
	const totalsByDate = collapseDailyByDate(dailyRows);
	if (!totalsByDate.length) return [];
	const dates = totalsByDate.map((r) => r.date);
	const minDate = dates[0];
	const maxDate = dates[dates.length - 1];
	const allCoverageDates = new Set([
		...totalsByDate.map((r) => r.date),
		...(queryDailyRows ?? []).map((r) => validDate(r.date)).filter(Boolean),
		...(countryDailyRows ?? []).map((r) => validDate(r.date)).filter(Boolean),
		...(deviceDailyRows ?? []).map((r) => validDate(r.date)).filter(Boolean),
	]);

	const reports = [];
	for (let end = maxDate; end >= minDate && reports.length < maxWeeks; end = addDaysISO(end, -7)) {
		const start = addDaysISO(end, -6);
		const totals = sumRows(rowsInWindow(totalsByDate, start, end));
		const coveredDays = [...allCoverageDates].filter((d) => d >= start && d <= end).length;
		if (totals.impressions === 0 && totals.clicks === 0 && coveredDays === 0) continue;
		const queryStats = queryWindowStats(queryDailyRows, start, end);
		reports.push({
			id: `${start}_${end}`,
			week: coveredDays >= 7 ? `Week ending ${end}` : `Partial ${coveredDays}d ending ${end}`,
			date: end,
			startDate: start,
			endDate: end,
			windowDays: 7,
			coveredDays,
			partial: coveredDays < 7,
			grain: "week",
			dataState: "final",
			clicks: totals.clicks,
			impressions: totals.impressions,
			ctrPct: totals.impressions > 0 ? round2((100 * totals.clicks) / totals.impressions) : 0,
			avgPosition: totals.avg_position,
			keywords: queryStats.keywords,
			topKeywords: queryStats.topKeywords,
			topCountry: topCountryForWindow(countryDailyRows, start, end),
			mobilePct: mobilePctForWindow(deviceDailyRows, start, end),
			ctrOpportunities: queryStats.ctrOpportunities,
		});
	}
	return reports;
}

function inferWindowFromRows(rows) {
	const starts = (rows ?? []).map((r) => validDate(r.start_date)).filter(Boolean).sort();
	const ends = (rows ?? []).map((r) => validDate(r.end_date)).filter(Boolean).sort();
	return {
		startDate: starts[0] ?? "",
		endDate: ends[ends.length - 1] ?? "",
		windowDays: starts[0] && ends[ends.length - 1] ? daysInclusive(starts[0], ends[ends.length - 1]) : 0,
	};
}

function gscWindowReport(rows, countryRows = [], deviceRows = []) {
	const window = inferWindowFromRows(rows);
	const totals = sumRows(rows);
	const queryStats = (() => {
		const byQuery = aggregateQueries(rows);
		return {
			keywords: byQuery.length,
			ctrOpportunities: byQuery.filter((r) => r.impressions >= 20 && r.ctr < 0.02).length,
			topKeywords: byQuery.slice(0, 5).map((r) => ({ q: r.query, clicks: r.clicks, ctr: r.ctr })),
		};
	})();
	const countryTotals = aggregateDimension(countryRows, "country");
	const deviceTotals = aggregateDimension(deviceRows, "device");
	const deviceClicks = deviceTotals.reduce((a, r) => a + r.clicks, 0);
	const mobileClicks = deviceTotals
		.filter((r) => String(r.device).toUpperCase() === "MOBILE")
		.reduce((a, r) => a + r.clicks, 0);
	const windowDays = window.windowDays || 28;
	return {
		id: window.endDate || "current",
		week: windowDays === 7 ? `Week ending ${window.endDate}` : `Window ending ${window.endDate}`,
		date: window.endDate,
		startDate: window.startDate,
		endDate: window.endDate,
		windowDays,
		coveredDays: windowDays,
		partial: false,
		grain: "window",
		dataState: "legacy",
		clicks: totals.clicks,
		impressions: totals.impressions,
		ctrPct: totals.impressions > 0 ? round2((100 * totals.clicks) / totals.impressions) : 0,
		avgPosition: totals.avg_position,
		keywords: queryStats.keywords,
		topKeywords: queryStats.topKeywords,
		topCountry: String(countryTotals[0]?.country ?? ""),
		mobilePct: deviceClicks > 0 ? round1((100 * mobileClicks) / deviceClicks) : 0,
		ctrOpportunities: queryStats.ctrOpportunities,
	};
}

function keywordStatJson(row) {
	return {
		query: row.query,
		clicks: row.clicks,
		impressions: row.impressions,
		ctr: row.impressions > 0 ? round2((100 * row.clicks) / row.impressions) : 0,
		position: row.avg_position,
	};
}

function buildGscWeeklyGold({
	keywords = [],
	countries = [],
	devices = [],
	totals = [],
	daily = [],
	queryDaily = [],
	countryDaily = [],
	deviceDaily = [],
}) {
	const effectiveDaily = daily?.length ? daily : collapseDailyByDate(queryDaily);
	const hasDailyGold = Boolean(
		effectiveDaily.length || queryDaily?.length || countryDaily?.length || deviceDaily?.length
	);
	const totalsWindow = inferWindowFromRows(totals);
	const dailyWindow = (() => {
		const dates = effectiveDaily.map((r) => validDate(r.date)).filter(Boolean).sort();
		const endDate = dates[dates.length - 1] ?? "";
		return {
			startDate: endDate ? addDaysISO(endDate, -27) : "",
			endDate,
			windowDays: 28,
		};
	})();
	const fallbackWindow = inferWindowFromRows(keywords);
	const windowMeta = totalsWindow.endDate
		? {
				startDate: totalsWindow.startDate,
				endDate: totalsWindow.endDate,
				windowDays: totalsWindow.windowDays || 28,
				dataState: String(totals?.[0]?.data_state ?? "final"),
			}
		: dailyWindow.endDate
			? { ...dailyWindow, dataState: "final" }
			: { ...fallbackWindow, dataState: "legacy" };

	const currentQueryRows =
		queryDaily?.length && windowMeta.startDate && windowMeta.endDate
			? aggregateQueries(rowsInWindow(queryDaily, windowMeta.startDate, windowMeta.endDate))
			: aggregateQueries(keywords);
	const stats = keywordStats(currentQueryRows, 2000);

	const reports = hasDailyGold
		? gscDailyReports(effectiveDaily, queryDaily, countryDaily, deviceDaily, 28)
		: [];
	const windowReport = gscWindowReport(keywords, countries, devices);
	const finalReports = reports.length ? reports : keywords.length ? [windowReport] : [];

	const totalsRow = totals?.[0];
	const dailyTotals = (() => {
		if (totalsRow || !effectiveDaily.length || !windowMeta.startDate || !windowMeta.endDate) return null;
		const sum = sumRows(rowsInWindow(effectiveDaily, windowMeta.startDate, windowMeta.endDate));
		return {
			clicks: sum.clicks,
			impressions: sum.impressions,
			ctr: sum.impressions > 0 ? sum.clicks / sum.impressions : sum.ctr,
			avgPosition: round1(sum.avg_position),
		};
	})();
	const snapshotTotals = totalsRow
		? {
				clicks: toNumber(totalsRow.clicks),
				impressions: toNumber(totalsRow.impressions),
				ctr: toNumber(totalsRow.impressions) > 0 ? toNumber(totalsRow.clicks) / toNumber(totalsRow.impressions) : toNumber(totalsRow.ctr),
				avgPosition: round1(toNumber(totalsRow.position)),
			}
		: dailyTotals ?? {
				clicks: windowReport.clicks,
				impressions: windowReport.impressions,
				ctr: windowReport.impressions > 0 ? windowReport.clicks / windowReport.impressions : 0,
				avgPosition: windowReport.avgPosition,
			};

	return {
		generated_at: new Date().toISOString(),
		window: {
			days: windowMeta.windowDays || 28,
			startDate: windowMeta.startDate,
			endDate: windowMeta.endDate,
			dataState: windowMeta.dataState,
			grain: totalsRow || dailyWindow.endDate ? "window" : "legacy",
		},
		snapshot: {
			clicks: snapshotTotals.clicks,
			impressions: snapshotTotals.impressions,
			ctr: snapshotTotals.impressions > 0 ? round2(100 * snapshotTotals.ctr) : 0,
			avgPosition: snapshotTotals.avgPosition,
			organicKeywords: currentQueryRows.length,
		},
		keywords: stats.slice(0, 20).map((row) => ({
			keyword: row.query,
			clicks: row.clicks,
			impressions: row.impressions,
			ctr: row.impressions > 0 ? round2((100 * row.clicks) / row.impressions) : 0,
			position: row.avg_position,
		})),
		keywordStats: stats.map(keywordStatJson),
		reports: finalReports,
	};
}

function topErrors(rows) {
	return rows.toSorted((a, b) => (Number(b.count_14d) || 0) - (Number(a.count_14d) || 0))
		.slice(0, 10)
		.map((r) => ({
			short_id: r.short_id ?? null,
			title: r.title ?? null,
			level: r.level ?? null,
			status: r.status ?? null,
			count_14d: Number(r.count_14d) || 0,
			user_count: Number(r.user_count) || 0,
			last_seen: r.last_seen ?? null,
			permalink: r.permalink ?? null,
		}));
}

function linkedinSummary(rows) {
	return rows.slice(0, 50).map((r) => {
		const out = {};
		for (const [k, v] of Object.entries(r)) out[k] = v ?? null;
		// Parquet rows carry cost_per_click — the dashboard column is `cpc`,
		// and CPA derives from spend/conversions rather than a stored field.
		out.cpc = out.cpc ?? out.cost_per_click ?? null;
		out.cost_per_conversion =
			out.cost_per_conversion ??
			(Number(out.conversions) > 0
				? Number((Number(out.spend) / Number(out.conversions)).toFixed(2))
				: null);
		return out;
	});
}

// Mirrors the admin Lead Inbox test-lead filter
// (src/app/api/admin/leads/route.ts): E2E/webhook suites write real EspoCRM
// contacts, and they must not inflate funnel/email gold metrics or the
// LLM insights generated from them.
const TEST_EMAIL_DOMAINS = new Set([
	"example.com",
	"example.org",
	"example.net",
	"example.edu",
	"localhost",
	"invalid",
	"test",
]);
const TEST_EMAIL_TLDS = new Set(["test", "invalid", "localhost", "example"]);

function isTestEspoContact(c) {
	const name = `${c.first_name ?? ""} ${c.last_name ?? ""}`;
	if (/\be2e\b/i.test(name)) return true;
	const email = String(c.email ?? "").toLowerCase();
	const at = email.lastIndexOf("@");
	if (at < 0) return false;
	const local = email.slice(0, at);
	const domain = email.slice(at + 1);
	if (domain === "cloudless.gr" || TEST_EMAIL_DOMAINS.has(domain)) return true;
	if (TEST_EMAIL_TLDS.has(domain.split(".").pop() ?? "")) return true;
	return /^e2e([-.]|$)/.test(local) || /[+.](e2e|test)([-.]|$)/.test(local);
}

function espocrmFunnel(contacts, opportunities, leads) {
	if (!contacts && !opportunities && !leads) return null;
	const bySource = new Map();
	const rowFor = (lead) => {
		const cur = bySource.get(lead) || {
			lead_source: lead,
			lead_count: 0,
			leads_with_email: 0,
			contact_count: 0,
			opportunity_count: 0,
			open_opportunities: 0,
			open_pipeline_value: 0,
			closed_won_deals: 0,
			closed_won_revenue: 0,
			closed_lost_deals: 0,
		};
		bySource.set(lead, cur);
		return cur;
	};
	for (const l of leads || []) {
		if (String(l.lead_id ?? "") === "__placeholder__") continue;
		if (isTestEspoContact(l)) continue;
		const src = String(l.source ?? "(none)");
		const cur = rowFor(src);
		cur.lead_count += 1;
		if (String(l.email ?? "").includes("@")) cur.leads_with_email += 1;
	}
	for (const c of contacts || []) {
		if (String(c.contact_id ?? "") === "__placeholder__") continue;
		if (isTestEspoContact(c)) continue;
		const lead = String(c.lead_source ?? c.source ?? "(none)");
		rowFor(lead).contact_count += 1;
	}
	for (const o of opportunities || []) {
		if (String(o.opportunity_id ?? "") === "__placeholder__") continue;
		const stage = String(o.stage ?? o.status ?? "");
		const lead = String(o.lead_source ?? "(none)");
		const cur = rowFor(lead);
		const amount = Number(o.amount) || 0;
		cur.opportunity_count += 1;
		if (/closed\s*won/i.test(stage)) {
			cur.closed_won_deals += 1;
			cur.closed_won_revenue += amount;
		} else if (/closed\s*lost/i.test(stage)) {
			cur.closed_lost_deals += 1;
		} else {
			cur.open_opportunities += 1;
			cur.open_pipeline_value += amount;
		}
	}
	return [...bySource.values()]
		.map((r) => ({
			...r,
			open_pipeline_value: Number(r.open_pipeline_value.toFixed(2)),
			closed_won_revenue: Number(r.closed_won_revenue.toFixed(2)),
		}))
		.sort(
			(a, b) =>
				b.open_pipeline_value - a.open_pipeline_value ||
				b.open_opportunities - a.open_opportunities ||
				b.contact_count - a.contact_count ||
				b.lead_count - a.lead_count
		);
}

function espocrmEmail(contacts, campaigns, leads) {
	if (!contacts && !campaigns && !leads) return null;
	const leadRows = (leads || []).filter(
		(l) => String(l.lead_id ?? "") !== "__placeholder__" && !isTestEspoContact(l)
	);
	const contactRows = (contacts || []).filter(
		(c) => String(c.contact_id ?? "") !== "__placeholder__" && !isTestEspoContact(c)
	);
	const campaignRows = (campaigns || []).filter(
		(c) =>
			String(c.campaign_id ?? "") !== "__placeholder__" &&
			/email|newsletter/i.test(String(c.type ?? ""))
	);
	const sent = campaignRows.reduce((a, c) => a + (Number(c.sent_count) || 0), 0);
	const opened = campaignRows.reduce((a, c) => a + (Number(c.opened_count) || 0), 0);
	const clicked = campaignRows.reduce((a, c) => a + (Number(c.clicked_count) || 0), 0);
	return [
		{
			total_leads: leadRows.length,
			leads_with_email: leadRows.filter((l) => String(l.email ?? "").includes("@")).length,
			total_contacts: contactRows.length,
			total_campaigns: campaignRows.length,
			emails_sent: sent,
			emails_opened: opened,
			emails_clicked: clicked,
			avg_open_rate_pct: sent ? Number(((opened / sent) * 100).toFixed(2)) : null,
			avg_click_rate_pct: sent ? Number(((clicked / sent) * 100).toFixed(2)) : null,
		},
	];
}

async function putJson(key, payload) {
	await r2Put(key, Buffer.from(JSON.stringify(payload), "utf8"), {
		contentType: "application/json",
	});
}

function stripeRevenue(rows) {
	const isTest = (r) =>
		/^cs_test_|^in_test_|^sub_test_/i.test(String(r.stripe_id ?? r.transaction_id ?? "")) ||
		/@example\.(com|invalid)$/i.test(String(r.email ?? ""));
	const paid = rows.filter((r) => String(r.status) === "paid" && !isTest(r));
	const totalCents = paid.reduce((acc, r) => acc + (Number(r.amount_cents) || 0), 0);
	const byType = new Map();
	for (const r of paid) {
		const t = String(r.type ?? "unknown");
		const cur = byType.get(t) || { type: t, count: 0, amount_eur: 0 };
		cur.count += 1;
		cur.amount_eur += (Number(r.amount_cents) || 0) / 100;
		byType.set(t, cur);
	}
	return [
		{
			metric: "paid_orders",
			value: paid.length,
			amount_eur: Math.round((totalCents / 100) * 100) / 100,
		},
		...[...byType.values()].map((r) => ({
			metric: `type_${r.type}`,
			value: r.count,
			amount_eur: Math.round(r.amount_eur * 100) / 100,
		})),
	];
}

function stripeRevenueDaily(rows) {
	const isTest = (r) =>
		/^cs_test_|^in_test_|^sub_test_/i.test(String(r.stripe_id ?? r.transaction_id ?? "")) ||
		/@example\.(com|invalid)$/i.test(String(r.email ?? ""));
	const byDay = new Map();
	for (const r of rows) {
		if (String(r.status) !== "paid" || isTest(r)) continue;
		const day = String(r.paid_at ?? r.created_at ?? "").slice(0, 10);
		if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
		const cur = byDay.get(day) || { day, paid_orders: 0, revenue_cents: 0 };
		cur.paid_orders += 1;
		cur.revenue_cents += Number(r.amount_cents) || 0;
		byDay.set(day, cur);
	}
	return [...byDay.values()]
		.map((r) => ({
			day: r.day,
			paid_orders: r.paid_orders,
			revenue_eur: Number((r.revenue_cents / 100).toFixed(2)),
		}))
		.sort((a, b) => b.day.localeCompare(a.day));
}

function n8nOps(workflows, executions) {
	const wf = workflows || [];
	const ex = executions || [];
	const failed = ex.filter((e) => /error|failed|crashed/i.test(String(e.status ?? ""))).length;
	return [
		{ metric: "workflows_total", value: wf.length },
		{ metric: "workflows_active", value: wf.filter((w) => w.active).length },
		{ metric: "executions_sampled", value: ex.length },
		{ metric: "executions_failed", value: failed },
		{
			metric: "failure_rate",
			value: ex.length ? Math.round((failed / ex.length) * 1000) / 1000 : 0,
		},
	];
}

function postizOps(posts, integrations) {
	const p = posts || [];
	const i = integrations || [];
	const published = p.filter((x) => /publish|released|success/i.test(String(x.state ?? ""))).length;
	return [
		{ metric: "posts_sampled", value: p.length },
		{ metric: "posts_published", value: published },
		{ metric: "integrations", value: i.length },
		{ metric: "integrations_disabled", value: i.filter((x) => x.disabled).length },
	];
}

// ── SocialAuto sections ───────────────────────────────────────────────────
// Silver JSON written by SocialAuto's datalake_export Celery task into
// lake/socialauto-*; insights come from its deterministic insights engine.

function socialautoOps(accounts, posts) {
	const a = accounts || [];
	const p = posts || [];
	const published = p.filter(
		(x) => x.status === "published" ||
			(x.targets || []).some((t) => t.status === "published")
	);
	const platforms = new Set(a.map((x) => x.platform));
	return [
		{ metric: "accounts_total", value: a.length },
		{ metric: "accounts_active", value: a.filter((x) => x.status === "active").length },
		{ metric: "accounts_error", value: a.filter((x) => x.status === "error" || x.status === "expired" || x.status === "revoked").length },
		{ metric: "platforms_connected", value: platforms.size },
		{ metric: "posts_total", value: p.length },
		{ metric: "posts_published", value: published.length },
	];
}

/** Pick the team insights file with the most populated platform data. */
function richestInsights(candidates) {
	const valid = (candidates || []).filter((j) => j && j.platforms && !j.error);
	if (!valid.length) return null;
	return valid.sort(
		(a, b) => Object.keys(b.platforms).length - Object.keys(a.platforms).length
	)[0];
}

function socialLeads(leads) {
	if (!leads) return null;
	const bySource = new Map();
	const byInterest = new Map();
	const bySize = new Map();
	for (const l of leads) {
		const bump = (m, key) => {
			const k = key || "(unknown)";
			const cur = m.get(k) || { leads: 0, espocrm_synced: 0 };
			cur.leads += 1;
			if (l.espocrm_synced) cur.espocrm_synced += 1;
			m.set(k, cur);
		};
		bump(bySource, l.platform ? `${l.source}·${l.platform}` : l.source);
		bump(byInterest, l.interest);
		bump(bySize, l.company_size);
	}
	const rows = [];
	for (const [dim, m] of [["source", bySource], ["interest", byInterest], ["company_size", bySize]]) {
		for (const [value, cur] of m) {
			rows.push({ dimension: dim, value, leads: cur.leads, espocrm_synced: cur.espocrm_synced });
		}
	}
	return rows.sort((a, b) => b.leads - a.leads);
}

function socialAttribution(events) {
	if (!events) return null;
	const byUtm = new Map();
	for (const e of events) {
		if (!e.utm_source && !e.utm_campaign) continue;
		const key = `${e.utm_source || "(direct)"}|${e.utm_medium || "(none)"}|${e.utm_campaign || "(none)"}`;
		const cur = byUtm.get(key) || { events: 0, sessions: new Set() };
		cur.events += 1;
		if (e.session_id) cur.sessions.add(e.session_id);
		byUtm.set(key, cur);
	}
	return [...byUtm.entries()]
		.map(([key, cur]) => {
			const [utm_source, utm_medium, utm_campaign] = key.split("|");
			return { utm_source, utm_medium, utm_campaign, events: cur.events, sessions: cur.sessions.size };
		})
		.sort((a, b) => b.events - a.events)
		.slice(0, 25);
}

// ── LinkedIn Ads — report ground truth (lake/socialauto-ads/*.json) ────────
// Daily + demographics rows are imported into SocialAuto Postgres from
// Campaign Manager CSV exports (scripts/import_linkedin_reports.py) and
// shipped here by the datalake_export celery task. The API-based
// lake/linkedin-ads/insights.parquet is the fallback when the CSV import
// is absent (OAuth restored 2026-09 — LinkedIn-Version 202605).

function linkedinAdsTruth(daily, snapshots) {
	const sets = new Map();
	for (const r of daily || []) {
		if (r.report_type !== "campaign_performance") continue;
		const key = r.ad_set_id || r.ad_set_name || "(unknown)";
		const cur = sets.get(key) || {
			ad_set_id: r.ad_set_id, ad_set_name: r.ad_set_name,
			campaign_name: r.campaign_name, status: r.status,
			days: 0, spend_eur: 0, impressions: 0, clicks: 0,
			engagements: 0, leads: 0, conversions: 0,
			clicks_to_landing_page: 0, clicks_to_linkedin_page: 0,
			budget_eur: 0, first_day: r.day, last_day: r.day,
		};
		cur.days += 1;
		cur.spend_eur += Number(r.spend_eur) || 0;
		cur.impressions += Number(r.impressions) || 0;
		cur.clicks += Number(r.clicks) || 0;
		cur.engagements += Number(r.engagements) || 0;
		cur.leads += Number(r.leads) || 0;
		cur.conversions += Number(r.conversions) || 0;
		cur.clicks_to_landing_page += Number(r.clicks_to_landing_page) || 0;
		cur.clicks_to_linkedin_page += Number(r.clicks_to_linkedin_page) || 0;
		cur.budget_eur = Math.max(cur.budget_eur, Number(r.budget_eur) || 0);
		if (r.day && r.day < cur.first_day) cur.first_day = r.day;
		if (r.day && r.day > cur.last_day) cur.last_day = r.day;
		sets.set(key, cur);
	}
	const rows = [...sets.values()].map((s) => ({
		...s,
		spend_eur: Number(s.spend_eur.toFixed(2)),
		ctr_pct: s.impressions ? Number(((s.clicks / s.impressions) * 100).toFixed(2)) : 0,
		cpc_eur: s.clicks ? Number((s.spend_eur / s.clicks).toFixed(2)) : null,
		cpm_eur: s.impressions ? Number(((s.spend_eur / s.impressions) * 1000).toFixed(2)) : null,
		cost_per_engagement_eur: s.engagements
			? Number((s.spend_eur / s.engagements).toFixed(2))
			: null,
		budget_used_pct: s.budget_eur
			? Number(((s.spend_eur / s.budget_eur) * 100).toFixed(1))
			: null,
		// Dashboard + getRoiFromLake contract — they read ctr/spend/cpc/
		// cost_per_conversion (same shape as the parquet fallback rows).
		// ctr here is a FRACTION (the pct formatter multiplies by 100);
		// ctr_pct above stays percent for the insights/email-digest path.
		ctr: s.impressions ? s.clicks / s.impressions : 0,
		spend: Number(s.spend_eur.toFixed(2)),
		cpc: s.clicks ? Number((s.spend_eur / s.clicks).toFixed(2)) : null,
		cost_per_conversion: s.conversions
			? Number((s.spend_eur / s.conversions).toFixed(2))
			: null,
	}));
	// Latest scraped snapshot adds live status/budget where the report lags.
	const latestSnap = (snapshots || [])[0];
	if (latestSnap) {
		for (const s of rows) {
			if (String(latestSnap.campaign_id) === String(s.ad_set_id)) {
				s.live_status = latestSnap.status;
				if (!s.budget_eur) s.budget_eur = Number(latestSnap.budget_eur) || 0;
			}
		}
	}
	return rows.sort((a, b) => b.spend_eur - a.spend_eur);
}

function linkedinAdsDailyTruth(daily, apiRows) {
	const dailyCampaignRows = (daily || []).filter((r) => r.report_type === "campaign_performance");
	const source = dailyCampaignRows.length ? dailyCampaignRows : apiRows || [];
	const rows = [];
	for (const r of source) {
		const day = String(r.day ?? "").slice(0, 10);
		if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
		const spend = Number(r.spend_eur ?? r.spend ?? r.cost) || 0;
		const impressions = Number(r.impressions) || 0;
		const clicks = Number(r.clicks) || 0;
		rows.push({
			day,
			ad_set_id: r.ad_set_id ?? r.campaign_id ?? null,
			ad_set_name: r.ad_set_name ?? r.campaign_name ?? null,
			campaign_name: r.campaign_name ?? r.ad_set_name ?? null,
			spend_eur: Number(spend.toFixed(2)),
			spend: Number(spend.toFixed(2)),
			impressions,
			clicks,
			engagements: Number(r.engagements) || 0,
			leads: Number(r.leads ?? r.conversions) || 0,
			conversions: Number(r.conversions) || 0,
			ctr: impressions ? clicks / impressions : 0,
		});
	}
	return rows.sort((a, b) => b.day.localeCompare(a.day) || b.spend_eur - a.spend_eur);
}

// lake/linkedin-ads/demographics.parquet (Marketing API r_ads_reporting
// MEMBER_* pivots) → the same shape the CM-CSV demographics.json rows carry.
// Fallback source for linkedin_ads_audience when the CSV import is absent.
function apiDemoToSegments(rows) {
	if (!rows?.length) return null;
	const totals = new Map();
	for (const r of rows) {
		const t = r.pivot || "(unknown)";
		totals.set(t, (totals.get(t) || 0) + (Number(r.clicks) || 0));
	}
	return rows.map((r) => {
		const clicks = Number(r.clicks) || 0;
		const impressions = Number(r.impressions) || 0;
		const totalClicks = totals.get(r.pivot) || 0;
		return {
			segment_type: String(r.pivot || "").replace(/^MEMBER_/, "").toLowerCase(),
			segment_value: r.pivot_label || r.pivot_value,
			impressions,
			clicks,
			ctr: impressions ? Number(((clicks / impressions) * 100).toFixed(2)) : 0,
			pct_clicks: totalClicks ? Number(((clicks / totalClicks) * 100).toFixed(1)) : 0,
			conversions: r.conversions || 0,
		};
	});
}

function linkedinAdsAudience(demographics) {
	if (!demographics) return null;
	const byType = new Map();
	for (const r of demographics) {
		const t = r.segment_type || "(unknown)";
		if (!byType.has(t)) byType.set(t, []);
		byType.get(t).push(r);
	}
	const rows = [];
	for (const [type, segs] of byType) {
		const ranked = segs.toSorted((a, b) => (b.clicks || 0) - (a.clicks || 0) || (b.impressions || 0) - (a.impressions || 0))
			.slice(0, 8);
		for (const s of ranked) {
			rows.push({
				segment_type: type,
				segment_value: s.segment_value,
				impressions: s.impressions,
				clicks: s.clicks,
				ctr_pct: s.ctr,
				pct_of_clicks: s.pct_clicks,
				conversions: s.conversions,
			});
		}
	}
	return rows;
}

/** Join paid ground truth with owned-site events → real funnel + cost. */
function adsFunnel(daily, webEvents, leads) {
	if (!daily) return null;
	const spend = { spend_eur: 0, impressions: 0, clicks: 0, engagements: 0,
		leads: 0, conversions: 0, clicks_to_landing_page: 0 };
	for (const r of daily) {
		if (r.report_type !== "campaign_performance") continue;
		spend.spend_eur += Number(r.spend_eur) || 0;
		spend.impressions += Number(r.impressions) || 0;
		spend.clicks += Number(r.clicks) || 0;
		spend.engagements += Number(r.engagements) || 0;
		spend.leads += Number(r.leads) || 0;
		spend.conversions += Number(r.conversions) || 0;
		spend.clicks_to_landing_page += Number(r.clicks_to_landing_page) || 0;
	}

	// Site-side truth: events attributed to LinkedIn via UTM or referrer.
	const liEvents = (webEvents || []).filter((e) =>
		/linkedin/i.test(e.referrer || "") || /linkedin/i.test(e.utm_source || ""));
	const liSessions = new Set(liEvents.map((e) => e.session_id).filter(Boolean));
	const liConversions = liEvents.filter((e) =>
		/contact|lead|signup|checkout|submit/i.test(e.event_name || "")).length;
	const paidLeads = (leads || []).filter((l) =>
		/linkedin|paid|ad/i.test(`${l.source} ${l.platform}`)).length;

	return [
		{ stage: "impressions", count: spend.impressions,
			cost_eur: spend.impressions ? spend.spend_eur / (spend.impressions / 1000) : null,
			note: "CPM basis" },
		{ stage: "clicks", count: spend.clicks,
			cost_eur: spend.clicks ? spend.spend_eur / spend.clicks : null, note: "CPC" },
		{ stage: "clicks_to_landing_page", count: spend.clicks_to_landing_page,
			cost_eur: spend.clicks_to_landing_page
				? spend.spend_eur / spend.clicks_to_landing_page : null,
			note: "LinkedIn-attributed site clicks" },
		{ stage: "site_events_linkedin_attr", count: liEvents.length,
			cost_eur: liEvents.length ? spend.spend_eur / liEvents.length : null,
			note: "datalake web events w/ linkedin referrer or utm" },
		{ stage: "site_sessions_linkedin_attr", count: liSessions.size,
			cost_eur: liSessions.size ? spend.spend_eur / liSessions.size : null,
			note: "unique sessions" },
		{ stage: "conversions_site", count: liConversions,
			cost_eur: liConversions ? spend.spend_eur / liConversions : null,
			note: "contact/lead/signup events from LI traffic" },
		{ stage: "leads", count: spend.leads + paidLeads,
			cost_eur: (spend.leads + paidLeads) ? spend.spend_eur / (spend.leads + paidLeads) : null,
			note: "LI lead forms + SocialAuto leads" },
		{ stage: "spend_total_eur", count: Number(spend.spend_eur.toFixed(2)),
			cost_eur: null, note: "all report types" },
	].map((r) => ({
		...r,
		cost_eur: r.cost_eur === null ? null : Number(r.cost_eur.toFixed(2)),
	}));
}

function appflowyActivity(workspaces, users) {
	const w = workspaces || [];
	const u = users || [];
	const members = w.reduce((acc, row) => acc + (Number(row.member_count) || 0), 0);
	return [
		{ metric: "workspaces", value: w.length },
		{ metric: "users", value: u.length },
		{ metric: "member_seats", value: members },
	];
}

function rfmChurn(rfmRows, churnRows) {
	const churnByEmail = new Map();
	for (const row of churnRows || []) {
		const email = String(row.email ?? "")
			.toLowerCase()
			.trim();
		if (!email) continue;
		churnByEmail.set(email, row);
	}

	const seen = new Set();
	const out = [];
	for (const row of rfmRows || []) {
		const email = String(row.email ?? "")
			.toLowerCase()
			.trim();
		if (!email) continue;
		seen.add(email);
		const churn = churnByEmail.get(email);
		out.push({
			email,
			recency_days: Number(row.recency_days) || 0,
			frequency: Number(row.frequency) || 0,
			monetary: Number(row.monetary) || 0,
			rfm_score: Number(row.rfm_score) || 0,
			last_purchase_at: String(row.last_purchase_at ?? ""),
			churn_score: churn ? Number(churn.churn_score) || 0 : null,
			risk_band: churn ? String(churn.risk_band ?? "") : "",
		});
	}

	for (const [email, churn] of churnByEmail) {
		if (seen.has(email)) continue;
		out.push({
			email,
			recency_days: Number(churn.recency_days) || 0,
			frequency: null,
			monetary: null,
			rfm_score: null,
			last_purchase_at: "",
			churn_score: Number(churn.churn_score) || 0,
			risk_band: String(churn.risk_band ?? ""),
		});
	}

	return out.sort((a, b) => (Number(b.monetary) || 0) - (Number(a.monetary) || 0));
}

// ── Clarity UX sections ─────────────────────────────────────────────
// lake/clarity-insights/insights.parquet rows: one per
// (fetched_date, dimension, dimension_value) over a rolling 72h window,
// with sessions/users/scroll-depth + the friction metric family.

function clarityDimTable(rows, dimension, limit = 15) {
	const dim = rows.filter((r) => r.dimension === dimension);
	dim.sort((a, b) => (b.total_session_count || 0) - (a.total_session_count || 0));
	return dim.slice(0, limit).map((r) => ({
		value: r.dimension_value,
		sessions: r.total_session_count,
		users: r.distinct_user_count,
		scroll_depth: Math.round((r.scroll_depth || 0) * 10) / 10,
		dead_clicks: r.dead_click_count,
		rage_clicks: r.rage_click_count,
		error_clicks: r.error_click_count,
		excessive_scroll: r.excessive_scroll_count,
		quickbacks: r.quickback_click_count,
		script_errors: r.script_error_count,
	}));
}

function uxFriction(rows) {
	const fetched = rows.map((r) => r.fetched_date).sort().pop() ?? null;
	const sessions = rows
		.filter((r) => r.dimension === "Device")
		.reduce((a, r) => a + (r.total_session_count || 0), 0);
	return {
		fetched_date: fetched,
		window_days: rows[0]?.window_days ?? 3,
		sessions,
		by_device: clarityDimTable(rows, "Device"),
		by_page: clarityDimTable(rows, "URL", 20),
		by_source: clarityDimTable(rows, "Source"),
		by_browser: clarityDimTable(rows, "Browser"),
		by_os: clarityDimTable(rows, "OS"),
		by_country: clarityDimTable(rows, "Country/Region"),
		by_channel: clarityDimTable(rows, "Channel"),
		by_medium: clarityDimTable(rows, "Medium"),
		by_campaign: clarityDimTable(rows, "Campaign"),
	};
}

// GA4 sessionDefaultChannelGroup ↔ Clarity Source — best-effort mapper.
// Clarity sources are referrer domains / "(direct)"-style labels.
const SOURCE_TO_CHANNEL = [
	[/google|bing|duckduckgo|yahoo|baidu|ecosia|yandex/i, "Organic Search"],
	[
		/facebook|instagram|threads|linkedin|l\.linkedin|t\.co|twitter|x\.com|tiktok|bsky|bluesky|reddit|youtube/i,
		"Organic Social",
	],
	[/mail|newsletter|smtp|campaign|klaviyo|activecampaign/i, "Email"],
	[/^direct$|^none$|^\(direct\)$|^unknown$|^$/i, "Direct"],
];

function channelOfSource(src) {
	for (const [re, ch] of SOURCE_TO_CHANNEL) {
		if (re.test(src)) return ch;
	}
	return "Referral";
}

const _frictionOf = (r) =>
	(r?.dead_click_count || 0) +
	(r?.rage_click_count || 0) +
	(r?.error_click_count || 0) +
	(r?.quickback_click_count || 0);

function uxDecisions(clarityRows, ga4Channels, ga4Daily) {
	const decisions = [];
	const friction = (r) => _frictionOf(r);

	// ── Channel join: GA4 sessions/engagement × Clarity-source friction ──
	const srcAgg = new Map();
	for (const r of clarityRows.filter((x) => x.dimension === "Source")) {
		const ch = channelOfSource(String(r.dimension_value || ""));
		const agg = srcAgg.get(ch) || { sessions: 0, friction: 0, scroll: 0, scrollN: 0 };
		agg.sessions += r.total_session_count || 0;
		agg.friction += friction(r);
		if (r.scroll_depth) {
			// Weight by session count — an unweighted mean lets a 2-session
			// source pull the channel average as hard as a 10k-session one.
			agg.scroll += r.scroll_depth * (r.total_session_count || 0);
			agg.scrollN += r.total_session_count || 0;
		}
		srcAgg.set(ch, agg);
	}
	const channel_health = (ga4Channels || []).map((g) => {
		const agg = srcAgg.get(g.channel_group) || { sessions: 0, friction: 0, scroll: 0, scrollN: 0 };
		// null (not 0) when the channel has no Clarity coverage — a real
		// zero-friction channel must read differently from unmeasured ones.
		const frictionPerSession = agg.sessions > 0 ? Math.round((100 * agg.friction) / agg.sessions) / 100 : null;
		return {
			channel_group: g.channel_group,
			ga4_sessions: g.sessions,
			engagement_rate: g.engagement_rate,
			conversions: g.conversions,
			clarity_sessions: agg.sessions,
			clarity_friction_events: agg.friction,
			friction_per_session: frictionPerSession,
			avg_scroll_depth: agg.scrollN ? Math.round((agg.scroll / agg.scrollN) * 10) / 10 : null,
		};
	});

	// ── Page friction: high-signal "fix first" list ──
	const pages = clarityRows
		.filter((r) => r.dimension === "URL")
		.map((r) => ({
			url: r.dimension_value,
			sessions: r.total_session_count || 0,
			friction_events: friction(r),
			scroll_depth: Math.round((r.scroll_depth || 0) * 10) / 10,
			script_errors: r.script_error_count || 0,
			friction_per_session:
				(r.total_session_count || 0) > 0
					? Math.round((100 * friction(r)) / r.total_session_count) / 100
					: 0,
		}))
		.sort((a, b) => b.friction_events - a.friction_events || b.sessions - a.sessions)
		.slice(0, 15);

	// ── Device experience gap ──
	const devices = clarityDimTable(clarityRows, "Device");
	const totalDeviceSessions = devices.reduce((a, d) => a + d.sessions, 0);

	// ── Decision flags ──
	for (const p of pages.filter((x) => x.friction_events > 0)) {
		decisions.push({
			severity: p.friction_per_session >= 1 ? "high" : "medium",
			area: "page_friction",
			evidence: `${p.friction_events} friction events on ${p.url} (${p.sessions} sessions)`,
			action: "Watch the Clarity recording for this URL — dead/rage clicks mark a broken or misleading element.",
		});
	}
	for (const d of devices) {
		const share = totalDeviceSessions > 0 ? d.sessions / totalDeviceSessions : 0;
		if (share >= 0.2 && d.scroll_depth > 0 && d.scroll_depth < 30) {
			decisions.push({
				severity: "medium",
				area: "device_scroll",
				evidence: `${d.value}: ${Math.round(share * 100)}% of sessions but scroll depth ${d.scroll_depth}%`,
				action: "Above-the-fold content on this device class fails to pull — check layout/hero on that viewport.",
			});
		}
	}
	// Sum a single dimension slice — clarityRows carries every dimension
	// (Device/URL/Source/...), so an unfiltered reduce counts each error ~9x.
	const scriptErrors = clarityRows
		.filter((r) => r.dimension === "Device")
		.reduce((a, r) => a + (r.script_error_count || 0), 0);
	if (scriptErrors > 0) {
		decisions.push({
			severity: "high",
			area: "script_errors",
			evidence: `${scriptErrors} script-error events across recorded sessions`,
			action: "Correlate with Sentry issues — client JS errors are degrading sessions.",
		});
	}
	for (const ch of channel_health) {
		if (ch.ga4_sessions >= 10 && ch.friction_per_session >= 0.5) {
			decisions.push({
				severity: "medium",
				area: "channel_fit",
				evidence: `${ch.channel_group}: ${ch.ga4_sessions} GA4 sessions, ${ch.friction_per_session} friction/session`,
				action: "Traffic from this channel lands on an experience that frustrates — check the landing page it hits.",
			});
		}
	}

	const latestDaily = (ga4Daily || []).slice(-7);
	const weekSessions = latestDaily.reduce((a, r) => a + (r.sessions || 0), 0);
	return {
		sessions_7d_ga4: weekSessions,
		channel_health,
		page_friction: pages,
		device_experience: devices,
		decisions,
	};
}

async function buildFreshness(keys) {
	const { r2Head } = await import("./_r2-config.mjs");
	const sources = {};
	for (const key of keys) {
		try {
			const head = await r2Head(key);
			sources[key] = {
				exists: head.exists,
				last_etl_at: head.lastModified,
				size: head.size,
			};
		} catch {
			sources[key] = { exists: false, last_etl_at: null, size: null };
		}
	}
	return sources;
}

async function main() {
	console.log(`Materializing datalake snapshot → R2://${BUCKET}/${SNAPSHOT_KEY}`);
	const sections = [];
	const gsc = await safeParquet("lake/gsc-keywords/keywords.parquet");
	const gscCountry = await safeParquet("lake/gsc-countries/countries.parquet");
	const gscDevice = await safeParquet("lake/gsc-devices/devices.parquet");
	const gscTotals = await safeParquet("lake/gsc-totals/totals.parquet");
	const gscDaily = await safeParquet("lake/gsc-daily/daily.parquet");
	const gscQueryDaily = await safeParquet("lake/gsc-query-daily/query-daily.parquet");
	const gscCountryDaily = await safeParquet("lake/gsc-country-daily/country-daily.parquet");
	const gscDeviceDaily = await safeParquet("lake/gsc-device-daily/device-daily.parquet");
	sections.push(
		gsc ? sectionOk("top_keywords", topKeywords(gsc)) : sectionErr("top_keywords", "missing gsc parquet")
	);
	sections.push(
		gsc ? sectionOk("top_pages", topPages(gsc)) : sectionErr("top_pages", "missing gsc parquet")
	);
	sections.push(
		gsc
			? sectionOk("gsc_query_pages", gscQueryPages(gsc))
			: sectionErr("gsc_query_pages", "missing gsc parquet")
	);
	sections.push(
		gscCountry
			? sectionOk("gsc_countries", gscCountries(gscCountry))
			: sectionErr("gsc_countries", "missing gsc countries parquet")
	);
	sections.push(
		gscDevice
			? sectionOk("gsc_devices", gscDevices(gscDevice))
			: sectionErr("gsc_devices", "missing gsc devices parquet")
	);

	if (gsc) {
		const seoGold = buildGscWeeklyGold({
			keywords: gsc,
			countries: gscCountry ?? [],
			devices: gscDevice ?? [],
			totals: gscTotals ?? [],
			daily: gscDaily ?? [],
			queryDaily: gscQueryDaily ?? [],
			countryDaily: gscCountryDaily ?? [],
			deviceDaily: gscDeviceDaily ?? [],
		});
		await putJson(GSC_WEEKLY_KEY, seoGold);
		console.log(
			`✅ Wrote GSC ${seoGold.window?.days ?? 28}d SEO gold (${seoGold.reports.length} reports, ${seoGold.keywordStats.length} keyword stats) → ${GSC_WEEKLY_KEY}`
		);
	}

	const sentry = await safeParquet("lake/sentry-issues/issues.parquet");
	sections.push(
		sentry ? sectionOk("top_errors", topErrors(sentry)) : sectionErr("top_errors", "missing sentry parquet")
	);
	const saAdDaily = await safeJson("lake/socialauto-ads/daily.json");
	const saAdSnaps = await safeJson("lake/socialauto-ads/snapshots.json");
	const saAdDemo = await safeJson("lake/socialauto-ads/demographics.json");
	const apiAdDemo = await safeParquet("lake/linkedin-ads/demographics.parquet");
	const linkedin = await safeParquet("lake/linkedin-ads/insights.parquet");
	// Prefer report ground truth (socialauto-ads JSON); API parquet is the
	// fallback while LinkedIn Marketing API OAuth is revoked.
	sections.push(
		saAdDaily?.length || saAdSnaps?.length
			? sectionOk("linkedin_ads", linkedinAdsTruth(saAdDaily, saAdSnaps))
			: linkedin
				? sectionOk("linkedin_ads", linkedinSummary(linkedin))
				: sectionErr("linkedin_ads", "missing linkedin ad data")
	);
	const linkedinDaily = saAdDaily?.length
		? linkedinAdsDailyTruth(saAdDaily, null)
		: linkedin
			? linkedinAdsDailyTruth(null, linkedin)
			: null;
	sections.push(
		linkedinDaily
			? sectionOk("linkedin_ads_daily", linkedinDaily)
			: sectionErr("linkedin_ads_daily", "missing linkedin daily ad data")
	);
	const apiDemoRows = saAdDemo ? null : apiDemoToSegments(apiAdDemo);
	sections.push(
		saAdDemo
			? sectionOk("linkedin_ads_audience", linkedinAdsAudience(saAdDemo))
			: apiDemoRows
				? sectionOk("linkedin_ads_audience", linkedinAdsAudience(apiDemoRows))
				: sectionErr("linkedin_ads_audience", "missing ad demographics json")
	);
	const contacts = await safeParquet("lake/espocrm-contacts/contacts.parquet");
	const leads = await safeParquet("lake/espocrm-leads/leads.parquet");
	const opportunities = await safeParquet("lake/espocrm-opportunities/opportunities.parquet");
	const campaigns = await safeParquet("lake/espocrm-campaigns/campaigns.parquet");
	const funnel = espocrmFunnel(contacts, opportunities, leads);
	sections.push(
		funnel ? sectionOk("espocrm_funnel", funnel) : sectionErr("espocrm_funnel", "missing espocrm parquet")
	);
	const email = espocrmEmail(contacts, campaigns, leads);
	sections.push(
		email ? sectionOk("espocrm_email", email) : sectionErr("espocrm_email", "missing espocrm contacts/campaigns parquet")
	);

	const tx = await safeParquet("lake/transactions/transactions.parquet");
	sections.push(
		tx ? sectionOk("stripe_revenue", stripeRevenue(tx)) : sectionErr("stripe_revenue", "missing stripe parquet")
	);
	sections.push(
		tx ? sectionOk("stripe_revenue_daily", stripeRevenueDaily(tx)) : sectionErr("stripe_revenue_daily", "missing stripe parquet")
	);

	// D1 hot-overlay sections — materialized so batch insights and the
	// dashboard cold path see them; the live D1 overlay still wins at serve
	// time when AUTH_DB is bound.
	for (const [name, fn] of [
		["acquisition_funnel", acquisitionFunnelD1],
		["attribution", attributionD1],
	]) {
		try {
			const rows = await fn();
			if (rows === null) {
				sections.push(
					sectionErr(name, "missing CLOUDFLARE_API_TOKEN for D1 overlay")
				);
				console.warn(`  ${name}: no D1 creds — section error`);
			} else {
				sections.push(sectionOk(name, rows));
				console.log(`  ${name}: ${rows.length} rows from D1`);
			}
		} catch (error) {
			sections.push(sectionErr(name, String(error)));
			console.warn(`  ${name}: ${String(error).slice(0, 160)}`);
		}
	}

	const n8nWf = await safeParquet("lake/n8n-workflows/workflows.parquet");
	const n8nEx = await safeParquet("lake/n8n-executions/executions.parquet");
	sections.push(
		n8nWf || n8nEx
			? sectionOk("n8n_ops", n8nOps(n8nWf, n8nEx))
			: sectionErr("n8n_ops", "missing n8n parquet")
	);

	const postizPosts = await safeParquet("lake/postiz-posts/posts.parquet");
	const postizInt = await safeParquet("lake/postiz-integrations/integrations.parquet");
	sections.push(
		postizPosts || postizInt
			? sectionOk("postiz_ops", postizOps(postizPosts, postizInt))
			: sectionErr("postiz_ops", "missing postiz parquet")
	);

	// ── SocialAuto lake tables (JSON written by datalake_export Celery task)
	const saAccounts = await safeJson("lake/socialauto-accounts/accounts.json");
	const saPosts = await safeJson("lake/socialauto-posts/posts.json");
	const saLeads = await safeJson("lake/socialauto-leads/leads.json");
	const saWebEvents = await safeJson("lake/socialauto-web-events/events.json");
	const saAccountEvents = await safeJson("lake/socialauto-account-events/events.json");
	const saFollowers = await safeJson("lake/socialauto-followers/followers.json");
	const saTgChannels = await safeJson("lake/socialauto-telegram/channels.json");
	const saMonetization = await safeJson("lake/socialauto-monetization/gates.json");
	const saSurveyResp = await safeJson("lake/socialauto-survey-responses/responses.json");
	const saDevapps = await safeJson("lake/socialauto-devapps/snapshots.json");
	const saChannelActions = await safeJson(
		"lake/socialauto-channel-actions/actions.json"
	);

	let saInsights = null;
	try {
		const insightKeys = await r2List("lake/socialauto-insights/");
		const candidates = [];
		for (const key of insightKeys.filter((k) => k.endsWith(".json"))) {
			const j = await safeJson(key);
			if (j) candidates.push(j);
		}
		saInsights = richestInsights(candidates);
	} catch (error) {
		console.warn(`  skip socialauto-insights: ${String(error).slice(0, 160)}`);
	}

	sections.push(
		saAccounts || saPosts
			? sectionOk("socialauto_ops", socialautoOps(saAccounts, saPosts))
			: sectionErr("socialauto_ops", "missing socialauto json")
	);
	sections.push(
		saInsights
			? sectionOk("social_engagement", socialEngagement(saInsights))
			: sectionErr("social_engagement", "missing socialauto insights")
	);
	sections.push(
		saInsights
			? sectionOk("social_outliers", socialOutliers(saInsights))
			: sectionErr("social_outliers", "missing socialauto insights")
	);
	sections.push(
		saInsights
			? sectionOk("social_recommendations", socialRecommendations(saInsights))
			: sectionErr("social_recommendations", "missing socialauto insights")
	);
	sections.push(
		saMonetization
			? sectionOk("social_monetization", socialMonetization(saMonetization))
			: sectionErr("social_monetization", "missing monetization gates json")
	);
	const saDevappsRows = saDevapps ? socialDevapps(saDevapps) : null;
	sections.push(
		saDevappsRows?.length
			? sectionOk("social_devapps", saDevappsRows)
			: sectionErr("social_devapps", "missing socialauto devapps json")
	);
	const saChannelRows = saChannelActions ? socialChannelActions(saChannelActions) : null;
	sections.push(
		saChannelRows?.length
			? sectionOk("social_channel_actions", saChannelRows)
			: sectionErr("social_channel_actions", "missing socialauto channel-actions json")
	);
	sections.push(
		saLeads
			? sectionOk("social_leads", socialLeads(saLeads))
			: sectionErr("social_leads", "missing socialauto leads json")
	);
	sections.push(
		saSurveyResp
			? sectionOk("survey_funnel", surveyFunnel(saSurveyResp))
			: sectionErr("survey_funnel", "missing socialauto survey-responses json")
	);
	sections.push(
		saWebEvents
			? sectionOk("social_attribution", socialAttribution(saWebEvents))
			: sectionErr("social_attribution", "missing socialauto web-events json")
	);
	sections.push(
		saAdDaily
			? sectionOk("ads_funnel", adsFunnel(saAdDaily, saWebEvents, saLeads))
			: sectionErr("ads_funnel", "missing socialauto ads json")
	);

	// Telegram channel funnel — member growth, join-source attribution,
	// post↔join correlation from the SocialAuto event/member exports.
	const tgFunnel =
		saTgChannels || saAccountEvents || saFollowers
			? telegramFunnel(saTgChannels, saAccountEvents, saFollowers)
			: null;
	sections.push(
		tgFunnel
			? sectionOk("telegram_funnel", tgFunnel)
			: sectionErr("telegram_funnel", "no telegram channel data yet")
	);

	// ── Clarity UX — behavior/friction truth, joined with GA4 volume ──
	const clarity = await safeParquet("lake/clarity-insights/insights.parquet");
	const ga4Daily = await safeParquet("lake/ga4-daily/daily.parquet");
	const ga4Channels = await safeParquet("lake/ga4-channels/channels.parquet");
	sections.push(
		clarity
			? sectionOk("ux_friction", [uxFriction(clarity)])
			: sectionErr("ux_friction", "missing clarity parquet")
	);
	sections.push(
		clarity
			? sectionOk("ux_decisions", [uxDecisions(clarity, ga4Channels ?? [], ga4Daily ?? [])])
			: sectionErr("ux_decisions", "missing clarity parquet")
	);

	const afWs = await safeParquet("lake/appflowy-workspaces/workspaces.parquet");
	const afUsers = await safeParquet("lake/appflowy-users/users.parquet");
	sections.push(
		afWs || afUsers
			? sectionOk("appflowy_activity", appflowyActivity(afWs, afUsers))
			: sectionErr("appflowy_activity", "missing appflowy parquet")
	);

	const rfm = await safeParquet("ml-parquet/scores_rfm.parquet");
	const churn = await safeParquet("ml-parquet/scores_churn.parquet");
	sections.push(
		rfm || churn
			? sectionOk("rfm_churn", rfmChurn(rfm, churn))
			: sectionErr("rfm_churn", "missing rfm/churn parquet")
	);

	const freshnessKeys = [
		"lake/gsc-keywords/keywords.parquet",
		"lake/gsc-countries/countries.parquet",
		"lake/gsc-devices/devices.parquet",
		"lake/gsc-totals/totals.parquet",
		"lake/gsc-daily/daily.parquet",
		"lake/gsc-query-daily/query-daily.parquet",
		"lake/gsc-country-daily/country-daily.parquet",
		"lake/gsc-device-daily/device-daily.parquet",
		"lake/ga4-daily/daily.parquet",
		"lake/ga4-channels/channels.parquet",
		"lake/clarity-insights/insights.parquet",
		"lake/transactions/transactions.parquet",
		"lake/sentry-issues/issues.parquet",
		"lake/linkedin-ads/insights.parquet",
		"lake/espocrm-contacts/contacts.parquet",
		"lake/espocrm-leads/leads.parquet",
		"lake/n8n-workflows/workflows.parquet",
		"lake/postiz-posts/posts.parquet",
		"lake/socialauto-accounts/accounts.json",
		"lake/socialauto-posts/posts.json",
		"lake/socialauto-post-metrics/metrics.json",
		"lake/socialauto-followers/followers.json",
		"lake/socialauto-account-events/events.json",
		"lake/socialauto-leads/leads.json",
		"lake/socialauto-web-events/events.json",
		"lake/socialauto-ads/snapshots.json",
		"lake/socialauto-ads/daily.json",
		"lake/socialauto-ads/demographics.json",
		"lake/socialauto-telegram/channels.json",
		"lake/socialauto-monetization/gates.json",
		"lake/socialauto-survey-responses/responses.json",
		"lake/linkedin-ads/demographics.parquet",
		"lake/appflowy-workspaces/workspaces.parquet",
		"ml-parquet/scores_rfm.parquet",
		"ml-parquet/scores_churn.parquet",
		"lake/clients/clients.parquet",
	];
	const sources = await buildFreshness(freshnessKeys);
	const freshnessRows = Object.entries(sources).map(([key, meta]) => ({
		source: key,
		exists: meta.exists ? 1 : 0,
		last_etl_at: meta.last_etl_at,
		size: meta.size,
	}));
	sections.push(sectionOk("freshness", freshnessRows));

	const payload = {
		generated_at: new Date().toISOString(),
		cache: "cloudflare",
		sections,
		freshness: { generated_at: new Date().toISOString(), sources },
	};
	await putJson(SNAPSHOT_KEY, payload);
	await putJson("lake/snapshots/freshness.json", payload.freshness);
	console.log(`✅ Wrote snapshot with ${sections.length} sections`);
}

export {
	espocrmFunnel,
	espocrmEmail,
	isTestEspoContact,
	linkedinAdsDailyTruth,
	stripeRevenueDaily,
	buildGscWeeklyGold,
	gscDailyReports,
	gscWindowReport,
	topKeywords,
	topPages,
	gscCountries,
	gscDevices,
};

const isDirectRun =
	typeof process.argv[1] === "string" &&
	import.meta.url === new URL(`file://${process.argv[1]}`).href;

if (isDirectRun) {
	main().catch((e) => {
		console.error(e);
		process.exit(1);
	});
}
