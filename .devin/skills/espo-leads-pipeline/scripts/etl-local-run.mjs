#!/usr/bin/env node
/**
 * etl-local-run.mjs — run scripts/etl/espocrm-to-r2.mjs against the REAL
 * EspoCRM API but write parquets to local disk instead of R2.
 *
 * How: copies the repo ETL into a scratch dir inside this skill, drops in a
 * stub _r2-config.mjs whose r2Put() writes files under --out, symlinks the
 * repo's node_modules so @dsnp/parquetjs resolves, then executes it. The
 * copy is regenerated every run, so it always tests current repo logic.
 *
 * Usage:
 *   ESPOCRM_BASE_URL=http://100.74.191.58:30700 ESPOCRM_API_KEY=… \
 *     node etl-local-run.mjs [--out ./espocrm-lake-out]
 *
 * Then inspect with:  node funnel-check.mjs --dir ./espocrm-lake-out
 */
import { execFileSync } from "node:child_process";
import {
	copyFileSync,
	mkdirSync,
	symlinkSync,
	writeFileSync,
	existsSync,
	rmSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SKILL_SCRIPTS = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SKILL_SCRIPTS, "../../../..");
const SRC_ETL = join(REPO_ROOT, "scripts/etl/espocrm-to-r2.mjs");

const outIdx = process.argv.indexOf("--out");
const OUT_DIR = resolve(
	outIdx >= 0 ? process.argv[outIdx + 1] : join(SKILL_SCRIPTS, ".etl-work/out")
);
const WORK = join(SKILL_SCRIPTS, ".etl-work");

if (!existsSync(SRC_ETL)) {
	console.error(`ETL source not found: ${SRC_ETL}`);
	process.exit(1);
}
if (!process.env.ESPOCRM_BASE_URL || !process.env.ESPOCRM_API_KEY) {
	console.error("Set ESPOCRM_BASE_URL and ESPOCRM_API_KEY first.");
	process.exit(1);
}

rmSync(WORK, { recursive: true, force: true });
mkdirSync(WORK, { recursive: true });
mkdirSync(OUT_DIR, { recursive: true });

copyFileSync(SRC_ETL, join(WORK, "espocrm-to-r2.mjs"));

// Stub _r2-config.mjs — only BUCKET + r2Put are imported by the ETL.
writeFileSync(
	join(WORK, "_r2-config.mjs"),
	`import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
export const BUCKET = "local";
export async function r2Put(key, body) {
	const p = join(${JSON.stringify(OUT_DIR)}, key);
	mkdirSync(dirname(p), { recursive: true });
	writeFileSync(p, body);
	console.log(\`LOCAL-WRITE \${key} (\${body.length}b)\`);
}
`
);

const repoModules = join(REPO_ROOT, "node_modules");
if (existsSync(repoModules) && !existsSync(join(WORK, "node_modules"))) {
	symlinkSync(repoModules, join(WORK, "node_modules"), "dir");
}

console.log(`Running ETL (local R2 stub) → ${OUT_DIR}`);
execFileSync("node", [join(WORK, "espocrm-to-r2.mjs")], {
	stdio: "inherit",
	env: process.env,
});
console.log(`\nDone. Parquets under ${OUT_DIR}/lake/`);
console.log(`Verify gold sections:  node ${join(SKILL_SCRIPTS, "funnel-check.mjs")} --dir ${OUT_DIR}`);
