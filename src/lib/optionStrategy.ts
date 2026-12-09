/**
 * Multi-leg option strategy grouping, classification, risk basis, and display
 * formatting. Keeps vertical spreads, iron condors, straddles, strangles,
 * butterflies, and calendars as a single Trade instead of splitting each
 * strike into an independent row (which turns the short cap leg of a losing
 * bull call spread into a phantom +100% winner).
 */

import {
  OPTION_MULTIPLIER,
  parseOccSymbol,
  type ParsedOption,
} from "./optionSymbol";
import type { Side, Trade, TradeExecution, TradeLeg } from "./trades";

/** True when a trade represents a multi-leg option strategy (2+ legs). */
export function isMultiLeg(trade: Trade): trade is Trade & { legs: TradeLeg[] } {
  return Array.isArray(trade.legs) && trade.legs.length >= 2;
}

/** Opening-side quantity for one option leg. */
export function legOpeningQty(leg: Pick<TradeLeg, "side" | "executions">): number {
  const openAction = leg.side === "LONG" ? "BUY" : "SELL";
  return leg.executions
    .filter((e) => e.action === openAction)
    .reduce((sum, e) => sum + e.qty, 0);
}

function gcd2(a: number, b: number): number {
  let x = Math.abs(Math.round(a));
  let y = Math.abs(Math.round(b));
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x;
}

/** Number of spread units across legs (GCD of integer leg quantities, e.g. 4
 *  for a 4x4 vertical or 2 for a 2x4x2 butterfly). Falls back to min qty. */
export function strategySpreadQty(legs: readonly TradeLeg[]): number {
  const qtys = legs.map(legOpeningQty).filter((q) => q > 0);
  if (qtys.length === 0) return 0;
  if (qtys.every((q) => Number.isInteger(q))) {
    return qtys.reduce((acc, q) => gcd2(acc, q));
  }
  return Math.min(...qtys);
}

type ParsedLeg = {
  leg: TradeLeg;
  opt: ParsedOption;
  qty: number;
};

function parseLegs(legs: readonly TradeLeg[]): ParsedLeg[] | null {
  const out: ParsedLeg[] = [];
  for (const leg of legs) {
    const opt = parseOccSymbol(leg.symbol);
    if (!opt) return null;
    out.push({ leg, opt, qty: legOpeningQty(leg) });
  }
  return out;
}

/** Identify the standard strategy name from leg structure. */
export function classifyOptionStrategy(legs: readonly TradeLeg[]): string {
  const parsed = parseLegs(legs);
  if (!parsed || parsed.length < 2) return "Combo";

  const expiries = new Set(parsed.map((p) => p.opt.expiry));

  if (parsed.length === 2) {
    const [a, b] = parsed as [ParsedLeg, ParsedLeg];
    const sameExpiry = a.opt.expiry === b.opt.expiry;
    const sameType = a.opt.type === b.opt.type;
    const oppositeSides = a.leg.side !== b.leg.side;
    const equalQty = a.qty > 0 && a.qty === b.qty;

    if (sameExpiry) {
      if (sameType && oppositeSides) {
        if (!equalQty) return "Ratio Spread";
        const [lo, hi] =
          a.opt.strikeCents <= b.opt.strikeCents ? [a, b] : [b, a];
        if (lo.opt.type === "CALL") {
          return lo.leg.side === "LONG" ? "Bull Call Spread" : "Bear Call Spread";
        }
        return hi.leg.side === "SHORT" ? "Bull Put Spread" : "Bear Put Spread";
      }
      if (!sameType && equalQty) {
        if (!oppositeSides) {
          return a.opt.strikeCents === b.opt.strikeCents ? "Straddle" : "Strangle";
        }
        return a.opt.strikeCents === b.opt.strikeCents ? "Synthetic" : "Risk Reversal";
      }
    } else if (sameType && oppositeSides) {
      return a.opt.strikeCents === b.opt.strikeCents
        ? "Calendar Spread"
        : "Diagonal Spread";
    }
  }

  if (parsed.length === 3 && expiries.size === 1) {
    const types = new Set(parsed.map((p) => p.opt.type));
    if (types.size === 1) {
      const sorted = [...parsed].sort((x, y) => x.opt.strikeCents - y.opt.strikeCents);
      const [lo, mid, hi] = sorted as [ParsedLeg, ParsedLeg, ParsedLeg];
      if (
        lo.leg.side === hi.leg.side &&
        mid.leg.side !== lo.leg.side &&
        mid.qty === lo.qty + hi.qty
      ) {
        return "Butterfly";
      }
    }
  }

  if (parsed.length === 4 && expiries.size === 1) {
    const calls = parsed.filter((p) => p.opt.type === "CALL");
    const puts = parsed.filter((p) => p.opt.type === "PUT");
    if (
      calls.length === 2 &&
      puts.length === 2 &&
      calls[0]!.leg.side !== calls[1]!.leg.side &&
      puts[0]!.leg.side !== puts[1]!.leg.side &&
      parsed.every((p) => p.qty > 0 && p.qty === parsed[0]!.qty)
    ) {
      const shortCall = calls.find((p) => p.leg.side === "SHORT")!;
      const shortPut = puts.find((p) => p.leg.side === "SHORT")!;
      const longCall = calls.find((p) => p.leg.side === "LONG")!;
      const longPut = puts.find((p) => p.leg.side === "LONG")!;
      if (
        shortCall.opt.strikeCents === shortPut.opt.strikeCents ||
        longCall.opt.strikeCents === longPut.opt.strikeCents
      ) {
        return "Iron Butterfly";
      }
      return "Iron Condor";
    }
  }

  return "Combo";
}

/** Short pill label for dense tables and the review queue. */
export function formatStrategyBadge(strategy?: string): string {
  switch (strategy) {
    case "Bull Call Spread":
    case "Bear Call Spread":
    case "Bull Put Spread":
    case "Bear Put Spread":
    case "Ratio Spread":
      return "SPREAD";
    case "Iron Condor":
      return "CONDOR";
    case "Iron Butterfly":
    case "Butterfly":
      return "FLY";
    case "Straddle":
      return "STRADDLE";
    case "Strangle":
      return "STRANGLE";
    case "Calendar Spread":
      return "CALENDAR";
    case "Diagonal Spread":
      return "DIAGONAL";
    case "Risk Reversal":
      return "REVERSAL";
    case "Synthetic":
      return "SYNTH";
    default:
      return "COMBO";
  }
}

function fmtStrike(strikeCents: number): string {
  const dollars = strikeCents / 100;
  return dollars % 1 === 0 ? `$${dollars.toFixed(0)}` : `$${dollars.toFixed(2)}`;
}

function fmtExpiry(expiry: string, includeYear = true): string {
  const d = new Date(`${expiry}T00:00:00`);
  return d.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    ...(includeYear ? { year: "numeric" } : {}),
  });
}

/** Compact strike & expiry line: e.g. `Nov 27, 2026 · $110 / $115C`. */
export function formatStrategySummary(legs: readonly TradeLeg[]): string {
  const parsed = parseLegs(legs);
  if (!parsed || parsed.length === 0) return `${legs.length} legs`;

  const expiries = [...new Set(parsed.map((p) => p.opt.expiry))].sort();

  if (expiries.length === 1) {
    const exp = fmtExpiry(expiries[0]!);
    const calls = parsed
      .filter((p) => p.opt.type === "CALL")
      .sort((a, b) => a.opt.strikeCents - b.opt.strikeCents);
    const puts = parsed
      .filter((p) => p.opt.type === "PUT")
      .sort((a, b) => a.opt.strikeCents - b.opt.strikeCents);

    if (puts.length === 0) {
      return `${exp} · ${calls.map((c) => fmtStrike(c.opt.strikeCents)).join("/")}C`;
    }
    if (calls.length === 0) {
      return `${exp} · ${puts.map((p) => fmtStrike(p.opt.strikeCents)).join("/")}P`;
    }
    if (
      calls.length === 1 &&
      puts.length === 1 &&
      calls[0]!.opt.strikeCents === puts[0]!.opt.strikeCents
    ) {
      return `${exp} · ${fmtStrike(calls[0]!.opt.strikeCents)} C/P`;
    }
    const putPart = `${puts.map((p) => fmtStrike(p.opt.strikeCents)).join("/")}P`;
    const callPart = `${calls.map((c) => fmtStrike(c.opt.strikeCents)).join("/")}C`;
    return `${exp} · ${putPart} · ${callPart}`;
  }

  if (expiries.length === 2 && parsed.length === 2) {
    const [a, b] = [...parsed].sort((x, y) => x.opt.expiry.localeCompare(y.opt.expiry)) as [
      ParsedLeg,
      ParsedLeg,
    ];
    const sameYear = a.opt.expiry.slice(0, 4) === b.opt.expiry.slice(0, 4);
    const expA = fmtExpiry(a.opt.expiry, !sameYear);
    const expB = fmtExpiry(b.opt.expiry, true);
    const tA = a.opt.type === "CALL" ? "C" : "P";
    const tB = b.opt.type === "CALL" ? "C" : "P";
    if (a.opt.strikeCents === b.opt.strikeCents && tA === tB) {
      return `${expA} / ${expB} · ${fmtStrike(a.opt.strikeCents)}${tA}`;
    }
    return `${expA} ${fmtStrike(a.opt.strikeCents)}${tA} / ${expB} ${fmtStrike(b.opt.strikeCents)}${tB}`;
  }

  return `${expiries.length} expiries · ${parsed.length} legs`;
}

/** Short per-leg identifier for execution lists & leg strips (e.g. `+$110C`, `-$115C`). */
export function formatLegTag(leg: TradeLeg, includeExpiry = false): string {
  const opt = parseOccSymbol(leg.symbol);
  if (!opt) return leg.symbol;
  const sign = leg.side === "LONG" ? "+" : "−";
  const t = opt.type === "CALL" ? "C" : "P";
  const base = `${sign}${fmtStrike(opt.strikeCents)}${t}`;
  return includeExpiry ? `${base} ${fmtExpiry(opt.expiry, false)}` : base;
}

/**
 * Defined maximum risk in cents for bounded credit strategies (vertical credit
 * spreads, iron condors, iron butterflies). Returns null for debit or
 * undefined-risk strategies (short straddles/strangles, calendars, ratios).
 */
export function definedCreditMaxRiskCents(
  legs: readonly TradeLeg[],
  netCreditCents: number,
): number | null {
  if (netCreditCents <= 0) return null;
  const parsed = parseLegs(legs);
  if (!parsed) return null;

  const expiries = new Set(parsed.map((p) => p.opt.expiry));
  if (expiries.size !== 1) return null;

  // Vertical credit spread: 2 legs, same type, opposite sides, equal qty.
  if (parsed.length === 2) {
    const [a, b] = parsed as [ParsedLeg, ParsedLeg];
    if (a.opt.type === b.opt.type && a.leg.side !== b.leg.side && a.qty > 0 && a.qty === b.qty) {
      const widthCents = Math.abs(a.opt.strikeCents - b.opt.strikeCents) * a.qty * OPTION_MULTIPLIER;
      const risk = widthCents - netCreditCents;
      return risk > 0 ? Math.round(risk) : null;
    }
  }

  // Credit iron condor / iron butterfly: 2 calls + 2 puts, equal qty, short strikes inside long wings.
  if (parsed.length === 4) {
    const calls = parsed.filter((p) => p.opt.type === "CALL");
    const puts = parsed.filter((p) => p.opt.type === "PUT");
    const q = parsed[0]!.qty;
    if (
      q > 0 &&
      calls.length === 2 &&
      puts.length === 2 &&
      parsed.every((p) => p.qty === q)
    ) {
      const shortCall = calls.find((p) => p.leg.side === "SHORT");
      const longCall = calls.find((p) => p.leg.side === "LONG");
      const shortPut = puts.find((p) => p.leg.side === "SHORT");
      const longPut = puts.find((p) => p.leg.side === "LONG");
      if (
        shortCall &&
        longCall &&
        shortPut &&
        longPut &&
        longCall.opt.strikeCents > shortCall.opt.strikeCents &&
        longPut.opt.strikeCents < shortPut.opt.strikeCents
      ) {
        const callWidth = longCall.opt.strikeCents - shortCall.opt.strikeCents;
        const putWidth = shortPut.opt.strikeCents - longPut.opt.strikeCents;
        const risk = Math.max(callWidth, putWidth) * q * OPTION_MULTIPLIER - netCreditCents;
        return risk > 0 ? Math.round(risk) : null;
      }
    }
  }

  return null;
}

/** Max opening timestamp delta (ms) for timestamp-based spread pairing when
 *  legs don't carry a shared IBKR combo `ibOrderID`. */
const PAIR_WINDOW_MS = 60_000;

function earliestOpenMs(t: Trade): number | null {
  const openAction = t.side === "LONG" ? "BUY" : "SELL";
  let min: number | null = null;
  for (const ex of t.executions) {
    if (ex.action !== openAction) continue;
    const ms = Date.parse(ex.at);
    if (!Number.isFinite(ms)) continue;
    if (min == null || ms < min) min = ms;
  }
  return min;
}

function legOpenNotionalCents(t: Trade): number {
  const openAction = t.side === "LONG" ? "BUY" : "SELL";
  return t.executions
    .filter((e) => e.action === openAction)
    .reduce((sum, e) => sum + e.qty * e.priceCents * OPTION_MULTIPLIER, 0);
}

function hasSharedOrderId(
  a: ReadonlySet<string> | undefined,
  b: ReadonlySet<string> | undefined,
): boolean {
  if (!a || !b || a.size === 0 || b.size === 0) return false;
  for (const id of a) {
    if (id && b.has(id)) return true;
  }
  return false;
}

function cleanQtyRatio(q1: number, q2: number): boolean {
  if (q1 <= 0 || q2 <= 0) return false;
  const hi = Math.max(q1, q2);
  const lo = Math.min(q1, q2);
  const ratio = hi / lo;
  return ratio <= 4 && Math.abs(ratio - Math.round(ratio)) < 1e-6;
}

function structurallyPairs(
  a: { opt: ParsedOption; side: Side; qty: number },
  b: { opt: ParsedOption; side: Side; qty: number },
): boolean {
  if (!cleanQtyRatio(a.qty, b.qty)) return false;
  if (a.opt.expiry === b.opt.expiry) {
    // Opposite sides (vertical, condor, butterfly, ratio, risk reversal) OR
    // mixed call/put (straddle, strangle). Avoids merging two same-side,
    // same-type directional calls bought independently around the same minute.
    return a.side !== b.side || a.opt.type !== b.opt.type;
  }
  // Calendar / diagonal: different expiries, same option type, opposite sides.
  return a.opt.type === b.opt.type && a.side !== b.side;
}

export type GroupOptionStrategiesResult = {
  trades: Trade[];
  /** Map from each merged single-leg Trade.id to its new combo Trade.id. */
  mergedIds: Map<string, string>;
};

/**
 * Detect and combine single-leg option trades that belong to the same
 * multi-leg strategy (vertical spread, iron condor, straddle, strangle,
 * butterfly, calendar/diagonal).
 *
 * Works both at Flex parse time (with `openingOrderIds` from IBKR's
 * `ibOrderID` attribute) and on already-stored trades (timestamp + structure
 * fallback), producing the exact same deterministic combo `Trade.id` in both.
 */
export function groupOptionStrategies(
  trades: Trade[],
  openingOrderIds?: ReadonlyMap<string, ReadonlySet<string>>,
): GroupOptionStrategiesResult {
  type Candidate = {
    idx: number;
    trade: Trade;
    opt: ParsedOption;
    openMs: number;
    qty: number;
  };

  const partitions = new Map<string, Candidate[]>();
  const mergedIds = new Map<string, string>();
  const consumed = new Set<number>();

  for (let idx = 0; idx < trades.length; idx++) {
    const t = trades[idx]!;
    if (t.market !== "OPTION" || isMultiLeg(t)) continue;
    const opt = parseOccSymbol(t.symbol);
    if (!opt) continue;
    const openMs = earliestOpenMs(t);
    if (openMs == null) continue;
    const qty = legOpeningQty(t);
    if (qty <= 0) continue;

    const key = `${t.accountId}|${opt.underlying}|${t.currency ?? "USD"}`;
    const list = partitions.get(key) ?? [];
    list.push({ idx, trade: t, opt, openMs, qty });
    partitions.set(key, list);
  }

  const combos: { insertAt: number; trade: Trade }[] = [];

  for (const list of partitions.values()) {
    if (list.length < 2) continue;

    // Build candidate edges: shared IBKR combo order IDs take top priority
    // (priority 0), followed by tight timestamp + structure matches sorted by
    // smallest time delta so rapid close+reopen spreads never cross-link.
    type Edge = { i: number; j: number; priority: number; deltaMs: number };
    const edges: Edge[] = [];

    for (let i = 0; i < list.length; i++) {
      const a = list[i]!;
      const ordA = openingOrderIds?.get(a.trade.id);
      for (let j = i + 1; j < list.length; j++) {
        const b = list[j]!;
        if (a.trade.symbol === b.trade.symbol) continue;
        const ordB = openingOrderIds?.get(b.trade.id);
        const deltaMs = Math.abs(a.openMs - b.openMs);

        if (hasSharedOrderId(ordA, ordB)) {
          edges.push({ i, j, priority: 0, deltaMs });
        } else if (
          deltaMs <= PAIR_WINDOW_MS &&
          structurallyPairs(
            { opt: a.opt, side: a.trade.side, qty: a.qty },
            { opt: b.opt, side: b.trade.side, qty: b.qty },
          )
        ) {
          edges.push({ i, j, priority: 1, deltaMs });
        }
      }
    }

    if (edges.length === 0) continue;
    edges.sort((x, y) => x.priority - y.priority || x.deltaMs - y.deltaMs);

    // Union-Find with symbol-uniqueness invariant: never merge two components
    // that already share an OCC symbol.
    const parent = list.map((_, i) => i);
    const symbols = list.map((c) => new Set([c.trade.symbol]));
    const find = (x: number): number => {
      while (parent[x] !== x) {
        parent[x] = parent[parent[x]!]!;
        x = parent[x]!;
      }
      return x;
    };

    for (const edge of edges) {
      const ra = find(edge.i);
      const rb = find(edge.j);
      if (ra === rb) continue;
      let conflict = false;
      for (const s of symbols[rb]!) {
        if (symbols[ra]!.has(s)) {
          conflict = true;
          break;
        }
      }
      if (conflict) continue;
      parent[rb] = ra;
      for (const s of symbols[rb]!) symbols[ra]!.add(s);
    }

    const clusters = new Map<number, Candidate[]>();
    for (let i = 0; i < list.length; i++) {
      const r = find(i);
      const arr = clusters.get(r) ?? [];
      arr.push(list[i]!);
      clusters.set(r, arr);
    }

    for (const members of clusters.values()) {
      if (members.length < 2) continue;

      // Sort legs deterministically by expiry → strike → type → symbol.
      const sorted = [...members].sort(
        (a, b) =>
          a.opt.expiry.localeCompare(b.opt.expiry) ||
          a.opt.strikeCents - b.opt.strikeCents ||
          a.opt.type.localeCompare(b.opt.type) ||
          a.trade.symbol.localeCompare(b.trade.symbol),
      );

      const legs: TradeLeg[] = sorted.map((m) => ({
        symbol: m.trade.symbol,
        side: m.trade.side,
        executions: m.trade.executions,
      }));

      // Deterministic combo ID from sorted constituent trade IDs so parse-time
      // grouping and store-migration grouping always generate the exact same ID.
      const idParts = sorted
        .map((m) => m.trade.id.replace(/^ibkr-trade-/, ""))
        .sort();
      const allIbkr = sorted.every((m) => m.trade.source === "ibkr");
      const comboId = `${allIbkr ? "ibkr-combo" : "combo"}-${idParts.join("_")}`;

      // Net cash direction at open: positive debit → LONG, net credit → SHORT.
      let netOpenDebitCents = 0;
      for (const m of sorted) {
        const notional = legOpenNotionalCents(m.trade);
        netOpenDebitCents += m.trade.side === "LONG" ? notional : -notional;
      }
      const side: Side = netOpenDebitCents >= 0 ? "LONG" : "SHORT";

      const allExecs: TradeExecution[] = sorted
        .flatMap((m) => m.trade.executions)
        .sort((a, b) => a.at.localeCompare(b.at));

      const notes = sorted
        .map((m) => m.trade.notes?.trim())
        .filter((n): n is string => Boolean(n));
      const tags = [...new Set(sorted.flatMap((m) => m.trade.tags))];
      const confidence = sorted.find((m) => m.trade.confidence != null)?.trade.confidence;

      const comboTrade: Trade = {
        id: comboId,
        accountId: sorted[0]!.trade.accountId,
        symbol: sorted[0]!.opt.underlying,
        market: "OPTION",
        side,
        legs,
        strategy: classifyOptionStrategy(legs),
        executions: allExecs,
        tags,
        ...(notes.length > 0 ? { notes: [...new Set(notes)].join("\n") } : {}),
        ...(confidence != null ? { confidence } : {}),
        source: allIbkr ? "ibkr" : sorted[0]!.trade.source,
        currency: sorted[0]!.trade.currency,
      };

      let minIdx = Infinity;
      for (const m of members) {
        consumed.add(m.idx);
        mergedIds.set(m.trade.id, comboId);
        if (m.idx < minIdx) minIdx = m.idx;
      }
      combos.push({ insertAt: minIdx, trade: comboTrade });
    }
  }

  if (combos.length === 0) return { trades, mergedIds };

  const comboAt = new Map(combos.map((c) => [c.insertAt, c.trade]));
  const out: Trade[] = [];
  for (let i = 0; i < trades.length; i++) {
    const combo = comboAt.get(i);
    if (combo) out.push(combo);
    if (!consumed.has(i)) out.push(trades[i]!);
  }
  return { trades: out, mergedIds };
}
