import { create } from "zustand";
import { persist, createJSONStorage } from "zustand/middleware";
import {
  ACCOUNT_COLORS,
  ACCOUNT_LONG_TERM_COLOR,
  ACCOUNT_TRADING_COLOR,
  accountsSeed,
  holdingsSeed,
  weeklyPnlSeed,
  type Account,
  type Holding,
  type WeekBar,
} from "@/lib/mock";
import { setupsSeed, tradesSeed } from "@/lib/mockTrades";
import { extractNoteTokens, type Note } from "@/lib/notes";
import type { PricePoint } from "@/lib/priceHistory";
import type { Trade, TradeSetup } from "@/lib/trades";
import type { WatchItem } from "@/lib/watchlist";
import { DEFAULT_REVIEW_LABELS, type ReviewLabel, type TradeReview } from "@/lib/review";
import { DEFAULT_DATE_RANGE, type RangeValue } from "@/lib/dateRange";
import {
  fetchYahooDaily,
  fetchYahooIntraday,
  intradayCacheKey,
  type IntradayPoint,
} from "@/lib/yahoo";
import { fetchFlexStatement, parseFlexXml } from "@/lib/ibkr";
import type { ParsedCashFlow, ParsedNavPoint, ParsedPosition } from "@/lib/ibkr/flexParser";
import { fxPairsNeeded, portfolioBaseOf } from "@/lib/fx";
import { parseOccSymbol } from "@/lib/optionSymbol";
import { groupOptionStrategies } from "@/lib/optionStrategy";
import { closeExpiredOptions } from "@/lib/optionExpiry";
import { optionsPriceProvider, OptionsNotFoundError } from "@/lib/options";

export type PriceStatus = "idle" | "loading" | "ready" | "error";

export type PriceEntry = {
  points: PricePoint[];
  status: PriceStatus;
  error?: string;
  /** epoch ms */
  fetchedAt?: number;
  /** Major-unit quote currency reported by Yahoo (GBp already normalized
   *  to GBP). Lets manual holdings infer their native currency. */
  currency?: string;
};

/** Intraday cache entry. `null` points = no data available (e.g. outside Yahoo retention). */
export type IntradayEntry = {
  points: IntradayPoint[] | null;
  status: PriceStatus;
  error?: string;
  fetchedAt?: number;
};

/** Why an option-price load failed — drives the calm inline UX in the chart
 *  slot ("Add token →" vs "couldn't fetch this contract" vs generic). */
export type OptionPriceErrorKind = "no-token" | "not-found" | "fetch";

/** Option-price cache entry. Latest point = current mark. Separate from the
 *  equity `prices` map so option marking never touches the equity/journal
 *  path, and so the no-token state stays distinguishable. */
export type OptionPriceEntry = {
  points: PricePoint[];
  status: PriceStatus;
  error?: string;
  errorKind?: OptionPriceErrorKind;
  /** epoch ms */
  fetchedAt?: number;
};

export type IbkrStatus = "idle" | "sending" | "polling" | "parsing" | "error";

export type IbkrConnection = {
  id: string;
  /** User-facing label (e.g. "Paper", "Live Cash"). Imported trades are
   *  tagged with this so each connection's trades segregate cleanly. */
  label: string;
  token: string;
  queryId: string;
  lastSyncAt: number | null;
  /** Last pull attempt, successful or not — throttles the automatic sync. */
  lastAttemptAt?: number | null;
  status: IbkrStatus;
  error: string | null;
  lastSummary: {
    added: number;
    skipped: number;
    warnings: string[];
    accountIds: string[];
    /** Flex sections the last statement lacked (see FLEX_SECTIONS). */
    missingSections?: string[];
    /** Trades section lacks fields (no tradeID on any row). */
    tradeFieldsMissing?: boolean;
  } | null;
};

/** One day of broker-reported account value (IBKR NAV-in-Base). */
export type NavPoint = { time: string; valueCents: number };
export type CashFlowRecord = {
  id: string;
  time: string;
  valueCents: number;
  kind?: "deposit" | "transfer";
  note?: string;
};

/** Sentinel scope = the consolidated "All Accounts" roll-up. */
export const ALL_ACCOUNTS = "ALL" as const;

export type NewAccountInput = {
  name: string;
  color?: string;
  cashCents?: number;
  netContributionsCents?: number;
  flexConnectionId?: string;
  primaryUse?: Account["primaryUse"];
  source?: "demo" | "manual" | "ibkr";
  baseCurrency?: string;
  trackFrom?: string;
};

export type ToastKind = "success" | "error" | "info" | "warning";

export type Toast = {
  id: string;
  kind: ToastKind;
  title: string;
  body?: string;
  /** Auto-dismiss after this many ms. Omit = sticky (errors). */
  duration?: number;
  /** Toasts sharing a key replace each other in place instead of stacking.
   *  Defaults to kind + title + body, so exact repeats always merge. */
  key?: string;
  /** How many times this toast has fired (shown as ×N when > 1). */
  count?: number;
  /** Bumped on every repeat — restarts the dismiss timer. */
  seq?: number;
};

/** The on-load auto-sync skips a connection pulled (or tried) this recently.
 *  Flex statements are end-of-day data and IBKR rate-limits pulls (1018);
 *  re-pulling on every reload only burns quota and replays failures. An
 *  explicit sync (button / r) always runs. */
const AUTO_SYNC_MIN_INTERVAL_MS = 15 * 60_000;

/** More than this and the oldest toast makes room. */
const MAX_TOASTS = 3;

type StoreState = {
  // Raw, seeded from mock; real data via actions
  accounts: Account[];
  holdings: Holding[];
  weeklyPnl: WeekBar[];

  /** Active scope for Overview/Activity/Holdings/Calendar. ALL = roll-up. */
  selectedAccountId: string;

  // Journal
  trades: Trade[];
  setups: TradeSetup[];
  notes: Note[];
  /** Symbols followed but not held — newest first. */
  watchlist: WatchItem[];
  /** IBKR trades the user deleted — never re-imported by a later sync. */
  deletedTradeIds: string[];
  /** Trade review: labels available for tagging (user-editable)… */
  reviewLabels: ReviewLabel[];
  /** …and per-trade reviews, keyed by trade id. */
  reviews: Record<string, TradeReview>;
  journalRange: RangeValue;
  /** Calendar viewing month — first-of-month ISO date. */
  calendarMonth: string;

  // IBKR — list of broker connections (paper + live + any extra accounts).
  ibkrConnections: IbkrConnection[];

  // Async price data, keyed by symbol
  prices: Record<string, PriceEntry>;

  /** Intraday cache keyed by resolved request (see intradayCacheKey). */
  intraday: Record<string, IntradayEntry>;

  /** Option-price cache keyed by OCC symbol (open positions only). */
  optionPrices: Record<string, OptionPriceEntry>;

  /** Broker-reported daily NAV per account (from the Flex NAV-in-Base
   *  section), date-ascending. The authoritative account-value history —
   *  charts prefer it over the price-reconstructed curve. */
  navHistory: Record<string, NavPoint[]>;
  /** Deposits, withdrawals and inter-account transfers per account (account
   *  base currency) — what time-weighted returns take out. A key present with
   *  [] means "statement had the sections, no flows"; absent means unknown. */
  cashFlows: Record<string, CashFlowRecord[]>;

  /** MarketData.app token (BYOK) for options pricing. Optional — the app is
   *  fully functional without it; only open-option live marks + charts need it.
   *  PoC stores it in localStorage like the IBKR token; move to OS keychain on
   *  Tauri. */
  marketDataToken: string | null;

  // Toasts
  toasts: Toast[];

  lastSyncAt: number | null;
  syncing: boolean;
  /** Transient: a full sync (IBKR pulls + prices) is in flight. */
  syncingAll: boolean;

  /** First-run gate. False until the user picks a path on the landing page
   *  (demo data or empty). Persisted so it only shows once. */
  onboarded: boolean;

  // Price actions
  loadPrice: (symbol: string, opts?: { force?: boolean }) => Promise<void>;
  /** Fetch + cache intraday for [startKey, endKey] (single-day when endKey omitted). */
  loadIntraday: (symbol: string, startKey: string, endKey?: string) => Promise<void>;
  /** Fetch + cache the EOD price history (and thus current mark) for an open
   *  option position via MarketData.app. No-ops on non-option symbols; sets a
   *  "no-token" state without any network call when no token is configured. */
  loadOptionPrice: (symbol: string) => Promise<void>;
  /** `force` bypasses the freshness window — used by the explicit Sync
   *  button so a user-initiated sync always re-pulls prices. */
  refreshAll: (opts?: { force?: boolean }) => Promise<void>;
  /** THE sync. Pulls every linked IBKR connection in scope (one account, or
   *  all of them) in parallel with a forced price refresh, then a second
   *  price pass so positions that just arrived get marks too. Wired to the
   *  Sync button, the `R` hotkey, the command palette and app load. `quiet`
   *  suppresses the chatty progress / up-to-date toasts (auto-sync). */
  syncAll: (opts?: { accountId?: string; quiet?: boolean }) => Promise<void>;
  /** Fetch every FX pair series that base-currency conversion currently
   *  needs. Cheap when already loaded (per-symbol freshness guard). Runs
   *  after syncs/imports AND as a second pass in refreshAll — a holding's
   *  quote currency may only be known once its price fetch lands. */
  loadFxPairs: () => Promise<void>;

  /** Set or clear the MarketData.app token. */
  setMarketDataToken: (token: string | null) => void;

  // Account actions
  setSelectedAccount: (id: string) => void;
  addAccount: (input: NewAccountInput) => string;
  updateAccount: (
    id: string,
    patch: Partial<
      Pick<
        Account,
        | "name"
        | "color"
        | "cashCents"
        | "netContributionsCents"
        | "flexConnectionId"
        | "primaryUse"
        | "baseCurrency"
        | "trackFrom"
      >
    >,
  ) => void;
  removeAccount: (id: string) => void;
  /** Wipe an account's trades + positions + setups + cash, keeping the
   *  account record, its name/color, IBKR link, and contributions. */
  resetAccount: (id: string) => void;

  // Holding actions — manual positions + corrections. Identified by
  // (accountId, symbol), which is unique within an account.
  addHolding: (input: {
    accountId: string;
    symbol: string;
    name?: string;
    qty: number;
    avgCostCents: number;
  }) => void;
  updateHolding: (
    accountId: string,
    symbol: string,
    patch: Partial<Pick<Holding, "symbol" | "name" | "qty" | "avgCostCents">>,
  ) => void;
  removeHolding: (accountId: string, symbol: string) => void;

  // Journal actions
  addTrade: (t: Trade) => void;
  updateTrade: (id: string, patch: Partial<Trade>) => void;
  deleteTrade: (id: string) => void;
  addSetup: (s: TradeSetup) => void;
  updateSetup: (id: string, patch: Partial<TradeSetup>) => void;
  deleteSetup: (id: string) => void;
  addNote: (n: Note) => void;
  /** Body patches re-extract inline $symbols/#tags and stamp updatedAt. */
  updateNote: (id: string, patch: Partial<Pick<Note, "body" | "accountId">>) => void;
  deleteNote: (id: string) => void;
  setJournalRange: (range: RangeValue) => void;
  setCalendarMonth: (iso: string) => void;
  clearDemoTrades: () => void;
  restoreDemoTrades: () => void;
  /** Drop demo-sourced trades + holdings for a single account. */
  clearDemoForAccount: (accountId: string) => void;
  /** Remove every trade and position in the account that didn't come from
   *  IBKR (sample + hand-entered), plus sample setups — used when an account
   *  is connected to IBKR and the user chooses a clean start. */
  clearNonIbkrForAccount: (accountId: string) => void;
  clearDemoPortfolio: () => void;
  restoreDemoPortfolio: () => void;
  /** Load the full demo seed (accounts, holdings, trades, setups, weekly P&L)
   *  on demand — wired to the landing page's "Start with Demo Data" CTA.
   *  Merges by id so it's idempotent and never clobbers real entries. */
  seedDemoData: () => void;

  // Trade review
  /** Merge a patch into a trade's review (creating it if needed). */
  setTradeReview: (tradeId: string, patch: Partial<TradeReview>) => void;
  addReviewLabel: (label: Omit<ReviewLabel, "id">) => string;
  updateReviewLabel: (id: string, patch: Partial<Omit<ReviewLabel, "id">>) => void;
  /** Delete a label and strip it from every review. */
  removeReviewLabel: (id: string) => void;

  // Watchlist
  /** Add a symbol (no-op if already watched) and warm its price series. */
  addToWatchlist: (item: { symbol: string; name?: string }) => void;
  removeFromWatchlist: (symbol: string) => void;

  // Onboarding / landing
  completeOnboarding: () => void;
  /** Wipe every local slice (accounts, trades, notes, connections, prices,
   *  tokens, settings) back to the fresh first-run state. Persisted storage is
   *  overwritten with the empty state, so the landing page shows again. */
  clearAllData: () => void;

  // IBKR actions — per-connection
  addIbkrConnection: (label: string) => string;
  updateIbkrConnection: (
    id: string,
    patch: Partial<Pick<IbkrConnection, "label" | "token" | "queryId">>,
  ) => void;
  removeIbkrConnection: (id: string) => void;
  syncIbkrConnection: (
    id: string,
    opts?: { replace?: boolean; quiet?: boolean },
  ) => Promise<void>;
  /** Re-pull and atomically replace this account's IBKR trades + positions —
   *  old data is only dropped once the fresh statement parses successfully. */
  resyncIbkrConnection: (id: string) => Promise<void>;
  importIbkrXml: (
    xml: string,
    targetAccountId?: string,
  ) => { added: number; skipped: number; warnings: string[] };

  // Toast actions
  pushToast: (t: Omit<Toast, "id">) => string;
  dismissToast: (id: string) => void;
};

function genId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

/** Monotonic counter bumped on full local wipes so in-flight async fetches
 *  (price loads, 2-minute IBKR Flex polls) can never write stale data back
 *  after a user clears data. */
let storeEpoch = 0;

/** Active AbortControllers for in-flight IBKR Flex syncs, keyed by connection id. */
const activeSyncControllers = new Map<string, AbortController>();

function abortSync(connectionId: string | undefined) {
  if (!connectionId) return;
  const ctrl = activeSyncControllers.get(connectionId);
  if (ctrl) {
    ctrl.abort();
    activeSyncControllers.delete(connectionId);
  }
}

function abortAllSyncs() {
  for (const ctrl of activeSyncControllers.values()) ctrl.abort();
  activeSyncControllers.clear();
}

/** Standalone UI preference keys outside the Zustand persist blob. */
const EXTRA_STORAGE_KEYS = [
  "picofolio:journalChartMode",
  "picofolio:journalShowEmptyDays",
  "picofolio:holdingRange",
];

/** localStorage key for persisted Zustand state. Exported so cross-tab sync
 *  and tests reference the exact same key. */
export const STORE_STORAGE_KEY = "picofolio:store:v1";

/**
 * Quota-safe localStorage adapter. Price/option caches can grow over months
 * toward the ~5 MB browser quota; if `setItem` throws QuotaExceededError,
 * strip volatile caches (`prices`, `optionPrices`) and retry so user accounts,
 * trades, notes, reviews, and credentials never fail to save.
 */
const safeLocalStorage = {
  getItem: (name: string): string | null => {
    try {
      return localStorage.getItem(name);
    } catch {
      return null;
    }
  },
  setItem: (name: string, value: string): void => {
    try {
      localStorage.setItem(name, value);
    } catch {
      try {
        const parsed = JSON.parse(value) as { state?: Record<string, unknown>; version?: number };
        if (parsed && typeof parsed === "object" && parsed.state) {
          const trimmed = JSON.stringify({
            ...parsed,
            state: { ...parsed.state, prices: {}, optionPrices: {} },
          });
          localStorage.setItem(name, trimmed);
        }
      } catch {
        // Storage completely unavailable (private mode / hard quota); keep running in memory.
      }
    }
  },
  removeItem: (name: string): void => {
    try {
      localStorage.removeItem(name);
    } catch {
      // ignore
    }
  },
};

/**
 * IBKR <OpenPositions> → Holding records. Stocks are valued live via Yahoo;
 * options/futures carry the broker's mark price (and market tag so futures
 * never collide with Yahoo stock tickers). Open options at $0.00 mark are
 * kept so short/OTM options remain visible until expiry.
 */
function buildIbkrHoldings(accountId: string, positions: ParsedPosition[]): Holding[] {
  return positions
    .filter((p) => {
      if (p.qty === 0) return false;
      if (p.market === "STOCK" || p.market === "OPTION") return true;
      return p.markPriceCents > 0;
    })
    .map((p) => ({
      symbol: p.symbol,
      name: p.symbol,
      accountId,
      qty: p.qty,
      avgCostCents: p.avgCostCents,
      market: p.market,
      ...(p.markPriceCents > 0 || p.market === "OPTION"
        ? { lastPriceCents: p.markPriceCents }
        : {}),
      ...(p.currency ? { currency: p.currency } : {}),
      ...(p.multiplier != null ? { multiplier: p.multiplier } : {}),
      source: "ibkr" as const,
    }));
}

/** Seed setups carry no source tag — recognise them by id. */
const DEMO_SETUP_IDS = new Set(setupsSeed.map((sp) => sp.id));

/** Demo watchlist — names the demo portfolio doesn't hold, staggered add
 *  dates so "since added" has something to say. */
function watchlistSeed(): WatchItem[] {
  const daysAgo = (n: number) =>
    new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
  return [
    { symbol: "NVDA", name: "NVIDIA Corporation", addedAt: daysAgo(12), source: "demo" },
    { symbol: "COST", name: "Costco Wholesale", addedAt: daysAgo(40), source: "demo" },
    { symbol: "0700.HK", name: "Tencent Holdings", addedAt: daysAgo(75), source: "demo" },
    { symbol: "SAP.DE", name: "SAP SE", addedAt: daysAgo(110), source: "demo" },
    { symbol: "UBER", name: "Uber Technologies", addedAt: daysAgo(160), source: "demo" },
  ];
}

/**
 * Merge freshly parsed NAV rows into an account's existing history. Rows for
 * the same date sum (a statement can span several raw IBKR accounts feeding
 * one Picofolio account); fresh dates overwrite, older history outside the
 * query window is kept — so a 365-day query never erodes a longer record.
 */
/**
 * Fold a statement's cash flows into an account's record. Inside the period
 * the statement covers it is authoritative — stored flows there are replaced,
 * so a corrected parse (e.g. a removed duplicate) actually takes effect;
 * older history outside the window is kept.
 */
function mergeCashFlows(
  prev: CashFlowRecord[] | undefined,
  rows: ParsedCashFlow[],
  periodFrom: string | null,
): CashFlowRecord[] {
  const kept = (prev ?? []).filter((f) => periodFrom != null && f.time < periodFrom);
  const fresh = rows.map((r) => ({
    id: r.id,
    time: r.time,
    valueCents: r.valueCents,
    kind: r.kind,
    ...(r.note ? { note: r.note } : {}),
  }));
  const byId = new Map([...kept, ...fresh].map((f) => [f.id, f]));
  return [...byId.values()].sort((a, b) => a.time.localeCompare(b.time));
}

function mergeNavHistory(prev: NavPoint[] | undefined, rows: ParsedNavPoint[]): NavPoint[] {
  const fresh = new Map<string, number>();
  for (const r of rows) fresh.set(r.time, (fresh.get(r.time) ?? 0) + r.valueCents);
  const merged = new Map((prev ?? []).map((p) => [p.time, p.valueCents]));
  for (const [time, valueCents] of fresh) merged.set(time, valueCents);
  return [...merged.entries()]
    .map(([time, valueCents]) => ({ time, valueCents }))
    .sort((a, b) => a.time.localeCompare(b.time));
}

function firstOfThisMonthISO(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-01`;
}

function executionsEqual(a: Trade["executions"], b: Trade["executions"]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (
      x.id !== y.id ||
      x.action !== y.action ||
      x.at !== y.at ||
      x.qty !== y.qty ||
      x.priceCents !== y.priceCents ||
      x.feeCents !== y.feeCents
    ) {
      return false;
    }
  }
  return true;
}

function legsEqual(a: Trade["legs"], b: Trade["legs"]): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (
      x.symbol !== y.symbol ||
      x.side !== y.side ||
      !executionsEqual(x.executions, y.executions)
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Merge a freshly parsed IBKR trade into its stored counterpart. Broker
 * facts (executions, legs, strategy, side, market) follow the fresh parse —
 * this is how an open trade picks up its closing executions on a later sync.
 * Journal fields the user added locally (notes, tags, confidence, target/stop)
 * are kept.
 */
function mergeIbkrTrade(stored: Trade, parsed: Trade): Trade {
  if (
    executionsEqual(stored.executions, parsed.executions) &&
    legsEqual(stored.legs, parsed.legs) &&
    stored.strategy === parsed.strategy &&
    stored.side === parsed.side &&
    stored.market === parsed.market &&
    stored.accountId === parsed.accountId &&
    stored.symbol === parsed.symbol &&
    stored.currency === parsed.currency
  ) {
    return stored; // unchanged — keep the reference, avoid re-renders
  }
  return {
    ...stored,
    accountId: parsed.accountId,
    // Symbol + currency are broker facts too — a re-parse may map a bare
    // pre-currency-support symbol ("DRAM") onto its Yahoo form ("DRAM.L").
    symbol: parsed.symbol,
    currency: parsed.currency,
    side: parsed.side,
    market: parsed.market,
    legs: parsed.legs,
    strategy: parsed.strategy,
    executions: parsed.executions,
  };
}

/** Detected base currency for one raw IBKR account id, falling back to the
 *  statement-level detection ("" key) or any detected value. */
function detectedBaseCurrency(
  byAccount: Record<string, string>,
  rawId: string,
): string | undefined {
  if (Object.hasOwn(byAccount, rawId)) return byAccount[rawId];
  if (Object.hasOwn(byAccount, "")) return byAccount[""];
  return Object.values(byAccount)[0];
}

/** Earliest execution timestamp across a parsed pull — the start of the
 *  span the Flex window actually covers. null when the pull has no trades. */
/**
 * Drop stored IBKR trades a fresh statement makes obsolete. The pull is
 * authoritative for trades it fully covers: a trade whose fills ALL fall
 * inside the statement window but which the fresh parse no longer produces is
 * stale (another sub-account's leftover, an older parser's mistake). On
 * `replace` (re-import) every fully-covered trade goes and is rebuilt from the
 * pull. Trades opened before the window are always KEPT — the statement can't
 * reproduce them (their opening fill is outside it), and a narrow query must
 * never erase history. Other accounts and non-IBKR trades are untouched.
 */
export function reconcileIbkrTrades(
  existing: Trade[],
  fresh: Trade[],
  opts: { accountId: string; windowStart: string | null; replace: boolean },
): Trade[] {
  const { accountId, windowStart, replace } = opts;
  if (windowStart == null) return existing;
  const freshIds = new Set(fresh.map((t) => t.id));
  return existing.filter((t) => {
    const covered =
      t.source === "ibkr" &&
      t.accountId === accountId &&
      t.executions.length > 0 &&
      t.executions.every((e) => e.at >= windowStart);
    return !(covered && (replace || !freshIds.has(t.id)));
  });
}

function pullWindowStart(trades: Trade[]): string | null {
  let min: string | null = null;
  for (const t of trades) {
    for (const e of t.executions) {
      if (min == null || e.at < min) min = e.at;
    }
  }
  return min;
}

// Daily closes move once a day, but the *last* point is the live quote during
// market hours — 15 min keeps the headline value honest without hammering Yahoo.
const STALE_MS = 15 * 60 * 1000;
// Intraday bars grow throughout the session; refresh more eagerly.
const INTRADAY_STALE_MS = 5 * 60 * 1000;

/** Replace or append the quote day's point with a live mark (dollars). */
function withLiveMark(points: PricePoint[], mark: number, time = new Date().toISOString().slice(0, 10)): PricePoint[] {
  const last = points[points.length - 1];
  if (last && last.time > time) return points;
  if (last && last.time === time) return [...points.slice(0, -1), { time, value: mark }];
  return [...points, { time, value: mark }];
}

function isFresh(entry: PriceEntry | undefined): boolean {
  return (
    entry?.status === "ready" &&
    entry.fetchedAt != null &&
    Date.now() - entry.fetchedAt < STALE_MS
  );
}

export const useStore = create<StoreState>()(
  persist(
    (set, get) => ({
      // Start empty: a brand-new user lands on the landing page and chooses
      // demo data or an empty portfolio. Demo seeds load on demand via
      // seedDemoData(); existing users keep their data (migrate sets onboarded).
      accounts: [],
      holdings: [],
      weeklyPnl: [],
      selectedAccountId: ALL_ACCOUNTS,
      trades: [],
      setups: [],
      notes: [],
      watchlist: [],
      reviewLabels: DEFAULT_REVIEW_LABELS,
      reviews: {},
      deletedTradeIds: [],
      journalRange: DEFAULT_DATE_RANGE,
      calendarMonth: firstOfThisMonthISO(),
      ibkrConnections: [],
      toasts: [],
      prices: {},
      intraday: {},
      optionPrices: {},
      navHistory: {},
      cashFlows: {},
      marketDataToken: null,
      lastSyncAt: null,
      syncing: false,
      syncingAll: false,
      onboarded: false,

      loadPrice: async (symbol, opts) => {
        // Option (OCC) symbols have no Yahoo daily history — they'd just 404.
        // Their value comes from the broker mark on the holding instead.
        if (parseOccSymbol(symbol)) return;
        const cur = get().prices[symbol];
        if (cur?.status === "loading") return;
        if (!opts?.force && isFresh(cur)) return;
        const epoch = storeEpoch;

        set((s) => ({
          prices: {
            ...s.prices,
            [symbol]: { points: cur?.points ?? [], status: "loading" },
          },
        }));

        try {
          const daily = await fetchYahooDaily(symbol, "2y");
          if (epoch !== storeEpoch) return;
          set((s) => ({
            prices: {
              ...s.prices,
              [symbol]: {
                points: daily.points,
                status: "ready",
                fetchedAt: Date.now(),
                ...(daily.currency ? { currency: daily.currency } : {}),
              },
            },
          }));
        } catch (err) {
          if (epoch !== storeEpoch) return;
          set((s) => ({
            prices: {
              ...s.prices,
              [symbol]: {
                points: cur?.points ?? [],
                status: "error",
                error: err instanceof Error ? err.message : String(err),
              },
            },
          }));
        }
      },

      loadIntraday: async (symbol, startKey, endKey = startKey) => {
        // Keyed by resolved request, not date window — windows that map to
        // the same Yahoo call share one entry (see intradayCacheKey).
        const key = intradayCacheKey(symbol, startKey);
        const cur = get().intraday[key];
        if (cur?.status === "loading") return;
        if (
          cur?.status === "ready" &&
          cur.fetchedAt &&
          Date.now() - cur.fetchedAt < INTRADAY_STALE_MS
        ) {
          return;
        }
        const epoch = storeEpoch;
        set((s) => ({
          intraday: {
            ...s.intraday,
            [key]: { points: cur?.points ?? null, status: "loading" },
          },
        }));
        try {
          const points = await fetchYahooIntraday(symbol, startKey, endKey);
          if (epoch !== storeEpoch) return;
          set((s) => ({
            intraday: {
              ...s.intraday,
              [key]: { points, status: "ready", fetchedAt: Date.now() },
            },
          }));
        } catch (err) {
          if (epoch !== storeEpoch) return;
          set((s) => ({
            intraday: {
              ...s.intraday,
              [key]: {
                points: null,
                status: "error",
                error: err instanceof Error ? err.message : String(err),
              },
            },
          }));
        }
      },

      loadOptionPrice: async (symbol) => {
        // Options only — equities go through loadPrice/Yahoo. This is the seam
        // that keeps the journal/closed-trade path from ever calling MarketData.
        if (!parseOccSymbol(symbol)) return;

        const cur = get().optionPrices[symbol];
        if (isFresh(cur) || cur?.status === "loading") return;

        // No token → calm "Add token →" state, no network call. The app stays
        // fully functional; only the live mark + chart are gated.
        const token = get().marketDataToken;
        if (!token) {
          set((s) => ({
            optionPrices: {
              ...s.optionPrices,
              [symbol]: { points: [], status: "error", errorKind: "no-token" },
            },
          }));
          return;
        }
        const epoch = storeEpoch;

        set((s) => ({
          optionPrices: {
            ...s.optionPrices,
            [symbol]: { points: cur?.points ?? [], status: "loading" },
          },
        }));

        // ~1y of EOD history; `to` is exclusive, so push it a day past today to
        // include the most recent close (the current mark).
        const now = new Date();
        const toDate = new Date(now);
        toDate.setDate(toDate.getDate() + 1);
        const fromDate = new Date(now);
        fromDate.setFullYear(fromDate.getFullYear() - 1);
        const from = fromDate.toISOString().slice(0, 10);
        const to = toDate.toISOString().slice(0, 10);

        try {
          const [history, live] = await Promise.all([
            optionsPriceProvider.getHistory(symbol, token, from, to),
            // History is end-of-day only — mid-session its last point is the
            // previous close, which left today's option moves out of the
            // account value and day P&L. Top it up with the current mark.
            optionsPriceProvider.getQuote(symbol, token).catch(() => null),
          ]);
          if (epoch !== storeEpoch) return;
          const points = live ? withLiveMark(history, live.markCents / 100, live.time) : history;
          set((s) => ({
            optionPrices: {
              ...s.optionPrices,
              [symbol]: { points, status: "ready", fetchedAt: Date.now() },
            },
          }));
        } catch (err) {
          if (epoch !== storeEpoch) return;
          // Renamed/adjusted contract after a corporate action → not-found.
          // We do not try to resolve symbol changes here.
          const errorKind: OptionPriceErrorKind =
            err instanceof OptionsNotFoundError ? "not-found" : "fetch";
          set((s) => ({
            optionPrices: {
              ...s.optionPrices,
              [symbol]: {
                points: cur?.points ?? [],
                status: "error",
                errorKind,
                error: err instanceof Error ? err.message : String(err),
              },
            },
          }));
        }
      },

      setMarketDataToken: (token) => {
        const next = token?.trim() || null;
        // Clearing or changing the token invalidates any cached no-token / error
        // states so the next view re-attempts cleanly.
        set((s) => ({
          marketDataToken: next,
          optionPrices: Object.fromEntries(
            Object.entries(s.optionPrices).filter(([, e]) => e.status === "ready"),
          ),
        }));
      },

      refreshAll: async (opts) => {
        if (get().syncing && !opts?.force) return;
        const epoch = storeEpoch;
        set({ syncing: true });
        try {
          // Unique, Yahoo-priceable equities only — skip OCC option contracts
          // and non-stock broker instruments (e.g. futures like `ES`, which
          // would collide with unrelated Yahoo equity tickers).
          const symbols = [
            ...new Set(
              [
                ...get()
                  .holdings.filter((h) => h.market == null || h.market === "STOCK")
                  .map((h) => h.symbol),
                ...get().watchlist.map((w) => w.symbol),
              ].filter((s) => parseOccSymbol(s) == null),
            ),
          ];
          // Eagerly prefetch live marks for open option positions too. The
          // freshness guard avoids redundant hits and the no-token case
          // short-circuits without a network call.
          const optionSymbols = [
            ...new Set(
              get()
                .holdings.map((h) => h.symbol)
                .filter((s) => parseOccSymbol(s) != null),
            ),
          ];
          await Promise.allSettled([
            ...symbols.map((s) => get().loadPrice(s, { force: opts?.force })),
            ...optionSymbols.map((s) => get().loadOptionPrice(s)),
          ]);
          if (epoch !== storeEpoch) return;
          // FX pairs AFTER the equity fetches settle: a manual holding's quote
          // currency is inferred from its Yahoo response, so the pairs the
          // conversion needs are only fully known now.
          await get().loadFxPairs();
          if (epoch !== storeEpoch) return;
          // lastSyncAt also nudges the intraday reconstruction (its load effect
          // keys on it), so charts re-pull bars after an explicit sync.
          set({ lastSyncAt: Date.now() });
        } finally {
          if (epoch === storeEpoch) set({ syncing: false });
        }
      },

      syncAll: async (opts) => {
        if (get().syncingAll) return;
        set({ syncingAll: true });
        try {
          const { accounts, pushToast } = get();
          const scoped = opts?.accountId
            ? accounts.filter((a) => a.id === opts.accountId)
            : accounts;
          const now = Date.now();
          const connIds = scoped
            .map((a) => a.flexConnectionId)
            .filter((id): id is string => Boolean(id))
            .filter((id) => {
              if (!opts?.quiet) return true;
              const c = get().ibkrConnections.find((x) => x.id === id);
              const last = c?.lastAttemptAt ?? c?.lastSyncAt ?? null;
              return last == null || now - last > AUTO_SYNC_MIN_INTERVAL_MS;
            });
          if (connIds.length > 0 && !opts?.quiet) {
            pushToast({
              key: "sync:progress",
              kind: "info",
              title:
                connIds.length === 1
                  ? "Syncing from IBKR…"
                  : `Syncing ${connIds.length} accounts from IBKR…`,
              body: "Pulling trades, positions & cash — can take up to a minute.",
              duration: 4000,
            });
          }
          // IBKR pulls and the price refresh run concurrently; each pull
          // pushes its own result toast.
          await Promise.allSettled([
            ...connIds.map((id) => get().syncIbkrConnection(id, { quiet: opts?.quiet })),
            // A button press re-pulls every price; automatic (quiet) syncs only
            // fetch what's stale, so switching accounts or tabs stays cheap.
            get().refreshAll({ force: !opts?.quiet }),
          ]);
          if (connIds.length > 0) {
            // Second pass (freshness-guarded, so only new symbols hit the
            // network): positions the pulls just added need marks + FX.
            await get().refreshAll();
          } else if (!opts?.quiet) {
            pushToast({ kind: "info", title: "Prices updated", duration: 2500 });
          }
        } finally {
          set({ syncingAll: false });
        }
      },

      loadFxPairs: async () => {
        const s = get();
        const fxSymbols = fxPairsNeeded(
          s.holdings,
          s.trades,
          s.accounts,
          portfolioBaseOf(s.accounts),
          s.prices,
        );
        await Promise.allSettled(fxSymbols.map((sym) => get().loadPrice(sym)));
      },

      // ---------- accounts ----------

      setSelectedAccount: (id) => set({ selectedAccountId: id }),

      addAccount: (input) => {
        const id = genId("acct");
        const now = new Date().toISOString();
        const used = new Set(get().accounts.map((a) => a.color));
        const color =
          input.color ?? ACCOUNT_COLORS.find((c) => !used.has(c)) ?? ACCOUNT_COLORS[0];
        set((s) => ({
          accounts: [
            ...s.accounts,
            {
              id,
              name: input.name.trim() || "New account",
              color,
              cashCents: input.cashCents ?? 0,
              netContributionsCents: input.netContributionsCents ?? 0,
              flexConnectionId: input.flexConnectionId,
              primaryUse: input.primaryUse,
              ...(input.baseCurrency ? { baseCurrency: input.baseCurrency } : {}),
              ...(input.trackFrom ? { trackFrom: input.trackFrom } : {}),
              createdAt: now,
              updatedAt: now,
              source: input.source ?? "manual",
            },
          ],
        }));
        return id;
      },

      updateAccount: (id, patch) => {
        const prevBase = get().accounts.find((a) => a.id === id)?.baseCurrency;
        set((s) => ({
          accounts: s.accounts.map((a) =>
            a.id === id
              ? {
                  ...a,
                  ...(patch.name != null ? { name: patch.name.trim() || a.name } : {}),
                  ...(patch.color != null ? { color: patch.color } : {}),
                  ...(patch.cashCents != null ? { cashCents: patch.cashCents } : {}),
                  ...(patch.netContributionsCents != null
                    ? { netContributionsCents: patch.netContributionsCents }
                    : {}),
                  // flexConnectionId is settable to a string or explicitly null/undefined
                  // (to unlink), so respect the key's presence rather than non-null.
                  ...("flexConnectionId" in patch
                    ? { flexConnectionId: patch.flexConnectionId }
                    : {}),
                  ...("primaryUse" in patch ? { primaryUse: patch.primaryUse } : {}),
                  ...(patch.baseCurrency != null
                    ? { baseCurrency: patch.baseCurrency }
                    : {}),
                  ...("trackFrom" in patch
                    ? { trackFrom: patch.trackFrom || undefined }
                    : {}),
                  updatedAt: new Date().toISOString(),
                }
              : a,
          ),
        }));
        if (patch.baseCurrency != null && patch.baseCurrency !== prevBase) {
          void get().loadFxPairs();
        }
      },

      resetAccount: (id) =>
        set((s) => {
          const droppedTradeIds = new Set(
            s.trades.filter((t) => t.accountId === id).map((t) => t.id),
          );
          return {
            trades: s.trades.filter((t) => t.accountId !== id),
            holdings: s.holdings.filter((h) => h.accountId !== id),
            setups: s.setups.filter((sp) => sp.accountId !== id),
            reviews: Object.fromEntries(
              Object.entries(s.reviews).filter(([k]) => !droppedTradeIds.has(k)),
            ),
            deletedTradeIds: s.deletedTradeIds.filter((tid) => !droppedTradeIds.has(tid)),
            navHistory: Object.fromEntries(
              Object.entries(s.navHistory).filter(([k]) => k !== id),
            ),
            cashFlows: Object.fromEntries(Object.entries(s.cashFlows).filter(([k]) => k !== id)),
            accounts: s.accounts.map((a) =>
              a.id === id
                ? { ...a, cashCents: 0, updatedAt: new Date().toISOString() }
                : a,
            ),
          };
        }),

      removeAccount: (id) => {
        const target = get().accounts.find((a) => a.id === id);
        const connId = target?.flexConnectionId;
        const stillReferenced =
          connId != null &&
          get().accounts.some((a) => a.id !== id && a.flexConnectionId === connId);
        if (connId && !stillReferenced) abortSync(connId);
        set((s) => {
          const droppedTradeIds = new Set(
            s.trades.filter((t) => t.accountId === id).map((t) => t.id),
          );
          return {
            // Cascade: drop the account, everything scoped to it, and any
            // now-unreferenced IBKR credentials so tokens aren't left behind.
            accounts: s.accounts.filter((a) => a.id !== id),
            ibkrConnections:
              connId && !stillReferenced
                ? s.ibkrConnections.filter((c) => c.id !== connId)
                : s.ibkrConnections,
            holdings: s.holdings.filter((h) => h.accountId !== id),
            trades: s.trades.filter((t) => t.accountId !== id),
            setups: s.setups.filter((sp) => sp.accountId !== id),
            notes: s.notes.filter((n) => n.accountId !== id),
            reviews: Object.fromEntries(
              Object.entries(s.reviews).filter(([k]) => !droppedTradeIds.has(k)),
            ),
            deletedTradeIds: s.deletedTradeIds.filter((tid) => !droppedTradeIds.has(tid)),
            navHistory: Object.fromEntries(
              Object.entries(s.navHistory).filter(([k]) => k !== id),
            ),
            cashFlows: Object.fromEntries(Object.entries(s.cashFlows).filter(([k]) => k !== id)),
            // If it was the active scope, fall back to the roll-up.
            selectedAccountId:
              s.selectedAccountId === id ? ALL_ACCOUNTS : s.selectedAccountId,
          };
        });
      },

      // ---------- holdings ----------

      addHolding: (input) => {
        set((s) => {
          const exists = s.holdings.some(
            (h) => h.accountId === input.accountId && h.symbol === input.symbol,
          );
          if (exists) {
            // Same ticker already held — treat as a correction (overwrite).
            return {
              holdings: s.holdings.map((h) =>
                h.accountId === input.accountId && h.symbol === input.symbol
                  ? {
                      ...h,
                      qty: input.qty,
                      avgCostCents: input.avgCostCents,
                      name: input.name?.trim() || h.name,
                    }
                  : h,
              ),
            };
          }
          return {
            holdings: [
              ...s.holdings,
              {
                symbol: input.symbol.trim(),
                name: input.name?.trim() || input.symbol.trim(),
                accountId: input.accountId,
                qty: input.qty,
                avgCostCents: input.avgCostCents,
                source: "manual",
              },
            ],
          };
        });
        // Kick off the price fetch right away (plus any FX pair its quote
        // currency needs) — otherwise the new row sits on "—" until the
        // next page-mount refreshAll.
        const sym = input.symbol.trim();
        if (!parseOccSymbol(sym)) {
          void get()
            .loadPrice(sym)
            .then(() => get().loadFxPairs());
        }
      },

      updateHolding: (accountId, symbol, patch) => {
        set((s) => ({
          holdings: s.holdings.map((h) =>
            h.accountId === accountId && h.symbol === symbol
              ? {
                  ...h,
                  ...(patch.symbol != null ? { symbol: patch.symbol.trim() } : {}),
                  // A retargeted ticker may point at a different listing —
                  // drop the stored currency and let the Yahoo quote
                  // currency re-infer it (holdingCurrencyOf).
                  ...(patch.symbol != null && patch.symbol.trim() !== h.symbol
                    ? { currency: undefined }
                    : {}),
                  ...(patch.name != null ? { name: patch.name.trim() || h.name } : {}),
                  ...(patch.qty != null ? { qty: patch.qty } : {}),
                  ...(patch.avgCostCents != null ? { avgCostCents: patch.avgCostCents } : {}),
                }
              : h,
          ),
        }));
        // A retargeted ticker needs its series (and possibly a new FX pair).
        const next = patch.symbol?.trim();
        if (next && next !== symbol && !parseOccSymbol(next)) {
          void get()
            .loadPrice(next)
            .then(() => get().loadFxPairs());
        }
      },

      removeHolding: (accountId, symbol) =>
        set((s) => ({
          holdings: s.holdings.filter(
            (h) => !(h.accountId === accountId && h.symbol === symbol),
          ),
        })),

      addTrade: (t) =>
        set((s) => {
          // First non-demo addition (no real trades yet) graduates the
          // journal from sample data → silently clear the demo seed.
          // Once any real trade exists, this skip lets the user restore
          // demos and keep adding without losing them again.
          const hasReal = s.trades.some((x) => x.source !== "demo");
          if (t.source && t.source !== "demo" && !hasReal) {
            return {
              trades: [t, ...s.trades.filter((x) => x.source !== "demo")],
            };
          }
          return { trades: [t, ...s.trades] };
        }),
      updateTrade: (id, patch) =>
        set((s) => ({
          trades: s.trades.map((t) => (t.id === id ? { ...t, ...patch } : t)),
        })),
      deleteTrade: (id) =>
        set((s) => {
          const t = s.trades.find((x) => x.id === id);
          return {
            trades: s.trades.filter((x) => x.id !== id),
            // An IBKR trade would come straight back on the next sync —
            // remember the deletion.
            deletedTradeIds:
              t?.source === "ibkr" && !s.deletedTradeIds.includes(id) ? [...s.deletedTradeIds, id] : s.deletedTradeIds,
          };
        }),

      addSetup: (sp) => set((s) => ({ setups: [sp, ...s.setups] })),
      updateSetup: (id, patch) =>
        set((s) => ({
          setups: s.setups.map((sp) => (sp.id === id ? { ...sp, ...patch } : sp)),
        })),
      deleteSetup: (id) =>
        set((s) => ({ setups: s.setups.filter((sp) => sp.id !== id) })),

      addNote: (n) => set((s) => ({ notes: [n, ...s.notes] })),
      updateNote: (id, patch) =>
        set((s) => ({
          notes: s.notes.map((n) => {
            if (n.id !== id) return n;
            const next = { ...n, ...patch, updatedAt: new Date().toISOString() };
            if (patch.body != null) {
              const { symbols, tags } = extractNoteTokens(patch.body);
              next.symbols = symbols;
              next.tags = tags;
            }
            return next;
          }),
        })),
      deleteNote: (id) =>
        set((s) => ({ notes: s.notes.filter((n) => n.id !== id) })),

      setJournalRange: (key) => set({ journalRange: key }),
      setCalendarMonth: (iso) => set({ calendarMonth: iso }),

      clearDemoTrades: () =>
        set((s) => ({ trades: s.trades.filter((t) => t.source !== "demo") })),
      clearDemoForAccount: (accountId) =>
        set((s) => ({
          trades: s.trades.filter(
            (t) => !(t.source === "demo" && t.accountId === accountId),
          ),
          holdings: s.holdings.filter(
            (h) => !(h.source === "demo" && h.accountId === accountId),
          ),
          setups: s.setups.filter((sp) => !(DEMO_SETUP_IDS.has(sp.id) && sp.accountId === accountId)),
        })),

      clearNonIbkrForAccount: (accountId) =>
        set((s) => ({
          trades: s.trades.filter((t) => !(t.accountId === accountId && t.source !== "ibkr")),
          holdings: s.holdings.filter((h) => !(h.accountId === accountId && h.source !== "ibkr")),
          setups: s.setups.filter((sp) => !(DEMO_SETUP_IDS.has(sp.id) && sp.accountId === accountId)),
        })),
      restoreDemoTrades: () =>
        set((s) => {
          const existing = new Set(s.trades.map((t) => t.id));
          const fresh = tradesSeed.filter((t) => !existing.has(t.id));
          return { trades: [...s.trades, ...fresh] };
        }),

      clearDemoPortfolio: () =>
        set((s) => ({
          accounts: s.accounts.filter((a) => a.source !== "demo"),
          holdings: s.holdings.filter((h) => h.source !== "demo"),
          watchlist: s.watchlist.filter((w) => w.source !== "demo"),
        })),
      restoreDemoPortfolio: () =>
        set((s) => {
          const existingAccountIds = new Set(s.accounts.map((a) => a.id));
          const existingHoldingKeys = new Set(
            s.holdings.map((h) => `${h.accountId}|${h.symbol}`),
          );
          const freshAccounts = accountsSeed.filter(
            (a) => !existingAccountIds.has(a.id),
          );
          const freshHoldings = holdingsSeed.filter(
            (h) => !existingHoldingKeys.has(`${h.accountId}|${h.symbol}`),
          );
          return {
            accounts: [...s.accounts, ...freshAccounts],
            holdings: [...s.holdings, ...freshHoldings],
          };
        }),

      seedDemoData: () =>
        set((s) => {
          const accountIds = new Set(s.accounts.map((a) => a.id));
          const holdingKeys = new Set(
            s.holdings.map((h) => `${h.accountId}|${h.symbol}`),
          );
          const tradeIds = new Set(s.trades.map((t) => t.id));
          const setupIds = new Set(s.setups.map((x) => x.id));
          return {
            accounts: [
              ...s.accounts,
              ...accountsSeed.filter((a) => !accountIds.has(a.id)),
            ],
            holdings: [
              ...s.holdings,
              ...holdingsSeed.filter(
                (h) => !holdingKeys.has(`${h.accountId}|${h.symbol}`),
              ),
            ],
            trades: [...s.trades, ...tradesSeed.filter((t) => !tradeIds.has(t.id))],
            setups: [...s.setups, ...setupsSeed.filter((x) => !setupIds.has(x.id))],
            weeklyPnl: s.weeklyPnl.length ? s.weeklyPnl : weeklyPnlSeed,
            watchlist: s.watchlist.length ? s.watchlist : watchlistSeed(),
            onboarded: true,
          };
        }),

      setTradeReview: (tradeId, patch) =>
        set((s) => {
          const prev = s.reviews[tradeId] ?? { labelIds: [], note: "" };
          return { reviews: { ...s.reviews, [tradeId]: { ...prev, ...patch } } };
        }),

      addReviewLabel: (label) => {
        const id = genId("lbl");
        set((s) => ({ reviewLabels: [...s.reviewLabels, { ...label, id }] }));
        return id;
      },

      updateReviewLabel: (id, patch) =>
        set((s) => ({
          reviewLabels: s.reviewLabels.map((l) => (l.id === id ? { ...l, ...patch } : l)),
        })),

      removeReviewLabel: (id) =>
        set((s) => ({
          reviewLabels: s.reviewLabels.filter((l) => l.id !== id),
          reviews: Object.fromEntries(
            Object.entries(s.reviews).map(([k, r]) => [k, { ...r, labelIds: r.labelIds.filter((x) => x !== id) }]),
          ),
        })),

      addToWatchlist: ({ symbol, name }) => {
        const sym = symbol.trim().toUpperCase();
        if (!sym || get().watchlist.some((w) => w.symbol === sym)) return;
        const item: WatchItem = {
          symbol: sym,
          ...(name ? { name } : {}),
          addedAt: new Date().toISOString().slice(0, 10),
          source: "manual",
        };
        set((s) => ({ watchlist: [item, ...s.watchlist] }));
        void get().loadPrice(sym);
      },

      removeFromWatchlist: (symbol) =>
        set((s) => ({ watchlist: s.watchlist.filter((w) => w.symbol !== symbol) })),

      completeOnboarding: () => set({ onboarded: true }),

      clearAllData: () => {
        storeEpoch++;
        abortAllSyncs();
        for (const k of EXTRA_STORAGE_KEYS) safeLocalStorage.removeItem(k);
        set({
          accounts: [],
          holdings: [],
          weeklyPnl: [],
          selectedAccountId: ALL_ACCOUNTS,
          trades: [],
          setups: [],
          notes: [],
          watchlist: [],
          reviewLabels: DEFAULT_REVIEW_LABELS,
          reviews: {},
          deletedTradeIds: [],
          journalRange: DEFAULT_DATE_RANGE,
          calendarMonth: firstOfThisMonthISO(),
          ibkrConnections: [],
          toasts: [],
          prices: {},
          intraday: {},
          optionPrices: {},
          navHistory: {},
          cashFlows: {},
          marketDataToken: null,
          lastSyncAt: null,
          syncing: false,
          syncingAll: false,
          // Drop straight back to the first-run landing page.
          onboarded: false,
        });
      },

      // ---------- IBKR (multi-connection) ----------

      addIbkrConnection: (label) => {
        const id = `ibkr-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
        set((s) => ({
          ibkrConnections: [
            ...s.ibkrConnections,
            {
              id,
              label: label.trim() || "New connection",
              token: "",
              queryId: "",
              lastSyncAt: null,
              status: "idle",
              error: null,
              lastSummary: null,
            },
          ],
        }));
        return id;
      },
      updateIbkrConnection: (id, patch) =>
        set((s) => ({
          ibkrConnections: s.ibkrConnections.map((c) =>
            c.id === id
              ? {
                  ...c,
                  ...(patch.label != null ? { label: patch.label.trim() || c.label } : {}),
                  ...(patch.token != null ? { token: patch.token.trim() } : {}),
                  ...(patch.queryId != null ? { queryId: patch.queryId.trim() } : {}),
                }
              : c,
          ),
        })),
      removeIbkrConnection: (id) => {
        abortSync(id);
        set((s) => ({
          ibkrConnections: s.ibkrConnections.filter((c) => c.id !== id),
          // Unlink any account this connection fed; the account + its trades stay.
          accounts: s.accounts.map((a) =>
            a.flexConnectionId === id ? { ...a, flexConnectionId: undefined } : a,
          ),
        }));
      },

      importIbkrXml: (xml, targetAccountId) => {
        const result = parseFlexXml(xml);
        // Stamp each parsed trade with a real Picofolio Account.id. When a
        // target is given (paste-into-account flow), use it. Otherwise ensure
        // one account per distinct raw IBKR account id so trades never orphan.
        const ensureImportAccountId = (rawId: string): string => {
          const name = rawId ? `IBKR ${rawId}` : "Imported";
          const existing = get().accounts.find((a) => a.name === name);
          if (existing) return existing.id;
          return get().addAccount({ name, source: "ibkr" });
        };
        const resolve = (rawId: string) =>
          targetAccountId ?? ensureImportAccountId(rawId);

        // Base currency: fill-if-unset so a Settings override survives imports.
        const fillBaseCurrency = (accId: string, rawId: string) => {
          const detected = detectedBaseCurrency(result.baseCurrencyByAccount, rawId);
          const account = get().accounts.find((a) => a.id === accId);
          if (detected && account && account.baseCurrency == null) {
            get().updateAccount(accId, { baseCurrency: detected });
          }
        };
        for (const rawId of [...result.accountIds, ""]) {
          if (targetAccountId || rawId) fillBaseCurrency(resolve(rawId), rawId);
        }

        const stamped = result.trades.map((t) => ({
          ...t,
          accountId: resolve(t.accountId),
        }));
        const parsedById = new Map(stamped.map((t) => [t.id, t]));
        const existingIds = new Set(get().trades.map((t) => t.id));
        const deletedIds = new Set(get().deletedTradeIds);
        const fresh = stamped.filter((t) => !existingIds.has(t.id) && !deletedIds.has(t.id));
        if (stamped.length > 0) {
          set((s) => {
            const hadReal = s.trades.some((t) => t.source !== "demo");
            // Upsert: refresh already-imported trades from the new parse —
            // moves them onto the resolved account AND picks up executions
            // that closed a previously-open position. Journal fields stay.
            let base = s.trades.map((t) => {
              const p = parsedById.get(t.id);
              return p ? mergeIbkrTrade(t, p) : t;
            });
            if (!hadReal) base = base.filter((t) => t.source !== "demo");
            return { trades: [...fresh, ...base] };
          });
        }

        // Open positions → holdings. Gate on section presence (not length > 0)
        // so going 100% cash clears previously-held positions.
        const hasOpenPositions = !result.missingSections.includes("Open Positions");
        const hasCashReport = !result.missingSections.includes("Cash Report");
        if (hasOpenPositions) {
          const byAccount = new Map<string, ParsedPosition[]>();
          if (targetAccountId) {
            byAccount.set(targetAccountId, []);
          } else {
            for (const rawId of result.accountIds) {
              byAccount.set(resolve(rawId), []);
            }
          }
          for (const p of result.positions) {
            const accId = resolve(p.accountId);
            const arr = byAccount.get(accId) ?? [];
            arr.push(p);
            byAccount.set(accId, arr);
          }
          set((s) => {
            // Only replace IBKR holdings in the target account(s) — never touch
            // other accounts' holdings that happen to share a ticker.
            const stale = (h: Holding) =>
              h.source === "ibkr" &&
              (targetAccountId
                ? h.accountId === targetAccountId
                : byAccount.has(h.accountId));
            let holdings = s.holdings.filter((h) => !stale(h));
            for (const [accId, ps] of byAccount) {
              holdings = [...holdings, ...buildIbkrHoldings(accId, ps)];
            }
            return { holdings };
          });
        }
        if (hasCashReport) {
          if (targetAccountId) {
            get().updateAccount(targetAccountId, { cashCents: result.cashCents });
          } else {
            const cashByResolved = new Map<string, number>();
            for (const [rawId, cents] of Object.entries(result.cashByAccount)) {
              const accId = resolve(rawId);
              cashByResolved.set(accId, (cashByResolved.get(accId) ?? 0) + cents);
            }
            for (const [accId, cents] of cashByResolved) {
              get().updateAccount(accId, { cashCents: cents });
            }
          }
        }

        // Daily NAV rows → per-resolved-account history.
        if (result.nav.length > 0) {
          const navByAccount = new Map<string, ParsedNavPoint[]>();
          for (const n of result.nav) {
            const accId = resolve(n.accountId);
            const arr = navByAccount.get(accId) ?? [];
            arr.push(n);
            navByAccount.set(accId, arr);
          }
          set((s) => {
            const navHistory = { ...s.navHistory };
            for (const [accId, rows] of navByAccount) {
              navHistory[accId] = mergeNavHistory(navHistory[accId], rows);
            }
            return { navHistory };
          });
        }
        // Deposits/withdrawals/transfers → per-resolved-account flow record.
        if (result.hasCashFlowData) {
          const flowsByAccount = new Map<string, ParsedCashFlow[]>();
          for (const id of new Set([...result.nav.map((n) => n.accountId), ...result.cashFlows.map((f) => f.accountId)])) {
            flowsByAccount.set(resolve(id), flowsByAccount.get(resolve(id)) ?? []);
          }
          for (const f of result.cashFlows) flowsByAccount.get(resolve(f.accountId))!.push(f);
          set((s) => {
            const cashFlows = { ...s.cashFlows };
            for (const [accId, rows] of flowsByAccount) cashFlows[accId] = mergeCashFlows(cashFlows[accId], rows, result.periodFrom);
            return { cashFlows };
          });
        }
        // Same expired-option clean-up as a sync (see closeExpiredOptions).
        {
          const touched = new Set(result.trades.map((t) => resolve(t.accountId ?? "")));
          const held = new Set(get().holdings.map((h) => `${h.accountId}|${h.symbol}`));
          let trades = get().trades;
          let closedTotal = 0;
          for (const accountId of touched) {
            const r = closeExpiredOptions(trades, {
              accountId,
              heldSymbols: new Set([...held].filter((k) => k.startsWith(`${accountId}|`)).map((k) => k.slice(accountId.length + 1))),
              windowStart: result.periodFrom,
            });
            trades = r.trades;
            closedTotal += r.closed;
          }
          if (closedTotal > 0) set({ trades });
        }
        // Imported positions/trades may introduce currencies whose FX pairs
        // aren't loaded yet — fetch them so conversions don't sit on "—".
        void get().loadFxPairs();
        return {
          added: fresh.length,
          skipped: result.trades.length - fresh.length,
          warnings: result.warnings,
        };
      },

      syncIbkrConnection: async (id, opts) => {
        const replace = opts?.replace ?? false;
        const quiet = opts?.quiet ?? false;
        const conn = get().ibkrConnections.find((c) => c.id === id);
        const { pushToast } = get();
        if (!conn) return;
        if (conn.status === "sending" || conn.status === "polling") return;

        const patch = (p: Partial<IbkrConnection>) =>
          set((s) => ({
            ibkrConnections: s.ibkrConnections.map((c) =>
              c.id === id ? { ...c, ...p } : c,
            ),
          }));

        if (!conn.token || !conn.queryId) {
          patch({ status: "error", error: "Missing token or Query ID" });
          pushToast({
            key: `sync:${conn.id}`,
            kind: "error",
            title: `${conn.label}: missing credentials`,
            body: "Add a Flex token and Query ID before syncing.",
          });
          return;
        }
        const epoch = storeEpoch;
        const linkedAtStartId = get().accounts.find((a) => a.flexConnectionId === conn.id)?.id;
        const controller = new AbortController();
        activeSyncControllers.set(id, controller);
        patch({ status: "sending", error: null, lastAttemptAt: Date.now() });
        try {
          patch({ status: "polling" });
          const xml = await fetchFlexStatement(conn.token, conn.queryId, {
            signal: controller.signal,
          });
          if (
            epoch !== storeEpoch ||
            controller.signal.aborted ||
            !get().ibkrConnections.some((c) => c.id === id)
          ) {
            return;
          }
          patch({ status: "parsing" });
          const result = parseFlexXml(xml);
          // Resolve (or lazily create + link) the Account this connection
          // feeds. If the connection was linked to an account that was deleted
          // while the sync was in flight, abort instead of resurrecting it.
          const linked = get().accounts.find((a) => a.flexConnectionId === conn.id);
          if (linkedAtStartId != null && linked == null) return;
          const accountId =
            linked?.id ??
            get().addAccount({
              name: conn.label,
              flexConnectionId: conn.id,
              source: "ibkr",
            });
          // Base currency: fill-if-unset so a Settings override is never
          // clobbered by a later sync.
          const detectedBase = detectedBaseCurrency(
            result.baseCurrencyByAccount,
            result.accountIds[0] ?? "",
          );
          const syncedAccount = get().accounts.find((a) => a.id === accountId);
          if (detectedBase && syncedAccount?.baseCurrency == null) {
            get().updateAccount(accountId, { baseCurrency: detectedBase });
          }
          const stamped = result.trades.map((t) => ({ ...t, accountId }));
          const prevById = new Map(get().trades.map((t) => [t.id, t]));
          const deletedSet = new Set(get().deletedTradeIds);
          const fresh = stamped.filter((t) => !prevById.has(t.id) && !deletedSet.has(t.id));
          // Trades whose stored copy changed executions on this pull — e.g.
          // an open position that has since closed or picked up extra fills.
          const updated = stamped.filter((t) => {
            const prev = prevById.get(t.id);
            return prev != null && !executionsEqual(prev.executions, t.executions);
          });
          const hasTradesSection = !result.missingSections.includes("Trades");
          if (hasTradesSection || stamped.length > 0) {
            set((s) => {
              const hadReal = s.trades.some((t) => t.source !== "demo");
              // Trades the user deleted stay deleted, even if IBKR sends them again.
              const deleted = new Set(s.deletedTradeIds);
              // Snapshot stored IBKR trades before reconcile so `replace: true`
              // still preserves user-authored journal fields (notes, tags, etc.).
              const storedIbkrById = new Map(
                s.trades.filter((t) => t.source === "ibkr").map((t) => [t.id, t]),
              );
              let base = reconcileIbkrTrades(s.trades, stamped, {
                accountId,
                windowStart: result.periodFrom ?? pullWindowStart(stamped),
                replace,
              });
              if (!hadReal && stamped.length > 0) {
                base = base.filter((t) => t.source !== "demo");
              }
              // Upsert: refresh broker fields on already-imported trades so an
              // open trade picks up the closing executions a later pull brings.
              const parsedById = new Map(stamped.map((t) => [t.id, t]));
              base = base.map((t) => {
                const p = t.source === "ibkr" ? parsedById.get(t.id) : undefined;
                return p ? mergeIbkrTrade(t, p) : t;
              });
              const baseIds = new Set(base.map((t) => t.id));
              const toAdd = stamped
                .filter((t) => !baseIds.has(t.id) && !deleted.has(t.id))
                .map((t) => {
                  const prev = storedIbkrById.get(t.id);
                  return prev ? mergeIbkrTrade(prev, t) : t;
                });
              return { trades: [...toAdd, ...base] };
            });
          }
          // Broker-reported daily NAV → authoritative account-value history.
          if (result.nav.length > 0) {
            set((s) => ({
              navHistory: {
                ...s.navHistory,
                [accountId]: mergeNavHistory(s.navHistory[accountId], result.nav),
              },
            }));
          }
          // Cash flows (deposits, withdrawals, sub-account transfers) — what
          // time-weighted returns take out. Transfers between two raw IBKR
          // accounts feeding this one Picofolio account cancel out here.
          if (result.hasCashFlowData) {
            set((s) => ({
              cashFlows: {
                ...s.cashFlows,
                [accountId]: mergeCashFlows(s.cashFlows[accountId], result.cashFlows, result.periodFrom),
              },
            }));
          }
          // Replace this account's IBKR positions + cash from the snapshot
          // whenever those sections exist in the statement (even when empty/flat).
          const hasOpenPositions = !result.missingSections.includes("Open Positions");
          const hasCashReport = !result.missingSections.includes("Cash Report");
          if (hasOpenPositions) {
            const ibkrHoldings = buildIbkrHoldings(accountId, result.positions);
            set((s) => ({
              holdings: [
                ...s.holdings.filter(
                  (h) => !(h.source === "ibkr" && h.accountId === accountId),
                ),
                ...ibkrHoldings,
              ],
            }));
          }
          if (hasCashReport) {
            get().updateAccount(accountId, { cashCents: result.cashCents });
          }
          // Sample data doesn't belong next to real broker data: once the
          // account syncs from IBKR, its demo trades/positions/setups go.
          const demoLeft =
            get().trades.filter((t) => t.accountId === accountId && t.source === "demo").length +
            get().holdings.filter((h) => h.accountId === accountId && h.source === "demo").length;
          if (demoLeft > 0) get().clearDemoForAccount(accountId);

          // Options that expired before the Flex window (IBKR can't report
          // those) and still read OPEN close at $0 on their expiry day.
          const held = new Set(
            get().holdings.filter((h) => h.accountId === accountId).map((h) => h.symbol),
          );
          const expiry = closeExpiredOptions(get().trades, {
            accountId,
            heldSymbols: held,
            windowStart: result.periodFrom,
          });
          if (expiry.closed > 0) set({ trades: expiry.trades });
          const summary = {
            added: fresh.length,
            skipped: result.trades.length - fresh.length - updated.length,
            warnings: result.warnings,
            accountIds: result.accountIds,
            missingSections: result.missingSections,
            tradeFieldsMissing: result.tradeFieldsMissing,
          };
          patch({
            status: "idle",
            lastSyncAt: Date.now(),
            lastSummary: summary,
          });
          // Freshly synced holdings/trades may need FX pairs the app hasn't
          // loaded yet (e.g. a first KRW position) — without this, every
          // base-converted figure stays "—" until the next full refresh.
          void get().loadFxPairs();
          // Holdings feedback: how many priceable positions landed, or a nudge
          // if the query has no Open Positions section (so the account is $0).
          const stockPositions = buildIbkrHoldings(accountId, result.positions).length;
          const navDays = new Set(result.nav.map((n) => n.time)).size;
          let posNote = hasOpenPositions
            ? `${stockPositions} position${stockPositions === 1 ? "" : "s"} updated.`
            : "No Open Positions in this query — add that section for Holdings & value.";
          if (navDays > 0) posNote += ` ${navDays} days of NAV history.`;
          if (expiry.closed > 0) {
            posNote += ` Closed ${expiry.closed} expired option${expiry.closed === 1 ? "" : "s"}.`;
          }
          if (demoLeft > 0) posNote += " Removed the sample data from this account.";
          const join = (a: string | undefined, b: string) => (a ? `${a} ${b}` : b);

          const updatedNote =
            updated.length > 0
              ? `${updated.length} updated with new executions.`
              : undefined;
          if (summary.added > 0 || updated.length > 0) {
            const headline =
              summary.added > 0
                ? `synced ${summary.added} trade${summary.added === 1 ? "" : "s"}`
                : `updated ${updated.length} trade${updated.length === 1 ? "" : "s"}`;
            pushToast({
              key: `sync:${conn.id}`,
              kind: "success",
              title: `${conn.label}: ${headline}`,
              body: join(
                summary.added > 0 ? updatedNote : undefined,
                join(
                  summary.skipped > 0 ? `Skipped ${summary.skipped} already-imported.` : undefined,
                  posNote,
                ),
              ),
              duration: 10000,
            });
          } else if (!quiet) {
            pushToast({
              key: `sync:${conn.id}`,
              kind: "info",
              title: `${conn.label}: up to date`,
              body: join(
                summary.skipped > 0
                  ? `${summary.skipped} trade${summary.skipped === 1 ? "" : "s"} already imported.`
                  : "No new trades in the Flex window.",
                posNote,
              ),
              duration: 10000,
            });
          }
        } catch (err) {
          if (
            epoch !== storeEpoch ||
            controller.signal.aborted ||
            !get().ibkrConnections.some((c) => c.id === id)
          ) {
            return;
          }
          const msg = err instanceof Error ? err.message : String(err);
          patch({ status: "error", error: msg });
          pushToast({
            key: `sync:${conn.id}`,
            kind: "error",
            title: `${conn.label}: sync failed`,
            body: msg,
          });
        } finally {
          if (activeSyncControllers.get(id) === controller) {
            activeSyncControllers.delete(id);
          }
        }
      },

      resyncIbkrConnection: async (id) => {
        // Atomic replace: fetch + parse first; only when that succeeds does the
        // account's old IBKR trades/positions get swapped for the fresh pull.
        // A failed pull (e.g. IBKR 1001) leaves existing data untouched.
        await get().syncIbkrConnection(id, { replace: true });
      },

      pushToast: (t) => {
        const key = t.key ?? `${t.kind}|${t.title}|${t.body ?? ""}`;
        const existing = get().toasts.find((x) => x.key === key);
        if (existing) {
          // Same toast again (a retry loop, repeated auto-syncs, a newer
          // status for the same connection): update it in place. An identical
          // message counts up; a changed one replaces the text and resets.
          const same = existing.title === t.title && existing.body === t.body && existing.kind === t.kind;
          const next: Toast = {
            ...t,
            id: existing.id,
            key,
            count: same ? (existing.count ?? 1) + 1 : 1,
            seq: (existing.seq ?? 0) + 1,
          };
          set((s) => ({ toasts: s.toasts.map((x) => (x.id === existing.id ? next : x)) }));
          return existing.id;
        }
        const id = `toast-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
        set((s) => ({ toasts: [...s.toasts, { ...t, id, key, count: 1, seq: 0 }].slice(-MAX_TOASTS) }));
        return id;
      },
      dismissToast: (id) =>
        set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),
    }),
    {
      name: STORE_STORAGE_KEY,
      storage: createJSONStorage(() => safeLocalStorage),
      // Persist trades + setups + price cache + IBKR credentials.
      // Persisting trades is what lets the demo seed stay cleared after a
      // real import survives a reload, and what keeps manual / synced
      // entries across sessions.
      // NOTE: IBKR token is sensitive — localStorage is fine for the PoC
      // but production needs OS keychain (Tauri) or Web Crypto encryption.
      partialize: (s) => ({
        accounts: s.accounts,
        holdings: s.holdings,
        trades: s.trades,
        setups: s.setups,
        // Additive v7 key — zustand's default shallow merge fills `notes: []`
        // for older persisted states, so no version bump/migration needed.
        notes: s.notes,
        // Additive key — the default shallow merge fills `watchlist: []`.
        watchlist: s.watchlist,
        // Additive keys — shallow merge fills the defaults for older states.
        reviewLabels: s.reviewLabels,
        reviews: s.reviews,
        deletedTradeIds: s.deletedTradeIds,
        selectedAccountId: s.selectedAccountId,
        // A "loading" entry persisted mid-flight would rehydrate as a permanent
        // block (loadPrice early-returns on loading) — freeze the symbol's
        // history forever. Demote to idle so the next view refetches.
        prices: Object.fromEntries(
          Object.entries(s.prices).map(([k, e]) => [
            k,
            e.status === "loading" ? { ...e, status: "idle" as const } : e,
          ]),
        ),
        // Cache EOD option history aggressively — it's immutable once the day
        // closes. Drop in-flight "loading" entries so a load interrupted by a
        // page close doesn't rehydrate as a permanent block (the action guards
        // on status). The MarketData token is sensitive — same PoC caveat as
        // the IBKR token (localStorage now, OS keychain on Tauri).
        optionPrices: Object.fromEntries(
          Object.entries(s.optionPrices).filter(([, e]) => e.status !== "loading"),
        ),
        marketDataToken: s.marketDataToken,
        navHistory: s.navHistory,
        // Additive key — the default shallow merge fills `cashFlows: {}`.
        cashFlows: s.cashFlows,
        lastSyncAt: s.lastSyncAt,
        onboarded: s.onboarded,
        // Never persist transient sync status/error — a sync in flight when
        // the page closes would otherwise rehydrate as a permanent "polling"
        // that blocks all future syncs (the action guards on status).
        ibkrConnections: s.ibkrConnections.map((c) => ({
          ...c,
          status: "idle" as const,
          error: null,
        })),
      }),
      version: 9,
      // Belt-and-suspenders: scrub any transient status that an older build
      // already wrote to storage, so existing stuck "polling" rows recover.
      onRehydrateStorage: () => (state) => {
        if (!state) return;
        for (const c of state.ibkrConnections) {
          if (c.status !== "idle") {
            c.status = "idle";
            c.error = null;
          }
        }
        // Repair price/option entries an older build persisted as "loading" —
        // they would otherwise never refetch (see partialize note).
        for (const e of Object.values(state.prices)) {
          if (e.status === "loading") e.status = "idle";
        }
        for (const e of Object.values(state.optionPrices)) {
          if (e.status === "loading") e.status = "idle";
        }
      },
      migrate: (persistedState, version) => {
        // v1 → v2: collapse the single ibkrToken/ibkrQueryId/ibkrLastSyncAt
        // into a one-element ibkrConnections array (labelled "Default") so
        // existing users don't lose their saved credentials on upgrade.
        if (version < 2 && persistedState && typeof persistedState === "object") {
          const old = persistedState as Record<string, unknown>;
          const token = (old.ibkrToken as string | undefined) ?? "";
          const queryId = (old.ibkrQueryId as string | undefined) ?? "";
          const lastSyncAt =
            (old.ibkrLastSyncAt as number | null | undefined) ?? null;
          const ibkrConnections: IbkrConnection[] = [];
          if (token || queryId) {
            ibkrConnections.push({
              id: "ibkr-default",
              label: "Default",
              token,
              queryId,
              lastSyncAt,
              status: "idle",
              error: null,
              lastSummary: null,
            });
          }
          delete old.ibkrToken;
          delete old.ibkrQueryId;
          delete old.ibkrLastSyncAt;
          delete old.ibkrStatus;
          delete old.ibkrError;
          delete old.ibkrLastSummary;
          old.ibkrConnections = ibkrConnections;
        }
        // → v4: reseed the demo data (coherent barbell — trade notionals
        // now fit inside the trading account; positive-expectancy journal).
        // Drop demo-sourced rows and graft the fresh seed back on; real /
        // manual / imported entries are preserved untouched.
        if (version < 4 && persistedState && typeof persistedState === "object") {
          const old = persistedState as Record<string, unknown>;
          const realTrades = ((old.trades as Trade[] | undefined) ?? []).filter(
            (t) => t.source && t.source !== "demo",
          );
          old.trades = [...tradesSeed, ...realTrades];
          const realHoldings = ((old.holdings as Holding[] | undefined) ?? []).filter(
            (h) => h.source !== "demo",
          );
          old.holdings = [...holdingsSeed, ...realHoldings];
          const realAccounts = ((old.accounts as Account[] | undefined) ?? []).filter(
            (a) => a.source !== "demo",
          );
          old.accounts = [...accountsSeed, ...realAccounts];
          old.weeklyPnl = weeklyPnlSeed;
        }
        // → v6: account abstraction. Normalize every Account to the new shape
        // (color/contributions/timestamps; drop `kind`), and migrate
        // holding/trade/setup links from account-NAME to stable accountId.
        // Any referenced name without an account gets one seeded so nothing
        // orphans; connections link to accounts by matching label == name.
        // (Guarded < 6 to repair states stranded by an interrupted v5 run.)
        if (version < 6 && persistedState && typeof persistedState === "object") {
          const old = persistedState as Record<string, unknown>;
          const MIG_TS = "2026-01-01T00:00:00Z";

          type LegacyAccount = {
            id: string;
            name: string;
            kind?: "trading" | "long-term";
            color?: string;
            cashCents?: number;
            netContributionsCents?: number;
            flexConnectionId?: string;
            createdAt?: string;
            updatedAt?: string;
            source?: "demo" | "manual" | "ibkr";
          };
          type LegacyRow = {
            account?: string;
            accountId?: string;
            [k: string]: unknown;
          };

          // Demo accounts are refreshed from the current seed (correct color +
          // net contributions); real/manual/ibkr accounts are normalized in place.
          const seedById = new Map(accountsSeed.map((a) => [a.id, a]));
          const accounts: Account[] = ((old.accounts as LegacyAccount[]) ?? []).map(
            (a) => {
              const seed = seedById.get(a.id);
              if (a.source === "demo" && seed) return { ...seed };
              return {
                id: a.id,
                name: a.name,
                color:
                  a.color ??
                  (a.kind === "long-term"
                    ? ACCOUNT_LONG_TERM_COLOR
                    : ACCOUNT_TRADING_COLOR),
                cashCents: a.cashCents ?? 0,
                netContributionsCents: a.netContributionsCents ?? a.cashCents ?? 0,
                flexConnectionId: a.flexConnectionId,
                createdAt: a.createdAt ?? MIG_TS,
                updatedAt: a.updatedAt ?? MIG_TS,
                source: a.source,
              };
            },
          );

          const byName = new Map<string, string>();
          for (const a of accounts) byName.set(a.name, a.id);

          const ensureByName = (name: string): string => {
            const hit = byName.get(name);
            if (hit) return hit;
            const id = `acct-mig-${name.replace(/\W+/g, "-").toLowerCase()}-${accounts.length}`;
            accounts.push({
              id,
              name,
              color: ACCOUNT_COLORS[accounts.length % ACCOUNT_COLORS.length]!,
              cashCents: 0,
              netContributionsCents: 0,
              createdAt: MIG_TS,
              updatedAt: MIG_TS,
              source: "ibkr",
            });
            byName.set(name, id);
            return id;
          };

          // Robust: keep an accountId only if it actually matches an account.
          // Otherwise recover from the legacy `account` NAME field. This also
          // repairs rows stranded by an interrupted earlier migration.
          const remap = <T extends LegacyRow>(rows: T[] | undefined): T[] =>
            (rows ?? []).map((row) => {
              if (row.accountId && accounts.some((a) => a.id === row.accountId)) {
                return row;
              }
              if (typeof row.account === "string" && row.account) {
                const { account, ...rest } = row;
                return { ...(rest as T), accountId: ensureByName(account) };
              }
              return row;
            });

          old.holdings = remap(old.holdings as LegacyRow[] | undefined);
          old.trades = remap(old.trades as LegacyRow[] | undefined);
          old.setups = remap(old.setups as LegacyRow[] | undefined);

          // Link each connection to the account whose name matches its label.
          for (const c of (old.ibkrConnections as IbkrConnection[]) ?? []) {
            const accId = byName.get(c.label);
            const acc = accId ? accounts.find((a) => a.id === accId) : undefined;
            if (acc && !acc.flexConnectionId) acc.flexConnectionId = c.id;
          }

          old.accounts = accounts;
          old.selectedAccountId = ALL_ACCOUNTS;
        }
        // → v8: the welcome/first-run screen ships. Anyone with a persisted
        // state is already a returning user — mark them onboarded so the
        // screen never interrupts them. (New users start from empty initial
        // state with onboarded:false and see it once.)
        if (version < 8 && persistedState && typeof persistedState === "object") {
          (persistedState as Record<string, unknown>).onboarded = true;
        }
        // → v9: group previously-imported single-leg option trades that belong
        // to the same multi-leg strategy (spreads, condors, straddles, etc.)
        // and carry over any reviews attached to the split leg IDs.
        if (version < 9 && persistedState && typeof persistedState === "object") {
          const old = persistedState as Record<string, unknown>;
          const storedTrades = old.trades as Trade[] | undefined;
          if (Array.isArray(storedTrades) && storedTrades.length > 1) {
            const { trades: grouped, mergedIds } = groupOptionStrategies(storedTrades);
            if (mergedIds.size > 0) {
              old.trades = grouped;
              const storedReviews = old.reviews as Record<string, TradeReview> | undefined;
              if (storedReviews && typeof storedReviews === "object") {
                const nextReviews: Record<string, TradeReview> = { ...storedReviews };
                for (const [oldId, comboId] of mergedIds) {
                  const r = nextReviews[oldId];
                  if (!r) continue;
                  const existing = nextReviews[comboId];
                  if (existing) {
                    nextReviews[comboId] = {
                      labelIds: [...new Set([...existing.labelIds, ...r.labelIds])],
                      note: [existing.note, r.note].filter(Boolean).join("\n"),
                      reviewedAt: existing.reviewedAt ?? r.reviewedAt,
                    };
                  } else {
                    nextReviews[comboId] = r;
                  }
                  delete nextReviews[oldId];
                }
                old.reviews = nextReviews;
              }
            }
          }
        }
        return persistedState as StoreState;
      },
    },
  ),
);

/**
 * Re-read persisted state from localStorage into this tab without writing back.
 * Prevents a background tab with stale in-memory credentials or account settings
 * (`token`, `queryId`, `trackFrom`, …) from overwriting edits made in another tab.
 */
export async function rehydrateStoreFromStorage(): Promise<void> {
  if (typeof localStorage === "undefined") return;
  try {
    if (localStorage.getItem(STORE_STORAGE_KEY) == null) return;
  } catch {
    return;
  }
  await useStore.persist.rehydrate();
}

// Keep multiple open tabs in sync: whenever another tab persists a change to
// localStorage, rehydrate immediately so this tab never runs auto-sync or
// writes stale tokens/start-dates back over the newer copy.
if (typeof window !== "undefined") {
  window.addEventListener("storage", (e) => {
    if (e.key === STORE_STORAGE_KEY && e.newValue != null) {
      void rehydrateStoreFromStorage();
    }
  });
}
