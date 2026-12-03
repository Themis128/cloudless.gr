import { unstable_cache } from "next/cache";
import {
  posts as staticPosts,
  getPostBySlug as getStaticPostBySlug,
  type BlogPost,
} from "@/lib/blog";
import {
  getPostsOrThrow as getAppFlowyPosts,
  getPostBySlug as getAppFlowyPostBySlug,
  type AppFlowyPost,
} from "@/lib/appflowy-blog";
import { getR2BlogPosts, getR2BlogPostBySlug } from "@/lib/blog-r2";
import { isAppFlowyConfigured } from "@/lib/appflowy";
import type { CmsSource } from "@/lib/cms-provider";

const DEFAULT_CATEGORY = "Cloud" as BlogPost["category"];
/** Bound CMS lookups so unbound/unreachable AppFlowy cannot hang SSR. */
const CMS_LOOKUP_MS = 8_000;

async function withCmsTimeout<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((resolve, reject) => {
        // The timeout REJECTS rather than resolving the fallback: inside the
        // cached listing merge a resolved fallback would cache a degraded
        // listing for the whole revalidate window, while a rejection is never
        // cached by unstable_cache. Callers that want per-request degradation
        // catch the error instead.
        timer = setTimeout(() => reject(new Error("cms lookup timed out")), CMS_LOOKUP_MS);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function mapAppFlowyListingPost(post: AppFlowyPost): BlogPost {
  return {
    slug: post.slug,
    title: post.title,
    excerpt: post.excerpt,
    date: post.date,
    readTime: post.readTime || "5 min read",
    category: (post.category || DEFAULT_CATEGORY) as BlogPost["category"],
    content: "",
    tags: post.tags,
  };
}

function stripHtml(input: string): string {
  return input
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function mapAppFlowyPost(post: AppFlowyPost): BlogPost {
  return {
    slug: post.slug,
    title: post.title,
    excerpt: post.excerpt,
    date: post.date,
    readTime: post.readTime || "5 min read",
    category: (post.category || DEFAULT_CATEGORY) as BlogPost["category"],
    content: stripHtml(post.html || ""),
    tags: post.tags,
  };
}

async function getBlogPostsWithSourceUncached(): Promise<{
  posts: BlogPost[];
  source: CmsSource;
}> {
  // Merge all sources — a single R2/AppFlowy article must not shadow the
  // static posts. Slug collisions resolve appflowy > r2 > static, matching
  // getBlogPostBySlug's precedence.
  const merged = new Map<string, BlogPost>();
  let appFlowyCount = 0;
  let r2Count = 0;

  if (await isAppFlowyConfigured()) {
    // No catch-and-continue here: a transient AppFlowy failure or timeout
    // must propagate so unstable_cache stores nothing — caching the merge
    // without the AppFlowy posts would pin a degraded listing for the whole
    // revalidate window. The exported wrapper degrades per-request instead.
    const appFlowyPosts = await withCmsTimeout(getAppFlowyPosts());
    const published = appFlowyPosts.filter((post) => post.published);
    appFlowyCount = published.length;
    for (const post of published) {
      const mapped = mapAppFlowyListingPost(post);
      merged.set(mapped.slug, mapped);
    }
  }

  const r2Posts = await withCmsTimeout(getR2BlogPosts());
  r2Count = r2Posts.length;
  for (const post of r2Posts) {
    if (!merged.has(post.slug)) merged.set(post.slug, post);
  }

  for (const post of staticPosts) {
    if (!merged.has(post.slug)) merged.set(post.slug, post);
  }

  const posts = [...merged.values()].sort(
    (a, b) => new Date(b.date).getTime() - new Date(a.date).getTime()
  );

  const source: CmsSource = appFlowyCount > 0 ? "appflowy" : r2Count > 0 ? "r2" : "static";
  return { posts, source };
}

// Cached at the Data Cache layer: the merge above lists the R2 bucket and
// GETs every newsletter article JSON on each call — on the homepage that
// runs inside every ISR regen and was a major contributor to multi-second
// /{locale} TTFB. 300s matches the testimonials cache; the content webhook
// revalidateTag("blog-posts") for immediate invalidation on publish.
const getBlogPostsWithSourceCached = unstable_cache(
  getBlogPostsWithSourceUncached,
  ["blog-posts-merged"],
  {
    revalidate: 300,
    tags: ["blog-posts"],
  }
);

export async function getBlogPostsWithSource(): Promise<{
  posts: BlogPost[];
  source: CmsSource;
}> {
  try {
    return await getBlogPostsWithSourceCached();
  } catch {
    // Transient CMS failure: serve the static posts for THIS request only.
    // Nothing degraded is ever written to the Data Cache — the next request
    // retries the live merge, so recovery is instant once the CMS is back.
    return {
      posts: [...staticPosts].sort(
        (a, b) => new Date(b.date).getTime() - new Date(a.date).getTime()
      ),
      source: "static",
    };
  }
}

export async function getBlogPosts(): Promise<BlogPost[]> {
  const { posts } = await getBlogPostsWithSource();
  return posts;
}

export async function getBlogPostBySlug(slug: string): Promise<BlogPost | undefined> {
  const staticHit = getStaticPostBySlug(slug);

  if (await isAppFlowyConfigured()) {
    try {
      const appFlowyPost = await withCmsTimeout(getAppFlowyPostBySlug(slug));
      if (appFlowyPost?.published) {
        return mapAppFlowyPost(appFlowyPost);
      }
    } catch {
      // Fall through to R2 / static.
    }
  }

  const r2Post = await getR2BlogPostBySlug(slug);
  if (r2Post) return r2Post;

  return staticHit;
}
