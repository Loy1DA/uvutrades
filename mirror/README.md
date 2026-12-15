# Wallet Mirror — server side

Branch `main`. Builds to spec v1.3 (spec in the project's wallet-mirror test workspace). **§11 is the one binding API contract**; every wire name lives in `mirror/api.js`.
Analysis runs on the server (§11.1 #1).

## Run the tests
- Existing paper desk: `npm test` → 447 checks.
- Mirror units, fixtures and C-rules: `node test/mirror.test.js` → 87 checks. `npm run test:mirror` runs this file only.
- Engine, proof, cache, routes and the server spawn: `node test/mirror-engine.test.js` → 146 checks.
- Proof receipts: `node test/mirror-proof.test.js` → 30 checks. Calibration: `node test/calibration.test.js` → 28 checks. Data feeds: `node test/feeds.test.js` → 63 checks. Suite total: 801.

None of the tests use the network or the key. The live data is frozen in `test/fixtures/`.

## Config switches (`mirror/config.js`)
| Switch | Value | Source |
|---|---|---|
| MIRROR_HOP_MODE / HOP_USD_LEG | collapse / first | WQ-01, C-6 (Designer) |
| MIRROR_HOP_SIDE_MODE | cashlike-end | C-1 (Eric) |
| MIRROR_REQUEST_ANOMALOUS / EXCLUDE_ANOMALOUS | true / true | C-2 (Eric). A live call on 4 Dec confirmed `include_anomalous=true` is accepted (200). |
| MIRROR_CASHLIKE_MINTS | WSOL, USDC, USDT | C-3 (Eric) |
| MAX_ROWS / WINDOW_DAYS | 300 / 30 | spec §3; C-5; window and cap superseded by Eric's rulings 2026-12-12 (was 2000 / 7; window briefly 90 the same day, then 30) |
| CHALLENGE_TTL / PROOF_TTL | 300 s / 86400 s | spec v1.1 |
| REFRESH_MODE / CACHE_SECONDS | manual / 300 | spec v1.1 |
| COST_BASIS / PREWINDOW / FEES | paper-desk / skip / none | WQ-02, WQ-03, WQ-06 |
| SHOW_SCORE | true | WQ-10, reversed by Eric 2026-12-15: the Mirror grades the wallet (report.grade) |
| REQUEST_TIMEOUT_MS / RETRY_LIMIT | 15000 / 0 | Engineer's choice. Measured latency was 553–1388 ms; no retry, because retries spend shared credits. |

### Cash-like mints: official sources only
- WSOL `So11111111111111111111111111111111111111112` (the native SOL mint).
- USDC `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`: Circle, https://developers.circle.com/stablecoins/usdc-contract-addresses (Mainnet table, Solana row).
- USDT `Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB`: Tether, https://tether.to/en/supported-protocols/ ("Solana Token via Solana Blockchain").

Both pages were fetched on 4 Dec 2026. A test asserts the list is exactly these 3.

## Routes (§11.3; `mirror/api.js`, served by `mirror/routes.js`, mounted in `server.js`)
Success is always 200. Every non-2xx body is exactly `{error:{code, reason}}`. Every response has `Cache-Control: no-store`.

| Route | Proof | Result |
|---|---|---|
| POST /api/mirror/challenge `{address}` | no | `{message, expiresAt}`: 300 s, single-use 32-hex nonce. Per-IP rate limit: 429 `CHALLENGE_RATE_LIMITED` past 120 challenges per 10 minutes, keyed on `CF-Connecting-IP` |
| POST /api/mirror/verify `{address, message, signature(base58)}` | no | `{address, expiresAt}` + cookie `mirror_proof` (opaque token, HttpOnly, SameSite=Strict, Path=/api/mirror, Max-Age=86400, Secure on HTTPS). A verify for another wallet replaces the old proof |
| GET /api/mirror/session | cookie read | `{proven:true, address, expiresAt}` or `{proven:false}` (clears a dead cookie). Always 200. No CoinGecko call |
| POST /api/mirror/logout | no | `{ok:true}` + Max-Age=0. Idempotent. Clears the proof, the wallet's cache and its in-flight walk |
| GET /api/mirror/report | yes | `{analysis, meta}` for READY (incl. WALLET_EMPTY) and PARTIAL (CAP_REACHED, PAGE_FAILED). Errors only when no row was read: 503 PLAN_UNAVAILABLE, 429 RATE_LIMITED, 502 UPSTREAM_ERROR. Aborting the request cancels the walk |
| GET /api/mirror/progress | yes | `{fetching, pages, rows}`. No CoinGecko call |
| GET /api/mirror/proof `?signature=…` | yes | `{signature, status, slot, blockTime, feeSol, instructionCount}` read live from Solana RPC (display-only; never feeds the analysis). 404 `PROOF_NOT_FOUND`, 502 `PROOF_UNAVAILABLE` |
| anything else | — | 404 `BAD_REQUEST` "Unknown Wallet Mirror route." (`/swaps` no longer exists) |

401 `NOT_PROVEN` / `PROOF_EXPIRED` on `/report` and `/progress` (PROOF_EXPIRED also clears the cookie). 400 for `INVALID_ADDRESS`, `SIGNATURE_LENGTH`, `BAD_REQUEST`; 401 for the other verify failures (§11.6); 429 `CHALLENGE_RATE_LIMITED` on `/challenge` past the per-IP budget. `TOO_BUSY_CAP` is not a wire code.

Cache (§11.5, WQ-24 default): READY and CAP_REACHED are cached 300 s per proven wallet; PAGE_FAILED and no-row errors are not. If `MIRROR_CACHE_FAILED` is turned on, only a PAGE_FAILED PARTIAL is cached — a no-row error is never cached (§11.17 V-1). Logout ends only its own proof, always clears the wallet cache, and aborts an in-flight walk only when no other live proof remains (§11.17 V-2). No timers: refresh is manual.

The server sends raw numbers: decimal strings for `realized.usd`, every cost-column `…Usd`, `receipts[].usd`, slice and open-lot `qty`; JS numbers for entries and report ratios; epoch-ms `ts`. No `$` formatting, no cap sentence (the FE builds "newest 300, from <ts>"), and the tilt sentence holds `{time}` with `tiltCloseTs`.

## FE vs TE differences
All 15 were ruled by spec §11.13 and applied on the TE side (v1.3 pass); the old list is withdrawn. The TE half of each:
1 session route added · 2 FE calls `/report` only · 3 error body object only · 4 `meta.skipped` = the 10 §11.4 keys, `counts.collapsedTx` outside it · 5 `cap` null or `{maxRows,from,to}` · 6 `range` and `reason{code,text}` · 7 wire extras per §11.4 (`boundaryTx` and `empty` off the wire) · 8 one PARTIAL string, built by the FE · 9 flat stats shape kept · 10 `flagsByType[].receipts[]` · 11 structured `coverage` in meta · 12 pattern strings plus `tiltCloseTs` · 13 `sellsNoBuy` in `meta.skipped` · 14 `/progress` and cancel · 15 `analysis.costColumn` per §11.4.3.
