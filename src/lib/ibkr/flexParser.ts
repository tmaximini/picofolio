/**
 * IBKR Flex Query XML → our Trade[] shape.
 *
 * The Flex Query "Trades" section emits one <Trade> element per execution
 * (one trade-confirmation). We parse all executions, then group them into
 * round-trip "positions" — opening executions accumulate quantity, closing
 * executions reduce it; when quantity hits zero we emit one Trade and start
 * a new bucket for any subsequent executions on the same symbol.
 *
 * Open positions (no closing exec) become OPEN Trades.
 *
 * Returns the parsed Trade[] plus any anomalies the caller may want to
 * surface (skipped rows, unknown asset categories, etc.).
 */

import type {
  ExecutionAction,
  Market,
  Side,
  Trade,
  TradeExecution,
} from "../trades";
import { MINOR_UNIT_CURRENCIES } from "../fx";
import { groupOptionStrategies } from "../optionStrategy";
import { isUnknownExchange, yahooSymbolFor } from "./exchangeMap";

export type ParsedExecution = {
  /** IBKR tradeID — globally unique per execution. Used for dedupe. */
  tradeID: string;
  /** IBKR ibOrderID — shared by all slot fills from the same order.
   *  Used to coalesce slot fills into a single execution at parse time. */
  ibOrderID: string;
  symbol: string;
  market: Market;
  /** Account id from IBKR (Uxxxxx). */
  accountId: string;
  action: ExecutionAction;
  /** ISO 8601 UTC. */
  at: string;
  qty: number;
  priceCents: number;
  /** Absolute commission/fees in cents (always positive). */
  feeCents: number;
  /** Reported by IBKR: "O" (open) or "C" (close). May be empty. */
  openClose: "O" | "C" | "";
  /** ISO 4217 currency of the trade's prices. Absent = USD. */
  currency?: string;
  /** IBKR listing exchange code (LSE, KSE, TWSE, …). */
  listingExchange?: string;
  /** Contract multiplier from IBKR (e.g. 50 for ES, 100 for equity options). */
  multiplier?: number;
};

/** A current open position from the Flex <OpenPositions> section. */
export type ParsedPosition = {
  symbol: string;
  market: Market;
  accountId: string;
  /** Signed share/contract count (negative = short). */
  qty: number;
  /** Average cost per share/contract, in cents. */
  avgCostCents: number;
  /** IBKR's last mark price per unit, in cents. Used to value instruments
   *  with no Yahoo source (options, futures). 0 if not reported. */
  markPriceCents: number;
  /** ISO 4217 currency the position's prices are denominated in. Absent = USD. */
  currency?: string;
  /** Contract multiplier from IBKR (e.g. 50 for ES, 100 for options). */
  multiplier?: number;
};

/** One day of broker-reported NAV, from the "Net Asset Value (NAV) in Base"
 *  section (<EquitySummaryInBase>). This is IBKR's official end-of-day
 *  account value — the ground truth the performance chart should follow. */
export type ParsedNavPoint = {
  /** Account id from IBKR (Uxxxxx / DUxxxxx). */
  accountId: string;
  /** YYYY-MM-DD report date. */
  time: string;
  /** Total NAV in base currency, integer cents. */
  valueCents: number;
};

/** An external cash flow into/out of an IBKR account, in base currency.
 *  Deposits/withdrawals (Cash Transactions) and transfers between accounts
 *  (Transfers — e.g. moving cash between sub-accounts). */
export type ParsedCashFlow = {
  accountId: string;
  /** YYYY-MM-DD report date (aligns with the NAV rows). */
  time: string;
  /** + money in, − money out; base-currency cents. */
  valueCents: number;
  /** Stable id for merge/dedupe across syncs. */
  id: string;
  /** Where it came from: a deposit/withdrawal, or a transfer between accounts. */
  kind: "deposit" | "transfer";
  /** IBKR's description, for the "flows used" list in Settings. */
  note?: string;
};

/** The Flex query sections Picofolio reads, keyed by their XML container. */
export const FLEX_SECTIONS = [
  { tag: "Trades", label: "Trades" },
  { tag: "OpenPositions", label: "Open Positions" },
  { tag: "CashReport", label: "Cash Report" },
  { tag: "EquitySummaryInBase", label: "Net Asset Value (NAV) in Base" },
  { tag: "CashTransactions", label: "Cash Transactions" },
  { tag: "Transfers", label: "Transfers" },
] as const;

export type FlexSectionLabel = (typeof FLEX_SECTIONS)[number]["label"];

export type FlexParseResult = {
  trades: Trade[];
  /** Sections the query should include but the statement didn't carry.
   *  IBKR emits a section's container even when it has no rows, so absence
   *  means the section isn't ticked in the query. */
  missingSections: FlexSectionLabel[];
  /** Trade rows arrived but none carry a tradeID — the query's Trades
   *  section has only a subset of fields (or no Execution detail level). */
  tradeFieldsMissing: boolean;
  /** Underlying executions in document order — useful for debugging or future re-grouping. */
  executions: ParsedExecution[];
  /** Current open positions (from <OpenPositions>), if the query includes them. */
  positions: ParsedPosition[];
  /** Base-currency cash (from <CashReport> BASE_SUMMARY), summed across all
   *  accounts in cents. 0 if absent. */
  cashCents: number;
  /** Per-raw-IBKR-accountId base-currency cash in cents ("" key = statement-level). */
  cashByAccount: Record<string, number>;
  /** Daily NAV history (from the NAV-in-Base section), date-ascending. Empty if absent. */
  nav: ParsedNavPoint[];
  /** Deposits, withdrawals and inter-account transfers, date-ascending. */
  cashFlows: ParsedCashFlow[];
  /** First day the statement covers (FlexStatement fromDate, else the
   *  earliest NAV/flow date). Flows on/after it are authoritative. */
  periodFrom: string | null;
  /** True when the statement carries a Cash Transactions or Transfers
   *  section — i.e. an empty `cashFlows` means "none", not "unknown". */
  hasCashFlowData: boolean;
  warnings: string[];
  accountIds: string[];
  /** Detected account base currency per raw IBKR accountId. "" key =
   *  statement-level (no accountId on the source row). Empty when the
   *  query includes none of the detectable sections — caller falls back
   *  to USD. */
  baseCurrencyByAccount: Record<string, string>;
};

const ASSET_CATEGORY_MAP: Record<string, Market> = {
  STK: "STOCK",
  OPT: "OPTION",
  FOP: "OPTION",
  FUT: "FUTURE",
  CASH: "FOREX",
  CRYPTO: "CRYPTO",
};

/** Parse IBKR's contract multiplier attribute. Kept whenever it differs from 1
 *  (or on derivatives), so futures (ES ×50, NQ ×20, MES ×5, …) and options on
 *  futures carry their exact exchange multiplier without cluttering stock rows. */
function parseMultiplier(el: Element, market: Market): number | undefined {
  const raw = el.getAttribute("multiplier");
  if (!raw) return undefined;
  const n = parseFloat(raw);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  if (n === 1 && market !== "FUTURE" && market !== "OPTION") return undefined;
  return n;
}

/** Convert IBKR's "YYYYMMDD;HHMMSS" or "YYYYMMDD" to ISO 8601 UTC. */
function flexDateTimeToISO(raw: string): string | null {
  if (!raw) return null;
  const m = raw.match(/^(\d{4})(\d{2})(\d{2})(?:[;\s]?(\d{2})(\d{2})(\d{2}))?$/);
  if (!m) {
    // Fallback: try "YYYY-MM-DD HH:MM:SS" / "YYYY-MM-DDTHH:MM:SS"
    const d = new Date(raw);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
    return null;
  }
  const [, y, mo, d, hh, mm, ss] = m;
  const hh2 = hh ?? "00";
  const mm2 = mm ?? "00";
  const ss2 = ss ?? "00";
  // Treat as UTC. (IBKR reports exchange-local; for the PoC we don't
  // try to convert — the calendar buckets by date string, which is
  // close enough. Real TZ handling can come with the Settings work.)
  return `${y}-${mo}-${d}T${hh2}:${mm2}:${ss2}.000Z`;
}

function dollarsStringToCents(raw: string | null | undefined, scale = 1): number {
  if (!raw) return 0;
  const f = parseFloat(raw);
  if (!Number.isFinite(f)) return 0;
  return Math.round(f * scale * 100);
}

/** Normalize minor-unit broker currencies (GBX/GBp → GBP, ZAc → ZAR, ILA → ILS)
 *  into their major unit so positions/trades match Yahoo's normalized series. */
function normalizeBrokerCurrency(raw: string | null | undefined): {
  currency?: string;
  scale: number;
} {
  if (!raw) return { currency: undefined, scale: 1 };
  const trimmed = raw.trim();
  if (!trimmed) return { currency: undefined, scale: 1 };
  if (Object.hasOwn(MINOR_UNIT_CURRENCIES, trimmed)) {
    return { currency: MINOR_UNIT_CURRENCIES[trimmed], scale: 0.01 };
  }
  const upper = trimmed.toUpperCase();
  if (Object.hasOwn(MINOR_UNIT_CURRENCIES, upper)) {
    return { currency: MINOR_UNIT_CURRENCIES[upper], scale: 0.01 };
  }
  return { currency: upper, scale: 1 };
}

function abs(n: number): number {
  return Math.abs(n);
}

/** Read the row's currency + listing exchange and map the symbol to its
 *  Yahoo form (STK only — OCC/futures/CASH symbols must stay raw). Warns
 *  once per unknown non-US exchange code so the sync toast surfaces it. */
function resolveListing(
  el: Element,
  symbol: string,
  market: Market,
  warnings: string[],
  warnedExchanges: Set<string>,
): { symbol: string; currency?: string; scale: number; listingExchange?: string } {
  const { currency, scale } = normalizeBrokerCurrency(el.getAttribute("currency"));
  const listingExchange =
    el.getAttribute("listingExchange") || el.getAttribute("exchange") || undefined;
  if (market !== "STOCK" || !listingExchange) {
    return { symbol, currency, scale, listingExchange };
  }
  const mapped = yahooSymbolFor(symbol, listingExchange);
  if (
    mapped === symbol &&
    isUnknownExchange(listingExchange) &&
    !warnedExchanges.has(listingExchange)
  ) {
    warnedExchanges.add(listingExchange);
    warnings.push(
      `Unknown exchange "${listingExchange}" (${symbol}) — kept the raw symbol; edit the ticker to add a Yahoo suffix if charts don't load.`,
    );
  }
  return { symbol: mapped, currency, scale, listingExchange };
}

const NON_EXECUTION_DETAIL_RE = /^(SYMBOL_SUMMARY|SUMMARY|ORDER|CLOSED_LOT)$/i;

function parseTradeElement(
  el: Element,
  warnings: string[],
  warnedExchanges: Set<string>,
): ParsedExecution | null {
  // Skip summary / order-level / closed-lot rollups if the query includes them
  // alongside executions, so trades are never double-counted.
  const lod = (el.getAttribute("levelOfDetail") ?? "").trim();
  if (lod && NON_EXECUTION_DETAIL_RE.test(lod)) return null;

  const assetCategoryRaw = (el.getAttribute("assetCategory") ?? "STK").toUpperCase();
  // Routine FX conversions (EUR.USD etc. to fund foreign buys) aren't journal
  // trades — importing them creates permanent OPEN Forex rows.
  if (assetCategoryRaw === "CASH") return null;

  const tradeID = el.getAttribute("tradeID") ?? "";
  if (!tradeID) {
    warnings.push("Trade row missing tradeID — skipped");
    return null;
  }
  const symbol = el.getAttribute("symbol") ?? "";
  if (!symbol) {
    warnings.push(`Trade ${tradeID} missing symbol — skipped`);
    return null;
  }
  const accountId = el.getAttribute("accountId") ?? "";
  const buySellRaw = (el.getAttribute("buySell") ?? "").toUpperCase();
  let action: ExecutionAction;
  if (buySellRaw === "BUY") action = "BUY";
  else if (buySellRaw === "SELL") action = "SELL";
  else {
    // Fall back to signed quantity
    const qSign = parseFloat(el.getAttribute("quantity") ?? "0");
    action = qSign >= 0 ? "BUY" : "SELL";
  }

  const qtyRaw = parseFloat(el.getAttribute("quantity") ?? "0");
  const qty = abs(qtyRaw);
  if (!Number.isFinite(qtyRaw) || qty === 0) {
    warnings.push(`Trade ${tradeID} has invalid or zero quantity — skipped`);
    return null;
  }

  const market = ASSET_CATEGORY_MAP[assetCategoryRaw] ?? "STOCK";
  const listing = resolveListing(el, symbol, market, warnings, warnedExchanges);

  const tradePriceAttr = (el.getAttribute("tradePrice") ?? "").trim();
  const priceRaw = tradePriceAttr === "" ? 0 : parseFloat(tradePriceAttr);
  const priceCents = dollarsStringToCents(tradePriceAttr, listing.scale);
  // A $0 (or blank) fill is real for option lifecycle events: IBKR books
  // expirations (code "Ep"), assignments ("A") and exercises ("Ex") as
  // BookTrade rows at tradePrice 0. Dropping them left expired options OPEN.
  const codes = `${el.getAttribute("notes") ?? ""};${el.getAttribute("code") ?? ""}`;
  const isOptionEvent =
    priceRaw === 0 &&
    (/^(OPT|FOP)$/i.test(assetCategoryRaw) ||
      /booktrade/i.test(el.getAttribute("transactionType") ?? "") ||
      /(^|;)\s*(Ep|A|Ex)\s*(;|$)/.test(codes));
  if ((!Number.isFinite(priceRaw) || priceCents <= 0) && !isOptionEvent) {
    warnings.push(`Trade ${tradeID} has invalid tradePrice — skipped`);
    return null;
  }

  // IBKR reports commissions as negative (cost) and maker rebates as positive.
  // Flip the sign so fees are positive costs and rebates reduce fees. If IBKR
  // billed the commission in a different currency than the trade, don't mix
  // currencies directly into native P&L.
  const commissionRaw =
    el.getAttribute("ibCommission") ?? el.getAttribute("commission") ?? "0";
  const commCurRaw = el.getAttribute("ibCommissionCurrency");
  const commCur = commCurRaw ? normalizeBrokerCurrency(commCurRaw) : null;
  const commMatchesTrade =
    !commCur?.currency || !listing.currency || commCur.currency === listing.currency;
  const feeCents = commMatchesTrade
    ? -dollarsStringToCents(commissionRaw, commCur?.scale ?? listing.scale)
    : 0;

  const dateTimeRaw =
    el.getAttribute("dateTime") ??
    el.getAttribute("tradeDate") ??
    "";
  const at = flexDateTimeToISO(dateTimeRaw);
  if (!at) {
    warnings.push(`Trade ${tradeID} has unparseable date "${dateTimeRaw}" — skipped`);
    return null;
  }

  const ocRaw = (el.getAttribute("openCloseIndicator") ?? "").toUpperCase();
  // Option lifecycle events ($0 BookTrade expirations / assignments / exercises)
  // always close an existing contract — never let an unlabeled expiry row start
  // a phantom $0 trade when the opening fill fell outside the Flex window.
  const openClose: "O" | "C" | "" =
    ocRaw === "O" || ocRaw === "C" ? (ocRaw as "O" | "C") : isOptionEvent ? "C" : "";

  const ibOrderID = el.getAttribute("ibOrderID") ?? "";
  const multiplier = parseMultiplier(el, market);

  return {
    tradeID,
    ibOrderID,
    symbol: listing.symbol,
    market,
    accountId,
    action,
    at,
    qty,
    priceCents,
    feeCents,
    openClose,
    currency: listing.currency,
    listingExchange: listing.listingExchange,
    ...(multiplier != null ? { multiplier } : {}),
  };
}

/** Parse the <OpenPositions> section into current positions. */
function parseOpenPositions(
  doc: Document,
  warnings: string[],
  warnedExchanges: Set<string>,
): ParsedPosition[] {
  const els = Array.from(doc.getElementsByTagName("OpenPosition"));
  // If the query includes both SUMMARY and LOT rows, keep only SUMMARY (or
  // unlabeled) rows so positions aren't double-counted.
  const hasSummaryRows = els.some((el) => {
    const lod = (el.getAttribute("levelOfDetail") ?? "").trim().toUpperCase();
    return lod === "" || lod === "SUMMARY";
  });
  const out: ParsedPosition[] = [];
  for (const el of els) {
    const lod = (el.getAttribute("levelOfDetail") ?? "").trim().toUpperCase();
    if (hasSummaryRows && lod && lod !== "SUMMARY") continue;

    const symbol = el.getAttribute("symbol") ?? "";
    if (!symbol) continue;
    const qty = parseFloat(el.getAttribute("position") ?? "0");
    if (!Number.isFinite(qty) || qty === 0) continue;

    const assetCategoryRaw = (el.getAttribute("assetCategory") ?? "STK").toUpperCase();
    const market = ASSET_CATEGORY_MAP[assetCategoryRaw] ?? "STOCK";
    const accountId = el.getAttribute("accountId") ?? "";

    const listing = resolveListing(el, symbol, market, warnings, warnedExchanges);

    // Per-share figures only — the journal model (qty × price) ignores the
    // option contract multiplier, and so does IBKR's costBasisPrice/markPrice.
    // The *Money / positionValue fields fold the multiplier in, so we avoid
    // them here to keep cost basis and mark on the same scale.
    let avgCostCents = dollarsStringToCents(el.getAttribute("costBasisPrice"), listing.scale);
    if (avgCostCents <= 0) {
      avgCostCents = dollarsStringToCents(el.getAttribute("openPrice"), listing.scale);
    }

    // Last mark price per share/contract (per-share, multiplier excluded).
    const markPriceCents = dollarsStringToCents(el.getAttribute("markPrice"), listing.scale);
    const multiplier = parseMultiplier(el, market);

    out.push({
      symbol: listing.symbol,
      market,
      accountId,
      qty,
      avgCostCents,
      markPriceCents,
      currency: listing.currency,
      ...(multiplier != null ? { multiplier } : {}),
    });
  }
  if (els.length > 0 && out.length === 0) {
    warnings.push("Open positions section had no usable rows.");
  }
  return out;
}

/**
 * Parse base-currency cash per account from the <CashReport> section. Prefers
 * each account's BASE_SUMMARY row (aggregated across currencies); falls back
 * to a sole currency row per account.
 */
function parseCashByAccount(doc: Document): {
  cashByAccount: Record<string, number>;
  cashCents: number;
} {
  const rows = Array.from(doc.getElementsByTagName("CashReportCurrency"));
  const cashByAccount: Record<string, number> = Object.create(null);
  if (rows.length === 0) return { cashByAccount, cashCents: 0 };

  const pick = (el: Element) =>
    dollarsStringToCents(
      el.getAttribute("endingCash") ?? el.getAttribute("endingSettledCash"),
    );

  const byAccount = new Map<string, Element[]>();
  for (const r of rows) {
    const accId = r.getAttribute("accountId") ?? "";
    const list = byAccount.get(accId) ?? [];
    list.push(r);
    byAccount.set(accId, list);
  }

  let cashCents = 0;
  for (const [accId, accRows] of byAccount) {
    const base = accRows.find(
      (r) => (r.getAttribute("currency") ?? "").toUpperCase() === "BASE_SUMMARY",
    );
    const chosen = base ?? (accRows.length === 1 ? accRows[0] : undefined);
    if (chosen) {
      const val = pick(chosen);
      cashByAccount[accId] = val;
      cashCents += val;
    }
  }
  return { cashByAccount, cashCents };
}

/**
 * Detect each account's base currency. The BASE_SUMMARY cash row's
 * `currency` attr is literally the string "BASE_SUMMARY", so the base
 * must come from other sections, in order of reliability:
 *   1. <AccountInformation currency="…"> (Account Information section)
 *   2. `currency` attr on <EquitySummaryByReportDateInBase> rows
 *   3. a sole non-BASE_SUMMARY <CashReportCurrency> row per account
 */
function parseBaseCurrencies(doc: Document): Record<string, string> {
  const out: Record<string, string> = Object.create(null);
  const put = (el: Element) => {
    const cur = (el.getAttribute("currency") ?? "").toUpperCase();
    if (!cur || cur === "BASE_SUMMARY" || cur.length !== 3) return;
    const accountId = el.getAttribute("accountId") ?? "";
    if (!Object.hasOwn(out, accountId)) out[accountId] = cur;
  };

  for (const el of Array.from(doc.getElementsByTagName("AccountInformation"))) {
    put(el);
  }
  if (Object.keys(out).length > 0) return out;

  for (const el of Array.from(
    doc.getElementsByTagName("EquitySummaryByReportDateInBase"),
  )) {
    put(el);
  }
  if (Object.keys(out).length > 0) return out;

  const cashByAcc = new Map<string, Element[]>();
  for (const r of Array.from(doc.getElementsByTagName("CashReportCurrency"))) {
    if ((r.getAttribute("currency") ?? "").toUpperCase() === "BASE_SUMMARY") continue;
    const accId = r.getAttribute("accountId") ?? "";
    const arr = cashByAcc.get(accId) ?? [];
    arr.push(r);
    cashByAcc.set(accId, arr);
  }
  for (const accRows of cashByAcc.values()) {
    if (accRows.length === 1) put(accRows[0]!);
  }
  return out;
}

/**
 * Parse the "Net Asset Value (NAV) in Base" section. One row per report
 * date (per account); `total` is the full EOD NAV — cash + stock + options
 * + accruals — in base currency.
 */
function parseNavHistory(doc: Document, warnings: string[]): ParsedNavPoint[] {
  const els = Array.from(
    doc.getElementsByTagName("EquitySummaryByReportDateInBase"),
  );
  const out: ParsedNavPoint[] = [];
  for (const el of els) {
    // reportDate arrives as "YYYYMMDD" or "YYYY-MM-DD" depending on the
    // query's date-format setting — accept both.
    const raw = el.getAttribute("reportDate") ?? "";
    const m = raw.match(/^(\d{4})-?(\d{2})-?(\d{2})$/);
    if (!m) continue;
    const totalRaw = el.getAttribute("total");
    if (!totalRaw) continue;
    const total = parseFloat(totalRaw);
    if (!Number.isFinite(total)) continue;
    out.push({
      accountId: el.getAttribute("accountId") ?? "",
      time: `${m[1]}-${m[2]}-${m[3]}`,
      valueCents: Math.round(total * 100),
    });
  }
  if (els.length > 0 && out.length === 0) {
    warnings.push("NAV section had no usable rows.");
  }
  out.sort((a, b) => a.time.localeCompare(b.time));
  return out;
}

/** "YYYYMMDD", "YYYY-MM-DD" or "YYYYMMDD;HHMMSS" → "YYYY-MM-DD". */
function flexDateKey(raw: string | null): string | null {
  const m = (raw ?? "").match(/^(\d{4})-?(\d{2})-?(\d{2})/);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}

/**
 * External cash flows, in base currency:
 *  - <CashTransaction type="Deposits/Withdrawals"> — amount is signed.
 *  - <Transfer> — internal (sub-account) and external transfers of cash or
 *    positions; direction IN/OUT sets the sign, value is the cash amount or
 *    the position's base-currency value.
 * Summary rows are skipped so detail + summary never double-count.
 */
function parseCashFlows(doc: Document): { flows: ParsedCashFlow[]; present: boolean } {
  const flows: ParsedCashFlow[] = [];
  const cashTx = Array.from(doc.getElementsByTagName("CashTransaction"));
  const transfers = Array.from(doc.getElementsByTagName("Transfer"));
  const present =
    doc.getElementsByTagName("CashTransactions").length > 0 ||
    doc.getElementsByTagName("Transfers").length > 0;

  const isSummary = (el: Element) => /summary/i.test(el.getAttribute("levelOfDetail") ?? "");
  const num = (v: string | null) => {
    const n = parseFloat(v ?? "");
    return Number.isFinite(n) ? n : 0;
  };

  const fallbackCounts = new Map<string, number>();
  const uniqueFallbackId = (prefix: string, base: string): string => {
    const key = `${prefix}:${base}`;
    const n = fallbackCounts.get(key) ?? 0;
    fallbackCounts.set(key, n + 1);
    return n === 0 ? key : `${key}#${n}`;
  };

  for (const el of cashTx) {
    if (isSummary(el)) continue;
    // Base-currency roll-ups repeat the per-currency rows.
    if (/summary/i.test(el.getAttribute("currency") ?? "")) continue;
    if (!/deposit|withdraw/i.test(el.getAttribute("type") ?? "")) continue;
    const time = flexDateKey(el.getAttribute("reportDate")) ?? flexDateKey(el.getAttribute("dateTime"));
    const amount = num(el.getAttribute("amount"));
    if (!time || amount === 0) continue;
    const fx = num(el.getAttribute("fxRateToBase")) || 1;
    const txId = el.getAttribute("transactionID");
    flows.push({
      accountId: el.getAttribute("accountId") ?? "",
      time,
      valueCents: Math.round(amount * fx * 100),
      id: txId ? `ct:${txId}` : uniqueFallbackId("ct", `${time}:${amount}:${el.getAttribute("currency") ?? ""}`),
      kind: "deposit",
      note: el.getAttribute("description") ?? undefined,
    });
  }

  for (const el of transfers) {
    if (isSummary(el)) continue;
    const time =
      flexDateKey(el.getAttribute("reportDate")) ??
      flexDateKey(el.getAttribute("date")) ??
      flexDateKey(el.getAttribute("dateTime"));
    if (!time) continue;
    const fx = num(el.getAttribute("fxRateToBase")) || 1;
    const cash = num(el.getAttribute("cashTransfer"));
    const posInBase = Math.abs(num(el.getAttribute("positionAmountInBase")));
    const posFallback = Math.abs(num(el.getAttribute("positionAmount"))) * fx;
    const base = cash !== 0 ? Math.abs(cash) * fx : posInBase || posFallback;
    if (base === 0) continue;
    const dir = (el.getAttribute("direction") ?? "").toUpperCase();
    const sign = dir === "OUT" ? -1 : dir === "IN" ? 1 : Math.sign(cash || num(el.getAttribute("quantity")) || 1);
    const txId = el.getAttribute("transactionID");
    flows.push({
      accountId: el.getAttribute("accountId") ?? "",
      time,
      valueCents: Math.round(sign * base * 100),
      id: txId ? `tr:${txId}` : uniqueFallbackId("tr", `${time}:${el.getAttribute("symbol") ?? ""}:${sign * base}`),
      kind: "transfer",
      note:
        [el.getAttribute("type"), el.getAttribute("symbol"), el.getAttribute("account") || el.getAttribute("company")]
          .filter(Boolean)
          .join(" · ") || undefined,
    });
  }

  // IBKR can report one internal transfer twice: in Transfers and again as a
  // Cash Transaction "Deposits/Withdrawals" row. Match 1-to-1 so a single
  // transfer can suppress at most one mirrored deposit row (never a separate
  // genuine bank deposit made the same week).
  const transfersOnly = flows.filter((f) => f.kind === "transfer");
  const matchedTransfers = new Set<number>();
  const dayMs = 86_400_000;
  const deduped = flows.filter((f) => {
    if (f.kind !== "deposit") return true;
    const matchIdx = transfersOnly.findIndex(
      (t, i) =>
        !matchedTransfers.has(i) &&
        t.accountId === f.accountId &&
        Math.sign(t.valueCents) === Math.sign(f.valueCents) &&
        Math.abs(Math.abs(t.valueCents) - Math.abs(f.valueCents)) <= Math.abs(f.valueCents) * 0.01 &&
        Math.abs(Date.parse(t.time) - Date.parse(f.time)) <= 3 * dayMs,
    );
    if (matchIdx >= 0) {
      matchedTransfers.add(matchIdx);
      return false;
    }
    return true;
  });

  deduped.sort((a, b) => a.time.localeCompare(b.time));
  return { flows: deduped, present };
}

/**
 * Group executions into Trade positions.
 *
 * Algorithm (per symbol, in chronological order):
 *   - Maintain a current side + signed quantity
 *   - First execution opens; side is determined by action (BUY → LONG, SELL → SHORT)
 *   - Subsequent execs add/subtract from quantity in the side's reference frame
 *   - When quantity returns to 0, emit the Trade and reset
 *   - Anything left over at the end is an OPEN trade
 */
function groupIntoTrades(execs: ParsedExecution[], warnings: string[] = []): Trade[] {
  // Per account AND symbol: fills in two sub-accounts are two positions, even
  // when one statement carries both.
  const byKey = new Map<string, ParsedExecution[]>();
  for (const ex of execs) {
    const key = `${ex.accountId}|${ex.symbol}`;
    const arr = byKey.get(key) ?? [];
    arr.push(ex);
    byKey.set(key, arr);
  }

  const out: Trade[] = [];
  const openingOrderIds = new Map<string, Set<string>>();
  let orphanCloses = 0;

  const emitBucket = (symbol: string, side: Side, bucket: ParsedExecution[], forceOpen: boolean) => {
    const trade = buildTradeFromBucket(symbol, side, bucket, forceOpen);
    const openAction = side === "LONG" ? "BUY" : "SELL";
    const ids = new Set<string>();
    for (const ex of bucket) {
      if (ex.action === openAction && ex.ibOrderID) ids.add(ex.ibOrderID);
    }
    if (ids.size > 0) openingOrderIds.set(trade.id, ids);
    out.push(trade);
  };

  for (const list of byKey.values()) {
    const symbol = list[0]!.symbol;
    list.sort((a, b) => a.at.localeCompare(b.at));

    let side: Side | null = null;
    let netQty = 0;
    let bucket: ParsedExecution[] = [];

    const flush = (forceOpen: boolean) => {
      if (bucket.length === 0 || side == null) return;
      emitBucket(symbol, side, bucket, forceOpen);
      bucket = [];
      side = null;
      netQty = 0;
    };

    for (const ex of list) {
      if (side == null) {
        // A closing fill with nothing open closes a position opened before
        // the statement window. Starting a trade from it would invent the
        // opposite position (a sale of old shares read as a "short").
        if (ex.openClose === "C") {
          orphanCloses++;
          continue;
        }
        side = ex.action === "BUY" ? "LONG" : "SHORT";
        netQty = ex.qty;
        bucket = [ex];
        continue;
      }

      const isOpeningSide =
        (side === "LONG" && ex.action === "BUY") ||
        (side === "SHORT" && ex.action === "SELL");

      if (!isOpeningSide && ex.qty > netQty) {
        // Position reversal (e.g. LONG 100 → SELL 200 = flat + SHORT 100):
        // split the execution proportionally so the closing leg closes the
        // current bucket cleanly and the excess opens a fresh opposite trade.
        const closeQty = netQty;
        const openQty = ex.qty - closeQty;
        const closeFee = Math.round(ex.feeCents * (closeQty / ex.qty));
        const openFee = ex.feeCents - closeFee;
        bucket.push({ ...ex, qty: closeQty, feeCents: closeFee });
        emitBucket(symbol, side, bucket, false);

        side = ex.action === "BUY" ? "LONG" : "SHORT";
        netQty = openQty;
        bucket = [{ ...ex, tradeID: `${ex.tradeID}-rev`, qty: openQty, feeCents: openFee }];
        continue;
      }

      bucket.push(ex);
      netQty += isOpeningSide ? ex.qty : -ex.qty;

      if (netQty <= 0) {
        const closedBucket = bucket;
        bucket = [];
        const closedSide = side;
        side = null;
        netQty = 0;
        emitBucket(symbol, closedSide, closedBucket, false);
      }
    }

    if (bucket.length > 0) {
      flush(true);
    }
  }

  if (orphanCloses > 0) {
    warnings.push(
      `Skipped ${orphanCloses} closing fill${orphanCloses === 1 ? "" : "s"} for positions opened before this statement's date range — their entry isn't in the statement, so P&L can't be computed.`,
    );
  }
  return groupOptionStrategies(out, openingOrderIds).trades;
}

/**
 * Merge IBKR slot fills (multiple executions sharing one ibOrderID — e.g.
 * a 200-share order that filled as 27 + 100 + 73 chunks) into a single
 * execution. Qty and fees sum; price is volume-weighted; the earliest
 * timestamp wins. Executions without an ibOrderID pass through individually.
 *
 * Doing this at parse time keeps the data model clean — every downstream
 * surface (table, chart markers, modal exec list) sees the consolidated
 * view automatically.
 */
function coalesceByOrderId(bucket: ParsedExecution[]): TradeExecution[] {
  const groups = new Map<string, ParsedExecution[]>();
  const standalone: ParsedExecution[] = [];
  for (const ex of bucket) {
    if (ex.ibOrderID) {
      const arr = groups.get(ex.ibOrderID) ?? [];
      arr.push(ex);
      groups.set(ex.ibOrderID, arr);
    } else {
      standalone.push(ex);
    }
  }

  const out: TradeExecution[] = [];
  for (const group of groups.values()) {
    if (group.length === 1) {
      out.push(toTradeExecution(group[0]!));
      continue;
    }
    const sorted = [...group].sort((a, b) => a.at.localeCompare(b.at));
    const totalQty = group.reduce((s, e) => s + e.qty, 0);
    const totalFee = group.reduce((s, e) => s + e.feeCents, 0);
    const totalNotional = group.reduce((s, e) => s + e.qty * e.priceCents, 0);
    const avgPriceCents = totalQty > 0 ? Math.round(totalNotional / totalQty) : sorted[0]!.priceCents;
    out.push({
      id: `ibkr-${sorted[0]!.tradeID}`,
      action: sorted[0]!.action,
      at: sorted[0]!.at,
      qty: totalQty,
      priceCents: avgPriceCents,
      feeCents: totalFee,
    });
  }
  for (const ex of standalone) out.push(toTradeExecution(ex));

  out.sort((a, b) => a.at.localeCompare(b.at));
  return mergeSamePriceTime(out);
}

/**
 * Second coalescing pass: collapse executions that share the same action,
 * price, and minute into one line — partial fills that IBKR reports as
 * separate rows with different (or empty) order ids. Qty and fees sum; the
 * earliest timestamp and price are kept.
 */
function mergeSamePriceTime(execs: TradeExecution[]): TradeExecution[] {
  const groups = new Map<string, TradeExecution[]>();
  for (const ex of execs) {
    // YYYY-MM-DDTHH:MM — minute granularity (what the UI shows).
    const minute = ex.at.slice(0, 16);
    const key = `${ex.action}|${ex.priceCents}|${minute}`;
    const arr = groups.get(key) ?? [];
    arr.push(ex);
    groups.set(key, arr);
  }
  const out: TradeExecution[] = [];
  for (const group of groups.values()) {
    if (group.length === 1) {
      out.push(group[0]!);
      continue;
    }
    const sorted = [...group].sort((a, b) => a.at.localeCompare(b.at));
    out.push({
      id: sorted[0]!.id,
      action: sorted[0]!.action,
      at: sorted[0]!.at,
      qty: group.reduce((s, e) => s + e.qty, 0),
      priceCents: sorted[0]!.priceCents,
      feeCents: group.reduce((s, e) => s + e.feeCents, 0),
    });
  }
  out.sort((a, b) => a.at.localeCompare(b.at));
  return out;
}

function toTradeExecution(ex: ParsedExecution): TradeExecution {
  return {
    id: `ibkr-${ex.tradeID}`,
    action: ex.action,
    at: ex.at,
    qty: ex.qty,
    priceCents: ex.priceCents,
    feeCents: ex.feeCents,
  };
}

function buildTradeFromBucket(
  symbol: string,
  side: Side,
  bucket: ParsedExecution[],
  forceOpen: boolean,
): Trade {
  const market = bucket[0]!.market;
  const accountId = bucket[0]!.accountId;
  const executions: TradeExecution[] = coalesceByOrderId(bucket);

  // We use IBKR's tradeIDs to make a stable Trade id — first exec's tradeID
  // suffices since it identifies the position's open.
  const id = `ibkr-trade-${bucket[0]!.tradeID}`;

  const multiplier = bucket.find((e) => e.multiplier != null)?.multiplier;

  const trade: Trade = {
    id,
    // Raw IBKR account id as a fallback; the store re-stamps this with the
    // linked Picofolio Account.id when importing via a connection.
    accountId: accountId || "",
    symbol,
    market,
    side,
    executions,
    tags: [],
    source: "ibkr",
    currency: bucket[0]!.currency,
    ...(multiplier != null ? { multiplier } : {}),
  };

  // If forceOpen, the user may have closed it manually elsewhere — leave it
  // as-is; deriveTotals will see uneven qty and report OPEN naturally.
  void forceOpen;

  return trade;
}

export function parseFlexXml(xml: string): FlexParseResult {
  if (/<!DOCTYPE/i.test(xml)) {
    throw new Error("XML DOCTYPE declarations are not allowed.");
  }
  const warnings: string[] = [];
  const parser = new DOMParser();
  const doc = parser.parseFromString(xml, "application/xml");

  // Surface XML parse errors clearly.
  const parserError = doc.getElementsByTagName("parsererror")[0];
  if (parserError) {
    throw new Error(`XML parse error: ${parserError.textContent ?? "unknown"}`);
  }

  // Some IBKR responses use a top-level <FlexQueryResponse>, some return an
  // error envelope. Check for the error case first.
  const statusEl = doc.querySelector("Status");
  if (statusEl && statusEl.textContent?.toLowerCase() === "fail") {
    const errCode = doc.querySelector("ErrorCode")?.textContent ?? "?";
    const errMsg = doc.querySelector("ErrorMessage")?.textContent ?? "Unknown";
    throw new Error(`IBKR Flex error ${errCode}: ${errMsg}`);
  }

  const warnedExchanges = new Set<string>();
  const positions = parseOpenPositions(doc, warnings, warnedExchanges);
  const { cashByAccount, cashCents } = parseCashByAccount(doc);
  const nav = parseNavHistory(doc, warnings);
  const { flows: cashFlows, present: hasCashFlowData } = parseCashFlows(doc);
  const baseCurrencyByAccount = parseBaseCurrencies(doc);

  const tradeEls = Array.from(doc.getElementsByTagName("Trade"));
  const executions: ParsedExecution[] = [];
  const accountIds = new Set<string>();
  let missingTradeIds = 0;
  for (const el of tradeEls) {
    if (!el.getAttribute("tradeID")) {
      missingTradeIds++;
      continue;
    }
    const parsed = parseTradeElement(el, warnings, warnedExchanges);
    if (parsed) {
      executions.push(parsed);
      if (parsed.accountId) accountIds.add(parsed.accountId);
    }
  }
  const tradeFieldsMissing = tradeEls.length > 0 && missingTradeIds === tradeEls.length;
  // One line, not one per row — a query without the Trade ID field yields hundreds.
  if (missingTradeIds > 0 && !tradeFieldsMissing) {
    warnings.push(
      `${missingTradeIds} trade row${missingTradeIds === 1 ? "" : "s"} missing tradeID — skipped`,
    );
  }
  for (const p of positions) if (p.accountId) accountIds.add(p.accountId);
  for (const n of nav) if (n.accountId) accountIds.add(n.accountId);

  if (tradeEls.length === 0 && positions.length === 0) {
    warnings.push("No <Trade> or <OpenPosition> rows found in XML — nothing to import.");
  }

  const trades = groupIntoTrades(executions, warnings);

  const fromAttrs = Array.from(doc.getElementsByTagName("FlexStatement"))
    .map((el) => flexDateKey(el.getAttribute("fromDate")))
    .filter((d): d is string => d != null)
    .sort();
  const periodFrom =
    fromAttrs[0] ??
    [...nav.map((n) => n.time), ...cashFlows.map((f) => f.time)].sort()[0] ??
    null;

  const missingSections = FLEX_SECTIONS.filter(
    (sec) => doc.getElementsByTagName(sec.tag).length === 0,
  ).map((sec) => sec.label);

  return {
    trades,
    missingSections,
    tradeFieldsMissing,
    executions,
    positions,
    cashCents,
    cashByAccount,
    nav,
    cashFlows,
    hasCashFlowData,
    periodFrom,
    warnings,
    accountIds: Array.from(accountIds),
    baseCurrencyByAccount,
  };
}
