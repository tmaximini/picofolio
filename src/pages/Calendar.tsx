import { ChevronLeft, ChevronRight } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { Topbar } from "@/components/layout";
import { NoteRow, TradeSetupRow } from "@/components/ui";
import { formatMoney, formatPct, toneOf } from "@/lib/money";
import type { Note } from "@/lib/notes";
import { formatOptionLabel, parseOccSymbol } from "@/lib/optionSymbol";
import {
  formatStrategyBadge,
  formatStrategySummary,
  isMultiLeg,
} from "@/lib/optionStrategy";
import {
  useAccountBaseCurrency,
  useCalendarMonth,
  useDayTrades,
  useMonthStats,
  useNotesByDay,
  useSelectedAccountId,
  useSetCalendarMonth,
  useSetupsByDay,
  useTradesByDay,
} from "@/store/selectors";
import { NewNoteModal } from "@/features/notes";
import { NewSetupModal } from "@/features/setups";
import { TradeViewModal } from "@/features/trades";
import type { Trade, TradeSetup, TradeStatus } from "@/lib/trades";
import { deriveTotals } from "@/lib/tradeMath";

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
] as const;

function isoDateKey(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function todayKey(): string {
  return isoDateKey(new Date());
}

type WeekRow = {
  days: { date: Date; dateKey: string; inMonth: boolean }[];
  /** dateKey of Sunday */
  sunKey: string;
};

function buildWeeks(monthIso: string): WeekRow[] {
  const first = new Date(`${monthIso}T00:00:00`);
  const year = first.getFullYear();
  const month = first.getMonth();

  const gridStart = new Date(year, month, 1);
  gridStart.setDate(gridStart.getDate() - gridStart.getDay()); // back to Sunday

  const gridEnd = new Date(year, month + 1, 0);
  gridEnd.setDate(gridEnd.getDate() + (6 - gridEnd.getDay())); // forward to Saturday

  const weeks: WeekRow[] = [];
  const cursor = new Date(gridStart);
  while (cursor.getTime() <= gridEnd.getTime()) {
    const days: WeekRow["days"] = [];
    let sunKey = "";
    for (let i = 0; i < 7; i++) {
      const d = new Date(cursor);
      const key = isoDateKey(d);
      if (i === 0) sunKey = key;
      days.push({
        date: d,
        dateKey: key,
        inMonth: d.getMonth() === month,
      });
      cursor.setDate(cursor.getDate() + 1);
    }
    weeks.push({ days, sunKey });
  }
  return weeks;
}

export function Calendar() {
  const scope = useSelectedAccountId();
  const monthIso = useCalendarMonth();
  const setMonthIso = useSetCalendarMonth();
  const tradesByDay = useTradesByDay(scope);
  const notesByDay = useNotesByDay(scope);
  const setupsByDay = useSetupsByDay(scope);
  const monthStats = useMonthStats(monthIso, scope);
  const [openDayKey, setOpenDayKey] = useState<string | null>(null);

  const weeks = useMemo(() => buildWeeks(monthIso), [monthIso]);
  const cur = new Date(`${monthIso}T00:00:00`);
  const monthIdx = cur.getMonth();
  const year = cur.getFullYear();
  const today = todayKey();

  const shiftMonth = (delta: number) => {
    const d = new Date(year, monthIdx + delta, 1);
    setMonthIso(isoDateKey(d));
  };

  const setMonth = (m: number) =>
    setMonthIso(isoDateKey(new Date(year, m, 1)));

  const setYear = (y: number) =>
    setMonthIso(isoDateKey(new Date(y, monthIdx, 1)));

  const yearOptions = useMemo(() => {
    const now = new Date().getFullYear();
    const set = new Set([now - 2, now - 1, now, now + 1, year]);
    return [...set].sort((a, b) => a - b);
  }, [year]);

  return (
    <>
      <Topbar
        title="Calendar"
        subtitle={`${MONTHS[monthIdx]} ${year}`}
      />

      <div className="calendarHead">
        <button
          type="button"
          className="calendarHead__navBtn"
          onClick={() => shiftMonth(-1)}
          aria-label="Previous month"
        >
          <ChevronLeft size={16} strokeWidth={1.75} />
        </button>
        <div className="calendarHead__monthSelectors">
          <select
            className="calendarHead__select"
            aria-label="Month"
            value={monthIdx}
            onChange={(e) => setMonth(parseInt(e.target.value, 10))}
          >
            {MONTHS.map((m, i) => (
              <option key={m} value={i}>{m}</option>
            ))}
          </select>
          <select
            className="calendarHead__select"
            aria-label="Year"
            value={year}
            onChange={(e) => setYear(parseInt(e.target.value, 10))}
          >
            {yearOptions.map((y) => (
              <option key={y} value={y}>{y}</option>
            ))}
          </select>
        </div>
        <button
          type="button"
          className="calendarHead__navBtn"
          onClick={() => shiftMonth(1)}
          aria-label="Next month"
        >
          <ChevronRight size={16} strokeWidth={1.75} />
        </button>
      </div>

      <MonthSummary stats={monthStats} />

      <div className="calendarGrid">
        {WEEKDAYS.map((w) => (
          <div className="calendarWeekday" key={w}>{w}</div>
        ))}
        <div className="calendarRailLabel">
          Weekly<br />Summary
        </div>

        {weeks.map((week) => (
          <WeekRow
            key={week.sunKey}
            week={week}
            tradesByDay={tradesByDay}
            notesByDay={notesByDay}
            setupsByDay={setupsByDay}
            today={today}
            onDayClick={setOpenDayKey}
          />
        ))}
      </div>

      <MonthExtremes best={monthStats.best} worst={monthStats.worst} />

      {openDayKey && (
        <DayPanel dateKey={openDayKey} onClose={() => setOpenDayKey(null)} />
      )}
    </>
  );
}

/** Base currency of the active account scope — every aggregate figure on
 *  this page (month P/L, week rails, day cells) reports in it. */
function useScopeCurrency(): string {
  return useAccountBaseCurrency(useSelectedAccountId());
}

/** Friendly symbol: options as "MSFT $480 Call", stocks plain. */
function symLabel(symbol: string): string {
  const opt = parseOccSymbol(symbol);
  if (!opt) return symbol;
  const strike = (opt.strikeCents / 100).toLocaleString("en-US");
  return `${opt.underlying} $${strike} ${opt.type === "CALL" ? "Call" : "Put"}`;
}

function MonthExtremes({
  best,
  worst,
}: {
  best: import("@/store/selectors").MonthExtreme;
  worst: import("@/store/selectors").MonthExtreme;
}) {
  if (!best && !worst) return null;
  return (
    <div className="monthExtremes">
      <ExtremeCard label="Best Trade" extreme={best} />
      <ExtremeCard label="Worst Trade" extreme={worst} />
    </div>
  );
}

function ExtremeCard({
  label,
  extreme,
}: {
  label: string;
  extreme: import("@/store/selectors").MonthExtreme;
}) {
  const currency = useScopeCurrency();
  if (!extreme) {
    return (
      <div className="monthExtreme">
        <span className="monthExtreme__label">{label}</span>
        <span className="monthExtreme__value monthExtreme__value--neutral">—</span>
      </div>
    );
  }
  const tone = toneOf(extreme.returnCents);
  return (
    <div className="monthExtreme">
      <span className="monthExtreme__label">{label}</span>
      <span className="monthExtreme__sym">{symLabel(extreme.symbol)}</span>
      <span className={`monthExtreme__value monthExtreme__value--${tone}`}>
        {formatMoney(extreme.returnCents, currency)}
        {extreme.returnPct != null && (
          <span className="monthExtreme__pct">{formatPct(extreme.returnPct)}</span>
        )}
      </span>
    </div>
  );
}

function MonthSummary({ stats }: { stats: import("@/store/selectors").MonthStats }) {
  const currency = useScopeCurrency();
  const pnlTone = toneOf(stats.pnlCents);
  const closed = stats.wins + stats.losses;

  return (
    <div className="monthSummary">
      <div className="monthSummary__cell">
        <span className="monthSummary__label">Month P/L</span>
        <span className={`monthSummary__value monthSummary__value--${pnlTone}`}>
          {stats.trades > 0 ? formatMoney(stats.pnlCents, currency) : "—"}
        </span>
      </div>
      <div className="monthSummary__cell">
        <span className="monthSummary__label">Return %</span>
        <span className={`monthSummary__value monthSummary__value--${pnlTone}`}>
          {closed > 0 ? formatPct(stats.returnPct) : "—"}
        </span>
      </div>
      <div className="monthSummary__cell">
        <span className="monthSummary__label">Wins / Losses</span>
        <span className="monthSummary__wl">
          <span className="monthSummary__wl--w">{stats.wins}</span>
          <span className="monthSummary__wl--sep">/</span>
          <span className="monthSummary__wl--l">{stats.losses}</span>
        </span>
      </div>
      <div className="monthSummary__cell">
        <span className="monthSummary__label">Open</span>
        <span className="monthSummary__value monthSummary__value--neutral">
          {stats.open}
        </span>
      </div>
      <div className="monthSummary__cell">
        <span className="monthSummary__label">Trades</span>
        <span className="monthSummary__value monthSummary__value--neutral">
          {stats.trades}
        </span>
      </div>
    </div>
  );
}

function WeekRow({
  week,
  tradesByDay,
  notesByDay,
  setupsByDay,
  today,
  onDayClick,
}: {
  week: WeekRow;
  tradesByDay: Map<string, import("@/store/selectors").DaySummary>;
  notesByDay: Map<string, Note[]>;
  setupsByDay: Map<string, import("@/lib/trades").TradeSetup[]>;
  today: string;
  onDayClick: (key: string) => void;
}) {
  const currency = useScopeCurrency();
  let pnlCents = 0;
  let capitalCents = 0;
  let wins = 0;
  let losses = 0;
  for (const d of week.days) {
    const s = tradesByDay.get(d.dateKey);
    if (s) {
      pnlCents += s.pnlCents;
      capitalCents += s.capitalCents;
      wins += s.wins;
      losses += s.losses;
    }
  }

  const hasTrades = wins + losses > 0;
  const tone = pnlCents > 0 ? "gain" : pnlCents < 0 ? "loss" : null;

  return (
    <>
      {week.days.map((d) => (
        <DayCell
          key={d.dateKey}
          date={d.date}
          dateKey={d.dateKey}
          inMonth={d.inMonth}
          isToday={d.dateKey === today}
          summary={tradesByDay.get(d.dateKey)}
          noteCount={notesByDay.get(d.dateKey)?.length ?? 0}
          setupCount={setupsByDay.get(d.dateKey)?.length ?? 0}
          onClick={onDayClick}
        />
      ))}
      <div
        className={
          hasTrades
            ? "calendarWeekSummary calendarWeekSummary--has-trades"
            : "calendarWeekSummary"
        }
      >
        {hasTrades && (
          <>
            <div className={`calendarWeekSummary__pnl calendarWeekSummary__pnl--${tone ?? "gain"}`}>
              {formatMoney(pnlCents, currency, true)}
            </div>
            <div className="calendarWeekSummary__return">
              {capitalCents > 0
                ? formatPct(pnlCents / capitalCents)
                : "—"}
            </div>
            <div className="calendarWeekSummary__counts">
              <span className="calendarWeekSummary__count--win">{wins}</span>
              <span className="calendarWeekSummary__count--loss">{losses}</span>
            </div>
          </>
        )}
      </div>
    </>
  );
}

function DayCell({
  date,
  dateKey,
  inMonth,
  isToday,
  summary,
  noteCount,
  setupCount,
  onClick,
}: {
  date: Date;
  dateKey: string;
  inMonth: boolean;
  isToday: boolean;
  summary: import("@/store/selectors").DaySummary | undefined;
  noteCount: number;
  setupCount: number;
  onClick: (key: string) => void;
}) {
  const currency = useScopeCurrency();
  const tone = summary
    ? summary.pnlCents > 0
      ? "gain"
      : summary.pnlCents < 0
        ? "loss"
        : null
    : null;

  const clickable = summary != null || noteCount > 0 || setupCount > 0;

  const classes = [
    "calendarDay",
    !inMonth && "calendarDay--outside",
    isToday && "calendarDay--today",
    summary && "calendarDay--has-trades",
    tone && `calendarDay--${tone}`,
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div
      className={classes}
      role={clickable ? "button" : undefined}
      tabIndex={clickable ? 0 : undefined}
      onClick={clickable ? () => onClick(dateKey) : undefined}
      onKeyDown={
        clickable
          ? (e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                onClick(dateKey);
              }
            }
          : undefined
      }
      style={clickable && !summary ? { cursor: "pointer" } : undefined}
    >
      <span className="calendarDay__num">{date.getDate()}</span>
      {summary && summary.count + summary.open > 0 && (
        <>
          {summary.count > 0 && (
            <span className={`calendarDay__pnl calendarDay__pnl--${tone ?? "gain"}`}>
              {formatMoney(summary.pnlCents, currency, true)}
            </span>
          )}
          <span className="calendarDay__count">
            {summary.count + summary.open}{" "}
            {summary.count + summary.open === 1 ? "Trade" : "Trades"}
          </span>
        </>
      )}
      {(noteCount > 0 || setupCount > 0) && (
        <span className="calendarDay__marks">
          {setupCount > 0 && (
            <span className="calendarDay__mark">
              {setupCount} {setupCount === 1 ? "setup" : "setups"}
            </span>
          )}
          {noteCount > 0 && (
            <span className="calendarDay__mark">
              {noteCount} {noteCount === 1 ? "note" : "notes"}
            </span>
          )}
        </span>
      )}
    </div>
  );
}

/** Day-panel groups, in display order. Variants map to the list-view badges. */
const DAY_STATUS_GROUPS: { key: TradeStatus; label: string; variant: string }[] = [
  { key: "OPEN", label: "OPEN", variant: "open" },
  { key: "WIN", label: "WIN", variant: "win" },
  { key: "LOSS", label: "LOSS", variant: "loss" },
];

function DayPanel({ dateKey, onClose }: { dateKey: string; onClose: () => void }) {
  const scope = useSelectedAccountId();
  const currency = useAccountBaseCurrency(scope);
  const trades = useDayTrades(dateKey, scope);
  const daySummary = useTradesByDay(scope).get(dateKey);
  const dayNotes = useNotesByDay(scope).get(dateKey) ?? [];
  const daySetups = useSetupsByDay(scope).get(dateKey) ?? [];
  const [viewTradeId, setViewTradeId] = useState<string | null>(null);
  const [editNote, setEditNote] = useState<Note | null>(null);
  const [editSetup, setEditSetup] = useState<TradeSetup | null>(null);

  // Close on Escape (unless a trade modal is open over the drawer).
  // Outside-click is handled by the backdrop below.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !viewTradeId && !editNote && !editSetup) onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose, viewTradeId, editNote, editSetup]);

  const date = new Date(`${dateKey}T00:00:00`);
  const dateLabel = date.toLocaleDateString("en-US", {
    weekday: "long",
    month: "long",
    day: "numeric",
    year: "numeric",
  });

  // Group the day's trades by status so the panel reads Open / Win / Loss.
  // The headline P/L reuses the calendar's base-converted day summary so a
  // KRW and a USD win never sum raw.
  const groups: Record<TradeStatus, Trade[]> = { OPEN: [], WIN: [], LOSS: [] };
  for (const t of trades) {
    groups[deriveTotals(t).status].push(t);
  }
  const pnlCents = daySummary?.pnlCents ?? 0;
  const wins = groups.WIN.length;
  const losses = groups.LOSS.length;
  const tone = pnlCents > 0 ? "gain" : pnlCents < 0 ? "loss" : null;

  return (
    <>
      <div className="dayPanel__backdrop" onClick={onClose} aria-hidden />
      <div className="dayPanel dayPanel--open" role="dialog" aria-modal="true" aria-label={dateLabel}>
        <div className="dayPanel__head">
          <div>
            <div className="dayPanel__title">{dateLabel}</div>
            <div className="dayPanel__sub">
              {wins}W · {losses}L ·{" "}
              <span
                style={{
                  color: tone ? `var(--${tone})` : "var(--text-tertiary)",
                  fontFamily: "var(--font-mono)",
                  fontVariantNumeric: "tabular-nums",
                }}
              >
                {formatMoney(pnlCents, currency, true)}
              </span>
            </div>
          </div>
          <button type="button" className="modal__close" onClick={onClose} aria-label="Close">
            <span style={{ fontSize: 20 }}>×</span>
          </button>
        </div>

        <div className="dayPanel__body">
          {DAY_STATUS_GROUPS.map((g) => {
            const list = groups[g.key];
            if (list.length === 0) return null;
            return (
              <div className="dayPanel__group" key={g.key}>
                <div className="dayPanel__groupHead">
                  <span className={`tradeTable__status tradeTable__status--${g.variant}`}>
                    {g.label}
                  </span>
                  <span className="dayPanel__groupCount">{list.length}</span>
                </div>
                {list.map((t) => (
                  <DayTradeCard key={t.id} trade={t} onClick={() => setViewTradeId(t.id)} />
                ))}
              </div>
            );
          })}

          {daySetups.length > 0 && (
            <>
              <div className="dayPanel__sectionLabel">Planned</div>
              {daySetups.map((sp) => (
                <TradeSetupRow key={sp.id} setup={sp} onEdit={() => setEditSetup(sp)} />
              ))}
            </>
          )}

          {dayNotes.length > 0 && (
            <>
              <div className="dayPanel__sectionLabel">Notes</div>
              {dayNotes.map((n) => (
                <NoteRow key={n.id} note={n} onEdit={() => setEditNote(n)} />
              ))}
            </>
          )}
        </div>
      </div>

      {viewTradeId && (
        <TradeViewModal
          tradeId={viewTradeId}
          onClose={() => setViewTradeId(null)}
        />
      )}

      {editNote && (
        <NewNoteModal note={editNote} onClose={() => setEditNote(null)} />
      )}

      {editSetup && (
        <NewSetupModal setup={editSetup} onClose={() => setEditSetup(null)} />
      )}
    </>
  );
}

function DayTradeCard({ trade, onClick }: { trade: Trade; onClick: () => void }) {
  const tot = deriveTotals(trade);
  const tone = tot.returnCents > 0 ? "gain" : tot.returnCents < 0 ? "loss" : null;
  const multi = isMultiLeg(trade);
  const opt = multi ? null : parseOccSymbol(trade.symbol);
  return (
    <button
      type="button"
      className="dayTradeCard"
      onClick={onClick}
    >
      <span style={{ display: "inline-flex", alignItems: "center", gap: "var(--space-2)" }}>
        {/* Neutral: red is reserved for losses (and the brand accent). */}
        <span style={{ color: "var(--text-primary)", fontWeight: 500 }}>
          {multi ? trade.symbol : opt ? opt.underlying : trade.symbol}
        </span>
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
      </span>
      <span style={{ color: "var(--text-tertiary)", fontSize: "var(--text-xs)" }}>
        {multi
          ? `${formatStrategySummary(trade.legs)}${trade.strategy ? ` · ${trade.strategy}` : ""}`
          : `${opt ? `${formatOptionLabel(opt, { includeType: false })} · ` : ""}${trade.side}`}
      </span>
      <span
        className="num"
        style={{
          color: tone ? `var(--${tone})` : "var(--text-secondary)",
          fontWeight: 500,
        }}
      >
        {tot.status === "OPEN" ? (
          <span className="breathDot" title="Open" aria-label="Open" role="img" style={{ display: "inline-block" }} />
        ) : (
          formatMoney(tot.returnCents, trade.currency ?? "USD")
        )}
      </span>
    </button>
  );
}
