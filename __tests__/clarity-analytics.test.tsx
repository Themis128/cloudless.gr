import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@testing-library/react";
import ClarityAnalytics from "@/components/ClarityAnalytics";
import { CookieConsentContext, type CookieConsentState } from "@/context/CookieConsentContext";

const authRef = vi.hoisted(() => ({
  current: { user: null, isLoading: false } as {
    user: { username: string } | null;
    isLoading?: boolean;
  },
}));

vi.mock("@/context/AuthContext", () => ({
  useAuth: () => authRef.current,
}));

vi.mock("next/navigation", () => ({
  usePathname: () => "/en/store",
}));

function makeConsent(analytics: boolean): CookieConsentState {
  return {
    hasConsented: true,
    preferences: { necessary: true, analytics, marketing: false },
    bannerVisible: false,
    settingsVisible: false,
    acceptAll: vi.fn(),
    rejectAll: vi.fn(),
    savePreferences: vi.fn(),
    openSettings: vi.fn(),
    closeSettings: vi.fn(),
  };
}

function Wrapper({ analytics }: { analytics: boolean }) {
  return (
    <CookieConsentContext value={makeConsent(analytics)}>
      <ClarityAnalytics />
    </CookieConsentContext>
  );
}

describe("ClarityAnalytics", () => {
  beforeEach(() => {
    authRef.current = { user: null, isLoading: false };
    vi.stubEnv("NEXT_PUBLIC_CLARITY_PROJECT_ID", "testproject123");
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllEnvs();
    document.head.querySelectorAll('script[src*="clarity.ms"]').forEach((s) => s.remove());
    // @ts-expect-error – cleaning up globals
    delete window.clarity;
  });

  it("does not inject the clarity script without analytics consent", () => {
    render(<Wrapper analytics={false} />);
    expect(document.head.querySelector('script[src*="clarity.ms"]')).toBeNull();
  });

  it("injects the clarity.ms tag after analytics consent", () => {
    render(<Wrapper analytics={true} />);
    const script = document.head.querySelector(
      'script[src*="clarity.ms"]'
    ) as HTMLScriptElement | null;
    expect(script).not.toBeNull();
    expect(script!.src).toBe("https://www.clarity.ms/tag/testproject123");
    expect(script!.async).toBe(true);
    expect(typeof window.clarity).toBe("function");
  });

  it("calls clarity consentv2 with granular grant state", () => {
    render(<Wrapper analytics={true} />);
    const q = (window.clarity as { q?: unknown[][] }).q ?? [];
    expect(q).toContainEqual(["consentv2", { ad_Storage: "denied", analytics_Storage: "granted" }]);
  });

  it("injects when consent is granted after initial render", () => {
    const { rerender } = render(<Wrapper analytics={false} />);
    expect(document.head.querySelector('script[src*="clarity.ms"]')).toBeNull();
    rerender(<Wrapper analytics={true} />);
    expect(document.head.querySelector('script[src*="clarity.ms"]')).not.toBeNull();
  });

  it("does nothing until the consent cookie is read", () => {
    render(
      <CookieConsentContext value={{ ...makeConsent(true), hasConsented: false }}>
        <ClarityAnalytics />
      </CookieConsentContext>
    );
    expect(document.head.querySelector('script[src*="clarity.ms"]')).toBeNull();
    expect(window.clarity).toBeUndefined();
  });

  it("does not inject when the project id is unset", () => {
    vi.stubEnv("NEXT_PUBLIC_CLARITY_PROJECT_ID", "");
    render(<Wrapper analytics={true} />);
    expect(document.head.querySelector('script[src*="clarity.ms"]')).toBeNull();
  });

  it("tags page_type home on the root and locale roots", () => {
    window.history.pushState({}, "", "/el");
    render(<Wrapper analytics={true} />);
    const q = (window.clarity as { q?: unknown[][] }).q ?? [];
    expect(q).toContainEqual(["set", "page_type", "home"]);
    expect(q).toContainEqual(["set", "logged_in", "no"]);
  });

  it("tags page_type with the locale prefix stripped", () => {
    window.history.pushState({}, "", "/fr/services/cloud-migration");
    render(<Wrapper analytics={true} />);
    const q = (window.clarity as { q?: unknown[][] }).q ?? [];
    expect(q).toContainEqual(["set", "page_type", "services"]);
  });

  it("tags page_type other for unmapped paths", () => {
    window.history.pushState({}, "", "/some/random/path");
    render(<Wrapper analytics={true} />);
    const q = (window.clarity as { q?: unknown[][] }).q ?? [];
    expect(q).toContainEqual(["set", "page_type", "other"]);
  });

  it("identifies the session with the username when logged in", () => {
    authRef.current = { user: { username: "themis" } };
    render(<Wrapper analytics={true} />);
    const q = (window.clarity as { q?: unknown[][] }).q ?? [];
    expect(q).toContainEqual(["set", "logged_in", "yes"]);
    expect(q).toContainEqual(["identify", "themis"]);
    authRef.current = { user: null };
  });

  it("re-tags page_type from the current pathname", () => {
    // clarityTag is consent-gated on the cookieConsent cookie, not the
    // provider — grant it so the tag call goes through.
    document.cookie = `cookieConsent=${encodeURIComponent(
      JSON.stringify({ analytics: true })
    )}; path=/`;
    render(<Wrapper analytics={true} />);
    const q = (window.clarity as { q?: unknown[][] }).q ?? [];
    expect(q).toContainEqual(["set", "page_type", "store"]);
  });

  it("skips auth tags while the session is still resolving", () => {
    authRef.current = { user: { username: "u1" }, isLoading: true };
    render(<Wrapper analytics={true} />);
    const q = (window.clarity as { q?: unknown[][] }).q ?? [];
    expect(q.some((x) => x[0] === "set" && x[1] === "logged_in")).toBe(false);
    expect(q.some((x) => x[0] === "identify")).toBe(false);
  });

  it("tags logged_in and identifies the user once auth resolves", () => {
    authRef.current = { user: { username: "u1" }, isLoading: false };
    render(<Wrapper analytics={true} />);
    const q = (window.clarity as { q?: unknown[][] }).q ?? [];
    expect(q).toContainEqual(["set", "logged_in", "yes"]);
    expect(q).toContainEqual(["identify", "u1"]);
  });
});
