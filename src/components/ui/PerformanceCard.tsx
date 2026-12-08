import { ArrowDownRight, ArrowUpRight } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { Eyebrow } from "@/components/primitives";
import { formatMoney, formatPct } from "@/lib/money";
import { PERF_RANGES, computePctSeries, type PctPoint, type PerfRange } from "@/lib/perf";
import { ALL_ACCOUNTS } from "@/store";
import {
  useIntradayPctSeries,
  useScopeCashFlows,
  useScopeHasNav,
  type ValuePoint,
} from "@/store/selectors";
import { PerformanceChart } from "./PerformanceChart";

type PerformanceCardProps = {
  /** Eyebrow label above the value (e.g. "Total Portfolio Value"). */
  label: string;
  valueCents: number | null;
  series: ValuePoint[];
  /** Scope (accountId or ALL_ACCOUNTS) used to reconstruct an intraday curve
   *  for short ranges (7D / MTD). Omit to always use the daily series. */
  scope?: string;
  /** Base currency of valueCents. Default USD. */
  currency?: string;
};

/**
 * Value + rate-of-return over a selected window + a green-above / red-below
 * performance curve. Daily value series drives the long ranges; short ranges
 * (7D / MTD) upgrade to an intraday-reconstructed curve when available.
 */
export function PerformanceCard({ label, valueCents, series, scope, currency = "USD" }: PerformanceCardProps) {
  const [range, setRange] = useState<PerfRange>("All");

  // Time-weighted: deposits, withdrawals and sub-account transfers are taken
  // out of the curve, matching IBKR's own return figures. When broker NAV
  // history exists, stick to it on 7D/MTD instead of overriding with a static
  // holdings intraday back-projection (which ignores trades & cash flows).
  const resolvedScope = scope ?? ALL_ACCOUNTS;
  const hasNav = useScopeHasNav(resolvedScope);
  const { flows } = useScopeCashFlows(resolvedScope);
  const dailyPct = useMemo(() => computePctSeries(series, range, flows), [series, range, flows]);
  const intraday = useIntradayPctSeries(hasNav ? null : (scope ?? null), range);

  // While an intraday series is expected but its bars are still in flight
  // (e.g. right after a range toggle), hold the last settled curve for THIS
  // scope instead of flashing the daily fallback — never carry a curve across
  // an account scope switch.
  const [settled, setSettled] = useState<{
    scope: string | undefined;
    points: PctPoint[];
    usingIntraday: boolean;
  } | null>(null);
  const sameScopeSettled = settled && settled.scope === scope ? settled : null;
  let usingIntraday = intraday.active;
  let pct = usingIntraday ? intraday.points : dailyPct;
  const holding = intraday.pending && !intraday.active && sameScopeSettled != null;
  if (holding) {
    pct = sameScopeSettled.points;
    usingIntraday = sameScopeSettled.usingIntraday;
  }
  useEffect(() => {
    if (!holding && pct.length >= 2) {
      setSettled({ scope, points: pct, usingIntraday });
    }
  }, [holding, pct, scope, usingIntraday]);

  const periodReturn = pct.length > 0 ? pct[pct.length - 1]!.value / 100 : null;
  const tone =
    periodReturn == null ? "neutral" : periodReturn >= 0 ? "gain" : "loss";

  return (
    <div className="perfCard">
      <div className="perfCard__head">
        <div className="perfCard__value">
          <Eyebrow>{label}</Eyebrow>
          {valueCents == null ? (
            <div className="heroValue" style={{ color: "var(--text-tertiary)" }}>
              —
            </div>
          ) : (
            <BigValue cents={valueCents} currency={currency} />
          )}
        </div>

        <div className="perfCard__ror">
          <span className="perfCard__rorLabel">Rate of Return ({range})</span>
          {periodReturn == null ? (
            <span className="perfCard__rorValue perfCard__rorValue--neutral">—</span>
          ) : (
            <span className={`perfCard__rorValue perfCard__rorValue--${tone}`}>
              {tone === "loss" ? (
                <ArrowDownRight size={18} strokeWidth={1.75} />
              ) : (
                <ArrowUpRight size={18} strokeWidth={1.75} />
              )}
              {formatPct(periodReturn)}
            </span>
          )}
        </div>
      </div>

      {pct.length < 2 ? (
        <div className="perfCard__chartEmpty">
          {series.length < 2 ? "Loading performance…" : "Not enough history for this range"}
        </div>
      ) : (
        <PerformanceChart
          data={pct}
          height={300}
          format="percent"
          timeVisible={usingIntraday}
          currency={currency}
        />
      )}

      <div className="perfRanges" role="tablist" aria-label="Performance range">
        {PERF_RANGES.map((r) => (
          <button
            key={r}
            type="button"
            role="tab"
            aria-selected={range === r}
            className={
              range === r ? "perfRanges__pill perfRanges__pill--active" : "perfRanges__pill"
            }
            onClick={() => setRange(r)}
          >
            {r}
          </button>
        ))}
      </div>
    </div>
  );
}

function BigValue({ cents, currency }: { cents: number; currency: string }) {
  // Split at the decimal point so the fraction renders in the smaller cap;
  // zero-decimal currencies (KRW, JPY) have no split.
  const formatted = formatMoney(cents, currency);
  const dot = formatted.lastIndexOf(".");
  const main = dot >= 0 ? formatted.slice(0, dot) : formatted;
  const frac = dot >= 0 ? formatted.slice(dot) : null;
  return (
    <div className="heroValue">
      {main}
      {frac && <span className="heroValue__cents">{frac}</span>}
    </div>
  );
}
