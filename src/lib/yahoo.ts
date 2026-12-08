/**
 * Yahoo Finance fetchers. Hits the unofficial v8 chart endpoint via the
 * Vite dev proxy (/api/yahoo/*). Two flavors:
 *   - fetchYahooDaily — daily closes for swing-trade context charts
 *   - fetchYahooIntraday — minute/5-minute bars for sub-24h trade charts
 *
 * When Tauri lands these move to Rust commands and the proxy goes away.
 */

import { MINOR_UNIT_CURRENCIES } from "./fx";
import type { PricePoint } from "./priceHistory";

/** Intraday close point with sub-day timestamp (Unix seconds, UTC). */
export type IntradayPoint = { time: number; value: number };

const SYMBOL_OVERRIDES: Record<string, string> = {
  // Share-class symbols use a dash on Yahoo, not a dot.
  "BRK.B": "BRK-B",
  "BRK.A": "BRK-A",
};

const YAHOO_TIMEOUT_MS = 15_000;

function timeoutSignal(): AbortSignal | undefined {
  return typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
    ? AbortSignal.timeout(YAHOO_TIMEOUT_MS)
    : undefined;
}

export function toYahooSymbol(s: string): string {
  return Object.hasOwn(SYMBOL_OVERRIDES, s) ? SYMBOL_OVERRIDES[s]! : s;
}

type YahooResponse = {
  chart: {
    result?: Array<{
      meta?: { currency?: string | null };
      timestamp: number[];
      indicators: {
        quote: Array<{ close: Array<number | null> }>;
      };
    }>;
    error?: { code?: string; description?: string } | null;
  };
};

/**
 * Normalize a Yahoo quote currency to its major unit. LSE quotes arrive
 * in pence ("GBp"), JSE in cents ("ZAc") — values there are ÷100 so the
 * whole app deals in major units only (matching IBKR, which reports LSE
 * fills in GBP). Returns the major-unit code and the value scale factor.
 */
function normalizeQuoteCurrency(raw: string | null | undefined): {
  currency: string | null;
  scale: number;
} {
  if (!raw) return { currency: null, scale: 1 };
  const major = Object.hasOwn(MINOR_UNIT_CURRENCIES, raw) ? MINOR_UNIT_CURRENCIES[raw] : undefined;
  if (major) return { currency: major, scale: 0.01 };
  return { currency: raw.toUpperCase(), scale: 1 };
}

/** Daily series plus the (major-unit) currency the quotes are in. */
export type YahooDaily = { points: PricePoint[]; currency: string | null };

/** One hit from Yahoo's symbol search — already carries the exchange
 *  suffix ("000660.KS"), so a picked symbol is chart-ready as-is. */
export type YahooSearchHit = {
  symbol: string;
  name: string;
  /** Human exchange name ("Korea", "NASDAQ", "London"). */
  exchange: string;
  /** Instrument kind ("Equity", "ETF"). */
  type: string;
};

type YahooSearchResponse = {
  quotes?: Array<{
    symbol?: string;
    shortname?: string;
    longname?: string;
    exchDisp?: string;
    typeDisp?: string;
    quoteType?: string;
    isYahooFinance?: boolean;
  }>;
};

/** Instrument kinds worth offering when adding a position. */
const SEARCH_TYPES = new Set(["EQUITY", "ETF", "MUTUALFUND", "INDEX"]);

/** Symbol/name search against Yahoo's search endpoint (same proxy as the
 *  chart calls). Returns chart-ready symbols; caller debounces. */
export async function searchYahoo(query: string): Promise<YahooSearchHit[]> {
  const url = `/api/yahoo/v1/finance/search?q=${encodeURIComponent(
    query,
  )}&quotesCount=8&newsCount=0&listsCount=0`;
  const res = await fetch(url, { signal: timeoutSignal() });
  if (!res.ok) throw new Error(`Yahoo search ${res.status}`);
  const json = (await res.json()) as YahooSearchResponse;
  return (json.quotes ?? [])
    .filter(
      (q) =>
        q.symbol &&
        q.isYahooFinance !== false &&
        SEARCH_TYPES.has((q.quoteType ?? "").toUpperCase()),
    )
    .map((q) => ({
      symbol: q.symbol!,
      name: q.longname ?? q.shortname ?? q.symbol!,
      exchange: q.exchDisp ?? "",
      type: q.typeDisp ?? "",
    }));
}

export async function fetchYahooDaily(
  symbol: string,
  range: "1y" | "2y" | "5y" | "max" = "2y",
): Promise<YahooDaily> {
  const url = `/api/yahoo/v8/finance/chart/${encodeURIComponent(
    toYahooSymbol(symbol),
  )}?range=${range}&interval=1d`;

  const res = await fetch(url, { signal: timeoutSignal() });
  if (!res.ok) {
    throw new Error(`Yahoo ${res.status} for ${symbol}`);
  }

  const json = (await res.json()) as YahooResponse;
  if (json.chart?.error) {
    throw new Error(json.chart.error.description ?? "Yahoo error");
  }

  const result = json.chart?.result?.[0];
  if (!result) throw new Error(`No data for ${symbol}`);

  const { currency, scale } = normalizeQuoteCurrency(result.meta?.currency);
  const times = Array.isArray(result.timestamp) ? result.timestamp : [];
  const closes = result.indicators?.quote?.[0]?.close ?? [];
  // Deduplicate by YYYY-MM-DD (latest bar wins) — Yahoo sometimes appends a
  // live-quote bar on the same UTC date as the latest daily bar, which would
  // otherwise collapse 1D deltas to ~0% and violate Lightweight Charts' strict
  // ascending-time invariant.
  const byDate = new Map<string, number>();

  for (let i = 0; i < times.length; i++) {
    const t = times[i];
    const c = closes[i];
    if (t == null || !Number.isFinite(t) || c == null || !Number.isFinite(c)) continue;
    const d = new Date(t * 1000);
    if (Number.isNaN(d.getTime())) continue;
    byDate.set(d.toISOString().slice(0, 10), c * scale);
  }

  const out: PricePoint[] = [...byDate.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([time, value]) => ({ time, value }));

  return { points: out, currency };
}

/**
 * Yahoo retention for intraday is tight: 1m candles ~7 days, 5m ~60 days.
 * We pick the finest interval that still covers the oldest requested date
 * AND request the widest range that interval allows — gives the chart
 * material to show on zoom-out before the entry.
 */
export type IntradayInterval = "1m" | "2m" | "5m" | "15m" | "30m" | "60m";

type IntradayParams = { interval: IntradayInterval; range: string };

function pickIntradayParams(daysAgo: number): IntradayParams | null {
  if (daysAgo < 0) return null;
  // 1m bars cap out near 7 days of retention. Request 5d (Yahoo's
  // closest token) — gives ~4 trading days of pre-entry context for
  // same-day trades.
  if (daysAgo <= 5) return { interval: "1m", range: "5d" };
  // 5m bars within Yahoo's retention. NOTE: `5m` + `range=3mo` is rejected by
  // Yahoo ("must be within the last 60 days"), and there's no range token
  // between 1mo and 3mo, so `1mo` (~30 trading days) is the widest valid 5m
  // window. Beyond that we fall back to daily (caller handles null).
  if (daysAgo <= 30) return { interval: "5m", range: "1mo" };
  return null;
}

/** Resolve the Yahoo request a window starting at `startKey` maps to. */
export function intradayParamsFor(startKey: string): IntradayParams | null {
  const DAY_MS = 24 * 60 * 60 * 1000;
  const startMs = new Date(`${startKey}T00:00:00Z`).getTime();
  const oldestDaysAgo = Math.max(0, Math.round((Date.now() - startMs) / DAY_MS));
  return pickIntradayParams(oldestDaysAgo);
}

/**
 * Cache key for an intraday window — keyed by the *resolved request*
 * (interval + range token), not the requested dates. Different windows that
 * map to the same Yahoo call (e.g. 7D and MTD mid-month) share one entry,
 * so toggling between them never refetches or flashes a fallback chart.
 */
export function intradayCacheKey(symbol: string, startKey: string): string {
  const p = intradayParamsFor(startKey);
  return p ? `${symbol}|${p.interval}|${p.range}` : `${symbol}|daily`;
}

/**
 * Returns intraday close points for [startKey, endKey] (inclusive,
 * YYYY-MM-DD strings, defaults to single-day when endKey is omitted).
 *
 * Picks the finest interval Yahoo retention allows — 1m bars within the
 * last 7 days, 5m bars within 60 days. Returns null when neither
 * interval can cover the requested window; caller should fall back to
 * daily.
 */
export async function fetchYahooIntraday(
  symbol: string,
  startKey: string,
  endKey: string = startKey,
): Promise<IntradayPoint[] | null> {
  const params = intradayParamsFor(startKey);
  if (!params) return null;
  const { interval, range } = params;

  const url = `/api/yahoo/v8/finance/chart/${encodeURIComponent(
    toYahooSymbol(symbol),
  )}?range=${range}&interval=${interval}&includePrePost=false`;

  const res = await fetch(url, { signal: timeoutSignal() });
  if (!res.ok) {
    throw new Error(`Yahoo ${res.status} for ${symbol} intraday`);
  }

  const json = (await res.json()) as YahooResponse;
  if (json.chart?.error) {
    throw new Error(json.chart.error.description ?? "Yahoo intraday error");
  }

  const result = json.chart?.result?.[0];
  if (!result) throw new Error(`No intraday data for ${symbol}`);

  // Same pence→major normalization as the daily fetch so intraday value
  // reconstruction never mixes GBp with GBP.
  const { scale } = normalizeQuoteCurrency(result.meta?.currency);
  const times = Array.isArray(result.timestamp) ? result.timestamp : [];
  const closes = result.indicators?.quote?.[0]?.close ?? [];

  // Return the full Yahoo response — the chart sets its visible range
  // to the trade window but keeps the rest available for zoom-out.
  // (endKey is no longer used; kept on the signature so callers don't
  // have to change. The interval picker uses startKey's age to choose
  // the finest resolution that covers the oldest date in the window.)
  void endKey;
  const byTime = new Map<number, number>();
  for (let i = 0; i < times.length; i++) {
    const t = times[i];
    const c = closes[i];
    if (t == null || !Number.isFinite(t) || c == null || !Number.isFinite(c)) continue;
    byTime.set(t, c * scale);
  }

  return [...byTime.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([time, value]) => ({ time, value }));
}
