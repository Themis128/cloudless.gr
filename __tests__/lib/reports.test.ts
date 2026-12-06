import { describe, it, expect } from "vitest";
import { listReports, getReport, createReport, updateReport, deleteReport } from "@/lib/reports";

describe("reports (in-memory store)", () => {
  it("listReports returns an array", async () => {
    expect(Array.isArray(await listReports())).toBe(true);
  });

  it("getReport returns null for unknown id", async () => {
    expect(await getReport("nonexistent-id")).toBeNull();
  });

  it("createReport adds a report and it can be retrieved", async () => {
    const report = await createReport({
      clientName: "Acme",
      dateStart: "2026-01-01",
      dateEnd: "2026-01-31",
    });
    expect(report.id).toBeTruthy();
    expect(report.clientName).toBe("Acme");
    expect(report.status).toBe("generating");

    const found = await getReport(report.id);
    expect(found?.id).toBe(report.id);
  });

  it("updateReport returns null for unknown id", async () => {
    expect(await updateReport("nonexistent-id", { status: "complete" })).toBeNull();
  });

  it("deleteReport returns false for unknown id", async () => {
    expect(await deleteReport("nonexistent-id")).toBe(false);
  });
});

describe("reports (persistence fallback paths)", () => {
  it("listReports falls back to empty when the stored blob is not an array", async () => {
    const { writeJsonConfig } = await import("@/lib/app-config-json");
    await writeJsonConfig("CLIENT_REPORTS_JSON", "corrupt-not-an-array");
    const reports = await listReports();
    expect(Array.isArray(reports)).toBe(true);
    await writeJsonConfig("CLIENT_REPORTS_JSON", []);
  });

  it("caps the store at 200 newest reports", async () => {
    const { writeJsonConfig, readJsonConfig } = await import("@/lib/app-config-json");
    await writeJsonConfig("CLIENT_REPORTS_JSON", []);
    const many = [];
    for (let i = 0; i < 205; i++) {
      many.push({
        id: `report_bulk_${i}`,
        clientName: "Bulk",
        dateRange: { start: "2026-01-01", end: "2026-01-31" },
        sections: [],
        createdAt: new Date(2026, 0, 1, 0, i).toISOString(),
        status: "ready",
      });
    }
    await writeJsonConfig("CLIENT_REPORTS_JSON", many);
    await createReport({
      clientName: "Cap",
      dateStart: "2026-01-01",
      dateEnd: "2026-01-31",
    });
    const stored = await readJsonConfig<unknown[]>("CLIENT_REPORTS_JSON", []);
    expect(stored.length).toBeLessThanOrEqual(200);
    await writeJsonConfig("CLIENT_REPORTS_JSON", []);
  });
});
