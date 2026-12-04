import { describe, it, expect, beforeEach } from "vitest";
import { rateLimit, getClientIp, resetRateLimitStore } from "@/lib/rate-limit";

describe("rateLimit", () => {
  beforeEach(() => {
    resetRateLimitStore();
  });

  it("allows requests under the limit", () => {
    const result = rateLimit("test-key", 3, 60_000);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.remaining).toBe(2);
  });

  it("tracks remaining count correctly", () => {
    rateLimit("key", 5, 60_000);
    rateLimit("key", 5, 60_000);
    const result = rateLimit("key", 5, 60_000);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.remaining).toBe(2);
  });

  it("blocks requests at the limit", () => {
    rateLimit("block-key", 2, 60_000);
    rateLimit("block-key", 2, 60_000);
    const result = rateLimit("block-key", 2, 60_000);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.response.status).toBe(429);
  });

  it("429 response has Retry-After header", async () => {
    rateLimit("hdr-key", 1, 60_000);
    rateLimit("hdr-key", 1, 60_000);
    const result = rateLimit("hdr-key", 1, 60_000);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.response.headers.get("Retry-After")).toBe("60");
      expect(result.response.headers.get("X-RateLimit-Limit")).toBe("1");
      expect(result.response.headers.get("X-RateLimit-Remaining")).toBe("0");
    }
  });

  it("uses separate counters per key", () => {
    rateLimit("key-a", 1, 60_000);
    rateLimit("key-a", 1, 60_000); // over limit for a
    const resultB = rateLimit("key-b", 1, 60_000); // b is fresh
    expect(resultB.ok).toBe(true);
  });

  it("resets cleanly via resetRateLimitStore", () => {
    rateLimit("reset-key", 1, 60_000);
    rateLimit("reset-key", 1, 60_000); // over limit
    resetRateLimitStore();
    const result = rateLimit("reset-key", 1, 60_000); // should be allowed again
    expect(result.ok).toBe(true);
  });
});

describe("rateLimit — cost parameter", () => {
  beforeEach(() => {
    resetRateLimitStore();
  });

  it("charges multiple tokens atomically", () => {
    const result = rateLimit("cost-key", 5, 60_000, 3);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.remaining).toBe(2);
  });

  it("rejects when cost exceeds remaining capacity WITHOUT consuming tokens", () => {
    rateLimit("cost-cap", 5, 60_000, 4); // 1 remaining
    const rejected = rateLimit("cost-cap", 5, 60_000, 2);
    expect(rejected.ok).toBe(false);
    // The rejected batch must not have consumed the last token —
    // a cost-1 request still fits.
    const single = rateLimit("cost-cap", 5, 60_000, 1);
    expect(single.ok).toBe(true);
  });

  it("rejects cost larger than the limit outright", () => {
    const result = rateLimit("cost-big", 3, 60_000, 10);
    expect(result.ok).toBe(false);
  });

  it("treats cost < 1 as 1", () => {
    const result = rateLimit("cost-zero", 3, 60_000, 0);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.remaining).toBe(2);
  });
});

describe("getClientIp", () => {
  it("extracts first IP from X-Forwarded-For", () => {
    const req = new Request("http://localhost/", {
      headers: { "X-Forwarded-For": "203.0.113.5, 10.0.0.1" },
    });
    expect(getClientIp(req)).toBe("203.0.113.5");
  });

  it("falls back to 'unknown' when header is absent", () => {
    const req = new Request("http://localhost/");
    expect(getClientIp(req)).toBe("unknown");
  });
});
