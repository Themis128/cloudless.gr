import { describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";

const mockGetToken = vi.fn();
vi.mock("next-auth/jwt", () => ({ getToken: (opts: unknown) => mockGetToken(opts) }));

vi.mock("next-intl/middleware", () => ({
  default: () => (_request: NextRequest) => NextResponse.next(),
}));

import { proxy } from "@/proxy";

const req = (p: string) =>
  new NextRequest(`http://localhost:4000${p}`, {
    // cloudless2 marks public edge traffic with X-Cloudless-* headers.
    // cloudflared may overwrite X-Forwarded-Host, so it cannot be the sole
    // signal. Requests without the edge marker are direct-origin hits.
    headers: {
      "x-forwarded-for": "1.2.3.4",
      "x-cloudless-edge-proxy": "pi-tunnel-proxy",
      "x-cloudless-public-host": "cloudless.gr",
    },
  });

describe("proxy thin-shell noindex", () => {
  it("sets X-Robots-Tag on admin shell", async () => {
    mockGetToken.mockResolvedValue(null);
    const res = await proxy(req("/en/admin/socialauto"));
    expect(res?.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
  });
  it("sets X-Robots-Tag on auth shell without locale", async () => {
    mockGetToken.mockResolvedValue(null);
    const res = await proxy(req("/auth/login"));
    expect(res?.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
  });
  it("leaves public pages indexable", async () => {
    mockGetToken.mockResolvedValue(null);
    const res = await proxy(req("/en/services"));
    expect(res?.headers.get("X-Robots-Tag")).toBeNull();
  });
  it("noindexes direct-origin hits when cloudflared overwrites X-Forwarded-Host", async () => {
    mockGetToken.mockResolvedValue(null);
    const res = await proxy(
      new NextRequest("http://pi-origin.cloudless.gr/en/services", {
        headers: {
          "x-forwarded-for": "1.2.3.4",
          "x-forwarded-proto": "https",
          "x-forwarded-host": "pi-origin.cloudless.gr",
        },
      })
    );
    expect(res?.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
  });

  it("does not noindex public traffic even when Host and X-Forwarded-Host match", async () => {
    mockGetToken.mockResolvedValue(null);
    const res = await proxy(
      new NextRequest("http://pi-origin.cloudless.gr/en/services", {
        headers: {
          "x-forwarded-for": "1.2.3.4",
          "x-forwarded-proto": "https",
          "x-forwarded-host": "pi-origin.cloudless.gr",
          "x-cloudless-edge-proxy": "pi-tunnel-proxy",
          "x-cloudless-public-host": "cloudless.gr",
        },
      })
    );
    expect(res?.headers.get("X-Robots-Tag")).toBeNull();
  });

  it("noindexes direct-origin hits without x-forwarded-host", async () => {
    mockGetToken.mockResolvedValue(null);
    const res = await proxy(
      new NextRequest("http://localhost:4000/en/services", {
        headers: { "x-forwarded-for": "1.2.3.4" },
      })
    );
    expect(res?.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
  });
});
