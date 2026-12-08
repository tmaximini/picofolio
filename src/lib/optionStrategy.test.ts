import { describe, expect, it } from "vitest";
import { parseFlexXml } from "./ibkr/flexParser";
import { closeExpiredOptions } from "./optionExpiry";
import {
  classifyOptionStrategy,
  formatStrategyBadge,
  formatStrategySummary,
  groupOptionStrategies,
  isMultiLeg,
} from "./optionStrategy";
import { computePerformance } from "./performance";
import { deriveTotals, tradeQty } from "./tradeMath";
import type { Trade } from "./trades";

function wrapFlex(tradesXml: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<FlexQueryResponse>
  <FlexStatements>
    <FlexStatement accountId="U123456" fromDate="20260101" toDate="20261208">
      <Trades>
        ${tradesXml}
      </Trades>
    </FlexStatement>
  </FlexStatements>
</FlexQueryResponse>`;
}

describe("multi-leg option strategies", () => {
  it("groups a BABA bull call debit spread expiring worthless into a single 100% loss", () => {
    const xml = wrapFlex(`
      <Trade accountId="U123456" tradeID="1001" ibOrderID="9001" assetCategory="OPT" symbol="BABA  261127C00110000" buySell="BUY" quantity="4" tradePrice="4.20" ibCommission="-2.80" dateTime="20261102;143012" openCloseIndicator="O" currency="USD" />
      <Trade accountId="U123456" tradeID="1002" ibOrderID="9001" assetCategory="OPT" symbol="BABA  261127C00115000" buySell="SELL" quantity="-4" tradePrice="1.35" ibCommission="-2.80" dateTime="20261102;143012" openCloseIndicator="O" currency="USD" />
      <Trade accountId="U123456" tradeID="1003" ibOrderID="" assetCategory="OPT" symbol="BABA  261127C00110000" buySell="SELL" quantity="-4" tradePrice="0" ibCommission="0" dateTime="20261127;202000" openCloseIndicator="C" code="Ep" transactionType="BookTrade" currency="USD" />
      <Trade accountId="U123456" tradeID="1004" ibOrderID="" assetCategory="OPT" symbol="BABA  261127C00115000" buySell="BUY" quantity="4" tradePrice="0" ibCommission="0" dateTime="20261127;202000" openCloseIndicator="C" code="Ep" transactionType="BookTrade" currency="USD" />
    `);

    const parsed = parseFlexXml(xml);
    expect(parsed.trades).toHaveLength(1);

    const spread = parsed.trades[0]!;
    expect(isMultiLeg(spread)).toBe(true);
    expect(spread.symbol).toBe("BABA");
    expect(spread.strategy).toBe("Bull Call Spread");
    expect(spread.side).toBe("LONG");
    expect(spread.id).toBe("ibkr-combo-1001_1002");
    expect(tradeQty(spread)).toBe(4);
    expect(formatStrategyBadge(spread.strategy)).toBe("SPREAD");
    expect(formatStrategySummary(spread.legs!)).toBe("Nov 27, 2026 · $110/$115C");

    const tot = deriveTotals(spread);
    expect(tot.status).toBe("LOSS");
    expect(tot.isCredit).toBe(false);
    expect(tot.entryTotalCents).toBe(114_000); // ($4.20 - $1.35) * 4 * 100
    expect(tot.exitTotalCents).toBe(0);
    expect(tot.avgEntryCents).toBe(285);
    expect(tot.avgExitCents).toBe(0);
    expect(tot.feeCents).toBe(560);
    expect(tot.returnCents).toBe(-114_560);
    expect(tot.returnPct).toBeCloseTo(-114_560 / 114_000, 4);

    // Performance counts this as 1 loss, 0 wins (no phantom +99.48% short leg win).
    const perf = computePerformance(parsed.trades);
    expect(perf.summary.trades).toBe(1);
    expect(perf.summary.wins).toBe(0);
    expect(perf.summary.losses).toBe(1);
    expect(perf.summary.netCents).toBe(-114_560);
  });

  it("computes defined max risk and return % for bull put credit spreads", () => {
    // Sell 4 $115P @ $3.00, Buy 4 $110P @ $1.20 → $1.80 credit ($720), $5 width ($2,000), max risk = $1,280.
    const xmlWin = wrapFlex(`
      <Trade accountId="U123456" tradeID="2001" ibOrderID="9100" assetCategory="OPT" symbol="BABA  261127P00115000" buySell="SELL" quantity="-4" tradePrice="3.00" ibCommission="-2.80" dateTime="20261102;143000" openCloseIndicator="O" currency="USD" />
      <Trade accountId="U123456" tradeID="2002" ibOrderID="9100" assetCategory="OPT" symbol="BABA  261127P00110000" buySell="BUY" quantity="4" tradePrice="1.20" ibCommission="-2.80" dateTime="20261102;143000" openCloseIndicator="O" currency="USD" />
      <Trade accountId="U123456" tradeID="2003" ibOrderID="" assetCategory="OPT" symbol="BABA  261127P00115000" buySell="BUY" quantity="4" tradePrice="0" ibCommission="0" dateTime="20261127;202000" openCloseIndicator="C" code="Ep" transactionType="BookTrade" currency="USD" />
      <Trade accountId="U123456" tradeID="2004" ibOrderID="" assetCategory="OPT" symbol="BABA  261127P00110000" buySell="SELL" quantity="-4" tradePrice="0" ibCommission="0" dateTime="20261127;202000" openCloseIndicator="C" code="Ep" transactionType="BookTrade" currency="USD" />
    `);
    const winTrade = parseFlexXml(xmlWin).trades[0]!;
    expect(winTrade.strategy).toBe("Bull Put Spread");
    expect(winTrade.side).toBe("SHORT");
    const winTot = deriveTotals(winTrade);
    expect(winTot.status).toBe("WIN");
    expect(winTot.isCredit).toBe(true);
    expect(winTot.entryTotalCents).toBe(72_000);
    expect(winTot.riskBasisCents).toBe(128_000);
    expect(winTot.returnCents).toBe(71_440);
    expect(winTot.returnPct).toBeCloseTo(71_440 / 128_000, 4);

    // Closed at full max loss ($5.00 debit to close) → ~-100% of risk.
    const xmlLoss = wrapFlex(`
      <Trade accountId="U123456" tradeID="2011" ibOrderID="9101" assetCategory="OPT" symbol="BABA  261127P00115000" buySell="SELL" quantity="-4" tradePrice="3.00" ibCommission="-2.80" dateTime="20261102;143000" openCloseIndicator="O" currency="USD" />
      <Trade accountId="U123456" tradeID="2012" ibOrderID="9101" assetCategory="OPT" symbol="BABA  261127P00110000" buySell="BUY" quantity="4" tradePrice="1.20" ibCommission="-2.80" dateTime="20261102;143000" openCloseIndicator="O" currency="USD" />
      <Trade accountId="U123456" tradeID="2013" ibOrderID="9102" assetCategory="OPT" symbol="BABA  261127P00115000" buySell="BUY" quantity="4" tradePrice="10.00" ibCommission="-2.80" dateTime="20261120;150000" openCloseIndicator="C" currency="USD" />
      <Trade accountId="U123456" tradeID="2014" ibOrderID="9102" assetCategory="OPT" symbol="BABA  261127P00110000" buySell="SELL" quantity="-4" tradePrice="5.00" ibCommission="-2.80" dateTime="20261120;150000" openCloseIndicator="C" currency="USD" />
    `);
    const lossTot = deriveTotals(parseFlexXml(xmlLoss).trades[0]!);
    expect(lossTot.status).toBe("LOSS");
    expect(lossTot.returnCents).toBe(-129_120); // -128_000 - 1_120 fees
    expect(lossTot.returnPct).toBeCloseTo(-129_120 / 128_000, 4);
  });

  it("keeps a partially legged-out spread OPEN until every leg is flat", () => {
    const xml = wrapFlex(`
      <Trade accountId="U123456" tradeID="3001" ibOrderID="9200" assetCategory="OPT" symbol="NVDA  261218C00140000" buySell="BUY" quantity="2" tradePrice="6.00" ibCommission="-1.50" dateTime="20261110;150000" openCloseIndicator="O" currency="USD" />
      <Trade accountId="U123456" tradeID="3002" ibOrderID="9200" assetCategory="OPT" symbol="NVDA  261218C00150000" buySell="SELL" quantity="-2" tradePrice="2.50" ibCommission="-1.50" dateTime="20261110;150000" openCloseIndicator="O" currency="USD" />
      <Trade accountId="U123456" tradeID="3003" ibOrderID="9201" assetCategory="OPT" symbol="NVDA  261218C00150000" buySell="BUY" quantity="2" tradePrice="0.50" ibCommission="-1.50" dateTime="20261115;150000" openCloseIndicator="C" currency="USD" />
    `);
    const parsed = parseFlexXml(xml);
    expect(parsed.trades).toHaveLength(1);
    const tot = deriveTotals(parsed.trades[0]!);
    expect(tot.status).toBe("OPEN");
    expect(tot.positionQty).toBe(2);
    expect(tot.returnCents).toBe(0);
    expect(tot.returnPct).toBeNull();
  });

  it("classifies iron condor, straddle, strangle, butterfly, and calendar spreads", () => {
    const mkLeg = (symbol: string, side: "LONG" | "SHORT", qty = 1) => ({
      symbol,
      side,
      executions: [
        {
          id: `e-${symbol}`,
          action: side === "LONG" ? ("BUY" as const) : ("SELL" as const),
          at: "2026-11-01T15:00:00.000Z",
          qty,
          priceCents: 100,
          feeCents: 0,
        },
      ],
    });

    expect(
      classifyOptionStrategy([
        mkLeg("SPY   261218P00540000", "LONG"),
        mkLeg("SPY   261218P00550000", "SHORT"),
        mkLeg("SPY   261218C00600000", "SHORT"),
        mkLeg("SPY   261218C00610000", "LONG"),
      ]),
    ).toBe("Iron Condor");

    expect(
      classifyOptionStrategy([
        mkLeg("AAPL  261218C00230000", "LONG"),
        mkLeg("AAPL  261218P00230000", "LONG"),
      ]),
    ).toBe("Straddle");

    expect(
      classifyOptionStrategy([
        mkLeg("AAPL  261218P00220000", "SHORT"),
        mkLeg("AAPL  261218C00240000", "SHORT"),
      ]),
    ).toBe("Strangle");

    expect(
      classifyOptionStrategy([
        mkLeg("QQQ   261218C00500000", "LONG", 1),
        mkLeg("QQQ   261218C00510000", "SHORT", 2),
        mkLeg("QQQ   261218C00520000", "LONG", 1),
      ]),
    ).toBe("Butterfly");

    expect(
      classifyOptionStrategy([
        mkLeg("MSFT  261120C00450000", "SHORT"),
        mkLeg("MSFT  261218C00450000", "LONG"),
      ]),
    ).toBe("Calendar Spread");
  });

  it("does not merge independent same-side calls bought separately without a shared order ID", () => {
    const xml = wrapFlex(`
      <Trade accountId="U123456" tradeID="4001" ibOrderID="9301" assetCategory="OPT" symbol="QQQ   261218C00500000" buySell="BUY" quantity="2" tradePrice="5.00" ibCommission="-1.50" dateTime="20261110;150000" openCloseIndicator="O" currency="USD" />
      <Trade accountId="U123456" tradeID="4002" ibOrderID="9302" assetCategory="OPT" symbol="QQQ   261218C00510000" buySell="BUY" quantity="2" tradePrice="2.00" ibCommission="-1.50" dateTime="20261110;150015" openCloseIndicator="O" currency="USD" />
    `);
    const parsed = parseFlexXml(xml);
    expect(parsed.trades).toHaveLength(2);
    expect(parsed.trades.every((t) => !isMultiLeg(t))).toBe(true);
  });

  it("skips orphan $0 option expiry rows even when openCloseIndicator is blank", () => {
    const xml = wrapFlex(`
      <Trade accountId="U123456" tradeID="5001" ibOrderID="" assetCategory="OPT" symbol="BABA  260116C00115000" buySell="BUY" quantity="4" tradePrice="0" ibCommission="0" dateTime="20260116;202000" openCloseIndicator="" code="Ep" transactionType="BookTrade" currency="USD" />
    `);
    const parsed = parseFlexXml(xml);
    expect(parsed.trades).toHaveLength(0);
    expect(parsed.warnings.some((w) => w.includes("Skipped 1 closing fill"))).toBe(true);
  });

  it("produces the same combo ID when migrating stored single-leg trades as at Flex parse time", () => {
    const leg1: Trade = {
      id: "ibkr-trade-1001",
      accountId: "acct-1",
      symbol: "BABA  261127C00110000",
      market: "OPTION",
      side: "LONG",
      executions: [
        { id: "ibkr-1001", action: "BUY", at: "2026-11-02T14:30:12.000Z", qty: 4, priceCents: 420, feeCents: 280 },
        { id: "ibkr-1003", action: "SELL", at: "2026-11-27T20:20:00.000Z", qty: 4, priceCents: 0, feeCents: 0 },
      ],
      tags: ["earnings"],
      source: "ibkr",
      currency: "USD",
    };
    const leg2: Trade = {
      id: "ibkr-trade-1002",
      accountId: "acct-1",
      symbol: "BABA  261127C00115000",
      market: "OPTION",
      side: "SHORT",
      executions: [
        { id: "ibkr-1002", action: "SELL", at: "2026-11-02T14:30:12.000Z", qty: 4, priceCents: 135, feeCents: 280 },
        { id: "ibkr-1004", action: "BUY", at: "2026-11-27T20:20:00.000Z", qty: 4, priceCents: 0, feeCents: 0 },
      ],
      tags: [],
      source: "ibkr",
      currency: "USD",
    };

    const { trades, mergedIds } = groupOptionStrategies([leg1, leg2]);
    expect(trades).toHaveLength(1);
    expect(trades[0]!.id).toBe("ibkr-combo-1001_1002");
    expect(trades[0]!.tags).toEqual(["earnings"]);
    expect(mergedIds.get("ibkr-trade-1001")).toBe("ibkr-combo-1001_1002");
    expect(mergedIds.get("ibkr-trade-1002")).toBe("ibkr-combo-1001_1002");
  });

  it("closeExpiredOptions closes expired legs inside a multi-leg spread", () => {
    const openSpread: Trade = {
      id: "ibkr-combo-6001_6002",
      accountId: "acct-1",
      symbol: "BABA",
      market: "OPTION",
      side: "LONG",
      strategy: "Bull Call Spread",
      legs: [
        {
          symbol: "BABA  250117C00110000",
          side: "LONG",
          executions: [
            { id: "ibkr-6001", action: "BUY", at: "2024-12-10T15:00:00.000Z", qty: 2, priceCents: 400, feeCents: 140 },
          ],
        },
        {
          symbol: "BABA  250117C00115000",
          side: "SHORT",
          executions: [
            { id: "ibkr-6002", action: "SELL", at: "2024-12-10T15:00:00.000Z", qty: 2, priceCents: 150, feeCents: 140 },
          ],
        },
      ],
      executions: [
        { id: "ibkr-6001", action: "BUY", at: "2024-12-10T15:00:00.000Z", qty: 2, priceCents: 400, feeCents: 140 },
        { id: "ibkr-6002", action: "SELL", at: "2024-12-10T15:00:00.000Z", qty: 2, priceCents: 150, feeCents: 140 },
      ],
      tags: [],
      source: "ibkr",
      currency: "USD",
    };

    const res = closeExpiredOptions([openSpread], {
      accountId: "acct-1",
      windowStart: "2025-06-01",
    });
    expect(res.closed).toBe(1);
    const tot = deriveTotals(res.trades[0]!);
    expect(tot.status).toBe("LOSS");
    expect(tot.returnCents).toBe(-50_280); // -($4.00 - $1.50)*2*100 - $2.80 fees
  });
});
