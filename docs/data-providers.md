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
| Hourly candles (Stop breach + range upgrade) | GeckoTerminal pool OHLCV (keyless) | DeFiLlama daily closes (range only) | Supplement — see "the pre-submission upgrade" |
| Token safety (screener badge + trade-box warning) | RugCheck report summary (keyless) + Solana RPC mint-account read | — (no report, no badge) | Supplement — see below |
| BTC benchmark for Chasing green | Pyth Hermes (when reachable/keyed) | CoinGecko BTC 24h change | Names its source in the flag evidence |
| Market mood (Fear & Greed) | alternative.me `/fng/` (keyless) | — (honest unavailable line) | Supplement — see below |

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

## The pre-submission upgrade (2026-12-12)

Four additive sources, all keyless-first, all behind the same honesty
rules. CoinGecko's role is unchanged everywhere it already served.

### GeckoTerminal candles — hourly resolution for grading + ranges

`GET /api/v2/networks/solana/tokens/{mint}/pools` picks the token's
deepest pool **as base token** (a token can appear as the quote side
of its own pairs — those are skipped), then
`.../pools/{pool}/ohlcv/hour?aggregate=1&limit=168` serves up to 7
days of hourly candles via `/api/candles` (by CoinGecko id or symbol).
Two jobs:

1. **The Stop breach flag.** The desk's evaluation pass
   (`refreshStopBreaches`) judges each open episode that carries a
   stored stop against these candles: a candle low strictly below the
   stop level (0.1% tolerance for float noise) with the position still
   open when the NEXT candle ends earns the flag, priced by depth
   through the stop (≤2% → −3 · 2–6% → −5 · >6% → −7). Exits at the
   stop never flag — verified by the calibration gate (no archetype
   moved; the Stop Sitter positive control moved by exactly −7).
   The sample history is exempt (scripted prices, real candles —
   judging one by the other would be fabrication). The Mirror lists
   Stop breach as not applicable: wallet trades carry no stored plan,
   so there is no stop to breach.
2. **Range upgrade.** In the failover markets payload, a token
   GeckoTerminal resolves now gets its 7-day range from hourly
   candles (`range_resolution: 'hourly'`); DeFiLlama daily remains
   the next fallback.

Rate posture: keyless GeckoTerminal allows roughly 30 calls/min. The
server caches pool lookups 24h and candle series 30 min, and fetches
only for tokens the desk holds, opened, or lists in the fallback
screener (the 16 tokens of `TOKEN_MAP` — candle coverage is limited
to that set; a token GeckoTerminal can't resolve to a pool simply
gets no candle judgement, never a guessed one). Two production
findings from deploy day (2026-12-12): GT's Cloudflare layer refuses
the production host's default fetch signature — the calls carry a
browser UA + JSON Accept, which restored service; and the keyless
quota is per-IP, so on a shared datacenter egress some tokens
intermittently miss their candle fetch (SOL verified live in
production; BONK missed repeatedly under test bursts while serving
168 candles from a residential IP). Failures are negatively cached
for only 5 minutes and retry on their own; a missed fetch means no
judgement for that pass, never a guessed one.

### RugCheck — the safety layer (never a gate)

`GET /v1/tokens/{mint}/report/summary` (keyless; optional
`RUGCHECK_API_KEY` sent as `X-API-KEY`) feeds `/api/risk`: a screener
badge per row (UvU's display bands on `score_normalised`: ≤30 Good ·
≤65 Caution · >65 Danger, title naming the top risk) and a pre-trade
warning inside the trade box when a buy carries a Danger band, a live
freeze authority, or a live mint authority. The warning never blocks
a trade. Reports are cached an hour per mint.

One data gap, handled honestly: **the summary response does not carry
mint/freeze authorities** (verified live — USDC's summary reads clean
while Circle's authorities are live). The server therefore reads the
authorities from the SPL mint account itself via Solana RPC
(the COption tags at bytes 0–4 and 46; same layout for Token-2022).
An unreadable account yields `null` — "unknown", never "renounced".
No report AND no readable account → no badge, no warning.

### Pyth — the benchmark, currently dormant (and why)

The Hermes client is built and fixture-tested: BTC/USD and SOL/USD
parsed updates, a 24h BTC benchmark from latest-vs-24h-ago updates,
wired so Chasing green's evidence names its source ("…(per Pyth)" /
"…(per CoinGecko)") and the Solana strip gains a labelled Pyth SOL
cross-check when present. **In production today it serves nothing**:
as of 2026-12-12 `hermes.pyth.network` answers 401 to keyless calls
(Pyth moved Hermes behind API keys), and the legacy on-chain Pyth v2
price accounts are abandoned (their aggregate slots sit ~180M slots
behind the chain head and their prices contradict every live source).
Rather than ship a fossil as a "live" price, the integration stays
dormant: CoinGecko's BTC serves the benchmark exactly as before, and
the Pyth path activates unchanged if `PYTH_API_KEY` is set or keyless
access returns. Failures are negatively cached 30 minutes so a walled
Hermes is never hammered. Verified against ground truth at build
time: CoinGecko and DexScreener agreed (SOL $57.55, BTC $47,814)
while the on-chain fossil read $119.23 / $52,326.

### Fear & Greed — the Market Mood section

`GET https://api.alternative.me/fng/?limit=1` (keyless, the index's
own publisher) feeds `/api/mood` and the Market Mood section's
meter (its own section between What's Cooking and Built on
Solana): value, classification, source, and the reading's own UTC
date, cached an hour. On failure the meter shows its unavailable
state — no needle, no invented number. The same
endpoint repaired the What's Cooking scanner (`scan.py`), whose
sentiment line had been missing: the scanner now pulls it fail-soft
into its daily snapshot (`fear_greed` / `fear_greed_feed`), omitted
on failure, never estimated.

## Environment variables

| Var | Required | Effect |
|---|---|---|
| `COINGECKO_API_KEY` | no | Optional: with no key, the app uses the keyless public API (rate-limited); when set, the key (Pro or demo) only raises limits |
| `HELIUS_API_KEY` | no | Activates the Mirror history fallback + Helius RPC for the Solana strip. Without it, both are silently inactive and CoinGecko is the sole Mirror source, exactly as before the layer existed |
| `RUGCHECK_API_KEY` | no | Sent as `X-API-KEY` to RugCheck when present. Keyless works without it |
| `PYTH_API_KEY` | no | Bearer for Pyth Hermes. Without it (and with keyless Hermes walled, as of 2026-12-12) the Pyth benchmark stays dormant and CoinGecko serves |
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
