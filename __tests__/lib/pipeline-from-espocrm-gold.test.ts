import { describe, expect, it } from "vitest";
import { pipelineFromEspocrmGold } from "@/lib/datalake-serve";

describe("pipelineFromEspocrmGold", () => {
  it("maps open opportunities and open pipeline value into Unified pipeline cards", () => {
    const out = pipelineFromEspocrmGold([
      {
        lead_source: "LinkedIn",
        contact_count: 10,
        opportunity_count: 4,
        open_opportunities: 2,
        open_pipeline_value: 4000,
        closed_won_deals: 1,
        closed_won_revenue: 9000,
      },
      {
        lead_source: "Direct",
        contact_count: 4,
        opportunity_count: 1,
        open_opportunities: 1,
        open_pipeline_value: 500,
        closed_won_deals: 0,
        closed_won_revenue: 0,
      },
    ]);
    expect(out.totalDeals).toBe(3);
    expect(out.totalValue).toBe(4500);
    expect(out.byStage.LinkedIn).toEqual({ count: 2, value: 4000 });
    expect(out.byStage.Direct).toEqual({ count: 1, value: 500 });
  });

  it("never counts contacts as open deals", () => {
    const out = pipelineFromEspocrmGold([
      { lead_source: "Organic", contact_count: 7, closed_won_deals: 0, closed_won_revenue: 0 },
    ]);
    expect(out.totalDeals).toBe(0);
    expect(out.totalValue).toBe(0);
    expect(out.byStage).toEqual({});
  });
});
