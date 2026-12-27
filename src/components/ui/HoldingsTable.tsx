import { Fragment, useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { ChevronRight } from "lucide-react";
import type { ColumnDef } from "@tanstack/react-table";
import type { Holding } from "@/lib/mock";
import type { HoldingsRowItem, OptionGroupRow } from "@/lib/holdingGroups";
import { formatLegTag } from "@/lib/optionStrategy";
import { contractMultiplier, formatOptionLabel, parseOccSymbol } from "@/lib/optionSymbol";
import { formatMoney, formatPct, toneOf } from "@/lib/money";
import {
  useAccountBaseCurrency,
  useAccountValueCents,
  useAccounts,
  useGroupedHoldings,
  useHoldingsMetrics,
  useMarketDataToken,
  useOptionPricingError,
  type HoldingMetrics,
} from "@/store/selectors";
import { HoldingDetail } from "./HoldingDetail";
import { SortableTable } from "./SortableTable";

type HoldingsTableProps = {
  /** Account.id to filter rows by. Omit = all accounts (shows Account column). */
  accountId?: string;
  /** When set together with `accountId`, renders a Cash row + Weight column. */
  cashCents?: number;
};

export function HoldingsTable({ accountId, cashCents }: HoldingsTableProps = {}) {
  const metrics = useHoldingsMetrics(accountId);
  const rows = useGroupedHoldings(accountId);
  const accounts = useAccounts();
  const totalValueCents = useAccountValueCents(accountId ?? "");
  const baseCurrency = useAccountBaseCurrency(accountId);
  const marketDataToken = useMarketDataToken();
  const [expanded, setExpanded] = useState<string | null>(null);
  const openOptionSymbols = useMemo(
    () =>
      metrics
        .map((m) => m.holding.symbol)
        .filter((s) => parseOccSymbol(s) != null),
    [metrics],
  );
  const optionFetchError = useOptionPricingError(openOptionSymbols);
  const needsOptionToken = !marketDataToken && openOptionSymbols.length > 0;

  const accountNameById = useMemo(
    () => new Map(accounts.map((a) => [a.id, a.name])),
    [accounts],
  );

  const toggle = (key: string) =>
    setExpanded((cur) => (cur === key ? null : key));

  const showAccount = !accountId;
  const showWeight = Boolean(accountId);
  const showCashRow = Boolean(accountId) && cashCents != null;

  // Headless column model — drives the header row + sorting. The numbers come
  // from the precomputed metrics / grouped spread aggregates so sorting works
  // seamlessly across stocks, standalone options, futures, and multi-leg spreads.
  const columns = useMemo<ColumnDef<HoldingsRowItem>[]>(() => {
    const numMeta = { meta: { align: "right" as const }, sortUndefined: "last" as const };
    const cols: ColumnDef<HoldingsRowItem>[] = [
      { id: "caret", header: "", enableSorting: false },
      {
        id: "symbol",
        header: "Symbol",
        accessorFn: (item) =>
          item.kind === "option-group"
            ? item.underlying
            : (parseOccSymbol(item.metrics.holding.symbol)?.underlying ??
              item.metrics.holding.symbol),
      },
    ];
    if (showAccount) {
      cols.push({
        id: "account",
        header: "Account",
        accessorFn: (item) =>
          accountNameById.get(
            item.kind === "option-group" ? item.accountId : item.metrics.holding.accountId,
          ) ?? "",
      });
    }
    cols.push(
      {
        id: "qty",
        header: "Qty",
        accessorFn: (item) =>
          item.kind === "option-group" ? item.qty : item.metrics.holding.qty,
        ...numMeta,
      },
      {
        id: "price",
        header: "Price",
        accessorFn: (item) =>
          item.kind === "option-group"
            ? (item.netPriceCents ?? undefined)
            : (item.metrics.priceCents ?? undefined),
        ...numMeta,
      },
      {
        id: "value",
        header: "Value",
        accessorFn: (item) =>
          item.kind === "option-group"
            ? (item.valueCents ?? undefined)
            : (item.metrics.valueCents ?? undefined),
        ...numMeta,
      },
    );
    if (showWeight) {
      cols.push({
        id: "weight",
        header: "Weight",
        accessorFn: (item) => {
          if (item.kind === "single" && item.metrics.holding.market === "FUTURE") {
            return undefined;
          }
          const v = item.kind === "option-group" ? item.valueCents : item.metrics.valueCents;
          return v != null && totalValueCents != null && totalValueCents > 0
            ? v / totalValueCents
            : undefined;
        },
        ...numMeta,
      });
    }
    cols.push(
      {
        id: "day",
        header: "Day",
        accessorFn: (item) =>
          item.kind === "option-group"
            ? (item.dayCents ?? undefined)
            : (item.metrics.dayCents ?? undefined),
        ...numMeta,
      },
      {
        id: "unreal",
        header: "Unreal. P/L",
        accessorFn: (item) =>
          item.kind === "option-group"
            ? (item.unrealCents ?? undefined)
            : (item.metrics.unrealCents ?? undefined),
        ...numMeta,
      },
    );
    return cols;
  }, [showAccount, showWeight, accountNameById, totalValueCents]);

  const colSpan = columns.length;

  return (
    <>
      <SortableTable
        className="holdings"
        minWidth={760}
        data={rows}
        columns={columns}
        getRowId={(item) => item.id}
        initialSorting={[{ id: "value", desc: true }]}
        renderRow={(item) =>
          item.kind === "option-group" ? (
            <OptionGroupRowView
              group={item}
              accountName={accountNameById.get(item.accountId) ?? "—"}
              isOpen={expanded === item.id}
              onToggle={toggle}
              showAccount={showAccount}
              showWeight={showWeight}
              totalValueCents={totalValueCents}
              colSpan={colSpan}
            />
          ) : (
            <HoldingRow
              metrics={item.metrics}
              rowId={item.id}
              accountName={accountNameById.get(item.metrics.holding.accountId) ?? "—"}
              isOpen={expanded === item.id}
              onToggle={toggle}
              showAccount={showAccount}
              showWeight={showWeight}
              totalValueCents={totalValueCents}
              colSpan={colSpan}
            />
          )
        }
        footer={
          showCashRow ? (
            <CashRow
              cashCents={cashCents!}
              currency={baseCurrency}
              totalValueCents={totalValueCents}
              showAccount={showAccount}
              showWeight={showWeight}
            />
          ) : null
        }
      />
      {(needsOptionToken || optionFetchError) && (
        <div className="holdings__notice">
          <span>
            {needsOptionToken
              ? "Open US equity options are using IBKR's last EOD mark. Live option marks and charts require a MarketData.app API token (free tier or paid)."
              : `${optionFetchError} — open US equity options are falling back to IBKR's last EOD mark.`}
          </span>
          <Link to="/settings?focus=marketdata" className="holdings__noticeLink">
            {needsOptionToken ? "Add token & setup guide →" : "Check MarketData.app token →"}
          </Link>
        </div>
      )}
    </>
  );
}

type HoldingRowProps = {
  metrics: HoldingMetrics;
  rowId: string;
  accountName: string;
  isOpen: boolean;
  onToggle: (rowId: string) => void;
  showAccount: boolean;
  showWeight: boolean;
  totalValueCents: number | null;
  colSpan: number;
};

function HoldingRow({
  metrics,
  rowId,
  accountName,
  isOpen,
  onToggle,
  showAccount,
  showWeight,
  totalValueCents,
  colSpan,
}: HoldingRowProps) {
  const { holding, priceCents, currency, baseCurrency, valueCents, dayPct, dayCents, unrealCents, unrealPct } =
    metrics;

  // Futures carry notional exposure rather than funded equity, so dividing
  // notional by account equity would show misleading >100% weights.
  const weight =
    showWeight &&
    holding.market !== "FUTURE" &&
    valueCents != null &&
    totalValueCents != null &&
    totalValueCents > 0
      ? valueCents / totalValueCents
      : null;

  return (
    <Fragment>
      <tr
        className={isOpen ? "holdings__row holdings__row--open" : "holdings__row"}
        onClick={() => onToggle(rowId)}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            onToggle(rowId);
          }
        }}
        tabIndex={0}
        aria-expanded={isOpen}
      >
        <td className="holdings__caret" data-col="caret">
          <ChevronRight size={14} strokeWidth={1.75} />
        </td>
        <td data-col="symbol">
          <HoldingSymbolCell
            holding={holding}
            position={
              priceCents != null
                ? `${holding.qty.toLocaleString("en-US")} × ${formatMoney(priceCents, currency)}`
                : holding.qty.toLocaleString("en-US")
            }
          />
        </td>
        {showAccount && (
          <td data-col="account" style={{ color: "var(--text-secondary)" }}>{accountName}</td>
        )}
        <td className="num" data-col="qty" style={{ color: "var(--text-secondary)" }}>{holding.qty.toLocaleString("en-US")}</td>
        <td className="num" data-col="price" style={{ color: "var(--text-secondary)" }}>
          {priceCents != null ? formatMoney(priceCents, currency) : <Dash />}
        </td>
        <td className="num" data-col="value">
          {valueCents != null ? formatMoney(valueCents, baseCurrency) : <Dash />}
        </td>
        {showWeight && (
          <td className="num" data-col="weight" style={{ color: "var(--text-secondary)" }}>
            {weight != null ? formatPct(weight).replace("+", "") : <Dash />}
          </td>
        )}
        <td className="num" data-col="day">
          {dayCents != null ? (
            <UnrealizedCell cents={dayCents} pct={dayPct} currency={baseCurrency} />
          ) : (
            <Pct value={dayPct} />
          )}
        </td>
        <td className="num" data-col="unreal">
          <UnrealizedCell cents={unrealCents} pct={unrealPct} currency={baseCurrency} />
        </td>
      </tr>
      <ExpandRow holding={holding} open={isOpen} colSpan={colSpan} />
    </Fragment>
  );
}

/** Symbol cell — options render as underlying + CALL/PUT badge + a
 *  "expiry · $strike" label (matching the Activity table); stocks stay plain.
 *  `position` ("150 × $95.80") is a phone-only line that stands in for the
 *  Qty / Price columns hidden at narrow widths. */
function HoldingSymbolCell({ holding, position }: { holding: Holding; position: string }) {
  const isShort = holding.qty < 0;
  const shortBadge = isShort ? (
    <span className="tradeTable__marketBadge tradeTable__marketBadge--short">SHORT</span>
  ) : null;
  const opt = parseOccSymbol(holding.symbol);
  if (opt) {
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: 1 }}>
        <span style={{ display: "inline-flex", alignItems: "center", gap: "var(--space-2)" }}>
          <span style={{ fontWeight: 500 }}>{opt.underlying}</span>
          <span
            className={`tradeTable__marketBadge tradeTable__marketBadge--${
              opt.type === "CALL" ? "call" : "put"
            }`}
          >
            {opt.type}
          </span>
          {shortBadge}
        </span>
        <span
          style={{
            color: "var(--text-tertiary)",
            fontSize: "var(--text-xs)",
            fontFamily: "var(--font-mono)",
            fontVariantNumeric: "tabular-nums",
          }}
        >
          {formatOptionLabel(opt, { includeType: false })}
        </span>
        <span className="holdings__position">{position}</span>
      </div>
    );
  }
  if (holding.market === "FUTURE" || holding.market === "OPTION") {
    const mult = contractMultiplier(holding.symbol, holding.multiplier);
    const badge = holding.market === "FUTURE" ? "FUT" : "OPT";
    const sub =
      holding.market === "FUTURE"
        ? mult !== 1
          ? `×${mult} · Notional`
          : "Notional"
        : mult !== 1
          ? `×${mult}`
          : holding.name;
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: 1 }}>
        <span style={{ display: "inline-flex", alignItems: "center", gap: "var(--space-2)" }}>
          <span style={{ fontWeight: 500 }}>{holding.symbol}</span>
          <span className="tradeTable__marketBadge">{badge}</span>
          {shortBadge}
        </span>
        <span
          style={{
            color: "var(--text-tertiary)",
            fontSize: "var(--text-xs)",
            fontFamily: "var(--font-mono)",
            fontVariantNumeric: "tabular-nums",
          }}
        >
          {sub}
        </span>
        <span className="holdings__position">{position}</span>
      </div>
    );
  }
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: isShort ? 1 : 0 }}>
      <span style={{ display: "inline-flex", alignItems: "center", gap: "var(--space-2)" }}>
        <span style={{ fontWeight: 500 }}>{holding.symbol}</span>
        {shortBadge}
      </span>
      <span className="holdings__name" style={{ color: "var(--text-tertiary)", fontSize: "var(--text-xs)" }}>
        {holding.name}
      </span>
      <span className="holdings__position">{position}</span>
    </div>
  );
}

/** Money over percent, toned by sign — Day and Unreal. P/L cells. */
function UnrealizedCell({
  cents,
  pct,
  currency,
}: {
  cents: number | null;
  pct: number | null;
  currency: string;
}) {
  if (cents == null) return <Dash />;
  const tone = toneOf(cents);
  const color = tone === "neutral" ? "var(--text-primary)" : `var(--${tone})`;
  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        alignItems: "flex-end",
        lineHeight: 1.2,
      }}
    >
      <span style={{ color }}>{formatMoney(cents, currency)}</span>
      {pct != null && (
        <span style={{ color, fontSize: "var(--text-xs)", opacity: 0.85 }}>
          {formatPct(pct)}
        </span>
      )}
    </div>
  );
}

function CashRow({
  cashCents,
  currency,
  totalValueCents,
  showAccount,
  showWeight,
}: {
  cashCents: number;
  currency: string;
  totalValueCents: number | null;
  showAccount: boolean;
  showWeight: boolean;
}) {
  const weight =
    totalValueCents != null && totalValueCents > 0 ? cashCents / totalValueCents : null;
  return (
    <tr className="holdings__row holdings__row--cash">
      <td data-col="caret" />
      <td data-col="symbol">
        <div style={{ display: "flex", flexDirection: "column" }}>
          <span style={{ fontWeight: 500 }}>Cash</span>
          <span style={{ color: "var(--text-tertiary)", fontSize: "var(--text-xs)" }}>
            Available balance
          </span>
        </div>
      </td>
      {showAccount && <td data-col="account" />}
      <td className="num" data-col="qty">
        <Dash />
      </td>
      <td className="num" data-col="price">
        <Dash />
      </td>
      <td className="num" data-col="value">{formatMoney(cashCents, currency)}</td>
      {showWeight && (
        <td className="num" data-col="weight" style={{ color: "var(--text-secondary)" }}>
          {weight != null ? formatPct(weight).replace("+", "") : <Dash />}
        </td>
      )}
      <td className="num" data-col="day">
        <Dash />
      </td>
      <td className="num" data-col="unreal">
        <Dash />
      </td>
    </tr>
  );
}

function Pct({ value }: { value: number | null }) {
  if (value == null) return <Dash />;
  const tone = toneOf(value);
  const color = tone === "neutral" ? "var(--text-secondary)" : `var(--${tone})`;
  return <span style={{ color }}>{formatPct(value)}</span>;
}

function Dash() {
  return <span style={{ color: "var(--text-tertiary)" }}>—</span>;
}

type ExpandRowProps = { holding: Holding; open: boolean; colSpan: number };

function ExpandRow({ holding, open, colSpan }: ExpandRowProps) {
  const [render, setRender] = useState(open);

  useEffect(() => {
    if (open) {
      setRender(true);
      return;
    }
    const t = window.setTimeout(() => setRender(false), 280);
    return () => window.clearTimeout(t);
  }, [open]);

  return (
    <tr className="holdings__expand" aria-hidden={!open}>
      <td colSpan={colSpan} className="holdings__expandCell">
        <div className={open ? "rowExpand rowExpand--open" : "rowExpand"}>
          <div className="rowExpand__inner">
            {render ? <HoldingDetail holding={holding} /> : null}
          </div>
        </div>
      </td>
    </tr>
  );
}

type OptionGroupRowViewProps = {
  group: OptionGroupRow;
  accountName: string;
  isOpen: boolean;
  onToggle: (rowId: string) => void;
  showAccount: boolean;
  showWeight: boolean;
  totalValueCents: number | null;
  colSpan: number;
};

function OptionGroupRowView({
  group,
  accountName,
  isOpen,
  onToggle,
  showAccount,
  showWeight,
  totalValueCents,
  colSpan,
}: OptionGroupRowViewProps) {
  const weight =
    showWeight && group.valueCents != null && totalValueCents != null && totalValueCents > 0
      ? group.valueCents / totalValueCents
      : null;

  const positionSummary =
    group.netPriceCents != null
      ? `${group.qty.toLocaleString("en-US")} × ${formatMoney(group.netPriceCents, group.currency)}`
      : group.qty.toLocaleString("en-US");

  return (
    <Fragment>
      <tr
        className={isOpen ? "holdings__row holdings__row--open" : "holdings__row"}
        onClick={() => onToggle(group.id)}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            onToggle(group.id);
          }
        }}
        tabIndex={0}
        aria-expanded={isOpen}
      >
        <td className="holdings__caret" data-col="caret">
          <ChevronRight size={14} strokeWidth={1.75} />
        </td>
        <td data-col="symbol">
          <div style={{ display: "flex", flexDirection: "column", gap: 1 }}>
            <span style={{ display: "inline-flex", alignItems: "center", gap: "var(--space-2)", flexWrap: "wrap" }}>
              <span style={{ fontWeight: 500 }}>{group.underlying}</span>
              <span className="tradeTable__marketBadge tradeTable__marketBadge--combo">
                {group.badge}
              </span>
              <span className="holdingsGroup__strategy">{group.strategy}</span>
            </span>
            <span
              style={{
                color: "var(--text-tertiary)",
                fontSize: "var(--text-xs)",
                fontFamily: "var(--font-mono)",
                fontVariantNumeric: "tabular-nums",
              }}
            >
              {group.summary}
            </span>
            <span className="holdings__position">{positionSummary}</span>
          </div>
        </td>
        {showAccount && (
          <td data-col="account" style={{ color: "var(--text-secondary)" }}>
            {accountName}
          </td>
        )}
        <td
          className="num"
          data-col="qty"
          style={{ color: "var(--text-secondary)" }}
          title={
            group.isRatio
              ? group.legs
                  .map((m) => `${m.holding.qty > 0 ? "+" : ""}${m.holding.qty}`)
                  .join(" / ")
              : `${group.qty} ${group.qty === 1 ? "spread" : "spreads"}`
          }
        >
          {group.qty.toLocaleString("en-US")}
        </td>
        <td className="num" data-col="price" style={{ color: "var(--text-secondary)" }}>
          {group.netPriceCents != null ? (
            formatMoney(group.netPriceCents, group.currency)
          ) : (
            <Dash />
          )}
        </td>
        <td className="num" data-col="value">
          {group.valueCents != null ? (
            formatMoney(group.valueCents, group.baseCurrency)
          ) : (
            <Dash />
          )}
        </td>
        {showWeight && (
          <td className="num" data-col="weight" style={{ color: "var(--text-secondary)" }}>
            {weight != null ? formatPct(weight).replace("+", "") : <Dash />}
          </td>
        )}
        <td className="num" data-col="day">
          {group.dayCents != null ? (
            <UnrealizedCell
              cents={group.dayCents}
              pct={group.dayPct}
              currency={group.baseCurrency}
            />
          ) : (
            <Pct value={group.dayPct} />
          )}
        </td>
        <td className="num" data-col="unreal">
          <UnrealizedCell
            cents={group.unrealCents}
            pct={group.unrealPct}
            currency={group.baseCurrency}
          />
        </td>
      </tr>
      <GroupExpandRow group={group} open={isOpen} colSpan={colSpan} />
    </Fragment>
  );
}

function GroupExpandRow({
  group,
  open,
  colSpan,
}: {
  group: OptionGroupRow;
  open: boolean;
  colSpan: number;
}) {
  const [render, setRender] = useState(open);
  const [expandedLeg, setExpandedLeg] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setRender(true);
      return;
    }
    const t = window.setTimeout(() => {
      setRender(false);
      setExpandedLeg(null);
    }, 280);
    return () => window.clearTimeout(t);
  }, [open]);

  return (
    <tr className="holdings__expand" aria-hidden={!open}>
      <td colSpan={colSpan} className="holdings__expandCell">
        <div className={open ? "rowExpand rowExpand--open" : "rowExpand"}>
          <div className="rowExpand__inner">
            {render ? (
              <div className="holdingsGroup">
                <div className="holdingsGroup__head">
                  <span className="holdingsGroup__headLabel">
                    {group.strategy} · {group.legs.length} legs
                  </span>
                  <span className="holdingsGroup__headHint">
                    Click a leg to inspect chart &amp; edit
                  </span>
                </div>
                <div className="holdingsGroup__list" role="list">
                  {group.legs.map((leg) => {
                    const key = leg.holding.symbol;
                    const legOpen = expandedLeg === key;
                    const side = leg.holding.qty >= 0 ? "LONG" : "SHORT";
                    const tag = formatLegTag(
                      { symbol: leg.holding.symbol, side, executions: [] },
                      group.multiExpiry,
                    );
                    const qtySigned =
                      leg.holding.qty > 0
                        ? `+${leg.holding.qty.toLocaleString("en-US")}`
                        : leg.holding.qty.toLocaleString("en-US");
                    return (
                      <div key={key} className="holdingsGroup__leg" role="listitem">
                        <button
                          type="button"
                          className={
                            legOpen
                              ? "holdingsGroup__legRow holdingsGroup__legRow--open"
                              : "holdingsGroup__legRow"
                          }
                          aria-expanded={legOpen}
                          onClick={(e) => {
                            e.stopPropagation();
                            setExpandedLeg((cur) => (cur === key ? null : key));
                          }}
                        >
                          <span className="holdingsGroup__legCaret" aria-hidden>
                            <ChevronRight size={12} strokeWidth={1.75} />
                          </span>
                          <span className="holdingsGroup__legId">
                            <span
                              className={`holdingsGroup__legTag holdingsGroup__legTag--${side.toLowerCase()}`}
                            >
                              {tag}
                            </span>
                            <span className="holdingsGroup__legMeta num">
                              {qtySigned} · avg {formatMoney(leg.holding.avgCostCents, leg.currency)}
                            </span>
                          </span>
                          <span className="holdingsGroup__legCol num">
                            <span className="holdingsGroup__colLabel">Mark</span>
                            {leg.priceCents != null ? (
                              formatMoney(leg.priceCents, leg.currency)
                            ) : (
                              <Dash />
                            )}
                          </span>
                          <span className="holdingsGroup__legCol num">
                            <span className="holdingsGroup__colLabel">Value</span>
                            {leg.valueCents != null ? (
                              formatMoney(leg.valueCents, leg.baseCurrency)
                            ) : (
                              <Dash />
                            )}
                          </span>
                          <span className="holdingsGroup__legCol holdingsGroup__legCol--unreal num">
                            <UnrealizedCell
                              cents={leg.unrealCents}
                              pct={leg.unrealPct}
                              currency={leg.baseCurrency}
                            />
                          </span>
                        </button>
                        {legOpen && (
                          <div className="holdingsGroup__legDetail">
                            <HoldingDetail holding={leg.holding} />
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            ) : null}
          </div>
        </div>
      </td>
    </tr>
  );
}
