import { describe, expect, it } from "vitest";
import { deriveTotals } from "../tradeMath";
import { parseFlexXml } from "./flexParser";

/** Synthetic Flex statement: a GBP LSE round trip, a KRW KSE position, a
 *  plain US position, EUR base from AccountInformation, BASE_SUMMARY cash. */
const XML = `<?xml version="1.0" encoding="UTF-8"?>
<FlexQueryResponse queryName="test" type="AF">
  <FlexStatements count="1">
    <FlexStatement accountId="U1234567" fromDate="20260601" toDate="20260710">
      <AccountInformation accountId="U1234567" currency="EUR" name="Test" />
      <Trades>
        <Trade tradeID="1001" ibOrderID="501" accountId="U1234567"
          symbol="DRAM" assetCategory="STK" currency="GBP" listingExchange="LSE"
          buySell="BUY" quantity="350" tradePrice="7.70" ibCommission="-3.50"
          dateTime="20260630;093500" openCloseIndicator="O" />
        <Trade tradeID="1002" ibOrderID="502" accountId="U1234567"
          symbol="AAPL" assetCategory="STK" currency="USD" listingExchange="NASDAQ"
          buySell="BUY" quantity="10" tradePrice="210.00" ibCommission="-1.00"
          dateTime="20260701;103000" openCloseIndicator="O" />
        <Trade tradeID="1003" ibOrderID="503" accountId="U1234567"
          symbol="XYZ" assetCategory="STK" currency="USD" listingExchange="WEIRDX"
          buySell="BUY" quantity="5" tradePrice="10.00" ibCommission="-1.00"
          dateTime="20260702;103000" openCloseIndicator="O" />
      </Trades>
      <OpenPositions>
        <OpenPosition accountId="U1234567" symbol="025560" assetCategory="STK"
          currency="KRW" listingExchange="KSE" position="500"
          costBasisPrice="8008" markPrice="42200" />
        <OpenPosition accountId="U1234567" symbol="DRAM" assetCategory="STK"
          currency="GBP" listingExchange="LSE" position="350"
          costBasisPrice="7.70" markPrice="6.44" />
      </OpenPositions>
      <CashReport>
        <CashReportCurrency accountId="U1234567" currency="BASE_SUMMARY" endingCash="12345.67" />
        <CashReportCurrency accountId="U1234567" currency="EUR" endingCash="10000.00" />
        <CashReportCurrency accountId="U1234567" currency="KRW" endingCash="500000" />
      </CashReport>
    </FlexStatement>
  </FlexStatements>
</FlexQueryResponse>`;

describe("parseFlexXml currency support", () => {
  const result = parseFlexXml(XML);

  it("maps STK symbols to their Yahoo form via listingExchange", () => {
    const symbols = result.positions.map((p) => p.symbol);
    expect(symbols).toContain("025560.KS");
    expect(symbols).toContain("DRAM.L");
    const tradeSymbols = result.trades.map((t) => t.symbol);
    expect(tradeSymbols).toContain("DRAM.L");
    expect(tradeSymbols).toContain("AAPL"); // US stays bare
  });

  it("keeps unknown-exchange symbols bare and warns once", () => {
    expect(result.trades.map((t) => t.symbol)).toContain("XYZ");
    expect(
      result.warnings.filter((w) => w.includes("WEIRDX")).length,
    ).toBe(1);
  });

  it("stamps currency on positions and trades", () => {
    const krw = result.positions.find((p) => p.symbol === "025560.KS");
    expect(krw?.currency).toBe("KRW");
    // KRW prices in "cents" of the major unit: ₩8,008 → 800800.
    expect(krw?.avgCostCents).toBe(800800);
    expect(krw?.markPriceCents).toBe(4220000);

    const dram = result.trades.find((t) => t.symbol === "DRAM.L");
    expect(dram?.currency).toBe("GBP");
    expect(dram?.executions[0]?.priceCents).toBe(770);
  });

  it("detects the account base currency from AccountInformation", () => {
    expect(result.baseCurrencyByAccount["U1234567"]).toBe("EUR");
  });

  it("still reads BASE_SUMMARY cash", () => {
    expect(result.cashCents).toBe(1234567);
  });
});

describe("parseBaseCurrencies fallbacks", () => {
  it("falls back to the NAV-in-base rows when AccountInformation is absent", () => {
    const xml = `<FlexQueryResponse><FlexStatements count="1"><FlexStatement accountId="U1">
      <EquitySummaryByReportDateInBase accountId="U1" currency="CHF" reportDate="20260701" total="1000" />
      <OpenPositions><OpenPosition accountId="U1" symbol="NESN" assetCategory="STK" currency="CHF" listingExchange="EBS" position="10" costBasisPrice="80" markPrice="82" /></OpenPositions>
    </FlexStatement></FlexStatements></FlexQueryResponse>`;
    const r = parseFlexXml(xml);
    expect(r.baseCurrencyByAccount["U1"]).toBe("CHF");
    expect(r.positions[0]?.symbol).toBe("NESN.SW");
  });

  it("uses a sole non-BASE_SUMMARY cash row as the last resort", () => {
    const xml = `<FlexQueryResponse><FlexStatements count="1"><FlexStatement accountId="U2">
      <CashReport><CashReportCurrency accountId="U2" currency="GBP" endingCash="500" /></CashReport>
      <OpenPositions><OpenPosition accountId="U2" symbol="DRAM" assetCategory="STK" currency="GBP" listingExchange="LSE" position="1" costBasisPrice="7" markPrice="7" /></OpenPositions>
    </FlexStatement></FlexStatements></FlexQueryResponse>`;
    const r = parseFlexXml(xml);
    expect(r.baseCurrencyByAccount["U2"]).toBe("GBP");
  });

  it("never remaps option symbols", () => {
    const xml = `<FlexQueryResponse><FlexStatements count="1"><FlexStatement accountId="U3">
      <OpenPositions><OpenPosition accountId="U3" symbol="MSFT  260529C00465000" assetCategory="OPT" currency="USD" listingExchange="CBOE" position="1" costBasisPrice="12.50" markPrice="13.00" /></OpenPositions>
    </FlexStatement></FlexStatements></FlexQueryResponse>`;
    const r = parseFlexXml(xml);
    expect(r.positions[0]?.symbol).toBe("MSFT  260529C00465000");
  });
});

describe("parseFlexXml cash flows", () => {
  const wrap = (inner: string) =>
    `<FlexQueryResponse><FlexStatements><FlexStatement accountId="U1">${inner}</FlexStatement></FlexStatements></FlexQueryResponse>`;

  it("reads deposits/withdrawals and internal transfers in base currency", () => {
    const xml = wrap(`
      <EquitySummaryInBase>
        <EquitySummaryByReportDateInBase accountId="U1" reportDate="20260601" total="1000" />
      </EquitySummaryInBase>
      <CashTransactions>
        <CashTransaction accountId="U1" type="Deposits/Withdrawals" amount="500" currency="USD" fxRateToBase="0.9" reportDate="20260105" transactionID="11" levelOfDetail="DETAIL" />
        <CashTransaction accountId="U1" type="Deposits/Withdrawals" amount="500" currency="USD" fxRateToBase="0.9" reportDate="20260105" levelOfDetail="SUMMARY" />
        <CashTransaction accountId="U1" type="Dividends" amount="12" currency="USD" reportDate="20260110" />
      </CashTransactions>
      <Transfers>
        <Transfer accountId="U1" type="INTERNAL" direction="OUT" assetCategory="CASH" cashTransfer="-3000" currency="EUR" fxRateToBase="1" reportDate="20260612" transactionID="22" />
        <Transfer accountId="U1" type="INTERNAL" direction="IN" assetCategory="STK" symbol="MSFT" positionAmountInBase="4200" reportDate="20260615" transactionID="23" />
      </Transfers>`);
    const r = parseFlexXml(xml);
    expect(r.hasCashFlowData).toBe(true);
    expect(r.cashFlows.map((f) => [f.time, f.valueCents])).toEqual([
      ["2026-01-05", 45000],
      ["2026-06-12", -300000],
      ["2026-06-15", 420000],
    ]);
  });

  it("reports which query sections the statement lacks", () => {
    const xml = wrap(`<Trades /><EquitySummaryInBase><EquitySummaryByReportDateInBase accountId="U1" reportDate="20260601" total="1000" /></EquitySummaryInBase><Transfers />`);
    const r = parseFlexXml(xml);
    expect(r.hasCashFlowData).toBe(true); // an empty <Transfers /> still counts: "none", not "unknown"
    expect(r.missingSections).toEqual(["Open Positions", "Cash Report", "Cash Transactions"]);
  });

  it("flags a Trades section without the Trade ID field instead of per-row warnings", () => {
    const row = `<Trade accountId="U1" symbol="AAPL" buySell="BUY" quantity="1" tradePrice="10" dateTime="20260601;100000" />`;
    const r = parseFlexXml(wrap(`<Trades>${row}${row}</Trades>`));
    expect(r.tradeFieldsMissing).toBe(true);
    expect(r.executions).toHaveLength(0);
    expect(r.warnings.some((w) => /tradeID/.test(w))).toBe(false);

    const mixed = parseFlexXml(wrap(`<Trades>${row}${row.replace("<Trade ", '<Trade tradeID="9" ')}</Trades>`));
    expect(mixed.tradeFieldsMissing).toBe(false);
    expect(mixed.executions).toHaveLength(1);
    expect(mixed.warnings).toContain("1 trade row missing tradeID — skipped");
  });
});

describe("parseFlexXml option lifecycle", () => {
  const xml = (rows: string) =>
    `<FlexQueryResponse><FlexStatements><FlexStatement accountId="U1"><Trades>${rows}</Trades></FlexStatement></FlexStatements></FlexQueryResponse>`;
  const sym = "NOW   261009P00135000";

  it("closes an option that expires worthless (IBKR books it at tradePrice 0)", () => {
    const r = parseFlexXml(
      xml(`
        <Trade tradeID="1" ibOrderID="11" accountId="U1" symbol="${sym}" assetCategory="OPT" currency="USD"
          buySell="SELL" quantity="-1" tradePrice="2.00" ibCommission="-1" dateTime="20260901;100000" openCloseIndicator="O" multiplier="100" />
        <Trade tradeID="2" ibOrderID="" accountId="U1" symbol="${sym}" assetCategory="OPT" currency="USD"
          buySell="BUY" quantity="1" tradePrice="0" ibCommission="0" dateTime="20261009;162000" openCloseIndicator="C"
          transactionType="BookTrade" notes="Ep" multiplier="100" />`),
    );
    expect(r.warnings.filter((w) => /tradePrice/.test(w))).toEqual([]);
    expect(r.trades).toHaveLength(1);
    expect(r.trades[0]!.executions).toHaveLength(2);
  });

  it("still skips a zero-price stock row", () => {
    const r = parseFlexXml(
      xml(`<Trade tradeID="3" ibOrderID="12" accountId="U1" symbol="AAPL" assetCategory="STK" currency="USD"
        buySell="BUY" quantity="10" tradePrice="0" dateTime="20260901;100000" />`),
    );
    expect(r.warnings.some((w) => /invalid tradePrice/.test(w))).toBe(true);
  });
});

describe("parseFlexXml cash-flow dedupe", () => {
  const wrap = (inner: string) =>
    `<FlexQueryResponse><FlexStatements><FlexStatement accountId="U1" fromDate="20250928" toDate="20260927">${inner}</FlexStatement></FlexStatements></FlexQueryResponse>`;

  it("counts an internal transfer once even when IBKR also lists it as a deposit", () => {
    const r = parseFlexXml(
      wrap(`
      <CashTransactions>
        <CashTransaction accountId="U1" type="Deposits/Withdrawals" amount="5000" currency="EUR" fxRateToBase="1" reportDate="20260512" transactionID="1" description="INTERNAL TRANSFER FROM U2" />
        <CashTransaction accountId="U1" type="Deposits/Withdrawals" amount="5000" currency="BASE_SUMMARY" fxRateToBase="1" reportDate="20260512" />
        <CashTransaction accountId="U1" type="Deposits/Withdrawals" amount="1000" currency="EUR" fxRateToBase="1" reportDate="20260201" transactionID="2" description="CASH RECEIPTS" />
      </CashTransactions>
      <Transfers>
        <Transfer accountId="U1" type="INTERNAL" direction="IN" assetCategory="CASH" cashTransfer="5000" currency="EUR" fxRateToBase="1" reportDate="20260513" transactionID="9" />
      </Transfers>`),
    );
    expect(r.cashFlows.map((f) => [f.time, f.valueCents, f.kind])).toEqual([
      ["2026-02-01", 100000, "deposit"],
      ["2026-05-13", 500000, "transfer"],
    ]);
    expect(r.periodFrom).toBe("2025-09-28");
  });
});


describe("parseFlexXml trade grouping", () => {
  const xml = (rows: string) =>
    `<FlexQueryResponse><FlexStatements><FlexStatement accountId="U1"><Trades>${rows}</Trades></FlexStatement></FlexStatements></FlexQueryResponse>`;
  const row = (id: string, acct: string, buySell: string, qty: number, price: number, date: string, oc: string) =>
    `<Trade tradeID="${id}" ibOrderID="o${id}" accountId="${acct}" symbol="UBER" assetCategory="STK" currency="USD"
      buySell="${buySell}" quantity="${buySell === "SELL" ? -qty : qty}" tradePrice="${price}" ibCommission="-1"
      dateTime="${date};100000" openCloseIndicator="${oc}" />`;

  it("doesn't invent a short from a sale of shares bought before the statement window", () => {
    const r = parseFlexXml(
      xml(
        row("1", "U1", "SELL", 100, 95.6, "20251002", "C") + // old shares sold
          row("2", "U1", "BUY", 100, 75, "20260629", "O"), // put assignment, new long
      ),
    );
    expect(r.trades).toHaveLength(1);
    expect(r.trades[0]).toMatchObject({ side: "LONG" });
    expect(r.warnings.some((w) => /before this statement's date range/.test(w))).toBe(true);
  });

  it("keeps two sub-accounts' fills in the same symbol apart", () => {
    const r = parseFlexXml(
      xml(row("3", "U1", "BUY", 10, 80, "20260101", "O") + row("4", "U2", "SELL", 10, 90, "20260102", "O")),
    );
    expect(r.trades.map((t) => t.side).sort()).toEqual(["LONG", "SHORT"]);
  });

  it("splits a position reversal into a closed trade and a new opposite-side trade", () => {
    const r = parseFlexXml(
      xml(
        row("10", "U1", "BUY", 100, 50, "20260101", "O") +
          row("11", "U1", "SELL", 200, 60, "20260102", "C;O") +
          row("12", "U1", "BUY", 100, 55, "20260103", "C"),
      ),
    );
    expect(r.trades).toHaveLength(2);
    expect(r.trades[0]).toMatchObject({ side: "LONG" });
    expect(r.trades[0]!.executions.map((e) => [e.action, e.qty])).toEqual([
      ["BUY", 100],
      ["SELL", 100],
    ]);
    expect(r.trades[1]).toMatchObject({ side: "SHORT" });
    expect(r.trades[1]!.executions.map((e) => [e.action, e.qty])).toEqual([
      ["SELL", 100],
      ["BUY", 100],
    ]);
  });

  it("handles multi-account cash, levelOfDetail dedup, GBX scaling, CASH skip, 1-to-1 flow dedup, and DOCTYPE rejection", () => {
    expect(() => parseFlexXml(`<!DOCTYPE foo><FlexQueryResponse/>`)).toThrow(/DOCTYPE/i);

    const multi = `<FlexQueryResponse><FlexStatements>
      <FlexStatement accountId="U1">
        <Trades>
          <Trade tradeID="1" accountId="U1" symbol="FX" assetCategory="CASH" currency="USD" buySell="BUY" quantity="1000" tradePrice="1.10" dateTime="20260101;100000" />
          <Trade tradeID="2" accountId="U1" symbol="BARC" assetCategory="STK" currency="GBX" listingExchange="LSE" buySell="BUY" quantity="100" tradePrice="250" ibCommission="50" dateTime="20260101;100000" levelOfDetail="EXECUTION" />
          <Trade tradeID="2" accountId="U1" symbol="BARC" assetCategory="STK" currency="GBX" listingExchange="LSE" buySell="BUY" quantity="100" tradePrice="250" ibCommission="50" dateTime="20260101;100000" levelOfDetail="SYMBOL_SUMMARY" />
        </Trades>
        <OpenPositions>
          <OpenPosition accountId="U1" symbol="BARC" assetCategory="STK" currency="GBX" listingExchange="LSE" position="100" costBasisPrice="250" markPrice="260" levelOfDetail="SUMMARY" />
          <OpenPosition accountId="U1" symbol="BARC" assetCategory="STK" currency="GBX" listingExchange="LSE" position="100" costBasisPrice="250" markPrice="260" levelOfDetail="LOT" />
        </OpenPositions>
        <CashReport>
          <CashReportCurrency accountId="U1" currency="BASE_SUMMARY" endingCash="5000" />
          <CashReportCurrency accountId="U2" currency="BASE_SUMMARY" endingCash="20000" />
        </CashReport>
        <CashTransactions>
          <CashTransaction accountId="U1" type="Deposits/Withdrawals" amount="5000" currency="USD" fxRateToBase="1" reportDate="20260512" transactionID="d1" />
          <CashTransaction accountId="U1" type="Deposits/Withdrawals" amount="5000" currency="USD" fxRateToBase="1" reportDate="20260513" transactionID="d2" />
        </CashTransactions>
        <Transfers>
          <Transfer accountId="U1" type="INTERNAL" direction="IN" assetCategory="CASH" cashTransfer="5000" currency="USD" fxRateToBase="1" reportDate="20260512" transactionID="t1" />
        </Transfers>
      </FlexStatement>
    </FlexStatements></FlexQueryResponse>`;
    const r = parseFlexXml(multi);
    // CASH trade skipped, SYMBOL_SUMMARY skipped, GBX normalized ÷100 to GBP, maker rebate negative fee
    expect(r.trades).toHaveLength(1);
    expect(r.trades[0]!.symbol).toBe("BARC.L");
    expect(r.trades[0]!.currency).toBe("GBP");
    expect(r.trades[0]!.executions[0]!.priceCents).toBe(250);
    expect(r.trades[0]!.executions[0]!.feeCents).toBe(-50);
    // LOT skipped when SUMMARY is present
    expect(r.positions).toHaveLength(1);
    expect(r.positions[0]!.currency).toBe("GBP");
    expect(r.positions[0]!.avgCostCents).toBe(250);
    expect(r.positions[0]!.markPriceCents).toBe(260);
    // Per-account cash preserved
    expect(r.cashByAccount["U1"]).toBe(500000);
    expect(r.cashByAccount["U2"]).toBe(2000000);
    expect(r.cashCents).toBe(2500000);
    // 1-to-1 transfer dedup: only ONE of the two $5,000 deposits is dropped
    expect(r.cashFlows).toHaveLength(2);
    expect(r.cashFlows.map((f) => f.kind).sort()).toEqual(["deposit", "transfer"]);
  });

  it("parses FUT and FOP trades/positions with contract multipliers and without exchange warnings", () => {
    const xml = `<FlexQueryResponse><FlexStatements>
      <FlexStatement accountId="U1">
        <Trades>
          <Trade tradeID="101" ibOrderID="o1" accountId="U1" symbol="ESZ6" assetCategory="FUT" currency="USD" listingExchange="CME"
            buySell="BUY" quantity="2" tradePrice="5900" ibCommission="-2.25" dateTime="20260910;140000" openCloseIndicator="O" multiplier="50" />
          <Trade tradeID="102" ibOrderID="o2" accountId="U1" symbol="ESZ6" assetCategory="FUT" currency="USD" listingExchange="CME"
            buySell="SELL" quantity="-2" tradePrice="5910" ibCommission="-2.25" dateTime="20260910;153000" openCloseIndicator="C" multiplier="50" />
          <Trade tradeID="201" ibOrderID="o3" accountId="U1" symbol="ES 260918C5900" assetCategory="FOP" currency="USD" listingExchange="CME"
            buySell="BUY" quantity="1" tradePrice="20" ibCommission="-1.50" dateTime="20260911;140000" openCloseIndicator="O" multiplier="50" />
          <Trade tradeID="202" ibOrderID="o4" accountId="U1" symbol="ES 260918C5900" assetCategory="FOP" currency="USD" listingExchange="CME"
            buySell="SELL" quantity="-1" tradePrice="28" ibCommission="-1.50" dateTime="20260911;160000" openCloseIndicator="C" multiplier="50" />
        </Trades>
        <OpenPositions>
          <OpenPosition accountId="U1" symbol="NQZ6" assetCategory="FUT" currency="USD" listingExchange="CME"
            position="1" costBasisPrice="20500" markPrice="20600" multiplier="20" />
        </OpenPositions>
      </FlexStatement>
    </FlexStatements></FlexQueryResponse>`;

    const r = parseFlexXml(xml);
    expect(r.warnings).toEqual([]);
    expect(r.trades).toHaveLength(2);

    const fut = r.trades.find((t) => t.symbol === "ESZ6")!;
    expect(fut.market).toBe("FUTURE");
    expect(fut.multiplier).toBe(50);
    // +10 pts × 2 contracts × 50 − $4.50 fees = +$995.50
    expect(deriveTotals(fut).returnCents).toBe(99550);

    const fop = r.trades.find((t) => t.symbol === "ES 260918C5900")!;
    expect(fop.market).toBe("OPTION");
    expect(fop.multiplier).toBe(50);
    // +8 pts × 1 contract × 50 − $3.00 fees = +$397.00
    expect(deriveTotals(fop).returnCents).toBe(39700);

    expect(r.positions).toHaveLength(1);
    expect(r.positions[0]).toMatchObject({
      symbol: "NQZ6",
      market: "FUTURE",
      qty: 1,
      avgCostCents: 2050000,
      markPriceCents: 2060000,
      multiplier: 20,
    });
  });
});
