import { useCallback, useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { ArrowRight, ArrowUpRight, Github } from "lucide-react";
import { BrandMark, Kbd } from "@/components/primitives";
import {
  AllocationDemo,
  DataFlow,
  KeysDemo,
  PaletteDemo,
  PnlCalendar,
  ProductWindow,
  Reveal,
  ReviewDemo,
  WeeklyBars,
} from "@/components/landing";
import { useHotkeys } from "@/lib/hotkeys";
import { prefersReducedMotion } from "@/lib/useInView";
import { ACCOUNT_LONG_TERM_COLOR, ACCOUNT_TRADING_COLOR } from "@/lib/mock";
import {
  useCompleteOnboarding,
  useSeedDemoData,
} from "@/store/selectors";

const REPO = "https://github.com/tmaximini/picofolio";

const NAV_LINKS = [
  { href: "#journal", label: "Journal" },
  { href: "#calendar", label: "Calendar" },
  { href: "#review", label: "Review" },
  { href: "#keys", label: "Keyboard" },
  { href: "#privacy", label: "Privacy" },
  { href: "#faq", label: "FAQ" },
];

const HEADLINE: { text: string; em?: boolean }[][] = [
  [{ text: "One" }, { text: "quiet" }, { text: "ledger" }, { text: "for" }],
  [{ text: "what" }, { text: "you" }, { text: "trade" }, { text: "and" }, { text: "hold.", em: true }],
];

const FACTS = [
  { k: "No sign-up", v: "Open the page and start. There's nothing to register for." },
  { k: "No database", v: "Nothing about your portfolio is stored on a server." },
  { k: "No telemetry", v: "No analytics, no trackers, no pixels." },
  { k: "AGPL-3.0", v: "Every line is public. Read it, fork it, self-host it." },
];

/** Rendered on the page and as FAQPage structured data — one source, so the
 *  markup search engines read always matches what visitors see. */
const FAQ: { q: string; a: string }[] = [
  {
    q: "Is Picofolio free?",
    a: "Yes. Picofolio is free and open source under the AGPL-3.0 licence. There's no account, no subscription and no paid tier.",
  },
  {
    q: "Where is my portfolio data stored?",
    a: "In your browser's local storage, on your device. There is no Picofolio database. Broker and price requests pass through a stateless relay only because brokers refuse requests made directly from a browser — it stores nothing.",
  },
  {
    q: "Do I need an Interactive Brokers account?",
    a: "No. You can add positions and trades by hand for any broker. If you use Interactive Brokers, you can connect a Flex Query to sync trades, positions, cash and daily account value automatically.",
  },
  {
    q: "How does the Interactive Brokers sync work?",
    a: "Create a Flex Query and a Flex Web Service token in IBKR Client Portal, then paste both into Picofolio's Settings. Picofolio pulls the statement when you sync. Access is read-only: it can't place orders or move money.",
  },
  {
    q: "Does it handle options, futures, multi-leg spreads and non-US stocks?",
    a: "Yes. Stocks and ETFs on major exchanges use a built-in public feed in their native currency and convert into your base at daily FX rates. Multi-leg option strategies from IBKR (vertical spreads, iron condors, straddles, butterflies, calendars) group automatically into one trade with net P&L and defined-risk return %. Live marks and charts for open US equity options require your own MarketData.app API token (free 100 req/day tier, or a paid MarketData.app subscription for larger books — setup takes two minutes in Settings). Futures and futures options preserve IBKR contract multipliers (ES ×50, NQ ×20, MES ×5) and value from IBKR Flex marks and fills (no live futures feed yet).",
  },
  {
    q: "Is there a desktop app?",
    a: "Picofolio runs in any modern desktop browser today. A native desktop app is planned.",
  },
];

const FAQ_JSONLD = JSON.stringify({
  "@context": "https://schema.org",
  "@type": "FAQPage",
  mainEntity: FAQ.map((f) => ({
    "@type": "Question",
    name: f.q,
    acceptedAnswer: { "@type": "Answer", text: f.a },
  })),
}).replace(/</g, "\\u003c");

const SPECS: { k: string; v: string }[] = [
  { k: "Broker sync", v: "Interactive Brokers (Flex Query)" },
  { k: "Manual entry", v: "Any stock, ETF, option, or future from any broker" },
  { k: "Accounts", v: "One trading book plus N long-term accounts, one switcher" },
  { k: "Positions", v: "Stocks, ETFs, options, and futures across major exchanges" },
  { k: "Option spreads", v: "Verticals, iron condors, straddles, and calendars grouped as one trade" },
  { k: "Futures", v: "IBKR contract multipliers (ES, NQ, MES, GC, FOPs) valued from Flex marks & fills (no live futures feed yet)" },
  { k: "Currencies", v: "Native listing prices converted at daily FX into your base" },
  { k: "Option marks", v: "Live US equity option marks & charts via MarketData.app (BYOK — free 100 req/day tier or paid)" },
  { k: "Journal", v: "Setups, tags, and notes per trade or session" },
  { k: "Review", v: "Tag mistakes and habits to see what each one costs" },
  { k: "Storage", v: "Browser local storage with snapshots on each sync" },
];

type LandingProps = {
  /** first-run: the visitor must choose demo or empty. about: re-opened from the app. */
  mode: "first-run" | "about";
};

/**
 * The front door. On first run it stands in for the whole app until the
 * visitor picks demo data or an empty start. Set-up users reach it via About.
 * Every illustration is a live miniature of the real UI, not a screenshot.
 */
export function Landing({ mode }: LandingProps) {
  const navigate = useNavigate();
  const seedDemo = useSeedDemoData();
  const complete = useCompleteOnboarding();
  const [scrolled, setScrolled] = useState(false);
  const firstRun = mode === "first-run";

  // Seed, then hard-load the overview: the store persists synchronously, so
  // the reload rehydrates with the demo portfolio and pages fetch prices on mount.
  const startWithDemo = useCallback(() => {
    seedDemo();
    window.location.assign("/overview");
  }, [seedDemo]);
  const startEmpty = useCallback(() => {
    complete();
    navigate("/overview", { replace: true });
  }, [complete, navigate]);
  const backToApp = useCallback(() => navigate("/overview"), [navigate]);

  const bindings = useMemo(
    () =>
      firstRun
        ? [
            { combo: "d", handler: startWithDemo },
            { combo: "e", handler: startEmpty },
          ]
        : [{ combo: "escape", handler: backToApp }],
    [firstRun, startWithDemo, startEmpty, backToApp],
  );
  useHotkeys(bindings);

  useEffect(() => {
    window.scrollTo(0, 0);
    const onScroll = () => setScrolled(window.scrollY > 12);
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  // In-page anchors scroll without touching the URL. A hash change is a
  // navigation, and in About mode that drops the router state that keeps "/"
  // on the landing page — the links used to bounce a set-up user into the app.
  const scrollTo = (e: React.MouseEvent<HTMLAnchorElement>) => {
    const id = e.currentTarget.getAttribute("href")?.slice(1);
    const behavior = prefersReducedMotion() ? "auto" : "smooth";
    if (id === "top") {
      e.preventDefault();
      window.scrollTo({ top: 0, behavior });
      return;
    }
    const el = id ? document.getElementById(id) : null;
    if (!el) return;
    e.preventDefault();
    el.scrollIntoView({ behavior, block: "start" });
  };

  const primaryCtas = firstRun ? (
    <>
      <button type="button" className="lcta lcta--primary" onClick={startWithDemo}>
        <span>Try live demo</span>
        <Kbd>D</Kbd>
      </button>
      <button type="button" className="lcta" onClick={startEmpty}>
        <span>Start empty</span>
        <Kbd>E</Kbd>
      </button>
    </>
  ) : (
    <button type="button" className="lcta lcta--primary" onClick={backToApp}>
      <span>Back to app</span>
      <Kbd>esc</Kbd>
    </button>
  );

  return (
    <div className="landing">
      <header className={scrolled ? "lnav lnav--scrolled" : "lnav"}>
        <a className="lnav__brand" href="#top" onClick={scrollTo} aria-label="Picofolio — back to top">
          <BrandMark size={26} />
          <span className="wordmark">picofolio</span>
        </a>
        <nav className="lnav__links" aria-label="Sections">
          {NAV_LINKS.map((l) => (
            <a key={l.href} href={l.href} onClick={scrollTo}>
              {l.label}
            </a>
          ))}
        </nav>
        <div className="lnav__actions">
          <a className="lnav__icon" href={REPO} target="_blank" rel="noopener noreferrer" aria-label="Source on GitHub">
            <Github size={16} strokeWidth={1.5} />
          </a>
          <button
            type="button"
            className="lnav__cta"
            onClick={firstRun ? startWithDemo : backToApp}
          >
            {firstRun ? "Try demo" : "Back to app"}
            <ArrowRight size={14} strokeWidth={1.75} />
          </button>
        </div>
      </header>

      <main>
        {/* ---------------- HERO ---------------- */}
        <section className="hero" id="top">
          <div className="hero__copy">
            <p className="hero__kicker">
              Interactive Brokers · Local-first · Open source
            </p>

            <h1 className="hero__title">
              {HEADLINE.map((line, li) => (
                <span className="hero__line" key={li}>
                  {line.map((w, wi) => (
                    <span key={wi} className={w.em ? "hero__word hero__word--em" : "hero__word"}>
                      {w.text}
                      {wi < line.length - 1 ? " " : ""}
                    </span>
                  ))}
                </span>
              ))}
            </h1>

            <p className="hero__sub">
              Keep your active trading journal and long-term holdings in one fast,
              keyboard-driven desk. Syncs read-only with Interactive Brokers across
              stocks, options, multi-leg spreads, and futures — stored locally in your
              browser.
            </p>

            <div className="hero__ctas">
              {primaryCtas}
              <a className="lcta lcta--link" href={REPO} target="_blank" rel="noopener noreferrer">
                <span>Source on GitHub</span>
                <ArrowUpRight size={14} strokeWidth={1.75} />
              </a>
            </div>
            {firstRun && (
              <p className="hero__note">
                No sign-up required. Demo opens immediately with sample accounts and trades.
              </p>
            )}
          </div>

          <div className="hero__window">
            <ProductWindow />
          </div>
        </section>

        {/* ---------------- TWO BOOKS ---------------- */}
        <section className="lsec" id="journal">
          <div className="lsec__intro">
            <Reveal as="p" className="lsec__eyebrow">
              Two books
            </Reveal>
            <Reveal as="h2" className="lsec__title" delay={1}>
              Keep the trading sleeve separate from the long-term book.
            </Reveal>
            <Reveal as="p" className="lsec__lede" delay={2}>
              Switch between your trading account, long-term holdings, and combined net
              worth in one click. Weekly realized P&amp;L stays in the journal while
              weights and allocation stay on the long-term book.
            </Reveal>
          </div>

          <div className="books">
            <Reveal className="book" delay={1}>
              <div className="book__head">
                <span className="book__id" style={{ background: ACCOUNT_TRADING_COLOR }} />
                <span className="book__name">Trading sleeve</span>
                <span className="book__tag num">U1234567</span>
              </div>
              <WeeklyBars />
              <p className="book__caption">
                Rolling weekly realized P&amp;L with every fill tagged to the setup
                behind it.
              </p>
            </Reveal>
            <Reveal className="book" delay={2}>
              <div className="book__head">
                <span className="book__id" style={{ background: ACCOUNT_LONG_TERM_COLOR }} />
                <span className="book__name">Long-term book</span>
                <span className="book__tag num">U7654321</span>
              </div>
              <AllocationDemo />
              <p className="book__caption">
                Allocation by symbol and sector with weekly, month-to-date, and
                year-to-date deltas across accounts.
              </p>
            </Reveal>
          </div>
        </section>

        {/* ---------------- CALENDAR ---------------- */}
        <section className="lsec lsec--split" id="calendar">
          <div className="lsec__intro">
            <Reveal as="p" className="lsec__eyebrow">
              Daily P&amp;L
            </Reveal>
            <Reveal as="h2" className="lsec__title" delay={1}>
              Every session on one calendar.
            </Reveal>
            <Reveal as="p" className="lsec__lede" delay={2}>
              Realized profit and loss laid out by trading day, so winning streaks,
              drawdowns, and tilt sessions stand out immediately.
            </Reveal>
          </div>
          <Reveal className="lsec__stage" delay={1}>
            <PnlCalendar />
          </Reveal>
        </section>

        {/* ---------------- TRADE REVIEW ---------------- */}
        <section className="lsec" id="review">
          <div className="lsec__intro">
            <Reveal as="p" className="lsec__eyebrow">
              Trade review
            </Reveal>
            <Reveal as="h2" className="lsec__title" delay={1}>
              Tag your habits and see what each mistake actually costs.
            </Reveal>
            <Reveal as="p" className="lsec__lede" delay={2}>
              Walk through closed trades from the keyboard, mark what went right or
              wrong, and compare your win rate on clean setups against rule breaks.
              Multi-leg IBKR option spreads group into one trade so an expired bull call
              spread never shows up as a phantom short-leg win.
            </Reveal>
          </div>
          <Reveal className="lsec__stage lsec__stage--wide" delay={1}>
            <ReviewDemo />
          </Reveal>
        </section>

        {/* ---------------- KEYBOARD ---------------- */}
        <section className="lsec lsec--split lsec--flip" id="keys">
          <div className="lsec__intro">
            <Reveal as="p" className="lsec__eyebrow">
              Keyboard
            </Reveal>
            <Reveal as="h2" className="lsec__title" delay={1}>
              Built to run from the keyboard.
            </Reveal>
            <Reveal as="p" className="lsec__lede" delay={2}>
              Press <span className="num">⌘K</span> to jump to any symbol, note, or
              action, or use two-key{" "}
              <span className="nowrap"><span className="num">g</span> chords</span> to
              move between views without reaching for the mouse.
            </Reveal>
            <Reveal delay={2}>
              <KeysDemo />
            </Reveal>
          </div>
          <Reveal className="lsec__stage" delay={1}>
            <PaletteDemo />
          </Reveal>
        </section>

        {/* ---------------- PRIVACY ---------------- */}
        <section className="lsec" id="privacy">
          <div className="lsec__intro lsec__intro--center">
            <Reveal as="p" className="lsec__eyebrow">
              Local-first
            </Reveal>
            <Reveal as="h2" className="lsec__title" delay={1}>
              Your credentials never touch a database.
            </Reveal>
            <Reveal as="p" className="lsec__lede" delay={2}>
              Positions, fills, notes, and IBKR tokens stay in your browser&apos;s local
              storage. A stateless relay forwards broker and quote requests only because
              browsers block direct CORS calls, and stores nothing.
            </Reveal>
          </div>
          <Reveal delay={1}>
            <DataFlow />
          </Reveal>
          <Reveal as="ul" className="facts" delay={1}>
            {FACTS.map((f) => (
              <li className="fact" key={f.k}>
                <span className="fact__k">{f.k}</span>
                <span className="fact__v">{f.v}</span>
              </li>
            ))}
          </Reveal>
        </section>

        {/* ---------------- SPEC SHEET ---------------- */}
        <section className="lsec lsec--split">
          <div className="lsec__intro">
            <Reveal as="p" className="lsec__eyebrow">
              Specifications
            </Reveal>
            <Reveal as="h2" className="lsec__title" delay={1}>
              What ships in the box.
            </Reveal>
            <Reveal as="p" className="lsec__lede" delay={2}>
              A focused portfolio and journal tool without news feeds, social streams,
              or AI commentary bolted on.
            </Reveal>
          </div>
          <Reveal as="dl" className="spec" delay={1}>
            {SPECS.map((s) => (
              <div className="spec__row" key={s.k}>
                <dt>{s.k}</dt>
                <dd className="num">{s.v}</dd>
              </div>
            ))}
          </Reveal>
        </section>

        {/* ---------------- FAQ ---------------- */}
        <section className="lsec lsec--split lsec--top" id="faq">
          <div className="lsec__intro">
            <Reveal as="p" className="lsec__eyebrow">
              FAQ
            </Reveal>
            <Reveal as="h2" className="lsec__title" delay={1}>
              Common questions.
            </Reveal>
            <Reveal as="p" className="lsec__lede" delay={2}>
              Anything missing? Open an issue on GitHub.
            </Reveal>
          </div>
          <Reveal className="faq" delay={1}>
            {FAQ.map((f) => (
              <details className="faq__item" key={f.q}>
                <summary className="faq__q">
                  <span>{f.q}</span>
                  <i className="faq__icon" aria-hidden />
                </summary>
                <p className="faq__a">{f.a}</p>
              </details>
            ))}
          </Reveal>
          <script
            type="application/ld+json"
            // Static, JSON-escaped constant — structured data, never executed.
            dangerouslySetInnerHTML={{ __html: FAQ_JSONLD }}
          />
        </section>

        {/* ---------------- CLOSE ---------------- */}
        <section className="close">
          <div className="close__word wordmark" aria-hidden>
            picofolio
          </div>
          <Reveal as="h2" className="close__title">
            {firstRun ? (
              <>
                Try it with sample data, or <em>connect IBKR.</em>
              </>
            ) : (
              <>
                Back to <em>your numbers.</em>
              </>
            )}
          </Reveal>
          <Reveal as="p" className="close__sub" delay={1}>
            {firstRun
              ? "Open the demo in one click to inspect a multi-account portfolio and trading journal, or start empty with your own Flex Query."
              : "Everything is where you left it, stored locally on this device."}
          </Reveal>
          <Reveal className="close__ctas" delay={1}>
            {primaryCtas}
          </Reveal>
        </section>
      </main>

      <footer className="lfoot">
        <div className="lfoot__brand">
          <BrandMark size={20} />
          <span className="wordmark">picofolio</span>
        </div>
        <p className="lfoot__meta">
          Portfolio tracker &amp; trading journal. Not affiliated with
          Interactive Brokers.
        </p>
        <div className="lfoot__links">
          <a href={REPO} target="_blank" rel="noopener noreferrer">GitHub</a>
          <a href={`${REPO}/blob/main/LICENSE`} target="_blank" rel="noopener noreferrer">AGPL-3.0</a>
          <span className="num">© 2026</span>
        </div>
        <p className="lfoot__legal">
          Picofolio is free, open-source software provided “as is”, without warranty of any
          kind, express or implied. It is not financial, investment or tax advice. Figures are
          derived from your broker's data and public price feeds and may be incomplete, delayed
          or wrong — always check your broker's statements before making decisions. You use it
          at your own risk; the authors aren't liable for any loss arising from its use. See the{" "}
          <a href={`${REPO}/blob/main/LICENSE`} target="_blank" rel="noopener noreferrer">
            licence
          </a>{" "}
          for the full terms.
        </p>
      </footer>
    </div>
  );
}
