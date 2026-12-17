import { describe, expect, it } from "vitest";
import {
  dailyReturns,
  detectPaperResetDate,
  growthIndex,
  isIbkrPaperAccountId,
} from "./twr";

const p = (time: string, dollars: number) => ({ time, valueCents: dollars * 100 });

describe("time-weighted returns", () => {
  it("removes deposits and withdrawals from performance", () => {
    const series = [p("2026-01-01", 100), p("2026-01-02", 110), p("2026-01-03", 160), p("2026-01-04", 176)];
    const flows = [p("2026-01-03", 50)]; // $50 deposit, no gain that day
    const idx = growthIndex(series, flows);
    expect(idx.at(-1)!.index - 1).toBeCloseTo(0.21); // 1.1 × 1.0 × 1.1
    // Without the flow the same series would read +76%.
    expect(growthIndex(series).at(-1)!.index - 1).toBeCloseTo(0.76);
  });

  it("treats a withdrawal as money out, not a loss", () => {
    const series = [p("2026-06-01", 1000), p("2026-06-02", 700)];
    const [d] = dailyReturns(series, [p("2026-06-02", -300)]);
    expect(d!.r).toBeCloseTo(0);
    expect(d!.pnlCents).toBe(0);
  });

  it("assigns flows on non-series days to the next series day, ignores pre-series flows", () => {
    const series = [p("2026-01-02", 100), p("2026-01-05", 150)];
    const flows = [p("2026-01-01", 999), p("2026-01-03", 50)]; // weekend deposit
    expect(dailyReturns(series, flows)[0]!.r).toBeCloseTo(0);
  });

  it("handles a large deposit into a small account without blowing up or flipping negative", () => {
    // $100 account receives a $100,000 deposit and falls 1% on the combined $100,100.
    const series = [p("2026-01-01", 100), p("2026-01-02", 99099), p("2026-01-03", 100089.99)];
    const flows = [p("2026-01-02", 100000)];
    const days = dailyReturns(series, flows);
    expect(days[0]!.r).toBeCloseTo(-0.01, 4);
    const idx = growthIndex(series, flows);
    expect(idx.every((pt) => pt.index > 0)).toBe(true);
    expect(idx.at(-1)!.index).toBeCloseTo(0.99 * 1.01, 4);
  });
});

describe("IBKR paper reset detection", () => {
  it("recognizes paper account IDs (DU/DUP/DF/DI) and excludes live accounts", () => {
    expect(isIbkrPaperAccountId("DU1234567")).toBe(true);
    expect(isIbkrPaperAccountId("DUP754183")).toBe(true);
    expect(isIbkrPaperAccountId("du987654")).toBe(true);
    expect(isIbkrPaperAccountId("DF100200")).toBe(true);
    expect(isIbkrPaperAccountId("U1234567")).toBe(false);
    expect(isIbkrPaperAccountId("F1234567")).toBe(false);
    expect(isIbkrPaperAccountId("")).toBe(false);
  });

  it("detects an unreported 1M → 100k paper reset and yields true post-reset return", () => {
    const series = [
      p("2026-05-01", 1_000_000),
      p("2026-10-26", 990_000),
      p("2026-10-27", 100_000), // paper account reset in IBKR without a CashTransaction
      p("2026-12-09", 113_364.24),
    ];
    const resetDate = detectPaperResetDate(series);
    expect(resetDate).toBe("2026-10-27");

    const trimmed = series.filter((pt) => pt.time >= resetDate!);
    const idx = growthIndex(trimmed);
    expect(idx.at(-1)!.index - 1).toBeCloseTo(0.1336424, 5);
  });

  it("does NOT trigger when a reported withdrawal explains the drop", () => {
    const series = [
      p("2026-10-26", 1_000_000),
      p("2026-10-27", 100_000),
    ];
    const flows = [p("2026-10-27", -900_000)];
    expect(detectPaperResetDate(series, flows)).toBeNull();
  });

  it("does NOT trigger on normal volatile days", () => {
    const series = [
      p("2026-10-01", 100_000),
      p("2026-10-02", 75_000), // -25% drawdown
      p("2026-10-03", 105_000), // +40% bounce
    ];
    expect(detectPaperResetDate(series)).toBeNull();
  });

  it("detects upward resets and returns the latest reset when reset multiple times", () => {
    const series = [
      p("2026-05-01", 1_000_000),
      p("2026-07-01", 100_000), // reset 1: 1M → 100k
      p("2026-09-01", 120_000),
      p("2026-10-01", 500_000), // reset 2: 120k → 500k
      p("2026-11-01", 525_000),
    ];
    expect(detectPaperResetDate(series)).toBe("2026-10-01");
  });

  it("bridges a transient zero NAV day during a reset", () => {
    const series = [
      p("2026-10-25", 1_000_000),
      p("2026-10-26", 0),
      p("2026-10-27", 100_000),
    ];
    expect(detectPaperResetDate(series)).toBe("2026-10-27");
  });
});
