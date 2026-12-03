/**
 * Search-intent classification over lake-gold GSC keywords.
 *
 * Same heuristic buckets as the legacy live-GSC `getSearchIntentBreakdown`
 * in gsc.ts, but pure — operates on rows already served by getSeoFromLake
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
  product: IntentKeywordRow[];
  informational: IntentKeywordRow[];
  navigational: IntentKeywordRow[];
}

const BRAND_RE = /cloudless/i;
const PRODUCT_RE =
  /\b(buy|price|order|shipping|store|shop|product|purchase|deal|discount|coupon)\b/i;
const INFO_RE =
  /\b(how|what|why|when|where|guide|tutorial|tips|learn|blog|article|example|comparison|vs|review)\b/i;

const EMPTY: SearchIntentBreakdown = {
  brand: [],
  product: [],
  informational: [],
  navigational: [],
};

const byImpressions = (a: IntentKeywordRow, b: IntentKeywordRow) =>
  b.impressions - a.impressions;

/** Classify keyword rows into brand / product / informational / navigational. */
export function classifyKeywordsByIntent(
  keywords: ReadonlyArray<IntentKeywordRow>
): SearchIntentBreakdown {
  const result: SearchIntentBreakdown = {
    brand: [],
    product: [],
    informational: [],
    navigational: [],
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
    else if (PRODUCT_RE.test(query)) result.product.push(row);
    else if (INFO_RE.test(query)) result.informational.push(row);
    else result.navigational.push(row);
  }

  for (const bucket of Object.values(result)) bucket.sort(byImpressions);
  return result;
}

export { EMPTY as EMPTY_SEARCH_INTENT };
