#!/usr/bin/env node
/**
 * funnel-check.mjs — evaluate the gold espocrm_funnel / espocrm_email
 * sections against local parquet files (produced by etl-local-run.mjs or
 * downloaded from R2).
 *
 * Usage:
 *   node funnel-check.mjs [--dir <parquet-root>] [--raw]
 *
 *   --dir   root containing the lake/espocrm-* parquets (default: .etl-work/out
 *           next to this script)
 *   --raw   also dump per-source funnel rows + first rows of each parquet
 *
 * Imports espocrmFunnel / espocrmEmail / isTestEspoContact from the repo's
 * materialize-datalake-snapshots.mjs — always current logic, no copy drift.
 */
import { ParquetReader } from "@dsnp/parquetjs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SKILL_SCRIPTS = dirname(fileURLToPath(import.meta.url));
const MATERIALIZE = new URL(
	"../../../../scripts/etl/materialize-datalake-snapshots.mjs",
	import.meta.url
).pathname;

const dirIdx = process.argv.indexOf("--dir");
const ROOT = resolve(
	dirIdx >= 0 ? process.argv[dirIdx + 1] : join(SKILL_SCRIPTS, ".etl-work/out")
);
const RAW = process.argv.includes("--raw");

const { espocrmFunnel, espocrmEmail, isTestEspoContact } = await import(
	`file://${MATERIALIZE}`
);

async function readParquet(rel) {
	const path = join(ROOT, rel);
	try {
		const reader = await ParquetReader.openFile(path);
		const rows = [];
		for await (const row of reader) rows.push(row);
		await reader.close();
		return rows;
	} catch {
		return null; // missing parquet → section treats as absent
	}
}

const contacts = await readParquet("lake/espocrm-contacts/contacts.parquet");
const leads = await readParquet("lake/espocrm-leads/leads.parquet");
const opportunities = await readParquet("lake/espocrm-opportunities/opportunities.parquet");
const campaigns = await readParquet("lake/espocrm-campaigns/campaigns.parquet");

for (const [name, rows] of [
	["contacts", contacts],
	["leads", leads],
	["opportunities", opportunities],
	["campaigns", campaigns],
]) {
	console.log(`${name}: ${rows ? `${rows.length} rows` : "MISSING"}`);
}

console.log("\n=== espocrm_email ===");
console.log(JSON.stringify(espocrmEmail(contacts, campaigns, leads), null, 2));

console.log("\n=== espocrm_funnel ===");
const funnel = espocrmFunnel(contacts, opportunities, leads);
console.log(JSON.stringify(funnel, null, 2));

if (RAW && leads) {
	const testLeads = leads.filter(isTestEspoContact);
	console.log(`\nraw: ${leads.length} lead rows, ${testLeads.length} flagged as test`);
	for (const l of leads.slice(0, 3)) console.log("  sample:", JSON.stringify(l));
}
