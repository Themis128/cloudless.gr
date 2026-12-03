import { describe, expect, it } from "vitest";

import {
  classifyKeywordsByIntent,
  EMPTY_SEARCH_INTENT,
  type IntentKeywordRow,
} from "@/lib/search-intent";

const row = (query: string, impressions = 10): IntentKeywordRow => ({
  query,
  clicks: 1,
  impressions,
  ctr: 5,
  position: 8,
});

describe("classifyKeywordsByIntent", () => {
  it("buckets rows into brand/product/informational/navigational", () => {
    const out = classifyKeywordsByIntent([
      row("cloudless.gr login"),
      row("buy serverless hosting"),
      row("how to deploy serverless"),
      row("amazon"),
    ]);
    expect(out.brand.map((r) => r.query)).toEqual(["cloudless.gr login"]);
    expect(out.product.map((r) => r.query)).toEqual(["buy serverless hosting"]);
    expect(out.informational.map((r) => r.query)).toEqual(["how to deploy serverless"]);
    expect(out.navigational.map((r) => r.query)).toEqual(["amazon"]);
  });

  it("brand wins over product/info matches and sorts buckets by impressions desc", () => {
    const out = classifyKeywordsByIntent([
      row("cloudless review", 5),
      row("cloudless", 50),
      row("serverless guide", 30),
      row("serverless tips", 70),
    ]);
    expect(out.brand.map((r) => r.query)).toEqual(["cloudless", "cloudless review"]);
    expect(out.informational.map((r) => r.query)).toEqual(["serverless tips", "serverless guide"]);
  });

  it("skips empty queries and coerces non-numeric metrics to 0", () => {
    const out = classifyKeywordsByIntent([
      { query: "", clicks: 1, impressions: 1, ctr: 1, position: 1 },
      { query: "cloudless", clicks: "x", impressions: null, ctr: undefined, position: "y" },
    ]);
    expect(out.brand).toEqual([
      { query: "cloudless", clicks: 0, impressions: 0, ctr: 0, position: 0 },
    ]);
    expect(out.product).toEqual([]);
    expect(out.navigational).toEqual([]);
  });

  it("returns empty buckets for no input and does not mutate EMPTY_SEARCH_INTENT", () => {
    const out = classifyKeywordsByIntent([]);
    expect(out).toEqual({ brand: [], product: [], informational: [], navigational: [] });
    expect(EMPTY_SEARCH_INTENT.brand).toEqual([]);
  });
});
