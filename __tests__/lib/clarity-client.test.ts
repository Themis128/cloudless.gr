import { afterEach, describe, expect, it, vi } from "vitest";

import { clarityEvent, clarityIdentify, clarityTag, clarityUpgrade } from "@/lib/clarity-client";

function grantConsent() {
  document.cookie = `cookieConsent=${encodeURIComponent(
    JSON.stringify({ analytics: true })
  )}; path=/`;
}

function denyConsent() {
  document.cookie = "cookieConsent=; max-age=0; path=/";
}

afterEach(() => {
  denyConsent();
  if (typeof window !== "undefined") {
    delete (window as { clarity?: unknown }).clarity;
  }
  vi.unstubAllGlobals();
});

describe("clarity-client", () => {
  it("no-ops without analytics consent", () => {
    const spy = vi.fn();
    (window as { clarity?: unknown }).clarity = spy;
    clarityEvent("contact_submit");
    clarityTag("locale", "en");
    clarityIdentify("user-1");
    clarityUpgrade("conversion");
    expect(spy).not.toHaveBeenCalled();
  });

  it("forwards calls to window.clarity when consent is granted", () => {
    grantConsent();
    const spy = vi.fn();
    (window as { clarity?: unknown }).clarity = spy;
    clarityEvent("contact_submit");
    clarityTag("locale", "en");
    clarityIdentify("user-1");
    clarityUpgrade("conversion");
    expect(spy).toHaveBeenNthCalledWith(1, "event", "contact_submit");
    expect(spy).toHaveBeenNthCalledWith(2, "set", "locale", "en");
    expect(spy).toHaveBeenNthCalledWith(3, "identify", "user-1");
    expect(spy).toHaveBeenNthCalledWith(4, "upgrade", "conversion");
  });

  it("buffers calls in a self-installed stub when the tag is not injected yet", () => {
    grantConsent();
    clarityEvent("purchase");
    const stub = window.clarity as ((...a: unknown[]) => void) & { q?: unknown[][] };
    expect(typeof stub).toBe("function");
    expect(stub.q).toContainEqual(["event", "purchase"]);
  });

  it("swallows errors thrown by the clarity stub", () => {
    grantConsent();
    (window as { clarity?: unknown }).clarity = () => {
      throw new Error("rate limited");
    };
    expect(() => clarityEvent("contact_submit")).not.toThrow();
  });

  it("no-ops during SSR (no window)", () => {
    vi.stubGlobal("window", undefined);
    expect(() => clarityEvent("contact_submit")).not.toThrow();
  });
});
