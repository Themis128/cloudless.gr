/**
 * ETL: Microsoft Clarity Data Export API → R2 Data Lake (Parquet)
 *
 * Writes:
 *   lake/clarity-insights/insights.parquet — one row per
 *     (fetched_date, dimension, dimension_value) over the last 72h window,
 *     carrying sessions/users/scroll-depth + the friction metric family
 *     (dead/rage/error clicks, excessive scroll, quickbacks, script errors).
 *
 * All 9 canonical dimensions are pulled once per run — "all the analytics
 * the API exposes": Browser, Device, Country/Region, OS, Source, Medium,
 * Campaign, Channel, URL.
 *
 * HARD API BUDGET: 10 requests/project/day, shared with the SocialAuto
 * clarity-sync beat (1 call/day). This job spends the other 9. Do NOT add
 * dimensions or increase frequency — ad-hoc pulls on the same day will 429.
 *
 * Auth: CLARITY_API_TOKEN (project Settings → Data Export → API token,
 * JWT scope Data.Export). Response shape: array of metric blocks each
 * with an `information` row array (older flat-row responses also handled).
 */

import { ParquetWriter, ParquetSchema } from "@dsnp/parquetjs";
import { readFileSync, unlinkSync } from "fs";
import { r2Put } from "./_r2-config.mjs";

const API = "https://www.clarity.ms/export-data/api/v1/project-live-insights";
const TOKEN = process.env.CLARITY_API_TOKEN || "";
const WINDOW_DAYS = 3; // API caps numOfDays at 3 (rolling 72h)
const DIMENSIONS = [
	"Browser",
	"Device",
	"Country/Region",
	"OS",
	"Source",
	"Medium",
	"Campaign",
	"Channel",
	"URL",
];

const schema = new ParquetSchema({
	fetched_date: { type: "UTF8" },
	window_days: { type: "INT32" },
	dimension: { type: "UTF8" },
	dimension_value: { type: "UTF8" },
	total_session_count: { type: "INT32" },
	bot_session_count: { type: "INT32" },
	distinct_user_count: { type: "INT32" },
	pages_per_session: { type: "DOUBLE" },
	scroll_depth: { type: "DOUBLE" },
	dead_click_count: { type: "INT32" },
	rage_click_count: { type: "INT32" },
	error_click_count: { type: "INT32" },
	excessive_scroll_count: { type: "INT32" },
	quickback_click_count: { type: "INT32" },
	script_error_count: { type: "INT32" },
});

// Metric keys vary by casing across docs/observed payloads — resolve the
// first matching variant for each canonical column.
const METRIC_KEYS = {
	total_session_count: ["totalSessionCount", "TotalSessionCount", "totalSessionsCount"],
	bot_session_count: ["totalBotSessionCount", "TotalBotSessionCount"],
	distinct_user_count: ["distinctUserCount", "DistinctUsersCount", "distantUserCount"],
	pages_per_session: ["pagesPerSession", "PagesPerSessionPercentage", "pagesPerSessionPercentage"],
	scroll_depth: ["scrollDepth", "ScrollDepth", "avgScrollDepth"],
	dead_click_count: ["deadClickCount", "DeadClickCount"],
	rage_click_count: ["rageClickCount", "RageClickCount"],
	error_click_count: ["errorClickCount", "ErrorClickCount"],
	excessive_scroll_count: ["excessiveScrollCount", "ExcessiveScrollCount", "ExcessiveScroll"],
	quickback_click_count: ["quickbackClickCount", "QuickbackClickCount"],
	script_error_count: ["scriptErrorCount", "ScriptErrorCount"],
};

function num(row, keys) {
	for (const k of keys) {
		if (row[k] !== undefined && row[k] !== null && row[k] !== "") {
			const v = Number(row[k]);
			if (Number.isFinite(v)) return v;
		}
	}
	return 0;
}

/** Flatten the response: `[{metricName, information:[rows]}, ...]` or a flat row list. */
function rowsOf(payload) {
	const rows = [];
	for (const block of Array.isArray(payload) ? payload : []) {
		if (Array.isArray(block?.information)) rows.push(...block.information);
		else if (block && typeof block === "object") rows.push(block);
	}
	return rows;
}

async function fetchDimension(dimension) {
	const url = `${API}?numOfDays=${WINDOW_DAYS}&dimension1=${encodeURIComponent(dimension)}`;
	const res = await fetch(url, { headers: { Authorization: `Bearer ${TOKEN}` } });
	if (!res.ok) {
		const t = await res.text().catch(() => "");
		throw new Error(`clarity ${dimension} → HTTP ${res.status}: ${t.slice(0, 160)}`);
	}
	return rowsOf(await res.json());
}

function label(row, dimension) {
	// Rows carry the dimension under its canonical name; fall back to a
	// case-insensitive scan then the generic `information` key.
	if (row[dimension] !== undefined && row[dimension] !== null) return String(row[dimension]);
	const lower = dimension.toLowerCase();
	for (const [k, v] of Object.entries(row)) {
		if (k.toLowerCase() === lower && v !== null) return String(v);
	}
	return String(row.information ?? row.name ?? "?");
}

async function writeParquet(tmpPath, rows, r2Key) {
	const writer = await ParquetWriter.openFile(schema, tmpPath);
	for (const r of rows) await writer.appendRow(r);
	await writer.close();
	await r2Put(r2Key, readFileSync(tmpPath), { contentType: "application/octet-stream" });
	unlinkSync(tmpPath);
}

async function main() {
	if (!TOKEN) {
		console.error("[clarity-to-r2] CLARITY_API_TOKEN not set — aborting without writing.");
		process.exit(1);
	}
	const fetched = new Date().toISOString().slice(0, 10);
	const rows = [];
	const failures = [];
	for (const dim of DIMENSIONS) {
		try {
			const raw = await fetchDimension(dim);
			for (const r of raw) {
				const out = {
					fetched_date: fetched,
					window_days: WINDOW_DAYS,
					dimension: dim,
					dimension_value: label(r, dim).slice(0, 400),
				};
				for (const [col, keys] of Object.entries(METRIC_KEYS)) {
					out[col] = num(r, keys);
				}
				rows.push(out);
			}
			console.log(`✓ ${dim}: ${raw.length} rows`);
		} catch (err) {
			failures.push(`${dim}: ${String(err?.message ?? err).slice(0, 160)}`);
			console.warn(`✗ ${dim}: ${String(err?.message ?? err).slice(0, 200)}`);
		}
	}

	if (!rows.length) {
		console.error(
			`[clarity-to-r2] every dimension failed (${failures.join(" | ").slice(0, 400)}) — ` +
				"aborting without writing (existing lake objects preserved)."
		);
		process.exit(1);
	}
	if (failures.length) {
		console.warn(`[clarity-to-r2] partial coverage — ${failures.length} dims failed`);
	}
	await writeParquet("/tmp/clarity-insights.parquet", rows, "lake/clarity-insights/insights.parquet");
	console.log(`✓ clarity-insights: ${rows.length} rows (${DIMENSIONS.length - failures.length}/${DIMENSIONS.length} dims)`);
	console.log("✓ clarity → R2 sync complete");
}

main().catch((err) => {
	console.error("clarity-to-r2 failed:", err);
	process.exit(1);
});
