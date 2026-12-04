/**
 * ETL: Google Search Console → R2 Data Lake (Parquet)
 *
 * Writes a finalized 28-day reporting window plus daily history used to
 * rebuild true weekly rollups downstream:
 *   lake/gsc-keywords/keywords.parquet    — dimensions [query, page]
 *   lake/gsc-countries/countries.parquet   — dimensions [country]
 *   lake/gsc-devices/devices.parquet      — dimensions [device]
 *   lake/gsc-totals/totals.parquet         — dimensions [] property totals
 *   lake/gsc-daily/daily.parquet           — dimensions [date]
 *   lake/gsc-query-daily/query-daily.parquet — dimensions [date, query]
 *   lake/gsc-country-daily/country-daily.parquet — dimensions [date, country]
 *   lake/gsc-device-daily/device-daily.parquet   — dimensions [date, device]
 *
 * Auth (preferred): GOOGLE_SERVICE_ACCOUNT_JSON_B64 = base64(entire SA JSON)
 * Fallback: GOOGLE_CLIENT_EMAIL + GOOGLE_PRIVATE_KEY (PEM with \\n OK)
 */

import { ParquetWriter, ParquetSchema } from "@dsnp/parquetjs";
import { SignJWT } from "jose";
import { readFileSync, unlinkSync } from "fs";
import { BUCKET, r2Put } from "./_r2-config.mjs";
import {
	loadGooglePrivateKey,
	resolveGoogleServiceAccountFromEnv,
} from "./_google-sa-key.mjs";

const SITE = process.env.GSC_SITE_URL || "https://cloudless.gr/";
const WINDOW_DAYS = clampInt(process.env.GSC_WINDOW_DAYS, 28, 7, 90);
const HISTORY_DAYS = clampInt(process.env.GSC_HISTORY_DAYS, 196, WINDOW_DAYS, 400);
const FINALIZED_LAG_DAYS = 3;
const DATA_STATE = "final";

let EMAIL = "";
let KEY_RAW = "";
try {
	const sa = resolveGoogleServiceAccountFromEnv();
	EMAIL = sa.email;
	KEY_RAW = sa.privateKeyRaw;
} catch (err) {
	console.error(String(err?.message ?? err));
	process.exit(1);
}

function clampInt(value, fallback, min, max) {
	const n = Number.parseInt(String(value ?? ""), 10);
	if (!Number.isFinite(n)) return fallback;
	return Math.min(max, Math.max(min, n));
}

function isoDate(date) {
	return date.toISOString().slice(0, 10);
}

function addDays(iso, days) {
	const d = new Date(`${iso}T00:00:00Z`);
	d.setUTCDate(d.getUTCDate() + days);
	return isoDate(d);
}

function finalizedEndDate(now = new Date()) {
	const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
	d.setUTCDate(d.getUTCDate() - FINALIZED_LAG_DAYS);
	return isoDate(d);
}

const windowMetricFields = {
	clicks: { type: "INT32" },
	impressions: { type: "INT32" },
	ctr: { type: "DOUBLE" },
	position: { type: "DOUBLE" },
	start_date: { type: "UTF8" },
	end_date: { type: "UTF8" },
};

const dateMetricFields = {
	clicks: { type: "INT32" },
	impressions: { type: "INT32" },
	ctr: { type: "DOUBLE" },
	position: { type: "DOUBLE" },
};

const totalsSchema = new ParquetSchema({
	start_date: { type: "UTF8" },
	end_date: { type: "UTF8" },
	data_state: { type: "UTF8" },
	clicks: { type: "INT32" },
	impressions: { type: "INT32" },
	ctr: { type: "DOUBLE" },
	position: { type: "DOUBLE" },
});

const keywordsSchema = new ParquetSchema({
	query: { type: "UTF8" },
	page: { type: "UTF8" },
	...windowMetricFields,
});

const countrySchema = new ParquetSchema({
	country: { type: "UTF8" },
	...windowMetricFields,
});

const deviceSchema = new ParquetSchema({
	device: { type: "UTF8" },
	...windowMetricFields,
});

const dailySchema = new ParquetSchema({
	date: { type: "UTF8" },
	...dateMetricFields,
});

const queryDailySchema = new ParquetSchema({
	date: { type: "UTF8" },
	query: { type: "UTF8" },
	...dateMetricFields,
});

const countryDailySchema = new ParquetSchema({
	date: { type: "UTF8" },
	country: { type: "UTF8" },
	...dateMetricFields,
});

const deviceDailySchema = new ParquetSchema({
	date: { type: "UTF8" },
	device: { type: "UTF8" },
	...dateMetricFields,
});

const OUTPUTS = [
	["/tmp/gsc-keywords.parquet", keywordsSchema, "lake/gsc-keywords/keywords.parquet"],
	["/tmp/gsc-countries.parquet", countrySchema, "lake/gsc-countries/countries.parquet"],
	["/tmp/gsc-devices.parquet", deviceSchema, "lake/gsc-devices/devices.parquet"],
	["/tmp/gsc-totals.parquet", totalsSchema, "lake/gsc-totals/totals.parquet"],
	["/tmp/gsc-daily.parquet", dailySchema, "lake/gsc-daily/daily.parquet"],
	["/tmp/gsc-query-daily.parquet", queryDailySchema, "lake/gsc-query-daily/query-daily.parquet"],
	[
		"/tmp/gsc-country-daily.parquet",
		countryDailySchema,
		"lake/gsc-country-daily/country-daily.parquet",
	],
	["/tmp/gsc-device-daily.parquet", deviceDailySchema, "lake/gsc-device-daily/device-daily.parquet"],
];

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const SCOPE = "https://www.googleapis.com/auth/webmasters.readonly";

async function getAccessToken() {
	const now = Math.floor(Date.now() / 1000);
	const privateKey = loadGooglePrivateKey(KEY_RAW);
	const jwt = await new SignJWT({ iss: EMAIL, scope: SCOPE, aud: TOKEN_URL })
		.setProtectedHeader({ alg: "RS256" })
		.setIssuedAt(now)
		.setExpirationTime(now + 3600)
		.sign(privateKey);
	const res = await fetch(TOKEN_URL, {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
			assertion: jwt,
		}),
	});
	if (!res.ok) throw new Error(`Google token exchange ${res.status}`);
	const data = await res.json();
	return data.access_token;
}

async function writeParquet(tmpPath, schema, rows, r2Key) {
	const writer = await ParquetWriter.openFile(schema, tmpPath);
	for (const r of rows) await writer.appendRow(r);
	await writer.close();
	await r2Put(r2Key, readFileSync(tmpPath), {
		contentType: "application/octet-stream",
	});
	unlinkSync(tmpPath);
}

async function writeEmptyAndExit(reason) {
	console.warn(`[gsc-to-r2] ${reason} — writing empty parquet(s) and exiting 0.`);
	for (const [tmpPath, schema, , r2Key] of OUTPUTS) {
		const emptyPath = tmpPath.replace(/\.parquet$/, "-empty.parquet");
		await writeParquet(emptyPath, schema, [], r2Key);
	}
	console.log("✓ gsc → R2 sync complete (empty — skip)");
	process.exit(0);
}

async function queryGsc(token, body) {
	const url = `https://searchconsole.googleapis.com/webmasters/v3/sites/${encodeURIComponent(SITE)}/searchAnalytics/query`;
	const res = await fetch(url, {
		method: "POST",
		headers: {
			Authorization: `Bearer ${token}`,
			"Content-Type": "application/json",
		},
		body: JSON.stringify(body),
	});
	if (!res.ok) {
		const t = await res.text().catch(() => "");
		throw new Error(`GSC ${res.status}: ${t.slice(0, 160)}`);
	}
	return res.json();
}

function metricFields(r) {
	return {
		clicks: r.clicks || 0,
		impressions: r.impressions || 0,
		ctr: r.ctr || 0,
		position: r.position || 0,
	};
}

function windowFields(r, startDate, endDate) {
	return {
		...metricFields(r),
		start_date: startDate,
		end_date: endDate,
	};
}

async function fetchWindowRows(token, startDate, endDate, dimensions, rowLimit) {
	const rows = [];
	// GSC paginates via startRow; keep pulling until a short page so daily
	// query/device series are not silently truncated at rowLimit.
	for (let startRow = 0; startRow < 500_000; startRow += rowLimit) {
		const data = await queryGsc(token, {
			startDate,
			endDate,
			dimensions,
			rowLimit,
			startRow,
			dataState: DATA_STATE,
		});
		const page = data.rows || [];
		rows.push(...page);
		if (page.length < rowLimit) break;
	}
	return rows;
}

async function main() {
	console.log(
		`Fetching finalized GSC search analytics for ${SITE} (${WINDOW_DAYS}d window + ${HISTORY_DAYS}d daily history)...`
	);
	let token;
	try {
		token = await getAccessToken();
	} catch (err) {
		await writeEmptyAndExit(
			`auth/key failed (${String(err?.message ?? err).slice(0, 200)}). Prefer GOOGLE_SERVICE_ACCOUNT_JSON_B64.`
		);
	}

	const endDate = finalizedEndDate();
	const startDate = addDays(endDate, -(WINDOW_DAYS - 1));
	const historyStartDate = addDays(endDate, -(HISTORY_DAYS - 1));
	console.log(`  finalized window ${startDate} → ${endDate}; history ${historyStartDate} → ${endDate}`);

	let keywordRowsRaw;
	try {
		keywordRowsRaw = await fetchWindowRows(
			token,
			startDate,
			endDate,
			["query", "page"],
			25_000
		);
	} catch (err) {
		await writeEmptyAndExit(String(err?.message ?? err));
	}

	const keywordRows = keywordRowsRaw.map((r) => ({
		query: r.keys?.[0] ?? "(unknown)",
		page: r.keys?.[1] ?? "(unknown)",
		...windowFields(r, startDate, endDate),
	}));
	console.log(`  ${keywordRows.length} keyword-page rows`);

	async function optionalWindowRows(dimensions, rowLimit, label, mapRow) {
		try {
			const rows = await fetchWindowRows(token, startDate, endDate, dimensions, rowLimit);
			const mapped = rows.map(mapRow);
			console.log(`  ${mapped.length} ${label} rows`);
			return mapped;
		} catch (err) {
			console.warn(`[gsc-to-r2] ${label} fetch failed: ${String(err?.message ?? err).slice(0, 160)}`);
			return [];
		}
	}

	const countryRows = await optionalWindowRows(
		["country"],
		250,
		"country",
		(r) => ({ country: r.keys?.[0] ?? "(unknown)", ...windowFields(r, startDate, endDate) })
	);
	const deviceRows = await optionalWindowRows(
		["device"],
		10,
		"device",
		(r) => ({ device: r.keys?.[0] ?? "(unknown)", ...windowFields(r, startDate, endDate) })
	);

	const totalsRows = await optionalWindowRows([], 1, "totals", (r) => ({
		start_date: startDate,
		end_date: endDate,
		data_state: DATA_STATE,
		...metricFields(r),
	}));

	async function optionalDailyRows(dimensions, rowLimit, label, mapRow) {
		try {
			const rows = await fetchWindowRows(
				token,
				historyStartDate,
				endDate,
				dimensions,
				rowLimit
			);
			const mapped = rows.map(mapRow);
			console.log(`  ${mapped.length} ${label} daily rows`);
			return mapped;
		} catch (err) {
			console.warn(
				`[gsc-to-r2] ${label} daily fetch failed: ${String(err?.message ?? err).slice(0, 160)}`
			);
			return [];
		}
	}

	const dailyRows = await optionalDailyRows(["date"], 500, "site-total", (r) => ({
		date: r.keys?.[0] ?? "(unknown)",
		...metricFields(r),
	}));
	const queryDailyRows = await optionalDailyRows(["date", "query"], 25_000, "query", (r) => ({
		date: r.keys?.[0] ?? "(unknown)",
		query: r.keys?.[1] ?? "(unknown)",
		...metricFields(r),
	}));
	const countryDailyRows = await optionalDailyRows(
		["date", "country"],
		25_000,
		"country",
		(r) => ({
			date: r.keys?.[0] ?? "(unknown)",
			country: r.keys?.[1] ?? "(unknown)",
			...metricFields(r),
		})
	);
	const deviceDailyRows = await optionalDailyRows(
		["date", "device"],
		500,
		"device",
		(r) => ({
			date: r.keys?.[0] ?? "(unknown)",
			device: r.keys?.[1] ?? "(unknown)",
			...metricFields(r),
		})
	);

	const parquetRows = [
		keywordRows,
		countryRows,
		deviceRows,
		totalsRows,
		dailyRows,
		queryDailyRows,
		countryDailyRows,
		deviceDailyRows,
	];
	for (let i = 0; i < OUTPUTS.length; i += 1) {
		const [tmpPath, schema, r2Key] = OUTPUTS[i];
		await writeParquet(tmpPath, schema, parquetRows[i], r2Key);
	}

	console.log(
		`✅ Uploaded window=${keywordRows.length} query-page rows, totals=${totalsRows.length}, daily=${dailyRows.length}/${queryDailyRows.length}/${countryDailyRows.length}/${deviceDailyRows.length} → R2://${BUCKET}/lake/gsc-*`
	);
}

main().catch((e) => {
	console.error(e);
	process.exit(1);
});
