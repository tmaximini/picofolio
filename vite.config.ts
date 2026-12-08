/// <reference types="vitest/config" />
import { fileURLToPath, URL } from "node:url";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";

const ENCODED_TRAVERSAL_RE = /%(?:2f|5c|2e)/i;
const DEV_API_ALLOWLIST: Array<{ prefix: string; allow: RegExp }> = [
  {
    prefix: "/api/yahoo",
    allow: /^\/api\/yahoo\/v\d+\/finance\/(chart|quote|search)(\/[A-Za-z0-9.^=%\-_]+)?$/,
  },
  {
    prefix: "/api/marketdata",
    allow: /^\/api\/marketdata\/v1\/options\/quotes\/[A-Za-z0-9.\-_]+\/?$/,
  },
  {
    prefix: "/api/ibkr/flex",
    allow: /^\/api\/ibkr\/flex\/FlexStatementService\.(SendRequest|GetStatement)$/,
  },
];

/** Mirror worker/index.ts path allowlists & method checks on the dev proxy. */
function devApiGuard(): Plugin {
  return {
    name: "picofolio-dev-api-guard",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const rawUrl = req.url ?? "";
        if (!rawUrl.startsWith("/api/")) return next();
        const method = (req.method ?? "GET").toUpperCase();
        if (method !== "GET" && method !== "HEAD") {
          res.statusCode = 405;
          res.setHeader("Cache-Control", "no-store");
          res.end("Method not allowed");
          return;
        }
        const pathname = new URL(rawUrl, "http://localhost").pathname;
        const allowed =
          !ENCODED_TRAVERSAL_RE.test(rawUrl.split("?")[0] ?? "") &&
          DEV_API_ALLOWLIST.some((r) => r.allow.test(pathname));
        if (!allowed) {
          res.statusCode = 404;
          res.setHeader("Cache-Control", "no-store");
          res.end("Not found");
          return;
        }
        next();
      });
    },
  };
}

function hardenProxyRes(proxyRes: { headers: Record<string, unknown> }) {
  delete proxyRes.headers["set-cookie"];
  proxyRes.headers["cache-control"] = "no-store";
  proxyRes.headers["x-content-type-options"] = "nosniff";
}

export default defineConfig({
  plugins: [react(), devApiGuard()],
  test: {
    // happy-dom for DOMParser — the Flex XML parser tests need it.
    environment: "happy-dom",
  },
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      // Yahoo Finance daily-close endpoint. Strip browser-y headers
      // that trip the upstream and set a Mozilla UA so it responds.
      "/api/yahoo": {
        target: "https://query1.finance.yahoo.com",
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/api\/yahoo/, ""),
        configure: (proxy) => {
          proxy.on("proxyReq", (proxyReq) => {
            proxyReq.removeHeader("origin");
            proxyReq.removeHeader("referer");
            proxyReq.removeHeader("authorization");
            proxyReq.setHeader(
              "User-Agent",
              "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36",
            );
          });
          proxy.on("proxyRes", hardenProxyRes);
        },
      },
      // MarketData.app options-quotes endpoint. Bearer token is set by the
      // fetch and forwarded; strip browser-y headers like the others.
      "/api/marketdata": {
        target: "https://api.marketdata.app",
        changeOrigin: true,
        secure: true,
        rewrite: (path) => path.replace(/^\/api\/marketdata/, ""),
        configure: (proxy) => {
          proxy.on("proxyReq", (proxyReq) => {
            proxyReq.removeHeader("origin");
            proxyReq.removeHeader("referer");
            proxyReq.setHeader("User-Agent", "picofolio/0.1 (dev) options-client");
          });
          proxy.on("proxyRes", hardenProxyRes);
        },
      },
      // IBKR Flex Web Service. Two endpoints: SendRequest + GetStatement.
      // Maps /api/ibkr/flex/FlexStatementService.* → IBKR's current Flex Web
      // Service host (ndcdyn …/AccountManagement/FlexWebService/*). The
      // production Worker also falls back to the legacy gdcdyn host.
      "/api/ibkr/flex": {
        target: "https://ndcdyn.interactivebrokers.com",
        changeOrigin: true,
        secure: true,
        // The client sends the token in X-Flex-Token (never the URL); it is
        // moved into IBKR's required `t=` param below. A legacy `t=` from a
        // stale tab passes through untouched. Mirrors worker/index.ts.
        rewrite: (path) =>
          path.replace(/^\/api\/ibkr\/flex\/FlexStatementService\./, "/AccountManagement/FlexWebService/"),
        configure: (proxy) => {
          proxy.on("proxyReq", (proxyReq, req) => {
            const token = req.headers["x-flex-token"];
            if (typeof token === "string" && token) {
              const u = new URL(proxyReq.path, "http://x");
              u.searchParams.set("t", token);
              proxyReq.path = u.pathname + u.search;
            }
            proxyReq.removeHeader("x-flex-token");
            proxyReq.removeHeader("authorization");
            proxyReq.removeHeader("origin");
            proxyReq.removeHeader("referer");
            proxyReq.setHeader(
              "User-Agent",
              "picofolio/0.1 (dev) flex-client",
            );
          });
          proxy.on("proxyRes", hardenProxyRes);
        },
      },
    },
  },
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
});
