# Wallet Mirror — TE-1 measurements

Live run on Dec 4 2026 at 11:34 PM ET (04:34 UTC Dec 5) using `scripts/mirror-live-measure.js`, with `COINGECKO_API_PLAN=pro` and the key from env only. The key was never printed, logged or saved. Raw bodies are in `wallet-mirror/live/` (gitignored, re-creatable). The call log is `live/calls.json`, the offline analysis is `live/analysis.json`, and the committed trade-row fixture is `test/fixtures/wallet-trades-live-4wallets.json`.

## Live CoinGecko calls made: 16 in total

| # | Endpoint | Purpose | HTTP | ms |
|---|---|---|---|---|
| 1 | `/key` | credits before | 200 | 235 |
| 2 | `/onchain/networks/solana/wallets/{W1}/trades?from=<unix>&to=<unix>&per_page=300` | 7-day page 1, latency | 200 | 743 |
| 3 | `/key` | credits after one trades page | 200 | 171 |
| 4 | same as #2 + `cursor` | page 2 via cursor inside the from/to window | 200 | 553 |
| 5 | `/key` | | 200 | 193 |
| 6 | `/onchain/wallets/{W1}/pnl?networks=solana&per_page=20` | PnL page cost | 200 | 856 |
| 7 | `/key` | | 200 | 115 |
| 8 | trades with `from=YYYY-MM-DDTHH:MM&to=…&per_page=5` | ISO format | 200 | 114 |
| 9 | trades with a 31-day unix window | 30-day max | **400** | – |
| 10 | `/onchain/networks/solana/pools/{meteora pool}/trades` | find other public wallets | 200 | 1297 |
| 11 | `/onchain/networks/solana/pools/{raydium-clmm pool}/trades` | find other public wallets | 200 | 568 |
| 12–14 | `/onchain/networks/solana/wallets/{X1,X2,X3}/trades?per_page=300` | TE-3 kind check on 3 more wallets | 200 | 1388 / 1020 / 1001 |
| 15 | `/key` | credits at end of the run | 200 | 184 |
| 16 | `/key` | settled reading about 2 minutes later | 200 | 284 |

W1 = `4vw54BmAogeRV3vPKWyFet5yf8DTLcREzdSzx4rw9Ud9` (the sample wallet). X1 = `6nRjkx3h1Tw1vxn93eTtgf9pL8P17Mu2sEiynNVHTC8n`, X2 = `5g1mPDQMYUc7ic4DwaSGHkvgdykbFZsjiswR8eKfdn8E`, X3 = `Aa3iUrJ9GCr8C7PP9oKcX9GmDBchNiyw6uYstuiEnjXk`: active public traders taken from the pools' public trade feeds.

## (i) Credits per trades page and per PnL page: no exact per-call figure

`/key` `current_total_monthly_calls` readings: #1 2671, #3 2671, #5 2671, #7 2676, #15 2682, #16 2685.

- The counter **lags**. It did not move for #2–#4, then caught up later. Before/after pairs therefore cannot isolate one call's cost.
- Aggregate: calls #1–#15 moved the counter by +14 (2671 → 2685, settled). That fits **about 1 credit per call, whatever the endpoint or page size**: a 300-row trades page, a PnL page, `/key`, and probably the 400 response too.
- The credits are shared with the live site, so its traffic can also land in the delta. This reading is "about 1 per call", not proven per endpoint.
- Planning figure: a full 7-day Mirror walk costs **up to 7 credits** (2000-row cap ÷ 300 per page = 7 pages).

## (ii) Latency at `per_page=300`

553–1388 ms per page over 5 pages (W1 743 and 553; X1–X3 1388, 1020, 1001). The server request timeout is set to **15 000 ms** (`ENGINEER.MIRROR_REQUEST_TIMEOUT_MS`), which leaves more than 10× headroom.

## (iii) `from`/`to` format and the 30-day maximum (live)

- **Unix seconds** work (`from=1796358…&to=…`). This is what the client sends.
- **ISO `YYYY-MM-DDTHH:MM`** also works. It returned the same newest row as the unix call.
- Sending only one of the two was not tested live. The docs say it returns 400, and the client refuses it before any request.
- A **31-day** window returns **HTTP 400**, which confirms the 30-day max. v1 uses 7 days.
- A cursor from page 1 works with the same from/to on page 2 (#4). Rows arrive newest first, and the 7-day walk for W1 did not finish in 600 rows: 600 rows covered 17:00–04:29 UTC, about 11.5 hours. A busy wallet will hit the 2000 cap.

## Data facts found (feeding TE-3 and CONFLICTS.md)

| Wallet | Rows | Pools | kind ⇒ traded-mint rule (one mint per pool) | Multi-row txs | Legs disagree on `kind` | Legs don't chain | Cash-like swaps |
|---|---|---|---|---|---|---|---|
| W1 (2 pages) | 600 | 88 | holds (0 exceptions) | 152 (all 2-row) | 14 | 0 | 0 |
| X1 | 300 | 171 | holds | 96 (2-, 3- and 4-row) | 67 | 19 | 25 |
| X2 | 300 | 28 | holds | 0 | 0 | 0 | 27 |
| X3 | 300 | 59 | holds | 16 | 12 | 0 | 195 |

- `li` ordering: every multi-row tx sorted by `li` chains `to → from` except X1's 19 (arbitrage-style txs).
- `usd ÷ qty` against the row price on single-row swaps: W1 matches to ≤ 4.4e-16 relative. X1–X3 have 88 single-row swaps off by more than 1e-9, up to 0.56%. These are listed in `live/analysis.json`, and the cause is in CoinGecko's data. Collapsed buys differ by up to 4.2% (W1) because of WQ-01 a1 (first-leg USD over last-leg qty), as designed.
- `is_anomalous`: 0 of 1500 rows. The API drops anomalous rows by default (`include_anomalous=false`); see CONFLICTS C-2.
- X1–X3 look like bots or arbitrage wallets, which is where most of the exceptions come from. W1 is a KOL wallet.

## Later live calls (4 Dec 2026, about 11:50 PM America/New_York)
- Call 17 (1 call): confirms `include_anomalous=true`. `/onchain/networks/solana/wallets/{W1}/trades`, 7 days, per_page=300 → 200, 692 ms, 300 rows, 0 anomalous. Saved in `live/confirm-anomalous.json`.
- Calls 18–19 (2 calls), TE-12: `/onchain/networks/solana/pools/{pool}/ohlcv/hour` for Meteora B9kc… and pump.fun E6Xo… → 200, 213–220 ms. See `REPORT-2.md`.
- CoinGecko total for this branch: **19 calls**.
- Public Solana RPC `getTransaction`: 30 calls (15 + 15 retry). These are not CoinGecko credits.
- Counts under the C-1/C-3 rulings (offline re-run): W1 434 → 448 swaps; x1 68 → 76; x2 273 → 273; x3 77 → 26.
