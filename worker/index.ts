/**
 * Cloudflare Worker entry. Serves the built SPA (via the static-assets binding,
 * configured in wrangler.jsonc) and proxies the app's `/api/*` calls to the
 * upstream financial APIs.
 *
 * Why the proxy exists: the browser can't call Yahoo / MarketData.app / IBKR
 * Flex directly — they send no permissive CORS headers, and the upstreams
 * reject the browser's default `User-Agent` (and won't let JS override it).
 * In dev this is Vite's `server.proxy` (vite.config.ts); in production it's
 * this Worker. The app code is identical in both: it always hits same-origin
 * `/api/...` paths. This is the faithful production port of that dev proxy.
 *
 * Security: this forwards user-supplied tokens (IBKR Flex token, MarketData
 * bearer) to third parties, so it is locked down:
 *  - only allow-listed paths on the three known upstream hosts are reachable;
 *  - only our own pages may call it (Origin / Sec-Fetch-Site), GET/HEAD only;
 *  - the Flex token arrives in a header and is moved into IBKR's `t=` param
 *    here, so current clients never put it in a request URL (and thus never
 *    in logs, caches or HAR files);
 *  - only a handful of response headers pass back, redirects aren't followed
 *    (a bearer must not ride a redirect), and nothing is cacheable.
 * It is NOT a general-purpose open proxy.
 */

interface Env {
  // Static-assets binding (see wrangler.jsonc `assets.binding`).
  ASSETS: { fetch: (req: Request) => Promise<Response> };
  /** Set to "1" (in .dev.vars) to allow localhost callers under `wrangler dev`. */
  ALLOW_LOCALHOST?: string;
}

/** An upstream host + how to map the incoming path onto it. */
type Upstream = {
  origin: string;
  /** Map the incoming pathname to the upstream pathname. */
  rewrite: (pathname: string) => string;
  /** Upstream paths this host may be asked for (checked after rewrite). */
  allow: RegExp;
};

/** One upstream route: the `/api/*` prefix → target origin + path rewrite + UA. */
type Route = {
  prefix: string;
  origin: string;
  /** Upstream paths this route may reach (after rewrite). */
  allow: RegExp;
  /** Map the incoming pathname to the upstream pathname. */
  rewrite: (pathname: string) => string;
  /** Alternate hosts tried, in order, when the primary fails transiently. */
  fallbacks?: Upstream[];
  userAgent: string;
  /** Header carrying a token to move into the upstream query string. */
  tokenHeader?: { name: string; param: string };
  /** Forward the caller's Authorization header to this upstream only. */
  forwardAuth?: boolean;
  /** Treat upstream HTTP 403 as transient and fail over to fallback hosts.
   *  True for IBKR Flex, which reports auth/token errors as HTTP 200 XML —
   *  any HTTP 403 from IBKR's edge is an Akamai WAF or Cloudflare-egress block. */
  retryOn403?: boolean;
};

/** Reject percent-encoded path separators or dot-segments (`%2F`, `%5C`, `%2E`).
 *  `URL.pathname` normalizes literal `..` segments but leaves `%2F` untouched,
 *  which could traverse upstream routers that decode path segments before routing. */
const ENCODED_TRAVERSAL_RE = /%(?:2f|5c|2e)/i;

/** Non-executable data MIME types safe to pass back from upstream APIs.
 *  Anything else (e.g. upstream `text/html` or `image/svg+xml` error pages)
 *  is downgraded to `text/plain; charset=utf-8`. */
const SAFE_CONTENT_TYPES = [
  /^application\/json\b/i,
  /^(?:text|application)\/xml\b/i,
  /^text\/plain\b/i,
];

// Mirrors vite.config.ts proxy table (targets, rewrites, User-Agents).
const ROUTES: Route[] = [
  {
    prefix: "/api/yahoo",
    origin: "https://query1.finance.yahoo.com",
    allow: /^\/v\d+\/finance\/(chart|quote|search)(\/[A-Za-z0-9.^=%\-_]+)?$/,
    rewrite: (p) => p.replace(/^\/api\/yahoo/, ""),
    // Yahoo rejects non-browser UAs; mirror the dev proxy's Mozilla string.
    userAgent:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36",
  },
  {
    prefix: "/api/marketdata",
    origin: "https://api.marketdata.app",
    allow: /^\/v1\/options\/quotes\/[A-Za-z0-9.\-_]+\/?$/,
    rewrite: (p) => p.replace(/^\/api\/marketdata/, ""),
    userAgent: "picofolio/0.1 options-client",
    forwardAuth: true,
  },
  {
    // IBKR's current Flex Web Service host. The legacy gdcdyn host is kept as
    // a fallback: its DNS rotates through addresses Cloudflare refuses to
    // connect to from a Worker (error 1000), failing ~1 in 4 requests.
    prefix: "/api/ibkr/flex",
    origin: "https://ndcdyn.interactivebrokers.com",
    allow: /^\/AccountManagement\/FlexWebService\/(SendRequest|GetStatement)$/,
    rewrite: (p) =>
      p.replace(/^\/api\/ibkr\/flex\/FlexStatementService\./, "/AccountManagement/FlexWebService/"),
    fallbacks: [
      {
        origin: "https://gdcdyn.interactivebrokers.com",
        allow: /^\/Universal\/servlet\/FlexStatementService\.(SendRequest|GetStatement)$/,
        rewrite: (p) => p.replace(/^\/api\/ibkr\/flex/, "/Universal/servlet"),
      },
    ],
    userAgent: "picofolio/0.1 flex-client",
    tokenHeader: { name: "X-Flex-Token", param: "t" },
    retryOn403: true,
  },
];

/** Response headers worth passing back; everything else is dropped. */
const PASS_HEADERS = ["content-type", "content-length", "content-encoding", "retry-after"];

/** Security headers applied to every `/api/*` response (`public/_headers` only
 *  covers static assets). Prevents upstream HTML/SVG error pages from ever
 *  rendering or running scripts on the app origin. */
const API_SECURITY_HEADERS: Record<string, string> = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "default-src 'none'; sandbox; frame-ancestors 'none'",
  "Referrer-Policy": "no-referrer",
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
};

const UPSTREAM_TIMEOUT_MS = 20_000;

function isAllowedOrigin(origin: string, env: Env): boolean {
  try {
    const u = new URL(origin);
    const h = u.hostname;
    if (h === "localhost" || h === "127.0.0.1") return env.ALLOW_LOCALHOST === "1";
    return (
      u.protocol === "https:" &&
      (h === "picofolio.app" || h.endsWith(".picofolio.app") || h.endsWith(".picofolio.workers.dev"))
    );
  } catch {
    return false;
  }
}

/**
 * Only our own pages may drive the proxy in browsers. Browsers always send
 * Sec-Fetch-Site on fetch(); same-origin GETs may omit Origin, so accept
 * either a same-origin fetch-metadata header or an allow-listed Origin.
 * Non-browser clients without headers are refused; pair with Cloudflare WAF
 * rate limiting on `/api/*` to throttle spoofed script callers.
 */
function isAllowedCaller(request: Request, env: Env): boolean {
  const origin = request.headers.get("Origin");
  if (origin != null) return isAllowedOrigin(origin, env);
  return request.headers.get("Sec-Fetch-Site") === "same-origin";
}

/** A browser navigation to a client-side route other than the landing page. */
function isAppNavigation(request: Request, url: URL): boolean {
  if (request.method !== "GET" && request.method !== "HEAD") return false;
  if (url.pathname === "/" || /\.[a-z0-9]+$/i.test(url.pathname)) return false;
  return (request.headers.get("Accept") ?? "").includes("text/html");
}

function deny(
  status: number,
  text: string,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(text, {
    status,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      ...API_SECURITY_HEADERS,
      ...extraHeaders,
    },
  });
}

/** Read at most `maxBytes` from a response clone so large error pages can't
 *  exhaust Worker memory while inspecting for Cloudflare 10xx codes. */
async function readPrefix(res: Response, maxBytes: number): Promise<string> {
  const clone = res.clone();
  const reader = clone.body?.getReader();
  if (!reader) return (await clone.text().catch(() => "")).slice(0, maxBytes);
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { value, done } = await reader.read();
      if (done || !value) break;
      const take = value.subarray(0, maxBytes - total);
      chunks.push(take);
      total += take.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return new TextDecoder().decode(merged);
}

/** Upstream failures worth another attempt: 5xx, Cloudflare's own fetch errors
 *  (e.g. 1000 "DNS points to prohibited IP", surfaced as a 403 with an
 *  "error code: 10xx" body), and any 403 on routes that never use HTTP 403
 *  for API errors (IBKR Flex → Akamai WAF block on a Cloudflare egress IP). */
async function isTransient(res: Response, retryOn403 = false): Promise<boolean> {
  if (res.status >= 500) return true;
  if (res.status !== 403) return false;
  if (retryOn403) return true;
  const text = await readPrefix(res, 128);
  return /^error code: 10\d\d/.test(text.trim());
}

async function discardBody(res: Response | null): Promise<void> {
  if (!res?.body) return;
  await res.body.cancel().catch(() => {});
}

function sanitizeContentType(raw: string | null): string {
  if (raw && SAFE_CONTENT_TYPES.some((re) => re.test(raw.trim()))) return raw;
  return "text/plain; charset=utf-8";
}

const MAX_ATTEMPTS = 3;

async function proxy(request: Request, route: Route): Promise<Response> {
  const url = new URL(request.url);
  if (ENCODED_TRAVERSAL_RE.test(url.pathname)) return deny(404, "Not found");

  const upstreams: Upstream[] = [
    { origin: route.origin, rewrite: route.rewrite, allow: route.allow },
    ...(route.fallbacks ?? []),
  ];

  // Build (and allow-list) every candidate URL before touching the network.
  const targets: URL[] = [];
  for (const u of upstreams) {
    const target = new URL(u.origin);
    target.pathname = u.rewrite(url.pathname);
    // The URL setter normalizes dot-segments — check the result, not the input.
    if (
      target.origin !== u.origin ||
      ENCODED_TRAVERSAL_RE.test(target.pathname) ||
      !u.allow.test(target.pathname)
    ) {
      continue;
    }
    target.search = url.search;
    if (route.tokenHeader) {
      const { name, param } = route.tokenHeader;
      // Current clients send the token in the header. A `t=` in the URL comes
      // from a tab still running a pre-header build: rejecting it can't un-send
      // the token, and the old bundle can't show a useful error — so honour it
      // (invocation logs are off) and let the reload migrate the tab.
      const token = request.headers.get(name) ?? url.searchParams.get(param);
      target.searchParams.delete(param);
      if (token) target.searchParams.set(param, token);
    }
    targets.push(target);
  }
  if (targets.length === 0) return deny(404, "Not found");

  // Forward only what the upstream needs; never reflect arbitrary headers.
  const headers = new Headers();
  headers.set("User-Agent", route.userAgent);
  if (route.forwardAuth) {
    const auth = request.headers.get("Authorization");
    if (auth) headers.set("Authorization", auth); // MarketData bearer
  }
  const accept = request.headers.get("Accept");
  if (accept) headers.set("Accept", accept);

  // Routes with fallback hosts get up to MAX_ATTEMPTS across candidates;
  // single-host routes retry at most once to avoid hammering an unhealthy host.
  const maxAttempts = targets.length > 1 ? MAX_ATTEMPTS : 2;
  let upstream: Response | null = null;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const target = targets[attempt % targets.length]!;
    try {
      const signal =
        typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
          ? AbortSignal.timeout(UPSTREAM_TIMEOUT_MS)
          : undefined;
      const res = await fetch(target.toString(), {
        method: request.method,
        headers,
        redirect: "manual",
        ...(signal ? { signal } : {}),
      });
      if (attempt < maxAttempts - 1 && (await isTransient(res, route.retryOn403))) {
        await discardBody(res);
        continue;
      }
      upstream = res;
      break;
    } catch {
      // Network-level failure or timeout — try the next candidate.
    }
  }
  if (!upstream || (await isTransient(upstream, route.retryOn403))) {
    const blockedByWaf = upstream?.status === 403 && Boolean(route.retryOn403);
    await discardBody(upstream);
    if (blockedByWaf) {
      return deny(
        502,
        "IBKR's firewall temporarily blocked our sync server — try again in a minute, or import a Flex XML file.",
        { "X-Proxy-Error": "upstream-blocked" },
      );
    }
    return deny(502, "Upstream unreachable from the sync proxy — try again in a minute.");
  }

  // Upstream redirects surface as a gateway error rather than being followed.
  if (upstream.status >= 300 && upstream.status < 400) {
    await discardBody(upstream);
    return deny(502, "Upstream redirect refused by the sync proxy.");
  }

  const respHeaders = new Headers();
  for (const h of PASS_HEADERS) {
    const v = upstream.headers.get(h);
    if (v) respHeaders.set(h, v);
  }
  respHeaders.set(
    "Content-Type",
    sanitizeContentType(upstream.headers.get("content-type")),
  );
  for (const [k, v] of Object.entries(API_SECURITY_HEADERS)) {
    respHeaders.set(k, v);
  }
  return new Response(upstream.body, { status: upstream.status, headers: respHeaders });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname.startsWith("/api/")) {
      const route = ROUTES.find(
        (r) => url.pathname === r.prefix || url.pathname.startsWith(r.prefix + "/"),
      );
      if (!route) return deny(404, "Not found");
      if (request.method !== "GET" && request.method !== "HEAD") {
        return deny(405, "Method not allowed");
      }
      if (!isAllowedCaller(request, env)) {
        return deny(403, "Forbidden", { "X-Proxy-Error": "caller-forbidden" });
      }
      return proxy(request, route);
    }

    // App routes (/overview, /holdings, …) get the plain SPA shell; "/" keeps
    // index.html, which carries the prerendered landing page. Otherwise a
    // set-up user deep-linking into the app would see landing markup flash
    // before the bundle takes over. (html_handling serves app.html at /app.)
    if (isAppNavigation(request, url)) {
      return env.ASSETS.fetch(new Request(new URL("/app", url), request));
    }
    return env.ASSETS.fetch(request);
  },
};
