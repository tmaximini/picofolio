import { beforeEach, describe, expect, it } from "vitest";
import { STORE_STORAGE_KEY, rehydrateStoreFromStorage, useStore } from "./index";
import {
  accountValueCentsOf,
  filterTradesSinceTrackFrom,
  holdingBasisCents,
  holdingValueCents,
  resolveEffectiveTrackFrom,
  resolveTrackFromMap,
} from "./selectors";
import { deriveTotals } from "@/lib/tradeMath";
import { computePctSeries } from "@/lib/perf";
import { computePerformance } from "@/lib/performance";
import { parseOccSymbol, contractMultiplier } from "@/lib/optionSymbol";
import type { Trade } from "@/lib/trades";

describe("store & financial integrity", () => {
  beforeEach(() => {
    useStore.getState().clearAllData();
  });

  it("importIbkrXml scoped to targetAccountId never deletes holdings from other accounts and clears holdings when flat", () => {
    const a1 = useStore.getState().addAccount({ name: "Long-Term", source: "ibkr" });
    const a2 = useStore.getState().addAccount({ name: "Trading", source: "ibkr" });
    useStore.setState({
      holdings: [
        { symbol: "AAPL", name: "AAPL", accountId: a1, qty: 50, avgCostCents: 15000, source: "ibkr" },
        { symbol: "MSFT", name: "MSFT", accountId: a2, qty: 10, avgCostCents: 30000, source: "ibkr" },
      ],
    });

    // Import into a2 with AAPL — a1's AAPL must survive, while a2's sold MSFT must be cleared.
    const xml1 = `<FlexQueryResponse><FlexStatements><FlexStatement accountId="U2">
      <OpenPositions>
        <OpenPosition accountId="U2" symbol="AAPL" assetCategory="STK" currency="USD" listingExchange="NASDAQ" position="5" costBasisPrice="200" markPrice="210" />
      </OpenPositions>
      <CashReport><CashReportCurrency accountId="U2" currency="BASE_SUMMARY" endingCash="1000" /></CashReport>
    </FlexStatement></FlexStatements></FlexQueryResponse>`;
    useStore.getState().importIbkrXml(xml1, a2);
    const h1 = useStore.getState().holdings;
    expect(h1.find((h) => h.accountId === a1 && h.symbol === "AAPL")?.qty).toBe(50);
    expect(h1.find((h) => h.accountId === a2 && h.symbol === "AAPL")?.qty).toBe(5);
    expect(h1.find((h) => h.accountId === a2 && h.symbol === "MSFT")).toBeUndefined();
    expect(useStore.getState().accounts.find((a) => a.id === a2)?.cashCents).toBe(100000);

    // Go 100% cash (empty <OpenPositions/>) and $0 cash — old a2 holdings must clear and cash updates to 0.
    const xmlFlat = `<FlexQueryResponse><FlexStatements><FlexStatement accountId="U2">
      <OpenPositions />
      <CashReport><CashReportCurrency accountId="U2" currency="BASE_SUMMARY" endingCash="0" /></CashReport>
    </FlexStatement></FlexStatements></FlexQueryResponse>`;
    useStore.getState().importIbkrXml(xmlFlat, a2);
    expect(useStore.getState().holdings.filter((h) => h.accountId === a2)).toEqual([]);
    expect(useStore.getState().accounts.find((a) => a.id === a2)?.cashCents).toBe(0);
    // a1 still untouched
    expect(useStore.getState().holdings.find((h) => h.accountId === a1 && h.symbol === "AAPL")?.qty).toBe(50);
  });

  it("removeAccount cascades reviews, deletedTradeIds, and unreferenced IBKR credentials", () => {
    const connId = useStore.getState().addIbkrConnection("Paper");
    useStore.getState().updateIbkrConnection(connId, { token: "secret-tok", queryId: "999" });
    const accId = useStore.getState().addAccount({ name: "Paper", flexConnectionId: connId, source: "ibkr" });
    useStore.setState({
      trades: [
        {
          id: "t-1",
          accountId: accId,
          symbol: "AAPL",
          market: "STOCK",
          side: "LONG",
          tags: [],
          source: "ibkr",
          executions: [],
        },
      ],
      reviews: { "t-1": { labelIds: ["l1"], note: "private note" }, "t-other": { labelIds: [], note: "keep" } },
      deletedTradeIds: ["t-1", "t-other"],
    });
    useStore.getState().removeAccount(accId);
    expect(useStore.getState().ibkrConnections).toEqual([]);
    expect(useStore.getState().reviews["t-1"]).toBeUndefined();
    expect(useStore.getState().reviews["t-other"]).toBeDefined();
    expect(useStore.getState().deletedTradeIds).toEqual(["t-other"]);
  });

  it("deriveTotals avoids per-unit rounding drift, keeps fractional cents integer, and handles empty executions", () => {
    // 300 @ $10.00 + 300 @ $10.01 = exact $6,003.00 entry; sold 600 @ $10.01 = $6,006.00 → exact +$3.00 (+300 cents)
    const scaled: Trade = {
      id: "t1",
      accountId: "a",
      symbol: "XYZ",
      market: "STOCK",
      side: "LONG",
      tags: [],
      executions: [
        { id: "e1", action: "BUY", at: "2026-01-01T10:00:00Z", qty: 300, priceCents: 1000, feeCents: 0 },
        { id: "e2", action: "BUY", at: "2026-01-01T10:01:00Z", qty: 300, priceCents: 1001, feeCents: 0 },
        { id: "e3", action: "SELL", at: "2026-01-01T11:00:00Z", qty: 600, priceCents: 1001, feeCents: 0 },
      ],
    };
    const tot = deriveTotals(scaled);
    expect(tot.returnCents).toBe(300);

    const fractional: Trade = {
      ...scaled,
      id: "t2",
      executions: [
        { id: "f1", action: "BUY", at: "2026-01-01T10:00:00Z", qty: 0.333, priceCents: 1001, feeCents: 0 },
        { id: "f2", action: "SELL", at: "2026-01-01T11:00:00Z", qty: 0.333, priceCents: 1201, feeCents: 0 },
      ],
    };
    const fTot = deriveTotals(fractional);
    expect(Number.isInteger(fTot.entryTotalCents)).toBe(true);
    expect(Number.isInteger(fTot.exitTotalCents)).toBe(true);
    expect(Number.isInteger(fTot.returnCents)).toBe(true);

    const empty: Trade = { ...scaled, id: "t3", executions: [] };
    expect(deriveTotals(empty).status).toBe("OPEN");
    expect(() => computePerformance([empty])).not.toThrow();
  });

  it("computePctSeries anchors YTD on Dec 31 so Jan 2 return matches periodReturns", () => {
    const series = [
      { time: "2025-12-31", valueCents: 10000 },
      { time: "2026-01-02", valueCents: 10500 },
      { time: "2026-01-30", valueCents: 11000 },
    ];
    const ytd = computePctSeries(series, "YTD");
    expect(ytd[0]).toEqual({ time: "2026-01-01", value: 0, valueCents: 10000 });
    expect(ytd[1]!.time).toBe("2026-01-02");
    expect(ytd[1]!.value).toBeCloseTo(5);
    expect(ytd.at(-1)!.value).toBeCloseTo(10);
  });

  it("parses compact OSI option symbols without spaces for ×100 contract multiplier", () => {
    expect(parseOccSymbol("MSFT260529C00465000")).toEqual({
      underlying: "MSFT",
      expiry: "2026-05-29",
      type: "CALL",
      strikeCents: 46500,
    });
    expect(contractMultiplier("MSFT260529C00465000")).toBe(100);
    expect(parseOccSymbol("025560.KS")).toBeNull();
  });

  it("scales futures P&L, R-multiple, and holdings notional by multiplier without inflating account equity", () => {
    expect(contractMultiplier("ESZ6", 50)).toBe(50);
    expect(contractMultiplier("ESZ6")).toBe(1);

    const futTrade: Trade = {
      id: "t-fut",
      accountId: "a1",
      symbol: "ESZ6",
      market: "FUTURE",
      side: "LONG",
      multiplier: 50,
      stopCents: 589500, // 5 pts risk × 2 × 50 = $500
      tags: [],
      executions: [
        { id: "e1", action: "BUY", at: "2026-09-10T14:00:00Z", qty: 2, priceCents: 590000, feeCents: 225 },
        { id: "e2", action: "SELL", at: "2026-09-10T15:30:00Z", qty: 2, priceCents: 591000, feeCents: 225 },
      ],
    };
    const tot = deriveTotals(futTrade);
    expect(tot.entryTotalCents).toBe(59_000_000); // $590,000 notional
    expect(tot.returnCents).toBe(99_550); // +$995.50
    expect(tot.rMultiple).toBeCloseTo(995.5 / 500, 4);

    // Import an open futures position alongside $50k cash: notional is $300,500
    // (+$500 unrealized), while account equity stays at $50,000 cash (variation
    // margin is settled into cash on IBKR).
    const acctId = useStore.getState().addAccount({ name: "Futures", source: "ibkr" });
    const xml = `<FlexQueryResponse><FlexStatements><FlexStatement accountId="U1">
      <OpenPositions>
        <OpenPosition accountId="U1" symbol="ESZ6" assetCategory="FUT" currency="USD" listingExchange="CME"
          position="1" costBasisPrice="6000" markPrice="6010" multiplier="50" />
      </OpenPositions>
      <CashReport>
        <CashReportCurrency accountId="U1" currency="BASE_SUMMARY" endingCash="50000" />
      </CashReport>
    </FlexStatement></FlexStatements></FlexQueryResponse>`;
    useStore.getState().importIbkrXml(xml, acctId);

    const state = useStore.getState();
    const acct = state.accounts.find((a) => a.id === acctId)!;
    const rows = state.holdings.filter((h) => h.accountId === acctId);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.market).toBe("FUTURE");
    expect(rows[0]!.multiplier).toBe(50);

    const notional = holdingValueCents(rows[0]!, state.prices, state.optionPrices);
    const basis = holdingBasisCents(rows[0]!);
    expect(notional).toBe(30_050_000); // $300,500 notional
    expect(notional! - basis).toBe(50_000); // +$500 unrealized P&L
    expect(accountValueCentsOf(acct, rows, state.prices, state.optionPrices)).toBe(5_000_000); // $50,000 cash equity
  });

  it("resolveEffectiveTrackFrom auto-detects resets only on DU paper accounts and respects manual trackFrom overrides", () => {
    const paperConnId = useStore.getState().addIbkrConnection("Paper");
    const liveConnId = useStore.getState().addIbkrConnection("Live");
    useStore.setState((s) => ({
      ibkrConnections: s.ibkrConnections.map((c) =>
        c.id === paperConnId
          ? {
              ...c,
              lastSummary: { added: 0, skipped: 0, warnings: [], accountIds: ["DU1234567"] },
            }
          : {
              ...c,
              lastSummary: { added: 0, skipped: 0, warnings: [], accountIds: ["U9876543"] },
            },
      ),
    }));

    const paperId = useStore.getState().addAccount({
      name: "Paper IBKR",
      flexConnectionId: paperConnId,
      source: "ibkr",
    });
    const liveId = useStore.getState().addAccount({
      name: "Live IBKR",
      flexConnectionId: liveConnId,
      source: "ibkr",
    });

    const nav = [
      { time: "2026-05-01", valueCents: 100_000_000 },
      { time: "2026-10-27", valueCents: 10_000_000 },
      { time: "2026-12-09", valueCents: 11_336_424 },
    ];

    const state = useStore.getState();
    const paperAcct = state.accounts.find((a) => a.id === paperId)!;
    const liveAcct = state.accounts.find((a) => a.id === liveId)!;

    // Paper account auto-detects the 1M → 100k reset.
    expect(resolveEffectiveTrackFrom(paperAcct, nav, [], state.ibkrConnections)).toEqual({
      date: "2026-10-27",
      source: "auto-reset",
    });

    // Live account NEVER auto-trims a large drawdown.
    expect(resolveEffectiveTrackFrom(liveAcct, nav, [], state.ibkrConnections)).toBeNull();

    // Explicit manual trackFrom wins on both paper (even earlier than reset) and live accounts.
    useStore.getState().updateAccount(paperId, { trackFrom: "2026-05-01" });
    useStore.getState().updateAccount(liveId, { trackFrom: "2026-11-01" });
    const updated = useStore.getState();
    expect(
      resolveEffectiveTrackFrom(
        updated.accounts.find((a) => a.id === paperId)!,
        nav,
        [],
        updated.ibkrConnections,
      ),
    ).toEqual({ date: "2026-05-01", source: "manual" });
    expect(
      resolveEffectiveTrackFrom(
        updated.accounts.find((a) => a.id === liveId)!,
        nav,
        [],
        updated.ibkrConnections,
      ),
    ).toEqual({ date: "2026-11-01", source: "manual" });

    // Clearing trackFrom restores auto-detection for paper and null for live.
    useStore.getState().updateAccount(paperId, { trackFrom: undefined });
    const cleared = useStore.getState();
    expect(
      resolveEffectiveTrackFrom(
        cleared.accounts.find((a) => a.id === paperId)!,
        nav,
        [],
        cleared.ibkrConnections,
      ),
    ).toEqual({ date: "2026-10-27", source: "auto-reset" });

    // Trade Review filtering: ignores trades closed before each account's effective start date,
    // while preserving trades from other accounts that have no start date.
    const map = resolveTrackFromMap(
      cleared.accounts,
      { [paperId]: nav, [liveId]: nav },
      {},
      cleared.ibkrConnections,
    );
    const makeClosed = (id: string, accountId: string, closedAt: string): Trade => ({
      id,
      accountId,
      symbol: "INTC",
      market: "STOCK",
      side: "LONG",
      tags: [],
      executions: [
        { id: `${id}-o`, action: "BUY", at: "2026-06-01T14:00:00Z", qty: 10, priceCents: 2000, feeCents: 0 },
        { id: `${id}-c`, action: "SELL", at: closedAt, qty: 10, priceCents: 2200, feeCents: 0 },
      ],
    });
    const allTrades = [
      makeClosed("pre-reset-paper", paperId, "2026-10-26T15:00:00Z"),
      makeClosed("on-reset-paper", paperId, "2026-10-27T15:00:00Z"),
      makeClosed("post-reset-paper", paperId, "2026-12-08T15:00:00Z"),
      makeClosed("pre-manual-live", liveId, "2026-10-31T15:00:00Z"),
      makeClosed("post-manual-live", liveId, "2026-11-01T15:00:00Z"),
    ];
    expect(filterTradesSinceTrackFrom(allTrades, map).map((t) => t.id)).toEqual([
      "on-reset-paper",
      "post-reset-paper",
      "post-manual-live",
    ]);
  });

  it("rehydrates cross-tab edits from localStorage so another tab never clobbers tokens or trackFrom", async () => {
    const connId = useStore.getState().addIbkrConnection("Paper");
    useStore.getState().updateIbkrConnection(connId, { token: "old-token", queryId: "111" });
    const acctId = useStore.getState().addAccount({
      name: "Paper",
      flexConnectionId: connId,
      source: "ibkr",
    });

    // Simulate Tab B updating the Flex token, Query ID, and account trackFrom in localStorage.
    const raw = localStorage.getItem(STORE_STORAGE_KEY)!;
    const persisted = JSON.parse(raw) as {
      state: {
        ibkrConnections: { id: string; token: string; queryId: string }[];
        accounts: { id: string; trackFrom?: string }[];
      };
      version: number;
    };
    persisted.state.ibkrConnections = persisted.state.ibkrConnections.map((c) =>
      c.id === connId ? { ...c, token: "new-token-from-tab-b", queryId: "222" } : c,
    );
    persisted.state.accounts = persisted.state.accounts.map((a) =>
      a.id === acctId ? { ...a, trackFrom: "2026-11-01" } : a,
    );
    const updatedRaw = JSON.stringify(persisted);
    localStorage.setItem(STORE_STORAGE_KEY, updatedRaw);

    // Trigger cross-tab rehydration (same path as the window `storage` listener & visibilitychange).
    await rehydrateStoreFromStorage();

    expect(useStore.getState().ibkrConnections.find((c) => c.id === connId)).toMatchObject({
      token: "new-token-from-tab-b",
      queryId: "222",
    });
    expect(useStore.getState().accounts.find((a) => a.id === acctId)?.trackFrom).toBe("2026-11-01");

    // Subsequent writes in Tab A preserve Tab B's token & trackFrom in localStorage.
    useStore.getState().setSelectedAccount(acctId);
    const afterWrite = JSON.parse(localStorage.getItem(STORE_STORAGE_KEY)!) as typeof persisted;
    expect(afterWrite.state.ibkrConnections.find((c) => c.id === connId)?.token).toBe(
      "new-token-from-tab-b",
    );
    expect(afterWrite.state.accounts.find((a) => a.id === acctId)?.trackFrom).toBe("2026-11-01");
  });
});
