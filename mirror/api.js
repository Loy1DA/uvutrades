'use strict';
/**
 * Wallet Mirror wire contract — the ONE place for route paths, the cookie
 * name, response/meta field names, skip-counter keys and shared strings.
 * Binding source: spec v1.3 §11 (§11.3 routes, §11.4 body, §11.5 state/reason,
 * §11.7 cookie, §11.9 strings). A rename is an edit to this file only.
 */
const ROUTES = Object.freeze({
  challenge: '/api/mirror/challenge', // POST {address} → {message, expiresAt}
  verify: '/api/mirror/verify',       // POST {address, message, signature(base58)} → {address, expiresAt} + cookie
  session: '/api/mirror/session',     // GET → {proven, address?, expiresAt?} (always 200)
  logout: '/api/mirror/logout',       // POST → {ok:true} + clearing cookie (idempotent)
  report: '/api/mirror/report',       // GET (proof) → {analysis, meta}
  progress: '/api/mirror/progress',   // GET (proof) → {fetching, pages, rows}
  txproof: '/api/mirror/proof',       // GET (proof) ?signature= → trimmed on-chain record (display-only)
  prefix: '/api/mirror/',
});

const COOKIE = 'mirror_proof'; // §11.7

/** Top-level body keys. */
const BODY = Object.freeze({ analysis: 'analysis', meta: 'meta', error: 'error' });

/** §11.4 `meta` field names. `source` joined the contract with the
 * free-feed failover layer (2026-12-12): every report names the feed its
 * swap history came from ('CoinGecko' primary, 'Helius' fallback). */
const META = Object.freeze({
  state: 'state', reason: 'reason', error: 'error', window: 'window', range: 'range', cap: 'cap',
  rowCount: 'rowCount', pages: 'pages', swapCount: 'swapCount', counts: 'counts', skipped: 'skipped',
  coverage: 'coverage', cached: 'cached', cacheAgeSeconds: 'cacheAgeSeconds',
  refreshAvailableInSeconds: 'refreshAvailableInSeconds', cacheReason: 'cacheReason', fetchedAt: 'fetchedAt',
  source: 'source',
});

/** §11.5 meta.state values and meta.reason.code values (the only combinations). */
const STATE = Object.freeze({ READY: 'READY', PARTIAL: 'PARTIAL' });
const REASON = Object.freeze({ WALLET_EMPTY: 'WALLET_EMPTY', CAP_REACHED: 'CAP_REACHED', PAGE_FAILED: 'PAGE_FAILED' });

/** §11.4 `skipped.*` keys (all always present; `text` is server-built). */
const SKIP = Object.freeze({
  duplicateRows: 'duplicateRows', anomalousRows: 'anomalousRows', cashLikeSwaps: 'cashLikeSwaps',
  mixedKindTx: 'mixedKindTx', brokenChainTx: 'brokenChainTx', capBoundaryTx: 'capBoundaryTx',
  sellsNoBuy: 'sellsNoBuy', sellsNoTrackedBuy: 'sellsNoTrackedBuy', sellExcessParts: 'sellExcessParts', text: 'text',
});
const SKIP_COUNT_KEYS = Object.freeze(Object.keys(SKIP).filter((k) => k !== 'text'));

/** §11.4 `counts` keys (the only ones on the wire). */
const COUNTS = Object.freeze(['collapsedTx', 'hopRows', 'buys', 'sells']);

/** §11.9: the cap sentence is built by the FE (fields only on the wire); these are server-owned strings. */
const COPY = Object.freeze({
  sellsSkipped: (n) => `${n} sells skipped: no buy in window`, // WQ-03 a
  feesLabel: 'before fees',                                    // WQ-06 a
  tiltTimeToken: '{time}',                                     // §11.14 C-9
});

module.exports = { ROUTES, COOKIE, BODY, META, STATE, REASON, SKIP, SKIP_COUNT_KEYS, COUNTS, COPY };
