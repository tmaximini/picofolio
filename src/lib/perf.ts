/**
 * Performance-window helpers. Turn a daily portfolio value series into a
 * rate-of-return series (percent vs the window's first value) for the
 * selected range. Percent is returned as whole-number percent (1.68 = 1.68%).
 */

import type { ValuePoint } from "@/store/selectors";
import { growthIndex, type CashFlow } from "./twr";

export type PerfRange = "7D" | "MTD" | "YTD" | "1Y" | "All";

export const PERF_RANGES: PerfRange[] = ["7D", "MTD", "YTD", "1Y", "All"];

/** ISO (YYYY-MM-DD) start cutoff for a range, anchored on the series' last day. */
function startCutoff(range: PerfRange, series: ValuePoint[]): string {
  const lastTime = series[series.length - 1]!.time;
  const last = new Date(`${lastTime}T00:00:00Z`);
  const iso = (d: Date) => d.toISOString().slice(0, 10);
  switch (range) {
    case "7D": {
      const d = new Date(last);
      d.setUTCDate(d.getUTCDate() - 7);
      return iso(d);
    }
    case "MTD":
      return `${lastTime.slice(0, 7)}-01`;
    case "YTD":
      return `${lastTime.slice(0, 4)}-01-01`;
    case "1Y": {
      const d = new Date(last);
      d.setUTCFullYear(d.getUTCFullYear() - 1);
      return iso(d);
    }
    case "All":
      return series[0]!.time;
  }
}

/** `value` is the rebased percent; `valueCents` is the absolute value that day.
 *  `time` is a `YYYY-MM-DD` string for daily series, or unix seconds for the
 *  intraday-reconstructed short-range series. */
export type PctPoint = { time: string | number; value: number; valueCents: number };

/**
 * Rebased percent series for the range.
 *
 * Rebases from the first *non-zero* value in the window — a brand-new
 * account can report leading $0 days (pre-funding), and 0 can't be a
 * percent base. When the data starts after the window does (e.g. YTD on an
 * account opened in June), a flat 0% anchor at the window start draws a
 * straight line up to the first real point instead of an empty chart.
 *
 * Time-weighted when `flows` are given: deposits, withdrawals and transfers
 * are taken out, so moving money never reads as performance (IBKR's method).
 */
export function computePctSeries(
  series: ValuePoint[],
  range: PerfRange,
  flows: CashFlow[] = [],
): PctPoint[] {
  if (series.length === 0) return [];
  const cutoff = startCutoff(range, series);
  const sliced = series.filter((p) => p.time >= cutoff);
  const firstReal = sliced.findIndex((p) => p.valueCents > 0);
  if (firstReal === -1) return [];
  const kept = sliced.slice(firstReal);

  // Anchor on the last positive point strictly before `cutoff` when one
  // exists (e.g. Dec 31 for YTD) so the first session in the window keeps
  // its return and agrees with periodReturns() / monthly heatmap.
  let anchorBefore: ValuePoint | null = null;
  if (range !== "All") {
    for (let i = series.length - 1; i >= 0; i--) {
      const p = series[i]!;
      if (p.time < cutoff && p.valueCents > 0) {
        anchorBefore = p;
        break;
      }
    }
  }

  const windowSeries = anchorBefore ? [anchorBefore, ...kept] : kept;
  const valueByTime = new Map(windowSeries.map((p) => [p.time, p.valueCents]));
  const index = growthIndex(windowSeries, flows);
  const pct: PctPoint[] = index
    .filter((pt) => !anchorBefore || pt.time >= cutoff)
    .map((pt) => ({
      time: pt.time,
      value: (pt.index - 1) * 100,
      valueCents: valueByTime.get(pt.time) ?? 0,
    }));

  if (kept[0]!.time > cutoff) {
    pct.unshift({
      time: cutoff,
      value: 0,
      valueCents: anchorBefore ? anchorBefore.valueCents : kept[0]!.valueCents,
    });
  }
  return pct;
}
