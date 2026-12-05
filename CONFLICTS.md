# Wallet Mirror — spec conflicts log (Trading Engineer)

Rule: the Trading Engineer does not decide spec conflicts. Each one is built the
least-committal, reversible way behind a named switch, logged here, and left for
the owner to decide. Switches live in `mirror/config.js`; wire names live in
`mirror/api.js`.

## Closed — C-1 … C-7 and empty wallet (all RESOLVED, spec v1.2)

| # | Topic | Ruled by | Ruling, as built | Switch / code | Tests |
|---|---|---|---|---|---|
| C-1 | Side of a multi-hop swap | Eric, 4 Dec 11:41 PM | Side comes from the cash-like end: spending cash-like = buy, receiving it = sell. Neither end cash-like → skip, counted `mixedKindTx`. Both ends cash-like → cash-like skip (`cashLikeSwaps`). | `RULED.MIRROR_HOP_SIDE_MODE = 'cashlike-end'` | mirror.test.js "C-1" (4 cases) |
| C-2 | Anomalous rows | Eric, 4 Dec 11:41 PM | Request with `include_anomalous=true`, then exclude and count (`anomalousRows`). These rows count toward the 2000-row cap. | `RULED.MIRROR_REQUEST_ANOMALOUS = true`, `OPEN.MIRROR_EXCLUDE_ANOMALOUS = true` | mirror.test.js "C-2" |
| C-3 | Cash-like list | Eric, 4 Dec 11:41 PM | Exactly WSOL, USDC, USDT. Mints come from official sources only: the Circle and Tether URLs cited in `config.js` and `mirror/README.md`. | `RULED.MIRROR_CASHLIKE_MINTS` | mirror.test.js "C-3" (exactly 3) |
| C-4 | Broken hop chains | Designer, 4 Dec 11:39 PM | Keep: skip and count (`brokenChainTx`). | normalise.js | mirror.test.js |
| C-5 | Tx cut by the 2000-row cap | Designer, 4 Dec 11:39 PM | Fetch stays exactly the newest 2000 rows. A boundary tx with missing legs is skipped as `capBoundaryTx` and never collapsed. | fetchWindow `boundaryTx` → normalise `capBoundaryTx` | mirror.test.js "C-5" |
| C-6 | dex/pool of a collapsed hop | Designer, 4 Dec 11:39 PM | dex/pool come from the first leg; every leg id stays in `legs[]`. | `LOCKED.MIRROR_HOP_USD_LEG = 'first'` | mirror.test.js "C-6" |
| C-7 | Row price mismatch on single-row swaps | Designer, 4 Dec 11:39 PM | Keep: `priceUsd = usd ÷ qty` is the ledger price; the row price is only a cross-check, and mismatches are listed in `priceCheck` / `live/analysis.json`. | normalise.js `priceCheck` | mirror.test.js |
| E-1 | Empty wallet | Designer, 4 Dec 11:39 PM | READY with "No trades in this window". `WALLET_EMPTY` is a NON-error state (`errors.STATES`). | fetchWindow `empty:true` | mirror.test.js |

Effect on counts: the golden fixture did not change (15 swaps: 11 buys / 4 sells).
Live recorded data, old → new:
- W1 (600 rows): 434 swaps (311 buys / 123 sells, 14 mixed-kind skipped) → 448 (321 / 127, 0 skipped).
- x1: 68 → 76.
- x2: 273 → 273.
- x3: 77 → 26 (USDT is now cash-like, so 258 cash-like skips).

## Resolved by spec v1.3 §11.14 (Designer, 4 Dec 11:59 PM) — C-8 … C-16

| # | Topic | Ruling (spec §11.14 / §11) | As built (v1.3 pass) |
|---|---|---|---|
| C-8 | Boundary skip on a failure-PARTIAL | Keep. Same key `capBoundaryTx` for any PARTIAL (cap or failed page); no new counter; never keep a partial tx (§11.4 inv. 7) | normalise `capBoundaryTx` is passed for every PARTIAL. Test: cap and PAGE_FAILED each → `capBoundaryTx` 1 |
| C-9 | Server time zone in pattern text | `patterns.tilt` carries the literal `{time}` and `patterns.tiltCloseTs` (integer ms); FE fills the time | paperEngine's private sandbox uses a `Date` subclass whose `toLocaleString()` returns `{time}`; `analyse` reads `tiltCloseTs` from the paper's own `tiltPattern`. `app.js` untouched |
| C-10 | $ sizes in the martingale sentence | Keep as is | unchanged |
| C-11 | Proceeds split on an excess sell | Keep the pro-rata split | unchanged |
| C-12 | REPORT-2 location | Ticket location governs; the worktree copy stays until merge, then is copied to `/workspace/tradintime/wallet-mirror-test/` | copy at merge (outside this worktree, not done here) |
| C-13 | Where analysis runs | Server | unchanged (`GET /api/mirror/report`; `/swaps` removed) |
| C-14 | API differs from FE | Closed by §11 (§11.13, 15 rulings) | all 15 applied on the TE side; see `mirror/README.md` |
| C-15 | Cached errors | Not cached (WQ-24 default) | errors and PAGE_FAILED are never cached; READY (incl. WALLET_EMPTY) and CAP_REACHED are. Switch `MIRROR_CACHE_FAILED` (default false) |
| C-16 | Nonce used up by a failed verify | Correct as built | unchanged |

## Resolved by spec §11.17 (Designer, 5 Dec 12:10 AM ET) — V-1 … V-6

| # | Topic | Ruling | As built |
|---|---|---|---|
| V-1 | `MIRROR_CACHE_FAILED` scope | Default **off**. When on, cache **PAGE_FAILED PARTIAL results only**. A no-row error (`PLAN_UNAVAILABLE`, `RATE_LIMITED`, `UPSTREAM_ERROR`) is **never** cached. Eric's WQ-24 answer would override this. | Switch default false. `cacheFailed` gates only `outcome.body` with `reasonCode = PAGE_FAILED`. Errors have no cache path. Tests cover default off, PAGE_FAILED when on, and each no-row code when on. |
| V-2 | Logout with another live cookie for the same wallet | Logout ends **only its own** proof. The wallet's cached result is cleared. The in-flight walk is aborted **only when no other live proof for that wallet remains**. §11.3 amended. | `revoke` returns `{address, last}`. Logout calls `forget(address, { abort: last })`. A verify for another wallet does the same for the old wallet. Expiry uses the last-disconnect rule (cache and walk stay if another proof is live). |
| V-3 | `Secure` off | Plain `http` on `localhost`, `127.0.0.1` and `::1` only; every other request gets `Secure`. | Unchanged (already built this way). |
| V-4 | `PLAN_UNAVAILABLE` cause | Wire and UI say only "Wallet Mirror unavailable". The cause may go to the server log only, never to `error.reason` or `meta`. | Unchanged. |
| V-5 | Oldest-edge skip on every PARTIAL | Keep as built. 2000 single-row transactions show 1999 swaps with `capBoundaryTx: 1`. | Unchanged. |
| V-6 | `package.json` test-script clash | Left to the Orchestrator's merge. | `"test"` left as `node test/e2e.test.js`. |

Items still open against §11: none found. TE-12 diagnostic is unchanged (OFF flags stay OFF, fees stay `none`).
