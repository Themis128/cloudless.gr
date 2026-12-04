import type { MetadataRoute } from "next";
import { posts } from "@/lib/blog";
import { defaultProducts } from "@/lib/store-products";
import { getCaseStudies, staticCaseStudies } from "@/lib/appflowy-case-studies";
import { getDocs } from "@/lib/appflowy-docs";
import { isAppFlowyConfigured } from "@/lib/appflowy";

// ISR-cache sitemap.xml so crawler requests don't pay CMS fetch latency
// on every hit. `revalidate = 3600` emits s-maxage=3600.
export const revalidate = 3600;

// ---------------------------------------------------------------------------
// Static page last-modified dates
//
// Update a date here whenever meaningful content changes on that page.
// Using new Date() would reset every date on every build — even for pages
// that haven't changed — which harms crawl-priority signals.
// ---------------------------------------------------------------------------
const LAST_MODIFIED: Record<string, string> = {
  "/": "2026-06-18",
  "/services": "2026-06-18",
  "/store": "2026-04-19",
  "/blog": "2026-06-17",
  "/contact": "2026-04-19",
  "/consultation": "2026-11-03",
  "/playbook": "2026-09-30",
  "/partners": "2026-10-02",
  // Store product catalogue — bump when the catalogue is updated
  "/store/products": "2026-04-19",
};

/** Build language alternates for a locale-agnostic path (e.g. "/blog/slug") */
function localeAlternates(path: string) {
  const base = "https://cloudless.gr";
  return {
    languages: {
      en: (base + "/en" + path) as string,
      el: (base + "/el" + path) as string,
      fr: (base + "/fr" + path) as string,
      de: (base + "/de" + path) as string,
      "x-default": (base + "/en" + path) as string,
    },
  };
}

/** Canonical <loc> uses default locale — localePrefix is "always". */
function localeUrl(path: string): string {
  const baseUrl = "https://cloudless.gr";
  if (!path || path === "/") return `${baseUrl}/en`;
  const suffix = path.startsWith("/") ? path : `/${path}`;
  return `${baseUrl}/en${suffix}`;
}

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const staticPages: MetadataRoute.Sitemap = [
    {
      url: localeUrl("/"),
      lastModified: new Date(LAST_MODIFIED["/"]),
      changeFrequency: "weekly",
      priority: 1,
      alternates: localeAlternates(""),
    },
    {
      url: localeUrl("/services"),
      lastModified: new Date(LAST_MODIFIED["/services"]),
      changeFrequency: "monthly",
      priority: 0.9,
      alternates: localeAlternates("/services"),
    },
    {
      url: localeUrl("/store"),
      lastModified: new Date(LAST_MODIFIED["/store"]),
      changeFrequency: "weekly",
      priority: 0.8,
      alternates: localeAlternates("/store"),
    },
    {
      url: localeUrl("/blog"),
      lastModified: new Date(LAST_MODIFIED["/blog"]),
      changeFrequency: "weekly",
      priority: 0.8,
      alternates: localeAlternates("/blog"),
    },
    {
      url: localeUrl("/playbook"),
      lastModified: new Date(LAST_MODIFIED["/playbook"]),
      changeFrequency: "monthly",
      priority: 0.7,
      alternates: localeAlternates("/playbook"),
    },
    {
      url: localeUrl("/partners"),
      lastModified: new Date(LAST_MODIFIED["/partners"]),
      changeFrequency: "monthly",
      priority: 0.6,
      alternates: localeAlternates("/partners"),
    },
    {
      url: localeUrl("/contact"),
      lastModified: new Date(LAST_MODIFIED["/contact"]),
      changeFrequency: "monthly",
      priority: 0.7,
      alternates: localeAlternates("/contact"),
    },
    {
      url: localeUrl("/consultation"),
      lastModified: new Date(LAST_MODIFIED["/consultation"]),
      changeFrequency: "monthly",
      priority: 0.8,
      alternates: localeAlternates("/consultation"),
    },
  ];

  // Blog posts already carry their own publish date — use it directly
  const blogPages: MetadataRoute.Sitemap = posts.map((post) => ({
    url: localeUrl(`/blog/${post.slug}`),
    lastModified: new Date(post.date),
    changeFrequency: "monthly" as const,
    priority: 0.6,
    alternates: localeAlternates(`/blog/${post.slug}`),
  }));

  // Products don't carry an individual last-modified date; share the
  // catalogue date so it only resets when the catalogue is actually updated
  const catalogueDate = new Date(LAST_MODIFIED["/store/products"]);
  const productPages: MetadataRoute.Sitemap = defaultProducts.map((product) => ({
    url: localeUrl(`/store/${product.id}`),
    lastModified: catalogueDate,
    changeFrequency: "monthly" as const,
    priority: 0.5,
    alternates: localeAlternates(`/store/${product.id}`),
  }));

  // Case studies (AppFlowy with static fallback)
  let caseStudyList = staticCaseStudies;
  try {
    if (await isAppFlowyConfigured()) {
      const cms = await getCaseStudies();
      if (cms.length > 0) caseStudyList = cms;
    }
  } catch {
    // fall back to static list
  }
  const caseStudyPages: MetadataRoute.Sitemap = caseStudyList.map((cs) => ({
    url: localeUrl(`/case-studies/${cs.slug}`),
    lastModified: new Date(cs.date),
    changeFrequency: "monthly" as const,
    priority: 0.7,
    alternates: localeAlternates(`/case-studies/${cs.slug}`),
  }));

  // Docs (AppFlowy with no fallback)
  let docPages: MetadataRoute.Sitemap = [];
  try {
    if (await isAppFlowyConfigured()) {
      const docs = await getDocs();
      docPages = docs
        .filter((d) => d.published)
        .map((d) => ({
          url: localeUrl(`/docs/${d.slug}`),
          // Omit lastmod when AppFlowy doesn't provide one — a build-time
          // Date.now() would emit a fresh timestamp on every ISR regen and
          // train Google to ignore lastmod signals (same reason LAST_MODIFIED
          // above is hand-maintained).
          lastModified: d.lastModified ? new Date(d.lastModified) : undefined,
          changeFrequency: "weekly" as const,
          priority: 0.6,
          alternates: localeAlternates(`/docs/${d.slug}`),
        }));
    }
  } catch {
    // fall back to no docs in sitemap
  }

  return [...staticPages, ...blogPages, ...productPages, ...caseStudyPages, ...docPages];
}
