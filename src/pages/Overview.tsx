import { ArrowRight } from "lucide-react";
import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { Topbar } from "@/components/layout";
import { Badge, Button, Card, EmptyState, Stat } from "@/components/primitives";
import {
  AccountStatCard,
  HoldingsTable,
  JournalStats,
  PerformanceCard,
  PortfolioPerformanceCard,
} from "@/components/ui";
import { TradeViewModal } from "@/features/trades/TradeViewModal";
import { rangeToParam } from "@/lib/dateRange";
import type { AccountUse } from "@/lib/mock";
import { formatMoney, formatPct, toneOf } from "@/lib/money";
import { formatSpan } from "@/lib/dateRange";
import { ALL_ACCOUNTS } from "@/store";
import {
  useAccountBaseCurrency,
  useAccountById,
  useAccountDeltaCents,
  useAccountReturn,
  useAccountTrackFrom,
  useAccountValueCents,
  useAccountValueSeries,
  useAccounts,
  useHoldings,
  useRefreshAll,
  useSeedDemoData,
  useSelectedAccountId,
  useSetSelectedAccount,
  useTrades,
} from "@/store/selectors";

export function Overview() {
  const scope = useSelectedAccountId();
  const refreshAll = useRefreshAll();

  // Initial load on mount — kicks off Yahoo fetches for every holding.
  useEffect(() => {
    refreshAll();
  }, [refreshAll]);

  if (scope === ALL_ACCOUNTS) return <ConsolidatedOverview />;
  return <AccountOverview accountId={scope} />;
}

// ---------- All Accounts (consolidated) ----------

function ConsolidatedOverview() {
  const accounts = useAccounts();
  const setSelected = useSetSelectedAccount();
  const seedDemo = useSeedDemoData();
  const refreshAll = useRefreshAll();

  // Post-"Start empty" state: no accounts at all. Offer the two ways forward
  // rather than rendering a wall of zeroed-out cards.
  if (accounts.length === 0) {
    return (
      <>
        <Topbar title="Overview" subtitle="All accounts" />
        <EmptyState
          title="No accounts yet"
          body="Connect an Interactive Brokers account to track real positions and trades, or load the demo data to explore Picofolio first."
          action={
            <>
              <Button
                variant="primary"
                onClick={() => {
                  seedDemo();
                  void refreshAll();
                }}
              >
                Load demo data
              </Button>
              <Link to="/settings" className="btn">
                Connect IBKR
              </Link>
            </>
          }
        />
      </>
    );
  }

  return (
    <>
      <Topbar title="Overview" subtitle="All accounts" />

      <PortfolioPerformanceCard />

      <div className="accountRow">
        {accounts.map((a) => (
          <AccountStatCard
            key={a.id}
            accountId={a.id}
            onClick={() => setSelected(a.id)}
          />
        ))}
      </div>

      {/* Combined: Investing leads (no single account's primaryUse to honor). */}
      <InvestingPanel />
      <TradingPanel scope={ALL_ACCOUNTS} />
    </>
  );
}

// ---------- Single account ----------

function AccountOverview({ accountId }: { accountId: string }) {
  const account = useAccountById(accountId);
  const allHoldings = useHoldings();
  const trades = useTrades();
  const value = useAccountValueCents(accountId);
  const baseCurrency = useAccountBaseCurrency(accountId);
  const trackFrom = useAccountTrackFrom(accountId);
  const valueSeries = useAccountValueSeries(accountId);
  const ret = useAccountReturn(accountId);
  const dayDelta = useAccountDeltaCents(accountId, "1D");
  const weekDelta = useAccountDeltaCents(accountId, "1W");
  const monthDelta = useAccountDeltaCents(accountId, "1M");

  if (!account) {
    return <Topbar title="Account not found" subtitle="Pick another from the switcher" sync={false} />;
  }

  const positions = allHoldings.filter((h) => h.accountId === accountId).length;
  const accountTrades = trades.filter((t) => t.accountId === accountId).length;
  const isEmpty = positions === 0 && accountTrades === 0;

  return (
    <>
      <Topbar
        title={account.name}
        subtitle={[
          `${formatMoney(account.cashCents, baseCurrency)} cash`,
          `${positions} ${positions === 1 ? "position" : "positions"}`,
          ...(trackFrom
            ? [
                trackFrom.source === "auto-reset"
                  ? `reset detected ${formatSpan({ fromKey: trackFrom.date, toKey: trackFrom.date })}`
                  : `tracked from ${formatSpan({ fromKey: trackFrom.date, toKey: trackFrom.date })}`,
              ]
            : []),
        ].join(" · ")}
      />

      {isEmpty ? (
        <EmptyAccount name={account.name} hasConnection={Boolean(account.flexConnectionId)} />
      ) : (
        <>
          <PerformanceCard
            label="Account Value"
            valueCents={value}
            series={valueSeries}
            scope={accountId}
            currency={baseCurrency}
          />

          <Card style={{ marginBottom: "var(--space-5)" }}>
            <div className="accountStatsRow accountStatsRow--deltas">
              <ReturnStatCell
                label="Total Return"
                gainCents={ret?.gainCents ?? null}
                pct={ret?.returnPct ?? null}
                currency={baseCurrency}
              />
              <DeltaStat label="Day" cents={dayDelta} baseValue={value} currency={baseCurrency} />
              <DeltaStat label="Week" cents={weekDelta} baseValue={value} currency={baseCurrency} />
              <DeltaStat label="Month" cents={monthDelta} baseValue={value} currency={baseCurrency} />
            </div>
          </Card>

          {/* Two lenses on the same account. Order follows the soft primaryUse
              hint; neither is ever hidden — an empty lens collapses to a line. */}
          {lensOrder(account.primaryUse).map((lens) =>
            lens === "investing" ? (
              <InvestingPanel
                key="investing"
                accountId={accountId}
                cashCents={account.cashCents}
              />
            ) : (
              <TradingPanel key="trading" scope={accountId} />
            ),
          )}
        </>
      )}
    </>
  );
}

/** Panel order from the account's soft lens hint: trading-led accounts show
 *  the Trading panel first; everything else leads with Investing. */
function lensOrder(use: AccountUse | undefined): ("investing" | "trading")[] {
  return use === "trading" ? ["trading", "investing"] : ["investing", "trading"];
}

// ---------- Lenses ----------

/** Investing lens — the holdings table. Combined when no accountId is given. */
function InvestingPanel({
  accountId,
  cashCents,
}: {
  accountId?: string;
  cashCents?: number;
}) {
  const holdings = useHoldings();
  const positions = accountId
    ? holdings.filter((h) => h.accountId === accountId).length
    : holdings.length;

  return (
    <section>
      <div className="sectionHead">
        <h2 className="sectionTitle">Investing</h2>
        <Badge>{positions} positions</Badge>
      </div>
      {positions === 0 ? (
        <LensEmpty>No positions yet</LensEmpty>
      ) : (
        <Card flush>
          <HoldingsTable accountId={accountId} cashCents={cashCents} />
        </Card>
      )}
    </section>
  );
}

/** Trading lens — the journal summary. Empty (no trades in scope) collapses. */
function TradingPanel({ scope }: { scope: string }) {
  const trades = useTrades();
  const count =
    scope === ALL_ACCOUNTS
      ? trades.length
      : trades.filter((t) => t.accountId === scope).length;
  const [viewTradeId, setViewTradeId] = useState<string | null>(null);
  const navigate = useNavigate();

  return (
    <section style={{ marginTop: "var(--space-5)" }}>
      <div className="sectionHead">
        <h2 className="sectionTitle">Trading</h2>
        <Link to="/activity" className="sectionHead__link">
          View journal
          <ArrowRight size={13} strokeWidth={1.75} />
        </Link>
      </div>
      {count === 0 ? (
        <LensEmpty>No trades logged yet</LensEmpty>
      ) : (
        <JournalStats
          scope={scope}
          onOpenTrade={setViewTradeId}
          onOpenJournal={(rangeKey) =>
            navigate(`/activity?range=${rangeToParam(rangeKey)}`)
          }
        />
      )}
      {viewTradeId && (
        <TradeViewModal tradeId={viewTradeId} onClose={() => setViewTradeId(null)} />
      )}
    </section>
  );
}

/** One-line collapsed state for a lens with no data — keeps the two-panel
 *  rhythm consistent instead of vanishing. */
function LensEmpty({ children }: { children: React.ReactNode }) {
  return (
    <Card>
      <div className="overviewLensEmpty">{children}</div>
    </Card>
  );
}

function EmptyAccount({ name, hasConnection }: { name: string; hasConnection: boolean }) {
  return (
    <Card>
      <div className="emptyState">
        <div className="emptyState__title">{name} is empty</div>
        <div className="emptyState__body">
          {hasConnection
            ? "Sync this account's IBKR connection from Settings, or add a trade to get started."
            : "Connect an IBKR Flex Query in Settings, or add a trade to get started."}
        </div>
      </div>
    </Card>
  );
}

function ReturnStatCell({
  label,
  gainCents,
  pct,
  currency = "USD",
}: {
  label: string;
  gainCents: number | null;
  pct: number | null;
  currency?: string;
}) {
  if (gainCents == null) return <Stat label={label} value={<Dash />} />;
  const tone = toneOf(gainCents);
  const color = tone === "neutral" ? "var(--text-primary)" : `var(--${tone})`;
  return (
    <Stat
      label={label}
      value={<span style={{ color }}>{formatMoney(gainCents, currency)}</span>}
      delta={
        pct != null
          ? { value: formatPct(pct), tone: tone === "neutral" ? "neutral" : tone }
          : undefined
      }
    />
  );
}

function DeltaStat({
  label,
  cents,
  baseValue,
  currency = "USD",
}: {
  label: string;
  cents: number | null;
  baseValue?: number | null;
  currency?: string;
}) {
  if (cents == null) return <Stat label={label} value={<Dash />} />;
  const tone = toneOf(cents);
  const color = tone === "neutral" ? "var(--text-primary)" : `var(--${tone})`;
  // Express delta as % of the period-start value: start = current − delta.
  // Require start > 0 so a large withdrawal (baseValue < flow-adjusted gain)
  // never flips a positive dollar gain into a negative percentage.
  const start = baseValue != null && baseValue - cents > 0 ? baseValue - cents : null;
  const pct = start != null ? cents / start : null;
  return (
    <Stat
      label={label}
      value={<span style={{ color }}>{formatMoney(cents, currency)}</span>}
      delta={
        pct != null
          ? { value: formatPct(pct), tone: tone === "neutral" ? "neutral" : tone }
          : undefined
      }
    />
  );
}

function Dash() {
  return <span style={{ color: "var(--text-tertiary)" }}>—</span>;
}
