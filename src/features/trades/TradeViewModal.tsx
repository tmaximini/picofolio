import { Fragment, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { ExternalLink, Pencil, Share2, X } from "lucide-react";
import { formatMoney, formatPct, toneOf } from "@/lib/money";
import { contractMultiplier, formatOptionLabel, parseOccSymbol } from "@/lib/optionSymbol";
import {
  formatLegTag,
  formatStrategyBadge,
  formatStrategySummary,
  isMultiLeg,
} from "@/lib/optionStrategy";
import { coalesceExecutions, deriveTotals, formatHold } from "@/lib/tradeMath";
import {
  tradingViewChartUrl,
  tradingViewEmbedUrl,
  tradingViewSymbolFor,
} from "@/lib/tradingview";
import {
  useDeleteTrade,
  useLatestPrice,
  useLoadPrice,
  useNotesForSymbol,
  useTrade,
  useUpdateTrade,
} from "@/store/selectors";
import { TradeForm } from "./TradeForm";
import { TradeChart } from "./TradeChart";
import { ShareTradeModal } from "./ShareTradeModal";

type TradeViewModalProps = {
  tradeId: string;
  onClose: () => void;
};

export function TradeViewModal({ tradeId, onClose }: TradeViewModalProps) {
  const trade = useTrade(tradeId);
  const updateTrade = useUpdateTrade();
  const deleteTrade = useDeleteTrade();
  const [isEditing, setIsEditing] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [tvEmbedded, setTvEmbedded] = useState(false);
  const latest = useLatestPrice(trade?.symbol ?? "");
  const loadPrice = useLoadPrice();

  // Escape closes; lock body scroll while open.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = prevOverflow;
    };
  }, [onClose]);

  const tot = trade ? deriveTotals(trade) : null;
  // Live P/L for OPEN stock positions needs a current price — make sure it's
  // fetched (options have no Yahoo source; they read "live" without a number).
  const isOpenStock = trade != null && trade.market === "STOCK" && tot?.status === "OPEN";
  useEffect(() => {
    if (isOpenStock && trade) loadPrice(trade.symbol);
  }, [isOpenStock, trade, loadPrice]);

  if (!trade || !tot) return null;

  if (isEditing) {
    return createPortal(
      <div className="modalBackdrop" onClick={onClose}>
        <div className="modal modal--trade" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true">
          <div className="modal__head">
            <div className="modal__title">Edit Trade</div>
            <button className="modal__close" onClick={onClose} aria-label="Close">
              <X size={16} strokeWidth={1.75} />
            </button>
          </div>
          <TradeForm
            trade={trade}
            submitLabel="Save"
            onDelete={() => {
              deleteTrade(trade.id);
              onClose();
            }}
            onSubmit={(data) => {
              if (isMultiLeg(trade)) {
                // Multi-leg strategy legs are broker-managed; keep legs/executions
                // intact and save only the user-authored journal fields.
                updateTrade(trade.id, {
                  targetCents: data.targetCents,
                  stopCents: data.stopCents,
                  notes: data.notes,
                  tags: data.tags,
                  confidence: data.confidence,
                });
              } else {
                updateTrade(trade.id, {
                  market: data.market,
                  symbol: data.symbol,
                  side: data.side,
                  multiplier: data.multiplier,
                  targetCents: data.targetCents,
                  stopCents: data.stopCents,
                  executions: data.executions,
                  notes: data.notes,
                  tags: data.tags,
                  confidence: data.confidence,
                });
              }
              onClose();
            }}
          />
        </div>
      </div>,
      document.body,
    );
  }

  const sidePillClass =
    trade.side === "LONG"
      ? "tradeView__pill tradeView__pill--side--long-active"
      : "tradeView__pill tradeView__pill--side--short";

  const multi = isMultiLeg(trade);
  const opt = !multi && trade.market === "OPTION" ? parseOccSymbol(trade.symbol) : null;

  // Headline P/L: live unrealized for an OPEN stock position (current price vs
  // entry × qty × multiplier), realized for a closed trade.
  const mult = contractMultiplier(trade.symbol, trade.multiplier);
  const livePriceCents = latest != null ? Math.round(latest * 100) : null;
  const liveUnrealCents =
    isOpenStock && livePriceCents != null && tot.avgEntryCents != null
      ? (trade.side === "LONG" ? 1 : -1) *
        (livePriceCents - tot.avgEntryCents) *
        tot.positionQty *
        mult
      : null;
  const liveUnrealPct =
    liveUnrealCents != null && tot.avgEntryCents != null && tot.avgEntryCents > 0
      ? liveUnrealCents / (tot.avgEntryCents * tot.positionQty * mult)
      : null;

  const headlineCents =
    tot.status === "OPEN" ? liveUnrealCents : tot.returnCents !== 0 ? tot.returnCents : null;
  const headlinePct = tot.status === "OPEN" ? liveUnrealPct : tot.returnPct;
  const headlineTone = headlineCents == null ? null : toneOf(headlineCents);
  // Open-position P/L is a live preview, not a booked result — same muted
  // treatment as the trade table's return cells.
  const headlinePreview = tot.status === "OPEN" && headlineCents != null;
  const tradeCurrency = trade.currency ?? "USD";

  return createPortal(
    <div className="modalBackdrop" onClick={onClose}>
      <div className="modal modal--tradeView" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true">
        <div className="modal__head">
          <div className="modal__title">Trade View</div>
          <button className="modal__close" onClick={onClose} aria-label="Close">
            <X size={16} strokeWidth={1.75} />
          </button>
        </div>

        <div className="modal__body">
          <div className="tradeView__head">
            <div className="tradeView__symGroup">
              <TradeHeaderSymbol trade={trade} />
              {multi ? (
                <span className="tradeTable__marketBadge tradeTable__marketBadge--combo">
                  {formatStrategyBadge(trade.strategy)}
                </span>
              ) : (
                opt && (
                  <span
                    className={`tradeTable__marketBadge tradeTable__marketBadge--${
                      opt.type === "CALL" ? "call" : "put"
                    }`}
                  >
                    {opt.type}
                  </span>
                )
              )}
              {headlineCents != null && (
                <span
                  className={`tradeView__return tradeView__return--${headlineTone ?? "neutral"}${
                    headlinePreview ? " tradeView__return--preview" : ""
                  }`}
                  title={headlinePreview ? "Unrealized — position open" : undefined}
                >
                  {formatMoney(headlineCents, tradeCurrency)}
                  {headlinePct != null && (
                    <span style={{ marginLeft: "var(--space-2)", fontSize: "var(--text-sm)" }}>
                      {formatPct(headlinePct)}
                    </span>
                  )}
                  {headlinePreview && (
                    <span className="tradeView__returnTag">unrealized</span>
                  )}
                </span>
              )}
            </div>
            <div className="tradeView__pills">
              {tot.status === "OPEN" && (
                <span className="tradeView__pill tradeView__pill--open">
                  <span
                    className="livePulse"
                    style={
                      {
                        "--pulse-color": headlineTone
                          ? `var(--${headlineTone})`
                          : "var(--text-secondary)",
                      } as React.CSSProperties
                    }
                  />
                  OPEN
                </span>
              )}
              <span className="tradeView__pill">{trade.market}</span>
              <span className={sidePillClass}>
                {multi ? (trade.side === "LONG" ? "DEBIT" : "CREDIT") : trade.side}
              </span>
            </div>
          </div>

          <ChartToolbar
            trade={trade}
            tvEmbedded={tvEmbedded}
            onToggleEmbed={() => setTvEmbedded((v) => !v)}
          />
          {tvEmbedded ? (
            <TradingViewEmbed trade={trade} />
          ) : (
            <TradeChart trade={trade} />
          )}
          <ExecutionList trade={trade} />

          {(trade.notes || trade.confidence != null) && (
            <div className="tradeView__notesBox">
              <span className="tradeView__notesLabel">Notes</span>
              <span className="tradeView__notesText">
                {trade.notes ?? <em style={{ color: "var(--text-tertiary)" }}>No notes</em>}
              </span>
              {trade.confidence != null && (
                <span className="tradeView__confidence">
                  Confidence: {trade.confidence}
                </span>
              )}
            </div>
          )}

          <RelatedNotes trade={trade} />

          <div className="tradeView__chipRow">
            {trade.targetCents != null && (
              <span className="tradeView__chip">
                Target: {formatMoney(trade.targetCents, tradeCurrency)}
              </span>
            )}
            {trade.stopCents != null && (
              <span className="tradeView__chip">
                Stop: {formatMoney(trade.stopCents, tradeCurrency)}
              </span>
            )}
            {tot.rMultiple != null && (
              <span className="tradeView__chip">
                R-Multiple: {tot.rMultiple.toFixed(2)}R
              </span>
            )}
            {trade.tags.map((t) => (
              <span key={t} className="tradeView__chip" style={{ fontFamily: "var(--font-ui)" }}>
                #{t}
              </span>
            ))}
          </div>
        </div>

        <div className="modal__foot">
          {tot.status !== "OPEN" ? (
            <button
              type="button"
              className="btn"
              onClick={() => setShareOpen(true)}
            >
              <Share2 size={13} strokeWidth={1.75} />
              <span>Share</span>
            </button>
          ) : (
            <span />
          )}
          <button
            type="button"
            className="btn"
            onClick={() => setIsEditing(true)}
          >
            <Pencil size={13} strokeWidth={1.75} />
            <span>Edit</span>
          </button>
        </div>
      </div>

      {shareOpen && (
        <ShareTradeModal trade={trade} onClose={() => setShareOpen(false)} />
      )}
    </div>,
    document.body,
  );
}

/** Market notes mentioning this trade's symbol inline ($NVDA) — read-only,
 *  max three, newest first. Options match on the underlying. */
function RelatedNotes({ trade }: { trade: import("@/lib/trades").Trade }) {
  const underlying =
    trade.market === "OPTION"
      ? parseOccSymbol(trade.symbol)?.underlying ?? trade.symbol
      : trade.symbol;
  const notes = useNotesForSymbol(underlying);
  if (notes.length === 0) return null;

  return (
    <div className="tradeView__notesBox">
      <span className="tradeView__notesLabel">Related notes</span>
      <span style={{ display: "grid", gap: "var(--space-2)" }}>
        {notes.slice(0, 3).map((n) => (
          <span key={n.id} className="tradeView__notesText" style={{ display: "flex", gap: "var(--space-3)" }}>
            <span
              style={{
                color: "var(--text-tertiary)",
                fontFamily: "var(--font-mono)",
                fontVariantNumeric: "tabular-nums",
                fontSize: "var(--text-xs)",
                whiteSpace: "nowrap",
                paddingTop: 2,
              }}
            >
              {new Date(n.createdAt).toLocaleDateString("en-US", {
                month: "short",
                day: "numeric",
              })}
            </span>
            <span
              style={{
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
            >
              {n.body}
            </span>
          </span>
        ))}
      </span>
    </div>
  );
}

function ChartToolbar({
  trade,
  tvEmbedded,
  onToggleEmbed,
}: {
  trade: import("@/lib/trades").Trade;
  tvEmbedded: boolean;
  onToggleEmbed: () => void;
}) {
  const tvSymbol = tradingViewSymbolFor(trade);
  return (
    <div className="chartToolbar">
      <div className="chartSource" role="tablist" aria-label="Chart source">
        <button
          type="button"
          role="tab"
          aria-selected={!tvEmbedded}
          className={
            tvEmbedded ? "chartSource__seg" : "chartSource__seg chartSource__seg--active"
          }
          onClick={() => {
            if (tvEmbedded) onToggleEmbed();
          }}
        >
          Picofolio
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tvEmbedded}
          className={
            tvEmbedded ? "chartSource__seg chartSource__seg--active" : "chartSource__seg"
          }
          onClick={() => {
            if (!tvEmbedded) onToggleEmbed();
          }}
        >
          TradingView
        </button>
      </div>
      <a
        className="chartToolbar__btn"
        href={tradingViewChartUrl(tvSymbol)}
        target="_blank"
        rel="noopener noreferrer"
        title={`Open ${tvSymbol} on TradingView`}
      >
        <span>Open in TradingView</span>
        <ExternalLink size={11} strokeWidth={1.75} />
      </a>
    </div>
  );
}

function TradingViewEmbed({ trade }: { trade: import("@/lib/trades").Trade }) {
  const sym = tradingViewSymbolFor(trade);
  // 60m for short trades, daily for long. Matches the spirit of our own
  // interval picker so the embed defaults feel similar.
  const interval = "D";
  const url = tradingViewEmbedUrl(sym, { interval });
  return (
    <div
      className="tvEmbed"
      style={{
        height: "clamp(420px, 62vh, 820px)",
        background: "var(--surface-base)",
        border: "1px solid var(--border-subtle)",
        borderRadius: "var(--radius-md)",
        overflow: "hidden",
      }}
    >
      <iframe
        title={`TradingView ${sym}`}
        src={url}
        style={{ width: "100%", height: "100%", border: 0, display: "block" }}
        sandbox="allow-scripts allow-same-origin allow-popups"
        referrerPolicy="no-referrer"
        allowFullScreen
      />
    </div>
  );
}

function TradeHeaderSymbol({ trade }: { trade: import("@/lib/trades").Trade }) {
  if (isMultiLeg(trade)) {
    return (
      <span style={{ display: "inline-flex", flexDirection: "column", gap: 2 }}>
        <span className="tradeView__sym">{trade.symbol}</span>
        <span
          style={{
            color: "var(--text-tertiary)",
            fontSize: "var(--text-xs)",
            fontFamily: "var(--font-mono)",
            fontVariantNumeric: "tabular-nums",
          }}
        >
          {trade.strategy ? `${trade.strategy} · ` : ""}
          {formatStrategySummary(trade.legs)}
        </span>
      </span>
    );
  }
  const opt = trade.market === "OPTION" ? parseOccSymbol(trade.symbol) : null;
  if (!opt) {
    return <span className="tradeView__sym">{trade.symbol}</span>;
  }
  return (
    <span style={{ display: "inline-flex", flexDirection: "column", gap: 2 }}>
      <span className="tradeView__sym">{opt.underlying}</span>
      <span
        style={{
          color: "var(--text-tertiary)",
          fontSize: "var(--text-xs)",
          fontFamily: "var(--font-mono)",
          fontVariantNumeric: "tabular-nums",
        }}
      >
        {formatOptionLabel(opt)}
      </span>
    </span>
  );
}

function ExecutionList({ trade }: { trade: import("@/lib/trades").Trade }) {
  const currency = trade.currency ?? "USD";
  const multi = isMultiLeg(trade);
  const tot = deriveTotals(trade);
  const isOpen = tot.status === "OPEN";
  const holdMs =
    isOpen && tot.openedAt != null
      ? Date.now() - new Date(tot.openedAt).getTime()
      : tot.holdMs;

  const fmtTime = (iso: string) => {
    const d = new Date(iso);
    return d.toLocaleString("en-US", {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      hour12: true,
    });
  };

  if (multi) {
    const multiExpiries =
      new Set(trade.legs.map((l) => parseOccSymbol(l.symbol)?.expiry ?? "")).size > 1;
    const rows = trade.legs
      .flatMap((leg) => {
        const tag = formatLegTag(leg, multiExpiries);
        const openAction = leg.side === "LONG" ? "BUY" : "SELL";
        return coalesceExecutions(leg.executions).map((ex) => ({
          ex,
          tag,
          isClose: ex.action !== openAction,
        }));
      })
      .sort((a, b) => a.ex.at.localeCompare(b.ex.at));
    if (rows.length === 0) return null;
    const closeIdx = rows.findIndex((r) => r.isClose);
    const insertAt = closeIdx === -1 ? rows.length : closeIdx;

    return (
      <div className="execList">
        {rows.map(({ ex, tag }, i) => {
          const dotClass =
            ex.action === "BUY" ? "execList__dot--buy" : "execList__dot--sell";
          return (
            <Fragment key={`${tag}-${ex.id}`}>
              {i === insertAt && holdMs != null && (
                <HoldMarker ms={holdMs} open={isOpen} />
              )}
              <div className="execList__row">
                <span className={`execList__dot ${dotClass}`}>{ex.action[0]}</span>
                <span className="execList__time">{fmtTime(ex.at)}</span>
                <span className="execList__leg num">{tag}</span>
                <span className="execList__action">{ex.action}</span>
                <span className="execList__qty num">{ex.qty.toLocaleString("en-US")}</span>
                <span className="execList__at">@</span>
                <span className="execList__price num">
                  {formatMoney(ex.priceCents, currency)}
                </span>
                <span className="execList__total num">
                  = {formatMoney(ex.qty * ex.priceCents * 100, currency)}
                </span>
              </div>
            </Fragment>
          );
        })}
        {insertAt === rows.length && holdMs != null && (
          <HoldMarker ms={holdMs} open={isOpen} />
        )}
      </div>
    );
  }

  // Coalesce IBKR slot fills (same time + price + action) into single rows.
  const execs = coalesceExecutions(trade.executions);
  if (execs.length === 0) return null;

  // Drop the hold marker before the first closing execution (so it sits
  // between the buy and the sell); for an open trade there's no close, so it
  // goes after the last row (under the buy).
  const openingAction = trade.side === "LONG" ? "BUY" : "SELL";
  const closeIdx = execs.findIndex((e) => e.action !== openingAction);
  const insertAt = closeIdx === -1 ? execs.length : closeIdx;

  return (
    <div className="execList">
      {execs.map((ex, i) => {
        const dotClass =
          ex.action === "BUY" ? "execList__dot--buy" : "execList__dot--sell";
        return (
          <Fragment key={ex.id}>
            {i === insertAt && holdMs != null && (
              <HoldMarker ms={holdMs} open={isOpen} />
            )}
            <div className="execList__row">
              <span className={`execList__dot ${dotClass}`}>{ex.action[0]}</span>
              <span className="execList__time">{fmtTime(ex.at)}</span>
              <span className="execList__action">{ex.action}</span>
              <span className="execList__qty num">{ex.qty.toLocaleString("en-US")}</span>
              <span className="execList__at">@</span>
              <span className="execList__price num">
                {formatMoney(ex.priceCents, currency)}
              </span>
              <span className="execList__total num">
                = {formatMoney(ex.qty * ex.priceCents, currency)}
              </span>
            </div>
          </Fragment>
        );
      })}
      {insertAt === execs.length && holdMs != null && (
        <HoldMarker ms={holdMs} open={isOpen} />
      )}
    </div>
  );
}

/** Thin connector between the entry and exit (or below the entry for open
 *  positions) showing how long the position was / has been held. */
function HoldMarker({ ms, open }: { ms: number; open: boolean }) {
  return (
    <div className="execHold">
      <span className="execHold__line" />
      <span className="execHold__label">
        {open ? "open" : "held"} {formatHold(ms)}
      </span>
      <span className="execHold__line" />
    </div>
  );
}
