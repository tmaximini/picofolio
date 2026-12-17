import { useEffect, useState, type ReactNode } from "react";
import { Check, Copy } from "lucide-react";
import { Button } from "@/components/primitives";
import { FLEX_SECTIONS, type FlexSectionLabel } from "@/lib/ibkr/flexParser";

/** What each Flex section powers in Picofolio — shown in the guide and in the
 *  sync card's "missing sections" callout. */
export const SECTION_PURPOSE: Record<FlexSectionLabel, string> = {
  Trades: "your fills — the journal, calendar and realized P&L",
  "Open Positions": "holdings and account value (without it the account shows 0)",
  "Cash Report": "your cash balance",
  "Net Asset Value (NAV) in Base": "IBKR's daily account value — the performance chart and returns",
  "Cash Transactions": "deposits and withdrawals, so they don't count as gains or losses",
  Transfers: "money and positions moved between your sub-accounts, same reason",
};

/** Prompt for IBKR's "Configure Flex with AI" — its box caps input at 200
 *  chars. Asking for "all fields" across all six sections makes IBKR's AI
 *  enumerate ~350+ fields and time out; omitting a name lets it invent one
 *  with punctuation that fails on save (`NAME_INVALID_CHARS`). */
export const FLEX_AI_PROMPT = `Activity Flex Query named picofolio, XML, Last 365 Calendar Days: ${FLEX_SECTIONS.map(
  (s) => (s.label === "Trades" ? "Trades (with Trade ID)" : s.label),
).join(", ")}`;

/** Step-by-step: IBKR's AI query builder first, manual setup tucked below. */
export function IbkrSetupGuide() {
  return (
    <div className="ibkrGuide">
      <p className="ibkrGuide__intro">
        Done on the IBKR website (Client Portal — TWS and mobile can't edit Flex queries).
        Paper accounts (<code>DU…</code>) work the same.
      </p>

      <ol className="ibkrHelp">
        <Step n={1} title="Get a Flex token">
          <p>
            Sign in at{" "}
            <a href="https://www.interactivebrokers.com/sso/Login" target="_blank" rel="noopener noreferrer">
              interactivebrokers.com
            </a>{" "}
            → <strong>Performance &amp; Reports → Flex Queries</strong>. Under{" "}
            <strong>Flex Web Service Configuration</strong>, turn the service on, click{" "}
            <strong>Generate token</strong>, and copy it.
          </p>
          <p className="ibkrGuide__hint">
            Pick the longest validity offered, and leave IP restriction empty (requests come from
            Picofolio's relay).
          </p>
        </Step>

        <Step n={2} title="Let IBKR's AI build the query">
          <p>
            On the same page, open <strong>Configure Flex with AI</strong>, paste this prompt, and
            click <strong>Generate Flex Query</strong>:
          </p>
          <FlexAiPrompt />
          <p className="ibkrGuide__hint">
            Before saving, open <strong>Trades</strong> and verify <strong>Execution</strong> and
            all fields are ticked (IBKR's AI occasionally picks only a subset), and make sure the
            query name has only letters/numbers (e.g. <code>picofolio</code>).
          </p>
        </Step>

        <Step n={3} title="Save, paste & sync">
          <p>
            Save the query to get its <strong>Query ID</strong> in the list, paste both into the
            fields above, and press <strong>Sync now</strong>.
          </p>
          <p className="ibkrGuide__hint">
            The first sync can take a minute while IBKR builds the statement; Picofolio waits and
            retries on its own.
          </p>
        </Step>
      </ol>

      <div className="ibkrGuide__extras">
        <details className="ibkrGuide__extra">
          <summary>Set up manually without AI — format, period &amp; the six sections</summary>
          <div className="ibkrGuide__extraBody">
            <p>
              Under <strong>Activity Flex Query</strong>, press <strong>+</strong>, name it (e.g.{" "}
              <code>picofolio</code>), and set Format <strong>XML</strong> and Period{" "}
              <strong>Last 365 Calendar Days</strong> (leave date and time formats at defaults).
            </p>
            <p>
              Tick these six sections — in each popup, check the top box to select all fields, and
              leave the other sections off:
            </p>
            <ul className="ibkrGuide__sections">
              {FLEX_SECTIONS.map((s) => (
                <li key={s.tag}>
                  <strong>{s.label}</strong> — {SECTION_PURPOSE[s.label]}
                </li>
              ))}
            </ul>
          </div>
        </details>

        <details className="ibkrGuide__extra">
          <summary>Already connected? Update your existing query</summary>
          <div className="ibkrGuide__extraBody">
            <p>
              In Client Portal → <strong>Performance &amp; Reports → Flex Queries</strong>, click
              the pencil next to your query (matching the Query ID above), tick any missing section
              (or open <strong>Trades</strong> → <strong>Execution</strong> + Select All), click{" "}
              <strong>Save</strong>, then <strong>Sync now</strong> here. Your Query ID and token
              stay the same.
            </p>
          </div>
        </details>
      </div>
    </div>
  );
}

/** Copyable prompt for IBKR's "Configure Flex with AI" builder. */
function FlexAiPrompt() {
  const [copied, setCopied] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const t = window.setTimeout(() => setCopied(false), 1800);
    return () => window.clearTimeout(t);
  }, [copied]);

  const copy = () => {
    navigator.clipboard
      .writeText(FLEX_AI_PROMPT)
      .then(() => {
        setFailed(false);
        setCopied(true);
      })
      .catch(() => setFailed(true));
  };

  return (
    <div className="ibkrGuide__ai">
      <div className="ibkrGuide__aiHead">
        <span className="eyebrow">AI prompt · paste into IBKR</span>
        <Button size="sm" onClick={copy} aria-label="Copy AI prompt">
          {copied ? (
            <Check size={13} strokeWidth={1.5} className="ibkrGuide__copiedIcon" />
          ) : (
            <Copy size={13} strokeWidth={1.5} />
          )}
          {copied ? "Copied" : "Copy prompt"}
        </Button>
      </div>
      <code className="ibkrGuide__aiPrompt">{FLEX_AI_PROMPT}</code>
      {failed && (
        <div className="ibkrGuide__aiError">
          Clipboard blocked by the browser — select the prompt above and copy it manually.
        </div>
      )}
    </div>
  );
}

function Step({ n, title, children }: { n: number; title: string; children: ReactNode }) {
  return (
    <li className="ibkrHelp__step">
      <span className="ibkrHelp__num">{n}</span>
      <div>
        <div className="ibkrHelp__title">{title}</div>
        <div className="ibkrHelp__body">{children}</div>
      </div>
    </li>
  );
}
