/**
 * Map gold GSC sections into dimension rows for admin analytics APIs.
 * Pure — no R2 / live GSC.
 *
 * CTR contract: gold parquet rows store ctr as a fraction (0–1); every row
 * returned here carries percent (6.06 = 6.06%) to match the admin UI.
 * Exception: `top_keywords` arrives already normalized by getSeoFromLake
 * (percent), so the "query" case must not rescale it.
 */

export type GoldSectionRows = ReadonlyArray<Record<string, string | number | null>>;

function num(v: unknown): number {
  return Number(v) || 0;
}

function pct(v: unknown): number {
  return Math.round(num(v) * 10000) / 100;
}

export function mapGoldRowsForGscDimension(
  dimension: string,
  sections: {
    top_keywords?: GoldSectionRows;
    top_pages?: GoldSectionRows;
    gsc_countries?: GoldSectionRows;
    gsc_devices?: GoldSectionRows;
    gsc_query_pages?: GoldSectionRows;
  }
): { rows: GoldSectionRows; note: string } {
  switch (dimension) {
    case "query":
      return {
        // top_keywords is pre-normalized by getSeoFromLake: ctr is already
        // percent and position lives under avg_position.
        rows: (sections.top_keywords ?? []).map((r) => ({
          query: String(r.query ?? ""),
          clicks: num(r.clicks),
          impressions: num(r.impressions),
          ctr: num(r.ctr),
          position: num(r.avg_position ?? r.position),
        })),
        note: "Served from gold top_keywords.",
      };
    case "page":
      return {
        rows: (sections.top_pages ?? []).map((r) => ({
          page: String(r.page ?? ""),
          clicks: num(r.clicks),
          impressions: num(r.impressions),
          ctr: pct(r.ctr),
          position: num(r.avg_position ?? r.position),
        })),
        note: "Served from gold top_pages (rolled up from keywords parquet).",
      };
    case "country":
      return {
        rows: (sections.gsc_countries ?? []).map((r) => ({
          country: String(r.country ?? ""),
          clicks: num(r.clicks),
          impressions: num(r.impressions),
          ctr: pct(r.ctr),
          avgPosition: num(r.avg_position ?? r.position),
        })),
        note: "Served from gold gsc_countries.",
      };
    case "device":
      return {
        rows: (sections.gsc_devices ?? []).map((r) => ({
          device: String(r.device ?? ""),
          clicks: num(r.clicks),
          impressions: num(r.impressions),
          ctr: pct(r.ctr),
          avgPosition: num(r.avg_position ?? r.position),
        })),
        note: "Served from gold gsc_devices.",
      };
    case "query_page":
      return {
        rows: (sections.gsc_query_pages ?? []).map((r) => ({
          query: String(r.query ?? ""),
          page: String(r.page ?? ""),
          clicks: num(r.clicks),
          impressions: num(r.impressions),
          ctr: pct(r.ctr),
          position: num(r.position ?? r.avg_position),
        })),
        note: "Served from gold gsc_query_pages.",
      };
    case "product": {
      const pages = sections.top_pages ?? [];
      const productRows = pages
        .filter((r) => String(r.page ?? "").includes("/store/"))
        .map((r) => ({
          page: String(r.page ?? ""),
          clicks: num(r.clicks),
          impressions: num(r.impressions),
          ctr: pct(r.ctr),
          position: num(r.avg_position ?? r.position),
        }));
      return {
        rows: productRows,
        note: "Served from gold top_pages filtered to /store/ paths.",
      };
    }
    default:
      return {
        rows: [],
        note: `Dimension "${dimension}" not in gold — no live GSC.`,
      };
  }
}
