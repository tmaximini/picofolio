/**
 * Time-weighted returns: chain daily returns with external cash flows
 * (deposits, withdrawals) taken out, so moving money in or out never reads
 * as performance. This is how IBKR reports returns; a plain value change
 * would count a withdrawal as a loss.
 *
 * Uses start-of-day exposure for inflows (deposits) and end-of-day for
 * outflows (withdrawals):
 *   pnl_t = V_t − V_{t−1} − F_t
 *   r_t   = pnl_t / (V_{t−1} + max(0, F_t))
 * This prevents large deposits into small accounts from blowing up or
 * flipping the cumulative growth index negative.
 */

export type ValuePoint = { time: string; valueCents: number };
/** External cash flow in the series' currency: + deposit, − withdrawal. */
export type CashFlow = { time: string; valueCents: number };

export type DailyReturn = {
  time: string;
  /** Fractional return for the day, flows removed. */
  r: number;
  /** Value change minus flows — the day's P&L, cents. */
  pnlCents: number;
};

/** Daily flow-adjusted returns over a value series (leading non-positive
 *  pre-funding days skipped). */
export function dailyReturns(series: ValuePoint[], flows: CashFlow[] = []): DailyReturn[] {
  const firstPos = series.findIndex((p) => p.valueCents > 0);
  if (firstPos === -1) return [];
  const pts = series.slice(firstPos);
  const sortedFlows = [...flows].sort((a, b) => a.time.localeCompare(b.time));
  const out: DailyReturn[] = [];
  let f = 0;
  // Flows on or before the first positive point predate the series — already in V_0.
  while (f < sortedFlows.length && sortedFlows[f]!.time <= pts[0]!.time) f++;
  for (let i = 1; i < pts.length; i++) {
    const prev = pts[i - 1]!;
    const cur = pts[i]!;
    let flow = 0;
    while (f < sortedFlows.length && sortedFlows[f]!.time <= cur.time) {
      flow += sortedFlows[f]!.valueCents;
      f++;
    }
    const denom = prev.valueCents + Math.max(0, flow);
    if (denom <= 0) continue;
    const pnlCents = cur.valueCents - prev.valueCents - flow;
    // Clamp at -100% so a pathological flow mismatch can never flip the
    // chained growth index negative and invert every future day's return.
    const r = Math.max(-1, pnlCents / denom);
    out.push({
      time: cur.time,
      r,
      pnlCents,
    });
  }
  return out;
}

/** Cumulative growth index (1 = start) aligned to the series' active points. */
export function growthIndex(series: ValuePoint[], flows: CashFlow[] = []): { time: string; index: number }[] {
  const firstPos = series.findIndex((p) => p.valueCents > 0);
  if (firstPos === -1) return [];
  const pts = series.slice(firstPos);
  const out = [{ time: pts[0]!.time, index: 1 }];
  let idx = 1;
  for (const d of dailyReturns(pts, flows)) {
    idx *= 1 + d.r;
    out.push({ time: d.time, index: idx });
  }
  return out;
}

/**
 * Thresholds for spotting an unreported balance reset on an IBKR paper
 * account (DU…): IBKR's "Reset Paper Trading Account" rewrites the NAV
 * straight from e.g. 1M → 100k without emitting a CashTransaction row.
 *
 * Strictly for paper accounts — never call this on live accounts where an
 * extreme move could be real.
 */
const PAPER_RESET_DROP_RATIO = 0.35; // ≥65% unexplained one-day drop (e.g. 1M → 100k)
const PAPER_RESET_JUMP_RATIO = 2.5; // ≥+150% unexplained one-day jump (e.g. 100k → 1M)

/** True when an IBKR account ID belongs to a paper account (DU/DUP/DF/DI prefix). */
export function isIbkrPaperAccountId(accountId: string): boolean {
  return /^D[UFI][A-Z]?\d/i.test(accountId.trim());
}

/**
 * Latest `YYYY-MM-DD` date in a paper account's NAV series where value jumped
 * or collapsed past the reset thresholds without a matching cash flow.
 * Returns null when no reset is detected.
 */
export function detectPaperResetDate(
  series: ValuePoint[],
  flows: CashFlow[] = [],
): string | null {
  const firstPos = series.findIndex((p) => p.valueCents > 0);
  if (firstPos === -1) return null;
  const pts = series.slice(firstPos);
  if (pts.length < 2) return null;

  const sortedFlows = [...flows].sort((a, b) => a.time.localeCompare(b.time));
  let f = 0;
  while (f < sortedFlows.length && sortedFlows[f]!.time <= pts[0]!.time) f++;

  let lastPos = pts[0]!;
  let flowSinceLastPos = 0;
  let resetDate: string | null = null;

  for (let i = 1; i < pts.length; i++) {
    const cur = pts[i]!;
    while (f < sortedFlows.length && sortedFlows[f]!.time <= cur.time) {
      flowSinceLastPos += sortedFlows[f]!.valueCents;
      f++;
    }
    if (cur.valueCents <= 0) continue;

    const expected = lastPos.valueCents + flowSinceLastPos;
    if (expected > 0) {
      const ratio = cur.valueCents / expected;
      if (ratio <= PAPER_RESET_DROP_RATIO || ratio >= PAPER_RESET_JUMP_RATIO) {
        resetDate = cur.time;
      }
    }
    lastPos = cur;
    flowSinceLastPos = 0;
  }

  return resetDate;
}
