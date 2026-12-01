import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const mocks = vi.hoisted(() => ({
  trackClientEvent: vi.fn(),
  clarityEvent: vi.fn(),
  clarityUpgrade: vi.fn(),
  trackFunnelEvent: vi.fn(),
}));

vi.mock("@/lib/track-client-event", () => ({ trackClientEvent: mocks.trackClientEvent }));
vi.mock("@/lib/clarity-client", () => ({
  clarityEvent: mocks.clarityEvent,
  clarityUpgrade: mocks.clarityUpgrade,
}));
vi.mock("@/lib/funnel-client", () => ({ trackFunnelEvent: mocks.trackFunnelEvent }));

import { trackGa4Purchase } from "@/lib/ga4-ecommerce";

function stubStorage() {
  const store: Record<string, string> = {};
  vi.stubGlobal("sessionStorage", {
    getItem: (k: string) => store[k] ?? null,
    setItem: (k: string, v: string) => {
      store[k] = v;
    },
    removeItem: (k: string) => {
      delete store[k];
    },
  });
  return store;
}

beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(() => Promise.resolve({ ok: false }))
  );
});

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("trackGa4Purchase", () => {
  it("fires the GA4 purchase + Clarity event/upgrade, deduped per order", async () => {
    stubStorage();
    await trackGa4Purchase("cs_a");
    await trackGa4Purchase("cs_a");
    expect(mocks.trackClientEvent).toHaveBeenCalledTimes(1);
    expect(mocks.trackClientEvent).toHaveBeenCalledWith("purchase", {
      transaction_id: "cs_a",
    });
    expect(mocks.clarityEvent).toHaveBeenCalledTimes(1);
    expect(mocks.clarityEvent).toHaveBeenCalledWith("purchase");
    expect(mocks.clarityUpgrade).toHaveBeenCalledWith("purchase");
    expect(mocks.trackFunnelEvent).not.toHaveBeenCalled();
  });

  it("emits search_buy only when the session clicked a search result", async () => {
    const store = stubStorage();
    store["funnel_search_click"] = "p9";
    await trackGa4Purchase("cs_b");
    expect(mocks.trackFunnelEvent).toHaveBeenCalledWith("search_buy", {
      product_id: "p9",
      order_id: "cs_b",
    });
    expect(store["funnel_search_click"]).toBeUndefined();
  });

  it("tolerates sessionStorage failures around the funnel join", async () => {
    vi.stubGlobal("sessionStorage", {
      getItem: (k: string) =>
        k === "ga4_purchase_fired" ? null : (() => { throw new Error("denied"); })(),
      setItem: () => {},
      removeItem: () => {},
    });
    await trackGa4Purchase("cs_d");
    expect(mocks.clarityEvent).toHaveBeenCalledWith("purchase");
    expect(mocks.trackFunnelEvent).not.toHaveBeenCalled();
  });
});
