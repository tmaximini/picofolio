/**
 * Per-derived-value selectors. Each hook returns a primitive (or null
 * when data isn't ready), so Zustand's default Object.is equality
 * keeps re-renders surgical — a row only re-renders when its specific
 * value changes.
 *
 * `null` means "data not yet available". `0` means "computed and zero".
 * Components decide how to render the difference.
 */

import { useEffect, useMemo } from "react";
import {
  ALL_ACCOUNTS,
  useStore,
  type CashFlowRecord,
  type IbkrConnection,
  type IntradayEntry,
} from "./index";
import { intradayCacheKey } from "@/lib/yahoo";
import type { PricePoint } from "@/lib/priceHistory";
import type { Account, Holding } from "@/lib/mock";
import type { Note } from "@/lib/notes";
import type { Trade, TradeSetup, TradeStatus } from "@/lib/trades";
import { deriveTotals, tradeDateKey, tradeFxRate } from "@/lib/tradeMath";
import {
  convertCents,
  fxPairSymbol,
  holdingCurrencyOf,
  latestFxRate,
  portfolioBaseOf,
} from "@/lib/fx";
import { contractMultiplier, parseOccSymbol } from "@/lib/optionSymbol";
import { isMultiLeg } from "@/lib/optionStrategy";
import { groupOptionHoldings, type HoldingsRowItem } from "@/lib/holdingGroups";
import { inRange, resolveRange, todayKey, type RangeValue } from "@/lib/dateRange";
import { computePerformance, type Performance } from "@/lib/performance";
import { periodReturns, type PeriodReturns } from "@/lib/monthlyReturns";
import {
  dailyReturns,
  detectPaperResetDate,
  isIbkrPaperAccountId,
} from "@/lib/twr";
import { computeReviewInsights, isReviewed, type ReviewInsights } from "@/lib/review";
import type { PctPoint, PerfRange } from "@/lib/perf";

export type DeltaPeriod = "1D" | "1W" | "1M" | "YTD" | "1Y";

/** Structural view of the prices map shared by the pure helpers below —
 *  matches both PriceEntry and OptionPriceEntry. */
type PriceMap = Record<
  string,
  { points?: PricePoint[]; currency?: string } | undefined
>;

// ---------- currency scope ----------

/** Base currency of a scope: a specific account's base, or the portfolio
 *  base (uniform across accounts, else USD) for ALL / no scope. */
function scopeBaseOf(accounts: Account[], scope?: string): string {
  if (scope && scope !== ALL_ACCOUNTS) {
    return accounts.find((a) => a.id === scope)?.baseCurrency ?? "USD";
  }
  return portfolioBaseOf(accounts);
}

export const useAccountBaseCurrency = (accountId?: string): string =>
  useStore((s) => scopeBaseOf(s.accounts, accountId));

export const usePortfolioBaseCurrency = (): string =>
  useStore((s) => portfolioBaseOf(s.accounts));

// ---------- raw lookups ----------

export const useHolding = (symbol: string): Holding | undefined =>
  useStore((s) => s.holdings.find((h) => h.symbol === symbol));

export const useHoldings = () => useStore((s) => s.holdings);

/** A holding plus its price-derived metrics — precomputed at the table level
 *  so the data table can sort by value / day / unrealized P&L. */
export type HoldingMetrics = {
  holding: Holding;
  /** Per-unit price in cents of the holding's NATIVE currency (live Yahoo,
   *  else broker mark). null = no price. */
  priceCents: number | null;
  /** Native (listing) currency of priceCents / avg cost. */
  currency: string;
  /** Base currency of the scope — valueCents/unrealCents are in this. */
  baseCurrency: string;
  /** Market value converted to the scope's base currency. null while the
   *  price or the FX rate is still loading. */
  valueCents: number | null;
  dayPct: number | null;
  /** 1-day P&L in the scope's base currency (latest FX rate). */
  dayCents: number | null;
  /** Unrealized P&L in the scope's base currency. */
  unrealCents: number | null;
  unrealPct: number | null;
};

export const useHoldingsMetrics = (accountId?: string): HoldingMetrics[] => {
  const holdings = useStore((s) => s.holdings);
  const accounts = useStore((s) => s.accounts);
  const prices = useStore((s) => s.prices);
  const optionPrices = useStore((s) => s.optionPrices);
  return useMemo(() => {
    const rows = accountId
      ? holdings.filter((h) => h.accountId === accountId)
      : holdings;
    const base = scopeBaseOf(accounts, accountId);
    return rows.map((h) => {
      const priceCents = unitPriceCentsFor(h, prices, optionPrices);
      const currency = holdingCurrencyOf(h, prices);
      const rate = latestFxRate(currency, base, prices);
      const nativeValue =
        priceCents == null
          ? null
          : Math.round(h.qty * priceCents * contractMultiplier(h.symbol, h.multiplier));
      const basis = holdingBasisCents(h);
      // Basis converts at the same spot rate, so unrealPct stays the pure
      // native price ratio — FX moves don't masquerade as position P&L here.
      const nativeUnreal = nativeValue == null ? null : nativeValue - basis;
      const valueCents =
        nativeValue == null || rate == null ? null : convertCents(nativeValue, rate);
      const unrealCents =
        nativeUnreal == null || rate == null ? null : convertCents(nativeUnreal, rate);
      // |basis| so a short's percent carries the P&L's sign, not the price's.
      const unrealPct =
        nativeUnreal != null && basis !== 0 ? nativeUnreal / Math.abs(basis) : null;
      // 1-day change from the daily series (options use the MarketData series;
      // broker-only non-stocks like futures have no live equity series).
      const pts = parseOccSymbol(h.symbol)
        ? optionPrices[h.symbol]?.points
        : isBrokerMarkedOnly(h)
          ? undefined
          : prices[h.symbol]?.points;
      let dayPct: number | null = null;
      let dayCents: number | null = null;
      if (pts && pts.length >= 2) {
        const last = pts[pts.length - 1]!.value;
        const prev = pts[pts.length - 2]!.value;
        // Position return, not price change: a short gains when price falls.
        if (prev !== 0) dayPct = (Math.sign(h.qty) * (last - prev)) / prev;
        if (rate != null) {
          dayCents = convertCents(
            Math.round(h.qty * (last - prev) * contractMultiplier(h.symbol, h.multiplier) * 100),
            rate,
          );
        }
      }
      return {
        holding: h,
        priceCents,
        currency,
        baseCurrency: base,
        valueCents,
        dayPct,
        dayCents,
        unrealCents,
        unrealPct,
      };
    });
  }, [holdings, accounts, prices, optionPrices, accountId]);
};

/** Holdings rows with multi-leg option strategies (verticals, condors,
 *  butterflies, ratios, straddles/strangles, calendars) grouped into single
 *  rows with their component legs preserved for the expandable accordion. */
export const useGroupedHoldings = (accountId?: string): HoldingsRowItem[] => {
  const metrics = useHoldingsMetrics(accountId);
  const trades = useStore((s) => s.trades);
  return useMemo(() => {
    const openMultiLeg = trades.filter(
      (t) =>
        (accountId == null || t.accountId === accountId) &&
        isMultiLeg(t) &&
        deriveTotals(t).status === "OPEN",
    );
    return groupOptionHoldings(metrics, openMultiLeg);
  }, [metrics, trades, accountId]);
};
export const useAccounts = () => useStore((s) => s.accounts);
export const useAccountById = (id: string | undefined): Account | undefined =>
  useStore((s) => (id ? s.accounts.find((a) => a.id === id) : undefined));
export const useWeeklyPnl = () => useStore((s) => s.weeklyPnl);

// ---------- account scope + CRUD ----------

export const useSelectedAccountId = (): string =>
  useStore((s) => s.selectedAccountId);
export const useSetSelectedAccount = () => useStore((s) => s.setSelectedAccount);
export const useAddAccount = () => useStore((s) => s.addAccount);
export const useUpdateAccount = () => useStore((s) => s.updateAccount);
export const useRemoveAccount = () => useStore((s) => s.removeAccount);
export const useResetAccount = () => useStore((s) => s.resetAccount);
export const useAddHolding = () => useStore((s) => s.addHolding);
export const useUpdateHolding = () => useStore((s) => s.updateHolding);
export const useRemoveHolding = () => useStore((s) => s.removeHolding);

export const usePriceStatus = (symbol: string) =>
  useStore((s) => s.prices[symbol]?.status ?? "idle");

export const usePricePoints = (symbol: string): PricePoint[] | null =>
  useStore((s) => s.prices[symbol]?.points ?? null);

/** Quote currency of a symbol's loaded price series (major unit, GBp
 *  already normalized to GBP). null until the series has been fetched. */
export const usePriceCurrency = (symbol: string): string | null =>
  useStore((s) => s.prices[symbol]?.currency ?? null);

// ---------- option pricing (MarketData.app, open positions only) ----------

export const useOptionPriceStatus = (symbol: string) =>
  useStore((s) => s.optionPrices[symbol]?.status ?? "idle");

export const useOptionPricePoints = (symbol: string): PricePoint[] | null =>
  useStore((s) => s.optionPrices[symbol]?.points ?? null);

export const useOptionPriceError = (symbol: string) =>
  useStore((s) => s.optionPrices[symbol]?.errorKind ?? null);

export const useOptionPriceErrorMessage = (symbol: string): string | null =>
  useStore((s) => s.optionPrices[symbol]?.error ?? null);

/** First MarketData.app fetch error message across a set of open option symbols
 *  (e.g. rejected token or daily rate limit), or null when all are healthy. */
export const useOptionPricingError = (symbols: string[]): string | null => {
  const optionPrices = useStore((s) => s.optionPrices);
  return useMemo(() => {
    for (const sym of symbols) {
      const entry = optionPrices[sym];
      if (entry?.errorKind === "fetch") {
        return entry.error ?? "MarketData.app request failed";
      }
    }
    return null;
  }, [optionPrices, symbols]);
};

export const useLoadOptionPrice = () => useStore((s) => s.loadOptionPrice);

export const useMarketDataToken = (): string | null =>
  useStore((s) => s.marketDataToken);

export const useSetMarketDataToken = () => useStore((s) => s.setMarketDataToken);

// ---------- price-derived ----------

export const useLatestPrice = (symbol: string): number | null =>
  useStore((s) => {
    const pts = s.prices[symbol]?.points;
    return pts && pts.length > 0 ? pts[pts.length - 1]!.value : null;
  });

/** Per-unit price (listing currency, cents) for a held symbol — see
 *  `unitPriceCentsFor`. null when the position has no price yet. */
export const useHoldingUnitPriceCents = (symbol: string): number | null =>
  useStore((s) => {
    const h = s.holdings.find((x) => x.symbol === symbol);
    return h ? unitPriceCentsFor(h, s.prices, s.optionPrices) : null;
  });

/** True for non-equity, non-OCC broker instruments (e.g. futures like `ES`)
 *  whose symbols must never be looked up on Yahoo's stock feed. */
function isBrokerMarkedOnly(h: Holding): boolean {
  return h.market != null && h.market !== "STOCK" && parseOccSymbol(h.symbol) == null;
}

/**
 * Per-unit price for a holding, in cents. Options use the MarketData.app live
 * mark (latest point in `optionPrices`) when available, else the broker's last
 * mark (`lastPriceCents`). Non-stock broker instruments (futures) use their
 * broker mark only. Equities use the live Yahoo close, else `lastPriceCents`.
 * null when neither is available.
 */
function unitPriceCentsFor(
  h: Holding,
  prices: PriceMap,
  optionPrices?: PriceMap,
): number | null {
  if (parseOccSymbol(h.symbol)) {
    const opts = optionPrices?.[h.symbol]?.points;
    const live = opts && opts.length > 0 ? opts[opts.length - 1]!.value : null;
    if (live != null) return Math.round(live * 100);
    return h.lastPriceCents ?? null;
  }
  if (isBrokerMarkedOnly(h)) {
    return h.lastPriceCents ?? null;
  }
  const pts = prices[h.symbol]?.points;
  const live = pts && pts.length > 0 ? pts[pts.length - 1]!.value : null;
  if (live != null) return Math.round(live * 100);
  return h.lastPriceCents ?? null;
}

/** Market value (or notional exposure for futures) of a holding in cents:
 *  qty × price × contract multiplier. null when the holding has no price yet. */
export function holdingValueCents(
  h: Holding,
  prices: PriceMap,
  optionPrices?: PriceMap,
): number | null {
  const unit = unitPriceCentsFor(h, prices, optionPrices);
  if (unit == null) return null;
  return Math.round(h.qty * unit * contractMultiplier(h.symbol, h.multiplier));
}

/** Market value converted to `base` cents. null while the price or the
 *  needed FX series is still loading (same "—" degradation as no price). */
function holdingValueBaseCents(
  h: Holding,
  base: string,
  prices: PriceMap,
  optionPrices?: PriceMap,
): number | null {
  const native = holdingValueCents(h, prices, optionPrices);
  if (native == null) return null;
  const rate = latestFxRate(holdingCurrencyOf(h, prices), base, prices);
  if (rate == null) return null;
  return convertCents(native, rate);
}

/** Cost basis of a holding in cents: qty × avg cost × contract multiplier. */
export function holdingBasisCents(h: Holding): number {
  return Math.round(h.qty * h.avgCostCents * contractMultiplier(h.symbol, h.multiplier));
}

/** Returns dollars (not cents) for math; convert at the render boundary. */
function refPriceFor(points: PricePoint[], period: DeltaPeriod): number | null {
  if (points.length < 2) return null;
  switch (period) {
    case "1D":
      return points[points.length - 2]?.value ?? null;
    case "1W":
      return points[Math.max(0, points.length - 6)]?.value ?? null;
    case "1M":
      return points[Math.max(0, points.length - 22)]?.value ?? null;
    case "1Y":
      return points[Math.max(0, points.length - 252)]?.value ?? null;
    case "YTD": {
      const yearStart = `${new Date().getFullYear()}-01-01`;
      return points.find((p) => p.time >= yearStart)?.value ?? null;
    }
  }
}

export const useHoldingDelta = (
  symbol: string,
  period: DeltaPeriod,
): number | null =>
  useStore((s) => {
    // Options pull their series from the MarketData cache; equities from Yahoo.
    // Delta is a ratio so the ×100 contract multiplier cancels out; flip sign
    // for short positions so gains/losses match useHoldingsMetrics.
    const h = s.holdings.find((x) => x.symbol === symbol);
    if (h && isBrokerMarkedOnly(h)) return null;
    const pts = parseOccSymbol(symbol)
      ? s.optionPrices[symbol]?.points
      : s.prices[symbol]?.points;
    if (!pts || pts.length < 2) return null;
    const last = pts[pts.length - 1]!.value;
    const ref = refPriceFor(pts, period);
    if (ref == null || ref === 0) return null;
    const sign = h && h.qty < 0 ? -1 : 1;
    return (sign * (last - ref)) / ref;
  });

/** Market value in integer cents (qty × latest price), or null if no price. */
export const useHoldingValueCents = (symbol: string): number | null =>
  useStore((s) => {
    const h = s.holdings.find((x) => x.symbol === symbol);
    if (!h) return null;
    return holdingValueCents(h, s.prices, s.optionPrices);
  });

export const useUnrealizedCents = (symbol: string): number | null =>
  useStore((s) => {
    const h = s.holdings.find((x) => x.symbol === symbol);
    if (!h) return null;
    const value = holdingValueCents(h, s.prices, s.optionPrices);
    if (value == null) return null;
    return value - holdingBasisCents(h);
  });

/** Native (listing) currency of a holding's prices. USD until known. */
export const useHoldingCurrency = (symbol: string): string =>
  useStore((s) => {
    const h = s.holdings.find((x) => x.symbol === symbol);
    return h ? holdingCurrencyOf(h, s.prices) : "USD";
  });

/** Market value converted to the holding's ACCOUNT base currency. null
 *  while the price or FX rate is loading. */
export const useHoldingValueBaseCents = (symbol: string): number | null =>
  useStore((s) => {
    const h = s.holdings.find((x) => x.symbol === symbol);
    if (!h) return null;
    const base =
      s.accounts.find((a) => a.id === h.accountId)?.baseCurrency ?? "USD";
    return holdingValueBaseCents(h, base, s.prices, s.optionPrices);
  });

/** Unrealized P&L converted to the holding's ACCOUNT base currency. */
export const useUnrealizedBaseCents = (symbol: string): number | null =>
  useStore((s) => {
    const h = s.holdings.find((x) => x.symbol === symbol);
    if (!h) return null;
    const native = holdingValueCents(h, s.prices, s.optionPrices);
    if (native == null) return null;
    const base =
      s.accounts.find((a) => a.id === h.accountId)?.baseCurrency ?? "USD";
    const rate = latestFxRate(holdingCurrencyOf(h, s.prices), base, s.prices);
    if (rate == null) return null;
    return convertCents(native - holdingBasisCents(h), rate);
  });

// ---------- account aggregates ----------

/** Cash + sum of funded holding values in the account's BASE currency, or null
 *  while any funded holding lacks a price or FX rate — we'd rather show "—"
 *  than a misleading partial total. Cash is already base (IBKR BASE_SUMMARY).
 *
 *  Futures are excluded from the equity sum: they are margin / mark-to-market
 *  contracts whose daily variation margin settles directly into cash, so their
 *  notional value (qty × price × multiplier) is exposure, not funded equity. */
export function accountValueCentsOf(
  account: Account,
  rows: Holding[],
  prices: PriceMap,
  optionPrices: PriceMap,
): number | null {
  const base = account.baseCurrency ?? "USD";
  let total = account.cashCents;
  for (const h of rows) {
    if (h.market === "FUTURE") continue;
    const v = holdingValueBaseCents(h, base, prices, optionPrices);
    if (v == null) return null;
    total += v;
  }
  return total;
}

/**
 * Account market value (sum of holding values for that account + cash).
 * Returns null if any holding in the account is missing a price.
 */
export const useAccountValueCents = (accountId: string): number | null =>
  useStore((s) => {
    const account = s.accounts.find((a) => a.id === accountId);
    if (!account) return null;
    const rows = s.holdings.filter((h) => h.accountId === accountId);
    return accountValueCentsOf(account, rows, s.prices, s.optionPrices);
  });

/**
 * Sum of qty × price-change over the period for a set of holdings, in cents.
 * Options use their MarketData series (×100 contract multiplier) when
 * available, else contribute 0 — a flat broker mark shouldn't blank the
 * whole account's delta. Stocks with no series yet return null (loading).
 */
function holdingsDeltaCents(
  rows: Holding[],
  period: DeltaPeriod,
  prices: PriceMap,
  optionPrices: PriceMap,
  targetBase: string,
): number | null {
  let total = 0;
  for (const h of rows) {
    // Deltas convert at the LATEST rate (not historical) — the number answers
    // "what did prices do", not "what did prices + FX do together".
    const rate = latestFxRate(holdingCurrencyOf(h, prices), targetBase, prices);
    if (parseOccSymbol(h.symbol)) {
      const pts = optionPrices[h.symbol]?.points;
      if (pts && pts.length >= 2 && rate != null) {
        const last = pts[pts.length - 1]!.value;
        const ref = refPriceFor(pts, period);
        if (ref != null) {
          total += convertCents(
            Math.round(h.qty * (last - ref) * contractMultiplier(h.symbol, h.multiplier) * 100),
            rate,
          );
        }
      }
      continue;
    }
    if (isBrokerMarkedOnly(h)) {
      continue;
    }
    const pts = prices[h.symbol]?.points;
    if (!pts || pts.length < 2) return null;
    const last = pts[pts.length - 1]!.value;
    const ref = refPriceFor(pts, period);
    if (ref == null || rate == null) return null;
    total += convertCents(Math.round(h.qty * (last - ref) * 100), rate);
  }
  return total;
}

/** Trading days each delta period spans — matches refPriceFor's offsets. */
const PERIOD_SESSIONS: Record<Exclude<DeltaPeriod, "YTD">, number> = { "1D": 1, "1W": 5, "1M": 21, "1Y": 251 };

/**
 * Account value change over a period. Accounts with broker NAV history (IBKR)
 * use it — value change minus deposits/withdrawals/transfers, same basis as
 * the returns headline — so options without a MarketData series can't blank
 * the tile. Others fall back to price-based holdings deltas.
 */
export const useAccountDeltaCents = (accountId: string, period: DeltaPeriod): number | null => {
  const priceDelta = useStore((s) =>
    holdingsDeltaCents(
      s.holdings.filter((h) => h.accountId === accountId),
      period,
      s.prices,
      s.optionPrices,
      scopeBaseOf(s.accounts, accountId),
    ),
  );
  const nav = useStore((s) => s.navHistory[accountId]);
  const flows = useStore((s) => s.cashFlows[accountId]);
  const series = useAccountValueSeries(accountId);
  return useMemo(() => {
    if ((nav?.length ?? 0) < 2) return priceDelta;
    const days = dailyReturns(series, flows ?? []);
    if (days.length === 0) return null;
    const window =
      period === "YTD"
        ? days.filter((d) => d.time >= `${new Date().getFullYear()}-01-01`)
        : days.slice(-PERIOD_SESSIONS[period]);
    return window.reduce((a, d) => a + d.pnlCents, 0);
  }, [nav, flows, series, period, priceDelta]);
};

/**
 * Rate-of-return headline for an account.
 *
 * Accounts with broker NAV history (IBKR) are measured from that history —
 * the same basis as their performance chart: gain = value change since the
 * first day on record minus deposits/withdrawals/transfers (when the Flex
 * query reports them), and the percent is time-weighted. The hand-entered
 * contributions figure is ignored there: it's easy to leave stale (e.g. an
 * account first created from the demo seed) and a stale basis rendered as a
 * −80% "return".
 *
 * Manual accounts fall back to value vs. net contributions, and show nothing
 * (null) when no contributions are on record rather than a wrong number.
 */
export type ReturnStat = { gainCents: number | null; returnPct: number | null };

// NOTE: build the return object via useMemo over primitive selectors — never
// inside a useStore selector. Returning a fresh object from the store selector
// breaks useSyncExternalStore's identity check and infinite-loops.
export const useAccountReturn = (accountId: string): ReturnStat | null => {
  const value = useAccountValueCents(accountId);
  const account = useAccountById(accountId);
  const nav = useStore((s) => s.navHistory[accountId]);
  const flows = useStore((s) => s.cashFlows[accountId]);
  const series = useAccountValueSeries(accountId);
  return useMemo(() => {
    if (account == null || value == null) return null;

    if ((nav?.length ?? 0) >= 2) {
      // Wait for the full curve (NAV + today's live value) before showing anything.
      const days = dailyReturns(series, flows ?? []);
      if (days.length === 0) return { gainCents: null, returnPct: null };
      const growth = days.reduce((g, d) => g * (1 + d.r), 1);
      return {
        gainCents: days.reduce((a, d) => a + d.pnlCents, 0),
        returnPct: growth - 1,
      };
    }

    const contrib = account.netContributionsCents;
    // No contributions on record = unknown cost basis. `value − 0` would render
    // the entire account value as "return" (e.g. a $1M paper balance reads as a
    // $1M gain). Treat it as not-yet-computable instead.
    if (contrib <= 0) return { gainCents: null, returnPct: null };
    return {
      gainCents: value - contrib,
      returnPct: (value - contrib) / contrib,
    };
  }, [value, account, nav, flows, series]);
};

// ---------- portfolio totals ----------

export const usePortfolioValueCents = (): number | null =>
  useStore((s) => {
    // Per-account base totals, each converted to the portfolio base — cash
    // rides the same account-level rate (it's already in the account base).
    const base = portfolioBaseOf(s.accounts);
    let total = 0;
    for (const a of s.accounts) {
      const rows = s.holdings.filter((h) => h.accountId === a.id);
      const v = accountValueCentsOf(a, rows, s.prices, s.optionPrices);
      if (v == null) return null;
      const rate = latestFxRate(a.baseCurrency ?? "USD", base, s.prices);
      if (rate == null) return null;
      total += convertCents(v, rate);
    }
    return total;
  });

export const usePortfolioDeltaCents = (period: DeltaPeriod): number | null =>
  useStore((s) =>
    holdingsDeltaCents(
      s.holdings,
      period,
      s.prices,
      s.optionPrices,
      portfolioBaseOf(s.accounts),
    ),
  );

/** True when the scope has broker-reported daily NAV history (2+ days). */
export const useScopeHasNav = (scope: string = ALL_ACCOUNTS): boolean =>
  useStore((s) => {
    if (scope === ALL_ACCOUNTS) {
      return s.accounts.some((a) => (s.navHistory[a.id]?.length ?? 0) >= 2);
    }
    return (s.navHistory[scope]?.length ?? 0) >= 2;
  });

/** Sum of every account's net contributions converted to the portfolio base
 *  currency. Returns null while any required FX rate is still loading. */
export const usePortfolioContributionsCents = (): number | null =>
  useStore((s) => {
    const base = portfolioBaseOf(s.accounts);
    let total = 0;
    for (const acc of s.accounts) {
      if (acc.netContributionsCents === 0) continue;
      const rate = latestFxRate(acc.baseCurrency ?? "USD", base, s.prices);
      if (rate == null) return null;
      total += convertCents(acc.netContributionsCents, rate);
    }
    return total;
  });

/** Portfolio rate-of-return: uses flow-adjusted TWR over the portfolio value
 *  series when broker NAV history exists (matching useAccountReturn), else
 *  total derived value vs. FX-converted net contributions. */
export const usePortfolioReturn = (): ReturnStat | null => {
  const value = usePortfolioValueCents();
  const contrib = usePortfolioContributionsCents();
  const hasNav = useScopeHasNav(ALL_ACCOUNTS);
  const series = usePortfolioValueSeries();
  const { flows } = useScopeCashFlows(ALL_ACCOUNTS);
  return useMemo(() => {
    if (value == null) return null;
    if (hasNav) {
      const days = dailyReturns(series, flows);
      if (days.length === 0) return { gainCents: null, returnPct: null };
      const growth = days.reduce((g, d) => g * (1 + d.r), 1);
      return {
        gainCents: days.reduce((a, d) => a + d.pnlCents, 0),
        returnPct: growth - 1,
      };
    }
    if (contrib == null || contrib <= 0) return { gainCents: null, returnPct: null };
    return {
      gainCents: value - contrib,
      returnPct: (value - contrib) / contrib,
    };
  }, [value, contrib, hasNav, series, flows]);
};

export type ValuePoint = { time: string; valueCents: number };

/**
 * Daily market-value series for a set of holdings + a constant cash balance.
 * Current positions are valued back through the available price history
 * (assumes today's holdings were held over the window — the right model for
 * a "how is this book performing" curve).
 *
 * Date axis = the union of every leg's dates, starting where all legs have
 * data. A leg missing a date (exchange holiday, lagging fetch) carries its
 * last known close forward instead of dropping the date for the whole
 * portfolio — a strict intersection used to truncate the curve's most recent
 * days whenever one symbol lagged. Returns [] until all holdings have prices.
 */
function buildValueSeries(
  rows: Holding[],
  cashCents: number,
  prices: PriceMap,
  optionPrices?: PriceMap,
  targetBase = "USD",
): ValuePoint[] {
  if (rows.length === 0) return [];
  const legs: {
    qty: number;
    times: string[];
    values: number[];
    currency: string;
  }[] = [];
  // Holdings with no equity price history (options/futures) get a constant
  // contribution across the curve — we don't fold their series into the legs
  // (the leg sum has no contract multiplier). The constant uses the live
  // option mark when available, else the broker mark, converted at the
  // latest rate (no historical series to walk for a flat contribution).
  let flatCents = 0;
  for (const h of rows) {
    // Futures are mark-to-market into cash; notional is not funded equity.
    if (h.market === "FUTURE") continue;
    const pts = isBrokerMarkedOnly(h) ? undefined : prices[h.symbol]?.points;
    if (pts && pts.length > 0) {
      legs.push({
        qty: h.qty,
        times: pts.map((p) => p.time),
        values: pts.map((p) => p.value),
        currency: holdingCurrencyOf(h, prices),
      });
    } else {
      const unit = unitPriceCentsFor(h, prices, optionPrices);
      if (unit == null) return []; // still loading a price — wait for coverage
      const rate = latestFxRate(holdingCurrencyOf(h, prices), targetBase, prices);
      if (rate == null) return []; // FX still loading — wait for coverage
      flatCents += convertCents(
        Math.round(h.qty * unit * contractMultiplier(h.symbol, h.multiplier)),
        rate,
      );
    }
  }
  // No history at all (e.g. an options-only account) — no date axis to draw on.
  if (legs.length === 0) return [];
  // Historical FX legs: one daily series per distinct non-base currency,
  // walked with the same carry-forward cursor as the price legs so each
  // date converts at that day's rate. Absent series = still loading.
  const fxLegs = new Map<
    string,
    { times: string[]; values: number[]; cursor: number }
  >();
  for (const leg of legs) {
    if (leg.currency === targetBase || fxLegs.has(leg.currency)) continue;
    const pts = prices[fxPairSymbol(leg.currency, targetBase)]?.points;
    if (!pts || pts.length === 0) return []; // FX still loading — wait
    fxLegs.set(leg.currency, {
      times: pts.map((p) => p.time),
      values: pts.map((p) => p.value),
      cursor: 0,
    });
  }
  // Start where the shortest history begins so the total never jumps when
  // one symbol's series starts mid-window.
  let start = legs[0]!.times[0]!;
  for (const leg of legs) if (leg.times[0]! > start) start = leg.times[0]!;
  const dates = [...new Set(legs.flatMap((l) => l.times))]
    .filter((d) => d >= start)
    .sort();

  // Walk all legs in lockstep with per-leg cursors (dates are ascending).
  const cursors = legs.map(() => 0);
  return dates.map((date) => {
    // Advance each FX cursor to the last rate on or before this date. A
    // date before the FX series starts clamps to its first point.
    for (const fx of fxLegs.values()) {
      while (fx.cursor + 1 < fx.times.length && fx.times[fx.cursor + 1]! <= date) {
        fx.cursor++;
      }
    }
    let baseUnits = 0;
    for (let i = 0; i < legs.length; i++) {
      const leg = legs[i]!;
      let c = cursors[i]!;
      while (c + 1 < leg.times.length && leg.times[c + 1]! <= date) c++;
      cursors[i] = c;
      const fx = fxLegs.get(leg.currency);
      const rate = fx ? fx.values[fx.cursor]! : 1;
      baseUnits += leg.qty * leg.values[c]! * rate;
    }
    return {
      time: date,
      valueCents: Math.round(baseUnits * 100) + cashCents + flatCents,
    };
  });
}

/**
 * Broker NAV series + a live "today" point. NAV is end-of-day, so during the
 * session the curve would lag behind the headline value — append (or replace)
 * today's point with the live computed value when it's fully priced.
 */
/** A live value this far from the last broker NAV is treated as a data
 *  problem (prices half-loaded, holdings mismatched), not a market move. */
const LIVE_VS_NAV_MAX_DEVIATION = 0.25;

function withLiveToday(nav: ValuePoint[], liveCents: number | null): ValuePoint[] {
  if (liveCents == null) return nav;
  const now = new Date();
  // Markets are closed on Sat/Sun — appending a synthetic weekend point turns
  // Friday-NAV vs live-FX/accrual drift into fake 1D P&L.
  const dow = now.getDay();
  if (dow === 0 || dow === 6) return nav;
  const today = todayKey();
  const last = nav[nav.length - 1]!;
  // Never let one suspicious live figure rewrite the whole curve's return —
  // stop at the broker's last value instead; the next sync catches up.
  if (last.valueCents > 0 && Math.abs(liveCents / last.valueCents - 1) > LIVE_VS_NAV_MAX_DEVIATION) {
    return nav;
  }
  if (last.time >= today) {
    return [...nav.slice(0, -1), { time: last.time, valueCents: liveCents }];
  }
  return [...nav, { time: today, valueCents: liveCents }];
}

/** Daily value curve for one account: broker-reported NAV when imported
 *  (authoritative — matches IBKR exactly), else reconstructed from price
 *  history. [] while prices are still loading (NAV needs no prices). */
function accountValueCurve(
  account: Account,
  rows: Holding[],
  nav: ValuePoint[] | undefined,
  prices: PriceMap,
  optionPrices: PriceMap,
  trackFrom?: string | null,
): ValuePoint[] {
  // Both branches produce a curve in the ACCOUNT's base currency: NAV is
  // broker-reported in base; the reconstruction converts each leg with
  // that day's FX rate.
  if (nav && nav.length >= 2) {
    const trimmed = trackFrom ? nav.filter((p) => p.time >= trackFrom) : nav;
    if (trimmed.length === 0) return [];
    return withLiveToday(trimmed, accountValueCentsOf(account, rows, prices, optionPrices));
  }
  const built = buildValueSeries(
    rows,
    account.cashCents,
    prices,
    optionPrices,
    account.baseCurrency ?? "USD",
  );
  return trackFrom ? built.filter((p) => p.time >= trackFrom) : built;
}

export type EffectiveTrackFrom = {
  /** `YYYY-MM-DD` start date applied to this account's performance curve. */
  date: string;
  /** Whether the user set it explicitly or it was inferred from an IBKR paper
   *  account (`DU…`) balance reset. */
  source: "manual" | "auto-reset";
};

function isPaperAccount(account: Account, connections: IbkrConnection[]): boolean {
  if (!account.flexConnectionId) return false;
  const conn = connections.find((c) => c.id === account.flexConnectionId);
  const ids = conn?.lastSummary?.accountIds;
  return Boolean(ids && ids.length > 0 && ids.some(isIbkrPaperAccountId));
}

/**
 * Effective start date for an account's performance series.
 *
 * Explicit `account.trackFrom` always wins (so users can include or exclude
 * any window, including pre-reset history). Otherwise, IBKR paper accounts
 * (`DU…`) automatically start on the latest detected unreported reset date so
 * resetting a 1M paper balance to 100k doesn't render as a −90% loss. Live
 * accounts never auto-trim.
 */
export function resolveEffectiveTrackFrom(
  account: Account,
  nav: ValuePoint[] | undefined,
  flows: CashFlowRecord[] | undefined,
  connections: IbkrConnection[],
): EffectiveTrackFrom | null {
  if (account.trackFrom) {
    return { date: account.trackFrom, source: "manual" };
  }
  if (nav && nav.length >= 2 && isPaperAccount(account, connections)) {
    const resetDate = detectPaperResetDate(nav, flows ?? []);
    if (resetDate) return { date: resetDate, source: "auto-reset" };
  }
  return null;
}

/** Map of accountId → effective `YYYY-MM-DD` start date (manual `trackFrom`
 *  or auto-detected IBKR paper reset) for every account that has one. */
export function resolveTrackFromMap(
  accounts: Account[],
  navHistory: Record<string, ValuePoint[]>,
  cashFlows: Record<string, CashFlowRecord[]>,
  connections: IbkrConnection[],
): Map<string, string> {
  const out = new Map<string, string>();
  for (const a of accounts) {
    const eff = resolveEffectiveTrackFrom(a, navHistory[a.id], cashFlows[a.id], connections);
    if (eff) out.set(a.id, eff.date);
  }
  return out;
}

/** Drop trades closed strictly before their account's effective start date.
 *  Trades with no close date (e.g. empty executions) or belonging to an
 *  account without a start date pass through untouched. */
export function filterTradesSinceTrackFrom(
  trades: Trade[],
  trackFromByAccount: Map<string, string>,
): Trade[] {
  if (trackFromByAccount.size === 0) return trades;
  return trades.filter((t) => {
    const start = trackFromByAccount.get(t.accountId);
    if (!start) return true;
    const closedOn = tradeDateKey(t);
    return closedOn === "" || closedOn >= start;
  });
}

/** Effective start date per account (manual `trackFrom` or auto-detected paper reset). */
export const useAccountTrackFromMap = (): Map<string, string> => {
  const accounts = useStore((s) => s.accounts);
  const navHistory = useStore((s) => s.navHistory);
  const cashFlows = useStore((s) => s.cashFlows);
  const connections = useStore((s) => s.ibkrConnections);
  return useMemo(
    () => resolveTrackFromMap(accounts, navHistory, cashFlows, connections),
    [accounts, navHistory, cashFlows, connections],
  );
};

/** Active performance start date (manual or auto-detected paper reset) for an account. */
export const useAccountTrackFrom = (accountId: string | undefined): EffectiveTrackFrom | null => {
  const account = useAccountById(accountId);
  const nav = useStore((s) => (accountId ? s.navHistory[accountId] : undefined));
  const flows = useStore((s) => (accountId ? s.cashFlows[accountId] : undefined));
  const connections = useStore((s) => s.ibkrConnections);
  return useMemo(() => {
    if (!account) return null;
    return resolveEffectiveTrackFrom(account, nav, flows, connections);
  }, [account, nav, flows, connections]);
};

/** Auto-detected IBKR paper reset date (`YYYY-MM-DD`), independent of any manual override. */
export const useDetectedPaperResetDate = (accountId: string | undefined): string | null => {
  const account = useAccountById(accountId);
  const nav = useStore((s) => (accountId ? s.navHistory[accountId] : undefined));
  const flows = useStore((s) => (accountId ? s.cashFlows[accountId] : undefined));
  const connections = useStore((s) => s.ibkrConnections);
  return useMemo(() => {
    if (!account || !nav || nav.length < 2) return null;
    if (!isPaperAccount(account, connections)) return null;
    return detectPaperResetDate(nav, flows ?? []);
  }, [account, nav, flows, connections]);
};

/** Convert a daily value curve between currencies at each day's rate
 *  (carry-forward). null while the FX series is absent (still loading). */
function convertCurve(
  curve: ValuePoint[],
  from: string,
  to: string,
  prices: PriceMap,
): ValuePoint[] | null {
  if (from === to) return curve;
  const pts = prices[fxPairSymbol(from, to)]?.points;
  if (!pts || pts.length === 0) return null;
  let cursor = 0;
  return curve.map((p) => {
    while (cursor + 1 < pts.length && pts[cursor + 1]!.time <= p.time) cursor++;
    return { time: p.time, valueCents: convertCents(p.valueCents, pts[cursor]!.value) };
  });
}

/** Sum per-account curves with carry-forward alignment, starting where every
 *  curve has data. `flatCents` adds curve-less contributions (cash-only accounts). */
function sumValueCurves(curves: ValuePoint[][], flatCents: number): ValuePoint[] {
  if (curves.length === 0) return [];
  let start = curves[0]![0]!.time;
  for (const c of curves) if (c[0]!.time > start) start = c[0]!.time;
  const dates = [...new Set(curves.flatMap((c) => c.map((p) => p.time)))]
    .filter((d) => d >= start)
    .sort();
  const cursors = curves.map(() => 0);
  return dates.map((date) => {
    let cents = flatCents;
    for (let i = 0; i < curves.length; i++) {
      const c = curves[i]!;
      let k = cursors[i]!;
      while (k + 1 < c.length && c[k + 1]!.time <= date) k++;
      cursors[i] = k;
      cents += c[k]!.valueCents;
    }
    return { time: date, valueCents: cents };
  });
}

/** Portfolio-wide daily value series — the sum of every account's curve
 *  (broker NAV where available, price reconstruction elsewhere). */
export const usePortfolioValueSeries = (): ValuePoint[] => {
  const holdings = useStore((s) => s.holdings);
  const accounts = useStore((s) => s.accounts);
  const prices = useStore((s) => s.prices);
  const optionPrices = useStore((s) => s.optionPrices);
  const navHistory = useStore((s) => s.navHistory);
  const cashFlows = useStore((s) => s.cashFlows);
  const connections = useStore((s) => s.ibkrConnections);
  return useMemo(() => {
    const base = portfolioBaseOf(accounts);
    const curves: ValuePoint[][] = [];
    let flatCents = 0;
    // Cash-only accounts contribute flat, converted at the latest rate
    // (?? 1 is the transient before the FX series lands — same class as
    // an unpriced holding, resolved by the refreshAll FX fetch).
    const flatCash = (account: Account) =>
      convertCents(
        account.cashCents,
        latestFxRate(account.baseCurrency ?? "USD", base, prices) ?? 1,
      );
    for (const account of accounts) {
      const rows = holdings.filter((h) => h.accountId === account.id);
      const nav = navHistory[account.id];
      if (rows.length === 0 && !(nav?.length)) {
        flatCents += flatCash(account); // cash-only account, no curve to draw
        continue;
      }
      const trackFrom = resolveEffectiveTrackFrom(
        account,
        nav,
        cashFlows[account.id],
        connections,
      )?.date;
      const curve = accountValueCurve(
        account,
        rows,
        nav,
        prices,
        optionPrices,
        trackFrom,
      );
      if (curve.length === 0) {
        // If a trackFrom date trims away all NAV points, fall back to the
        // account's current value flat rather than blanking the portfolio.
        if ((nav?.length ?? 0) >= 2) {
          const v = accountValueCentsOf(account, rows, prices, optionPrices);
          if (v != null) {
            flatCents += convertCents(
              v,
              latestFxRate(account.baseCurrency ?? "USD", base, prices) ?? 1,
            );
          }
          continue;
        }
        // No drawable curve: with holdings that means prices are still
        // loading — wait. Without holdings (e.g. a one-point NAV record)
        // the account just contributes its cash flat.
        if (rows.length > 0) return [];
        flatCents += flatCash(account);
        continue;
      }
      // Account curves are in each account's own base — align them on the
      // portfolio base with that day's rate before summing.
      const converted = convertCurve(curve, account.baseCurrency ?? "USD", base, prices);
      if (converted == null) return []; // cross-base FX still loading
      curves.push(converted);
    }
    return sumValueCurves(curves, flatCents);
  }, [holdings, accounts, prices, optionPrices, navHistory, cashFlows, connections]);
};

/** Daily value series for a single account (its holdings + its cash). */
export const useAccountValueSeries = (accountId: string): ValuePoint[] => {
  const holdings = useStore((s) => s.holdings);
  const accounts = useStore((s) => s.accounts);
  const prices = useStore((s) => s.prices);
  const optionPrices = useStore((s) => s.optionPrices);
  const nav = useStore((s) => s.navHistory[accountId]);
  const flows = useStore((s) => s.cashFlows[accountId]);
  const connections = useStore((s) => s.ibkrConnections);
  return useMemo(() => {
    const account = accounts.find((a) => a.id === accountId);
    if (!account) return [];
    const rows = holdings.filter((h) => h.accountId === accountId);
    const trackFrom = resolveEffectiveTrackFrom(account, nav, flows, connections)?.date;
    return accountValueCurve(account, rows, nav, prices, optionPrices, trackFrom);
  }, [holdings, accounts, nav, flows, connections, prices, optionPrices, accountId]);
};

// ---------- intraday value reconstruction (short ranges) ----------

export type IntradayValuePoint = { time: number; valueCents: number };

/**
 * Intraday portfolio-value reconstruction. Same model as buildValueSeries but
 * over Yahoo intraday bars: each stock leg is a sorted timestamp series;
 * options + cash are a flat contribution at their current mark (there's no
 * intraday options feed). A stock whose intraday fetch settled empty (outside
 * Yahoo retention, or an error) joins the flat bucket at its latest known
 * price instead of failing the whole reconstruction — one odd symbol used to
 * force the entire chart back to daily points.
 *
 * `ready: false` + `loading: true`  → bars still in flight (caller may hold
 * the previous chart); `loading: false` → no intraday coverage at all (daily
 * is the right chart).
 */
function buildIntradayValueSeries(
  rows: Holding[],
  cashCents: number,
  intraday: Record<string, IntradayEntry | undefined>,
  prices: PriceMap,
  optionPrices: PriceMap,
  startKey: string,
  targetBase = "USD",
): { points: IntradayValuePoint[]; ready: boolean; loading: boolean } {
  // FX here is the LATEST daily rate held constant across the window —
  // intraday FX drift is deliberately not modeled (equity moves dwarf it
  // over a ≤1-month window, and there's no intraday FX feed to pay for).
  const rateFor = (h: Holding) =>
    latestFxRate(holdingCurrencyOf(h, prices), targetBase, prices);
  const legs: { qty: number; times: number[]; values: number[]; rate: number }[] = [];
  let flatCents = 0;
  const addFlat = (h: Holding): boolean => {
    if (h.market === "FUTURE") return true;
    const unit = unitPriceCentsFor(h, prices, optionPrices);
    const rate = rateFor(h);
    if (unit == null || rate == null) return false;
    flatCents += convertCents(
      Math.round(h.qty * unit * contractMultiplier(h.symbol, h.multiplier)),
      rate,
    );
    return true;
  };
  for (const h of rows) {
    if (parseOccSymbol(h.symbol) || isBrokerMarkedOnly(h)) {
      addFlat(h);
      continue;
    }
    const entry = intraday[intradayCacheKey(h.symbol, startKey)];
    if (entry?.points && entry.points.length > 0) {
      const rate = rateFor(h);
      if (rate == null) {
        return { points: [], ready: false, loading: true }; // FX in flight
      }
      legs.push({
        qty: h.qty,
        times: entry.points.map((p) => p.time),
        values: entry.points.map((p) => p.value),
        rate,
      });
    } else if (entry && entry.status !== "loading" && entry.status !== "idle") {
      // Settled without bars (no coverage / error) — hold it flat.
      if (!addFlat(h)) return { points: [], ready: false, loading: true };
    } else {
      return { points: [], ready: false, loading: true }; // still in flight
    }
  }
  if (legs.length === 0) return { points: [], ready: false, loading: false };
  // Yahoo returns its full retained intraday range (often wider than the
  // requested window), so clip to the window start; also start no earlier
  // than the latest-starting leg so the total never jumps mid-curve.
  let startSec = Date.parse(`${startKey}T00:00:00Z`) / 1000;
  for (const leg of legs) if (leg.times[0]! > startSec) startSec = leg.times[0]!;
  // Anchor the time axis on the densest leg; other legs carry their last
  // known price forward — bar timestamps rarely align exactly across symbols.
  let anchor = legs[0]!;
  for (const leg of legs) if (leg.times.length > anchor.times.length) anchor = leg;
  const cursors = legs.map(() => 0);
  const out: IntradayValuePoint[] = [];
  for (const t of anchor.times) {
    if (t < startSec) continue;
    let baseUnits = 0;
    for (let i = 0; i < legs.length; i++) {
      const leg = legs[i]!;
      let c = cursors[i]!;
      while (c + 1 < leg.times.length && leg.times[c + 1]! <= t) c++;
      cursors[i] = c;
      baseUnits += leg.qty * leg.values[c]! * leg.rate;
    }
    out.push({ time: t, valueCents: Math.round(baseUnits * 100) + cashCents + flatCents });
  }
  return { points: out, ready: true, loading: false };
}

/**
 * Rebased percent series reconstructed from intraday bars, for short ranges
 * (7D / MTD) on a scope (an accountId, or ALL_ACCOUNTS). `active` is false for
 * long ranges or until intraday data is ready — callers then use the daily
 * series. `pending` is true while an intraday series is expected but its bars
 * are still in flight — callers may hold the current chart instead of
 * flashing the daily fallback. Triggers the per-symbol loads as a side effect.
 */
export function useIntradayPctSeries(
  scope: string | null,
  range: PerfRange,
): { active: boolean; pending: boolean; points: PctPoint[] } {
  const isShort = scope != null && (range === "7D" || range === "MTD");
  const holdings = useStore((s) => s.holdings);
  const accounts = useStore((s) => s.accounts);
  const intraday = useStore((s) => s.intraday);
  const prices = useStore((s) => s.prices);
  const optionPrices = useStore((s) => s.optionPrices);
  const loadIntraday = useStore((s) => s.loadIntraday);
  const lastSyncAt = useStore((s) => s.lastSyncAt);

  const { startKey, endKey } = useMemo(() => {
    const todayKey = new Date().toISOString().slice(0, 10);
    if (range === "MTD") return { startKey: `${todayKey.slice(0, 7)}-01`, endKey: todayKey };
    const d = new Date();
    d.setDate(d.getDate() - 7);
    return { startKey: d.toISOString().slice(0, 10), endKey: todayKey };
  }, [range]);

  const rows = useMemo(() => {
    if (scope == null) return [];
    return scope === ALL_ACCOUNTS ? holdings : holdings.filter((h) => h.accountId === scope);
  }, [scope, holdings]);

  const scopeBase = useMemo(
    () => scopeBaseOf(accounts, scope ?? undefined),
    [accounts, scope],
  );

  const cashCents = useMemo(() => {
    if (scope == null) return 0;
    // Cash is per-account base; align on the scope base at the latest rate
    // (?? 1 covers the transient before the FX series lands).
    const cashOf = (acc: Account) =>
      convertCents(
        acc.cashCents,
        latestFxRate(acc.baseCurrency ?? "USD", scopeBase, prices) ?? 1,
      );
    if (scope === ALL_ACCOUNTS) return accounts.reduce((a, acc) => a + cashOf(acc), 0);
    const account = accounts.find((a) => a.id === scope);
    return account ? cashOf(account) : 0;
  }, [scope, accounts, scopeBase, prices]);

  const stockSymbols = useMemo(
    () => [
      ...new Set(rows.filter((h) => parseOccSymbol(h.symbol) == null).map((h) => h.symbol)),
    ],
    [rows],
  );

  // lastSyncAt in the deps re-runs the loads after a sync; per-entry
  // staleness inside loadIntraday keeps that from spamming Yahoo.
  useEffect(() => {
    if (!isShort) return;
    for (const sym of stockSymbols) loadIntraday(sym, startKey, endKey);
  }, [isShort, stockSymbols, startKey, endKey, loadIntraday, lastSyncAt]);

  return useMemo(() => {
    if (!isShort) return { active: false, pending: false, points: [] };
    const built = buildIntradayValueSeries(
      rows,
      cashCents,
      intraday,
      prices,
      optionPrices,
      startKey,
      scopeBase,
    );
    if (!built.ready || built.points.length < 2) {
      return { active: false, pending: built.loading, points: [] };
    }
    const base = built.points[0]!.valueCents;
    if (base <= 0) return { active: false, pending: false, points: [] };
    const points: PctPoint[] = built.points.map((p) => ({
      time: p.time,
      value: ((p.valueCents - base) / base) * 100,
      valueCents: p.valueCents,
    }));
    return { active: true, pending: false, points };
  }, [isShort, rows, cashCents, intraday, prices, optionPrices, startKey, scopeBase]);
}

// ---------- actions (re-exported for ergonomic access) ----------

export const useLoadPrice = () => useStore((s) => s.loadPrice);
export const useLoadIntraday = () => useStore((s) => s.loadIntraday);
export const useRefreshAll = () => useStore((s) => s.refreshAll);
export const useSyncing = () => useStore((s) => s.syncing);
export const useSyncAll = () => useStore((s) => s.syncAll);
export const useSyncingAll = () => useStore((s) => s.syncingAll);
export const useLastSyncAt = () => useStore((s) => s.lastSyncAt);

// endKey kept on the signature for callers; the cache key only depends on
// the resolved request, which startKey determines (see intradayCacheKey).
export const useIntradayEntry = (
  symbol: string,
  startKey: string,
  _endKey?: string,
) => useStore((s) => s.intraday[intradayCacheKey(symbol, startKey)]);

// ---------- journal: raw lookups ----------

export const useTrades = (): Trade[] => useStore((s) => s.trades);
export const useSetups = (): TradeSetup[] => useStore((s) => s.setups);
export const useJournalRange = (): RangeValue => useStore((s) => s.journalRange);
export const useCalendarMonth = (): string => useStore((s) => s.calendarMonth);

export const useAddTrade = () => useStore((s) => s.addTrade);
export const useUpdateTrade = () => useStore((s) => s.updateTrade);
export const useDeleteTrade = () => useStore((s) => s.deleteTrade);
export const useAddSetup = () => useStore((s) => s.addSetup);
export const useUpdateSetup = () => useStore((s) => s.updateSetup);
export const useDeleteSetup = () => useStore((s) => s.deleteSetup);

// ---------- notes ----------

export const useNotes = (): Note[] => useStore((s) => s.notes);
export const useNote = (id: string): Note | undefined =>
  useStore((s) => s.notes.find((n) => n.id === id));
export const useAddNote = () => useStore((s) => s.addNote);
export const useUpdateNote = () => useStore((s) => s.updateNote);
export const useDeleteNote = () => useStore((s) => s.deleteNote);

/** Account-scoped notes — notes without an accountId are global and always show. */
export const useScopedNotes = (scope: string = ALL_ACCOUNTS): Note[] => {
  const notes = useStore((s) => s.notes);
  return useMemo(() => {
    if (scope === ALL_ACCOUNTS) return notes;
    return notes.filter((n) => n.accountId == null || n.accountId === scope);
  }, [notes, scope]);
};

/** Local calendar day (YYYY-MM-DD) of an ISO timestamp — matches the
 *  calendar grid's local-date keys. */
function localDayKey(iso: string): string {
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Account-scoped notes filtered to the journal date range — what the
 *  Activity page shows. Notes are dated entries, so reviewing a period
 *  shows the notes written in it. */
export const useFilteredNotes = (scope: string = ALL_ACCOUNTS): Note[] => {
  const notes = useScopedNotes(scope);
  const journalRange = useStore((s) => s.journalRange);
  return useMemo(() => {
    const range = resolveRange(journalRange);
    return notes.filter((n) => inRange(localDayKey(n.createdAt), range));
  }, [notes, journalRange]);
};

/** Notes bucketed by the local day they were written. */
export const useNotesByDay = (scope: string = ALL_ACCOUNTS): Map<string, Note[]> => {
  const notes = useScopedNotes(scope);
  return useMemo(() => {
    const map = new Map<string, Note[]>();
    for (const n of notes) {
      const key = localDayKey(n.createdAt);
      const list = map.get(key);
      if (list) list.push(n);
      else map.set(key, [n]);
    }
    return map;
  }, [notes]);
};

/** Setups bucketed by the local day they were planned. */
export const useSetupsByDay = (scope: string = ALL_ACCOUNTS): Map<string, TradeSetup[]> => {
  const setups = useStore((s) => s.setups);
  return useMemo(() => {
    const map = new Map<string, TradeSetup[]>();
    for (const sp of setups) {
      if (scope !== ALL_ACCOUNTS && sp.accountId !== scope) continue;
      const key = localDayKey(sp.createdAt);
      const list = map.get(key);
      if (list) list.push(sp);
      else map.set(key, [sp]);
    }
    return map;
  }, [setups, scope]);
};

/** Notes mentioning a symbol inline ($NVDA), newest first. */
export const useNotesForSymbol = (symbol: string): Note[] => {
  const notes = useStore((s) => s.notes);
  return useMemo(() => {
    const sym = symbol.toUpperCase();
    return notes.filter((n) => n.symbols.includes(sym));
  }, [notes, symbol]);
};
export const useSetJournalRange = () => useStore((s) => s.setJournalRange);
export const useSetCalendarMonth = () => useStore((s) => s.setCalendarMonth);
export const useClearDemoTrades = () => useStore((s) => s.clearDemoTrades);
export const useClearDemoForAccount = () => useStore((s) => s.clearDemoForAccount);
export const useRestoreDemoTrades = () => useStore((s) => s.restoreDemoTrades);
export const useClearDemoPortfolio = () => useStore((s) => s.clearDemoPortfolio);
export const useClearNonIbkrForAccount = () => useStore((s) => s.clearNonIbkrForAccount);
export const useRestoreDemoPortfolio = () => useStore((s) => s.restoreDemoPortfolio);
export const useSeedDemoData = () => useStore((s) => s.seedDemoData);

// ---------- trade review ----------

export const useReviewLabels = () => useStore((s) => s.reviewLabels);
export const useReviews = () => useStore((s) => s.reviews);
export const useSetTradeReview = () => useStore((s) => s.setTradeReview);
export const useAddReviewLabel = () => useStore((s) => s.addReviewLabel);
export const useUpdateReviewLabel = () => useStore((s) => s.updateReviewLabel);
export const useRemoveReviewLabel = () => useStore((s) => s.removeReviewLabel);

/** The sidebar badge's window: only recent trades nag. Older ones stay
 *  reviewable without turning the badge into a 200-item backlog. */
const REVIEW_BADGE_DAYS = 30;

/** Closed trades in scope, closed in the last 30 days (and on/after the
 *  account's effective start date), not yet reviewed. */
export const useUnreviewedCount = (scope: string = ALL_ACCOUNTS): number => {
  const trades = useStore((s) => s.trades);
  const reviews = useStore((s) => s.reviews);
  const trackFromByAccount = useAccountTrackFromMap();
  return useMemo(() => {
    const cutoff = new Date(Date.now() - REVIEW_BADGE_DAYS * 86_400_000).toISOString().slice(0, 10);
    return filterTradesSinceTrackFrom(scopeTrades(trades, scope), trackFromByAccount).filter((t) => {
      if (deriveTotals(t).status === "OPEN") return false;
      if (tradeDateKey(t) < cutoff) return false;
      return !isReviewed(reviews[t.id]);
    }).length;
  }, [trades, reviews, scope, trackFromByAccount]);
};

/** Review insights over the scope's closed trades (P&L in the scope base),
 *  excluding trades closed before their account's effective start date. */
export const useReviewInsights = (scope: string = ALL_ACCOUNTS): ReviewInsights => {
  const perf = usePerformanceStats(scope);
  const trades = useStore((s) => s.trades);
  const reviews = useStore((s) => s.reviews);
  const labels = useStore((s) => s.reviewLabels);
  const trackFromByAccount = useAccountTrackFromMap();
  return useMemo(() => {
    const allowed = new Set(
      filterTradesSinceTrackFrom(scopeTrades(trades, scope), trackFromByAccount).map((t) => t.id),
    );
    const rows = perf.rows
      .filter((r) => allowed.has(r.id))
      .map((r) => ({ id: r.id, returnCents: r.returnCents }));
    return computeReviewInsights(rows, reviews, labels);
  }, [perf.rows, trades, scope, trackFromByAccount, reviews, labels]);
};

// ---------- watchlist ----------

export const useWatchlist = () => useStore((s) => s.watchlist);
export const useAddToWatchlist = () => useStore((s) => s.addToWatchlist);
export const useRemoveFromWatchlist = () => useStore((s) => s.removeFromWatchlist);

// ---------- onboarding / landing ----------

/** True only on genuine first run (no path chosen yet) — the landing page
 *  stands in for the app until the user picks demo data or an empty start. */
export const useIsFirstRun = (): boolean => useStore((s) => !s.onboarded);
export const useCompleteOnboarding = () => useStore((s) => s.completeOnboarding);
export const useClearAllData = () => useStore((s) => s.clearAllData);

export const useDemoCounts = (): { demo: number; real: number } => {
  const trades = useStore((s) => s.trades);
  return useMemo(() => {
    let demo = 0;
    let real = 0;
    for (const t of trades) {
      if (t.source === "demo") demo++;
      else real++;
    }
    return { demo, real };
  }, [trades]);
};

export const usePortfolioDemoCounts = (): {
  demoAccounts: number;
  realAccounts: number;
  demoHoldings: number;
  realHoldings: number;
} => {
  const accounts = useStore((s) => s.accounts);
  const holdings = useStore((s) => s.holdings);
  return useMemo(() => {
    let demoA = 0;
    let realA = 0;
    let demoH = 0;
    let realH = 0;
    for (const a of accounts) {
      if (a.source === "demo") demoA++;
      else realA++;
    }
    for (const h of holdings) {
      if (h.source === "demo") demoH++;
      else realH++;
    }
    return {
      demoAccounts: demoA,
      realAccounts: realA,
      demoHoldings: demoH,
      realHoldings: realH,
    };
  }, [accounts, holdings]);
};

// ---------- IBKR (multi-connection) ----------

export const useIbkrConnections = () => useStore((s) => s.ibkrConnections);
export const useIbkrConnection = (id: string | null | undefined) =>
  useStore((s) =>
    id ? s.ibkrConnections.find((c) => c.id === id) ?? null : null,
  );
export const useAddIbkrConnection = () => useStore((s) => s.addIbkrConnection);
export const useUpdateIbkrConnection = () => useStore((s) => s.updateIbkrConnection);
export const useRemoveIbkrConnection = () => useStore((s) => s.removeIbkrConnection);
export const useSyncIbkrConnection = () => useStore((s) => s.syncIbkrConnection);
export const useResyncIbkrConnection = () => useStore((s) => s.resyncIbkrConnection);
export const useImportIbkrXml = () => useStore((s) => s.importIbkrXml);

// ---------- toasts ----------

export const useToasts = () => useStore((s) => s.toasts);
export const usePushToast = () => useStore((s) => s.pushToast);
export const useDismissToast = () => useStore((s) => s.dismissToast);

export const useTrade = (id: string | null): Trade | null =>
  useStore((s) => (id ? s.trades.find((t) => t.id === id) ?? null : null));

// ---------- journal: derived ----------

/** Filter trades to an account scope. ALL (or omitted) = every account. */
function scopeTrades(trades: Trade[], scope: string): Trade[] {
  return scope === ALL_ACCOUNTS
    ? trades
    : trades.filter((t) => t.accountId === scope);
}

/** Trades whose closing (or only) execution date falls in the active range,
 *  optionally scoped to a single account. */
export const useFilteredTrades = (scope: string = ALL_ACCOUNTS): Trade[] => {
  const trades = useStore((s) => s.trades);
  const journalRange = useStore((s) => s.journalRange);
  return useMemo(() => {
    const range = resolveRange(journalRange);
    return scopeTrades(trades, scope).filter((t) => {
      const key = tradeDateKey(t);
      return key === "" ? false : inRange(key, range);
    });
  }, [trades, journalRange, scope]);
};

export type JournalStats = {
  wins: number;
  losses: number;
  open: number;
  avgWinCents: number;
  avgLossCents: number;
  /** Avg % gain per winning trade (positive). */
  avgWinPct: number;
  /** Avg % loss per losing trade (negative). */
  avgLossPct: number;
  pnlCents: number;
  /** Win-rate ratio over closed (non-OPEN) trades. */
  winRate: number;
  /** Net pnl as a ratio of total entry capital deployed (closed trades only). */
  returnPct: number;
  /** P/L series, one bucket per trade (for sparkline). */
  cumulativeSeries: { at: string; cumulativeCents: number }[];
  /** Closed trades with their day + symbol — powers the per-day hover summary. */
  closedTrades: { at: string; symbol: string; returnCents: number }[];
  /** Highest-return winning trade in range; null when nothing closed green. */
  best: TradeExtreme;
  /** Lowest-return losing trade in range; null when nothing closed red. */
  worst: TradeExtreme;
};

export type TradeExtreme = {
  tradeId: string;
  symbol: string;
  returnCents: number;
  returnPct: number | null;
} | null;

export const useTradeStats = (scope: string = ALL_ACCOUNTS): JournalStats => {
  const trades = useFilteredTrades(scope);
  const accounts = useStore((s) => s.accounts);
  const prices = useStore((s) => s.prices);
  return useMemo(
    () => computeStats(trades, scopeBaseOf(accounts, scope), prices),
    [trades, accounts, prices, scope],
  );
};

/** Calendar-period returns (monthly heatmap, YTD, since inception) from the
 *  scope's daily value series — the same curve the Overview chart draws. */
export const usePeriodReturns = (scope: string = ALL_ACCOUNTS): PeriodReturns => {
  const series = useScopeValueSeries(scope);
  const { flows } = useScopeCashFlows(scope);
  return useMemo(() => periodReturns(series, flows), [series, flows]);
};

/** Raw cash-flow record for one account (undefined = never reported). */
export const useAccountCashFlows = (accountId: string) =>
  useStore((s) => s.cashFlows[accountId]);

/**
 * Cash flows (deposits, withdrawals, sub-account transfers) for a scope, in
 * the scope's currency — what time-weighted returns take out. `known` is
 * false when an account with broker NAV history has no flow data yet (its
 * Flex query lacks the Cash Transactions / Transfers sections), so the UI can
 * say its returns still include money moved in and out.
 */
export const useScopeCashFlows = (
  scope: string = ALL_ACCOUNTS,
): { flows: ValuePoint[]; known: boolean } => {
  const cashFlows = useStore((s) => s.cashFlows);
  const navHistory = useStore((s) => s.navHistory);
  const accounts = useStore((s) => s.accounts);
  const prices = useStore((s) => s.prices);
  const connections = useStore((s) => s.ibkrConnections);
  return useMemo(() => {
    const scoped = scope === ALL_ACCOUNTS ? accounts : accounts.filter((a) => a.id === scope);
    const base = scope === ALL_ACCOUNTS ? portfolioBaseOf(accounts) : null;
    let known = true;
    const flows: ValuePoint[] = [];
    for (const a of scoped) {
      const nav = navHistory[a.id];
      const hasNav = (nav?.length ?? 0) >= 2;
      const rec = cashFlows[a.id];
      if (hasNav && rec == null) known = false;
      if (!rec?.length) continue;
      const start = resolveEffectiveTrackFrom(a, nav, rec, connections)?.date;
      // Flows on or before the effective start date are already reflected in
      // that day's NAV — exclude them so they can't skew a combined portfolio.
      const active = start ? rec.filter((f) => f.time > start) : rec;
      const pts = active.map((f) => ({ time: f.time, valueCents: f.valueCents }));
      // Portfolio scope sums across bases — convert at each flow's day rate.
      const converted = base ? convertCurve(pts, a.baseCurrency ?? "USD", base, prices) : pts;
      if (converted) flows.push(...converted);
      else known = false;
    }
    return { flows, known };
  }, [cashFlows, navHistory, accounts, prices, connections, scope]);
};

/** Daily value series for a scope: the whole portfolio or one account. */
export const useScopeValueSeries = (scope: string = ALL_ACCOUNTS): ValuePoint[] => {
  const portfolio = usePortfolioValueSeries();
  const account = useAccountValueSeries(scope);
  return scope === ALL_ACCOUNTS ? portfolio : account;
};

/** Open positions in scope — the current holdings (IBKR's position snapshot
 *  for synced accounts, options included), not journal trades flagged OPEN,
 *  which can overcount when a closing fill never reached the journal. */
export const useOpenPositionCount = (scope: string = ALL_ACCOUNTS): number => {
  const holdings = useStore((s) => s.holdings);
  return useMemo(
    () =>
      new Set(
        holdings
          .filter((h) => scope === ALL_ACCOUNTS || h.accountId === scope)
          .map((h) => `${h.accountId}|${h.symbol}`),
      ).size,
    [holdings, scope],
  );
};

/** All-time trading-edge analytics for the Performance page. Range-independent
 *  on purpose — it's the standing edge, not a windowed snapshot like the Journal. */
export const usePerformanceStats = (scope: string = ALL_ACCOUNTS): Performance => {
  const trades = useStore((s) => s.trades);
  const accounts = useStore((s) => s.accounts);
  const prices = useStore((s) => s.prices);
  return useMemo(
    () =>
      computePerformance(scopeTrades(trades, scope), {
        base: scopeBaseOf(accounts, scope),
        prices,
      }),
    [trades, accounts, prices, scope],
  );
};

/** Sums across trades convert each trade's realized figures into the scope
 *  base at the trade-date FX rate — a KRW win and a USD win land in the
 *  same unit. Ratios (returnPct per trade) stay native and rate-free. */
function computeStats(
  trades: Trade[],
  base: string,
  prices: PriceMap,
): JournalStats {
  let wins = 0;
  let losses = 0;
  let open = 0;
  let winSumCents = 0;
  let lossSumCents = 0;
  let winPctSum = 0;
  let lossPctSum = 0;
  let pnlCents = 0;
  let entryCapitalCents = 0;

  const closed: { at: string; symbol: string; returnCents: number }[] = [];
  let best: TradeExtreme = null;
  let worst: TradeExtreme = null;

  for (const t of trades) {
    const tot = deriveTotals(t);
    const status: TradeStatus = tot.status;
    if (status === "OPEN") {
      open++;
      continue;
    }
    const rate = tradeFxRate(t, base, prices);
    const returnCents = convertCents(tot.returnCents, rate);
    pnlCents += returnCents;
    entryCapitalCents += convertCents(tot.entryTotalCents, rate);
    closed.push({ at: tradeDateKey(t), symbol: t.symbol, returnCents });
    if (returnCents > 0 && (best == null || returnCents > best.returnCents)) {
      best = { tradeId: t.id, symbol: t.symbol, returnCents, returnPct: tot.returnPct };
    }
    if (returnCents < 0 && (worst == null || returnCents < worst.returnCents)) {
      worst = { tradeId: t.id, symbol: t.symbol, returnCents, returnPct: tot.returnPct };
    }
    if (status === "WIN") {
      wins++;
      winSumCents += returnCents;
      if (tot.returnPct != null) winPctSum += tot.returnPct;
    } else {
      losses++;
      lossSumCents += returnCents;
      if (tot.returnPct != null) lossPctSum += tot.returnPct;
    }
  }

  closed.sort((a, b) => a.at.localeCompare(b.at));
  let running = 0;
  const cumulativeSeries = closed.map((c) => {
    running += c.returnCents;
    return { at: c.at, cumulativeCents: running };
  });

  const totalClosed = wins + losses;
  return {
    wins,
    losses,
    open,
    avgWinCents: wins > 0 ? Math.round(winSumCents / wins) : 0,
    avgLossCents: losses > 0 ? Math.round(lossSumCents / losses) : 0,
    avgWinPct: wins > 0 ? winPctSum / wins : 0,
    avgLossPct: losses > 0 ? lossPctSum / losses : 0,
    pnlCents,
    winRate: totalClosed > 0 ? wins / totalClosed : 0,
    returnPct: entryCapitalCents > 0 ? pnlCents / entryCapitalCents : 0,
    cumulativeSeries,
    closedTrades: closed,
    best,
    worst,
  };
}

/** All trades whose closing date matches the given ISO date (YYYY-MM-DD),
 *  optionally scoped to a single account. */
export const useDayTrades = (
  dateKey: string,
  scope: string = ALL_ACCOUNTS,
): Trade[] => {
  const trades = useStore((s) => s.trades);
  return useMemo(
    () =>
      scopeTrades(trades, scope).filter((t) => tradeDateKey(t) === dateKey),
    [trades, dateKey, scope],
  );
};

export type DaySummary = {
  dateKey: string;
  pnlCents: number;
  /** Deployed entry capital (base currency cents) across closed trades that day. */
  capitalCents: number;
  /** Closed trades (wins + losses) — drives realized P&L and the return %. */
  count: number;
  /** Open trades active that day. Counted for the day's total, excluded from P&L. */
  open: number;
  wins: number;
  losses: number;
  /** Capital-weighted realized return for the day (pnlCents / capitalCents). */
  returnPct: number;
};

export type MonthExtreme = {
  symbol: string;
  returnCents: number;
  returnPct: number | null;
} | null;

export type MonthStats = {
  pnlCents: number;
  returnPct: number;
  wins: number;
  losses: number;
  open: number;
  trades: number;
  /** Closed trade with the highest / lowest realized P/L this month. */
  best: MonthExtreme;
  worst: MonthExtreme;
};

/**
 * Aggregate stats for a given month (YYYY-MM). Trades are bucketed by
 * their close-date (or only execution date if still open). Return % is
 * capital-weighted: sum of realized P/L divided by sum of entry capital.
 */
export const useMonthStats = (
  monthIso: string,
  scope: string = ALL_ACCOUNTS,
): MonthStats => {
  const trades = useStore((s) => s.trades);
  const accounts = useStore((s) => s.accounts);
  const prices = useStore((s) => s.prices);
  return useMemo(() => {
    const base = scopeBaseOf(accounts, scope);
    const yyyymm = monthIso.slice(0, 7);
    let pnlCents = 0;
    let capitalCents = 0;
    let wins = 0;
    let losses = 0;
    let open = 0;
    let count = 0;
    let best: MonthExtreme = null;
    let worst: MonthExtreme = null;
    for (const t of scopeTrades(trades, scope)) {
      const key = tradeDateKey(t);
      if (key === "" || !key.startsWith(yyyymm)) continue;
      count++;
      const tot = deriveTotals(t);
      if (tot.status === "OPEN") {
        open++;
        continue;
      }
      const rate = tradeFxRate(t, base, prices);
      const returnCents = convertCents(tot.returnCents, rate);
      pnlCents += returnCents;
      capitalCents += convertCents(tot.entryTotalCents, rate);
      if (tot.status === "WIN") wins++;
      else losses++;
      const extreme = { symbol: t.symbol, returnCents, returnPct: tot.returnPct };
      if (best == null || returnCents > best.returnCents) best = extreme;
      if (worst == null || returnCents < worst.returnCents) worst = extreme;
    }
    return {
      pnlCents,
      returnPct: capitalCents > 0 ? pnlCents / capitalCents : 0,
      wins,
      losses,
      open,
      trades: count,
      best,
      worst,
    };
  }, [trades, accounts, prices, monthIso, scope]);
};

/** Per-day P/L summary keyed by ISO date — for the calendar grid,
 *  optionally scoped to a single account. */
export const useTradesByDay = (
  scope: string = ALL_ACCOUNTS,
): Map<string, DaySummary> => {
  const trades = useStore((s) => s.trades);
  const accounts = useStore((s) => s.accounts);
  const prices = useStore((s) => s.prices);
  return useMemo(() => {
    const base = scopeBaseOf(accounts, scope);
    const out = new Map<string, DaySummary>();
    for (const t of scopeTrades(trades, scope)) {
      const key = tradeDateKey(t);
      if (key === "") continue;
      const tot = deriveTotals(t);
      const cur = out.get(key) ?? {
        dateKey: key,
        pnlCents: 0,
        capitalCents: 0,
        count: 0,
        open: 0,
        wins: 0,
        losses: 0,
        returnPct: 0,
      };
      if (tot.status === "OPEN") {
        // Open trades count toward the day's total but carry no realized P&L.
        cur.open += 1;
      } else {
        const rate = tradeFxRate(t, base, prices);
        cur.pnlCents += convertCents(tot.returnCents, rate);
        cur.capitalCents += convertCents(tot.entryTotalCents, rate);
        cur.count += 1;
        if (tot.status === "WIN") cur.wins += 1;
        else cur.losses += 1;
        cur.returnPct = cur.capitalCents > 0 ? cur.pnlCents / cur.capitalCents : 0;
      }
      out.set(key, cur);
    }
    return out;
  }, [trades, accounts, prices, scope]);
};
