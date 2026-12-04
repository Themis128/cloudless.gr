// Proxy logic for Next.js 16+ (replaces deprecated middleware)
// Handles rate limiting, auth redirects, locale routing, and security headers

import { NextRequest, NextResponse } from "next/server";
import { routing } from "@/i18n/routing";
import { canonicalOrigin } from "@/lib/canonical-origin";
import { getClientIp as getSharedClientIp } from "@/lib/rate-limit";

const LOCALES = routing.locales as readonly string[];
const DEFAULT_LOCALE = routing.defaultLocale;

/**
 * localePrefix is "always". Unprefixed public paths like /store would otherwise
 * bind `[locale]=store` and 404 (especially with dynamicParams=false).
 * Leave /api and /portal on their dedicated App Router trees.
 */
/** First path segments owned by Next.js metadata file conventions
 *  (app/opengraph-image.tsx, app/twitter-image.tsx, app/icon.tsx,
 *  app/apple-icon.tsx, app/icons/[name]) — served at root, never localized. */
const METADATA_ROUTE_SEGMENTS = new Set([
  "opengraph-image",
  "twitter-image",
  "icon",
  "apple-icon",
  "icons",
]);

function redirectUnprefixedToDefaultLocale(
  request: NextRequest,
  pathname: string
): NextResponse | null {
  if (
    pathname.startsWith("/api/") ||
    pathname.startsWith("/portal") ||
    pathname.startsWith("/links") ||
    pathname.startsWith("/telegram") ||
    pathname.startsWith("/viber") ||
    pathname.startsWith("/_next")
  ) {
    return null;
  }
  // Next.js metadata file-convention routes live at the app root — they are
  // NOT locale-prefixed, and most carry no file extension so the generic
  // "has a dot" file check below misses them. Redirecting them into
  // /{locale}/... turns every og:image crawler fetch into a 404.
  const firstSegment = pathname.split("/")[1] ?? "";
  if (METADATA_ROUTE_SEGMENTS.has(firstSegment)) {
    return null;
  }
  // localePrefix is "always" — bare / must become /{defaultLocale}
  if (pathname === "/" || pathname === "") {
    return NextResponse.redirect(
      appUrl(`/${DEFAULT_LOCALE}${request.nextUrl.search}`, request),
      307
    );
  }
  const first = pathname.split("/")[1] ?? "";
  if (!first || LOCALES.includes(first)) return null;
  const last = pathname.split("/").pop() ?? "";
  if (last.includes(".")) return null;
  return NextResponse.redirect(
    appUrl(`/${DEFAULT_LOCALE}${pathname}${request.nextUrl.search}`, request),
    307
  );
}

/** Absolute URL for redirects. Never echo the listen bind (`0.0.0.0`) or CDN origin. */
function appUrl(path: string, request: NextRequest): URL {
  return new URL(path, canonicalOrigin(request));
}

const IS_DEV = process.env.NODE_ENV === "development";

const ADMIN_PATH = "/admin";
const ADMIN_PATH_EN = "/en/admin";
const DASHBOARD_PATH = "/dashboard";
const DASHBOARD_PATH_EN = "/en/dashboard";

const ALLOWED_ORIGINS = ["https://cloudless.gr", "https://www.cloudless.gr"];

function isAllowedOrigin(origin: string): boolean {
  return ALLOWED_ORIGINS.includes(origin);
}

function addCorsHeaders(response: NextResponse, request: NextRequest): NextResponse {
  const origin = request.headers.get("origin");
  if (origin && isAllowedOrigin(origin)) {
    response.headers.set("Access-Control-Allow-Origin", origin);
    response.headers.set("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
    response.headers.set("Access-Control-Allow-Headers", "Content-Type, Authorization, Stripe-Signature, X-Requested-With");
    response.headers.set("Access-Control-Allow-Credentials", "true");
    response.headers.set("Access-Control-Max-Age", "86400");
  }
  return response;
}

function handleOptionsRequest(request: NextRequest, nonce: string): NextResponse {
  const response = new NextResponse(null, { status: 204 });
  return addCorsHeaders(addSecurityHeaders(response, nonce), request);
}

const RATE_LIMITS = {
  ip: {
    limit: IS_DEV ? 1000 : 100,
    window: 10,
  },
  auth: {
    limit: IS_DEV ? 2000 : 200,
    window: 10,
  },
};

const ADMIN_RATE_LIMIT = {
  ip: {
    limit: IS_DEV ? 1000 : 50,
    window: 10,
  },
  auth: {
    limit: IS_DEV ? 2000 : 100,
    window: 10,
  },
};

const ipRequestMap = new Map<string, { count: number; resetTime: number }>();
const authRequestMap = new Map<string, { count: number; resetTime: number }>();

function isRateLimited(
  identifier: string,
  limit: number,
  window: number,
  store: Map<string, { count: number; resetTime: number }>
): boolean {
  const now = Date.now();
  const record = store.get(identifier);

  if (!record) {
    store.set(identifier, { count: 1, resetTime: now + window * 1000 });
    return false;
  }

  if (now > record.resetTime) {
    store.set(identifier, { count: 1, resetTime: now + window * 1000 });
    return false;
  }

  if (record.count >= limit) {
    return true;
  }

  store.set(identifier, { count: record.count + 1, resetTime: record.resetTime });
  return false;
}

function cleanupStaleEntries(
  store: Map<string, { count: number; resetTime: number }>
): void {
  const now = Date.now();
  for (const [key, record] of store.entries()) {
    if (now > record.resetTime) {
      store.delete(key);
    }
  }
}

function generateNonce(): string {
  if (typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Forward CSP nonce + pathname into the App Router request headers (for layout Scripts). */
function continueToApp(
  request: NextRequest,
  pathname: string,
  nonce: string
): NextResponse {
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("x-nonce", nonce);
  requestHeaders.set("x-pathname", pathname);
  const response = NextResponse.next({
    request: { headers: requestHeaders },
  });
  return addSecurityHeaders(response, nonce);
}

function addSecurityHeaders(response: NextResponse, nonce: string): NextResponse {
  response.headers.set(
    "Content-Security-Policy",
    buildCSP(nonce)
  );
  response.headers.set("X-Content-Type-Options", "nosniff");
  response.headers.set("X-Frame-Options", "DENY");
  response.headers.set(
    "Referrer-Policy",
    "strict-origin-when-cross-origin"
  );
  response.headers.set(
    "Permissions-Policy",
    "accelerometer=(), camera=(), geolocation=(), gyroscope=(), magnetometer=(), microphone=(), payment=(self), usb=(), hid=(), midi=(), serial=(), xr-spatial-tracking=(), fullscreen=(self), gamepad=(), bluetooth=(), display-capture=(), clipboard-read=(), clipboard-write=(), window-management=(), local-fonts=()"
  );
  // HSTS — production only. On localhost dev, this + upgrade-insecure-requests
  // in the CSP made Chrome upgrade http://localhost:4000 to https://, which
  // then fails (no TLS) and shows an ERR_ADDRESS_INVALID page. Two-year
  // max-age also poisons the browser's HSTS cache for `localhost` long after
  // dev is over.
  if (!IS_DEV) {
    response.headers.set(
      "Strict-Transport-Security",
      "max-age=63072000; includeSubDomains; preload"
    );
  }
  // Report-To header for CSP reporting
  response.headers.set(
    "Report-To",
    '{"group":"csp-endpoint","max_age":10886400,"endpoints":[{"url":"/api/csp-report"}],"include_subdomains":true}'
  );
  return response;
}

function buildCSP(nonce: string): string {
  return `
    default-src 'self';
    script-src 'self' 'nonce-${nonce}' 'strict-dynamic' 'unsafe-eval' https://challenges.cloudflare.com;
    style-src 'self' 'unsafe-inline' https:;
    img-src 'self' data: https: blob:;
    font-src 'self' https: data:;
    connect-src 'self' https: wss: https://www.google-analytics.com https://analytics.google.com https://www.googletagmanager.com https://snap.licdn.com https://px.ads.linkedin.com https://challenges.cloudflare.com;
    media-src 'self' https:;
    worker-src blob: 'self';
    object-src 'none';
    base-uri 'self';
    form-action 'self' https://www.facebook.com https://connect.facebook.net;
    frame-src 'self' https://www.googletagmanager.com https://td.doubleclick.net https://challenges.cloudflare.com;
    frame-ancestors 'none';
    ${IS_DEV ? "" : "upgrade-insecure-requests;"}
    report-uri /api/csp-report;
    report-to csp-endpoint;
  `.replace(/\s{2,}/g, " ").trim();
}

function readAuthToken(request: NextRequest): string | null {
  const authHeader = request.headers.get("authorization");
  if (authHeader?.startsWith("Bearer ")) {
    return authHeader.substring(7);
  }
  return null;
}

function readNextAuthJwt(request: NextRequest): string | null {
  const token = request.cookies.get("authjs.session-token")?.value ??
                request.cookies.get("next-auth.session-token")?.value;
  return token ?? null;
}

function isAdminFromSession(session: { groups?: string[] }): boolean {
  return (session.groups ?? []).includes("admin");
}

const AI_BOT_UA =
  /GPTBot|OAI-SearchBot|ChatGPT-User|ClaudeBot|Claude-SearchBot|Claude-User|anthropic-ai|PerplexityBot|Perplexity-User|Google-Extended|Applebot-Extended|CCBot|Bytespider|Amazonbot|meta-externalagent|YouBot|MistralAI-User|DuckAssistBot|cohere-ai/i;

function logAiBotFetch(request: NextRequest, pathname: string): void {
  const ua = request.headers.get("user-agent") ?? "";
  const match = ua.match(AI_BOT_UA);
  if (!match) return;
  // Structured line for Loki: which AI engine fetched what. Zero-cost,
  // no storage — grep pod logs for `"ai_bot_fetch"` to measure crawler interest.
  // eslint-disable-next-line no-console -- intentional structured telemetry line
  console.log(
    JSON.stringify({
      event: "ai_bot_fetch",
      bot: match[0],
      path: pathname,
      ip: getSharedClientIp(request) ?? "unknown",
    })
  );
}

export async function proxy(request: NextRequest): Promise<NextResponse> {
  const nonce = generateNonce();
  const pathname = request.nextUrl.pathname;

  logAiBotFetch(request, pathname);

  // Dotfile probes (/.env, /.git/config, /.aws/credentials, ...) must not
  // fall through to the app catch-all, which would serve the 200 homepage
  // and register a Sentry "Potential Security Risk" event for every scan.
  if (
    pathname
      .split("/")
      .some((segment) => segment.startsWith(".") && segment.length > 1 && segment !== ".well-known")
  ) {
    return new NextResponse(null, { status: 404 });
  }

  // Auth-gated app shells (login/dashboard/admin) return thin client
  // content to crawlers — flag them noindex so Google doesn't treat
  // them as Soft 404s and penalize the index.
  const isThinShell =
    /^\/(en|el|fr|de)?\/?(auth|dashboard|admin)(\/|$)/.test(pathname);
  // Direct origin hits (pi-origin.cloudless.gr via tunnel, NodePort,
  // localhost dev) reach the app without the cloudless2 worker. The worker
  // sets X-Cloudless-Edge-Proxy + X-Cloudless-Public-Host; X-Forwarded-Host
  // remains as a compatibility signal because cloudflared can overwrite it.
  // Direct hits lack the trusted edge marker and are tagged noindex so the
  // origin hostname cannot index as duplicate content.
  //
  // The marker headers alone are spoofable by anyone who can reach the
  // origin directly, so when EDGE_PROXY_SECRET is configured on both the
  // worker and this app, the worker must also present it in
  // X-Cloudless-Edge-Auth. Until the secret is set everywhere the legacy
  // marker check remains so the two deploys can land in either order.
  const PUBLIC_ORIGIN_HOSTS = new Set(["cloudless.gr", "www.cloudless.gr"]);
  const requestHost = (request.headers.get("host") ?? "").toLowerCase();
  const requestHostOnly = requestHost.split(":")[0];
  const xForwardedHost = request.headers.get("x-forwarded-host")?.toLowerCase() ?? null;
  const firstForwardedHost = xForwardedHost?.split(",")[0].trim() ?? null;
  const edgeProxy = request.headers.get("x-cloudless-edge-proxy")?.toLowerCase() ?? null;
  const edgePublicHost =
    request.headers.get("x-cloudless-public-host")?.split(",")[0].trim().toLowerCase() ?? null;
  const edgeHostOnly = edgePublicHost?.split(":")[0] ?? null;
  const edgeSecret = process.env.EDGE_PROXY_SECRET;
  const edgeAuthenticated = edgeSecret
    ? request.headers.get("x-cloudless-edge-auth") === edgeSecret
    : true;
  const isEdgeProxy =
    edgeProxy === "pi-tunnel-proxy" &&
    edgeAuthenticated &&
    edgeHostOnly != null &&
    PUBLIC_ORIGIN_HOSTS.has(edgeHostOnly);
  const isWorkerProxied =
    edgeAuthenticated &&
    (isEdgeProxy ||
      (firstForwardedHost != null &&
        PUBLIC_ORIGIN_HOSTS.has(firstForwardedHost.split(":")[0]) &&
        firstForwardedHost !== requestHost));
  const isDirectOrigin =
    !PUBLIC_ORIGIN_HOSTS.has(requestHostOnly) && !isWorkerProxied;
  const noindexRes = async (res: Promise<NextResponse>): Promise<NextResponse> => {
    const r = await res;
    if (isThinShell || isDirectOrigin) r.headers.set("X-Robots-Tag", "noindex, nofollow");
    return r;
  };

  // Skip HTTPS redirect for health checks (internal NodePort calls)
  if (pathname === "/api/health" || pathname.endsWith("/api/health")) {
    if (pathname.startsWith("/api/")) {
      return noindexRes(handleApiRoute(request, pathname, nonce));
    }
    return noindexRes(handlePageRoute(request, pathname, nonce));
  }


  const forwardedProto = request.headers.get("x-forwarded-proto");
  const isHttps = forwardedProto === "https" || request.nextUrl.protocol === "https:";

  // Internal mocked requests — e.g. the /_next/image optimizer's
  // fetchInternalImage — carry literally zero headers. Redirecting them
  // returns the 308 HTML body as the "image" upstream, so only redirect
  // requests that present at least one header (every real client does).
  const isInternalMock = request.headers.keys().next().done === true;

  if (!isHttps && !isInternalMock && process.env.NODE_ENV === "production") {
    const httpsUrl = appUrl(`${request.nextUrl.pathname}${request.nextUrl.search}`, request);
    httpsUrl.protocol = "https:";
    return NextResponse.redirect(httpsUrl, 308);
  }

  if (pathname.startsWith("/api/")) {
    return noindexRes(handleApiRoute(request, pathname, nonce));
  }

  return noindexRes(handlePageRoute(request, pathname, nonce));
}

async function handleApiRoute(
  request: NextRequest,
  pathname: string,
  nonce: string
): Promise<NextResponse> {
  // Handle OPTIONS preflight requests
  if (request.method === "OPTIONS") {
    return handleOptionsRequest(request, nonce);
  }

  const ip = getSharedClientIp(request) || "unknown";
  const authToken = readAuthToken(request);
  const method = request.method.toUpperCase();

  let limitConfig = RATE_LIMITS.ip;
  if (pathname.startsWith("/api/admin/")) {
    if (!authToken) {
      // Unauthenticated probes of admin APIs stay tightly capped.
      limitConfig = ADMIN_RATE_LIMIT.ip;
    } else if (method === "GET" || method === "HEAD") {
      // Dashboard pages fan out many parallel GETs (SEO alone = 6). Each route
      // still enforces requireAdmin — use the general auth budget so reads do
      // not 429 during normal browsing.
      limitConfig = RATE_LIMITS.auth;
    } else {
      limitConfig = ADMIN_RATE_LIMIT.auth;
    }
  } else if (authToken) {
    limitConfig = RATE_LIMITS.auth;
  }

  const identifier = authToken || ip;
  if (isRateLimited(identifier, limitConfig.limit, limitConfig.window,
                   authToken ? authRequestMap : ipRequestMap)) {
    const response = new NextResponse("Too Many Requests", {
      status: 429,
      headers: {
        "Retry-After": String(limitConfig.window),
        "X-RateLimit-Limit": String(limitConfig.limit),
        "X-RateLimit-Remaining": "0",
        "X-RateLimit-Reset": String(Math.ceil((Date.now() + limitConfig.window * 1000) / 1000)),
      },
    });
    return addCorsHeaders(addSecurityHeaders(response, nonce), request);
  }

  if (shouldSampleCleanup()) {
    cleanupStaleEntries(authRequestMap);
    cleanupStaleEntries(ipRequestMap);
  }

  // Calculate remaining for rate-limit headers
  const store = authToken ? authRequestMap : ipRequestMap;
  const record = store.get(identifier);
  const remaining = record ? Math.max(0, limitConfig.limit - record.count) : limitConfig.limit - 1;

  const response = NextResponse.next();
  response.headers.set("X-RateLimit-Limit", String(limitConfig.limit));
  response.headers.set("X-RateLimit-Remaining", String(remaining));
  return addCorsHeaders(addSecurityHeaders(response, nonce), request);
}

/** Cryptographic coin-flip for rare map cleanup (avoids Math.random S2245). */
function shouldSampleCleanup(probability = 0.01): boolean {
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return (buf[0] as number) / 2 ** 32 < probability;
}

/** Builds the locale-aware `/auth/login?redirect=...` path for unauthenticated redirects. */
function buildLoginRedirectPath(pathname: string): string {
  const basePath = pathname.split("/")[1] ?? "";
  if (LOCALES.includes(basePath)) {
    const bare = pathname === `/${basePath}` ? "/" : pathname.slice(`${basePath}/`.length) || "/";
    return `/${basePath}/auth/login?redirect=${encodeURIComponent(bare)}`;
  }
  return `/auth/login?redirect=${encodeURIComponent(pathname === "/" ? "/" : pathname)}`;
}

/** Validates the D1 session token and returns the appropriate response, or null to fall through to NextAuth. */
async function handleD1SessionRoute(
  request: NextRequest,
  pathname: string,
  nonce: string,
  d1SessionToken: string,
  isAdminRoute: boolean,
  isPostLoginRoute: boolean
): Promise<NextResponse | null> {
  try {
    const { getUserBySession, isAdmin, getAuthDbFromEnv } = await import("@/lib/auth-d1");
    const db = getAuthDbFromEnv();
    if (!db) return null;

    const user = await getUserBySession(db, d1SessionToken);
    if (!user) {
      return NextResponse.redirect(appUrl(buildLoginRedirectPath(pathname), request), 307);
    }

    const isAdminUser = await isAdmin(db, user.id);

    if (isPostLoginRoute) {
      const preferEn = pathname.startsWith("/en");
      const adminDest = preferEn ? ADMIN_PATH_EN : ADMIN_PATH;
      const dashDest = preferEn ? DASHBOARD_PATH_EN : DASHBOARD_PATH;
      return NextResponse.redirect(appUrl(isAdminUser ? adminDest : dashDest, request), 307);
    }

    if (isAdminRoute && !isAdminUser) {
      const dest = pathname.startsWith("/en") ? DASHBOARD_PATH_EN : DASHBOARD_PATH;
      return NextResponse.redirect(appUrl(dest, request), 307);
    }

    return continueToApp(request, pathname, nonce);
  } catch {
    return null;
  }
}

/** Validates the NextAuth JWT session and returns the appropriate response. */
async function handleNextAuthRoute(
  request: NextRequest,
  pathname: string,
  nonce: string,
  isAdminRoute: boolean,
  isPostLoginRoute: boolean
): Promise<NextResponse> {
  try {
    const { getToken } = await import("next-auth/jwt");
    const session = await getToken({ req: request as unknown as Request });

    if (!session) {
      return NextResponse.redirect(appUrl(buildLoginRedirectPath(pathname), request), 307);
    }

    if (isPostLoginRoute) {
      const preferEn = pathname.startsWith("/en");
      const adminDest = preferEn ? ADMIN_PATH_EN : ADMIN_PATH;
      const dashDest = preferEn ? DASHBOARD_PATH_EN : DASHBOARD_PATH;
      return NextResponse.redirect(
        appUrl(isAdminFromSession(session) ? adminDest : dashDest, request),
        307
      );
    }

    if (isAdminRoute && !isAdminFromSession(session)) {
      const dest = pathname.startsWith("/en") ? DASHBOARD_PATH_EN : DASHBOARD_PATH;
      return NextResponse.redirect(appUrl(dest, request), 307);
    }

    return continueToApp(request, pathname, nonce);
  } catch {
    return NextResponse.redirect(appUrl(buildLoginRedirectPath(pathname), request), 307);
  }
}

function isPostLoginPath(pathname: string): boolean {
  return (
    pathname.startsWith("/auth/post-login") ||
    pathname === "/auth/post-login" ||
    pathname.startsWith("/en/auth/post-login")
  );
}

async function handleProtectedPageRoute(
  request: NextRequest,
  pathname: string,
  nonce: string,
  isAdminRoute: boolean,
  isPostLoginRoute: boolean
): Promise<NextResponse> {
  // E2E bypass: if e2e_admin cookie is set, allow access to admin routes
  if (request.cookies.get("e2e_admin")?.value === "1" && isAdminRoute) {
    return continueToApp(request, pathname, nonce);
  }

  const sessionToken = readNextAuthJwt(request);
  const sessionCookie = request.cookies.get("authjs.session-token")?.value;
  const chunkedCookie = request.cookies.get("authjs.session-token.0")?.value;
  const d1SessionToken = request.cookies.get("session_token")?.value;
  const hasSessionToken = sessionToken || sessionCookie || chunkedCookie || d1SessionToken;

  if (!hasSessionToken) {
    if (isPostLoginRoute) {
      const basePath = pathname.split("/")[1] || "";
      const loginPath = LOCALES.includes(basePath) ? `/${basePath}/auth/login` : "/auth/login";
      return NextResponse.redirect(appUrl(loginPath, request), 307);
    }
    return NextResponse.redirect(appUrl(buildLoginRedirectPath(pathname), request), 307);
  }

  if (d1SessionToken && !sessionToken && !sessionCookie && !chunkedCookie) {
    const d1Result = await handleD1SessionRoute(
      request,
      pathname,
      nonce,
      d1SessionToken,
      isAdminRoute,
      isPostLoginRoute
    );
    if (d1Result) return d1Result;
  }

  return handleNextAuthRoute(request, pathname, nonce, isAdminRoute, isPostLoginRoute);
}

async function handlePageRoute(
  request: NextRequest,
  pathname: string,
  nonce: string
): Promise<NextResponse> {
  const isRscPrefetch = request.nextUrl.searchParams.has("_rsc");
  if (!isRscPrefetch) {
    const identifier = getSharedClientIp(request) || "unknown";
    if (isRateLimited(identifier, RATE_LIMITS.ip.limit, RATE_LIMITS.ip.window, ipRequestMap)) {
      return new NextResponse("Too Many Requests", {
        status: 429,
        headers: {
          "Retry-After": String(RATE_LIMITS.ip.window),
        },
      });
    }
  }

  if (shouldSampleCleanup()) {
    cleanupStaleEntries(ipRequestMap);
  }

  const localeRedirect = redirectUnprefixedToDefaultLocale(request, pathname);
  if (localeRedirect) {
    return addSecurityHeaders(localeRedirect, nonce);
  }

  const isAdminRoute = pathname.startsWith(ADMIN_PATH) || pathname.startsWith(ADMIN_PATH_EN);
  const isDashboardRoute =
    pathname.startsWith(DASHBOARD_PATH) || pathname.startsWith(DASHBOARD_PATH_EN);
  const isPostLoginRoute = isPostLoginPath(pathname);

  if (isAdminRoute || isDashboardRoute || isPostLoginRoute) {
    return handleProtectedPageRoute(
      request,
      pathname,
      nonce,
      isAdminRoute,
      isPostLoginRoute
    );
  }

  return continueToApp(request, pathname, nonce);
}

export const config = {
  matcher: [
    /*
     * Match all request paths except for the ones starting with:
     * - api/health (health checks)
     * - _next/static (static files)
     * - _next/image (image optimization files)
     * - manifest.webmanifest (PWA manifest)
     * - sw.js (service worker)
     * - offline.html (offline page)
     * - .well-known/ (well-known URLs)
     * - files with extensions: svg, png, jpg, jpeg, gif, webp, ico, css, js, mjs, map, woff, woff2, ttf, eot, otf, html
     *
     * `[^?]+\.` (not `[^/]+\.`): the extension check must see past path
     * separators or subdirectory assets like /icons/icon-192.png still run
     * the middleware. With a headerless internal request (the /_next/image
     * optimizer's mock fetch) that means a 308 HTML body instead of the
     * file — the entire image optimizer 400s "isn't a valid image".
     */
    "/((?!api/health|_next/static|_next/image|manifest\\.webmanifest|sw\\.js|offline\\.html|\\.well-known|[^?]+\\.(?:svg|png|jpg|jpeg|gif|webp|ico|css|js|mjs|map|woff|woff2|ttf|eot|otf|html)).*)",
  ],
};

export default proxy;

// Re-export for tests that check source file content
export { RATE_LIMITS, ADMIN_RATE_LIMIT };
