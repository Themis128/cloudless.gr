/**
 * Tests for getCloudflareCostSummary — live Cloudflare Billing API reads.
 * fetch is stubbed per-endpoint; env vars drive configured/unconfigured.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getCloudflareCostSummary } from "@/lib/cloudflare-cost";

const okJson = (result: unknown) =>
  ({
    ok: true,
    status: 200,
    json: async () => ({ success: true, result }),
  }) as Response;

const errJson = (status: number, message: string) =>
  ({
    ok: false,
    status,
    json: async () => ({ success: false, errors: [{ code: status, message }] }),
  }) as Response;

type Route = (url: string) => Response | Promise<Response>;

function stubFetch(route: Route) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => route(String(input)))
  );
}

const ENV_KEYS = [
  "CLOUDFLARE_BILLING_API_TOKEN",
  "CLOUDFLARE_API_TOKEN",
  "CLOUDFLARE_ACCOUNT_ID",
  "CF_ACCOUNT_ID",
] as const;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-10T12:00:00Z"));
  for (const k of ENV_KEYS) delete process.env[k];
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("getCloudflareCostSummary", () => {
  it("returns unconfigured when token or account id is missing", async () => {
    const out = await getCloudflareCostSummary();
    expect(out).toMatchObject({ configured: false, error: null, accountId: null });

    process.env.CLOUDFLARE_BILLING_API_TOKEN = "tok";
    const out2 = await getCloudflareCostSummary();
    expect(out2.configured).toBe(false);
  });

  it("aggregates usage, subscriptions, charges and billing period", async () => {
    process.env.CLOUDFLARE_BILLING_API_TOKEN = "tok";
    process.env.CLOUDFLARE_ACCOUNT_ID = "acct1";

    stubFetch((url) => {
      if (url.includes("/billable-usage/info"))
        return okJson({
          covered: true,
          subscriptions: [
            { billing_cycle_anchor_timestamp: "2026-11-15T00:00:00Z" },
            { billing_cycle_anchor_timestamp: "2026-10-15T00:00:00Z" },
          ],
        });
      if (url.includes("/subscriptions"))
        return okJson([
          {
            id: "sub1",
            rate_plan: { id: "pro", public_name: "Pro Plan" },
            component_values: [{ price: 20, value: 1 }],
            currency: "USD",
            current_period_end: "2026-12-14T23:59:59Z",
            frequency: "monthly",
          },
        ]);
      if (url.includes("/billing/history"))
        return okJson([
          {
            description: "December invoice",
            amount: 25,
            amount_to_pay: 0,
            currency: "USD",
            occurred_at: "2026-12-01T00:00:00Z",
            status: "paid",
          },
        ]);
      if (url.includes("/billable-usage"))
        return okJson([
          {
            ChargePeriodStart: "2026-12-09",
            BilledCost: 1.5,
            ServiceName: "Workers AI",
            BillingCurrency: "USD",
          },
          {
            ChargePeriodStart: "2026-12-10",
            BilledCost: 0.5,
            ServiceName: "R2",
            BillingCurrency: "USD",
          },
          {
            ChargePeriodStart: "2026-11-20",
            BilledCost: 2,
            ServiceName: "Workers AI",
            BillingCurrency: "USD",
          },
          // outside the 30d window and before the period anchor
          {
            ChargePeriodStart: "2026-11-05",
            BilledCost: 9,
            ServiceName: "Legacy",
            BillingCurrency: "USD",
          },
          // exactly on the exclusive 30d cutoff — excluded
          {
            ChargePeriodStart: "2026-11-10",
            BilledCost: 100,
            ServiceName: "Boundary",
            BillingCurrency: "USD",
          },
          // after period end AND after today — excluded from both windows
          {
            ChargePeriodStart: "2026-12-20",
            BilledCost: 50,
            ServiceName: "Future",
            BillingCurrency: "USD",
          },
          // zero-cost row is filtered
          {
            ChargePeriodStart: "2026-12-01",
            BilledCost: 0,
            ServiceName: "Free",
            BillingCurrency: "USD",
          },
          // no charge date — skipped
          { BilledCost: 3, ServiceName: "Undated" },
        ]);
      return errJson(404, "unexpected " + url);
    });

    const out = await getCloudflareCostSummary();

    expect(out.configured).toBe(true);
    expect(out.accountId).toBe("acct1");
    expect(out.covered).toBe(true);
    expect(out.error).toBeNull();
    // anchor day = 15 (latest ts) → period Nov 15 → Dec 14
    expect(out.currentPeriod).toEqual({
      start: "2026-11-15",
      end: "2026-12-14",
      total: 4,
      currency: "USD",
    });
    // 30d window: Nov 10 → Dec 10 → 1.5 + 0.5 + 2 = 4
    expect(out.total_30d).toBe(4);
    expect(out.yesterday).toBe(1.5); // Dec 9
    expect(out.topServices).toEqual([
      { service: "Workers AI", total: 3.5 },
      { service: "R2", total: 0.5 },
    ]);
    expect(out.topServices.map((s) => s.service)).not.toContain("Boundary");
    expect(out.topServices.map((s) => s.service)).not.toContain("Future");
    expect(out.dailyTrend).toHaveLength(30);
    expect(out.dailyTrend.at(-1)).toEqual({ cost_date: "2026-12-10", total: 0.5 });
    expect(out.subscriptions).toEqual([
      {
        id: "sub1",
        name: "Pro Plan",
        ratePlan: "pro",
        price: 20,
        currency: "USD",
        periodEnd: "2026-12-14T23:59:59Z",
        frequency: "monthly",
      },
    ]);
    expect(out.recentCharges).toEqual([
      {
        description: "December invoice",
        amount: 25,
        amountToPay: 0,
        currency: "USD",
        occurredAt: "2026-12-01T00:00:00Z",
        status: "paid",
      },
    ]);
  });

  it("maps a 403 on billable-usage/info to a Billing:Read hint and keeps subs/charges", async () => {
    process.env.CLOUDFLARE_API_TOKEN = "tok"; // fallback token var
    process.env.CF_ACCOUNT_ID = "acct2"; // fallback account var

    stubFetch((url) => {
      if (url.includes("/billable-usage/info")) return errJson(403, "Forbidden");
      if (url.includes("/subscriptions")) return okJson([{ id: "s", rate_plan: { id: "free" } }]);
      if (url.includes("/billing/history")) return okJson([]);
      return errJson(404, url);
    });

    const out = await getCloudflareCostSummary();
    expect(out.configured).toBe(true);
    expect(out.accountId).toBe("acct2");
    expect(out.error).toContain("Billing:Read");
    expect(out.subscriptions).toHaveLength(1);
    expect(out.recentCharges).toEqual([]);
  });

  it("reports covered=false for free-only accounts", async () => {
    process.env.CLOUDFLARE_BILLING_API_TOKEN = "tok";
    process.env.CLOUDFLARE_ACCOUNT_ID = "acct1";
    stubFetch((url) => {
      if (url.includes("/billable-usage/info")) return okJson({ covered: false });
      if (url.includes("/subscriptions")) return okJson([]);
      if (url.includes("/billing/history")) return okJson([]);
      return errJson(404, url);
    });
    const out = await getCloudflareCostSummary();
    expect(out.covered).toBe(false);
    expect(out.error).toContain("not covered");
  });

  it("surfaces a billable-usage failure as error with zeroed aggregates", async () => {
    process.env.CLOUDFLARE_BILLING_API_TOKEN = "tok";
    process.env.CLOUDFLARE_ACCOUNT_ID = "acct1";
    stubFetch((url) => {
      if (url.includes("/billable-usage/info")) return okJson({ covered: true });
      if (url.includes("/subscriptions")) return okJson([]);
      if (url.includes("/billing/history")) return okJson([]);
      if (url.includes("/billable-usage")) return errJson(500, "boom");
      return errJson(404, url);
    });
    const out = await getCloudflareCostSummary();
    expect(out.error).toContain("billable-usage: boom");
    expect(out.total_30d).toBe(0);
    expect(out.currentPeriod).toBeNull();
  });

  it("flags partial failures when subscriptions/history reject but usage succeeds", async () => {
    process.env.CLOUDFLARE_BILLING_API_TOKEN = "tok";
    process.env.CLOUDFLARE_ACCOUNT_ID = "acct1";
    stubFetch((url) => {
      if (url.includes("/billable-usage/info")) return okJson({ covered: true });
      if (url.includes("/subscriptions")) return errJson(403, "no subs");
      if (url.includes("/billing/history")) return errJson(500, "no hist");
      if (url.includes("/billable-usage")) return okJson([]);
      return errJson(404, url);
    });
    const out = await getCloudflareCostSummary();
    expect(out.error).toMatch(/^partial: /);
    expect(out.configured).toBe(true);
  });

  it("handles a billing anchor on the 31st across short months", async () => {
    process.env.CLOUDFLARE_BILLING_API_TOKEN = "tok";
    process.env.CLOUDFLARE_ACCOUNT_ID = "acct1";
    stubFetch((url) => {
      if (url.includes("/billable-usage/info"))
        return okJson({
          covered: true,
          subscriptions: [{ billing_cycle_anchor_timestamp: "2026-10-31T00:00:00Z" }],
        });
      if (url.includes("/subscriptions")) return okJson([]);
      if (url.includes("/billing/history")) return okJson([]);
      if (url.includes("/billable-usage"))
        return okJson([
          {
            ChargePeriodStart: "2026-12-01",
            BilledCost: 5,
            ServiceName: "Workers",
            BillingCurrency: "USD",
          },
        ]);
      return errJson(404, url);
    });
    const out = await getCloudflareCostSummary();
    // anchor day 31 → Nov has 30 days → period Nov 30 → Dec 31
    expect(out.currentPeriod).toMatchObject({
      start: "2026-11-30",
      end: "2026-12-30",
      total: 5,
    });
  });

  it("ignores anchors from subscriptions that already ended", async () => {
    process.env.CLOUDFLARE_BILLING_API_TOKEN = "tok";
    process.env.CLOUDFLARE_ACCOUNT_ID = "acct1";
    stubFetch((url) => {
      if (url.includes("/billable-usage/info"))
        return okJson({
          covered: true,
          subscriptions: [
            // ended subscription with a later anchor — must not win
            {
              billing_cycle_anchor_timestamp: "2026-12-05T00:00:00Z",
              end_timestamp: "2026-11-01T00:00:00Z",
            },
            {
              billing_cycle_anchor_timestamp: "2026-11-15T00:00:00Z",
              end_timestamp: null,
            },
            // unparseable end_timestamp → treated as still active, but its
            // older anchor loses the sort anyway
            {
              billing_cycle_anchor_timestamp: "2026-10-20T00:00:00Z",
              end_timestamp: "not-a-date",
            },
          ],
        });
      if (url.includes("/subscriptions")) return okJson([]);
      if (url.includes("/billing/history")) return okJson([]);
      if (url.includes("/billable-usage")) return okJson([]);
      return errJson(404, url);
    });
    const out = await getCloudflareCostSummary();
    // active anchor is the 15th → period Nov 15 → Dec 14 (not Dec 5 anchor)
    expect(out.currentPeriod).toMatchObject({ start: "2026-11-15", end: "2026-12-14" });
  });

  it("uses BillingPeriodStart when ChargePeriodStart is absent", async () => {
    process.env.CLOUDFLARE_BILLING_API_TOKEN = "tok";
    process.env.CLOUDFLARE_ACCOUNT_ID = "acct1";
    stubFetch((url) => {
      if (url.includes("/billable-usage/info")) return okJson({ covered: true });
      if (url.includes("/subscriptions")) return okJson([]);
      if (url.includes("/billing/history")) return okJson([]);
      if (url.includes("/billable-usage"))
        return okJson([
          {
            BillingPeriodStart: "2026-12-08T00:00:00Z",
            BilledCost: 7,
            ServiceFamilyName: "CDN",
          },
        ]);
      return errJson(404, url);
    });
    const out = await getCloudflareCostSummary();
    expect(out.total_30d).toBe(7);
    expect(out.topServices[0].service).toBe("CDN");
  });
});
