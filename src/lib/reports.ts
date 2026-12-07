/**
 * Client reports — durable store + types.
 *
 * Reports persist in D1 `app_config` key CLIENT_REPORTS_JSON (Cloudflare-first),
 * falling back to in-memory when no AUTH_DB is bound (dev/E2E) — the same
 * pattern as client-portals. Previously this module kept reports in a
 * process-local array, so every pod restart wiped the report list and the
 * admin surface permanently showed "No reports yet".
 */

import { secureId } from "@/lib/secure-id";
import { readJsonConfigStrict, writeJsonConfig } from "@/lib/app-config-json";

const CONFIG_KEY = "CLIENT_REPORTS_JSON";
/** Cap the stored list — the admin UI only ever surfaces the newest first. */
const MAX_STORED_REPORTS = 200;

export interface ReportSection {
  id: string;
  title: string;
  data: Record<string, unknown>;
  insights?: string;
}

export interface Report {
  id: string;
  clientName: string;
  dateRange: { start: string; end: string };
  sections: ReportSection[];
  createdAt: string;
  status: "generating" | "ready" | "error";
  /** Section ids whose generation failed — surfacing partial data honestly
   *  instead of presenting an incomplete report as a complete one. */
  failedSections?: string[];
}

export interface GenerateReportInput {
  clientName: string;
  dateStart: string;
  dateEnd: string;
  includeSections: string[];
}

async function readStore(): Promise<Report[]> {
  const parsed = await readJsonConfigStrict<unknown>(CONFIG_KEY, []);
  return Array.isArray(parsed) ? (parsed as Report[]) : [];
}

// Mutations are read-modify-write cycles on a single JSON blob — concurrent
// invocations overwrite each other (lost creates/deletes). Serialize them
// through a process-local chain; failure of one mutation must not block the
// next, so the chain swallows individual rejections after propagation.
let mutationChain: Promise<void> = Promise.resolve();
function serialize<T>(fn: () => Promise<T>): Promise<T> {
  const run = mutationChain.then(fn, fn);
  mutationChain = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

async function writeStore(reports: Report[]): Promise<void> {
  const sorted = [...reports].sort(
    (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
  );
  await writeJsonConfig(CONFIG_KEY, sorted.slice(0, MAX_STORED_REPORTS), "Client reports store");
}

export async function listReports(): Promise<Report[]> {
  const reports = await readStore();
  return reports.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
}

export async function getReport(id: string): Promise<Report | null> {
  const reports = await readStore();
  return reports.find((r) => r.id === id) ?? null;
}

export async function createReport(input: GenerateReportInput): Promise<Report> {
  const report: Report = {
    id: secureId("report_"),
    clientName: input.clientName,
    dateRange: { start: input.dateStart, end: input.dateEnd },
    sections: [],
    createdAt: new Date().toISOString(),
    status: "generating",
  };
  return serialize(async () => {
    const reports = await readStore();
    reports.push(report);
    await writeStore(reports);
    return report;
  });
}

export async function updateReport(id: string, updates: Partial<Report>): Promise<Report | null> {
  return serialize(async () => {
    const reports = await readStore();
    const idx = reports.findIndex((r) => r.id === id);
    if (idx === -1) return null;
    const existing = reports[idx];
    if (!existing) return null;
    const next = { ...existing, ...updates };
    reports[idx] = next;
    await writeStore(reports);
    return next;
  });
}

export async function deleteReport(id: string): Promise<boolean> {
  return serialize(async () => {
    const reports = await readStore();
    const next = reports.filter((r) => r.id !== id);
    if (next.length === reports.length) return false;
    await writeStore(next);
    return true;
  });
}
