import { unstable_cache } from "next/cache";
import { getDataLakeBucketFromEnv } from "@/lib/r2-client";
import type { BlogPost } from "@/lib/blog";

interface R2NewsletterArticle {
  slug: string;
  title: string;
  excerpt: string;
  date: string;
  readTime: string;
  category: BlogPost["category"];
  content: string;
  html: string;
}

const PREFIX = "newsletter/articles/";

// Errors deliberately propagate out of the uncached core: unstable_cache
// never stores rejections, so a transient R2 failure cannot pin an empty
// listing for the revalidate window. The lenient export degrades per-request.
async function getR2BlogPostsUncached(): Promise<BlogPost[]> {
  const bucket = getDataLakeBucketFromEnv();
  if (!bucket) return [];
  const listed = await bucket.list({ prefix: PREFIX });
  const objects = listed.objects ?? [];
  const posts: BlogPost[] = [];
  for (const obj of objects) {
    const item = await bucket.get(obj.key);
    if (!item) continue;
    const text = await item.text();
    const parsed = JSON.parse(text) as R2NewsletterArticle;
    posts.push(parsed);
  }
  posts.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
  return posts;
}

// Cached independently of the AppFlowy listing: the bucket list + per-object
// GETs are the expensive part of every blog merge, and caching per-source
// (rather than caching the merged listing) means one failing source never
// discards or degrades the other. Tag "blog-posts" is revalidated by the
// content webhook on publish.
const getR2BlogPostsCached = unstable_cache(getR2BlogPostsUncached, ["r2-blog-posts"], {
  revalidate: 300,
  tags: ["blog-posts"],
});

export async function getR2BlogPosts(): Promise<BlogPost[]> {
  try {
    return await getR2BlogPostsCached();
  } catch (err) {
    console.error("[blog-r2] list failed:", err);
    return [];
  }
}

export async function getR2BlogPostBySlug(slug: string): Promise<BlogPost | undefined> {
  const bucket = getDataLakeBucketFromEnv();
  if (!bucket) return undefined;
  try {
    const item = await bucket.get(`${PREFIX}${slug}.json`);
    if (!item) return undefined;
    const text = await item.text();
    const parsed = JSON.parse(text) as R2NewsletterArticle;
    return parsed;
  } catch (err) {
    console.error("[blog-r2] get failed:", err);
    return undefined;
  }
}
