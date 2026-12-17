// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "./index";

const env = { ASSETS: { fetch: async () => new Response("asset") } };
const SAME = { "Sec-Fetch-Site": "same-origin" };

function call(path: string, headers: Record<string, string> = SAME, method = "GET") {
  return worker.fetch(new Request(`https://picofolio.app${path}`, { method, headers }), env);
}

function mockUpstream(res = new Response("<ok/>", { headers: { "content-type": "text/xml", "set-cookie": "a=b", server: "x" } })) {
  const f = vi.fn(async (..._args: unknown[]) => res);
  vi.stubGlobal("fetch", f);
  return f;
}

afterEach(() => vi.unstubAllGlobals());

describe("worker navigation", () => {
  const seen: string[] = [];
  const assetsEnv = {
    ASSETS: {
      fetch: async (r: Request) => {
        seen.push(new URL(r.url).pathname);
        return new Response("asset");
      },
    },
  };
  const nav = (path: string) =>
    worker.fetch(new Request(`https://picofolio.app${path}`, { headers: { Accept: "text/html" } }), assetsEnv);

  it("serves the app shell for app routes, index for / and files as-is", async () => {
    await nav("/overview");
    await nav("/watchlist");
    await nav("/");
    await nav("/og.png");
    expect(seen).toEqual(["/app", "/app", "/", "/og.png"]);
  });
});

describe("worker proxy", () => {
  it("moves the Flex token from header to IBKR's t= param", async () => {
    const f = mockUpstream();
    const res = await call("/api/ibkr/flex/FlexStatementService.SendRequest?q=123&v=3", {
      ...SAME,
      "X-Flex-Token": "secret",
    });
    expect(res.status).toBe(200);
    const target = new URL(String(f.mock.calls[0]![0]));
    expect(target.host).toBe("ndcdyn.interactivebrokers.com");
    expect(target.pathname).toBe("/AccountManagement/FlexWebService/SendRequest");
    expect(target.searchParams.get("t")).toBe("secret");
    expect(target.searchParams.get("q")).toBe("123");
  });

  it("still accepts a legacy t= from stale tabs; header wins when both are sent", async () => {
    const f = mockUpstream();
    expect((await call("/api/ibkr/flex/FlexStatementService.SendRequest?t=old&q=1")).status).toBe(200);
    expect(new URL(String(f.mock.calls[0]![0])).searchParams.get("t")).toBe("old");
    await call("/api/ibkr/flex/FlexStatementService.SendRequest?t=old&q=1", { ...SAME, "X-Flex-Token": "new" });
    expect(new URL(String(f.mock.calls[1]![0])).searchParams.getAll("t")).toEqual(["new"]);
  });

  it("only reaches allow-listed upstream paths (including encoded traversal)", async () => {
    const f = mockUpstream();
    for (const p of [
      "/api/ibkr/flex/../../../etc",
      "/api/ibkr/flex/%2e%2e/%2e%2e/admin",
      "/api/ibkr/flexfoo/FlexStatementService.SendRequest",
      "/api/yahoo//evil.com/x",
      "/api/yahoo/v8/finance/chart/..%2F..%2Fadmin",
      "/api/yahoo/v8/finance/chart/%2e%2e%2fadmin",
      "/api/marketdata/v1/user",
      "/api/marketdata/v1/options/chains/AAPL/",
      "/api/marketdata/v1/options/quotes/..%2F..%2F..%2Fuser/",
    ]) {
      // Either refused, or normalized out of /api/ into the static assets.
      const res = await call(p);
      expect(await res.text()).not.toBe("<ok/>");
    }
    expect(f).not.toHaveBeenCalled();
  });

  it("sets strict API security headers, downgrades HTML content-types, and scopes Authorization", async () => {
    const f = mockUpstream(
      new Response("<html><script>alert(1)</script></html>", {
        headers: { "content-type": "text/html; charset=utf-8" },
      }),
    );
    const res = await call("/api/yahoo/v1/finance/search?q=x", {
      ...SAME,
      Authorization: "Bearer secret",
    });
    expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(res.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(res.headers.get("strict-transport-security")).toContain("max-age=");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    // Authorization is NOT forwarded to Yahoo…
    const yahooInit = f.mock.calls[0]![1] as RequestInit;
    expect(new Headers(yahooInit.headers).get("Authorization")).toBeNull();

    // …but IS forwarded to MarketData.
    await call("/api/marketdata/v1/options/quotes/AAPL250117C00150000/", {
      ...SAME,
      Authorization: "Bearer md-secret",
    });
    const mdInit = f.mock.calls[1]![1] as RequestInit;
    expect(new Headers(mdInit.headers).get("Authorization")).toBe("Bearer md-secret");

    // Denied responses carry security headers too.
    const denied = await call("/api/yahoo/v1/finance/search?q=x", {});
    expect(denied.status).toBe(403);
    expect(denied.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(denied.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("allows the app's real endpoints", async () => {
    const f = mockUpstream();
    for (const p of [
      "/api/yahoo/v8/finance/chart/0700.HK?range=1y",
      "/api/yahoo/v8/finance/chart/%5EGSPC",
      "/api/yahoo/v8/finance/chart/EURUSD%3DX",
      "/api/yahoo/v1/finance/search?q=nv",
      "/api/marketdata/v1/options/quotes/AAPL250117C00150000/",
    ]) {
      expect((await call(p)).status).toBe(200);
    }
    expect(f).toHaveBeenCalledTimes(5);
  });

  it("gates callers: no fetch metadata, foreign or workers.dev origins are refused", async () => {
    mockUpstream();
    const p = "/api/yahoo/v1/finance/search?q=x";
    expect((await call(p, {})).status).toBe(403);
    expect((await call(p, { Origin: "https://evil.com" })).status).toBe(403);
    expect((await call(p, { Origin: "https://attacker.workers.dev" })).status).toBe(403);
    expect((await call(p, { Origin: "http://localhost:8787" })).status).toBe(403);
    expect((await call(p, { Origin: "https://picofolio.app" })).status).toBe(200);
  });

  it("rejects non-GET, strips upstream headers, marks no-store, blocks redirects", async () => {
    mockUpstream();
    expect((await call("/api/yahoo/v1/finance/search", SAME, "POST")).status).toBe(405);
    const res = await call("/api/yahoo/v1/finance/search?q=x");
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(res.headers.get("server")).toBeNull();
    expect(res.headers.get("content-type")).toBe("text/xml");
    expect(res.headers.get("cache-control")).toBe("no-store");
    mockUpstream(new Response(null, { status: 302, headers: { location: "https://evil.com" } }));
    expect((await call("/api/yahoo/v1/finance/search?q=x")).status).toBe(502);
  });

  it("retries Cloudflare error 1000 on the fallback host, then succeeds", async () => {
    const f = vi.fn(async (..._args: unknown[]) => new Response("<ok/>", { headers: { "content-type": "text/xml" } }));
    f.mockResolvedValueOnce(new Response("error code: 1000", { status: 403 }));
    vi.stubGlobal("fetch", f);
    const res = await call("/api/ibkr/flex/FlexStatementService.GetStatement?q=9&v=3", { ...SAME, "X-Flex-Token": "t" });
    expect(res.status).toBe(200);
    expect(f).toHaveBeenCalledTimes(2);
    const second = new URL(String(f.mock.calls[1]![0]));
    expect(second.host).toBe("gdcdyn.interactivebrokers.com");
    expect(second.pathname).toBe("/Universal/servlet/FlexStatementService.GetStatement");
    expect(second.searchParams.get("t")).toBe("t");
  });

  it("fails over to gdcdyn when ndcdyn returns an Akamai Access Denied 403, and returns 502 if all attempts are blocked", async () => {
    const akamai = () =>
      new Response("<!doctype html><html><title>Access Denied</title></html>", {
        status: 403,
        headers: { "content-type": "text/html" },
      });

    // Attempt 1 (ndcdyn) blocked by Akamai → attempt 2 (gdcdyn) succeeds.
    const f = vi.fn(async (..._args: unknown[]) => new Response("<ok/>", { headers: { "content-type": "text/xml" } }));
    f.mockResolvedValueOnce(akamai());
    vi.stubGlobal("fetch", f);
    const ok = await call("/api/ibkr/flex/FlexStatementService.SendRequest?q=1&v=3", {
      ...SAME,
      "X-Flex-Token": "t",
    });
    expect(ok.status).toBe(200);
    expect(f).toHaveBeenCalledTimes(2);
    expect(new URL(String(f.mock.calls[1]![0])).host).toBe("gdcdyn.interactivebrokers.com");

    // All attempts blocked → 502 with X-Proxy-Error: upstream-blocked (not raw 403).
    const allBlocked = vi.fn(async () => akamai());
    vi.stubGlobal("fetch", allBlocked);
    const blocked = await call("/api/ibkr/flex/FlexStatementService.SendRequest?q=1&v=3", {
      ...SAME,
      "X-Flex-Token": "t",
    });
    expect(blocked.status).toBe(502);
    expect(blocked.headers.get("x-proxy-error")).toBe("upstream-blocked");
    expect(allBlocked).toHaveBeenCalledTimes(3);

    // Caller denial is tagged distinctly so the client doesn't confuse the two.
    const denied = await call("/api/ibkr/flex/FlexStatementService.SendRequest?q=1", {});
    expect(denied.status).toBe(403);
    expect(denied.headers.get("x-proxy-error")).toBe("caller-forbidden");
  });

  it("gives a clear 502 when every attempt fails, and never retries a real 403", async () => {
    const down = vi.fn(async (..._args: unknown[]) => {
      throw new Error("connect failed");
    });
    vi.stubGlobal("fetch", down);
    const res = await call("/api/ibkr/flex/FlexStatementService.SendRequest?q=1", SAME);
    expect(res.status).toBe(502);
    expect(down).toHaveBeenCalledTimes(3);

    const forbidden = mockUpstream(new Response("Access denied", { status: 403 }));
    expect((await call("/api/yahoo/v1/finance/search?q=x")).status).toBe(403);
    expect(forbidden).toHaveBeenCalledTimes(1);
  });
});
