import { useEffect, useRef, useState, type ReactNode } from "react";
import { useSearchParams } from "react-router-dom";
import { ExternalLink, Eye, EyeOff } from "lucide-react";
import { Button, ConfirmButton } from "@/components/primitives";
import {
  useMarketDataToken,
  usePushToast,
  useRefreshAll,
  useSetMarketDataToken,
} from "@/store/selectors";

/** App-level BYOK token for live US equity option marks (MarketData.app),
 *  with clear feed coverage notes and step-by-step setup instructions. */
export function MarketDataCard() {
  const token = useMarketDataToken();
  const setToken = useSetMarketDataToken();
  const refreshAll = useRefreshAll();
  const pushToast = usePushToast();
  const [searchParams] = useSearchParams();

  const cardRef = useRef<HTMLElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [show, setShow] = useState(false);
  const [draft, setDraft] = useState(token ?? "");

  const trimmed = draft.trim();
  const dirty = trimmed !== (token ?? "");

  // Reflect the stored token if it changes after mount (persist hydration, or a
  // save/clear from elsewhere). The seed in useState only runs once, so without
  // this the field can show empty even when a token is persisted.
  useEffect(() => {
    setDraft(token ?? "");
  }, [token]);

  // Deep-link target from the "Add token →" hint on an option chart/table.
  useEffect(() => {
    if (searchParams.get("focus") !== "marketdata") return;
    cardRef.current?.scrollIntoView({ block: "center", behavior: "smooth" });
    inputRef.current?.focus();
  }, [searchParams]);

  const onSave = () => {
    const next = trimmed || null;
    setToken(next);
    if (next) void refreshAll({ force: true });
    pushToast({
      kind: next ? "success" : "info",
      title: next ? "MarketData.app token saved — refreshing options" : "Token cleared",
      duration: 3000,
    });
  };

  return (
    <section className="settingsCard" ref={cardRef}>
      <div className="settingsCard__head">
        <div>
          <h2 className="settingsCard__title">Market data · Options &amp; Futures</h2>
          <div className="settingsCard__sub">
            Live marks and charts for open US equity options require your own{" "}
            <a
              href="https://www.marketdata.app/"
              target="_blank"
              rel="noopener noreferrer"
              className="settingsLink"
            >
              MarketData.app
            </a>{" "}
            API token (free tier: 100 requests/day; paid plans for larger option
            books). Stored locally in your browser and forwarded only through
            Picofolio's stateless relay.
          </div>
        </div>
      </div>

      <dl className="feedCoverage" aria-label="Market data coverage">
        <div className="feedCoverage__row">
          <dt>Stocks &amp; ETFs</dt>
          <dd>Built-in public quote feed — no token needed.</dd>
        </div>
        <div className="feedCoverage__row">
          <dt>Open US equity options</dt>
          <dd>
            Requires a <strong>MarketData.app</strong> token for live marks &amp;
            charts (falls back to IBKR's last EOD mark without one).
          </dd>
        </div>
        <div className="feedCoverage__row">
          <dt>Futures &amp; futures options</dt>
          <dd>
            Valued from IBKR Flex marks, fills &amp; daily NAV (MarketData.app does
            not carry futures; no live futures feed yet).
          </dd>
        </div>
      </dl>

      <div className="tradeForm__field" style={{ marginBottom: "var(--space-4)" }}>
        <label className="tradeForm__label" htmlFor="marketdata-token">
          MarketData.app API token
        </label>
        <div className="secretField">
          <input
            id="marketdata-token"
            ref={inputRef}
            className="tradeForm__input num"
            type={show ? "text" : "password"}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder="paste your MarketData.app token"
            // Keep API tokens out of browser password managers.
            autoComplete="new-password"
            data-1p-ignore
            data-lpignore="true"
            spellCheck={false}
          />
          <button
            type="button"
            className="btn btn--icon"
            onClick={() => setShow((v) => !v)}
            aria-label={show ? "Hide token" : "Show token"}
            title={show ? "Hide" : "Show"}
          >
            {show ? (
              <EyeOff size={13} strokeWidth={1.75} />
            ) : (
              <Eye size={13} strokeWidth={1.75} />
            )}
          </button>
        </div>
      </div>

      <div className="ibkrActions">
        <Button variant={dirty ? "primary" : "default"} onClick={onSave} disabled={!dirty}>
          Save token
        </Button>
        {token && (
          <ConfirmButton
            confirmLabel="Remove token?"
            onConfirm={() => {
              setDraft("");
              setToken(null);
              pushToast({ kind: "info", title: "Token removed", duration: 3000 });
            }}
          >
            Remove
          </ConfirmButton>
        )}
        <a
          href="https://www.marketdata.app/dashboard"
          target="_blank"
          rel="noopener noreferrer"
          className="btn"
        >
          <span>Open MarketData.app</span>
          <ExternalLink size={12} strokeWidth={1.75} />
        </a>
        <span className={`syncStatus syncStatus--${token ? "ok" : "idle"}`}>
          <i aria-hidden />
          {token ? "Connected" : "Not set"}
        </span>
      </div>

      {token ? (
        <div className="ibkrGuide__extras" style={{ marginTop: "var(--space-4)" }}>
          <details className="ibkrGuide__extra">
            <summary>How to get or rotate a MarketData.app token</summary>
            <div className="ibkrGuide__extraBody">
              <MarketDataSteps />
            </div>
          </details>
        </div>
      ) : (
        <div className="marketGuide">
          <div className="marketGuide__head">How to get a token (2 minutes)</div>
          <MarketDataSteps />
        </div>
      )}
    </section>
  );
}

function MarketDataSteps() {
  return (
    <ol className="ibkrHelp">
      <GuideStep n={1} title="Create a MarketData.app account">
        <p>
          Sign up at{" "}
          <a
            href="https://www.marketdata.app/dashboard"
            target="_blank"
            rel="noopener noreferrer"
          >
            marketdata.app/dashboard
          </a>
          . The <strong>Free Forever</strong> tier includes{" "}
          <code>100</code> API requests/day (enough for a handful of open
          contracts); pick a paid plan if you track many open option positions or
          refresh frequently.
        </p>
      </GuideStep>

      <GuideStep n={2} title="Copy your API token">
        <p>
          In the MarketData.app dashboard, open <strong>API Tokens</strong> and
          copy your personal token.
        </p>
      </GuideStep>

      <GuideStep n={3} title="Paste &amp; save above">
        <p>
          Paste the token into <strong>MarketData.app API token</strong> above and
          press <strong>Save token</strong>. Open US equity option marks and charts
          refresh automatically.
        </p>
        <p className="ibkrGuide__hint">
          Closed option trades, multi-leg spreads, futures, and account NAV always
          come from your IBKR Flex statement — no extra subscription needed for
          those.
        </p>
      </GuideStep>
    </ol>
  );
}

function GuideStep({ n, title, children }: { n: number; title: string; children: ReactNode }) {
  return (
    <li className="ibkrHelp__step">
      <span className="ibkrHelp__num" aria-hidden>{n}</span>
      <div>
        <div className="ibkrHelp__title">{title}</div>
        <div className="ibkrHelp__body">{children}</div>
      </div>
    </li>
  );
}
