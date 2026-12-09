/**
 * Multi-leg option grouping for open Holdings rows.
 *
 * Collapses open OCC option legs that form a multi-leg strategy (vertical
 * spreads, iron condors, butterflies, ratio spreads, straddles/strangles,
 * calendars/diagonals) into a single consolidated row with net price, value,
 * day P&L, and unrealized P&L, while preserving every component leg for the
 * expandable accordion.
 *
 * Pure presentation/aggregation over HoldingMetrics[] — underlying holdings,
 * account equity, and NAV calculations are untouched.
 */

import {
  classifyOptionStrategy,
  definedCreditMaxRiskCents,
  formatStrategyBadge,
  formatStrategySummary,
  isMultiLeg,
  strategySpreadQty,
} from "./optionStrategy";
import { contractMultiplier, parseOccSymbol, type ParsedOption } from "./optionSymbol";
import type { Trade, TradeLeg } from "./trades";
import type { HoldingMetrics } from "@/store/selectors";

export type SingleHoldingRow = {
  kind: "single";
  id: string;
  metrics: HoldingMetrics;
};

export type OptionGroupRow = {
  kind: "option-group";
  id: string;
  accountId: string;
  underlying: string;
  /** Strategy name (e.g. "Bull Call Spread", "Iron Condor", "Ratio Spread"). */
  strategy: string;
  /** Short pill label matching Activity/Review (e.g. "SPREAD", "CONDOR", "FLY"). */
  badge: string;
  /** Compact strike/expiry summary (e.g. "Dec 18, 2026 · $210/$230C"). */
  summary: string;
  /** Spread count (GCD of leg quantities, e.g. 3 for +3/−3, 2 for +2/−4). */
  qty: number;
  /** True when leg |qty| values differ (e.g. 1:2 ratio spread). */
  isRatio: boolean;
  /** Net per-spread mark in native listing cents (negative for credit spreads).
   *  null if any component leg lacks a price or legs span multiple currencies. */
  netPriceCents: number | null;
  currency: string;
  baseCurrency: string;
  /** Sum of component leg market values in base currency cents. */
  valueCents: number | null;
  /** Sum of component leg 1-day P&L in base currency cents. */
  dayCents: number | null;
  dayPct: number | null;
  /** Sum of component leg unrealized P&L in base currency cents. */
  unrealCents: number | null;
  /** Net unrealized % against net debit (or defined max risk for credit spreads). */
  unrealPct: number | null;
  /** True when legs span more than one expiry (calendars / diagonals). */
  multiExpiry: boolean;
  /** Component legs sorted for reading (puts then calls, low→high strike, nearest expiry first). */
  legs: HoldingMetrics[];
};

export type HoldingsRowItem = SingleHoldingRow | OptionGroupRow;

type OccItem = {
  metrics: HoldingMetrics;
  opt: ParsedOption;
};

function toSyntheticLeg(m: HoldingMetrics): TradeLeg {
  const side = m.holding.qty >= 0 ? "LONG" : "SHORT";
  return {
    symbol: m.holding.symbol,
    side,
    executions: [
      {
        id: "",
        action: side === "LONG" ? "BUY" : "SELL",
        at: "",
        qty: Math.abs(m.holding.qty),
        priceCents: m.holding.avgCostCents,
        feeCents: 0,
      },
    ],
  };
}

function sortLegs(items: OccItem[]): OccItem[] {
  return [...items].sort((a, b) => {
    const exp = a.opt.expiry.localeCompare(b.opt.expiry);
    if (exp !== 0) return exp;
    if (a.opt.type !== b.opt.type) return a.opt.type === "PUT" ? -1 : 1;
    return a.opt.strikeCents - b.opt.strikeCents;
  });
}

function buildOptionGroup(
  items: OccItem[],
  explicitStrategy?: string,
): OptionGroupRow {
  const ordered = sortLegs(items);
  const legs = ordered.map((x) => x.metrics);
  const synLegs = legs.map(toSyntheticLeg);

  const first = ordered[0]!;
  const accountId = first.metrics.holding.accountId;
  const underlying = first.opt.underlying;
  const strategy = explicitStrategy || classifyOptionStrategy(synLegs);
  const badge = formatStrategyBadge(strategy);
  const summary = formatStrategySummary(synLegs);
  const qty = strategySpreadQty(synLegs);
  const absQtys = legs.map((m) => Math.abs(m.holding.qty));
  const isRatio = absQtys.some((q) => q !== absQtys[0]);
  const multiExpiry = new Set(ordered.map((x) => x.opt.expiry)).size > 1;

  const currency = first.metrics.currency;
  const baseCurrency = first.metrics.baseCurrency;
  const sameCurrency = legs.every((m) => m.currency === currency);

  const allPriced = legs.every((m) => m.priceCents != null);
  const netPriceCents =
    allPriced && sameCurrency && qty > 0
      ? Math.round(
          legs.reduce((sum, m) => sum + m.holding.qty * m.priceCents!, 0) / qty,
        )
      : null;

  const allValued = legs.every((m) => m.valueCents != null);
  const valueCents = allValued
    ? legs.reduce((sum, m) => sum + m.valueCents!, 0)
    : null;

  const allUnreal = legs.every((m) => m.unrealCents != null);
  const unrealCents = allUnreal
    ? legs.reduce((sum, m) => sum + m.unrealCents!, 0)
    : null;

  // Net unrealized % in native currency (matching HoldingMetrics & tradeMath):
  // for defined-risk credit spreads (net basis < 0), divide by max risk
  // (width − credit) rather than credit received so return % matches Review.
  let unrealPct: number | null = null;
  if (allPriced && sameCurrency) {
    let netNativeBasis = 0;
    let netNativeValue = 0;
    for (const m of legs) {
      const mult = contractMultiplier(m.holding.symbol, m.holding.multiplier);
      netNativeBasis += Math.round(m.holding.qty * m.holding.avgCostCents * mult);
      netNativeValue += Math.round(m.holding.qty * m.priceCents! * mult);
    }
    const netNativeUnreal = netNativeValue - netNativeBasis;
    const denom =
      netNativeBasis < 0
        ? (definedCreditMaxRiskCents(synLegs, Math.abs(netNativeBasis)) ??
          Math.abs(netNativeBasis))
        : Math.abs(netNativeBasis);
    if (denom > 0) {
      unrealPct = netNativeUnreal / denom;
    }
  }

  const legsWithDay = legs.filter((m) => m.dayCents != null);
  const dayCents =
    legsWithDay.length === legs.length && legs.length > 0
      ? legsWithDay.reduce((sum, m) => sum + m.dayCents!, 0)
      : null;
  let dayPct: number | null = null;
  if (dayCents != null && valueCents != null) {
    const prevValue = valueCents - dayCents;
    if (prevValue !== 0) dayPct = dayCents / Math.abs(prevValue);
  }

  const id = `${accountId}:group:${underlying}:${legs
    .map((m) => m.holding.symbol)
    .sort()
    .join("+")}`;

  return {
    kind: "option-group",
    id,
    accountId,
    underlying,
    strategy,
    badge,
    summary,
    qty,
    isRatio,
    netPriceCents,
    currency,
    baseCurrency,
    valueCents,
    dayCents,
    dayPct,
    unrealCents,
    unrealPct,
    multiExpiry,
    legs,
  };
}

/**
 * Group multi-leg option holdings within each (accountId, underlying) bucket.
 *
 * Priority:
 *  1. Open multi-leg Trades already grouped by IBKR Flex order matching.
 *  2. Same-expiry structures: Iron Condor / Iron Butterfly (4 legs) →
 *     Butterfly (3 legs) → Vertical Spread (2 legs, equal |qty|) →
 *     Ratio Spread (2 legs, same type, opposite sides) →
 *     Straddle / Strangle (1 call + 1 put, same side, equal |qty|).
 *  3. Cross-expiry structures: Calendar / Diagonal (same type, opposite sides,
 *     equal |qty|, different expiries).
 *  4. Everything else remains a standalone SingleHoldingRow.
 */
export function groupOptionHoldings(
  metrics: HoldingMetrics[],
  openMultiLegTrades: Trade[] = [],
): HoldingsRowItem[] {
  const singles: SingleHoldingRow[] = [];
  const occBuckets = new Map<string, OccItem[]>();

  for (const m of metrics) {
    const opt = parseOccSymbol(m.holding.symbol);
    if (!opt || m.holding.qty === 0) {
      singles.push({
        kind: "single",
        id: `${m.holding.accountId}:${m.holding.symbol}`,
        metrics: m,
      });
      continue;
    }
    const key = `${m.holding.accountId}|${opt.underlying}`;
    const arr = occBuckets.get(key) ?? [];
    arr.push({ metrics: m, opt });
    occBuckets.set(key, arr);
  }

  const groups: OptionGroupRow[] = [];

  for (const bucket of occBuckets.values()) {
    if (bucket.length < 2) {
      for (const item of bucket) {
        singles.push({
          kind: "single",
          id: `${item.metrics.holding.accountId}:${item.metrics.holding.symbol}`,
          metrics: item.metrics,
        });
      }
      continue;
    }

    const accountId = bucket[0]!.metrics.holding.accountId;
    const underlying = bucket[0]!.opt.underlying;
    const remaining = new Set<OccItem>(bucket);

    // 1. Honor existing open multi-leg Trade groupings when all legs are still held.
    for (const trade of openMultiLegTrades) {
      if (trade.accountId !== accountId || !isMultiLeg(trade)) continue;
      const tradeUnderlying = trade.symbol;
      if (tradeUnderlying !== underlying) continue;

      const matched: OccItem[] = [];
      let allFound = true;
      for (const leg of trade.legs) {
        const expectedSign = leg.side === "LONG" ? 1 : -1;
        const found = [...remaining].find(
          (item) =>
            item.metrics.holding.symbol === leg.symbol &&
            Math.sign(item.metrics.holding.qty) === expectedSign,
        );
        if (!found) {
          allFound = false;
          break;
        }
        matched.push(found);
      }
      if (allFound && matched.length >= 2) {
        for (const m of matched) remaining.delete(m);
        groups.push(buildOptionGroup(matched, trade.strategy));
      }
    }

    // 2. Same-expiry pattern matching.
    const byExpiry = new Map<string, OccItem[]>();
    for (const item of remaining) {
      const arr = byExpiry.get(item.opt.expiry) ?? [];
      arr.push(item);
      byExpiry.set(item.opt.expiry, arr);
    }

    for (const expItems of byExpiry.values()) {
      const expRem = new Set<OccItem>(expItems);
      const take = (picked: OccItem[]) => {
        for (const p of picked) {
          expRem.delete(p);
          remaining.delete(p);
        }
        groups.push(buildOptionGroup(picked));
      };

      // 2a. Iron Condor / Iron Butterfly (2 calls + 2 puts, opposite sides, all equal |qty|)
      const expCalls = [...expRem].filter((x) => x.opt.type === "CALL");
      const expPuts = [...expRem].filter((x) => x.opt.type === "PUT");
      if (expCalls.length === 2 && expPuts.length === 2) {
        const q = Math.abs(expCalls[0]!.metrics.holding.qty);
        const allSameQty = [...expCalls, ...expPuts].every(
          (x) => Math.abs(x.metrics.holding.qty) === q,
        );
        const callsOpp =
          Math.sign(expCalls[0]!.metrics.holding.qty) !==
          Math.sign(expCalls[1]!.metrics.holding.qty);
        const putsOpp =
          Math.sign(expPuts[0]!.metrics.holding.qty) !==
          Math.sign(expPuts[1]!.metrics.holding.qty);
        if (allSameQty && callsOpp && putsOpp) {
          take([...expCalls, ...expPuts]);
          continue;
        }
      }

      // 2b. Butterfly (3 legs of the same type: lo/hi same side, mid opposite with |mid| = |lo| + |hi|)
      for (const optType of ["CALL", "PUT"] as const) {
        const typed = [...expRem]
          .filter((x) => x.opt.type === optType)
          .sort((a, b) => a.opt.strikeCents - b.opt.strikeCents);
        if (typed.length === 3) {
          const [lo, mid, hi] = typed as [OccItem, OccItem, OccItem];
          const sLo = Math.sign(lo.metrics.holding.qty);
          const sMid = Math.sign(mid.metrics.holding.qty);
          const sHi = Math.sign(hi.metrics.holding.qty);
          if (
            sLo === sHi &&
            sMid !== sLo &&
            Math.abs(mid.metrics.holding.qty) ===
              Math.abs(lo.metrics.holding.qty) + Math.abs(hi.metrics.holding.qty)
          ) {
            take([lo, mid, hi]);
          }
        }
      }

      // 2c. Vertical Spreads (same type, opposite sides, equal |qty|; closest strike pairs first)
      for (const optType of ["CALL", "PUT"] as const) {
        const longs = [...expRem]
          .filter((x) => x.opt.type === optType && x.metrics.holding.qty > 0)
          .sort((a, b) => a.opt.strikeCents - b.opt.strikeCents);
        const shorts = [...expRem]
          .filter((x) => x.opt.type === optType && x.metrics.holding.qty < 0)
          .sort((a, b) => a.opt.strikeCents - b.opt.strikeCents);

        const usedShort = new Set<OccItem>();
        for (const l of longs) {
          const q = Math.abs(l.metrics.holding.qty);
          const candidates = shorts.filter(
            (s) => !usedShort.has(s) && Math.abs(s.metrics.holding.qty) === q,
          );
          if (candidates.length === 0) continue;
          candidates.sort(
            (a, b) =>
              Math.abs(a.opt.strikeCents - l.opt.strikeCents) -
              Math.abs(b.opt.strikeCents - l.opt.strikeCents),
          );
          const partner = candidates[0]!;
          usedShort.add(partner);
          take([l, partner]);
        }
      }

      // 2d. Ratio Spreads (same type, 1 remaining long + 1 remaining short, unequal |qty|)
      for (const optType of ["CALL", "PUT"] as const) {
        const longs = [...expRem].filter(
          (x) => x.opt.type === optType && x.metrics.holding.qty > 0,
        );
        const shorts = [...expRem].filter(
          (x) => x.opt.type === optType && x.metrics.holding.qty < 0,
        );
        if (longs.length === 1 && shorts.length === 1) {
          take([longs[0]!, shorts[0]!]);
        }
      }

      // 2e. Straddle / Strangle (1 remaining call + 1 remaining put, same side, equal |qty|)
      const remCalls = [...expRem].filter((x) => x.opt.type === "CALL");
      const remPuts = [...expRem].filter((x) => x.opt.type === "PUT");
      if (remCalls.length === 1 && remPuts.length === 1) {
        const c = remCalls[0]!;
        const p = remPuts[0]!;
        if (
          Math.sign(c.metrics.holding.qty) === Math.sign(p.metrics.holding.qty) &&
          Math.abs(c.metrics.holding.qty) === Math.abs(p.metrics.holding.qty)
        ) {
          take([c, p]);
        }
      }
    }

    // 3. Cross-expiry Calendar / Diagonal (same type, opposite sides, equal |qty|, different expiries)
    for (const optType of ["CALL", "PUT"] as const) {
      const longs = [...remaining]
        .filter((x) => x.opt.type === optType && x.metrics.holding.qty > 0)
        .sort((a, b) => a.opt.expiry.localeCompare(b.opt.expiry));
      const shorts = [...remaining]
        .filter((x) => x.opt.type === optType && x.metrics.holding.qty < 0)
        .sort((a, b) => a.opt.expiry.localeCompare(b.opt.expiry));

      const usedShort = new Set<OccItem>();
      for (const l of longs) {
        const q = Math.abs(l.metrics.holding.qty);
        const partner = shorts.find(
          (s) =>
            !usedShort.has(s) &&
            s.opt.expiry !== l.opt.expiry &&
            Math.abs(s.metrics.holding.qty) === q,
        );
        if (!partner) continue;
        usedShort.add(partner);
        remaining.delete(l);
        remaining.delete(partner);
        groups.push(buildOptionGroup([l, partner]));
      }
    }

    // 4. Anything still unmatched stays standalone.
    for (const item of remaining) {
      singles.push({
        kind: "single",
        id: `${item.metrics.holding.accountId}:${item.metrics.holding.symbol}`,
        metrics: item.metrics,
      });
    }
  }

  return [...singles, ...groups];
}
