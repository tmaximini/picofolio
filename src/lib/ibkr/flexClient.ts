/**
 * IBKR Flex Web Service client. Two-step protocol:
 *
 *   1. SendRequest(token, queryId)  -> { referenceCode }
 *   2. GetStatement(token, referenceCode) -> XML (or "statement not ready" → retry)
 *
 * Endpoints are CORS-locked, so we route through a dev proxy in development
 * (see vite.config.ts). For deployed web builds a stateless edge proxy
 * needs to mirror the same `/api/ibkr/flex/*` path — TBD per env.
 *
 * Reference: IBKR Flex Web Service v3
 *   SendRequest:  /FlexStatementService.SendRequest?t=...&q=...&v=3
 *   GetStatement: /FlexStatementService.GetStatement?t=...&q=...&v=3
 */

const FLEX_BASE = "/api/ibkr/flex";

const SEND_PATH = `${FLEX_BASE}/FlexStatementService.SendRequest`;
const GET_PATH = `${FLEX_BASE}/FlexStatementService.GetStatement`;

/**
 * The Flex token rides in this header on the browser → proxy hop, never in
 * the URL: URLs end up in proxy/edge request logs, the HTTP cache and HAR
 * exports. The proxy (vite.config.ts / worker) moves it into IBKR's `t=`
 * param on the server-side hop, which IBKR requires.
 */
export const FLEX_TOKEN_HEADER = "X-Flex-Token";

/**
 * Transient IBKR-side errors worth retrying (on both SendRequest and the
 * GetStatement poll — the statement is still being generated):
 *   1001 — Statement could not be generated at this time
 *   1006 — FlexQueryResponse is not ready
 *   1009 — Statement generation is in progress
 *   1011 — Service unavailable
 *   1018 — Too many requests; try again shortly (rate-limited)
 *   1019 — Statement generation in progress
 *   1021 — Statement could not be retrieved
 * Token / permission errors (1012, 1013, 1015, 1016, 1017, 1020) fail fast.
 */
const TRANSIENT_CODES = new Set([
  "1001",
  "1006",
  "1009",
  "1011",
  "1018",
  "1019",
  "1021",
]);

/**
 * What the user should do about a failed sync. IBKR's own messages are terse
 * ("Token is invalid.") and a bare "HTTP 400" says nothing — every error that
 * reaches a toast goes through here, so it reads as a next step.
 */
const IBKR_ERROR_HINTS: Record<string, string> = {
  "1003": "The statement isn't available for this period yet.",
  "1012": "Your Flex token has expired. Generate a new one in IBKR Client Portal → Performance & Reports → Flex Queries → Flex Web Service.",
  "1013": "IBKR rejected the request's IP address. Remove the IP restriction on your Flex Web Service token — requests come from Picofolio's proxy, not your computer.",
  "1014": "IBKR doesn't recognise this Query ID. Check it under Flex Queries (the number next to the query name).",
  "1015": "IBKR says the Flex token is invalid. Paste it again from Flex Web Service in Client Portal.",
  "1016": "IBKR says the account behind this token is invalid or closed.",
  "1017": "IBKR lost track of the statement request. Sync again.",
  "1020": "IBKR couldn't validate the request — usually a mistyped token or Query ID.",
};

/** A sync failure with a human message; `code` is IBKR's code or `HTTP <n>`. */
export class FlexError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = "FlexError";
  }
}

function ibkrError(code: string, ibkrMessage: string): FlexError {
  const hint = IBKR_ERROR_HINTS[code];
  return new FlexError(hint ? `${hint} (IBKR ${code})` : `IBKR: ${ibkrMessage} (${code})`, code);
}

/** Non-2xx from our proxy (Vite in dev, the Worker in production). */
async function httpError(res: Response, label: string): Promise<FlexError> {
  // Redact any `t=<token>` that an upstream error page might echo back.
  const body = (await res.text().catch(() => ""))
    .replace(/([?&]t=)[^&\s"'<>]+/gi, "$1[redacted]")
    .slice(0, 200);
  const code = `HTTP ${res.status}`;
  if (res.status === 400 && /header/i.test(body)) {
    return new FlexError("This tab is running an older version of Picofolio. Reload the page and sync again.", code);
  }
  if (res.status === 403) {
    const proxyErr = res.headers.get("X-Proxy-Error");
    if (proxyErr === "caller-forbidden" || body.trim() === "Forbidden") {
      return new FlexError("The sync proxy refused this page. Open Picofolio from its own address and try again.", code);
    }
    return new FlexError(
      "IBKR's firewall temporarily blocked our sync server (HTTP 403). Try again in a minute, or import a Flex XML file instead.",
      code,
    );
  }
  if (res.status === 404) {
    return new FlexError("The sync proxy isn't reachable at this address. If you're running locally, restart the dev server.", code);
  }
  if (res.status === 429) {
    return new FlexError("Too many sync requests. Wait a minute and try again.", code);
  }
  if (res.status >= 500) {
    if (res.headers.get("X-Proxy-Error") === "upstream-blocked") {
      return new FlexError(
        "IBKR's firewall temporarily blocked our sync server. Try again in a minute, or import a Flex XML file instead.",
        code,
      );
    }
    return new FlexError(`IBKR's Flex service didn't respond (${label}, HTTP ${res.status}). Try again in a few minutes.`, code);
  }
  return new FlexError(`Sync request failed (${label}, HTTP ${res.status})${body ? `: ${body}` : ""}`, code);
}

const SEND_MAX_ATTEMPTS = 4;
const SEND_INITIAL_BACKOFF_MS = 5_000;

// Network-layer resilience (separate from IBKR's own transient error codes).
// A flaky DNS lookup / proxy hiccup surfaces as a thrown fetch or a 5xx; one
// blip shouldn't abort the whole sync, so retry those a few times fast.
const NET_MAX_ATTEMPTS = 3;
const NET_BACKOFF_MS = 1_000;
const REQUEST_TIMEOUT_MS = 30_000;

function withTimeout(signal?: AbortSignal): AbortSignal | undefined {
  if (typeof AbortSignal === "undefined" || typeof AbortSignal.timeout !== "function") {
    return signal;
  }
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  if (!signal) return timeout;
  return typeof AbortSignal.any === "function" ? AbortSignal.any([signal, timeout]) : signal;
}

/**
 * fetch() that retries transient network failures (thrown errors) and 5xx
 * responses with short backoff. 4xx and 2xx return immediately; an aborted
 * signal never retries. The final attempt's response (even a 5xx) is returned
 * so the caller's own status handling still runs.
 */
async function fetchWithRetry(
  url: string,
  token: string,
  opts: FlexClientOptions,
  label: string,
): Promise<Response> {
  let lastError: Error | null = null;
  for (let attempt = 0; attempt < NET_MAX_ATTEMPTS; attempt++) {
    try {
      const res = await fetch(url, {
        signal: withTimeout(opts.signal),
        headers: { [FLEX_TOKEN_HEADER]: token },
        cache: "no-store",
      });
      if (res.status >= 500 && attempt < NET_MAX_ATTEMPTS - 1) {
        lastError = new Error(`IBKR ${label} HTTP ${res.status}`);
      } else {
        return res;
      }
    } catch (err) {
      // An intentional caller cancel is not a transient failure — never retry it.
      if (opts.signal?.aborted) throw err;
      lastError = new FlexError("Couldn't reach the sync proxy. Check your connection and try again.", "network");
    }
    await delay(NET_BACKOFF_MS * 2 ** attempt, opts.signal);
  }
  throw lastError ?? new FlexError(`IBKR ${label} network failure`, "network");
}

export type FlexClientOptions = {
  /** Total poll budget in ms. Default 60s. */
  pollTimeoutMs?: number;
  /** Delay between polls in ms. Default 4s. */
  pollIntervalMs?: number;
  /** AbortSignal to cancel an in-flight sync. */
  signal?: AbortSignal;
};

/**
 * Run the full request → poll → return-XML flow. The returned string is
 * the raw Flex Query XML, ready to pass to parseFlexXml().
 */
export async function fetchFlexStatement(
  token: string,
  queryId: string,
  opts: FlexClientOptions = {},
): Promise<string> {
  const { referenceCode } = await sendFlexRequest(token, queryId, opts);
  return pollFlexStatement(token, referenceCode, opts);
}

export async function sendFlexRequest(
  token: string,
  queryId: string,
  opts: FlexClientOptions = {},
): Promise<{ referenceCode: string }> {
  const url = `${SEND_PATH}?q=${encodeURIComponent(queryId)}&v=3`;

  let lastError: Error | null = null;
  for (let attempt = 0; attempt < SEND_MAX_ATTEMPTS; attempt++) {
    const res = await fetchWithRetry(url, token, opts, "SendRequest");
    if (!res.ok) throw await httpError(res, "SendRequest");
    const xml = await res.text();
    const ref = extractTag(xml, "ReferenceCode");
    if (ref) return { referenceCode: ref };

    const code = extractTag(xml, "ErrorCode") ?? "?";
    const msg = extractTag(xml, "ErrorMessage") ?? "No reference code in response";
    lastError = ibkrError(code, msg);

    // Retry on transient codes; bail fast on token/permission errors.
    const isTransient = TRANSIENT_CODES.has(code);
    const isLastAttempt = attempt === SEND_MAX_ATTEMPTS - 1;
    if (!isTransient || isLastAttempt) {
      throw lastError;
    }
    // Exponential backoff: 5s, 10s, 20s
    const backoff = SEND_INITIAL_BACKOFF_MS * 2 ** attempt;
    await delay(backoff, opts.signal);
  }
  throw lastError ?? new FlexError("IBKR SendRequest exhausted retries", "retries");
}

export async function pollFlexStatement(
  token: string,
  referenceCode: string,
  opts: FlexClientOptions = {},
): Promise<string> {
  // Larger queries (Trades + Open Positions + Cash over 365 days) can take
  // IBKR a while to build; give it up to 2 minutes before giving up.
  const pollTimeoutMs = opts.pollTimeoutMs ?? 120_000;
  const pollIntervalMs = opts.pollIntervalMs ?? 4_000;
  const deadline = Date.now() + pollTimeoutMs;

  while (true) {
    const url = `${GET_PATH}?q=${encodeURIComponent(referenceCode)}&v=3`;
    const res = await fetchWithRetry(url, token, opts, "GetStatement");
    if (!res.ok) throw await httpError(res, "GetStatement");
    const xml = await res.text();

    // Is this an error envelope? Only <FlexStatementResponse> carries <Status>;
    // the real report starts with <FlexQueryResponse>.
    const isEnvelope = /<FlexStatementResponse\b/i.test(xml) && !/<FlexQueryResponse\b/i.test(xml);
    const status = isEnvelope ? extractTag(xml, "Status")?.toLowerCase() : undefined;
    const errorCode = isEnvelope ? extractTag(xml, "ErrorCode") : null;

    // While IBKR is still building the statement it returns Warn/1019 — but
    // also sometimes Fail/1001 ("could not be generated yet, try again
    // shortly"). Both are transient: keep polling within the time budget.
    if ((status === "warn" || status === "fail") && errorCode && TRANSIENT_CODES.has(errorCode)) {
      if (Date.now() + pollIntervalMs > deadline) {
        throw new FlexError(
          `IBKR is still generating the statement (code ${errorCode}). Give it a minute and sync again.`,
          errorCode,
        );
      }
      await delay(pollIntervalMs, opts.signal);
      continue;
    }
    if (status === "fail") {
      const msg = extractTag(xml, "ErrorMessage") ?? "Unknown failure";
      throw ibkrError(errorCode ?? "?", msg);
    }

    // Anything else: assume it's the actual report.
    return xml;
  }
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Minimal XML "get text content of first tag" — sufficient for the envelope responses. */
function extractTag(xml: string, tag: string): string | null {
  const re = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`);
  const m = xml.match(re);
  return m ? m[1]!.trim() : null;
}
