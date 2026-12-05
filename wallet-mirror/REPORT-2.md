# TE-12 spike — REPORT-2 (diagnostic only; no production code)

Ran on 4 Dec 2026 at 11:50 PM (America/New_York). Script: `scripts/te12-spike.js`. Summary: `wallet-mirror/te12/summary.json`. Raw bodies are in `wallet-mirror/te12/` and gitignored. The key comes from env only and is never saved.
Location: the ticket says `/workspace/tradintime/wallet-mirror-test/`, which is outside my worktree, so this file is here instead (CONFLICTS C-12).

## (i) Price history for "bought the top / sold the bottom" (WQ-05): PARTIAL PASS
Endpoint: `GET /onchain/networks/solana/pools/{pool}/ohlcv/hour?aggregate=1&limit=168&currency=usd`. 2 live CoinGecko calls, about 1 credit each, 213–220 ms.

| Pool | Candles | Span | Result |
|---|---|---|---|
| Meteora B9kc… (3ZLe…/WSOL) | 168 | 7 days (28 Nov → 5 Dec UTC) | PASS: full 7-day hourly high/low |
| pump.fun E6Xo… (2rKC…pump) | 2 | 4 h (the pool is ~4 h old) | Only the pool's life. Sparse candles: hours with no trades have no candle. |

Findings:
- Data is per POOL, not per token. A token on the quote side needs `token=quote`.
- It costs 1 call per distinct pool. W1's 600 rows touch dozens of pools, so one Mirror run would cost tens of credits. Use `before_timestamp` to read the high before each buy.
- New meme pools have little history, so a "7-day top" for them really means "since launch".
- Not wired. The flags stay OFF (WQ-05).

## (ii) Fees (WQ-06): diagnostic PASS. FEES_MODE stays `none`
Source: public Solana RPC `getTransaction` (the same RPC host server.js already uses). 0 CoinGecko credits.

The first run failed for all 15 transactions: these are v1 transactions, and the call had `maxSupportedTransactionVersion: 0`; 2 calls also got HTTP 429. The second run used version 1 with 1.5 s spacing and returned 15 of 15 OK. That is 30 RPC calls in total.

| meta.fee (lamports) | tx count |
|---|---|
| 5,005,000 (0.005005 SOL) | 10 |
| 505,000 (0.000505 SOL) | 4 |
| 55,000 (0.000055 SOL) | 1 |

Findings:
- `meta.fee` = base 5,000 + priority fee. It ranges 0.000055–0.005005 SOL per tx, about $0.003–$0.28 at the sample's SOL price (≈ $56.6, from the fixture's WSOL legs).
- The payer's total SOL change differs from the swap amount by more than `meta.fee` on some tx (e.g. 4m1B…: −0.025105 SOL total vs 0.000055 fee). That suggests tips or platform fees outside `meta.fee`. UNVERIFIED: separating them would need per-instruction parsing.
- Cost is 1 RPC call per tx. The public RPC rate-limits after about 10 quick calls, so a 2000-row window would need a paid RPC or batching.

Not wired. The "before fees" label stays.
