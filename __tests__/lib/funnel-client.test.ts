import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("@/lib/search-funnel", () => ({}));

import { getFunnelSessionId, trackFunnelEvent } from "@/lib/funnel-client";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("getFunnelSessionId", () => {
  it("returns anon_ prefix when sessionStorage is undefined", () => {
    const original = globalThis.sessionStorage;
    Object.defineProperty(globalThis, "sessionStorage", { value: undefined, configurable: true });
    const id = getFunnelSessionId();
    expect(id.startsWith("anon_")).toBe(true);
    Object.defineProperty(globalThis, "sessionStorage", { value: original, configurable: true });
  });

  it("returns a non-empty string in normal env", () => {
    const store: Record<string, string> = {};
    const mockStorage = {
      getItem: (k: string) => store[k] ?? null,
      setItem: (k: string, v: string) => { store[k] = v; },
    };
    vi.stubGlobal("sessionStorage", mockStorage);
    const id = getFunnelSessionId();
    expect(typeof id).toBe("string");
    expect(id.length).toBeGreaterThan(0);
  });

  it("returns the same id on second call (session-stable)", () => {
    const store: Record<string, string> = {};
    const mockStorage = {
      getItem: (k: string) => store[k] ?? null,
      setItem: (k: string, v: string) => { store[k] = v; },
    };
    vi.stubGlobal("sessionStorage", mockStorage);
    const id1 = getFunnelSessionId();
    const id2 = getFunnelSessionId();
    expect(id1).toBe(id2);
  });
});

describe("trackFunnelEvent", () => {
  it("is a no-op when fetch is not available", () => {
    const origFetch = globalThis.fetch;
    Object.defineProperty(globalThis, "fetch", { value: undefined, configurable: true });
    expect(() => trackFunnelEvent("search_query" as never, {})).not.toThrow();
    Object.defineProperty(globalThis, "fetch", { value: origFetch, configurable: true });
  });

  it("is a no-op when no analytics consent", () => {
    const mockFetch = vi.fn();
    vi.stubGlobal("fetch", mockFetch);
    Object.defineProperty(globalThis, "document", {
      value: { cookie: "" },
      configurable: true,
    });
    trackFunnelEvent("search_query" as never, {});
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("fires fetch when consent is granted", () => {
    const mockFetch = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal("fetch", mockFetch);
    const cookieValue = encodeURIComponent(JSON.stringify({ analytics: true }));
    Object.defineProperty(globalThis, "document", {
      value: { cookie: `cookieConsent=${cookieValue}` },
      configurable: true,
    });
    trackFunnelEvent("search_query" as never, { q: "test" });
    expect(mockFetch).toHaveBeenCalledOnce();
    const [url, init] = mockFetch.mock.lastCall as [string, RequestInit];
    expect(url).toBe("/api/analytics/track");
    expect((init as { method: string }).method).toBe("POST");
  });
});

describe("trackFunnelEvent search_click marker", () => {
  function grantConsent() {
    document.cookie = `cookieConsent=${encodeURIComponent(
      JSON.stringify({ analytics: true })
    )}; path=/`;
  }

  it("stamps funnel_search_click with the clicked product", () => {
    grantConsent();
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
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve({ ok: true }))
    );
    trackFunnelEvent("search_click", { product_id: "p9" });
    expect(store["funnel_search_click"]).toBe("p9");
    document.cookie = "cookieConsent=; max-age=0; path=/";
  });

  it("does not stamp the marker for other event types", () => {
    grantConsent();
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
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve({ ok: true }))
    );
    trackFunnelEvent("search_query", { query: "vps" });
    expect(store["funnel_search_click"]).toBeUndefined();
    document.cookie = "cookieConsent=; max-age=0; path=/";
  });

  it("ignores sessionStorage failures when stamping the marker", () => {
    grantConsent();
    vi.stubGlobal("sessionStorage", {
      getItem: () => null,
      setItem: () => {
        throw new Error("denied");
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve({ ok: true }))
    );
    expect(() => trackFunnelEvent("search_click", { product_id: "p1" })).not.toThrow();
    document.cookie = "cookieConsent=; max-age=0; path=/";
  });
});
