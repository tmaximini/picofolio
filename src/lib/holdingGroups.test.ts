import { describe, expect, it } from "vitest";
import { groupOptionHoldings } from "./holdingGroups";
import type { HoldingMetrics } from "@/store/selectors";
import type { Trade } from "./trades";

function makeMetric(opts: {
  accountId?: string;
  symbol: string;
  qty: number;
  avgCostCents: number;
  priceCents: number;
  market?: "STOCK" | "OPTION" | "FUTURE";
  fx?: number;
}): HoldingMetrics {
  const fx = opts.fx ?? 1;
  const mult = opts.market === "STOCK" || opts.market === "FUTURE" ? 1 : 100;
  const nativeVal = Math.round(opts.qty * opts.priceCents * mult);
  const nativeBasis = Math.round(opts.qty * opts.avgCostCents * mult);
  const nativeUnreal = nativeVal - nativeBasis;
  return {
    holding: {
      accountId: opts.accountId ?? "a1",
      symbol: opts.symbol,
      name: opts.symbol,
      qty: opts.qty,
      avgCostCents: opts.avgCostCents,
      lastPriceCents: opts.priceCents,
      market: opts.market ?? "OPTION",
    },
    priceCents: opts.priceCents,
    currency: "USD",
    baseCurrency: fx === 1 ? "USD" : "EUR",
    valueCents: Math.round(nativeVal * fx),
    dayPct: null,
    dayCents: null,
    unrealCents: Math.round(nativeUnreal * fx),
    unrealPct: nativeBasis !== 0 ? nativeUnreal / Math.abs(nativeBasis) : null,
  };
}

describe("groupOptionHoldings", () => {
  it("groups NVDA & AAOI bull call spreads and QQQ put ratio spread while keeping standalone calls separate", () => {
    const metrics: HoldingMetrics[] = [
      // Standalone calls
      makeMetric({ symbol: "SLV   270219C00040000", qty: 20, avgCostCents: 243, priceCents: 394 }),
      makeMetric({ symbol: "NVDA  270416C00180000", qty: 6, avgCostCents: 1172, priceCents: 440 }),
      makeMetric({ symbol: "GLD   270115C00335000", qty: 1, avgCostCents: 1201, priceCents: 1842 }),
      makeMetric({ symbol: "QQQ   261218C00670000", qty: 1, avgCostCents: 781, priceCents: 476 }),
      // NVDA Dec 18 Bull Call Spread (+3 $210C / -3 $230C)
      makeMetric({ symbol: "NVDA  261218C00210000", qty: 3, avgCostCents: 530, priceCents: 5 }),
      makeMetric({ symbol: "NVDA  261218C00230000", qty: -3, avgCostCents: 174, priceCents: 2 }),
      // AAOI Dec 18 Bull Call Spread (+2 $65C / -2 $80C)
      makeMetric({ symbol: "AAOI  261218C00065000", qty: 2, avgCostCents: 740, priceCents: 2 }),
      makeMetric({ symbol: "AAOI  261218C00080000", qty: -2, avgCostCents: 329, priceCents: 0 }),
      // QQQ Dec 18 Put Ratio Spread (+2 $630P / -4 $600P)
      makeMetric({ symbol: "QQQ   261218P00630000", qty: 2, avgCostCents: 787, priceCents: 672 }),
      makeMetric({ symbol: "QQQ   261218P00600000", qty: -4, avgCostCents: 291, priceCents: 226 }),
    ];

    const rows = groupOptionHoldings(metrics);
    const singles = rows.filter((r) => r.kind === "single");
    const groups = rows.filter((r) => r.kind === "option-group");

    // 10 raw legs → 4 standalone options + 3 grouped strategies = 7 rows
    expect(rows).toHaveLength(7);
    expect(singles.map((s) => s.metrics.holding.symbol).sort()).toEqual([
      "GLD   270115C00335000",
      "NVDA  270416C00180000",
      "QQQ   261218C00670000",
      "SLV   270219C00040000",
    ]);

    const nvdaSpread = groups.find((g) => g.underlying === "NVDA")!;
    expect(nvdaSpread.strategy).toBe("Bull Call Spread");
    expect(nvdaSpread.badge).toBe("SPREAD");
    expect(nvdaSpread.qty).toBe(3);
    expect(nvdaSpread.isRatio).toBe(false);
    expect(nvdaSpread.netPriceCents).toBe(3); // $0.05 − $0.02
    expect(nvdaSpread.valueCents).toBe(900); // 3 × $0.03 × 100
    expect(nvdaSpread.unrealCents).toBe(-105_900); // net debit $1,068 → worth $9 → -$1,059
    expect(nvdaSpread.unrealPct).toBeCloseTo(-105_900 / 106_800, 4);
    expect(nvdaSpread.legs).toHaveLength(2);

    const aaoiSpread = groups.find((g) => g.underlying === "AAOI")!;
    expect(aaoiSpread.strategy).toBe("Bull Call Spread");
    expect(aaoiSpread.qty).toBe(2);
    expect(aaoiSpread.netPriceCents).toBe(2);

    const qqqRatio = groups.find((g) => g.underlying === "QQQ")!;
    expect(qqqRatio.strategy).toBe("Ratio Spread");
    expect(qqqRatio.qty).toBe(2);
    expect(qqqRatio.isRatio).toBe(true);
    expect(qqqRatio.netPriceCents).toBe(220); // (2×672 − 4×226) / 2
    expect(qqqRatio.valueCents).toBe(44_000); // 2×672×100 − 4×226×100
  });

  it("groups Iron Condors, Credit Bull Put Spreads (with defined-risk %), and Calendar Spreads", () => {
    const metrics: HoldingMetrics[] = [
      // SPY Iron Condor (4 legs, same expiry, qty 2)
      makeMetric({ symbol: "SPY   261218P00560000", qty: 2, avgCostCents: 100, priceCents: 50 }),
      makeMetric({ symbol: "SPY   261218P00570000", qty: -2, avgCostCents: 220, priceCents: 110 }),
      makeMetric({ symbol: "SPY   261218C00620000", qty: -2, avgCostCents: 200, priceCents: 100 }),
      makeMetric({ symbol: "SPY   261218C00630000", qty: 2, avgCostCents: 90, priceCents: 40 }),
      // MSFT Bull Put Spread (credit: sold $420P @ $4.00, bought $410P @ $1.50 → $2.50 cr, $7.50 max risk)
      makeMetric({ symbol: "MSFT  261218P00420000", qty: -1, avgCostCents: 400, priceCents: 200 }),
      makeMetric({ symbol: "MSFT  261218P00410000", qty: 1, avgCostCents: 150, priceCents: 100 }),
      // AAPL Calendar Spread (short Nov $230C, long Dec $230C)
      makeMetric({ symbol: "AAPL  261120C00230000", qty: -1, avgCostCents: 300, priceCents: 200 }),
      makeMetric({ symbol: "AAPL  261218C00230000", qty: 1, avgCostCents: 500, priceCents: 450 }),
      // Plain stock stays single
      makeMetric({ symbol: "VWCE", qty: 100, avgCostCents: 12000, priceCents: 13000, market: "STOCK" }),
    ];

    const rows = groupOptionHoldings(metrics);
    const groups = rows.filter((r) => r.kind === "option-group");
    expect(groups).toHaveLength(3);

    const condor = groups.find((g) => g.underlying === "SPY")!;
    expect(condor.strategy).toBe("Iron Condor");
    expect(condor.badge).toBe("CONDOR");
    expect(condor.legs).toHaveLength(4);

    const bullPut = groups.find((g) => g.underlying === "MSFT")!;
    expect(bullPut.strategy).toBe("Bull Put Spread");
    // Credit $250, now costs $100 to close → +$150 unrealized on $750 max risk = +20%
    expect(bullPut.unrealCents).toBe(15_000);
    expect(bullPut.unrealPct).toBeCloseTo(15_000 / 75_000, 4);

    const cal = groups.find((g) => g.underlying === "AAPL")!;
    expect(cal.strategy).toBe("Calendar Spread");
    expect(cal.multiExpiry).toBe(true);
  });

  it("never groups legs across different accounts and respects existing open multi-leg Trades", () => {
    const metrics: HoldingMetrics[] = [
      makeMetric({ accountId: "a1", symbol: "TSLA  261218C00300000", qty: 1, avgCostCents: 500, priceCents: 400 }),
      makeMetric({ accountId: "a2", symbol: "TSLA  261218C00320000", qty: -1, avgCostCents: 200, priceCents: 150 }),
      // Explicit open trade combo on a1
      makeMetric({ accountId: "a1", symbol: "META  261218P00550000", qty: -1, avgCostCents: 300, priceCents: 250 }),
      makeMetric({ accountId: "a1", symbol: "META  261218C00650000", qty: 1, avgCostCents: 300, priceCents: 350 }),
    ];

    const openTrade: Trade = {
      id: "t-rr",
      accountId: "a1",
      symbol: "META",
      market: "OPTION",
      side: "LONG",
      strategy: "Risk Reversal",
      tags: [],
      executions: [],
      legs: [
        { symbol: "META  261218P00550000", side: "SHORT", executions: [] },
        { symbol: "META  261218C00650000", side: "LONG", executions: [] },
      ],
    };

    const rows = groupOptionHoldings(metrics, [openTrade]);
    const tslaRows = rows.filter(
      (r) => r.kind === "single" && r.metrics.holding.symbol.startsWith("TSLA"),
    );
    expect(tslaRows).toHaveLength(2); // never merged across a1 and a2

    const metaGroup = rows.find((r) => r.kind === "option-group" && r.underlying === "META");
    expect(metaGroup?.kind).toBe("option-group");
    if (metaGroup?.kind === "option-group") {
      expect(metaGroup.strategy).toBe("Risk Reversal");
      expect(metaGroup.badge).toBe("REVERSAL");
    }
  });
});
