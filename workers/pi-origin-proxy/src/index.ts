/**
 * Free-tier origin proxy for cloudless.gr (Workers Free = 3 MiB gzip).
 *
 * Full OpenNext Next.js 16 bundles ~5.5 MiB gzip and cannot deploy on Free.
 * This Worker stays tiny and forwards all methods to the Pi via Tunnel
 * (pi-origin.cloudless.gr → k3s NodePort). App updates ship via deploy-pi.yml.
 *
 * Transient Tunnel / edge 502s are common on the Worker→Tunnel hop; idempotent
 * methods get one retry after a short delay before we surface 502 to clients.
 */
interface Env {
  PI_ORIGIN_HOST: string;
  PI_TIMEOUT_MS?: string;
  /** Shared secret sent as X-Cloudless-Edge-Auth so the origin can tell
   *  real edge-proxied traffic from direct hits spoofing the marker headers. */
  EDGE_PROXY_SECRET?: string;
  ANALYTICS?: AnalyticsEngineDataset;
  AI?: Ai;
}

export const REQUEST_HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailers",
  "transfer-encoding",
  "upgrade",
  "host",
  "cf-connecting-ip",
  "cf-ray",
  "cf-visitor",
]);

export const RESPONSE_HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailers",
  "transfer-encoding",
  "upgrade",
]);

export const IDEMPOTENT = new Set(["GET", "HEAD", "OPTIONS"]);

export const EDGE_PROXY_HEADER = "X-Cloudless-Edge-Proxy";
export const EDGE_PUBLIC_HOST_HEADER = "X-Cloudless-Public-Host";
export const EDGE_AUTH_HEADER = "X-Cloudless-Edge-Auth";
export const EDGE_PROXY_VALUE = "pi-tunnel-proxy";
const CANONICAL_HOST = "cloudless.gr";
const WWW_HOST = "www.cloudless.gr";
const THIN_SHELL_PATH_RE = /^\/(en|el|fr|de)?\/?(auth|dashboard|admin)(\/|$)/;

export function canonicalHostRedirectUrl(url: URL): string | null {
  if (url.hostname.toLowerCase() !== WWW_HOST) return null;
  const out = new URL(url.toString());
  out.hostname = CANONICAL_HOST;
  return out.toString();
}

export function shouldStripPublicNoindex(pathname: string, value: string | null): boolean {
  if (!value) return false;
  if (pathname.startsWith("/api/") || THIN_SHELL_PATH_RE.test(pathname)) return false;
  const tokens = value
    .split(",")
    .map((token) => token.trim().toLowerCase())
    .filter(Boolean);
  return tokens.length === 2 && tokens.includes("noindex") && tokens.includes("nofollow");
}

/**
 * Whether the client asked for `text/markdown` via Accept negotiation
 * (Markdown for Agents semantics). Only GET/HEAD are negotiable — a POST
 * wants the HTML form/app response. `text/markdown;q=0` explicitly opts out.
 */
export function wantsMarkdown(request: Request): boolean {
  if (request.method !== "GET" && request.method !== "HEAD") return false;
  const accept = request.headers.get("accept");
  if (!accept) return false;
  for (const part of accept.split(",")) {
    const [mime, ...params] = part.trim().split(";");
    if (mime.trim().toLowerCase() !== "text/markdown") continue;
    const qParam = params
      .map((p) => p.trim().toLowerCase())
      .find((p) => p.startsWith("q="));
    if (!qParam || Number.parseFloat(qParam.slice(2)) > 0) return true;
  }
  return false;
}

export function isHtmlResponse(response: Response): boolean {
  return response.status === 200 &&
    (response.headers.get("content-type") || "").toLowerCase().includes("text/html");
}

/**
 * Convert an HTML origin response to Markdown via the Workers AI binding.
 * Mirrors Cloudflare's "Markdown for Agents" response contract:
 * Content-Type text/markdown, Vary: Accept, x-markdown-tokens with the
 * converter's token estimate, and body-descriptive headers stripped.
 * Returns null so callers can fall back to the original HTML response.
 */
export async function toMarkdownResponse(
  upstream: Response,
  ai: Ai,
  url: URL,
): Promise<Response | null> {
  // Clone before consuming: on conversion failure the caller falls back to
  // the HTML response and needs upstream.body intact.
  const html = await upstream.clone().text();
  if (!html) return null;
  const name =
    url.pathname === "/"
      ? "index.html"
      : `${url.pathname.split("/").filter(Boolean).pop() || "page"}.html`;
  const conv = await ai.toMarkdown(
    { name, blob: new Blob([html], { type: "text/html" }) },
    { conversionOptions: { html: { hostname: url.host } } },
  );
  if (conv.format === "error" || !("data" in conv) || !conv.data) return null;

  const headers = new Headers();
  for (const [k, v] of upstream.headers) {
    if (!RESPONSE_HOP_BY_HOP.has(k.toLowerCase())) headers.set(k, v);
  }
  // Body no longer matches HTML-descriptive headers after conversion.
  for (const h of ["content-length", "etag", "last-modified", "content-encoding"]) {
    headers.delete(h);
  }
  headers.set("content-type", "text/markdown; charset=utf-8");
  headers.set("x-markdown-tokens", String(conv.tokens));
  const vary = new Set(
    (headers.get("vary") || "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
  vary.add("accept");
  headers.set(
    "vary",
    [...vary].map((v) => v.charAt(0).toUpperCase() + v.slice(1)).join(", "),
  );
  return new Response(conv.data, { status: 200, headers });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function isWebSocketUpgrade(request: Request): boolean {
  return request.headers.get("Upgrade")?.toLowerCase() === "websocket";
}

export function buildForwardHeaders(
  request: Request,
  url: URL,
  host: string,
  preserveUpgrade: boolean,
  edgeAuth?: string | null,
): Headers {
  const headers = new Headers();
  for (const [k, v] of request.headers) {
    const lower = k.toLowerCase();
    if (REQUEST_HOP_BY_HOP.has(lower)) {
      // Keep Upgrade + Connection for WebSocket handshakes.
      if (preserveUpgrade && (lower === "upgrade" || lower === "connection")) {
        headers.set(k, v);
      }
      continue;
    }
    headers.set(k, v);
  }
  headers.set("Host", host);
  headers.set("X-Forwarded-Host", url.host);
  headers.set("X-Forwarded-Proto", url.protocol.replace(":", ""));
  headers.set(EDGE_PROXY_HEADER, EDGE_PROXY_VALUE);
  headers.set(EDGE_PUBLIC_HOST_HEADER, url.host);
  // Authenticate edge provenance for the origin's direct-hit detection.
  // Always overwrite (or strip) any client-supplied value.
  if (edgeAuth) headers.set(EDGE_AUTH_HEADER, edgeAuth);
  else headers.delete(EDGE_AUTH_HEADER);

  const clientIp = request.headers.get("cf-connecting-ip");
  if (clientIp) {
    const priorXff = request.headers.get("x-forwarded-for");
    headers.set("X-Forwarded-For", priorXff ? `${priorXff}, ${clientIp}` : clientIp);
    headers.set("X-Real-IP", clientIp);
  }
  return headers;
}

const CACHEABLE_STATIC_PREFIXES = ["/_next/static/", "/_next/image", "/icons/", "/images/"];
const CACHEABLE_STATIC_EXACT = new Set([
  "/favicon.ico",
  "/robots.txt",
  "/sitemap.xml",
  "/manifest.webmanifest",
]);
const CACHEABLE_STATIC_EXT =
  /\.(css|js|mjs|map|woff2?|ttf|eot|jpg|jpeg|png|webp|avif|gif|svg|ico|mp4|webm|txt|xml)$/i;

/**
 * Paths that must NEVER be served from the edge cache.
 *
 * Service workers and their runtime companions must reach the browser fresh
 * on every check: browsers only pick up a new SW when they see a byte-level
 * diff of the script URL, so a 4h edge-cached /sw.js means CACHE_VERSION
 * bumps stay invisible to users during that window and the PWA update
 * contract silently breaks.
 */
const NEVER_CACHE_EXACT = new Set(["/sw.js", "/service-worker.js"]);
const NEVER_CACHE_PREFIXES = ["/workbox-"]; // /workbox-<hash>.js companions

/**
 * Cache candidates: GET requests for static assets from anonymous clients.
 * Anything with a Cookie/Authorization header is treated as personalized
 * (we do not want to leak one user's data to another via the edge cache).
 * Query strings are part of the cache key, so /_next/image?url=... works.
 */
export function isCacheable(request: Request): boolean {
  if (request.method !== "GET") return false;
  if (request.headers.has("cookie") || request.headers.has("authorization")) return false;
  const path = new URL(request.url).pathname;
  if (NEVER_CACHE_EXACT.has(path)) return false;
  for (const prefix of NEVER_CACHE_PREFIXES) {
    if (path.startsWith(prefix)) return false;
  }
  if (CACHEABLE_STATIC_EXACT.has(path)) return true;
  for (const prefix of CACHEABLE_STATIC_PREFIXES) {
    if (path.startsWith(prefix)) return true;
  }
  return CACHEABLE_STATIC_EXT.test(path);
}

/**
 * Whether an upstream response is safe to store in the edge cache.
 * We only cache 200 OK, refuse anything with Set-Cookie (personalized),
 * and require an explicit non-negative Cache-Control max-age / s-maxage.
 * The absence of Cache-Control means the origin never opted in, so we skip.
 */
export function isResponseCacheable(response: Response): boolean {
  if (response.status !== 200) return false;
  if (response.headers.has("set-cookie")) return false;
  const cc = (response.headers.get("cache-control") || "").toLowerCase();
  if (!cc) return false;
  if (/\bno-store\b|\bno-cache\b|\bprivate\b/.test(cc)) return false;
  return /\bmax-age=\d+|\bs-maxage=\d+/.test(cc);
}

export function buildResponseHeaders(upstream: Response, url: URL, host: string): Headers {
  const out = new Headers();
  for (const [k, v] of upstream.headers) {
    if (!RESPONSE_HOP_BY_HOP.has(k.toLowerCase())) out.set(k, v);
  }

  // Public edge traffic must never inherit the origin's direct-host
  // noindex header. cloudflared can rewrite X-Forwarded-Host, so the app also
  // receives the cloudless2 marker below; this response-side guard covers
  // older app builds during rollout.
  const robotsTag = out.get("X-Robots-Tag");
  if (shouldStripPublicNoindex(url.pathname, robotsTag)) out.delete("X-Robots-Tag");

  // Rewrite Location headers on 3xx that point at the raw origin so the
  // browser stays on the proxy hostname instead of landing on pi-origin.
  if (upstream.status >= 300 && upstream.status < 400) {
    const loc = out.get("Location");
    if (loc) {
      try {
        const locUrl = new URL(loc, `https://${host}`);
        if (locUrl.host === host) {
          locUrl.protocol = url.protocol;
          locUrl.host = url.host;
          out.set("Location", locUrl.toString());
        }
      } catch {
        // leave malformed Location untouched
      }
    }
  }
  return out;
}

async function fetchUpstream(
  target: string,
  request: Request,
  headers: Headers,
  signal: AbortSignal,
): Promise<Response> {
  return fetch(target, {
    method: request.method,
    headers,
    body: request.method === "GET" || request.method === "HEAD" ? undefined : request.body,
    redirect: "manual",
    signal,
  });
}

async function fetchWithTimeout(
  target: string,
  request: Request,
  headers: Headers,
  deadline: number,
): Promise<Response> {
  const remaining = Math.max(0, deadline - Date.now());
  // Deadline covers response headers only; the streamed body must outlive
  // it, so this keeps a cancellable controller instead of
  // AbortSignal.timeout. Also forwards client disconnects upstream.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), remaining);
  const onClientAbort = () => controller.abort();
  request.signal.addEventListener("abort", onClientAbort, { once: true });
  try {
    return await fetchUpstream(target, request, headers, controller.signal);
  } finally {
    clearTimeout(timer);
    request.signal.removeEventListener("abort", onClientAbort);
  }
}

async function proxyWebSocket(
  target: string,
  request: Request,
  headers: Headers,
): Promise<Response> {
  const upstream = await fetch(target, {
    method: request.method,
    headers,
    // No timeout / no retry: WS handshakes must not be retried.
  });
  // Cloudflare's Response accepts `webSocket` in the init when the upstream
  // returned a 101 with an attached socket. TS libs don't model it.
  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: upstream.headers,
    // deno-lint-ignore no-explicit-any
    webSocket: (upstream as unknown as { webSocket?: WebSocket }).webSocket,
  } as ResponseInit & { webSocket?: WebSocket });
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const t0 = Date.now();
    const url = new URL(request.url);
    const host = (env.PI_ORIGIN_HOST || "pi-origin.cloudless.gr").replace(/^https?:\/\//, "");
    const target = new URL(url.pathname + url.search, `https://${host}`);
    const targetStr = target.toString();

    const canonicalRedirect = canonicalHostRedirectUrl(url);
    if (canonicalRedirect) {
      return new Response(null, {
        status: 308,
        headers: {
          Location: canonicalRedirect,
          "x-served-by": "pi-tunnel-proxy",
        },
      });
    }

    if (isWebSocketUpgrade(request)) {
      const wsHeaders = buildForwardHeaders(request, url, host, true, env.EDGE_PROXY_SECRET);
      try {
        return await proxyWebSocket(targetStr, request, wsHeaders);
      } catch (err) {
        console.error("pi-tunnel-proxy: websocket upgrade failed", err);
        return new Response("WebSocket origin unreachable", {
          status: 502,
          headers: {
            "x-served-by": "pi-tunnel-proxy-error",
            "content-type": "text/plain",
          },
        });
      }
    }

    // Edge cache lookup for static assets. Cache key uses the original URL so
    // apex + www share the same cached copy for identical paths (browsers
    // don't distinguish those hosts for _next/static anyway).
    const cache = caches.default;
    const cacheable = isCacheable(request);
    const cacheKey = cacheable ? new Request(request.url, { method: "GET" }) : null;
    if (cacheKey) {
      const hit = await cache.match(cacheKey);
      if (hit) {
        const cached = new Response(hit.body, hit);
        cached.headers.set("x-served-by", "pi-tunnel-proxy-cache");
        return cached;
      }
    }

    const headers = buildForwardHeaders(request, url, host, false, env.EDGE_PROXY_SECRET);

    const timeoutMs = Number.parseInt(env.PI_TIMEOUT_MS || "30000", 10);
    const deadline = Date.now() + (Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 30000);
    const idempotent = IDEMPOTENT.has(request.method.toUpperCase());

    try {
      let upstream: Response;
      try {
        upstream = await fetchWithTimeout(targetStr, request, headers, deadline);
      } catch (firstErr) {
        if (!idempotent || request.signal.aborted || Date.now() >= deadline) throw firstErr;
        console.error("pi-tunnel-proxy: first attempt failed, retrying", firstErr);
        await sleep(200);
        upstream = await fetchWithTimeout(targetStr, request, headers, deadline);
      }

      // Tunnel flaps often return 502 HTML from Cloudflare on the pi-origin hop.
      if (idempotent && !request.signal.aborted && upstream.status === 502 && Date.now() < deadline) {
        await sleep(200);
        try {
          const retry = await fetchWithTimeout(targetStr, request, headers, deadline);
          if (retry.status < 500) upstream = retry;
        } catch (retryErr) {
          console.error("pi-tunnel-proxy: 502 retry failed", retryErr);
        }
      }

      // Markdown for Agents: honor Accept: text/markdown by converting the
      // HTML body at the edge via Workers AI. Falls back to the HTML
      // response on any conversion failure — never breaks the request.
      if (env.AI && wantsMarkdown(request) && isHtmlResponse(upstream)) {
        try {
          const markdown = await toMarkdownResponse(upstream, env.AI, url);
          if (markdown) {
            markdown.headers.set("x-served-by", "pi-tunnel-proxy");
            if (env.ANALYTICS) {
              env.ANALYTICS.writeDataPoint({
                blobs: [url.pathname, "200-md", request.method],
                doubles: [Date.now() - t0],
                indexes: [url.pathname.split("/").slice(0, 3).join("/")],
              });
            }
            return markdown;
          }
        } catch (err) {
          console.error("pi-tunnel-proxy: markdown conversion failed", err);
        }
      }

      const outHeaders = buildResponseHeaders(upstream, url, host);
      outHeaders.set("x-served-by", "pi-tunnel-proxy");
      if (upstream.status >= 500) {
        outHeaders.set("x-pi-origin-status", String(upstream.status));
      }
      const proxied = new Response(upstream.body, {
        status: upstream.status,
        statusText: upstream.statusText,
        headers: outHeaders,
      });

      if (cacheKey && isResponseCacheable(upstream)) {
        ctx.waitUntil(cache.put(cacheKey, proxied.clone()));
      }
      if (env.ANALYTICS) {
        env.ANALYTICS.writeDataPoint({
          blobs: [url.pathname, String(upstream.status), request.method],
          doubles: [Date.now() - t0],
          indexes: [url.pathname.split("/").slice(0, 3).join("/")],
        });
      }
      return proxied;
    } catch (err) {
      console.error("pi-tunnel-proxy: origin unreachable", err);
      if (env.ANALYTICS) {
        env.ANALYTICS.writeDataPoint({
          blobs: [url.pathname, "502", request.method],
          doubles: [Date.now() - t0],
          indexes: [url.pathname.split("/").slice(0, 3).join("/")],
        });
      }
      return new Response("Pi origin unreachable", {
        status: 502,
        headers: {
          "x-served-by": "pi-tunnel-proxy-error",
          "content-type": "text/plain",
          "retry-after": "5",
        },
      });
    }
  },
} satisfies ExportedHandler<Env>;
