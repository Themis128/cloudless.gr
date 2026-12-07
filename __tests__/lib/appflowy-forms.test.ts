import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/appflowy", () => ({
  isAppFlowyConfigured: vi.fn().mockResolvedValue(false),
  getWorkspaceFolder: vi.fn().mockResolvedValue(null),
  createPage: vi.fn().mockResolvedValue(null),
  listAllWorkspaces: vi.fn().mockResolvedValue([{ workspace_id: "ws1" }]),
  listAllViewsDeep: vi.fn().mockResolvedValue([]),
  updateViewName: vi.fn().mockResolvedValue(true),
  getDocument: vi.fn().mockResolvedValue({}),
  extractDocText: vi.fn().mockResolvedValue(""),
  appendBlockToPage: vi.fn().mockResolvedValue(true),
}));
vi.mock("@/lib/ssm-config", () => ({ getConfig: vi.fn().mockResolvedValue({}) }));

import { saveSubmission, listSubmissions, updateSubmissionStatus } from "@/lib/appflowy-forms";

describe("appflowy-forms (not configured)", () => {
  it("saveSubmission returns null when AppFlowy is not configured", async () => {
    const result = await saveSubmission({
      name: "Alice",
      email: "alice@example.com",
      message: "Hello",
    });
    expect(result).toBeNull();
  });

  it("listSubmissions returns [] when not configured", async () => {
    expect(await listSubmissions()).toEqual([]);
  });

  it("updateSubmissionStatus returns false when not configured", async () => {
    expect(await updateSubmissionStatus("id1", "resolved")).toBe(false);
  });
});

describe("appflowy-forms status lifecycle (title-encoded)", () => {
  it("renames the page with the [In Review] marker", async () => {
    const appflowy = await import("@/lib/appflowy");
    (appflowy.isAppFlowyConfigured as ReturnType<typeof vi.fn>).mockResolvedValueOnce(true);
    (appflowy.listAllViewsDeep as ReturnType<typeof vi.fn>).mockResolvedValueOnce([
      { view_id: "p1", name: "[Contact] Alice - alice@example.com" },
    ]);
    await expect(updateSubmissionStatus("p1", "In Review")).resolves.toBe(true);
    expect(appflowy.updateViewName).toHaveBeenCalledWith(
      "ws1",
      "p1",
      "[Contact] [In Review] Alice - alice@example.com"
    );
  });

  it("swaps an existing marker instead of stacking it", async () => {
    const appflowy = await import("@/lib/appflowy");
    (appflowy.isAppFlowyConfigured as ReturnType<typeof vi.fn>).mockResolvedValueOnce(true);
    (appflowy.listAllViewsDeep as ReturnType<typeof vi.fn>).mockResolvedValueOnce([
      { view_id: "p2", name: "[Contact] [In Review] Bob - bob@example.com" },
    ]);
    await expect(updateSubmissionStatus("p2", "Done")).resolves.toBe(true);
    expect(appflowy.updateViewName).toHaveBeenCalledWith(
      "ws1",
      "p2",
      "[Contact] [Done] Bob - bob@example.com"
    );
  });

  it("strips the marker when moved back to New", async () => {
    const appflowy = await import("@/lib/appflowy");
    (appflowy.isAppFlowyConfigured as ReturnType<typeof vi.fn>).mockResolvedValueOnce(true);
    (appflowy.listAllViewsDeep as ReturnType<typeof vi.fn>).mockResolvedValueOnce([
      { view_id: "p3", name: "[Contact] [Done] Carol - carol@example.com" },
    ]);
    await expect(updateSubmissionStatus("p3", "New")).resolves.toBe(true);
    expect(appflowy.updateViewName).toHaveBeenCalledWith(
      "ws1",
      "p3",
      "[Contact] Carol - carol@example.com"
    );
  });

  it("returns false for a view without a submission prefix", async () => {
    const appflowy = await import("@/lib/appflowy");
    (appflowy.isAppFlowyConfigured as ReturnType<typeof vi.fn>).mockResolvedValueOnce(true);
    (appflowy.listAllViewsDeep as ReturnType<typeof vi.fn>).mockResolvedValueOnce([
      { view_id: "p9", name: "Random editorial page" },
    ]);
    // The status lives in the [Contact]/[Subscribe] title prefix — a view
    // without one is not a submission, and reporting success would be a lie.
    await expect(updateSubmissionStatus("p9", "Done")).resolves.toBe(false);
    expect(appflowy.updateViewName).not.toHaveBeenCalled();
  });

  it("is a no-op success when status is unchanged", async () => {
    const appflowy = await import("@/lib/appflowy");
    (appflowy.isAppFlowyConfigured as ReturnType<typeof vi.fn>).mockResolvedValueOnce(true);
    (appflowy.listAllViewsDeep as ReturnType<typeof vi.fn>).mockResolvedValueOnce([
      { view_id: "p4", name: "[Contact] Dan - dan@example.com" },
    ]);
    (appflowy.updateViewName as ReturnType<typeof vi.fn>).mockClear();
    await expect(updateSubmissionStatus("p4", "New")).resolves.toBe(true);
    expect(appflowy.updateViewName).not.toHaveBeenCalled();
  });

  it("returns false when the view does not exist", async () => {
    const appflowy = await import("@/lib/appflowy");
    (appflowy.isAppFlowyConfigured as ReturnType<typeof vi.fn>).mockResolvedValueOnce(true);
    (appflowy.listAllViewsDeep as ReturnType<typeof vi.fn>).mockResolvedValueOnce([]);
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(updateSubmissionStatus("missing", "Done")).resolves.toBe(false);
    spy.mockRestore();
  });
});

describe("listSubmissions title-derived status", () => {
  it("reads status from title markers, defaulting bare titles to New", async () => {
    const appflowy = await import("@/lib/appflowy");
    (appflowy.isAppFlowyConfigured as ReturnType<typeof vi.fn>).mockResolvedValueOnce(true);
    (appflowy.listAllViewsDeep as ReturnType<typeof vi.fn>).mockResolvedValueOnce([
      { view_id: "v1", name: "[Contact] New Lead - new@x.com", last_edited_time: "2026-12-01" },
      { view_id: "v2", name: "[Contact] [Done] Old - old@x.com", last_edited_time: "2026-11-01" },
      {
        view_id: "v3",
        name: "[Contact] [In Review] Mid - mid@x.com",
        last_edited_time: "2026-11-15",
      },
    ]);
    const subs = await listSubmissions(10);
    expect(subs).toHaveLength(3);
    const byId = Object.fromEntries(subs.map((s) => [s.id, s.status]));
    expect(byId).toEqual({ v1: "New", v2: "Done", v3: "In Review" });
  });
});
