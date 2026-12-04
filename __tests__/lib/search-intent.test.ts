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
  it("buckets rows into brand/transactional/commercial/informational/navigational/unclassified", () => {
    const out = classifyKeywordsByIntent([
      row("cloudless.gr login"),
      row("buy serverless hosting"),
      row("aws cost optimization"),
      row("how to deploy serverless"),
      row("login"),
      row("amazon"),
    ]);
    expect(out.brand.map((r) => r.query)).toEqual(["cloudless.gr login"]);
    expect(out.transactional.map((r) => r.query)).toEqual(["buy serverless hosting"]);
    expect(out.commercial.map((r) => r.query)).toEqual(["aws cost optimization"]);
    expect(out.informational.map((r) => r.query)).toEqual(["how to deploy serverless"]);
    expect(out.navigational.map((r) => r.query)).toEqual(["login"]);
    expect(out.unclassified.map((r) => r.query)).toEqual(["amazon"]);
  });

  it("does not use navigational as the catch-all for commercial queries", () => {
    const out = classifyKeywordsByIntent([
      row("analytics templates"),
      row("cloud migration for small business"),
      row("cloud cost"),
      row("brand deal sponsoring"),
    ]);
    expect(out.navigational).toEqual([]);
    expect(out.commercial.map((r) => r.query)).toEqual([
      "analytics templates",
      "cloud migration for small business",
      "cloud cost",
    ]);
    expect(out.transactional.map((r) => r.query)).toEqual(["brand deal sponsoring"]);
  });

  it("brand wins over other matches and sorts buckets by impressions desc", () => {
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
    expect(out.transactional).toEqual([]);
    expect(out.unclassified).toEqual([]);
  });

  it("returns empty buckets for no input and does not mutate EMPTY_SEARCH_INTENT", () => {
    const out = classifyKeywordsByIntent([]);
    expect(out).toEqual({
      brand: [],
      transactional: [],
      commercial: [],
      informational: [],
      navigational: [],
      unclassified: [],
    });
    expect(EMPTY_SEARCH_INTENT.brand).toEqual([]);
  });
});
