import { forwardRef } from "react";
import { ArrowUpRight, CheckCircle2, RotateCcw, Trash2 } from "lucide-react";
import { Button, ConfirmButton, Kbd } from "@/components/primitives";
import { formatMoney, formatPct, toneOf } from "@/lib/money";
import { contractMultiplier, formatOptionLabel, parseOccSymbol } from "@/lib/optionSymbol";
import {
  formatLegTag,
  formatStrategyBadge,
  formatStrategySummary,
  isMultiLeg,
  legOpeningQty,
} from "@/lib/optionStrategy";
import { isReviewed, type TradeReview } from "@/lib/review";
import {
  deriveLegTotals,
  deriveTotals,
  formatHold,
  tradeDateKey,
  tradeOpenedKey,
  tradeQty,
} from "@/lib/tradeMath";
import type { Trade } from "@/lib/trades";
import { LabelPicker } from "./LabelPicker";

type ReviewPanelProps = {
  trade: Trade;
  review: TradeReview | undefined;
  position: { index: number; total: number };
  onToggleLabel: (id: string) => void;
  onNote: (note: string) => void;
  onMarkReviewed: () => void;
  onUnmark: () => void;
  onOpenTrade: () => void;
  /** Remove a trade that never happened (import leftovers, sample data). */
  onDelete: () => void;
};

const dateFmt = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
const fmtDay = (key: string) => (key ? dateFmt.format(new Date(`${key}T00:00:00Z`)) : "—");

/** One closed trade under review: what happened, what it was, what you think. */
export const ReviewPanel = forwardRef<HTMLTextAreaElement, ReviewPanelProps>(function ReviewPanel(
  { trade, review, position, onToggleLabel, onNote, onMarkReviewed, onUnmark, onOpenTrade, onDelete },
  noteRef,
) {
  const tot = deriveTotals(trade);
  const multi = isMultiLeg(trade);
  const opt = multi ? null : parseOccSymbol(trade.symbol);
  const currency = trade.currency ?? "USD";
  const tone = toneOf(tot.returnCents);
  const done = isReviewed(review);
  // Size traded: spread count for multi-leg strategies, opening side qty otherwise.
  const qty = tradeQty(trade);
  const isContract = opt != null || trade.market === "OPTION" || trade.market === "FUTURE";
  const mult = contractMultiplier(trade.symbol, trade.multiplier);
  const unit = multi
    ? qty === 1
      ? "spread"
      : "spreads"
    : isContract
      ? qty === 1
        ? "contract"
        : "contracts"
      : qty === 1
        ? "share"
        : "shares";

  const sizeSub = multi
    ? tot.isCredit
      ? tot.riskBasisCents && tot.riskBasisCents !== tot.entryTotalCents
        ? `${formatMoney(tot.entryTotalCents, currency, true)} cr · ${formatMoney(tot.riskBasisCents, currency, true)} risk`
        : `${formatMoney(tot.entryTotalCents, currency, true)} credit`
      : `${formatMoney(tot.entryTotalCents, currency, true)} debit`
    : trade.market === "FUTURE"
      ? `${mult !== 1 ? `×${mult} · ` : ""}${formatMoney(tot.entryTotalCents, currency, true)} notional`
      : `${formatMoney(tot.entryTotalCents, currency, true)} in`;

  const multiExpiries = multi
    ? new Set(trade.legs.map((l) => parseOccSymbol(l.symbol)?.expiry ?? "")).size > 1
    : false;

  return (
    <section className="reviewPanel">
      <header className="reviewPanel__head">
        <div className="reviewPanel__id">
          <span className="reviewPanel__sym">{multi ? trade.symbol : opt ? opt.underlying : trade.symbol}</span>
          {multi ? (
            <span className="tradeTable__marketBadge tradeTable__marketBadge--combo">
              {formatStrategyBadge(trade.strategy)}
            </span>
          ) : opt ? (
            <span className={`tradeTable__marketBadge tradeTable__marketBadge--${opt.type === "CALL" ? "call" : "put"}`}>
              {opt.type}
            </span>
          ) : trade.market === "FUTURE" || trade.market === "OPTION" ? (
            <span className="tradeTable__marketBadge">
              {trade.market === "FUTURE" ? "FUT" : "OPT"}
            </span>
          ) : null}
          <span className="reviewPanel__side">
            {multi ? trade.strategy ?? "Combo" : trade.side === "LONG" ? "Long" : "Short"}
          </span>
          {multi ? (
            <span className="reviewPanel__opt">{formatStrategySummary(trade.legs)}</span>
          ) : (
            opt && <span className="reviewPanel__opt">{formatOptionLabel(opt, { includeType: false })}</span>
          )}
        </div>
        <span className="reviewPanel__pos num">
          {position.index + 1} / {position.total}
        </span>
      </header>

      <div className="reviewPanel__result">
        <span className={`reviewPanel__pnl num tone-${tone}`}>{formatMoney(tot.returnCents, currency)}</span>
        {tot.returnPct != null && <span className={`num tone-${tone}`}>{formatPct(tot.returnPct)}</span>}
        {tot.rMultiple != null && (
          <span className="num reviewPanel__r">
            {tot.rMultiple > 0 ? "+" : ""}
            {tot.rMultiple.toFixed(2)}R
          </span>
        )}
      </div>

      <dl className="reviewPanel__facts">
        <div>
          <dt>Opened</dt>
          <dd className="num">{fmtDay(tradeOpenedKey(trade))}</dd>
        </div>
        <div>
          <dt>Closed</dt>
          <dd className="num">{fmtDay(tradeDateKey(trade))}</dd>
        </div>
        <div>
          <dt>Held</dt>
          <dd className="num">{formatHold(tot.holdMs).toLowerCase()}</dd>
        </div>
        <div>
          <dt>Size</dt>
          <dd className="num">
            {qty.toLocaleString("en-US")} {unit}
            <span className="reviewPanel__sub">{sizeSub}</span>
          </dd>
        </div>
        <div>
          <dt>{multi ? "Net entry → exit" : "Entry → exit"}</dt>
          <dd className="num">
            {tot.avgEntryCents != null ? formatMoney(tot.avgEntryCents, currency) : "—"} →{" "}
            {tot.avgExitCents != null ? formatMoney(tot.avgExitCents, currency) : "—"}
          </dd>
        </div>
        <div>
          <dt>Setup</dt>
          <dd>{trade.tags.length ? trade.tags.map((t) => `#${t}`).join(" ") : "—"}</dd>
        </div>
      </dl>

      {multi && (
        <div className="reviewLegs" aria-label="Strategy legs">
          {trade.legs.map((leg) => {
            const lt = deriveLegTotals(leg);
            const legTone = toneOf(lt.returnCents);
            return (
              <div className="reviewLegs__row num" key={leg.symbol}>
                <span className={`reviewLegs__tag reviewLegs__tag--${leg.side.toLowerCase()}`}>
                  {formatLegTag(leg, multiExpiries)}
                </span>
                <span className="reviewLegs__qty">×{legOpeningQty(leg)}</span>
                <span className="reviewLegs__px">
                  {lt.avgEntryCents != null ? formatMoney(lt.avgEntryCents, currency) : "—"} →{" "}
                  {lt.avgExitCents != null ? formatMoney(lt.avgExitCents, currency) : "—"}
                </span>
                <span className={`reviewLegs__pnl tone-${legTone}`}>
                  {formatMoney(lt.returnCents, currency)}
                </span>
              </div>
            );
          })}
        </div>
      )}

      <LabelPicker selected={review?.labelIds ?? []} onToggle={onToggleLabel} />

      <label className="reviewPanel__noteLabel" htmlFor="review-note">
        Thoughts <span>— what would you repeat, what would you do differently?</span>
      </label>
      <textarea
        id="review-note"
        ref={noteRef}
        className="reviewPanel__note"
        value={review?.note ?? ""}
        onChange={(e) => onNote(e.target.value)}
        placeholder="e.g. Entered before confirmation because it was running — sized normally, but no stop."
        rows={3}
      />

      <footer className="reviewPanel__foot">
        <div className="reviewPanel__footLeft">
          <Button variant="ghost" onClick={onOpenTrade}>
            <ArrowUpRight size={13} strokeWidth={1.75} />
            <span>Trade details</span>
            <Kbd>o</Kbd>
          </Button>
          <ConfirmButton
            confirmLabel="Delete this trade?"
            onConfirm={onDelete}
            title={
              trade.source === "ibkr"
                ? "For trades that never happened. It won't come back on the next IBKR sync."
                : "Delete this trade"
            }
          >
            <Trash2 size={13} strokeWidth={1.75} />
            <span>Delete</span>
          </ConfirmButton>
        </div>
        <div className="reviewPanel__footRight">
          {done ? (
            <>
              <span className="reviewPanel__done">
                <CheckCircle2 size={14} strokeWidth={1.75} /> Reviewed
              </span>
              <Button variant="ghost" onClick={onUnmark}>
                <RotateCcw size={12} strokeWidth={1.75} />
                <span>Undo</span>
              </Button>
            </>
          ) : (
            <Button variant="primary" onClick={onMarkReviewed}>
              <span>Mark reviewed &amp; next</span>
              <Kbd>↵</Kbd>
            </Button>
          )}
        </div>
      </footer>
    </section>
  );
});
