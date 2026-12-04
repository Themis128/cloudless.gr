/**
 * Search-intent classification over lake-gold GSC keywords.
 *
 * Pure classifier for rows already served by the datalake
 * ({ query, clicks, impressions, ctr (percent), position }).
 */

export interface IntentKeywordRow {
  query: string;
  clicks: number;
  impressions: number;
  /** CTR in percent (6.06 = 6.06%) */
  ctr: number;
  position: number;
}

export interface SearchIntentBreakdown {
  brand: IntentKeywordRow[];
  transactional: IntentKeywordRow[];
  commercial: IntentKeywordRow[];
  informational: IntentKeywordRow[];
  navigational: IntentKeywordRow[];
  unclassified: IntentKeywordRow[];
}

const BRAND_RE = /cloudless/i;
const NAVIGATIONAL_RE =
  /\b(login|log\s*in|sign\s*in|signin|sign\s*up|signup|contact|account)\b/i;
const TRANSACTIONAL_RE =
  /\b(buy|order|purchase|checkout|discount|coupon|deal|deals|price|pricing|store|shop|cart|subscribe|trial|demo|download|get\s*started)\b/i;
const INFORMATIONAL_RE =
  /\b(how|what|why|when|where|guide|tutorial|tips|learn|blog|article|example|comparison|compare|vs|review|meaning|definition|difference|best|top)\b/i;
const COMMERCIAL_RE =
  /\b(cost|costs|cheap|affordable|service|services|consulting|consultant|agency|migration|migrate|template|templates|dashboard|analytics|audit|playbook|aws|gcp|azure|cloud|serverless|hosting|domain|ssl|seo|marketing|crm|software|platform|tool|tools|solution|solutions|business|small\s*business|smb|smbs|startup|startups)\b/i;

const EMPTY: SearchIntentBreakdown = {
  brand: [],
  transactional: [],
  commercial: [],
  informational: [],
  navigational: [],
  unclassified: [],
};

const byImpressions = (a: IntentKeywordRow, b: IntentKeywordRow) => b.impressions - a.impressions;

/** Classify keyword rows into intent buckets; unmatched queries stay unclassified. */
export function classifyKeywordsByIntent(
  keywords: ReadonlyArray<IntentKeywordRow>
): SearchIntentBreakdown {
  const result: SearchIntentBreakdown = {
    brand: [],
    transactional: [],
    commercial: [],
    informational: [],
    navigational: [],
    unclassified: [],
  };

  for (const k of keywords) {
    const query = String(k.query ?? "");
    if (!query) continue;
    const row: IntentKeywordRow = {
      query,
      clicks: Number(k.clicks) || 0,
      impressions: Number(k.impressions) || 0,
      ctr: Number(k.ctr) || 0,
      position: Number(k.position) || 0,
    };
    if (BRAND_RE.test(query)) result.brand.push(row);
    else if (NAVIGATIONAL_RE.test(query)) result.navigational.push(row);
    else if (TRANSACTIONAL_RE.test(query)) result.transactional.push(row);
    else if (INFORMATIONAL_RE.test(query)) result.informational.push(row);
    else if (COMMERCIAL_RE.test(query)) result.commercial.push(row);
    else result.unclassified.push(row);
  }

  for (const bucket of Object.values(result)) bucket.sort(byImpressions);
  return result;
}

export { EMPTY as EMPTY_SEARCH_INTENT };
