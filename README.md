# UvU Trades — Paper-Trading Desk + Habit-Grading Engine

**Your P&L is luck. Your habits are you.**

A paper-trading web app built for the **Long Tail** hackathon (CoinGecko API ×
Superteam, on Solana), **Trading & Financial Markets** track.

Pick tokens from a live CoinGecko-powered screener and open paper positions
with a paper balance. Positions can be trimmed as well as closed: sell
25/50/75/100% from quick presets or type a whole percent from 1 to 100, take profit in
pieces and let the rest run — every partial exit is logged and measured
like any other trade, and the report tracks exit style (partial exits
vs whole-bag exits on winning trades) now that selling in pieces is
actually possible. Every trade lands in a decision log — but **your habits
are measured from what you do, not what you say**. The log watches your
behavior — timing, sizing, and how long you hold winners versus losers — and
pushes back in plain sight, before you confirm. Eleven flags are computed
from behavior alone: revenge trades (re-entering a token right after a
losing exit), rapid re-entries (buying back a token minutes after
closing it), chasing green (buying a token up >8% in 24h and beating
Bitcoin's move by >8 points — the excess over the market, not the weather),
sizing up after a close — in the red (doubling down) or in profit
(house money is still your money) — buying the top (a buy in the top
decile of the token's 7-day range), averaging down into an underwater
position, herd buys (purchasing a token that is trending right now),
selling the bottom (an exit in the bottom decile of the 7-day range),
and oversized positions (one trade over 20% of the whole account).
The eleventh flag, the **stop breach**, is judged after the fact:
hourly candles (GeckoTerminal) are checked against the stop in the
plan frozen at entry, and a position still open after price ran
through that stop is flagged, priced by how deep through the stop it
went. Exits at the stop never flag.
Every flag prints the numbers that fired it — and since the Phase 1
severity bands, those numbers also *price* it: a revenge trade two
minutes after a loss costs more than one at twenty-five minutes, a
buy at 99% of the range costs more than one at 91%, and the third add
to a losing position costs more than the first. Sizing up after a
loss has no clock on it — a bigger trade after a losing close is the
same behavior at minute 31 as at minute 3, so a slow ladder is still
a ladder. Four aggregate patterns watch the whole history: the
disposition effect (winners cut much faster than losers are let run,
priced by how lopsided the holds are), the tilt window (a burst of
trades in the half hour after a losing close), martingale escalation
(each loss answered with a bigger trade, priced by the ladder's
steps and total escalation), and the pace break (a burst far faster
than your own usual pace). The Habit Report (below) totals it into a
**Habit Score** out of 100 over your **last 20 opens** — older trades
age out, so the grade can always be won back — with every deduction
printed next to it, plus a **You vs You** delta: your recent opens
scored against the ones right before them. The patterns also run
over the trades that aged out of the window, at half price, on their
own "Career patterns" line — current form can be redeemed, but a
long-carried pattern doesn't vanish the day it leaves the window.
The score runs both ways: five good habits — following the plan,
cutting a loss clean at its stop, taking profit at the target,
steady sizing, and walking away after a losing streak — earn points
back (+1 each, capped at +5 per habit and +25 in total inside the
window), printed as a "What's working" credits list with the same
evidence standard as the flags. One exception: credits are not
earned mid-tilt — behavior inside a tilt episode (it starts at a
revenge or rapid re-entry flag, or a second consecutive size-up
after a loss, and ends after four quiet hours) earns nothing, and a
bigger re-entry into the same token after a pause is a reload, not
a walk-away. P&L is displayed in full —
win rate, realized P&L, payoff ratio — and never scored: the grade
judges decisions, not outcomes. The report also measures plan fidelity
(how often you stated a plan, your results split by stated reason, and
whether exits landed inside the exit plan — a target percent, a
stop percent, and a trailing-stop percent) — printed, never
scored. The plan itself is live, though: while the desk tab is open it
executes (see "Plans that execute" below). A reason is welcome — one tap on a chip, or a sentence of your
own — but it is never required, and no flag ever depends on it.

No real funds, no real trades — the discipline is the product.

A **What's Cooking** section serves the narratives people are
searching for right now, each as a "special" — a dish-style name, one
plain descriptive sentence, and a freshness label. It describes attention,
never direction: no buy calls, no predictions. See
[What's Cooking — how freshness is decided](#whats-cooking--how-freshness-is-decided).

Two more surfaces round out the page. A **Market Mood** section gives
the Fear & Greed index (Alternative.me) its own meter — the day's
sentiment on a 0–100 gauge, sourced and dated, with an honest
unavailable state instead of an invented number when the feed fails —
because sentiment is the weather traders' worst habits happen in. And
a first-time visitor doesn't land on an empty desk: the app preloads a
graded **sample history** (clearly badged as a sample) so the Habit
Report is alive on first paint; **Back to my desk** throws the sample
away and restores the visitor's own desk exactly as it was. All desk
state lives in the browser (localStorage) — the paper desk is not
stored server-side, and nothing here claims permanence for it.

- **Live demo:** https://paper-desk-tc1w.onrender.com/
- **Demo video (≤3 min):** https://www.youtube.com/watch?v=9OR4aj1e778

![The screener — top 100 tokens with 7-day sparklines](docs/screener-top.png)
![The Habit Report — score, flags, and plan fidelity](docs/habit-report.png)
![The trade box catching a revenge trade and a sizing-up before confirm](docs/trade-flags.png)

## Wallet Mirror

The same habit engine, pointed at a real wallet. Connect a Solana wallet
and sign a read-only proof — no transaction, nothing moves — and the
Mirror reconstructs up to **30 days / 300 swaps** of your actual trades
(CoinGecko onchain data, fetched server-side after the signed proof;
if that walk reads nothing at all, a Helius parsed-events walk stands
behind it — see [Data providers](docs/data-providers.md)), normalises
them into buys and sells, and runs the habit checks on them: flags
with receipts, the four patterns, realized P&L and payoff ratio, and
a "what each habit cost you" column — all labelled **before fees**.
And the Mirror **grades the wallet**: the same Habit Score as the
paper desk — the desk's own scoring over the wallet's opens in the
window (last 20, with the half-price career layer), printed with its
deduction and credit lines and the opens count it rests on. Under the
full 20-open window the grade is labelled provisional; a wallet with
no trades in the window gets no grade. Wallet data
carries no frozen plan, so the Mirror runs **5 of the 11** flag types;
the other six are listed in the report as not available on wallet
data, with the reason — never silently shown as clean. Paper trades
proved the engine; the Mirror runs it on the trades you really made.
Every flag receipt also carries
a Proof button: it fetches that trade's actual on-chain record — status,
slot and block time, directly from the Solana network through our own
RPC providers (the public mainnet RPC, with Helius as a fallback) — so anyone
can check a flag against the chain itself instead of taking the engine's
word for it. Proof is display-only and never affects the analysis.

## Setup

Requirements: Node.js 18+ (no dependencies to install).

```bash
git clone https://github.com/Loy1DA/uvutrades
cd uvutrades
cp .env.example .env      # optional — the app also runs keyless, see below
npm start                 # -> http://localhost:3000
```

### Environment (`.env`)

| Variable | Meaning |
| --- | --- |
| `COINGECKO_API_KEY` | Your CoinGecko API key. **Optional:** with no key, the app uses the keyless public API (rate-limited). Hackathon builders can claim the complimentary Analyst-plan key via the Long Tail access form. |
| `COINGECKO_API_PLAN` | `demo` (default) or `pro` — selects the API host and key header. |
| `PORT` | Local server port (default `3000`). |
| `HELIUS_API_KEY` | **Optional.** Activates the Wallet Mirror's history fallback and the Helius RPC endpoint for the Solana strip. Unset, CoinGecko stays the Mirror's sole source. |
| `RUGCHECK_API_KEY` | **Optional.** The token-safety layer (screener risk badges + trade-box warnings) works keyless; set this only to use your own RugCheck quota. |
| `PYTH_API_KEY` | **Optional.** Bearer for Pyth Hermes. Without it the Pyth benchmark path stays dormant and CoinGecko serves the benchmark — see [Data providers](docs/data-providers.md). |

The API key is used **only server-side** by the tiny proxy in `server.js` —
it is never sent to the browser and never committed (`.env` is gitignored).
If the CoinGecko API is unreachable, the app degrades to clearly-labelled
**stub data** instead of breaking, and trading is disabled on stub prices.

## How CoinGecko API is used

CoinGecko data is the core of the product — the screener and every paper
price come from it:

- **Endpoint:** `GET /coins/markets` (vs_currency=usd, order=market_cap_desc,
  24h price-change percentage), proxied through `server.js` at `/api/markets`.
  The screener universe is the **top 100** tokens by market cap (a single
  CoinGecko page), rendered 25 rows at a time with a "Show more" button so
  the rest of the page stays a short scroll away; the screener's search
  box filters that loaded set client-side by name or symbol — and also
  queries CoinGecko's own `GET /search` index (proxied at `/api/search`),
  so tokens **past the top 100** can be found and paper-bought; their
  prices load by id through the same `/api/markets` proxy (`ids=`).
- **Price book:** every successful load writes its prices into a
  per-coin price book, separate from whichever list the screener is
  showing. Held coins missing from the current view are re-priced by id
  after each load, so a position keeps a fresh, sellable price in any
  view — and a failed refresh keeps the last good list instead of
  erasing it. Positions are valued from the book (Now, unrealized P&L
  and equity all read it), and a sale pauses only when a position's
  price goes stale with no live price reachable.
- **Solana focus:** the "Tracked Solana tokens" toggle filters the loaded
  list in the browser. CoinGecko's payload carries no ecosystem field, so
  the server stamps each row `solana_ecosystem` from membership in the
  desk's tracked Solana set (id ↔ mint in `feeds.js`), and the toggle
  renders only the stamped rows — no second fetch, so it cannot fail
  silently the way a separate view could.
- **What it drives:** the screener table (price, 24h change, 24h volume,
  market cap, rank, and a **7-day sparkline** in every row, drawn from the
  `sparkline_in_7d` price series the markets request now returns),
  paper-position valuation and unrealized P&L (re-priced
  from the latest screener data), the "chasing green" habit flag
  (buying a token up >8% in 24h and beating Bitcoin's move by >8
  points), and the bought-the-top /
  sold-the-bottom flags, which read the same `sparkline_in_7d` series to
  judge an entry or exit against the token's 7-day high and low.
- **Trending surface:** `GET /search/trending` (most-searched coins and
  categories), proxied at `/api/cooking`, powers the What's Cooking panel;
  the markets list doubles as the top-gainers source that corroborates a
  trending coin's 24h move. The trending data also feeds the habit engine:
  coin specials carry their CoinGecko id, and buying a coin that is
  trending at that moment raises the herd-check flag — the panel that
  shows you the crowd also notices when you buy straight off it.
- **Rate-limit respect:** the main market responses are cached server-side
  for 60 seconds; the UI labels cached responses.
- **Attribution:** "Market data provided by CoinGecko API" is shown next to
  the screener and in the footer, per the CoinGecko attribution guide.

## Data sources & the failover layer

CoinGecko is the core; behind it sits a layer of free sources that
supplement it and step in only when it can't serve — never as a quiet
replacement, and every payload names the source that actually served
it. In brief: **DexScreener** (price failover + per-token liquidity on
screener rows), **Jupiter** (price gap-fill), **DeFiLlama** (7-day
ranges at daily resolution, labelled as such), **Helius** (Mirror
history fallback + backup Solana RPC), **RugCheck** (a risk badge on
each tracked Solana token's screener row and a warning in the trade
box for danger-band, live-freeze or live-mint tokens, plus the
full report's insider-network facts — the networks detected on a
token and their linked wallets — when the trade box opens; it
warns, never blocks),
**GeckoTerminal** (the hourly candles behind the stop-breach flag),
and **Alternative.me** (the Fear & Greed index behind Market Mood).
A Pyth benchmark path is wired in but **dormant**: keyless Hermes
answers 401, so CoinGecko serves the benchmark until a `PYTH_API_KEY`
is set. Trending has no fallback by design — on failure What's
Cooking serves its last good board, explicitly labelled stale. The
full source order per data type, the caching rules, and the honest
compromises live in [docs/data-providers.md](docs/data-providers.md).

## What's Cooking — how freshness is decided

The panel is a port of a standalone narrative scanner into this app. The
server fetches CoinGecko's trending surface (`/search/trending`) and keeps a
dated snapshot of what trended — one JSON file per UTC day under `data/`
(gitignored, written at runtime) recording each trending coin id and
category name with its consecutive-day streak. Every reading is diffed
against the most recent earlier snapshot, and each special gets exactly one
freshness label by a deterministic rule:

1. **"Everybody's already eating"** — the move already happened: 24h change
   ≥ +50% for a coin (≥ +15% market-cap change for a category), *or* the
   coin/category has trended for 3+ consecutive days.
2. **"Just smelling it"** — first appearance in our snapshots (and rule 1
   does not apply).
3. **"On the grill"** — everything else: seen before, streak under 3 days,
   move not yet made. Attention is building, not finished.

One honesty guard on rule 2: the snapshots live on the host's local
disk, so a fresh deploy starts with a shallow record. While fewer than
two earlier snapshot days exist, an unseen coin is labelled "On the
grill" instead, and its sentence says the record is too young for a
freshness verdict — the board never claims a first appearance it
cannot back up.

Up to four specials are served: the two trending categories with the
largest moves first, then trending coins in search order. If CoinGecko is
unreachable or rate-limited, the endpoint serves the last good reading
(marked stale) or a clean "kitchen's quiet" state — it never errors the
page. Responses are cached server-side for 5 minutes.

The panel is descriptive only. A special says what people are searching
for and how fresh that attention is — never that anything is worth buying.

## How Solana is used

- **Wallet connect:** the "Connect Solana Wallet" button detects an injected
  Solana provider (`window.phantom.solana` / `window.solana` — Phantom and
  other Phantom-compatible wallets).
- **Sign-message proof:** after connecting, the app asks the wallet to sign a
  human-readable login-proof message (wallet address + timestamp). No
  transaction is sent and no funds move — and the signature is actually
  **verified in the browser** against the wallet's public key (ed25519,
  RFC 8032, implemented dependency-free). A signature that doesn't check
  out is not treated as verified, and no account switches.
- **Live on-chain data:** the header carries a Solana mainnet strip —
  current slot, epoch, and throughput from the Solana RPC (proxied and
  cached by the server at `/api/solana`). It goes silent rather than
  showing placeholder numbers when the RPC is unreachable. The current
  slot also **stamps every logged trade** (with the verified wallet when
  one is connected), in the on-screen log and in both exports — the chain
  and the wallet live inside the decision log, not just the header. The
  slot is the network's height at trade time — a reading that anchors
  the entry in time, not a transaction; paper trades never touch the
  chain, and the app says so in the log's intro.
- **The wallet is the identity:** once verified, the wallet's own paper
  account loads — each wallet gets its own account, saved in this
  browser for this wallet (nothing is stored on Solana). Disconnecting
  returns to the guest account, untouched. The pubkey is remembered in
  the browser, so a refresh restores the session without re-signing.
  Connecting visibly does something: your account follows your wallet.
- **Roadmap:** the verified wallet becomes the identity for a future
  on-chain-attested decision log (log hashes anchored on Solana) and for
  linking paper-season results to a wallet.

## What was built from 1 Dec onwards

This entry was built entirely during the hackathon window (from 1 Dec):

- The UvU Trades web app itself (this repo): CoinGecko-powered screener,
  paper-position engine, decision-log trade flow, and the behavior-measured
  habit engine — eleven per-trade flags (revenge trade, rapid re-entry,
  chasing green, sizing up after a win or a loss, bought the top,
  averaging down, stop breach, herd check, sold the bottom, oversized
  position) plus four aggregate patterns (the disposition effect, the
  tilt window, martingale escalation, the pace break) — none of which
  existed before 1 Dec.
- The **Habit Report**: a payoff card above the screener that totals the
  whole history — trades, win rate, realized P&L, habit flags by type, the
  payoff ratio (average win over average loss), turnover against the
  starting account, clean (flag-free) trades and the current clean-trade
  streak, the trade mix, plan-fidelity lines (plan coverage, results by
  stated reason, exit-plan verdicts, quick flips), all four patterns, and
  a **Habit Score** out of 100 over the last 20 opens, built from published
  per-flag severity bands and printed with its full deduction list, plus the
  good-habit credits that earn points back (capped +5 per habit, +25 in
  total), printed as a "What's working" list, plus the
  You vs You delta against the previous opens — with a one-click copyable
  plain-text summary.
- The What's Cooking panel: CoinGecko trending narratives with
  snapshot-diffed freshness labels, folded into the same app.
- The **Wallet Mirror**: the same engine run server-side over a real
  wallet's reconstructed swaps (30 days / 300 swaps), grading the
  wallet with the same Habit Score, with on-chain proof receipts for
  individual flags.
- The **free-feed failover layer** and the **Market Mood** section:
  DexScreener, Jupiter, DeFiLlama, Helius, RugCheck and GeckoTerminal
  supplementing CoinGecko under the honesty rules in
  [docs/data-providers.md](docs/data-providers.md), plus the Fear &
  Greed meter.
- The **first-visit sample preload**: a graded sample history loaded
  for new visitors, badged as a sample, one tap back to their own desk.
- The **token view**: click any screener row or open position for a
  real chart — CoinGecko's own hourly closes, upgraded to
  GeckoTerminal pool candles
  (24H / 7D) when that feed answers, labelled either way and never
  dressed up as candles — with your own
  buys and sells marked on it, the full stats grid, and — for the
  Solana tokens the desk tracks — a
  due-diligence panel: RugCheck band and named risks, LP lock,
  mint/freeze authority, the insider-network read, and holder facts
  (total holders, top-1 / top-10 concentration, the creator wallet).
- **Plans that execute**: the exit plan set at entry — target, stop,
  and a trailing stop off the highest price since entry — now runs on
  the desk's price poller. A fresh price touching a level sells the
  whole position at that price and books it in the decision log as a
  plan execution, judged by the same plan verdicts as a manual exit.
  Placeholder prices, stale prices and the sample never execute.
- A **watchlist and price alerts**: star screener rows, filter to
  just the watched set, and set one-shot in-page alerts from the
  token view — a fresh price crossing the level posts a notice over
  the screener and the alert is spent. Nothing is sent anywhere.
- The **launch board**: the most-boosted Solana tokens on
  DexScreener with live pair numbers, labelled on its face as paid
  promotion — visibility, not endorsement — and discovery-only.
- **Buy-size preset chips** in the trade box ($100–$1,000, or a
  share of paper cash): a keyboard shortcut that fills the size
  field — the pre-trade habit flags still run before any confirm.

## Testing

**958 checks, all passing**, in six zero-dependency suites:

| Suite | Checks | Run |
| --- | --- | --- |
| Desk end-to-end | 558 | `npm test` |
| Mirror (API + service) | 87 | `npm run test:mirror` |
| Mirror engine | 150 | `node test/mirror-engine.test.js` |
| Mirror proof receipts | 30 | `npm run test:proof` |
| Calibration | 28 | `npm run test:calibration` |
| Data feeds / failover | 105 | `npm run test:feeds` |

The calibration suite runs scripted trader archetypes through the
grading engine to prove the scores separate them: a disciplined
trader scores **100**, a disposition-effect trader **89**, a
martingale **44**, a revenge tilter **75**, and an all-FOMO trader
**0**; the shipped sample history computes to **52**. The feeds suite
covers the failover layer against fixtures, so a fallback path is
tested behaviour, not a hope.

## Project layout

```
server.js          zero-dependency Node server: static hosting + CoinGecko proxy + API routes
feeds.js           the free-feed failover layer (DexScreener / Jupiter / DeFiLlama / GeckoTerminal / RugCheck / mood)
mirror/            Wallet Mirror, server-side: reconstruction, engine, proof receipts (see mirror/README.md)
public/index.html  single-page app shell
public/app.js      screener, What's Cooking, paper account (localStorage), decision log, habit engine, wallet connect
public/styles.css  styling
test/              the six suites above (e2e, calibration, mirror, mirror-engine, mirror-proof, feeds)
docs/              data-providers.md (source order + honesty rules), calibration baseline, screenshots
.env.example       environment template (copy to .env)
data/              runtime snapshots for What's Cooking (gitignored, created by the server)
```

## Notes

- Paper trading only. This is an educational tool, not financial advice.
- Never commit a real API key. `.env` is gitignored; share `.env.example` only.
