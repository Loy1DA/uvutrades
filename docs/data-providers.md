# Data providers & the free-feed failover layer

UvU's market data has one primary source and a layer of free fallbacks
behind it. The rule that governs the layer (from the hackathon brief):
**CoinGecko API data is a core part of the product; other APIs are
welcome as supplements and failover — never as a quiet replacement.**
On a healthy day the layer is invisible: every payload is CoinGecko's,
byte-for-byte as before. It only speaks up when CoinGecko can't.

Code: `feeds.js` (screener/search/liquidity/history/Solana status),
`mirror/heliusClient.js` (Mirror history fallback), failover wiring in
`server.js` and `mirror/service.js`.

## Source order per data type

| Data | Primary | Fallback(s) | Notes |
|---|---|---|---|
| Screener / top-100 list & prices | CoinGecko `/coins/markets` | DexScreener token batches → Jupiter Price v3 → DeFiLlama (sparklines, by-id BTC/ETH) | See "honest compromises" |
| Token search | CoinGecko `/search` | The desk's tracked token set, matched locally | Search only ever resolves tradable tokens |
| Liquidity (supplement) | — | DexScreener deepest Solana pair per token | Always-on extra field on screener rows; `—` when unknown |
| 7-day ranges / history | CoinGecko sparkline (hourly closes) | DeFiLlama `/chart` daily closes | Fallback rows carry `range_resolution: 'daily'` |
| Wallet Mirror history | CoinGecko `/onchain` trades | Helius Parsed Events (only when `HELIUS_API_KEY` is set) | Report names its source in `meta.source` |
| Solana strip (slot/epoch/TPS) | Public Solana JSON-RPC | Helius RPC when keyed, else the public endpoint (endpoints tried in order) | Payload names the serving endpoint |
| Trending / What's Cooking | CoinGecko `/search/trending` | **None — by design** | See "the trending exception" |

## Failover behavior

- Per data type: the primary is tried, retried **once** on failure
  (markets), then the fallback chain runs. Timeouts are bounded
  (8–10s per call).
- Fallback responses are cached like primary ones (60s markets cache;
  fallback payloads get their own 60s cache so a flapping CoinGecko
  doesn't hammer the free tiers).
- Every payload that a verdict or display depends on carries its
  `source` and `fetchedAt`. The UI credits the source that actually
  served: "Market data provided by CoinGecko API" on a healthy day;
  on a fallback day the attribution line switches to name DexScreener /
  DeFiLlama and says CoinGecko was unreachable. Scores and flags are
  always labelled as UvU's own computations.
- If **every** source for a data type fails, nothing is fabricated:
  markets serve the existing stub payload, the Mirror returns the
  primary's error, the Solana strip 502s, and What's Cooking serves
  its last good board (below).

### The Mirror's failover rule

The Mirror retries on Helius **only when the CoinGecko walk read
nothing at all** (state ERROR — e.g. a 429/500 storm). A PARTIAL
CoinGecko report is a real report and is never re-walked. Helius rows
are normalized into the exact CoinGecko swap shape, so pairing,
grading, the 90-day window, the 300-swap cap, unmatched-sell counting
and the before-fees label all apply identically. Swaps Helius can't
price in USD (multi-token or unpriced pairs) are omitted and counted,
never guessed. Helius amounts are float-derived and rounded to 9
decimal places in the adapter.

### The trending exception

What's Cooking has **no fallback**. DexScreener's trending/boost
signals are bought promotion — a different signal from CoinGecko's
most-searched list, and swapping one for the other would quietly
change what the board claims to measure. On failure the panel serves
the last good board with an explicit `STALE — showing the last good
reading from <time>` label. Never silent staleness.

## Environment variables

| Var | Required | Effect |
|---|---|---|
| `COINGECKO_API_KEY` | yes (primary) | CoinGecko Pro key; the demo key also works |
| `HELIUS_API_KEY` | no | Activates the Mirror history fallback + Helius RPC for the Solana strip. Without it, both are silently inactive and CoinGecko is the sole Mirror source, exactly as before the layer existed |
| `UVU_FEED_FORCE` | **test only** | Comma list (`markets`, `search`, `solana`, `mirror`) forcing those paths onto their fallbacks locally. Never set in production |

Keys live only in server env. Nothing provider-related is sent to the
browser except the payloads' own source labels.

## Honest compromises (where free data can't match CoinGecko)

- **The fallback screener is not CoinGecko's top-100.** It serves the
  desk's tracked Solana token set (the tokens the desk can actually
  trade), priced live, ranked among themselves. The payload is flagged
  `fallback: true` and the UI labels the source.
- **Fallback 7-day ranges are daily-resolution** (DeFiLlama daily
  closes), not CoinGecko's hourly closes. Rows say so
  (`range_resolution: 'daily'`); flags computed from them inherit the
  coarser resolution.
- **Fallback volume and liquidity are pair-level, not global.**
  DexScreener reports the token's deepest Solana pair, so a fallback
  row's volume is that pair's 24h volume — for majors like USDT that
  is far below CoinGecko's global figure. The numbers are real, but
  they measure the Solana DEX market, and the source label says so.
- **Jupiter prices are last-swap prices** for tokens traded in the
  last 7 days; a token Jupiter has never seen stays unpriced rather
  than guessed.
- **Helius USD values for token↔token swaps come from DeFiLlama
  historical prices** at the swap's timestamp — a reconstruction,
  labelled by the report's source line like everything else.
