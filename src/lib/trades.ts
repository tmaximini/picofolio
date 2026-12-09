/**
 * Trade model. Money in integer cents (never floats). Dates in ISO 8601 UTC.
 *
 * A Trade is a *position* — one or more BUY/SELL executions on the same
 * symbol, in the same direction, that conceptually belong together. The
 * journal is a list of these. Status is derived from executions
 * (`deriveTotals`) — we don't persist OPEN/WIN/LOSS; we recompute.
 *
 * A TradeSetup is a *plan* — pre-trade thesis with target/stop/notes,
 * shown in a separate row above the trade list.
 */

export type Market = "STOCK" | "OPTION" | "CRYPTO" | "FOREX" | "FUTURE";
export type Side = "LONG" | "SHORT";
export type TradeStatus = "OPEN" | "WIN" | "LOSS";
export type ExecutionAction = "BUY" | "SELL";
export type SetupStatus = "PLANNED" | "ACTIVE" | "CANCELLED";

export type TradeExecution = {
  id: string;
  action: ExecutionAction;
  /** ISO 8601 UTC */
  at: string;
  qty: number;
  priceCents: number;
  feeCents: number;
};

export type TradeLeg = {
  /** Full OCC option symbol for this leg (e.g. "BABA  261127C00115000"). */
  symbol: string;
  side: Side;
  executions: TradeExecution[];
};

export type Trade = {
  id: string;
  /** Stable Account.id this trade belongs to. */
  accountId: string;
  /** For single-leg trades: ticker or OCC option symbol.
   *  For multi-leg option strategies: the underlying ticker (e.g. "BABA"). */
  symbol: string;
  market: Market;
  /** Single-leg direction, or for multi-leg strategies: LONG = net debit, SHORT = net credit. */
  side: Side;
  /** Multi-leg option strategy legs (verticals, condors, straddles, etc.).
   *  Absent on single-leg trades. When present, `executions` holds the
   *  flattened executions across all legs for date/window helpers. */
  legs?: TradeLeg[];
  /** Human-readable strategy name for multi-leg trades (e.g. "Bull Call Spread"). */
  strategy?: string;
  targetCents?: number;
  stopCents?: number;
  executions: TradeExecution[];
  notes?: string;
  tags: string[];
  /** 1-5; absent = not rated. */
  confidence?: 1 | 2 | 3 | 4 | 5;
  /** Provenance. Used to distinguish seeded demo data from real entries. */
  source?: "demo" | "manual" | "ibkr";
  /** ISO 4217 currency of the executions' prices. Absent = USD. */
  currency?: string;
  /** Contract multiplier (e.g. 50 for ES, 20 for NQ, 5 for MES, 100 for US options).
   *  Absent = derived from symbol (100 for OCC options, 1 otherwise). */
  multiplier?: number;
};

export type TradeSetup = {
  id: string;
  accountId: string;
  symbol: string;
  market: Market;
  side: Side;
  entryCents: number;
  targetCents: number;
  stopCents: number;
  notes?: string;
  /** ISO 8601 UTC */
  createdAt: string;
  status: SetupStatus;
};
