/**
 * Cloudflare cost analytics for `/admin/cost`.
 *
 * Live read path against the Cloudflare API (account scope):
 *   - GET /accounts/{id}/billable-usage/info      → coverage + billing anchors
 *   - GET /accounts/{id}/billable-usage           → FOCUS usage/cost rows
 *   - GET /accounts/{id}/subscriptions            → active plans + prices
 *   - GET /accounts/{id}/billing/history          → recent invoice charges
 *
 * Requires an API token with Account → Billing:Read. Resolution order:
 *   CLOUDFLARE_BILLING_API_TOKEN → CLOUDFLARE_API_TOKEN
 *   CLOUDFLARE_ACCOUNT_ID → CF_ACCOUNT_ID
 *
 * All failures degrade to `{ configured, error }` — the route never 502s on
 * Cloudflare billing; the AWS snapshot keeps rendering regardless.
 */

const CF_API = "https://api.cloudflare.com/client/v4";
const USAGE_LOOKBACK_DAYS = 45; // must include the billing-cycle anchor day

export interface CfServiceTotal {
  service: string;
  total: number;
}

export interface CfDailyTotal {
  cost_date: string;
  total: number;
}

export interface CfSubscription {
  id: string;
  name: string;
  ratePlan: string | null;
  price: number | null;
  currency: string | null;
  periodEnd: string | null;
  /** Billing frequency from the API: weekly | monthly | quarterly | yearly. */
  frequency: string | null;
}

export interface CfCharge {
  description: string | null;
  amount: number;
  amountToPay: number | null;
  currency: string;
  occurredAt: string | null;
  status: string | null;
}

export interface CloudflareCostSummary {
  configured: boolean;
  error: string | null;
  accountId: string | null;
  covered: boolean | null;
  currentPeriod: { start: string; end: string; total: number; currency: string } | null;
  total_30d: number;
  yesterday: number;
  topServices: CfServiceTotal[];
  dailyTrend: CfDailyTotal[];
  subscriptions: CfSubscription[];
  recentCharges: CfCharge[];
}

interface CfEnvelope<T> {
  success?: boolean;
  errors?: { code?: number; message?: string }[];
  result?: T;
}

interface FocusUsageRow {
  BilledCost?: number | null;
  BillingCurrency?: string | null;
  BillingPeriodStart?: string | null;
  ChargePeriodStart?: string | null;
  ServiceName?: string | null;
  ServiceFamilyName?: string | null;
  ChargeDescription?: string | null;
}

interface CfSubscriptionRaw {
  id?: string;
  frequency?: string | null;
  rate_plan?: { id?: string; public_name?: string | null; name?: string | null } | null;
  component_values?: { display_name?: string; price?: number; value?: number }[] | null;
  currency?: string | null;
  current_period_end?: string | null;
}

interface CfBillingItem {
  description?: string | null;
  amount?: number | null;
  amount_to_pay?: number | null;
  currency?: string | null;
  occurred_at?: string | null;
  status?: string | null;
}

interface CfUsageInfo {
  covered?: boolean;
  subscriptions?: { billing_cycle_anchor_timestamp?: string; end_timestamp?: string | null }[];
}

function empty(error: string | null = null, configured = false): CloudflareCostSummary {
  return {
    configured,
    error,
    accountId: null,
    covered: null,
    currentPeriod: null,
    total_30d: 0,
    yesterday: 0,
    topServices: [],
    dailyTrend: [],
    subscriptions: [],
    recentCharges: [],
  };
}

function isoDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/** Day-of-month of the billing anchor clamped to the days that month has. */
function anchorDayInMonth(anchorDay: number, year: number, month: number): number {
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return Math.min(Math.max(anchorDay, 1), lastDay);
}

/** Most recent billing-cycle anchor date at or before `today`. */
function periodStartForAnchor(anchorDay: number, today: Date): Date {
  const y = today.getUTCFullYear();
  const m = today.getUTCMonth();
  for (let back = 0; back < 3; back += 1) {
    const monthIndex = m - back;
    const candidate = new Date(Date.UTC(y, monthIndex, anchorDayInMonth(anchorDay, y, monthIndex)));
    if (candidate.getTime() <= today.getTime()) return candidate;
  }
  // Unreachable in practice (today always matches its own month) — safe fallback.
  return new Date(Date.UTC(y, m, anchorDayInMonth(anchorDay, y, m)));
}

async function cfGet<T>(token: string, path: string): Promise<T> {
  const res = await fetch(`${CF_API}${path}`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(15_000),
  });
  const body = (await res.json().catch(() => null)) as CfEnvelope<T> | null;
  if (!res.ok) {
    const msg = body?.errors?.[0]?.message ?? `HTTP ${res.status}`;
    const err = new Error(msg) as Error & { status?: number };
    err.status = res.status;
    throw err;
  }
  if (body?.success === false) {
    throw new Error(body.errors?.[0]?.message ?? "cloudflare api error");
  }
  return (body?.result ?? []) as T;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function mapSubscriptions(raw: CfSubscriptionRaw[]): CfSubscription[] {
  return raw
    .filter((s) => s?.id)
    .map((s) => {
      const priced = (s.component_values ?? []).filter(
        (c) => typeof c.price === "number" && c.price > 0
      );
      const price =
        priced.length > 0
          ? round2(priced.reduce((sum, c) => sum + (c.price ?? 0) * (c.value ?? 1), 0))
          : null;
      return {
        id: s.id as string,
        name: s.rate_plan?.public_name || s.rate_plan?.name || s.rate_plan?.id || "subscription",
        ratePlan: s.rate_plan?.id ?? null,
        price,
        currency: s.currency ?? null,
        periodEnd: s.current_period_end ?? null,
        frequency: s.frequency ?? null,
      };
    });
}

function mapCharges(items: CfBillingItem[]): CfCharge[] {
  return items
    .filter((i) => i && typeof i.amount === "number")
    .map((i) => ({
      description: i.description ?? null,
      amount: round2(i.amount ?? 0),
      amountToPay: typeof i.amount_to_pay === "number" ? round2(i.amount_to_pay) : null,
      currency: i.currency ?? "USD",
      occurredAt: i.occurred_at ?? null,
      status: i.status ?? null,
    }));
}

/** Most recent billing_cycle_anchor_timestamp across active info subscriptions. */
function latestAnchorTs(info: CfUsageInfo, today: Date): string | undefined {
  const now = today.getTime();
  return (info.subscriptions ?? [])
    .filter((s) => {
      if (!s.billing_cycle_anchor_timestamp) return false;
      // Skip subscriptions that already ended — they can't anchor a live period.
      if (s.end_timestamp) {
        const end = new Date(s.end_timestamp).getTime();
        if (!Number.isNaN(end) && end < now) return false;
      }
      return true;
    })
    .map((s) => s.billing_cycle_anchor_timestamp as string)
    .sort((a, b) => a.localeCompare(b))
    .at(-1);
}

/** Current billing period [start, end] derived from the cycle anchor. */
function billingPeriod(
  anchorTs: string | undefined,
  today: Date
): { start: Date; end: Date } | null {
  if (!anchorTs) return null;
  const anchorDay = new Date(anchorTs).getUTCDate();
  const start = periodStartForAnchor(anchorDay, today);
  // Period end = day before the next anchor occurrence.
  const nextMonthIndex = start.getUTCMonth() + 1;
  const nextStart = new Date(
    Date.UTC(
      start.getUTCFullYear(),
      nextMonthIndex,
      anchorDayInMonth(anchorDay, start.getUTCFullYear(), nextMonthIndex)
    )
  );
  const end = new Date(nextStart.getTime() - 86_400_000);
  end.setUTCHours(23, 59, 59, 999);
  return { start, end };
}

interface UsageAggregate {
  total30: number;
  yesterday: number;
  periodTotal: number;
  topServices: CfServiceTotal[];
  dailyTrend: CfDailyTotal[];
}

function aggregateUsage(
  usage: FocusUsageRow[],
  today: Date,
  period: { start: Date; end: Date } | null
): UsageAggregate {
  const rows = usage.filter((r) => typeof r.BilledCost === "number" && r.BilledCost !== 0);

  // 30-day window — (today-30, today], matching the 30 byDay buckets.
  const cutoff30 = new Date(today);
  cutoff30.setUTCDate(cutoff30.getUTCDate() - 30);
  const cutoff30Str = isoDay(cutoff30);
  const todayStr = isoDay(today);
  const periodStartStr = period ? isoDay(period.start) : null;
  const periodEndStr = period ? isoDay(period.end) : null;
  const yday = isoDay(new Date(today.getTime() - 86_400_000));

  const byService = new Map<string, number>();
  const byDay = new Map<string, number>();
  for (let i = 29; i >= 0; i -= 1) {
    const d = new Date(today);
    d.setUTCDate(d.getUTCDate() - i);
    byDay.set(isoDay(d), 0);
  }

  let total30 = 0;
  let yesterday = 0;
  let periodTotal = 0;
  for (const r of rows) {
    const day = (r.ChargePeriodStart ?? r.BillingPeriodStart ?? "").slice(0, 10);
    if (!day) continue;
    const cost = r.BilledCost as number;
    const service = r.ServiceName || r.ServiceFamilyName || r.ChargeDescription || "other";
    if (day > cutoff30Str && day <= todayStr) {
      total30 += cost;
      byService.set(service, (byService.get(service) ?? 0) + cost);
      if (byDay.has(day)) byDay.set(day, (byDay.get(day) ?? 0) + cost);
      if (day === yday) yesterday += cost;
    }
    if (periodStartStr && periodEndStr && day >= periodStartStr && day <= periodEndStr) {
      periodTotal += cost;
    }
  }

  return {
    total30: round2(total30),
    yesterday: round2(yesterday),
    periodTotal: round2(periodTotal),
    topServices: [...byService.entries()]
      .map(([service, total]) => ({ service, total: round2(total) }))
      .sort((a, b) => b.total - a.total)
      .slice(0, 10),
    dailyTrend: [...byDay.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([cost_date, total]) => ({ cost_date, total: round2(total) })),
  };
}

export async function getCloudflareCostSummary(): Promise<CloudflareCostSummary> {
  const token = process.env.CLOUDFLARE_BILLING_API_TOKEN || process.env.CLOUDFLARE_API_TOKEN || "";
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID || process.env.CF_ACCOUNT_ID || "";
  if (!token || !accountId) return empty(null, false);

  const base = `/accounts/${accountId}`;
  const out = empty(null, true);
  out.accountId = accountId;

  // Subscriptions + billing history are independent of usage coverage — fetch
  // all three in parallel; usage endpoints degrade independently below.
  const [infoRes, subsRes, histRes] = await Promise.allSettled([
    cfGet<CfUsageInfo>(token, `${base}/billable-usage/info`),
    cfGet<CfSubscriptionRaw[]>(token, `${base}/subscriptions`),
    cfGet<CfBillingItem[]>(token, `${base}/billing/history?per_page=10`),
  ]);

  if (subsRes.status === "fulfilled") {
    out.subscriptions = mapSubscriptions(subsRes.value);
  }
  if (histRes.status === "fulfilled") {
    out.recentCharges = mapCharges(histRes.value);
  }

  if (infoRes.status === "rejected") {
    const status = (infoRes.reason as { status?: number })?.status;
    out.error =
      status === 403
        ? "Cloudflare billing API denied — token needs Account → Billing:Read."
        : `billable-usage: ${(infoRes.reason as Error).message}`;
    return out;
  }

  const info = infoRes.value;
  out.covered = info.covered ?? null;
  if (info.covered === false) {
    out.error = "Account is not covered by Cloudflare billing (free-only usage).";
    return out;
  }

  const today = new Date();
  const period = billingPeriod(latestAnchorTs(info, today), today);

  // Usage query must include the anchor day — look back far enough to cover
  // the current cycle even when the anchor hasn't occurred yet this month.
  const from = new Date(today);
  from.setUTCDate(from.getUTCDate() - USAGE_LOOKBACK_DAYS);
  const usage = await cfGet<FocusUsageRow[]>(
    token,
    `${base}/billable-usage?from=${isoDay(from)}&to=${isoDay(today)}`
  ).catch((err) => {
    out.error = `billable-usage: ${(err as Error).message}`;
    return [] as FocusUsageRow[];
  });

  if (!out.error) {
    const partial = [subsRes, histRes].find((r) => r.status === "rejected");
    if (partial) {
      out.error = `partial: ${(partial as PromiseRejectedResult).reason.message}`;
    }
  }

  const currency = usage.find((r) => r.BillingCurrency)?.BillingCurrency ?? "USD";
  const agg = aggregateUsage(usage, today, period);
  out.total_30d = agg.total30;
  out.yesterday = agg.yesterday;
  out.topServices = agg.topServices;
  out.dailyTrend = agg.dailyTrend;
  if (period) {
    out.currentPeriod = {
      start: isoDay(period.start),
      end: isoDay(period.end),
      total: agg.periodTotal,
      currency,
    };
  }
  return out;
}
