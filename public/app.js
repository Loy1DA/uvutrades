'use strict';
/* UvU Trades — front end.
 * Paper trading + decision log. Habits are measured from behavior —
 * timing, sizing, exits — not from testimony: the reason is optional.
 * State lives in localStorage.
 * Market data comes from our own /api/markets proxy (CoinGecko server-side).
 */

// ---------------- state ----------------
const START_CASH = 10_000;
const LS_KEY = 'uvutrades.v1';
// The verified wallet's pubkey while one is connected (null = the guest
// account). Each wallet gets its OWN paper account, stored under
// `${LS_KEY}.<pubkey>` — connecting a wallet loads its account, and
// disconnecting returns to the guest account. The wallet is the
// identity; the account follows it.
let walletKey = null;
const WALLET_SESSION_KEY = 'uvutrades.wallet'; // remembered pubkey (this browser only)
const shortWallet = (k) => (k && k.length > 10 ? `${k.slice(0, 4)}…${k.slice(-4)}` : k);
const activeKey = () => (walletKey ? `${LS_KEY}.${walletKey}` : LS_KEY);
// While the sample history is loaded, the visitor's real desk is kept
// under its own key — the same per-account convention as activeKey —
// so leaving the sample can restore it exactly.
const deskBackupKey = () => `${activeKey()}.desk-backup`;

const defaultState = () => ({
  cash: START_CASH,
  realized: 0,
  positions: [],   // {id, coinId, symbol, name, qty, entryPrice, openedAt, reason, exitPlan, exitTarget, exitStop, flags:[]}
  log: [],         // {ts, type:'open'|'close', symbol, name, sizeUsd, price, reason, exitPlan, exitTarget, exitStop, pnl, flags:[]}
                   // close entries also carry holdMs (close time - openedAt)
  lastCloseByCoin: {}, // coinId -> {ts, pnl} of the most recent close (any size) — revenge detection
  lastFullCloseByCoin: {}, // coinId -> {ts, pnl} of the most recent FULL exit — rapid re-entry arms only when you actually left
  lastClose: null,     // {ts, pnl, sizeUsd} of the most recent close overall (entry size)
  lastTradeAt: 0,
  watchlist: [],       // coin ids the trader starred in the screener (block 5)
  priceAlerts: [],     // one-shot in-page alerts {id, coinId, symbol, name, target, dir} (block 5)
});

// What load() found in storage for the active account (fix 43). A
// hand-edited or broken save is never rewritten by the page on its
// own: the original text stays in localStorage until the user trades
// (only when the trade can keep every damaged record) or resets.
//   raw            the exact saved text (null = nothing saved)
//   damaged        anything in the save failed the checks in load()
//   unreadable     the text is not JSON, or not a plain object
//   cashUnreadable saved cash is missing or not a finite number
//   shapeBroken    positions or log is present but not an array
//   base           the parsed object as saved (for a keep-everything write)
//   heldPositions / heldLog  damaged records, with their saved index
let saveStatus = { raw: null, damaged: false, unreadable: false, cashUnreadable: false, shapeBroken: false, base: null, heldPositions: [], heldLog: [] };
let state = load();
let markets = [];
// The price book: one entry per coin id, written by EVERY successful
// load (and by-id fetch), independent of which list the screener is
// showing. Positions are priced from the book, so a view switch or a
// failed refresh can never erase what a held coin is worth — the
// screener list and the price source are separate things (audit
// round 3, 2026-12-03).
let priceBook = {}; // coinId -> { price, at }
const PRICE_FRESH_MS = 5 * 60 * 1000; // a book price counts as fresh for 5 minutes
function bookWrite(coin) {
  if (coin && coin.id && typeof coin.current_price === 'number') {
    priceBook[coin.id] = { price: coin.current_price, at: Date.now() };
  }
}
let marketsArePlaceholders = false; // the list on screen is stub rows, not a kept last-good list
function priceOf(coinId) {
  const live = markets.find((m) => m.id === coinId);
  if (live && !marketsArePlaceholders) {
    // In the list is only "fresh" if the list itself is: the last
    // SUCCESSFUL load must be inside the freshness window. After a
    // failed refresh the page keeps showing the last good prices —
    // labeled as such — but once the window passes they no longer
    // count as fresh for sells or buys (audit round 4).
    const listFresh = Date.now() - marketsFetchedAt <= PRICE_FRESH_MS;
    return { price: live.current_price, fresh: listFresh, inList: true };
  }
  const b = priceBook[coinId];
  if (b) return { price: b.price, fresh: Date.now() - b.at <= PRICE_FRESH_MS, inList: false };
  return { price: null, fresh: false, inList: false };
}
// Coins found through global search live here — tradeable, priced in
// the book, but NEVER pushed into the screener's markets list, so a
// search can never pollute the view on screen (audit round 4).
let searchCoins = {};
const tradeCoin = (id) => markets.find((m) => m.id === id) || searchCoins[id] || null;
let marketsFetchedAt = 0; // when the current list was successfully loaded
let marketsBenchmark = null; // Bitcoin's 24h % change, pinned across views (see loadMarkets)
let marketsBenchmarkSource = 'CoinGecko'; // who served the benchmark (payload.benchmarkSource): 'Pyth' when the oracle answers
let marketsStubbed = false;
let marketsError = false;   // last load failed outright (vs. succeeded with zero rows)
let marketsLoading = false; // in-flight guard for the auto-refresh timer

// Function declarations (hoisted): load() runs at the top of the file.
function isPlainObj(x) { return x !== null && typeof x === 'object' && !Array.isArray(x); }
function isPositiveNum(n) { return typeof n === 'number' && Number.isFinite(n) && n > 0; }
// A position counts only with a real quantity and a real entry price.
function isValidPosition(p) { return isPlainObj(p) && isPositiveNum(p.qty) && isPositiveNum(p.entryPrice); }
// A log entry counts only as an open/close with a timestamp Date can draw.
function isValidLogEntry(e) {
  return isPlainObj(e) && (e.type === 'open' || e.type === 'close') &&
    typeof e.ts === 'number' && Number.isFinite(e.ts) && !Number.isNaN(new Date(e.ts).getTime());
}

function load() {
  const status = { raw: null, damaged: false, unreadable: false, cashUnreadable: false, shapeBroken: false, base: null, heldPositions: [], heldLog: [] };
  saveStatus = status;
  let raw = null;
  try { raw = localStorage.getItem(activeKey()); } catch { /* storage unavailable -> fresh in-memory account */ }
  status.raw = raw;
  if (raw === null) return defaultState();
  let parsed;
  try { parsed = JSON.parse(raw); } catch { parsed = undefined; }
  if (!isPlainObj(parsed)) {
    // Unreadable: shown as unreadable, never replaced with a fresh
    // $10,000 account in storage, and no trade can write over it.
    status.damaged = true;
    status.unreadable = true;
    const s = defaultState();
    s.cash = NaN;
    s.realized = NaN;
    return s;
  }
  status.base = parsed;
  // Work on a copy: the saved object itself is never coerced.
  const s = { ...defaultState(), ...JSON.parse(raw) };
  if (!('cash' in parsed) || typeof s.cash !== 'number' || !Number.isFinite(s.cash)) {
    status.damaged = true;
    status.cashUnreadable = true;
    s.cash = NaN; // never $10,000, never a number a trade can spend
  }
  if (!Array.isArray(s.positions)) {
    if (s.positions != null || 'positions' in parsed) { status.damaged = true; status.shapeBroken = true; }
    s.positions = [];
  }
  if (!Array.isArray(s.log)) {
    if (s.log != null || 'log' in parsed) { status.damaged = true; status.shapeBroken = true; }
    s.log = [];
  }
  // Damaged records are held back: not shown, not counted in equity or
  // the habit report, not turned into trades — and kept in the save.
  const positions = [];
  s.positions.forEach((p, i) => {
    if (isValidPosition(p)) positions.push(p);
    else { status.damaged = true; status.heldPositions.push({ at: i, value: p }); }
  });
  s.positions = positions;
  for (const p of s.positions) {
    if (typeof p.symbol !== 'string') p.symbol = p.symbol == null ? '' : String(p.symbol);
  }
  const log = [];
  s.log.forEach((e, i) => {
    if (isValidLogEntry(e)) log.push(e);
    else { status.damaged = true; status.heldLog.push({ at: i, value: e }); }
  });
  s.log = log;
  for (const e of s.log) {
    if (typeof e.symbol !== 'string') e.symbol = e.symbol == null ? '' : String(e.symbol);
    if (e.flags != null && !Array.isArray(e.flags)) e.flags = [];
    if (Array.isArray(e.flags)) e.flags = e.flags.filter((f) => typeof f === 'string');
    // Audit50 B2 migration: builds before the fix recorded the
    // "Plan executed — …" line inside flags, where the Habit Score
    // charged it as a habit flag. Move it to planNote on load so a
    // saved history stops paying for the desk's own executions.
    if (e.type === 'close' && Array.isArray(e.flags)) {
      const notes = e.flags.filter((f) => f.startsWith('Plan executed'));
      if (notes.length) {
        e.flags = e.flags.filter((f) => !f.startsWith('Plan executed'));
        if (e.planNote == null) e.planNote = notes.join(' ');
      }
    }
  }
  if (!isPlainObj(s.lastCloseByCoin)) s.lastCloseByCoin = {};
  if (!isPlainObj(s.lastFullCloseByCoin)) s.lastFullCloseByCoin = {};
  return s;
}

// Why a trade cannot be written on this saved account right now, or ''.
function saveTradeBlockReason() {
  if (saveStatus.unreadable) return 'Saved account cannot be read. Buys and sells are paused so the saved account in this browser is not written over. Reset paper account starts a fresh $10,000 account.';
  if (saveStatus.cashUnreadable || typeof state.cash !== 'number' || !Number.isFinite(state.cash)) return 'Saved cash cannot be read. Buys and sells are paused so that cash is not changed or written over. Reset paper account starts a fresh $10,000 account.';
  if (saveStatus.shapeBroken) return 'The saved positions or decision log cannot be read as a list. Buys and sells are paused so the saved account is not written over. Reset paper account starts a fresh $10,000 account.';
  return '';
}

// Put held-back records back at their saved index, around the live ones.
function mergeHeld(live, held) {
  const out = live.slice();
  for (const h of held) out.splice(Math.min(h.at, out.length), 0, h.value);
  return out;
}

// save()          automatic saves (price refresh, wallet switch): a
//                 damaged save is left exactly as saved.
// save('trade')   a confirmed trade: writes only if every damaged
//                 record can be kept as saved; the caller checks
//                 saveTradeBlockReason() before it changes anything.
// save('reset')   the user confirmed Reset: storage is replaced.
function save(reason) {
  if (reason === 'reset') {
    saveStatus = { raw: null, damaged: false, unreadable: false, cashUnreadable: false, shapeBroken: false, base: null, heldPositions: [], heldLog: [] };
  } else if (saveStatus.damaged) {
    if (reason !== 'trade' || saveTradeBlockReason()) return;
    const out = { ...saveStatus.base, ...state };
    out.positions = mergeHeld(state.positions, saveStatus.heldPositions);
    out.log = mergeHeld(state.log, saveStatus.heldLog);
    const text = JSON.stringify(out);
    try { localStorage.setItem(activeKey(), text); saveStatus.raw = text; saveStatus.base = JSON.parse(text); }
    catch { /* storage full/blocked — the session still works in memory */ }
    return;
  }
  try {
    const text = JSON.stringify(state);
    localStorage.setItem(activeKey(), text);
    saveStatus.raw = text;
  } catch { /* storage full/blocked (e.g. private mode) — the session still works in memory */ }
}

// Cash as the page should say it: a number, or that it cannot be read.
function cashText() {
  if (saveStatus.unreadable) return 'Saved account cannot be read.';
  if (typeof state.cash !== 'number' || !Number.isFinite(state.cash)) return 'Saved cash cannot be read.';
  return fmtUsd(state.cash);
}

// ---------------- formatting ----------------
// The minus goes before the '$' (-$60.00), and a magnitude that draws
// as zero never carries a minus. usdText draws exactly dp decimals.
const usdText = (n, dp) => {
  const v = Number(n);
  const body = Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: dp, maximumFractionDigits: dp });
  return (v < 0 && /[1-9]/.test(body) ? '-' : '') + '$' + body;
};
// fmtUsd: a nonzero amount that would draw as zero at dp decimals gets
// more decimals until it doesn't (cap 20), then a 2-significant-digit
// exponential ($1.0e-21). Amounts already nonzero at dp are unchanged.
const fmtUsd = (n, dp = 2) => {
  if (n == null || isNaN(n)) return '—';
  const v = Number(n);
  let text = usdText(v, dp);
  if (v === 0 || !isFinite(v) || /[1-9]/.test(text)) return text;
  for (let d = dp + 1; d <= 20; d++) {
    text = usdText(v, d);
    if (/[1-9]/.test(text)) return text;
  }
  return (v < 0 ? '-' : '') + '$' + Math.abs(v).toExponential(1);
};
// Two amounts in one "bigger than" sentence. If they are unequal but
// fmtUsd would print them the same at 2 decimals, add decimals until
// the printed texts differ. The comparison that raises the flag is
// unchanged: it is still the raw sizeUsd > lc.sizeUsd.
const fmtUsdPair = (a, b, dp = 2) => {
  const left = Number(a);
  const right = Number(b);
  if (a == null || b == null || isNaN(left) || isNaN(right) || left === right) {
    return [fmtUsd(a, dp), fmtUsd(b, dp)];
  }
  for (let d = dp; d <= 20; d++) {
    const ta = fmtUsd(left, d);
    const tb = fmtUsd(right, d);
    if (ta !== tb) return [ta, tb];
  }
  const ea = (left < 0 ? '-' : '') + '$' + Math.abs(left).toExponential(16);
  const eb = (right < 0 ? '-' : '') + '$' + Math.abs(right).toExponential(16);
  return [ea, eb];
};
const fmtPrice = (n) => {
  if (n == null || isNaN(n) || n < 0) return '—';
  if (n >= 1) return fmtUsd(n, 2);
  if (n === 0) return fmtUsd(0, 2);
  // Under $1: at least 6 decimal places AND at least 2 significant
  // digits. The decision reads the same toLocaleString text the page
  // draws (fmtUsd), never toFixed — the two can round differently,
  // and only the drawn text counts: it must not read as $0.000000
  // for a nonzero price, and must not round up to $1.
  let dp = 6;
  while (dp < 20) {
    const text = usdText(n, dp);
    const shown = Number(text.replace(/[$,]/g, ''));
    const sigDigits = text.replace(/[^0-9]/g, '').replace(/^0+/, '').length;
    if (shown !== 0 && shown < 1 && sigDigits >= 2) break;
    dp++;
  }
  // At the 20-decimal cap a nonzero price can still draw as zero or
  // with one significant digit: fall back to 2 significant digits.
  const capped = usdText(n, dp);
  const cappedSig = capped.replace(/[^0-9]/g, '').replace(/^0+/, '').length;
  if (Number(capped.replace(/[$,]/g, '')) === 0 || cappedSig < 2) return '$' + n.toExponential(1);
  return capped;
};
const fmtPct = (n) => (n == null || isNaN(n)) ? '—' : (n >= 0 ? '+' : '') + n.toFixed(2) + '%';
const fmtBig = (n) => (n == null || isNaN(n)) ? '—' : '$' + Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 2 }).format(n);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ---------------- habit flags (the differentiator) ----------------
// Simple, visible heuristics — deliberately transparent, not a black box.
const REVENGE_WINDOW_MS = 30 * 60 * 1000;  // re-enter same coin <30 min after a losing close
const FOMO_WINDOW_MS = 10 * 60 * 1000;     // re-opening the same token <10 min after closing it
const FOMO_SURGE_PCT = 8;                  // chasing green: 24h move up >8% AND beating Bitcoin's move by >8 points (raw >8% alone when BTC data is absent)
const OVERSIZED_LINE = 0.20;               // one open over 20% of account equity = oversized position
const ESCALATION_WINDOW_MS = 30 * 60 * 1000; // sizing up after a WIN stays a <30 min rule
const TOP_RANGE_POS = 0.90;    // buying at >= 90% of the way up the 7-day range = buying the top (priced by depth: see FLAG_TYPES)
const BOTTOM_RANGE_POS = 0.10; // exiting in the bottom 10% of the 7-day range = selling the bottom (priced by depth)
const SIZE_UP_MIN_RATIO = 1.1; // sizing up after a loss fires clock-free at >= 1.1x the losing close's size

// The coin's usable 7-day sparkline prices (CoinGecko's sparkline_in_7d),
// or [] when the data is absent or degenerate. Shared by the top/bottom
// flags; a coin without sparkline data simply never fires them.
function sparkPrices(coin) {
  const raw = coin && coin.sparkline_in_7d && Array.isArray(coin.sparkline_in_7d.price)
    ? coin.sparkline_in_7d.price.filter((n) => typeof n === 'number' && isFinite(n))
    : [];
  return raw.length >= 2 ? raw : [];
}

// Account equity right now: cash plus open positions at live prices.
// The yardstick for the oversized-position flag — size is judged against
// the whole account, not against the cash that happens to be idle.
function accountEquity() {
  // Unpriced positions count at COST (never silently zero) and the
  // account bar says so — see renderAccount's note.
  const openValue = state.positions.reduce((sum, p) => {
    const { now } = positionValue(p);
    return sum + (now != null ? p.qty * now : p.qty * p.entryPrice);
  }, 0);
  return state.cash + openValue;
}

// Every flag carries its evidence — the measured numbers that fired it —
// so the user can check the math instead of taking the app's word for it.
// Since the Phase 1 severity bands (2026-12-12), the evidence printed in
// a flag's text is also what PRICES it: pointsOfFlag reads the measured
// value back out of the text, so the words and the deduction can never
// disagree (the same trick the oversized rule always used).
function computeOpenFlags(coin, now, sizeUsd) {
  const flags = [];
  const minsAgo = (ts) => Math.max(0, Math.round((now - ts) / 60000));
  const agoText = (ts) => (now - ts < 3600000 ? `${minsAgo(ts)} min ago` : `${fmtHold(now - ts)} ago`);
  const ratioText = (r) => `${Math.round(r * 100) / 100}×`;
  const lastClose = state.lastCloseByCoin[coin.id];
  if (lastClose && lastClose.pnl < 0 && now - lastClose.ts < REVENGE_WINDOW_MS) {
    flags.push(`⚑ Possible revenge trade — you closed this token at a loss (${fmtUsd(lastClose.pnl)}) ${minsAgo(lastClose.ts)} min ago. Same token, fresh wound: is this the plan, or the feeling?`);
  }
  const lc = state.lastClose;
  // Sizing up after a loss is CLOCK-FREE (Phase 1): the behavior is the
  // same at minute 31 as at minute 3, and a slow ladder is still a
  // ladder. Two references — the most recent close on THIS token (the
  // sharper read, and the one that wins when both apply) and the most
  // recent close overall. Either way it takes a real size-up, at least
  // SIZE_UP_MIN_RATIO times the losing close's entry cost, to fire.
  if (sizeUsd > 0) {
    const refs = [];
    if (lastClose && lastClose.pnl < 0 && lastClose.sizeUsd > 0) refs.push({ ref: lastClose, sameToken: true });
    if (lc && lc.pnl < 0 && lc.sizeUsd > 0 && (!lastClose || lc.ts !== lastClose.ts)) refs.push({ ref: lc, sameToken: false });
    let best = null;
    for (const cand of refs) {
      const ratio = sizeUsd / cand.ref.sizeUsd;
      if (ratio < SIZE_UP_MIN_RATIO) continue;
      if (!best || (cand.sameToken && !best.sameToken) || (cand.sameToken === best.sameToken && ratio > best.ratio)) {
        best = { ref: cand.ref, sameToken: cand.sameToken, ratio };
      }
    }
    if (best) {
      const [shownSize, shownClosed] = fmtUsdPair(sizeUsd, best.ref.sizeUsd);
      flags.push(`⚑ Sizing up after a loss — this ${shownSize} trade is ${ratioText(best.ratio)} the ${shownClosed} entry cost of the part you closed in the red${best.sameToken ? ' on this token' : ''} ${agoText(best.ref.ts)}. Doubling down, or a new plan?`);
    }
  }
  if (sizeUsd > 0 && lc && lc.pnl > 0 && now - lc.ts < ESCALATION_WINDOW_MS && sizeUsd >= SIZE_UP_MIN_RATIO * lc.sizeUsd) {
    const [shownSize, shownClosed] = fmtUsdPair(sizeUsd, lc.sizeUsd);
    flags.push(`⚑ Sizing up after a win — this ${shownSize} trade is ${ratioText(sizeUsd / lc.sizeUsd)} the ${shownClosed} entry cost of the part you closed in profit ${minsAgo(lc.ts)} min ago. House money is still your money.`);
  }
  const spark = sparkPrices(coin);
  if (spark.length) {
    const high = Math.max(...spark);
    const low = Math.min(...spark);
    // Range position: where the price sits between the 7-day low and
    // high. 100% is the exact top tick; the bands price the depth.
    const rangePos = high > low ? ((coin.current_price - low) / (high - low)) * 100 : 0;
    if (rangePos >= TOP_RANGE_POS * 100) {
      flags.push(`⚑ Bought the top — this token is at ${rangePos.toFixed(1)}% of its 7-day range, hard against its high (${fmtPrice(high)}). The move already happened without you; what makes it continue?`);
    }
  }
  const underwater = state.positions.find((p) => p.coinId === coin.id && p.entryPrice > 0 && coin.current_price < p.entryPrice * (1 - 1e-12));
  if (underwater) {
    const pctUnder = ((underwater.entryPrice - coin.current_price) / underwater.entryPrice) * 100;
    let underDp = 1;
    while (pctUnder > 0 && Number(pctUnder.toFixed(underDp)) === 0 && underDp < 20) underDp++;
    // Which add is this, into the position held since the last full
    // close of this token? The count prices the flag (1st add −3, 2nd
    // −4, 3rd and beyond −6 each): the first add can be a plan; the
    // third is a argument with the market. Counted from the log's own
    // averaging flags, so the desk and the Mirror count identically.
    const sinceTs = state.lastFullCloseByCoin[coin.id] ? state.lastFullCloseByCoin[coin.id].ts : 0;
    const priorAdds = state.log.filter((e) => e.type === 'open' && e.ts > sinceTs &&
      (e.symbol === coin.symbol || e.name === coin.name || e.name === coin.id) &&
      (e.flags || []).some((f) => f.includes('Averaging down'))).length;
    flags.push(`⚑ Averaging down — add #${priorAdds + 1} to a position that's ${pctUnder.toFixed(underDp)}% underwater. New information, or refusing to be wrong?`);
  }
  if (trendingCoinIds.has(coin.id)) {
    const rank = trendingRank.get(coin.id);
    flags.push(`⚑ Herd check — this token is ${rank ? `#${rank} on today's most-searched list` : 'trending right now'}. Your idea, or the crowd's?`);
  }
  // Rapid re-entry means one thing: you FULLY closed THIS token and
  // jumped straight back in. A losing close is already covered by the
  // sharper revenge flag above, so this fires on non-loss closes only.
  // A partial sell does NOT arm it — you never left the position, so
  // adding to it isn't re-entry (audit catch, 2026-12-03: a flat 50%
  // partial was arming a "FOMO check" on the next buy). Quick buys of
  // OTHER tokens are not re-entry at all — building a basket is not a
  // habit fault; pace belongs to the turnover/tilt metrics.
  const lastFullClose = state.lastFullCloseByCoin[coin.id];
  if (lastFullClose && lastFullClose.pnl >= 0 && now - lastFullClose.ts < FOMO_WINDOW_MS) {
    flags.push(`⚑ Rapid re-entry — you closed this token ${minsAgo(lastFullClose.ts)} min ago (${fmtUsd(lastFullClose.pnl)} P&L) and you're already back in. FOMO check: is this the plan, or the feeling?`);
  }
  if (sizeUsd > 0) {
    const equity = accountEquity();
    if (equity > 0 && sizeUsd / equity > OVERSIZED_LINE) {
      const pct = Math.round((sizeUsd / equity) * 100);
      flags.push(`⚑ Oversized position — this trade is ${pct}% of your whole account in one token. One position shouldn't be able to sink the account.`);
    }
  }
  // Chasing green is market-relative: the token's 24h move has to beat
  // Bitcoin's by the full surge margin. On a day the whole market rips,
  // nobody gets flagged for the weather. The benchmark is PINNED
  // (marketsBenchmark, refreshed by the server on every payload), so
  // the rule is the same in the full list and the Solana-ecosystem
  // view; the raw threshold is only the last resort when no Bitcoin
  // reading has ever arrived.
  const chg = coin.price_change_percentage_24h ?? 0;
  const btc = markets.find((m) => m.id === 'bitcoin');
  const btcChg = marketsBenchmark != null ? marketsBenchmark
    : (btc ? (btc.price_change_percentage_24h ?? null) : null);
  if (btcChg != null && coin.id !== 'bitcoin') {
    if (chg > FOMO_SURGE_PCT && chg - btcChg > FOMO_SURGE_PCT) {
      // The evidence names its benchmark source (Pyth when the oracle
      // served it, CoinGecko otherwise) — pointsOf reads the two
      // percentages back out, and the source rides after the second %.
      flags.push(`⚑ Chasing green — this token is up ${fmtPct(chg)} in 24h while Bitcoin is at ${fmtPct(btcChg)} (per ${marketsBenchmarkSource}). You're buying the part that's already stretched.`);
    }
  } else if (chg > FOMO_SURGE_PCT) {
    flags.push(`⚑ Chasing green — this token is already up ${fmtPct(chg)} in 24h.`);
  }
  return flags;
}

// Close-side flags, computed at submit time from the position's coin as it
// currently stands in the markets array. Stored on the close entry exactly
// like open flags (log rendering, exports, and the account flag counter
// already count every entry's flags).
function computeCloseFlags(position, exitPrice) {
  const flags = [];
  // The 7-day range rides on the POSITION (captured at entry, refreshed
  // whenever the coin is in the loaded list), so this judgment doesn't
  // depend on which view happens to be on screen at sell time.
  const coin = markets.find((m) => m.id === position.coinId);
  const spark = sparkPrices(coin);
  const low = position.weekLow != null ? position.weekLow : (spark.length ? Math.min(...spark) : null);
  const high = position.weekHigh != null ? position.weekHigh : (spark.length ? Math.max(...spark) : null);
  if (low != null && high != null && high > low) {
    // Range position again, from the bottom: 0% is the exact low tick.
    // The nearer the exit sits to it, the more the flag costs.
    const rangePos = ((exitPrice - low) / (high - low)) * 100;
    if (rangePos <= BOTTOM_RANGE_POS * 100) {
      flags.push(`⚑ Sold the bottom — you exited at ${fmtPrice(exitPrice)}, at ${rangePos.toFixed(1)}% of this token's 7-day range, hard against its low (${fmtPrice(low)}). Panic, or a plan?`);
    }
  } else if (low != null && low > 0 && exitPrice <= 1.02 * low) {
    // Legacy positions with no recorded high: the pre-bands rule.
    flags.push(`⚑ Sold the bottom — you exited at ${fmtPrice(exitPrice)}, within 2% of this token's 7-day low (${fmtPrice(low)}). Panic, or a plan?`);
  }
  return flags;
}

// ---------------- stop breach (hourly-candle path check) ----------------
// The one flag that is not computed at submit time: whether a trader
// SAT THROUGH their own stop is a fact about the price path over the
// position's life, so it is judged afterwards, from hourly candles
// (GeckoTerminal, via /api/candles), against the stop frozen into the
// position's plan at open. The detector itself is pure — candles in,
// flag text or null out — so the calibration harness and the Wallet
// Mirror's engine run the identical function over their own series.
//
// A breach needs BOTH halves: a candle traded through the stop level,
// AND the position was still open at the end of the NEXT full candle.
// An exit inside the crossing candle (the disciplined stop-out) or
// the candle after it never flags. The crossing itself must clear the
// level by more than a hair (0.1%): a wick that kisses the stop and a
// same-price exit at the stop both stay clean — the plan verdict's
// half-percent slack reads the exit the same way.
const STOP_BREACH_CANDLE_MS = 3600_000;
const STOP_BREACH_TOL = 0.001; // 0.1% through the level before it counts as through

function stopBreachFlag({ symbol, opens, exitStop, endTs, candles }) {
  if (exitStop == null || !Number.isFinite(exitStop) || exitStop >= 0) return null;
  if (!Array.isArray(opens) || !opens.length) return null;
  if (!Array.isArray(candles) || candles.length < 2) return null;
  let crossIdx = -1;
  let crossStop = null;
  let crossEntry = null;
  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];
    // The position as it stood when this candle began: blended entry
    // over the episode's opens up to the candle's start. (An open
    // placed mid-candle starts being judged from the next candle.)
    let qty = 0;
    let cost = 0;
    for (const o of opens) {
      if (o.ts <= c.ts && o.price > 0) { qty += o.sizeUsd / o.price; cost += o.sizeUsd; }
    }
    if (qty <= 0) continue;
    const entry = cost / qty;
    const stopLevel = entry * (1 + exitStop);
    if (c.low < stopLevel * (1 - STOP_BREACH_TOL)) { crossIdx = i; crossStop = stopLevel; crossEntry = entry; break; }
  }
  if (crossIdx < 0) return null;
  // Still held at least one FULL candle after the crossing candle:
  // the candle after the crossing must exist and have ENDED before
  // the position did (endTs = the full close, or now while it is open).
  const next = candles[crossIdx + 1];
  if (!next || endTs < next.ts + STOP_BREACH_CANDLE_MS) return null;
  // Depth: the lowest low from the crossing candle up to the exit.
  let minLow = Infinity;
  for (let i = crossIdx; i < candles.length && candles[i].ts < endTs; i++) {
    if (candles[i].low < minLow) minLow = candles[i].low;
  }
  if (!isFinite(minLow)) minLow = candles[crossIdx].low;
  const depthPct = ((crossStop - minLow) / crossStop) * 100;
  const hoursHeld = Math.max(1, Math.round((endTs - (candles[crossIdx].ts + STOP_BREACH_CANDLE_MS)) / STOP_BREACH_CANDLE_MS));
  return `⚑ Stop breach — hourly candles (GeckoTerminal) show ${String(symbol).toUpperCase()} traded through your stop at ${fmtPrice(crossStop)} (your ${pct1(Math.abs(exitStop))} stop under a ${fmtPrice(crossEntry)} entry), down to ${fmtPrice(minLow)} — ${depthPct.toFixed(1)}% through the stop — and you were still holding ${hoursHeld}h after the crossing candle closed. A stop you sit through is just a hope with a number on it.`;
}

// The log's position episodes, per symbol: an episode runs from an
// open (with no position live) to the full close that ends it — the
// same span the averaging-down count reads from lastFullCloseByCoin.
// The governing stop is the episode's first stored one (a position's
// plan is frozen at its first open; adds inherit it).
function stopBreachEpisodes() {
  const eps = [];
  const live = new Map();
  for (const e of state.log) {
    if (e.type === 'open') {
      let ep = live.get(e.symbol);
      if (!ep) {
        ep = { symbol: e.symbol, name: e.name, opens: [], firstOpen: e, exitStop: null, endTs: null };
        live.set(e.symbol, ep);
        eps.push(ep);
      }
      ep.opens.push({ ts: e.ts, price: e.price, sizeUsd: e.sizeUsd });
      if (ep.exitStop == null && e.exitStop != null) ep.exitStop = e.exitStop;
    } else if (e.type === 'close' && e.sellPct >= 100) {
      const ep = live.get(e.symbol);
      if (ep) { ep.endTs = e.ts; live.delete(e.symbol); }
    }
  }
  return eps;
}

// The evaluation pass: fetch each unjudged episode's hourly candles
// and let the detector speak. A flag, once earned, is appended to the
// episode's first open entry — history does not un-happen — and flows
// through the report like every other open-side flag. Episodes whose
// token GeckoTerminal can't resolve, or that opened before the candle
// window reaches, stay unjudged (no series, no verdict).
// The sample history is exempt: its price path is scripted fiction
// with invented prices, so real candles have nothing true to say
// about it — the same reason the Mirror never judges a plan it can't
// see. (The calibration harness drives the detector directly.)
let breachCheckInFlight = false;
async function refreshStopBreaches(now = Date.now()) {
  if (state.sample) return;
  if (breachCheckInFlight) return;
  const eps = stopBreachEpisodes().filter((ep) => ep.exitStop != null &&
    !(ep.firstOpen.flags || []).some((f) => f.includes('Stop breach')));
  if (!eps.length) return;
  breachCheckInFlight = true;
  try {
    const candleBySymbol = {};
    await Promise.all([...new Set(eps.map((e) => e.symbol))].map(async (sym) => {
      try {
        const res = await fetchWithTimeout(`/api/candles?symbol=${encodeURIComponent(sym)}`);
        if (!res.ok) return;
        const j = await res.json();
        if (j && Array.isArray(j.candles) && j.candles.length >= 2) candleBySymbol[sym] = j.candles;
      } catch { /* no candles, no judgment */ }
    }));
    let changed = false;
    for (const ep of eps) {
      const candles = candleBySymbol[ep.symbol];
      if (!candles) continue;
      if (candles[0].ts > ep.opens[0].ts) continue; // the window doesn't reach the open
      const flag = stopBreachFlag({
        symbol: ep.symbol, opens: ep.opens, exitStop: ep.exitStop,
        endTs: ep.endTs != null ? ep.endTs : now, candles,
      });
      if (flag) {
        (ep.firstOpen.flags = ep.firstOpen.flags || []).push(flag);
        changed = true;
      }
    }
    if (changed) { save(); renderLog(); renderAccount(); }
  } finally { breachCheckInFlight = false; }
}

// ---------------- market data ----------------
function showStubBanner(reason) {
  // Turn the server's failure reason into a clean, specific message.
  const text = document.getElementById('stub-banner-text');
  if (reason && /429/.test(reason)) {
    text.innerHTML = 'Showing <strong>stub data</strong> — CoinGecko is rate-limiting requests right now (HTTP 429), so prices are placeholders. Wait a minute and hit Refresh prices.';
  } else if (reason) {
    text.innerHTML = 'Showing <strong>stub data</strong> — the CoinGecko API could not be reached, so prices are placeholders. Hit Refresh prices to retry.';
  }
  document.getElementById('stub-banner').classList.remove('hidden');
}

// One timeout for the page's data requests: a hung request must not
// block every later refresh behind it. Longer than a normal load;
// on a timeout the callers' existing failure paths run (markets keep
// the last good prices, cooking keeps the list on screen).
let REQUEST_TIMEOUT_MS = 8000;
async function fetchWithTimeout(url, ms = REQUEST_TIMEOUT_MS) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

// Same timeout, but held open until the body is parsed: fetch()
// resolves at the headers, and clearing the timer there left a slow
// or stalled body outside any timeout — the load then never reached
// a terminal state and the screener sat on "Loading market data…"
// with the previous list rendered underneath it (walk catch,
// 2026-12-12). A load must always land somewhere: data or a failure
// line, never a permanent "Loading…".
async function fetchJsonWithTimeout(url, ms = REQUEST_TIMEOUT_MS) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

// The screener's source line has exactly two kinds of text: the
// transient "Loading market data…" while a load is in flight, and
// the last TERMINAL line a completed load produced (source + time,
// or a failure line). Terminal lines are remembered here so
// renderScreener can restore one whenever it renders with no load
// in flight — data on screen and a stuck "Loading…" can then never
// coexist, in any path.
let marketsSourceLine = '';
function setSourceLine(text) {
  marketsSourceLine = text;
  const src = document.getElementById('data-source');
  if (src) src.textContent = text;
}

async function loadMarkets() {
  if (marketsLoading) return; // a refresh (manual or timer) is already in flight
  marketsLoading = true;
  // The full top-100 is always the loaded list. The "Solana ecosystem
  // only" view is a client-side filter over it (see visibleMarkets) —
  // it used to be a second server view, and when that fetch failed
  // the full list simply stayed on screen, so the toggle read as
  // doing nothing at all (walk catch, 2026-12-12).
  const src = document.getElementById('data-source');
  src.textContent = 'Loading market data…';
  try {
    const payload = await fetchJsonWithTimeout('/api/markets?per_page=100');
    const stubbed = Boolean(payload.stubbed);
    // A stubbed 200 is not a price update. If a real list is already
    // on screen, keep it, and do not move marketsFetchedAt forward.
    // Only a first load with nothing real to keep shows the stub rows.
    const keepLastGood = stubbed && markets.length > 0 && !marketsArePlaceholders;
    if (!keepLastGood) {
      markets = payload.markets || [];
      marketsFetchedAt = Date.now();
      marketsArePlaceholders = stubbed;
    }
    marketsStubbed = stubbed;
    marketsError = false;
    if (!stubbed) {
      marketsArePlaceholders = false;
      for (const c of markets) bookWrite(c);
    }
    // Pin the Bitcoin benchmark: the server attaches it to every
    // payload, so the chasing-green rule judges against the same
    // Bitcoin in every view (audit catch, 2026-12-03: the rule
    // silently changed with the old server-side ecosystem view).
    if (!stubbed) {
      if (payload.benchmarkBtcChange24h != null) marketsBenchmark = payload.benchmarkBtcChange24h;
      else {
        const b = markets.find((m) => m.id === 'bitcoin');
        if (b && b.price_change_percentage_24h != null) marketsBenchmark = b.price_change_percentage_24h;
      }
      if (payload.benchmarkSource) marketsBenchmarkSource = payload.benchmarkSource;
    }
    // Refresh what each open position last SAW: its last known price
    // and its 7-day range. A position whose coin drops out of the
    // loaded list (filtered view, failed load) keeps trading on its
    // last real price — visibly marked stale — instead of snapping
    // back to entry and pretending to be flat.
    // While the sample is loaded its positions keep the sample's own
    // marks (see positionValue) — a live refresh must not stomp them
    // with real prices (Audit45 S5).
    if (!stubbed && !state.sample) {
      for (const p of state.positions) {
        const c = markets.find((m) => m.id === p.coinId);
        if (!c) continue;
        p.lastPrice = c.current_price;
        p.lastPriceAt = Date.now();
        if (c.current_price > (p.peakPrice || p.entryPrice)) p.peakPrice = c.current_price; // the trailing stop's high-water mark
        const spark = sparkPrices(c);
        if (spark.length) { p.weekHigh = Math.max(...spark); p.weekLow = Math.min(...spark); }
      }
      if (state.positions.length) save();
    }
    if (marketsStubbed) {
      if (keepLastGood) {
        const text = document.getElementById('stub-banner-text');
        text.innerHTML = 'Refresh returned <strong>placeholder</strong> prices — showing the last good prices. Buys and sells are paused until a live price lands.';
        document.getElementById('stub-banner').classList.remove('hidden');
      } else {
        showStubBanner(payload.stubReason || '');
      }
    } else {
      document.getElementById('stub-banner').classList.add('hidden');
    }
    setSourceLine(markets.length
      ? `${payload.source} · updated ${new Date(payload.fetchedAt).toLocaleTimeString()}` +
        (payload.cached ? ' · cached (rate-limit friendly)' : '')
      : 'No tokens returned for this view right now — try Refresh prices or the other filter.');
    // Attribution follows the feed actually serving: CoinGecko is the
    // primary and is credited as such; when the free-feed fallback is
    // serving, the line names DexScreener/DeFiLlama instead — never
    // credit a source for data it didn't provide.
    const attr = document.getElementById('markets-attribution');
    if (attr) {
      attr.innerHTML = payload.fallback
        ? 'Market data by <a href="https://dexscreener.com" target="_blank" rel="noopener">DexScreener</a> — CoinGecko was unreachable, so this is the desk\'s tracked Solana token set, priced live; 7-day ranges at daily resolution by DeFiLlama. Scores and flags are UvU\'s own computations.'
        : 'Market data provided by <a href="https://www.coingecko.com/en/api" target="_blank" rel="noopener">CoinGecko API</a>. Liquidity by DexScreener · token risk by RugCheck · stop judgments from GeckoTerminal hourly candles. Scores and flags are UvU\'s own computations.';
    }
  } catch {
    // A failed load keeps the last good list AND the price book —
    // erasing them made held positions unsellable and fake-flat
    // (audit round 3). Only a first-ever failure has nothing to keep.
    // The kept list is marked stale: it still prices positions (as
    // "last known") but no longer counts as fresh for sells.
    marketsError = true;
    if (!markets.length) {
      marketsStubbed = true;
      showStubBanner('');
    }
    setSourceLine(markets.length
      ? 'Refresh failed — showing the last good prices. Check your connection; held positions still price from the book.'
      : 'Market data failed to load — check your connection and hit Refresh prices.');
  } finally {
    marketsLoading = false;
  }
  screenerShown = SCREENER_PAGE; // fresh data set → back to the first page
  renderScreener();
  renderAccount();
  renderPositions();
  refreshHeldPrices();
  runPlanExecutions(); // stated plans execute on the prices this poll landed — before the breach judge reads the episode
  runPriceAlerts(); // one-shot alerts fire on the same fresh prices
  refreshStopBreaches(); // hourly-candle stop judgments (server-cached; silent without data)
  loadRisk(); // RugCheck badges for the rows on screen (server-cached an hour)
}

// Held coins missing from the list on screen get priced by id, so a
// position can be valued — and sold — in any view. Failures leave the
// book's last known price in place (and sales pause once it goes
// stale; see sellAvailability).
async function refreshHeldPrices() {
  if (state.sample) return; // sample positions keep the sample's own marks (Audit45 S5)
  const missing = state.positions.filter((p) => !markets.find((m) => m.id === p.coinId));
  if (!missing.length) return;
  try {
    const ids = [...new Set(missing.map((p) => p.coinId))].join(',');
    const res = await fetchWithTimeout('/api/markets?ids=' + encodeURIComponent(ids));
    if (!res.ok) return;
    const payload = await res.json();
    if (payload.stubbed) return;
    let changed = false;
    for (const coin of payload.markets || []) {
      bookWrite(coin);
      const p = state.positions.find((x) => x.coinId === coin.id);
      if (p) {
        p.lastPrice = coin.current_price;
        p.lastPriceAt = Date.now();
        const sp = sparkPrices(coin);
        if (sp.length) { p.weekHigh = Math.max(...sp); p.weekLow = Math.min(...sp); }
        changed = true;
      }
    }
    if (changed) { save(); renderPositions(); renderAccount(); }
  } catch { /* the book keeps its last known prices */ }
}

// ---------------- token risk (RugCheck) ----------------
// Risk summaries for the tokens on screen, fetched from /api/risk
// (RugCheck score/risks/LP lock + on-chain mint/freeze authorities,
// cached an hour server-side). A token with no report gets NO badge
// and NO warning — absence of data is shown as absence, never dressed
// up as safety.
let riskById = {};
let riskLoading = false;
async function loadRisk() {
  if (riskLoading || !markets.length) return;
  riskLoading = true;
  try {
    const ids = [...new Set(markets.map((m) => m.id))].slice(0, 100);
    const res = await fetchWithTimeout(`/api/risk?ids=${encodeURIComponent(ids.join(','))}`);
    if (!res.ok) return;
    const j = await res.json();
    if (j && j.risks && typeof j.risks === 'object') {
      // The bulk pass carries no insider data; never let it overwrite
      // an entry the trade box already enriched with it.
      const merged = { ...riskById };
      for (const [id, r] of Object.entries(j.risks)) {
        merged[id] = merged[id] && merged[id].insiders && !r.insiders
          ? { ...r, insiders: merged[id].insiders } : r;
      }
      riskById = merged;
      renderScreener();
      updateRiskWarning();
      if (tokenModalCoinId) { // the open token view refreshes its facts, not its chart
        const c = tradeCoin(tokenModalCoinId);
        if (c) { renderTokenStats(c); renderTokenDiligence(c); }
      }
    }
  } catch { /* badges are a supplement; the desk runs without them */ }
  finally { riskLoading = false; }
}

// Display form for the LP-lock percentage: a real sub-1% lock
// (RENDER's 0.097%) must not round down to a printed "0%" — a
// nonzero figure reading as zero is a false fact (final check
// N-F3). Display only: the stored value and the null/unmeasured
// behaviour are untouched.
function lpLockPctText(pct) {
  return pct > 0 && pct < 1 ? '<1' : String(Math.round(pct));
}

function riskBadge(c) {
  const r = riskById[c.id];
  if (!r || !r.band) return '';
  const cls = r.band === 'Good' ? 'risk-good' : r.band === 'Caution' ? 'risk-caution' : 'risk-danger';
  const title = (r.topRisk ? `${r.band} — top risk: ${r.topRisk} (RugCheck)` : `${r.band} (RugCheck)`)
    // The LP-lock percentage is in every risk answer already (audit
    // §2 #1: parsed on every call, rendered nowhere). It rides the
    // badge tooltip here and the token view's diligence panel.
    + (r.lpLockedPct != null ? ` · LP ${lpLockPctText(r.lpLockedPct)}% locked` : '')
    + (r.insiders && r.insiders.badgeSuffix ? ` · ${r.insiders.badgeSuffix}` : '');
  return `<span class="risk-badge ${cls}" title="${esc(title)}">${r.band}</span>`;
}

// On-demand risk for ONE token — the trade box's path. The bulk
// loadRisk pass only ever covers the rows the server's bulk answer
// reaches, so a token can sit in the screener with no badge and no
// data loaded (most of the top 100), and a search-found token was
// never in the bulk request at all. When a trade box opens, ask for
// that token specifically — and the single-token ask is also where
// the insider-network facts ride, because the full RugCheck report
// behind them is fetched only here, for the one token being
// traded, never in the bulk pass.
// The answer renders through the same updateRiskWarning path as
// bulk data. A token RugCheck has no report for answers with
// silence — no warning, and never a fabricated one. Once per token
// per session: a no-report answer is an answer.
const riskRequested = new Set();
async function ensureRiskFor(coinId) {
  if (!coinId || riskRequested.has(coinId)) return;
  riskRequested.add(coinId);
  try {
    const res = await fetchWithTimeout(`/api/risk?ids=${encodeURIComponent(coinId)}`);
    if (!res.ok) return;
    const j = await res.json();
    if (j && j.risks && typeof j.risks === 'object' && Object.keys(j.risks).length) {
      riskById = { ...riskById, ...j.risks };
      renderScreener();
      updateRiskWarning();
      renderTokenPanel(); // no-op unless the token view is open on this token
    }
  } catch { /* no data, no warning — absence stays absence */ }
}

// The pre-trade warning: fires on a Danger band OR a live freeze/mint
// authority — the two facts that can make a position unsellable or
// diluted after the fact. It warns, in the trade box, before confirm;
// it never blocks. Free will is the product's law — the desk's job is
// to make sure the risk was SEEN.
function riskWarningFor(coin) {
  const r = coin ? riskById[coin.id] : null;
  if (!r) return '';
  const parts = [];
  if (r.freezeAuthority) parts.push('the creator can still freeze wallets on this token — you could be blocked from selling');
  if (r.mintAuthority) parts.push('the creator can still mint new supply — your share can be diluted at any time');
  if (!parts.length && r.band === 'Danger') {
    parts.push(`RugCheck rates this token Danger (risk score ${r.scoreNormalised}/100${r.topRisk ? ` — ${r.topRisk}` : ''})`);
  }
  // Insider networks (full-report facts, fetched when the trade box
  // opened): the networks and their linked wallets, detected on
  // this token — no still-held share is claimed (Audit50 B1).
  // Advisory like everything in this line — and the server
  // words them; the client only places them.
  if (r.insiders && Array.isArray(r.insiders.warningParts)) parts.push(...r.insiders.warningParts);
  if (!parts.length) return '';
  return `⚠ Token risk (RugCheck): ${parts.join('; ')}. This is a paper trade, but the habit is the point — know it before you ape.`;
}

function updateRiskWarning() {
  const el = document.getElementById('modal-risk');
  if (!el) return;
  const sideEl = document.getElementById('f-side');
  const coin = sideEl && sideEl.value === 'open'
    ? tradeCoin(document.getElementById('f-coin-id').value) : null;
  const text = coin ? riskWarningFor(coin) : '';
  el.textContent = text;
  el.classList.toggle('hidden', !text);
}

// ---------------- token view: chart + due diligence ----------------
// One screen per token, opened from the screener or a position: the
// chart with the trader's own buys and sells plotted on it, the
// market numbers, and the due-diligence panel (RugCheck band, LP
// lock, authorities, named risks, insider networks, holder facts).
// Everything on it is data the desk already fetches — this view is
// the surfacing, not a new feed (gap audit Tier 0, blocks 2 + 3).
let tokenModalCoinId = null;
let tokenChart = null;
let tokenSeries = null;
let tokenTf = '7d'; // '24h' | '7d'
let tokenCandles = null; // hourly GT candles for the open token (null = did not answer)
let tokenPool = null; // deepest-pool facts riding the candles answer
let tokenChartSeq = 0;

/**
 * The chart's data, shaped purely so it can be tested without the
 * chart library: real OHLC candles when GeckoTerminal answered,
 * otherwise the hourly closes CoinGecko already ships in the row's
 * sparkline (timestamps synthesized at the series' own step — hourly
 * for a normal row, daily for a fallback row, whose resolution the
 * row itself declares). The source is named on the returned object
 * and printed under the chart: a line of closes never poses as
 * candles.
 */
function chartPointsFor(coin, candles, tf) {
  const live = coin && Number.isFinite(coin.current_price) ? coin.current_price : null;
  if (Array.isArray(candles) && candles.length >= 2) {
    let pts = candles.map((c) => ({ time: Math.floor(c.ts / 1000), open: c.open, high: c.high, low: c.low, close: c.close }));
    if (tf === '24h') { const cut = pts[pts.length - 1].time - 24 * 3600; pts = pts.filter((p) => p.time >= cut); }
    if (pts.length >= 2) {
      // The last candle is still forming: its close is the live
      // price, so the chart's tag agrees with the header (S-N2).
      if (live != null) {
        const lastC = pts[pts.length - 1];
        lastC.close = live;
        lastC.high = Math.max(lastC.high, live);
        lastC.low = Math.min(lastC.low, live);
      }
      return { kind: 'candles', points: pts, source: 'Hourly candles · GeckoTerminal (CoinGecko onchain)' };
    }
  }
  const closes = sparkPrices(coin);
  if (closes.length >= 2) {
    const daily = coin && coin.range_resolution === 'daily';
    const step = daily ? 86_400 : 3600;
    const nowSec = Math.floor(Date.now() / 1000);
    let pts = closes.map((v, i) => ({ time: nowSec - (closes.length - 1 - i) * step, value: v }));
    if (tf === '24h' && !daily) { const cut = pts[pts.length - 1].time - 24 * 3600; pts = pts.filter((p) => p.time >= cut); }
    if (pts.length >= 2) {
      // The series' last point is the live price (Audit50 re-check
      // S-N2): the newest sparkline close can be an hour old, so the
      // chart's price tag disagreed with the header. The final
      // synthesized close is stamped "now" — the live price takes
      // its place (or is appended, if a series ever ends earlier).
      // The note names the source neutrally (S-N3): closes are the
      // normal case, not a failure.
      if (live != null) {
        const lastPt = pts[pts.length - 1];
        if (lastPt.time < nowSec) pts.push({ time: nowSec, value: live });
        else lastPt.value = live;
      }
      return {
        kind: 'line', points: pts,
        source: daily
          ? 'Daily closes · fallback feeds'
          : 'Hourly closes · CoinGecko',
      };
    }
  }
  return { kind: null, points: [], source: null };
}

/** The trader's own opens/closes on this token, as chart markers. */
function tradeMarkersFor(coin, points) {
  if (!coin || !points.length) return [];
  // The scripted sample's trades are a story told at scripted prices;
  // plotting them on the live chart pins "Buy $142.50" over a real
  // $56 line (Audit50 S2). Sample trades never plot.
  if (state.sample) return [];
  const first = points[0].time;
  const last = points[points.length - 1].time;
  const sym = String(coin.symbol || '').toLowerCase();
  const name = String(coin.name || '').toLowerCase();
  return state.log
    // Entries stamped with a coinId match by token ID alone — two
    // tokens sharing a symbol never share markers. Legacy entries
    // carry no ID and fall back to symbol AND name (Audit50 S2).
    .filter((e) => (e.coinId != null
      ? e.coinId === coin.id
      : String(e.symbol || '').toLowerCase() === sym && String(e.name || '').toLowerCase() === name))
    .map((e) => ({ e, time: Math.floor(e.ts / 1000) }))
    .filter((m) => m.time >= first && m.time <= last)
    .sort((a, b) => a.time - b.time)
    .map((m) => (m.e.type === 'open'
      ? { time: m.time, position: 'belowBar', color: '#14f195', shape: 'arrowUp', text: `Buy ${fmtPrice(m.e.price)}` }
      : { time: m.time, position: 'aboveBar', color: '#ff5d7a', shape: 'arrowDown', text: `Sell ${fmtPrice(m.e.price)}` }));
}

/** Did the scripted sample trade this token? Same matching as the
 * markers: by token ID, legacy entries by symbol AND name. Used to
 * scope the chart's sample note (Audit50 re-check S-N1): the note
 * "the sample's trades are not plotted" used to print on EVERY
 * token in sample mode, including ones the sample never touched. */
function sampleTradedCoin(coin) {
  if (!coin) return false;
  const sym = String(coin.symbol || '').toLowerCase();
  const name = String(coin.name || '').toLowerCase();
  return state.log.some((e) => (e.coinId != null
    ? e.coinId === coin.id
    : String(e.symbol || '').toLowerCase() === sym && String(e.name || '').toLowerCase() === name));
}

function destroyTokenChart() {
  if (tokenChart) { try { tokenChart.remove(); } catch { /* already gone */ } }
  tokenChart = null;
  tokenSeries = null;
}

function renderTokenChart() {
  const host = document.getElementById('token-chart');
  const note = document.getElementById('token-chart-note');
  if (!host) return;
  destroyTokenChart();
  const coin = tokenModalCoinId ? tradeCoin(tokenModalCoinId) : null;
  if (!coin) { if (note) note.textContent = ''; return; }
  const data = chartPointsFor(coin, tokenCandles, tokenTf);
  if (!data.kind) {
    if (note) note.textContent = 'No chart data for this token yet — the desk has no price history to draw. The numbers below still stand.';
    return;
  }
  if (typeof LightweightCharts === 'undefined') {
    if (note) note.textContent = 'The chart library did not load — the numbers below still stand.';
    return;
  }
  tokenChart = LightweightCharts.createChart(host, {
    width: host.clientWidth || 640,
    height: 260,
    layout: { background: { type: 'solid', color: 'transparent' }, textColor: '#9d9ab2' },
    grid: { vertLines: { color: 'rgba(157,154,178,0.12)' }, horzLines: { color: 'rgba(157,154,178,0.12)' } },
    timeScale: { timeVisible: true, secondsVisible: false },
  });
  if (data.kind === 'candles') {
    tokenSeries = tokenChart.addCandlestickSeries({
      upColor: '#14f195', downColor: '#ff5d7a', borderVisible: false,
      wickUpColor: '#14f195', wickDownColor: '#ff5d7a',
    });
  } else {
    tokenSeries = tokenChart.addLineSeries({ color: '#ff9435', lineWidth: 2 });
  }
  tokenSeries.setData(data.points);
  const markers = tradeMarkersFor(coin, data.points);
  if (markers.length) tokenSeries.setMarkers(markers);
  tokenChart.timeScale().fitContent();
  if (note) {
    note.textContent = data.source + (state.sample
      ? (sampleTradedCoin(coin) ? ' · the sample’s trades are not plotted on the live chart' : '')
      : markers.length
        ? ` · ${markers.length} of your trades plotted` : ' · your trades on this token will plot here');
  }
}

function renderTokenStats(coin) {
  const el = document.getElementById('token-stats');
  if (!el || !coin) return;
  const rows = [];
  const add = (k, v) => { if (v != null && v !== '') rows.push(`<div class="tstat"><span class="label">${k}</span><strong>${v}</strong></div>`); };
  add('Price', fmtPrice(coin.current_price));
  add('24h change', fmtPct(coin.price_change_percentage_24h));
  if (coin.high_24h != null) add('24h high', fmtPrice(coin.high_24h));
  if (coin.low_24h != null) add('24h low', fmtPrice(coin.low_24h));
  add('24h volume', fmtBig(coin.total_volume));
  add('Market cap', fmtBig(coin.market_cap));
  if (coin.fully_diluted_valuation != null) add('Fully diluted value', fmtBig(coin.fully_diluted_valuation));
  add('Liquidity (DexScreener)', fmtBig(coin.liquidity_usd));
  if (tokenPool) {
    add('Pool reserve', fmtBig(tokenPool.reserveUsd));
    add('Pool 24h volume', fmtBig(tokenPool.volume24hUsd));
    if (tokenPool.buys24h != null && tokenPool.sells24h != null) {
      add('Pool buys / sells (24h)', `${Number(tokenPool.buys24h).toLocaleString('en-US')} / ${Number(tokenPool.sells24h).toLocaleString('en-US')}`);
    }
  }
  el.innerHTML = rows.join('');
}

function renderTokenDiligence(coin) {
  const el = document.getElementById('token-diligence');
  if (!el || !coin) return;
  const r = riskById[coin.id];
  if (!r) {
    el.innerHTML = '<h4>Due diligence</h4><p class="muted small">No RugCheck read for this token yet — absence of data, shown as absence.</p>';
    return;
  }
  const lines = [];
  if (r.band) lines.push(`<p><strong>RugCheck: ${esc(r.band)}</strong>${r.scoreNormalised != null ? ` · risk score ${r.scoreNormalised}/100 (higher = riskier)` : ''}</p>`);
  if (r.lpLockedPct != null) lines.push(`<p>Liquidity locked: <strong>${lpLockPctText(r.lpLockedPct)}%</strong> of the pool (RugCheck).</p>`);
  if (r.mintAuthority != null) lines.push(r.mintAuthority
    ? '<p>⚠ The creator can still mint new supply — your share can be diluted at any time.</p>'
    : '<p>Mint authority renounced — the creator cannot print more supply.</p>');
  if (r.freezeAuthority != null) lines.push(r.freezeAuthority
    ? '<p>⚠ The creator can still freeze wallets — holders can be blocked from selling.</p>'
    : '<p>Freeze authority renounced — the creator cannot freeze wallets.</p>');
  if (Array.isArray(r.risks) && r.risks.length) {
    lines.push(`<p class="muted small">Named risks: ${r.risks.slice(0, 6).map((x) => esc(x.name)).join(' · ')}</p>`);
  }
  // Insider networks: the server words these facts (linked wallets,
  // detection only — no still-held share, Audit50 B1 — and the
  // airdrop caveat) — the panel only places them. They are
  // trade/transfer networks, never "bundlers".
  if (r.insiders && Array.isArray(r.insiders.warningParts) && r.insiders.warningParts.length) {
    lines.push(`<p>Insider networks: ${esc(r.insiders.warningParts.join('; '))}.</p>`);
  }
  const h = r.holders;
  if (h) {
    const bits = [];
    if (h.totalHolders != null) bits.push(`${Number(h.totalHolders).toLocaleString('en-US')} holders`);
    if (h.top1Pct != null) bits.push(`top wallet holds ${Number(h.top1Pct).toFixed(1)}%`);
    if (h.top10Pct != null) bits.push(`top 10 hold ${Number(h.top10Pct).toFixed(1)}%`);
    if (bits.length) lines.push(`<p>Holders: ${bits.join(' · ')} (RugCheck).</p>`);
    if (h.insiderHolders > 0) lines.push(`<p>${h.insiderHolders} of the top holders are flagged as insiders by RugCheck.</p>`);
    if (h.creator) {
      lines.push(`<p class="muted small">Creator wallet: ${esc(shortWallet(h.creator))}${h.creatorTokenCount != null ? ` · ${h.creatorTokenCount} token${h.creatorTokenCount === 1 ? '' : 's'} by this creator tracked by RugCheck` : ''}</p>`);
    }
  }
  el.innerHTML = '<h4>Due diligence</h4>' + (lines.length ? lines.join('') : '<p class="muted small">RugCheck has a read on this token but no facts to show.</p>');
}

function renderTokenPanel() {
  const coin = tokenModalCoinId ? tradeCoin(tokenModalCoinId) : null;
  if (!coin) return;
  const title = document.getElementById('token-title');
  if (title) title.textContent = `${coin.name} (${(coin.symbol || '').toUpperCase()})`;
  const priceLine = document.getElementById('token-price-line');
  if (priceLine) priceLine.textContent = `${fmtPrice(coin.current_price)} · ${fmtPct(coin.price_change_percentage_24h)} in 24h`;
  renderTokenStats(coin);
  renderTokenDiligence(coin);
  renderTmAlerts(coin);
  renderTokenChart();
}

async function openTokenModal(coinId) {
  const coin = tradeCoin(coinId);
  if (!coin) return;
  tokenModalCoinId = coinId;
  tokenCandles = null;
  tokenPool = null;
  const m = document.getElementById('token-modal');
  if (m) m.classList.remove('hidden');
  renderTokenPanel();
  ensureRiskFor(coinId); // the single-token risk ask — insiders + holders ride it
  const seq = ++tokenChartSeq;
  try {
    const res = await fetchWithTimeout(`/api/candles?id=${encodeURIComponent(coinId)}`);
    if (!res.ok) return;
    const j = await res.json();
    if (seq !== tokenChartSeq || tokenModalCoinId !== coinId) return; // a newer view owns the panel
    tokenCandles = Array.isArray(j.candles) ? j.candles : null;
    tokenPool = j.pool || null;
    renderTokenPanel();
  } catch { /* the panel already renders from what the desk holds */ }
}

function closeTokenModal() {
  tokenChartSeq += 1;
  tokenModalCoinId = null;
  destroyTokenChart();
  const m = document.getElementById('token-modal');
  if (m) m.classList.add('hidden');
}

const tokenModalEl = document.getElementById('token-modal');
if (tokenModalEl) {
  tokenModalEl.addEventListener('click', (e) => { if (e.target === tokenModalEl) closeTokenModal(); });
}
const tokenCloseBtn = document.getElementById('token-close');
if (tokenCloseBtn) tokenCloseBtn.addEventListener('click', closeTokenModal);
const tokenBuyBtn = document.getElementById('token-buy');
if (tokenBuyBtn) {
  tokenBuyBtn.addEventListener('click', () => {
    const id = tokenModalCoinId;
    closeTokenModal();
    if (id) openTradeModal(id);
  });
}
const tmAlertSetBtn = document.getElementById('tm-alert-set');
if (tmAlertSetBtn) {
  tmAlertSetBtn.addEventListener('click', () => {
    const coin = markets.find((c) => c.id === tokenModalCoinId);
    const input = document.getElementById('tm-alert-price');
    const box = document.getElementById('tm-alerts');
    if (!coin || !input) return;
    const target = Number(String(input.value).replace(/[$,]/g, '').trim());
    if (!(target > 0) || !Number.isFinite(target)) {
      if (box) box.innerHTML = '<p class="small neg">Enter a price above zero — e.g. 2.50.</p>';
      return;
    }
    setPriceAlert(coin, target);
    input.value = '';
    renderTmAlerts(coin);
  });
}
for (const [btnId, tf] of [['tf-24h', '24h'], ['tf-7d', '7d']]) {
  const b = document.getElementById(btnId);
  if (!b) continue;
  b.addEventListener('click', () => {
    tokenTf = tf;
    document.getElementById('tf-24h').classList.toggle('chip-on', tf === '24h');
    document.getElementById('tf-7d').classList.toggle('chip-on', tf === '7d');
    renderTokenChart();
  });
}
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && tokenModalCoinId) closeTokenModal();
});

// ---------------- market mood (Fear & Greed) ----------------
// The Market Mood section's meter: the Fear & Greed Index as a
// gauge with a needle, not a footnote in the desk. Unavailable is
// a state the meter shows — needle hidden, no invented number —
// a mood the desk can't read is stated, never guessed.
const MOOD_ZONE_COLORS = ['#cf2233', '#ff7a00', '#a79c5f', '#63d68b', '#14f195'];
function moodZoneIndex(value) {
  return Math.max(0, Math.min(4, Math.floor(value / 20)));
}
async function loadMood() {
  const valueEl = document.getElementById('mood-value');
  if (!valueEl) return;
  const labelEl = document.getElementById('mood-label');
  const needleEl = document.getElementById('mood-needle');
  const sourceEl = document.getElementById('mood-source');
  const showUnavailable = () => {
    valueEl.textContent = '—';
    valueEl.style.color = '';
    if (labelEl) labelEl.textContent = 'Market mood unavailable right now';
    if (needleEl) needleEl.classList.add('hidden');
    if (sourceEl) sourceEl.textContent = 'Fear & Greed Index — Alternative.me · could not be read right now';
  };
  try {
    const res = await fetchWithTimeout('/api/mood');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const j = await res.json();
    if (!j || j.value == null) { showUnavailable(); return; }
    const v = Math.max(0, Math.min(100, Math.round(j.value)));
    valueEl.textContent = String(v);
    valueEl.style.color = MOOD_ZONE_COLORS[moodZoneIndex(v)];
    if (labelEl) labelEl.textContent = j.label || '';
    if (needleEl) {
      needleEl.classList.remove('hidden');
      needleEl.style.left = `${v}%`;
    }
    if (sourceEl) sourceEl.textContent = `Fear & Greed Index — Alternative.me${j.date ? ` · ${j.date}` : ''}`;
  } catch {
    showUnavailable();
  }
}

// ---------------- What's Cooking panel ----------------
// Trending narratives from /api/cooking, each with a freshness label.
// Descriptive only: the panel reports what people are searching for,
// never what anyone should buy.
const FRESH_CLASS = {
  'Just smelling it': 'fresh-smell',
  'On the grill': 'fresh-grill',
  "Everybody's already eating": 'fresh-eaten',
};
let cookingLoading = false;
let cookingLoaded = false; // a list has been served at least once
// Coin ids from the most recent cooking payload's COIN specials (category
// specials never count). Feeds the herd-check flag: the panel that shows
// you the crowd also notices when you buy straight off it. Empty whenever
// the kitchen is quiet or has not spoken yet.
let trendingCoinIds = new Set();
// Rank of each trending coin (1 = most searched), for the herd flag's
// evidence line. Built from the same payload, in payload order.
let trendingRank = new Map();

function renderCooking(payload) {
  const list = document.getElementById('cooking-list');
  const specials = (payload && payload.specials) || [];
  if (!specials.length) {
    list.innerHTML = '<p class="muted">The kitchen\'s quiet right now — nothing new is trending. Check back later.</p>';
    return;
  }
  // The board as numbered specials: dish name as the headline, the
  // plain-language sentence under it, the freshness chip, and the
  // coin's evidence line (its rank among the searched coins and its
  // 24h move) beneath — descriptive record only, never a tip.
  list.innerHTML = specials.map((s, i) => {
    const evidence = [];
    if (s.kind === 'coin' && s.coinId && trendingRank.get(s.coinId)) {
      evidence.push(`#${trendingRank.get(s.coinId)} on the most-searched list`);
    }
    if (s.change24hPct != null && Number.isFinite(Number(s.change24hPct))) {
      evidence.push(`24h ${fmtPct(Number(s.change24hPct))}`);
    }
    // The numbers behind the narrative (audit §2 #11): the trending
    // payload carried the coin's price, market cap and 24h volume
    // all along — only the 24h % used to be read.
    if (s.kind === 'coin' && s.price != null && Number.isFinite(Number(s.price))) {
      evidence.push(`price ${fmtPrice(Number(s.price))}`);
    }
    if (s.kind === 'coin' && s.marketCap) evidence.push(`mcap ${esc(s.marketCap)}`);
    if (s.kind === 'coin' && s.totalVolume) evidence.push(`vol ${esc(s.totalVolume)}`);
    return `
    <div class="special">
      <p class="special-no">Special Nº ${i + 1}</p>
      <div class="head">
        <strong class="special-name">${esc(s.name)}</strong>
        <span class="fresh ${FRESH_CLASS[s.freshness] || ''}">${esc(s.freshness)}</span>
      </div>
      <p>${esc(s.sentence)}</p>
      ${evidence.length ? `<p class="special-evidence">${evidence.join(' · ')}</p>` : ''}
    </div>`;
  }).join('');
}

async function loadCooking() {
  if (cookingLoading) return;
  cookingLoading = true;
  const src = document.getElementById('cooking-source');
  try {
    const res = await fetchWithTimeout('/api/cooking');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const payload = await res.json();
    cookingLoaded = true;
    const coinSpecials = (payload.specials || [])
      .filter((s) => s && s.kind === 'coin' && s.coinId);
    trendingCoinIds = new Set(coinSpecials.map((s) => s.coinId));
    trendingRank = new Map(coinSpecials.map((s, i) => [s.coinId, i + 1]));
    renderCooking(payload);
    src.textContent = payload.quiet
      ? 'Nothing new is trending right now.'
      : payload.stale
        // Trending has no fallback feed — a stale board is labelled
        // STALE with the time of the last good reading, never passed
        // off as current.
        ? `${payload.source || 'CoinGecko trending'} · STALE — showing the last good reading from ${new Date(payload.fetchedAt).toLocaleTimeString()}`
        : `${payload.source || 'CoinGecko trending'} · updated ${new Date(payload.fetchedAt).toLocaleTimeString()}` +
          (payload.cached ? ' · cached' : '');
  } catch {
    src.textContent = 'The kitchen could not be reached — try again in a bit.';
    // A failed or timed-out refresh keeps the list already on screen;
    // only a first-ever failure shows the quiet message.
    if (!cookingLoaded) {
      document.getElementById('cooking-list').innerHTML =
        '<p class="muted">The kitchen\'s quiet right now — nothing new is trending. Check back later.</p>';
    }
  } finally {
    cookingLoading = false;
  }
}

// ---------------- rendering ----------------
// Screener search: a client-side filter over the already-loaded markets
// array (no extra fetches). Filtering affects ONLY the rendered table —
// `markets` itself is never narrowed, so open positions keep repricing
// against the full universe, including tokens currently filtered out.
function searchQuery() {
  const el = document.getElementById('token-search');
  return el ? el.value.trim().toLowerCase() : '';
}

// Screener ordering: market cap (the loaded order) by default; the
// gainers/losers views re-sort the same loaded 100 by 24h move, which
// is where the long tail inside the list actually shows up.
let screenerSort = 'cap'; // 'cap' | 'gainers' | 'losers'
function solanaOnlyChecked() {
  const t = document.getElementById('solana-toggle');
  return Boolean(t && t.checked);
}
// Watchlist (gap audit Tier 0, block 5): the trader's own starred
// tokens, kept in the account state. The helpers tolerate a damaged
// or older save where the fields are missing or the wrong shape.
const watchlistIds = () => (Array.isArray(state.watchlist) ? state.watchlist : []);
const pendingAlerts = () => (Array.isArray(state.priceAlerts) ? state.priceAlerts : []);
function watchOnlyChecked() {
  const t = document.getElementById('watch-toggle');
  return Boolean(t && t.checked);
}
function toggleWatch(coinId) {
  const list = watchlistIds();
  state.watchlist = list.includes(coinId)
    ? list.filter((id) => id !== coinId)
    : [...list, coinId];
  save('watch');
  renderScreener();
}
function visibleMarkets() {
  const q = searchQuery();
  let list = q
    ? markets.filter((c) =>
      (c.name || '').toLowerCase().includes(q) ||
      (c.symbol || '').toLowerCase().includes(q))
    : [...markets];
  // The Solana-ecosystem view is a filter over the loaded list, not a
  // second list: membership is the marker the server stamps on each
  // row (the desk's tracked Solana set — the CoinGecko payload itself
  // carries no ecosystem field). Unmarked rows are not Solana rows.
  if (solanaOnlyChecked()) list = list.filter((c) => c.solana_ecosystem === true);
  if (watchOnlyChecked()) list = list.filter((c) => watchlistIds().includes(c.id));
  if (screenerSort === 'gainers') list.sort((a, b) => (b.price_change_percentage_24h ?? -Infinity) - (a.price_change_percentage_24h ?? -Infinity));
  else if (screenerSort === 'losers') list.sort((a, b) => (a.price_change_percentage_24h ?? Infinity) - (b.price_change_percentage_24h ?? Infinity));
  return list;
}

function renderSearchCount(visibleCount) {
  const el = document.getElementById('search-count');
  if (!el) return;
  // The count speaks whenever the table is a filtered view of the
  // loaded list — a search, the Solana filter, or both — and always
  // counts the rows the current filters actually leave.
  el.textContent = markets.length && (searchQuery() || solanaOnlyChecked() || watchOnlyChecked())
    ? `${visibleCount} of ${markets.length} tokens`
    : '';
}

// 7-day sparkline: a tiny inline SVG polyline from CoinGecko's
// sparkline_in_7d.price, downsampled to at most ~40 points. Green when the
// week ends at or above where it started, red when below (the app's pos/neg
// palette). Missing or degenerate data renders a muted dash — never a crash.
function sparklineSvg(coin) {
  const raw = coin && coin.sparkline_in_7d && Array.isArray(coin.sparkline_in_7d.price)
    ? coin.sparkline_in_7d.price.filter((n) => typeof n === 'number' && isFinite(n))
    : [];
  if (raw.length < 2) return '<span class="muted">—</span>';
  const MAX_POINTS = 40, W = 64, H = 20, PAD = 2;
  const step = Math.ceil(raw.length / MAX_POINTS);
  const pts = [];
  for (let i = 0; i < raw.length; i += step) pts.push(raw[i]);
  if (pts[pts.length - 1] !== raw[raw.length - 1]) pts.push(raw[raw.length - 1]);
  const min = Math.min(...pts);
  const max = Math.max(...pts);
  const span = max - min;
  const coords = pts.map((p, i) => {
    const x = (i / (pts.length - 1)) * (W - 1);
    const y = span === 0 ? H / 2 : PAD + (1 - (p - min) / span) * (H - 2 * PAD);
    return `${Math.round(x * 10) / 10},${Math.round(y * 10) / 10}`;
  }).join(' ');
  const up = raw[raw.length - 1] >= raw[0];
  return `<svg class="spark" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" aria-hidden="true"><polyline points="${coords}" fill="none" stroke="${up ? '#14f195' : '#ff5d7a'}" stroke-width="1.5"/></svg>`;
}

// Screener paging: the universe is the top 100, but only SCREENER_PAGE
// rows render at a time so the rest of the page stays a short scroll
// away. "Show more" widens the window by one page. Searching bypasses
// paging entirely — every match renders, as before.
const SCREENER_PAGE = 25;
let screenerShown = SCREENER_PAGE;

function showMoreScreener() {
  screenerShown += SCREENER_PAGE;
  renderScreener();
}

function renderScreenerMore(totalVisible) {
  const btn = document.getElementById('screener-more');
  if (!btn) return;
  const remaining = totalVisible - screenerShown;
  if (!searchQuery() && remaining > 0) {
    btn.textContent = `Show more tokens (${remaining} of ${totalVisible} remaining)`;
    btn.classList.remove('hidden');
  } else {
    btn.classList.add('hidden');
  }
}

function renderScreener() {
  const body = document.getElementById('screener-body');
  // Rendering data with no load in flight retires the loading text:
  // the source line falls back to the last terminal line a completed
  // load produced, so a rendered table can never sit under a stuck
  // "Loading market data…" (walk catch, 2026-12-12).
  if (!marketsLoading && marketsSourceLine) {
    const src = document.getElementById('data-source');
    if (src && src.textContent !== marketsSourceLine) src.textContent = marketsSourceLine;
  }
  const visible = visibleMarkets();
  renderSearchCount(visible.length);
  // Sample honesty (Audit50 re-check S-N1): stars set in the
  // scripted sample are dropped when it exits, like its alerts —
  // the note lives here, where the stars are.
  const watchNote = document.getElementById('watch-note');
  if (watchNote) {
    watchNote.textContent = state.sample
      ? 'You are looking at the sample desk: watchlist stars live on your own desk, not the sample — anything starred here is dropped when you leave the sample.'
      : '';
    watchNote.classList.toggle('hidden', !state.sample);
  }
  if (!markets.length) {
    body.innerHTML = marketsError
      ? '<tr><td colspan="10" class="muted">Market data failed to load. Check your connection and hit <strong>Refresh prices</strong> above.</td></tr>'
      : '<tr><td colspan="10" class="muted">No tokens returned for this filter right now. Try the other view or Refresh prices.</td></tr>';
    renderScreenerMore(0);
    return;
  }
  if (!visible.length) {
    body.innerHTML = searchQuery()
      ? '<tr><td colspan="10" class="muted">No tokens match your search. Clear the search to see the full list.</td></tr>'
      : watchOnlyChecked()
        ? '<tr><td colspan="10" class="muted">You are not watching any tokens yet. Star a token (☆ on its row) and it will live here.</td></tr>'
        : '<tr><td colspan="10" class="muted">No Solana-ecosystem tokens in the loaded list right now. Untick the filter to see the full list.</td></tr>';
    renderScreenerMore(0);
    return;
  }
  const shown = searchQuery() ? visible : visible.slice(0, screenerShown);
  body.innerHTML = shown.map((c, i) => `
    <tr>
      <td>${screenerSort === 'cap' ? (c.market_cap_rank ?? '—') : i + 1}</td>
      <td><button type="button" class="watch-btn" data-watch="${esc(c.id)}" aria-pressed="${watchlistIds().includes(c.id)}" title="${watchlistIds().includes(c.id) ? 'Stop watching this token' : 'Watch this token'}">${watchlistIds().includes(c.id) ? '★' : '☆'}</button><button type="button" class="token-link" data-token="${esc(c.id)}" title="Open the token view — chart, stats, due diligence"><strong>${esc(c.name)}</strong></button> <span class="muted">${esc((c.symbol || '').toUpperCase())}</span></td>
      <td>${fmtPrice(c.current_price)}</td>
      <td class="${(c.price_change_percentage_24h ?? 0) >= 0 ? 'pos' : 'neg'}">${fmtPct(c.price_change_percentage_24h)}</td>
      <td>${fmtBig(c.total_volume)}</td>
      <td>${fmtBig(c.market_cap)}</td>
      <td>${fmtBig(c.liquidity_usd)}</td>
      <td>${riskBadge(c)}</td>
      <td>${sparklineSvg(c)}</td>
      <td>${isStablecoin(c)
        ? '<span class="muted small stable-note">Stablecoin — pegged to $1, nothing to trade</span>'
        : `<button class="btn btn-small" data-trade="${esc(c.id)}" ${marketsStubbed ? 'disabled title="Stub data — trading disabled"' : ''}>Paper buy</button>`}</td>
    </tr>`).join('');
  body.querySelectorAll('[data-trade]').forEach((btn) =>
    btn.addEventListener('click', () => openTradeModal(btn.dataset.trade)));
  body.querySelectorAll('[data-token]').forEach((btn) =>
    btn.addEventListener('click', () => openTokenModal(btn.dataset.token)));
  body.querySelectorAll('[data-watch]').forEach((btn) =>
    btn.addEventListener('click', () => toggleWatch(btn.dataset.watch)));
  renderScreenerMore(visible.length);
}

// Stablecoins sit at the top of the market-cap table but there is
// nothing to trade — the price is the peg. They get a label, not a
// buy button (audit catch, 2026-12-03).
const STABLECOIN_IDS = new Set(['tether', 'usd-coin', 'dai', 'binance-usd', 'true-usd', 'first-digital-usd', 'paypal-usd', 'ethena-usde', 'sky-dollar', 'usds', 'frax', 'liquity-usd', 'usdd', 'gho', 'crvusd',
  // Round 3 additions (audit, 2026-12-03): the newer dollar tokens
  // that were still buyable, incl. the Solana-ecosystem list's.
  'ripple-usd', 'global-dollar', 'usd1-wlfi', 'falcon-finance', 'united-stables',
  'blackrock-usd-institutional-digital-liquidity-fund', 'bfusd', 'open-usd', 'usdgo',
  'usual-usd', 'sofiusd', 'usdtb', 'usx', 'ausd', 'frax-usd', 'usd-infra', 'usdt0',
  'openusdt', 'aquabank-btether', 'evausdt',
  'hastra-wrapped-ylds', 'cash-4', // WYLDS + CASH by id (round 4 spec — ids preferred over symbols)
  // Dollar tokens still offered a Paper buy in search (full-product audit).
  'blackrock-daily-reinvestment-stablecoin-reserve-vehicle',
  'bucket-protocol-buck-stablecoin', 'stable-coin-2', 'stable-mint-usd',
  'yusd-stablecoin', 'usd-coinvertible', 'evausdc',
  // Dollar tokens still offered a Paper buy in the full-product rerun.
  // Ids only — do not add symbols, and do not block by price.
  'gemini-dollar', 'gusd', 'paxos-standard', 'fidelity-digital-dollar',
  'saturn-dollar', 'ondo-u-s-dollar-token', 'celo-dollar',
  'openeden-open-dollar', 'rome-stablecoin',
  // Dollar tokens still offered a Paper buy after that fix. Ids only.
  'cygnus-finance-global-usd', 'good-game-us-dollar', 'rif-us-dollar', 'mgusd']);
// Id-only, per Eric's rule (Audit45 S10): the old symbol fallback
// labelled any coin whose ticker matched a stablecoin's — FRAX the
// governance token, DAI on PulseChain — as "pegged to $1, nothing to
// trade". Symbols are not identities; only the curated id set counts.
const isStablecoin = (c) => STABLECOIN_IDS.has(c.id);

// A position is marked from the price book: the live list price when
// its coin is on screen, otherwise the book's last fetched price for
// that coin (flagged stale when it didn't come from the current
// list), otherwise the position's persisted last price — and as
// missing only when no price was ever seen. It is never silently
// marked at entry: that made positions look flat and let sells fill
// at a made-up price. Now, unrealized P&L and equity all read this
// one function, so the three can never disagree.
function positionValue(p) {
  // While the scripted sample is on the desk, its positions mark at
  // the sample's own final prices: the fiction is self-consistent
  // (BTC entered at $99,800, marked at $100,450), while live prices
  // (BTC wherever it actually trades today) painted absurd −50…−90%
  // rows and a nonsense equity on first paint (Audit45 S5). Real
  // desks never take this branch.
  if (state.sample) {
    const sp = SAMPLE_FINAL_PRICES[p.coinId] != null ? SAMPLE_FINAL_PRICES[p.coinId]
      : (p.lastPrice != null ? p.lastPrice : null);
    if (sp == null) return { now: null, stale: false, missing: true, pnl: 0, pnlPct: 0 };
    return {
      now: sp,
      stale: true,
      missing: false,
      pnl: (sp - p.entryPrice) * p.qty,
      pnlPct: p.entryPrice ? ((sp - p.entryPrice) / p.entryPrice) * 100 : 0,
    };
  }
  const { price, inList, fresh } = priceOf(p.coinId);
  const now = price != null ? price : (p.lastPrice != null ? p.lastPrice : null);
  if (now == null) return { now: null, stale: false, missing: true, pnl: 0, pnlPct: 0 };
  return {
    now,
    stale: !inList || !fresh,
    missing: false,
    pnl: (now - p.entryPrice) * p.qty,
    pnlPct: p.entryPrice ? ((now - p.entryPrice) / p.entryPrice) * 100 : 0,
  };
}

// Can this position be sold right now, and if not, why not? A sale
// needs a FRESH price: the coin in the current list, or a book price
// fetched within the freshness window (the by-id refresh keeps held
// coins fresh across views). Placeholder data pauses everything.
function sellAvailability(p) {
  if (marketsStubbed) return { ok: false, reason: marketsArePlaceholders
    ? 'Prices are placeholders right now (the live feed is unreachable) — sells are paused so a fill can never fake your P&L. Hit Refresh prices and try again.'
    : 'The live feed returned placeholder prices, so sells are paused. The prices shown are the last good ones. Hit Refresh prices and try again.' };
  const { fresh } = priceOf(p.coinId);
  if (fresh) return { ok: true, reason: '' };
  return { ok: false, reason: `No fresh price for ${p.name} right now — the last known price is stale, so sells are paused until a live price lands.` };
}

function renderAccount() {
  const cashOk = !saveStatus.unreadable && typeof state.cash === 'number' && Number.isFinite(state.cash);
  const openValue = accountEquity() - state.cash;
  document.getElementById('stat-cash').textContent = cashText();
  document.getElementById('stat-equity').textContent = cashOk ? fmtUsd(state.cash + openValue) : cashText();
  const r = document.getElementById('stat-realized');
  r.textContent = saveStatus.unreadable ? 'Saved account cannot be read.' : fmtUsd(state.realized);
  r.className = state.realized > 0 ? 'pos' : state.realized < 0 ? 'neg' : 'muted';
  document.getElementById('stat-flags').textContent =
    state.log.reduce((n, e) => n + (e.flags ? e.flags.length : 0), 0);
  const statNote = document.getElementById('stat-note');
  if (statNote) {
    const unpriced = state.positions.filter((p) => positionValue(p).missing).length;
    const parts = [];
    if (unpriced) parts.push(`Equity includes ${unpriced} position${unpriced === 1 ? '' : 's'} at cost — price unknown.`);
    if (saveStatus.damaged) parts.push(damagedSaveNote());
    statNote.textContent = parts.join(' ');
  }
}

// One sentence about a damaged save, for the account bar.
function damagedSaveNote() {
  if (saveStatus.unreadable) return 'The saved paper account in this browser cannot be read. It is left exactly as saved, and buys and sells are paused. Reset paper account starts a fresh $10,000 account.';
  const bits = [];
  if (saveStatus.cashUnreadable) bits.push('the saved cash cannot be read');
  if (saveStatus.shapeBroken) bits.push('the saved positions or decision log is not a list');
  const np = saveStatus.heldPositions.length;
  const nl = saveStatus.heldLog.length;
  if (np) bits.push(`${np} saved position${np === 1 ? '' : 's'} cannot be read (not shown, not counted in equity)`);
  if (nl) bits.push(`${nl} saved log entr${nl === 1 ? 'y' : 'ies'} cannot be read (not shown, not counted in the habit report)`);
  const paused = saveTradeBlockReason() ? ' Buys and sells are paused.' : '';
  return `This saved account was edited or damaged: ${bits.join('; ')}. The saved text is kept as it is.${paused}`;
}

function renderPositions() {
  const body = document.getElementById('positions-body');
  if (!state.positions.length) {
    body.innerHTML = '<tr><td colspan="6" class="muted">No open positions. Pick a token above and paper-trade it.</td></tr>';
    return;
  }
  body.innerHTML = state.positions.map((p) => {
    const { now, pnl, pnlPct, stale, missing } = positionValue(p);
    const pnlClass = missing ? 'muted' : pnl > 0 ? 'pos' : pnl < 0 ? 'neg' : 'muted';
    const avail = sellAvailability(p);
    return `<tr>
      <td><button type="button" class="token-link" data-token="${esc(p.coinId)}" title="Open the token view — chart, stats, due diligence"><strong>${esc(p.name)}</strong></button> <span class="muted">${esc(p.symbol.toUpperCase())}</span></td>
      <td>${p.qty.toLocaleString('en-US', { maximumFractionDigits: 6 })} (${fmtUsd(p.qty * (now != null ? now : p.entryPrice), 2)}${missing ? ' at cost — no price seen yet' : ''})${(p.exitTarget != null || p.exitStop != null || p.exitTrail != null)
        ? `<br><span class="muted small">Plan: ${esc(exitPlanText(p.exitTarget ?? null, p.exitStop ?? null, p.exitTrail ?? null))} — executes on a fresh price</span>` : ''}</td>
      <td>${fmtPrice(p.entryPrice)}</td>
      <td>${missing ? '—' : fmtPrice(now)}${stale ? ' <span class="muted small">(last known)</span>' : ''}</td>
      <td class="${pnlClass}">${missing ? '—' : `${fmtUsd(pnl)} (${fmtPct(pnlPct)})`}</td>
      <td>${avail.ok
        ? `<button class="btn btn-small" data-close="${p.id}">Sell</button>`
        : `<button class="btn btn-small" data-close="${p.id}" disabled title="${esc(avail.reason)}">Sell — no live price</button>`}</td>
    </tr>`;
  }).join('');
  const note = document.getElementById('positions-note');
  if (note) {
    // The note matches the rows exactly: a priced position is "last
    // known," an unpriced one is "no price seen yet" — never both
    // stories at once (audit round 3).
    const staleList = state.positions
      .map((p) => ({ v: positionValue(p), po: priceOf(p.coinId) }))
      .filter((x) => x.v.stale);
    const missingN = state.positions.filter((p) => positionValue(p).missing).length;
    // Two different stale stories (audit round 5): off-list but the
    // book price is still fresh (sells stay open) vs a price too old
    // to sell on, in the list or not (sells paused). One sentence for
    // both was wrong twice when an on-screen list aged out.
    const freshOffList = staleList.filter((x) => !x.po.inList && x.po.fresh).length;
    const tooOld = staleList.filter((x) => !x.po.fresh).length;
    const parts = [];
    if (freshOffList) parts.push(`${freshOffList} position${freshOffList === 1 ? '' : 's'} not in the list on screen — showing the last known price; sells stay open while that price is fresh.`);
    if (tooOld) parts.push(`${tooOld} position${tooOld === 1 ? '' : 's'} showing the last known price — too old to sell on; sells are paused until a live price lands.`);
    if (missingN) parts.push(`${missingN} position${missingN === 1 ? '' : 's'} with no price seen yet — counted in equity at cost until a price lands.`);
    note.textContent = parts.join(' ');
  }
  body.querySelectorAll('[data-close]').forEach((btn) =>
    btn.addEventListener('click', () => closePosition(btn.dataset.close)));
  body.querySelectorAll('[data-token]').forEach((btn) =>
    btn.addEventListener('click', () => openTokenModal(btn.dataset.token)));
}

// ---------------- decision-log export ----------------
// Pure builders (kept separate from the download trigger so they can be tested).
function logToJson() {
  // The full account, not just the log: open positions ride along so
  // the export can rebuild the account it came from (audit catch,
  // 2026-12-03: positions were left out).
  return JSON.stringify({
    exportedAt: new Date().toISOString(),
    account: { startCash: START_CASH, cash: state.cash, realizedPnl: state.realized },
    openPositions: state.positions,
    entries: state.log,
  }, null, 2);
}
function csvCell(v) {
  let s = String(v ?? '');
  // Spreadsheet safety: a cell starting with =, +, -, @, a tab, or a
  // carriage return can run as a formula when the export is opened in
  // a spreadsheet. Prefix it with a single quote — unless the cell is
  // a plain number (a real -12.5 stays a number).
  if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(s)) s = "'" + s;
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
function logToCsv() {
  const head = ['timestamp', 'type', 'symbol', 'name', 'size_usd', 'price', 'pnl_usd', 'sell_pct', 'hold_seconds', 'plan_verdict', 'solana_slot_reading', 'wallet', 'reason', 'exit_plan', 'target_pct', 'stop_pct', 'flags'];
  const rows = state.log.map((e) => [
    new Date(e.ts).toISOString(), e.type, e.symbol, e.name,
    e.sizeUsd, e.price, e.type === 'close' ? e.pnl : '',
    e.type === 'close' ? (e.sellPct ?? 100) : '',
    e.type === 'close' && typeof e.holdMs === 'number' ? Math.round(e.holdMs / 1000) : '',
    e.type === 'close' ? (e.planVerdict || '') : '',
    e.slot ?? '', e.wallet || '',
    e.reason, e.exitPlan,
    e.exitTarget != null ? Number((e.exitTarget * 100).toFixed(4)) : '',
    e.exitStop != null ? Number((e.exitStop * 100).toFixed(4)) : '',
    (e.flags || []).join(' | '),
  ].map(csvCell).join(','));
  return [head.join(','), ...rows].join('\n') + '\n';
}

function downloadFile(filename, text, mime) {
  const url = URL.createObjectURL(new Blob([text], { type: mime }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function exportStamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

// Trade mix: open entries bucketed by their (optional) reason. A typed
// reason that exactly matches a chip label counts as that chip; any other
// typed text is "written"; no reason at all is "unlabelled". Returns the
// rendered line, or '' when there are no opens. Shared by the log section
// and the Habit Report.
function tradeMixText() {
  const opens = state.log.filter((e) => e.type === 'open');
  if (!opens.length) return '';
  const counts = { plan: 0, news: 0, gut: 0, trying: 0, written: 0, unlabelled: 0 };
  for (const e of opens) {
    const r = (e.reason || '').trim();
    if (r === 'Following my plan') counts.plan++;
    else if (r === 'News') counts.news++;
    else if (r === 'Gut feeling') counts.gut++;
    else if (r === 'Just trying it') counts.trying++;
    else if (r === '') counts.unlabelled++;
    else counts.written++;
  }
  const parts = [];
  if (counts.plan) parts.push(`${counts.plan} plan`);
  if (counts.news) parts.push(`${counts.news} news`);
  if (counts.gut) parts.push(`${counts.gut} gut feeling`);
  if (counts.trying) parts.push(`${counts.trying} trying it`);
  if (counts.written) parts.push(`${counts.written} written`);
  if (counts.unlabelled) parts.push(`${counts.unlabelled} unlabelled`);
  return parts.length ? `Trade mix: ${parts.join(' · ')}` : '';
}

function renderLogMix() {
  const el = document.getElementById('log-mix');
  if (!el) return;
  el.textContent = tradeMixText();
}

function fmtHold(ms) {
  const mins = Math.round(ms / 60000);
  if (mins < 60) return `${mins} min`;
  return `${Math.round((ms / 3600000) * 10) / 10} h`;
}

// Behavior pattern (aggregate, not a per-trade flag): the disposition
// effect — cutting winners much faster than losers are let run. Needs a
// fair sample of both before it says anything. Returns the sentence, or
// null when the pattern does not apply. Shared by the log section and the
// Habit Report.
function dispositionPattern(entries = state.log) {
  const closes = entries.filter((e) => e.type === 'close' && typeof e.holdMs === 'number');
  const wins = closes.filter((e) => e.pnl > 0);
  const losses = closes.filter((e) => e.pnl < 0);
  if (wins.length >= 2 && losses.length >= 2) {
    const avgWin = wins.reduce((s, e) => s + e.holdMs, 0) / wins.length;
    const avgLoss = losses.reduce((s, e) => s + e.holdMs, 0) / losses.length;
    if (avgWin > 0 && avgWin < avgLoss / 2) {
      // R — how many times longer losers are held than winners — is
      // the measured value that prices the pattern (see patternPoints).
      return { avgWin, avgLoss, ratio: avgLoss / avgWin };
    }
  }
  return null;
}

function dispositionSentence(entries = state.log, scope) {
  const d = dispositionPattern(entries);
  if (!d) return null;
  return `Pattern noticed: you cut winners much faster than you let losers run — average win held ${fmtHold(d.avgWin)}, average loss held ${fmtHold(d.avgLoss)}. That's the disposition effect.${scope ? ` ${scope}` : ''}`;
}

// Behavior pattern (aggregate): the tilt window — a burst of new trades
// in the half hour right after a losing close. For each losing close,
// count the opens in (closeTs, closeTs + 30 min]; the pattern exists when
// the worst window holds at least 3. Returns {count, closeTs} or null.
const TILT_WINDOW_MS = 30 * 60 * 1000;
const TILT_MIN_OPENS = 3;
function tiltPattern(entries = state.log) {
  const opens = entries.filter((e) => e.type === 'open');
  let worst = null;
  for (const c of entries) {
    if (c.type !== 'close' || !(c.pnl < 0)) continue;
    const n = opens.filter((o) => o.ts > c.ts && o.ts <= c.ts + TILT_WINDOW_MS).length;
    if (n >= TILT_MIN_OPENS && (!worst || n > worst.count)) worst = { count: n, closeTs: c.ts };
  }
  return worst;
}

function tiltSentence(entries = state.log, scope) {
  const w = tiltPattern(entries);
  if (!w) return null;
  return `Pattern noticed: a tilt window — ${w.count} trades within 30 minutes of a losing close (${new Date(w.closeTs).toLocaleString()}). After a loss, the next half hour is where accounts leak.${scope ? ` ${scope}` : ''}`;
}

// Behavior pattern (aggregate): martingale escalation — after losing
// closes, the trader answers each new loss with a BIGGER trade. A run is
// the sequence of opens that each answer a distinct losing close (a
// second open answering the SAME loss is a parallel bet, not a re-bet;
// a winning close ends the run). The pattern fires when a run holds
// three strictly rising sizes in a row.
function martingalePattern(entries = state.log) {
  const runs = [];
  let run = [];
  let runCloseTs = null; // the losing close the current run is answering
  let lastClose = null;  // {ts, pnl} of the most recent close seen
  for (const e of entries) {
    if (e.type === 'close') {
      lastClose = { ts: e.ts, pnl: e.pnl };
      if (e.pnl >= 0) { if (run.length) runs.push(run); run = []; runCloseTs = null; }
      continue;
    }
    if (e.type !== 'open') continue;
    if (lastClose && lastClose.pnl < 0 && runCloseTs !== lastClose.ts) {
      run.push(e.sizeUsd);
      runCloseTs = lastClose.ts;
    }
  }
  if (run.length) runs.push(run);
  // The pattern is the LONGEST strictly rising ladder anywhere in the
  // entries — the whole window's ladder, not a time-clustered subset
  // (Phase 1): a ladder climbed over days is the same ladder. Its step
  // count and its total escalation (last size ÷ first size) price it.
  let best = null;
  for (const r of runs) {
    let start = 0;
    for (let i = 1; i <= r.length; i++) {
      if (i === r.length || r[i] <= r[i - 1]) {
        const seg = r.slice(start, i);
        if (seg.length >= 3 && (!best || seg.length > best.sizes.length)) {
          best = { sizes: seg, steps: seg.length, escalation: seg[seg.length - 1] / seg[0] };
        }
        start = i;
      }
    }
  }
  return best;
}

function martingaleSentence(entries = state.log, scope) {
  const m = martingalePattern(entries);
  if (!m) return null;
  return `Pattern noticed: martingale escalation — after losses, your trade size kept climbing (${m.sizes.map((s) => fmtUsd(s, 2)).join(' → ')}). Raising the bet doesn't raise the odds.${scope ? ` ${scope}` : ''}`;
}

// Behavior pattern (aggregate): the pace break — a burst of trading far
// faster than the trader's OWN usual pace. Needs enough history to know
// what "usual" is (8+ opens) and a naturally unhurried baseline (median
// gap of 30+ minutes), so a fast trader is never flagged for simply
// being themselves.
const PACE_MIN_OPENS = 8;
const PACE_WINDOW_MS = 30 * 60 * 1000;
const PACE_MIN_MEDIAN_GAP_MS = 30 * 60 * 1000;
const PACE_MIN_BURST = 4;
function pacePattern(entries = state.log) {
  const opens = entries.filter((e) => e.type === 'open');
  if (opens.length < PACE_MIN_OPENS) return null;
  const gaps = [];
  for (let i = 1; i < opens.length; i++) gaps.push(opens[i].ts - opens[i - 1].ts);
  const median = gaps.slice().sort((a, b) => a - b)[Math.floor(gaps.length / 2)];
  if (!(median >= PACE_MIN_MEDIAN_GAP_MS)) return null;
  let worst = null;
  for (let i = 0; i < opens.length; i++) {
    const inWindow = opens.filter((o) => o.ts >= opens[i].ts && o.ts <= opens[i].ts + PACE_WINDOW_MS);
    if (inWindow.length >= PACE_MIN_BURST && (!worst || inWindow.length > worst.count)) {
      worst = {
        count: inWindow.length,
        spanMin: Math.max(1, Math.round((inWindow[inWindow.length - 1].ts - opens[i].ts) / 60000)),
        medianGapMs: median,
      };
    }
  }
  return worst;
}

function paceSentence(entries = state.log, scope) {
  const p = pacePattern(entries);
  if (!p) return null;
  return `Pattern noticed: a pace break — ${p.count} trades in ${p.spanMin} minutes, when your usual pace is one trade every ${fmtHold(p.medianGapMs)}. Speed is a decision too.${scope ? ` ${scope}` : ''}`;
}

function renderPatterns() {
  const el = document.getElementById('log-patterns');
  if (!el) return;
  const scope = '(Measured over all your trades.)';
  const sentences = [dispositionSentence(state.log, scope), tiltSentence(state.log, scope), martingaleSentence(state.log, scope), paceSentence(state.log, scope)].filter(Boolean);
  el.innerHTML = sentences.map(esc).join('<br>');
}

function renderLog() {
  const list = document.getElementById('log-list');
  renderSampleNote();
  document.getElementById('export-json-btn').disabled = !state.log.length;
  document.getElementById('export-csv-btn').disabled = !state.log.length;
  renderLogMix();
  renderPatterns();
  renderReport();
  if (!state.log.length) { list.innerHTML = '<p class="muted">No trades yet.</p>'; return; }
  list.innerHTML = state.log.slice().reverse().map((e) => `
    <div class="log-entry">
      <div class="head">
        <span><strong>${e.type === 'open' ? 'OPEN' : 'CLOSE'} ${esc(e.symbol.toUpperCase())}</strong>
        ${(e.flags || []).map((f) => `<span class="flag" title="${esc(f)}">${esc(f.split(' — ')[0].replace(/^⚑\s*/, ''))}</span>`).join('')}</span>
        <span class="muted">${new Date(e.ts).toLocaleString()} · ${fmtUsd(e.sizeUsd, 2)} @ ${fmtPrice(e.price)}
        ${e.type === 'close' ? ` · P&amp;L&nbsp;<span class="${e.pnl > 0 ? 'pos' : e.pnl < 0 ? 'neg' : 'muted'}">${fmtUsd(e.pnl)}</span>${e.sellPct && e.sellPct < 100 ? ` · sold ${e.sellPct}%` : ''}` : ''}${e.slot ? ` · Solana slot reading ${Number(e.slot).toLocaleString('en-US')}${e.slotCached ? ' (cached)' : ''}` : ''}${e.wallet ? ` · wallet ${esc(shortWallet(e.wallet))}` : ''}</span>
      </div>
      <p><strong>Reason:</strong> ${esc(e.reason) || '—'}</p>
      <p><strong>Exit plan:</strong> ${esc(e.exitPlan) || '—'}</p>
      ${(e.flags || []).map((f) => `<p class="neg">${esc(f)}</p>`).join('')}
      ${e.planNote ? `<p class="muted">${esc(e.planNote)}</p>` : ''}
    </div>`).join('');
}

// ---------------- habit report (the payoff screen) ----------------
// One card that totals the log up: activity, outcomes, and every habit
// signal in one place. Pure builders first (testable), then the renderer.
// One categorizer for every flag the engine can raise, with the Habit
// Score deduction each instance costs. The report breakdown, the score,
// and the deduction list all read from this table — a flag is categorized
// the same way everywhere it appears.
//
// SEVERITY BANDS (Phase 1, 2026-12-12): a flag no longer costs a flat
// table price. Each flag's text prints the measured value that fired it,
// and pointsOf reads that value back and prices the instance inside a
// published band — the old flat price sits mid-band. A near-miss costs
// less than a full-send, and the text and the deduction can never
// disagree. `deduction` on each row is the band's mid reference, kept
// for flags written before the bands existed (their texts carry no
// measured value to read) and for deductionOf's callers.
const FLAG_TYPES = [
  // Minutes after the losing close: 15–30 → 3 · 5–15 → 5 · under 5 → 6.
  { label: 'Revenge trades', deduction: 6, test: (f) => /revenge/i.test(f),
    pointsOf: (f) => {
      const m = f.match(/(\d+) min ago/);
      if (!m) return 6;
      const mins = Number(m[1]);
      return mins < 5 ? 6 : mins < 15 ? 5 : 3;
    } },
  { label: 'Rapid re-entries', deduction: 3, test: (f) => f.includes('Rapid re-entry') },
  // The 24h move OVER Bitcoin, in points: 8–15 → 3 · 15–25 → 4 · over 25 → 6.
  // (With no Bitcoin reading the flag prints the raw move; that is priced.)
  { label: 'Chasing green', deduction: 4, test: (f) => f.includes('Chasing green'),
    pointsOf: (f) => {
      let excess = null;
      const rel = f.match(/up ([+-]?[\d.]+)% in 24h while Bitcoin is at ([+-]?[\d.]+)%/);
      if (rel) excess = Number(rel[1]) - Number(rel[2]);
      else {
        const raw = f.match(/already up \+?([\d.]+)% in 24h/);
        if (raw) excess = Number(raw[1]);
      }
      if (excess == null) return 4;
      return excess <= 15 ? 3 : excess <= 25 ? 4 : 6;
    } },
  // Ratio to the losing close's size: 1.1–1.5× → 3 · 1.5–2.5× → 5 · over 2.5× → 7.
  { label: 'Sizing up after a loss', deduction: 5, test: (f) => f.includes('Sizing up after a loss'),
    pointsOf: (f) => {
      const m = f.match(/is ([\d.]+)× the/);
      if (!m) return 5;
      const r = Number(m[1]);
      return r < 1.5 ? 3 : r <= 2.5 ? 5 : 7;
    } },
  // Ratio to the winning close's size: 1.1–1.5× → 3 · 1.5–2.5× → 4 · over 2.5× → 6.
  { label: 'Sizing up after a win', deduction: 4, test: (f) => f.includes('Sizing up after a win'),
    pointsOf: (f) => {
      const m = f.match(/is ([\d.]+)× the/);
      if (!m) return 4;
      const r = Number(m[1]);
      return r < 1.5 ? 3 : r <= 2.5 ? 4 : 6;
    } },
  // Range position at the buy: 90–95% → 2 · 95–99% → 4 · 99%+ → 6.
  // (Flags written before the bands measured percent-of-high instead;
  // the same regex reads them, and the bands price them as printed.)
  { label: 'Bought the top', deduction: 4, test: (f) => f.includes('Bought the top'),
    pointsOf: (f) => {
      const m = f.match(/at ([\d.]+)% of its 7-day range/) || f.match(/at ([\d.]+)% of its 7-day high/);
      if (!m) return 4;
      const p = Number(m[1]);
      return p < 95 ? 2 : p < 99 ? 4 : 6;
    } },
  // Which add into the losing position: 1st → 3 · 2nd → 4 · 3rd and beyond → 6.
  { label: 'Averaging down', deduction: 4, test: (f) => f.includes('Averaging down'),
    pointsOf: (f) => {
      const m = f.match(/add #(\d+)/);
      if (!m) return 4;
      const n = Number(m[1]);
      return n <= 1 ? 3 : n === 2 ? 4 : 6;
    } },
  // Range position at the exit: 5–10% → 2 · 1–5% → 4 · within 1% → 6.
  // (The legacy "within 2% of the low" text, from positions with no
  // recorded high, prices mid-band.)
  { label: 'Sold the bottom', deduction: 4, test: (f) => f.includes('Sold the bottom'),
    pointsOf: (f) => {
      const m = f.match(/at ([\d.]+)% of this token's 7-day range/);
      if (!m) return 4;
      const p = Number(m[1]);
      return p <= 1 ? 6 : p <= 5 ? 4 : 2;
    } },
  // How far past the stop the price travelled, in % through the stop
  // level: up to 2% → 3 · 2–6% → 5 · beyond 6% → 7. (A flag written
  // before the depth was printed prices mid-band.)
  { label: 'Stop breach', deduction: 5, test: (f) => f.includes('Stop breach'),
    pointsOf: (f) => {
      const m = f.match(/([\d.]+)% through the stop/);
      if (!m) return 5;
      const d = Number(m[1]);
      return d <= 2 ? 3 : d <= 6 ? 5 : 7;
    } },
  // Where the bought token sat on the most-searched list: 11–15 → 2 ·
  // 6–10 → 3 · top 5 → 4. (Trending with no rank printed prices mid-band.)
  { label: 'Herd checks', deduction: 3, test: (f) => f.includes('Herd check'),
    pointsOf: (f) => {
      const m = f.match(/#(\d+) on today's most-searched list/);
      if (!m) return 3;
      const rank = Number(m[1]);
      return rank <= 5 ? 4 : rank <= 10 ? 3 : 2;
    } },
  // The scaled rule that predates the bands: points grow with the share
  // of the account at risk, recomputed from the percentage printed in
  // the flag itself so the text and the deduction can never disagree.
  { label: 'Oversized positions', deduction: 2, test: (f) => f.includes('Oversized position'),
    pointsOf: (f) => {
      const m = f.match(/(\d+)% of your whole account/);
      if (!m) return 2;
      return Math.min(10, Math.max(2, Math.round((Number(m[1]) / 100 - OVERSIZED_LINE) * 50)));
    } },
];
const OTHER_FLAG_DEDUCTION = 2;
// Pattern prices. Tilt and Pace are flat (the tilt window is the episode
// marker; the pace break is a burst count). Disposition and Martingale
// are priced by patternPoints from their measured values — the numbers
// on these two rows are mid-band references only.
const PATTERN_DEDUCTIONS = [
  { label: 'Disposition effect', deduction: 8 },
  { label: 'Tilt window', deduction: 6 },
  { label: 'Martingale escalation', deduction: 6 },
  { label: 'Pace break', deduction: 4 },
];

// The price of a pattern over a slice of entries, from the pattern's
// own measured values. 0 when the pattern does not fire on the slice.
//   Disposition — R, losers held ÷ winners held: 2–3 → 4 · 3–5 → 8 ·
//     5–8 → 12 · over 8 → 16.
//   Martingale — ladder steps: 3 → 6 · 4–5 → 9 · 6+, or a total
//     escalation of 8× or more, → 12.
//   Tilt window — flat 6. Pace break — flat 4.
function patternPoints(label, entries) {
  if (label === 'Disposition effect') {
    const d = dispositionPattern(entries);
    if (!d) return 0;
    return d.ratio <= 3 ? 4 : d.ratio <= 5 ? 8 : d.ratio <= 8 ? 12 : 16;
  }
  if (label === 'Martingale escalation') {
    const m = martingalePattern(entries);
    if (!m) return 0;
    if (m.escalation >= 8 || m.steps >= 6) return 12;
    if (m.steps >= 4) return 9;
    return 6;
  }
  if (label === 'Tilt window') return tiltPattern(entries) ? 6 : 0;
  if (label === 'Pace break') return pacePattern(entries) ? 4 : 0;
  return 0;
}
const SCORE_MIN_TRADES = 3; // the score stays silent until there is a sample
const SCORE_WINDOW_OPENS = 20; // the score grades the LAST 20 opens — older trades age out

function flagTypeOf(flag) {
  for (const t of FLAG_TYPES) if (t.test(flag)) return t.label;
  return 'Other';
}
function deductionOf(label) {
  const t = FLAG_TYPES.find((x) => x.label === label);
  return t ? t.deduction : OTHER_FLAG_DEDUCTION;
}
function pointsOfFlag(flag) {
  const t = FLAG_TYPES.find((x) => x.label === flagTypeOf(flag));
  if (t && t.pointsOf) return t.pointsOf(flag);
  return t ? t.deduction : OTHER_FLAG_DEDUCTION;
}

// ---------------- habit credits (the good side of the report) ----------------
// The flags' mirror image: five good habits the engine can see in the
// same entries, each instance worth +1 point toward the Habit Score.
// Caps keep the recovery earned rather than farmed — at most +5 per
// habit in the window, at most +25 in total — and deductions are
// untouched: good trading wins points back, it does not rewrite the
// record. Every credit carries its evidence, the measured numbers
// that earned it, exactly like a flag carries its own.
const CREDIT_TYPES = ['Followed the plan', 'Cut it clean', 'Took profit at target', 'Steady sizing', 'Walked away'];
const CREDIT_POINTS_PER_TYPE_CAP = 5;
const CREDIT_POINTS_TOTAL_CAP = 25;
const PLAN_TOL = 0.005; // the plan verdict's own slack: half a percent, exclusive
const STEADY_BAND = 0.25; // within ±25% of your typical size counts as steady
const STEADY_MIN_PRIORS = 3; // a "typical size" needs a few trades behind it
const WALK_AWAY_MIN_STREAK = 2; // consecutive losing closes before a pause counts
const WALK_AWAY_GAP_MS = 4 * 60 * 60 * 1000; // 4 hours — eight times the 30-minute revenge window
const EPISODE_QUIET_MS = 4 * 60 * 60 * 1000; // an episode ends after 4 hours with no opens

// Tilt episodes (Phase 1): the spans where the trader was demonstrably
// on tilt. An episode STARTS at an open that draws a Revenge or Rapid
// re-entry flag, or at the second consecutive Sizing-up-after-a-loss
// open; it ENDS after 4 hours with no opens (or at the end of the
// entries). While an episode runs, NO credit of any type accrues from
// behavior inside it — good habits earn their points back in calm
// water, not mid-episode, where a "steady" trade is usually just the
// next rung of the ladder. Returns [{start, end}] over the entries.
function episodeSpans(entries) {
  const spans = [];
  let active = null;
  let sizingStreak = 0;
  for (const e of entries) {
    if (e.type !== 'open') continue;
    if (active && e.ts - active.lastOpenTs > EPISODE_QUIET_MS) {
      spans.push({ start: active.start, end: active.lastOpenTs + EPISODE_QUIET_MS });
      active = null;
    }
    const flags = e.flags || [];
    const sizing = flags.some((f) => f.includes('Sizing up after a loss'));
    sizingStreak = sizing ? sizingStreak + 1 : 0;
    const trigger = flags.some((f) => /revenge/i.test(f) || f.includes('Rapid re-entry')) || sizingStreak >= 2;
    if (!active && trigger) active = { start: e.ts, lastOpenTs: e.ts };
    else if (active) active.lastOpenTs = e.ts;
  }
  if (active) spans.push({ start: active.start, end: active.lastOpenTs + EPISODE_QUIET_MS });
  return spans;
}

// A close's P&L as a fraction of what the sold part cost: proceeds are
// cost + P&L, so the fraction is pnl / (sizeUsd - pnl). Null when the
// close carries no usable cost basis to judge against.
function closePnlFrac(e) {
  const cost = (e.sizeUsd || 0) - (e.pnl || 0);
  return cost > 0 && typeof e.pnl === 'number' ? e.pnl / cost : null;
}

const pct1 = (frac) => `${(Math.abs(frac) * 100).toFixed(1)}%`;
const round2 = (n) => (n == null || !Number.isFinite(n) ? null : Math.round(n * 100) / 100);
const pct2 = (frac) => (frac == null || !Number.isFinite(frac) ? null : Math.round(frac * 10000) / 100);

// Eric's ruling after the Audit50 re-check: a "Followed the plan"
// credit that RESTS ON a trailing stop requires the trail to be a
// real one — 1% or more. A 0.01% trail is a hair trigger, not a
// plan: its exit still takes whatever verdict the numbers earn, but
// it earns no plan credit. The credit rests on the trail when
// striking the trail from the plan takes the on-plan verdict with
// it; a credit the target or the stop earned stands even when a
// small trail rides along.
const PLAN_CREDIT_MIN_TRAIL = 0.01;
function planCreditEarned(e, frac) {
  const trail = e.exitTrail != null && Number.isFinite(e.exitTrail) ? e.exitTrail : null;
  if (trail == null || trail >= PLAN_CREDIT_MIN_TRAIL) return true;
  // Final check F4: a desk exit BY a sub-1% trail earns no plan
  // credit, whatever else the plan carried. Re-judging without the
  // trail let any stop in the plan defeat the gate — a loss inside
  // the stop still reads "on plan" with the trail struck — so the
  // hair-trail farm Eric ruled against walked back in through the
  // stop. Only the desk's own trail execution is barred here; a
  // manual close keeps the re-judged reading below.
  if (e.autoPlan === 'trail') return false;
  if (frac == null) {
    // No cost basis to re-judge against: the credit rests on the
    // trail when the trail is the plan's only number, or the desk
    // executed the exit by the trail.
    return !((e.exitTarget == null && e.exitStop == null) || e.autoPlan === 'trail');
  }
  return planVerdictFor(
    e.exitTarget != null && Number.isFinite(e.exitTarget) ? e.exitTarget : null,
    e.exitStop != null && Number.isFinite(e.exitStop) ? e.exitStop : null,
    frac, null, {}) === 'on plan';
}

// Every credit instance in a slice of entries, oldest first. Pure
// over the entries — the report scores its window slice with it, You
// vs You scores both of its slices with it, and the Wallet Mirror runs
// it over wallet entries (where the plan credits simply never fire:
// wallet trades carry no plan). An instance is {type, ts, entry,
// evidence, data} — evidence is the paper report's prose; data is the
// raw numbers behind it, for the Mirror's receipts.
function creditsFor(entries) {
  const out = [];
  const priorSizes = [];
  let lastClosePnl = null;
  let lossStreak = 0;
  let streakEndTs = null;
  let streakCloses = []; // the losing closes of the current streak {symbol, sizeUsd}
  for (const e of entries) {
    if (e.type === 'close') {
      const frac = closePnlFrac(e);
      const planData = {
        pnlUsd: round2(e.pnl), pnlPct: pct2(frac),
        targetPct: pct2(e.exitTarget != null ? e.exitTarget : null),
        stopPct: pct2(e.exitStop != null ? e.exitStop : null),
      };
      // The engine's own exit verdict, read the good way: the exit
      // landed where the plan said exits land. A sub-1% trail earns
      // no credit for it (planCreditEarned) — the verdict stands,
      // the hair trigger just isn't a plan.
      if (e.planVerdict === 'on plan' && planCreditEarned(e, frac)) {
        out.push({ type: 'Followed the plan', ts: e.ts, entry: e,
          evidence: `${e.symbol.toUpperCase()} exit landed on plan (${fmtUsd(e.pnl)} on a ${exitPlanText(e.exitTarget, e.exitStop, e.exitTrail)} plan)`,
          data: planData });
      }
      // A loss the plan budgeted for: out at or inside the stop,
      // never through it (the verdict's half-percent slack included).
      // But not when the desk's sub-1% trail took the exit (final
      // check F4): the stop never touched that loss, so it earns
      // the stop's credit no more than it earns the plan credit.
      if (e.pnl < 0 && e.exitStop != null && frac != null && frac >= e.exitStop - PLAN_TOL
        && !(e.autoPlan === 'trail' && e.exitTrail != null && e.exitTrail < PLAN_CREDIT_MIN_TRAIL)) {
        out.push({ type: 'Cut it clean', ts: e.ts, entry: e,
          evidence: `${e.symbol.toUpperCase()} loss held to ${pct1(frac)} against a ${pct1(e.exitStop)} stop (${fmtUsd(e.pnl)}) — it hurt, it didn't wreck`,
          data: planData });
      }
      // A win taken where the plan said to take it: at the target,
      // or past it (the plan named the level; the exit reached it).
      if (e.pnl > 0 && e.exitTarget != null && frac != null && frac >= e.exitTarget - PLAN_TOL) {
        out.push({ type: 'Took profit at target', ts: e.ts, entry: e,
          evidence: `${e.symbol.toUpperCase()} exit at +${pct1(frac)} against a ${pct1(e.exitTarget)} target (${fmtUsd(e.pnl)})`,
          data: planData });
      }
      if (e.pnl < 0) { lossStreak++; streakEndTs = e.ts; streakCloses.push({ symbol: e.symbol, sizeUsd: e.sizeUsd }); }
      else if (e.pnl > 0) { lossStreak = 0; streakEndTs = null; streakCloses = []; }
      lastClosePnl = e.pnl;
      continue;
    }
    if (e.type !== 'open') continue;
    // Walked away: after a losing streak, the next trade came only
    // after a real pause — hours, not the revenge flag's minutes.
    // One exception (Phase 1): a LARGER re-entry into the same token
    // the streak lost on is not walking away, it is a reload — the
    // pause was just the ladder resting, and it earns nothing.
    if (lossStreak >= WALK_AWAY_MIN_STREAK && streakEndTs != null && e.ts - streakEndTs >= WALK_AWAY_GAP_MS) {
      const gap = e.ts - streakEndTs;
      const reload = streakCloses.some((c) => c.symbol === e.symbol && e.sizeUsd > (c.sizeUsd || 0));
      if (!reload) {
        out.push({ type: 'Walked away', ts: e.ts, entry: e,
          evidence: `after ${lossStreak} losses in a row, you stayed out ${fmtHold(gap)} before trading again`,
          data: { gapMinutes: Math.round(gap / 60000), lossStreak } });
      }
      lossStreak = 0;
      streakEndTs = null;
      streakCloses = [];
    }
    // Steady sizing: in line with your own typical trade. Never
    // alongside a sizing-up flag — that is the same moment read the
    // other way, and a trade cannot be both.
    if (priorSizes.length >= STEADY_MIN_PRIORS && e.sizeUsd > 0) {
      const sorted = priorSizes.slice().sort((a, b) => a - b);
      const median = sorted[Math.floor(sorted.length / 2)];
      const sizedUp = (e.flags || []).some((f) => f.includes('Sizing up'));
      if (median > 0 && Math.abs(e.sizeUsd - median) <= STEADY_BAND * median && !sizedUp) {
        out.push({ type: 'Steady sizing', ts: e.ts, entry: e,
          evidence: `${fmtUsd(e.sizeUsd)} trade, in line with your typical ${fmtUsd(median)}${lastClosePnl != null && lastClosePnl < 0 ? ' — and no size-up after the last loss' : ''}`,
          data: { sizeUsd: round2(e.sizeUsd), typicalUsd: round2(median) } });
      }
    }
    priorSizes.push(e.sizeUsd);
  }
  // Episode rule: no credit accrues from behavior inside a tilt
  // episode (see episodeSpans). Applied as a filter over the finished
  // instances so the detectors above stay exactly as they were — an
  // episode changes what the behavior EARNS, not what it was.
  const spans = episodeSpans(entries);
  if (!spans.length) return out;
  return out.filter((c) => !spans.some((s) => c.ts >= s.start && c.ts < s.end));
}

// Instances → the report's per-type credit lines: the count, the
// points they earn (1 each, up to the per-type cap), the total points
// (capped), and the newest instance's evidence standing for the type.
function summarizeCredits(instances) {
  const byType = new Map();
  for (const c of instances) {
    const cur = byType.get(c.type) || { type: c.type, count: 0, points: 0, evidence: c.evidence };
    cur.count++;
    cur.evidence = c.evidence;
    byType.set(c.type, cur);
  }
  let raw = 0;
  const credits = CREDIT_TYPES.filter((t) => byType.get(t)).map((t) => {
    const c = byType.get(t);
    c.points = Math.min(c.count, CREDIT_POINTS_PER_TYPE_CAP);
    raw += c.points;
    return c;
  });
  return { credits, points: Math.min(raw, CREDIT_POINTS_TOTAL_CAP) };
}

// The entries a slice of opens "owns": those opens, plus every close at
// or after the slice's first open (and before endTs, when given). Close
// flags and patterns are judged inside the same span, so a slice's
// score is self-contained and comparable to any other slice's.
function sliceEntries(opensSlice, endTs) {
  if (!opensSlice.length) return [];
  const start = opensSlice[0].ts;
  const openSet = new Set(opensSlice);
  return state.log.filter((e) =>
    e.ts >= start && (endTs == null || e.ts < endTs) &&
    (e.type === 'close' || openSet.has(e)));
}

// Habit Score over one slice of history: 100 minus published deductions
// — every flag instance at its severity-band price, each pattern at
// most once at its band price — plus the points the slice's good
// habits earn back (capped per habit and in total), floored at 0 and
// capped at 100. A bad grade can be repaired by trading well; it just
// has to be earned. Null below the minimum sample.
//
// The optional third argument is the CAREER layer (Phase 1): entries
// from BEFORE this slice (the opens that aged out of the window). The
// four patterns run over them too, at HALF their band price, rounded
// down, as their own deduction lines — current form can be redeemed
// by trading well, but a pattern the trader has carried for months
// does not vanish the day it leaves the window. In-window entries are
// never part of the career slice, so nothing is charged twice.
function scoreFor(entries, openCount, careerEntries) {
  if (openCount < SCORE_MIN_TRADES) return null;
  const byType = new Map();
  for (const e of entries) {
    for (const f of e.flags || []) {
      const label = flagTypeOf(f);
      const cur = byType.get(label) || { type: label, count: 0, points: 0 };
      cur.count++;
      cur.points += pointsOfFlag(f);
      byType.set(label, cur);
    }
  }
  const order = [...FLAG_TYPES.map((t) => t.label), 'Other'];
  const deductions = order.filter((l) => byType.get(l)).map((l) => byType.get(l));
  const patternChecks = [
    ['Disposition effect', dispositionSentence(entries)],
    ['Tilt window', tiltSentence(entries)],
    ['Martingale escalation', martingaleSentence(entries)],
    ['Pace break', paceSentence(entries)],
  ];
  for (const [label, sentence] of patternChecks) {
    if (sentence) {
      deductions.push({ type: label, count: 1, points: patternPoints(label, entries) });
    }
  }
  const careerDeductions = [];
  if (careerEntries && careerEntries.length) {
    for (const [label] of patternChecks) {
      const pts = patternPoints(label, careerEntries);
      if (pts) {
        const half = Math.floor(pts / 2);
        if (half) careerDeductions.push({ type: label, count: 1, points: half });
      }
    }
  }
  const careerPoints = careerDeductions.reduce((s, d) => s + d.points, 0);
  const deductionPoints = deductions.reduce((s, d) => s + d.points, 0) + careerPoints;
  const creditSummary = summarizeCredits(creditsFor(entries));
  const value = Math.max(0, Math.min(100, 100 - deductionPoints + creditSummary.points));
  return { value, deductions, credits: creditSummary.credits, creditPoints: creditSummary.points, deductionPoints, careerDeductions, careerPoints };
}

// Reason category of an open, shared by the trade-mix line and the
// reason split. A typed reason matching a chip label counts as that
// chip; any other typed text is "written"; none is "unlabelled".
function reasonCategory(reason) {
  const r = (reason || '').trim();
  if (r === 'Following my plan') return 'plan';
  if (r === 'News') return 'news';
  if (r === 'Gut feeling') return 'gut feeling';
  if (r === 'Just trying it') return 'trying it';
  if (r === '') return 'unlabelled';
  return 'written';
}

// Exit plan = two numbers typed in the trade box: a target % (a gain)
// and a stop % (a loss below entry). Stored as fractions: target
// positive, stop negative — a stop typed as 10 or -10 is stored -0.10.
// There is no sentence reader any more: free-text plans kept guessing
// stop vs target from nearby words, and each new spelling broke it.
// The boxes are text inputs so the raw typed text is checked: a "$150"
// must be refused, not silently turned into a +150% target. Only a
// plain number is accepted: digits, one decimal point, and for the
// stop an optional leading minus. Used on a BUY only — a sell reads the
// numbers stored on the position (see runConfirm).
const EXIT_PCT_MSG = 'Target and stop are percents, not dollar prices. Enter 20 for 20%.';
function readExitNumbers() {
  const tRaw = document.getElementById('f-exit-target').value.trim();
  const sRaw = document.getElementById('f-exit-stop').value.trim();
  const trailEl = document.getElementById('f-exit-trail');
  const trRaw = trailEl ? trailEl.value.trim() : '';
  if (tRaw !== '' && !/^(\d+\.?\d*|\.\d+)$/.test(tRaw)) return { error: EXIT_PCT_MSG };
  if (sRaw !== '' && !/^-?(\d+\.?\d*|\.\d+)$/.test(sRaw)) return { error: EXIT_PCT_MSG };
  if (trRaw !== '' && !/^(\d+\.?\d*|\.\d+)$/.test(trRaw)) return { error: EXIT_PCT_MSG };
  const t = tRaw === '' ? null : Number(tRaw);
  const st = sRaw === '' ? null : Number(sRaw);
  const tr = trRaw === '' ? null : Number(trRaw);
  if (t !== null && !(Number.isFinite(t) && t > 0)) return { error: 'Target must be a gain above 0% (e.g. 20), or left blank.' };
  if (st !== null && !(Number.isFinite(st) && st !== 0 && Math.abs(st) <= 100)) return { error: 'Stop must be a loss between 0% and 100% below entry (e.g. 10), or left blank.' };
  if (tr !== null && !(Number.isFinite(tr) && tr > 0 && tr <= 100)) return { error: 'Trail must be a give-back between 0% and 100% from the peak (e.g. 15), or left blank.' };
  return {
    target: t === null ? null : t / 100,
    stop: st === null ? null : -Math.abs(st) / 100,
    trail: tr === null ? null : tr / 100,
  };
}

function fmtPlanPct(frac) {
  return `${Number((Math.abs(frac) * 100).toFixed(4))}%`;
}

// The readable form shown in the log, CSV, and report: "target 20%, stop 10%".
function exitPlanText(target, stop, trail) {
  const parts = [];
  if (target != null) parts.push(`target ${fmtPlanPct(target)}`);
  if (stop != null) parts.push(`stop ${fmtPlanPct(stop)}`);
  if (trail != null) parts.push(`trail ${fmtPlanPct(trail)}`);
  return parts.join(', ');
}

// Exit-plan verdict, stamped on a close at submit time, from the
// stored numbers only. Returns null when no number was entered —
// unmeasurable plans are never judged. Reported, never scored.
// Boundaries are unchanged from the old reader: half a percent of
// slack, exclusive — a -10% exit on a 10% stop is "on plan"; it is
// "through stop" only past -10.5%. Same for the target.
// A trailing stop is a plan number too (Audit50 S1): it is the plan's
// loss limiter when no fixed stop was stated, so a loss is judged
// against the trail's floor — the peak-relative exit level, passed
// in as trailFloorFrac — instead of being called an "unstopped
// loss", and a trail-only plan earns a verdict on a manual close
// just as it does when the desk executes it. A desk-executed trail
// is judged by the same measurement (Audit50 re-check S-N4): the
// old short-circuit stamped every executed trail "on plan" by
// construction, so a fill that gapped 30% through a 10% trail read
// as fidelity while a fixed stop in the same spot read "through
// stop". Executed or not, the exit is measured against the floor
// with the same half-percent slack.
function planVerdictFor(target, stop, pnlFrac, trail, opts = {}) {
  const hasT = target != null && Number.isFinite(target);
  const hasS = stop != null && Number.isFinite(stop);
  const hasTr = trail != null && Number.isFinite(trail) && trail > 0;
  if (!hasT && !hasS && !hasTr) return null;
  const TOL = 0.005;
  if (hasS && pnlFrac < stop - TOL) return 'through stop';
  if (hasT && pnlFrac > target + TOL) return 'past target';
  // A losing exit with NO loss limiter in the plan is not "on plan" —
  // the plan never said how much loss was acceptable.
  if (pnlFrac < 0 && !hasS) {
    if (!hasTr) return 'unstopped loss';
    const floor = opts.trailFloorFrac != null && Number.isFinite(opts.trailFloorFrac)
      ? opts.trailFloorFrac : -trail;
    if (pnlFrac < floor - TOL) return 'through stop';
    return 'on plan';
  }
  return 'on plan';
}

/** The trail's exit level as a P&L fraction of entry, peak-based when the peak is known. */
function trailFloorFracOf(p) {
  const trail = p.exitTrail != null && Number.isFinite(p.exitTrail) ? p.exitTrail : null;
  if (trail == null || !(p.entryPrice > 0)) return null;
  const peak = p.peakPrice != null && Number.isFinite(p.peakPrice) && p.peakPrice > 0
    ? p.peakPrice : p.entryPrice;
  return (peak * (1 - trail)) / p.entryPrice - 1;
}

// ---------------- plan execution (gap audit Tier 0, block 4) ----------------
// The plan fields used to be frozen at entry and only GRADED after a
// manual exit. Now they execute: on every price poll, a position
// whose stated target, stop, or trailing stop is touched by a FRESH
// price is sold in full at that price, and the sale lands in the
// decision log as a plan execution — same accounting as a manual
// full close (cash, realized P&L, FIFO hold time, close flags), with
// the plan's own verdict. The execution line itself rides the entry
// as planNote, NOT as a flag: flags are habit evidence and every one
// of them costs Habit Score points, so a "Plan executed" line inside
// flags taxed the trader 2 points for the desk doing its job
// (Audit50 B2). The desk only executes while
// it is open and looking at live prices: placeholder data, stale
// prices, a damaged save, and the scripted sample never execute —
// the same guards that pause manual trading, for the same reasons.
let planExecNotices = [];

function renderPlanExecBanner() {
  const el = document.getElementById('plan-exec-banner');
  if (!el) return;
  if (!planExecNotices.length) { el.classList.add('hidden'); el.innerHTML = ''; return; }
  el.innerHTML = '<strong>Your plan executed:</strong><br>' + planExecNotices.map(esc).join('<br>') +
    '<br><span class="muted small">Tap to dismiss.</span>';
  el.classList.remove('hidden');
}
const planExecBannerEl = document.getElementById('plan-exec-banner');
if (planExecBannerEl) {
  planExecBannerEl.addEventListener('click', () => { planExecNotices = []; renderPlanExecBanner(); });
}

/** A full close at the polled price, booked exactly like a manual one. */
function autoClosePosition(p, priceNow, kind, now) {
  const sellQty = p.qty;
  if (!(sellQty > 0) || !(priceNow > 0)) return null;
  const proceeds = sellQty * priceNow;
  const pnl = (priceNow - p.entryPrice) * sellQty;
  const closeFlags = computeCloseFlags(p, priceNow);
  const planFlag = kind === 'target'
    ? `Plan executed — target hit: sold at ${fmtPrice(priceNow)} (target ${fmtPlanPct(p.exitTarget)} over entry ${fmtPrice(p.entryPrice)})`
    : kind === 'stop'
      ? `Plan executed — stop hit: sold at ${fmtPrice(priceNow)} (stop ${fmtPlanPct(p.exitStop)} under entry ${fmtPrice(p.entryPrice)})`
      : `Plan executed — trailing stop hit: sold at ${fmtPrice(priceNow)} (peak ${fmtPrice(p.peakPrice || p.entryPrice)}, trail ${fmtPlanPct(p.exitTrail)})`;
  state.cash += proceeds;
  state.realized += pnl;
  state.lastCloseByCoin[p.coinId] = { ts: now, pnl, sizeUsd: sellQty * p.entryPrice };
  state.lastClose = { ts: now, pnl, sizeUsd: sellQty * p.entryPrice };
  state.lastFullCloseByCoin[p.coinId] = { ts: now, pnl }; // a plan exit is a full exit — it arms rapid re-entry like any other
  const planVerdict = planVerdictFor(
    p.exitTarget != null && Number.isFinite(p.exitTarget) ? p.exitTarget : null,
    p.exitStop != null && Number.isFinite(p.exitStop) ? p.exitStop : null,
    p.entryPrice ? pnl / (sellQty * p.entryPrice) : 0,
    p.exitTrail != null && Number.isFinite(p.exitTrail) ? p.exitTrail : null,
    { executedBy: kind, trailFloorFrac: trailFloorFracOf(p) });
  if (!Array.isArray(p.lots) || !p.lots.length) p.lots = [{ ts: p.openedAt, qty: p.qty, price: p.entryPrice }];
  let toConsume = sellQty;
  let weightedHold = 0;
  while (toConsume > 1e-12 && p.lots.length) {
    const lot = p.lots[0];
    const take = Math.min(lot.qty, toConsume);
    weightedHold += take * (now - lot.ts);
    lot.qty -= take;
    toConsume -= take;
    if (lot.qty <= 1e-12) p.lots.shift();
  }
  const holdMs = sellQty > 0 ? weightedHold / sellQty : now - p.openedAt;
  const entry = {
    ts: now, type: 'close', symbol: p.symbol, name: p.name, sizeUsd: proceeds, price: priceNow,
    reason: `Auto exit — plan ${kind}`,
    exitPlan: exitPlanText(
      p.exitTarget != null && Number.isFinite(p.exitTarget) ? p.exitTarget : null,
      p.exitStop != null && Number.isFinite(p.exitStop) ? p.exitStop : null,
      p.exitTrail != null && Number.isFinite(p.exitTrail) ? p.exitTrail : null),
    exitTarget: p.exitTarget != null && Number.isFinite(p.exitTarget) ? p.exitTarget : null,
    exitStop: p.exitStop != null && Number.isFinite(p.exitStop) ? p.exitStop : null,
    exitTrail: p.exitTrail != null && Number.isFinite(p.exitTrail) ? p.exitTrail : null,
    pnl, holdMs, flags: closeFlags, planNote: planFlag, planVerdict, sellPct: 100,
    coinId: p.coinId,
    openReasonCat: reasonCategory(p.reason), autoPlan: kind, slot: null, slotCached: false, wallet: walletKey,
  };
  state.log.push(entry);
  state.positions = state.positions.filter((x) => x.id !== p.id);
  state.lastTradeAt = now;
  return entry;
}

/**
 * One execution pass over the open positions, against the prices the
 * last poll landed. Stop is judged before target before trail (risk
 * first); the trail's high-water mark rises on every fresh price
 * before its level is tested. Returns the executions it booked.
 */
function runPlanExecutions(now = Date.now()) {
  if (state.sample || marketsStubbed) return [];
  if (saveTradeBlockReason()) return [];
  const hits = [];
  for (const p of [...state.positions]) {
    const target = p.exitTarget != null && Number.isFinite(p.exitTarget) && p.exitTarget > 0 ? p.exitTarget : null;
    const stop = p.exitStop != null && Number.isFinite(p.exitStop) && p.exitStop < 0 ? p.exitStop : null;
    const trail = p.exitTrail != null && Number.isFinite(p.exitTrail) && p.exitTrail > 0 ? p.exitTrail : null;
    if (target == null && stop == null && trail == null) continue;
    const { price, fresh } = priceOf(p.coinId);
    if (!fresh || price == null) continue; // executions need a live price, never a stale one
    if (trail != null) {
      const peak = Math.max(p.peakPrice != null && Number.isFinite(p.peakPrice) ? p.peakPrice : p.entryPrice, price);
      if (peak !== p.peakPrice) { p.peakPrice = peak; }
    }
    let kind = null;
    if (stop != null && price <= p.entryPrice * (1 + stop)) kind = 'stop';
    else if (target != null && price >= p.entryPrice * (1 + target)) kind = 'target';
    else if (trail != null && price <= (p.peakPrice || p.entryPrice) * (1 - trail)) kind = 'trail';
    if (!kind) continue;
    const entry = autoClosePosition(p, price, kind, now);
    if (entry) hits.push(entry);
  }
  if (hits.length) {
    save('trade');
    planExecNotices = hits.map((e) =>
      `Sold ${e.name} — your plan's ${e.autoPlan} was hit at ${fmtPrice(e.price)} (plan: ${e.exitPlan}). It's in your decision log.`);
    renderPlanExecBanner();
    renderAccount();
    renderPositions();
    renderLog();
  }
  return hits;
}

// ---------------- price alerts (gap audit Tier 0, block 5) --------
// One-shot and in-page only: an alert fires when a FRESH polled
// price crosses its level, posts a notice over the screener, and is
// spent. Placeholder prices and the scripted sample never fire one —
// the same honesty rules as plan execution. Nothing leaves the page:
// no push, no email, no account.
let alertNotices = [];

function renderAlertBanner() {
  const el = document.getElementById('alert-banner');
  if (!el) return;
  if (!alertNotices.length) { el.classList.add('hidden'); el.innerHTML = ''; return; }
  el.innerHTML = '<strong>Price alert:</strong><br>' + alertNotices.map(esc).join('<br>') +
    '<br><span class="muted small">Tap to dismiss.</span>';
  el.classList.remove('hidden');
}
const alertBannerEl = document.getElementById('alert-banner');
if (alertBannerEl) {
  alertBannerEl.addEventListener('click', () => { alertNotices = []; renderAlertBanner(); });
}

function setPriceAlert(coin, target) {
  if (!coin || !(target > 0) || coin.current_price == null) return null;
  const alert = {
    id: 'al_' + Date.now().toString(36) + Math.floor(Math.random() * 1e6).toString(36),
    coinId: coin.id, symbol: coin.symbol, name: coin.name,
    target, dir: target >= coin.current_price ? 'above' : 'below',
    // The price at set time is the crossing baseline (Audit50 S7):
    // the alert fires only when a later fresh price crosses the
    // level FROM the other side — an alert set exactly at the
    // current price no longer fires on the next flat refresh.
    lastPrice: coin.current_price,
  };
  state.priceAlerts = [...pendingAlerts(), alert];
  save('watch');
  return alert;
}

function removePriceAlert(id) {
  state.priceAlerts = pendingAlerts().filter((a) => a.id !== id);
  save('watch');
}

function runPriceAlerts() {
  if (state.sample || marketsStubbed) return [];
  const fired = [];
  const keep = [];
  let baselinesMoved = false;
  for (const a of pendingAlerts()) {
    const { price, fresh } = priceOf(a.coinId);
    if (!fresh || price == null) { keep.push(a); continue; }
    // A crossing needs two sides: the previous fresh price strictly
    // on the far side of the level, this one at or past it. Alerts
    // saved before baselines existed adopt the first fresh price
    // they see as their baseline and cannot fire on that read
    // (Audit50 S7).
    const crossed = a.lastPrice != null && ((a.dir === 'above' && a.lastPrice < a.target && price >= a.target)
      || (a.dir === 'below' && a.lastPrice > a.target && price <= a.target));
    if (crossed) {
      fired.push({ alert: a, price });
    } else {
      if (a.lastPrice !== price) { a.lastPrice = price; baselinesMoved = true; }
      keep.push(a);
    }
  }
  if (fired.length || baselinesMoved) {
    state.priceAlerts = keep;
    save('watch');
  }
  if (fired.length) {
    alertNotices = fired.map(({ alert: a, price }) =>
      `${a.name} crossed ${a.dir} your ${fmtPrice(a.target)} alert — now ${fmtPrice(price)}.`);
    renderAlertBanner();
  }
  return fired;
}

/** The token view's alert list for one coin, with remove buttons. */
function renderTmAlerts(coin) {
  const box = document.getElementById('tm-alerts');
  if (!box || !coin) return;
  const mine = pendingAlerts().filter((a) => a.coinId === coin.id);
  // Sample honesty (Audit50 re-check S-N1): alerts never fire in
  // the scripted sample and are dropped when it exits — say so in
  // the box where the judge sets one, not just in the fine print.
  const sampleNote = state.sample
    ? '<p class="muted small">You are looking at the sample desk: alerts fire on your own desk, not the sample — anything set here never fires and is dropped when you leave the sample.</p>'
    : '';
  box.innerHTML = sampleNote + (mine.length
    ? mine.map((a) => `<p class="small">Alert set: ${esc(a.name)} ${a.dir} ${fmtPrice(a.target)} <button type="button" class="btn btn-ghost btn-small" data-alert-remove="${esc(a.id)}">Remove</button></p>`).join('')
    : '<p class="muted small">No alert set on this token.</p>');
  box.querySelectorAll('[data-alert-remove]').forEach((btn) =>
    btn.addEventListener('click', () => { removePriceAlert(btn.dataset.alertRemove); renderTmAlerts(coin); }));
}

// ---------------- launch board (gap audit Tier 0, block 6) --------
// Discovery only: the most-boosted Solana tokens on DexScreener,
// with the best pair's live numbers. The board never invents a row —
// an empty feed renders the quiet line, a FAILED feed renders a
// failure (never the quiet line — a dead feed is not a quiet
// market, Audit50 S4), and the card's own copy states that a boost
// is paid promotion, not endorsement.
let launchesLoading = false;
function renderLaunches(payload) {
  const list = document.getElementById('launch-list');
  const src = document.getElementById('launch-source');
  if (!list || !payload) return;
  const rows = Array.isArray(payload.launches) ? payload.launches : [];
  if (src) {
    src.textContent = payload.failed
      ? (payload.source || 'The launch board could not be read.')
      : payload.quiet
        ? 'The launch board is quiet right now.'
        : `${payload.source || 'DexScreener'} · as of ${payload.fetchedAt ? new Date(payload.fetchedAt).toLocaleTimeString() : '—'}${payload.stale ? ' (last good reading — the feed just failed)' : ''}`;
  }
  if (payload.failed) {
    list.innerHTML = '<p class="muted">The launch feed could not be read — that is a data outage, not a quiet market. It will retry on the next refresh.</p>';
    return;
  }
  if (!rows.length) {
    list.innerHTML = '<p class="muted">No boosted Solana launches to show right now.</p>';
    return;
  }
  list.innerHTML = `<div class="table-wrap"><table>
    <thead><tr><th>Token</th><th>Price</th><th>24h %</th><th>24h Volume</th><th>Liquidity</th><th>Boosts</th><th></th></tr></thead>
    <tbody>${rows.map((r) => `
      <tr>
        <td><strong>${esc(r.name || '')}</strong> <span class="muted">${esc((r.symbol || '').toUpperCase())}</span></td>
        <td>${fmtPrice(r.priceUsd)}</td>
        <td class="${(r.change24h ?? 0) >= 0 ? 'pos' : 'neg'}">${fmtPct(r.change24h)}</td>
        <td>${fmtBig(r.volume24h)}</td>
        <td>${fmtBig(r.liquidityUsd)}</td>
        <td>${r.boosts != null ? esc(String(r.boosts)) : '—'}</td>
        <td>${r.url ? `<a href="${esc(r.url)}" target="_blank" rel="noopener">DexScreener ↗</a>` : ''}${r.address ? ` · <a href="https://rugcheck.xyz/tokens/${esc(r.address)}" target="_blank" rel="noopener">RugCheck ↗</a>` : ''}</td>
      </tr>`).join('')}</tbody></table></div>`;
}

async function loadLaunches() {
  if (launchesLoading) return;
  launchesLoading = true;
  try {
    const res = await fetchWithTimeout('/api/launches');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    renderLaunches(await res.json());
  } catch {
    const src = document.getElementById('launch-source');
    if (src) src.textContent = 'The launch board could not be reached — it will retry on the next refresh.';
  } finally {
    launchesLoading = false;
  }
}

function habitReport() {
  const opens = state.log.filter((e) => e.type === 'open');
  const closes = state.log.filter((e) => e.type === 'close');
  // Flat exits are their own kind: an exit within a cent of break-even
  // is neither a win nor a loss, and it stays OUT of the win rate
  // (audit catch, 2026-12-03: one $0.00 partial made the report read
  // "Win rate 0%"). The rate is wins over DECIDED exits only.
  const FLAT_EPS = 0.01;
  const wins = closes.filter((e) => e.pnl > FLAT_EPS).length;
  const losses = closes.filter((e) => e.pnl < -FLAT_EPS).length;
  const flats = closes.length - wins - losses;
  const winCloses = closes.filter((e) => e.pnl > 0);
  const lossCloses = closes.filter((e) => e.pnl < 0);
  const byType = new Map();
  let flagsTotal = 0;
  for (const e of state.log) {
    for (const f of e.flags || []) {
      flagsTotal++;
      byType.set(flagTypeOf(f), (byType.get(flagTypeOf(f)) || 0) + 1);
    }
  }
  const order = [...FLAG_TYPES.map((t) => t.label), 'Other'];
  const flagsByType = order.filter((l) => byType.get(l)).map((l) => ({ type: l, count: byType.get(l) }));

  // Payoff ratio: the average win against the average loss. Winning often
  // means little if the average loss is the bigger number.
  const payoffRatio = winCloses.length && lossCloses.length
    ? Math.round(((winCloses.reduce((s, e) => s + e.pnl, 0) / winCloses.length) /
        Math.abs(lossCloses.reduce((s, e) => s + e.pnl, 0) / lossCloses.length)) * 100) / 100
    : null;
  // Turnover: every dollar that moved, in or out, against the starting account.
  const turnover = state.log.reduce((s, e) => s + (e.sizeUsd || 0), 0) / START_CASH;
  const cleanTrades = opens.filter((e) => !(e.flags || []).length).length;

  // The score's window: the last SCORE_WINDOW_OPENS opens and the
  // closes inside their span. Patterns displayed in the report are the
  // window's patterns — the same ones the score deducted for.
  const windowOpens = opens.slice(-SCORE_WINDOW_OPENS);
  const windowEntries = sliceEntries(windowOpens);
  const windowScope = `(Measured over your last ${windowOpens.length} opens — the score window.)`;
  const disposition = dispositionSentence(windowEntries, windowScope);
  const tilt = tiltSentence(windowEntries, windowScope);
  const martingale = martingaleSentence(windowEntries, windowScope);
  const pace = paceSentence(windowEntries, windowScope);

  // Habit Score: rolling, over the window only — a grade the trader can
  // always win back from where they stand. Deductions and credits both
  // printed in full. The career layer rides along: patterns over the
  // opens that aged OUT of the window, at half price (see scoreFor).
  const careerOpens = opens.slice(0, Math.max(0, opens.length - SCORE_WINDOW_OPENS));
  const careerEntries = careerOpens.length ? sliceEntries(careerOpens, windowOpens[0].ts) : null;
  const score = scoreFor(windowEntries, windowOpens.length, careerEntries);
  if (score) {
    score.windowOpens = windowOpens.length;
    if (careerEntries && score.careerDeductions.length) {
      const careerScope = '(Measured over your earlier trades, before this window.)';
      const careerSentences = {
        'Disposition effect': dispositionSentence(careerEntries, careerScope),
        'Tilt window': tiltSentence(careerEntries, careerScope),
        'Martingale escalation': martingaleSentence(careerEntries, careerScope),
        'Pace break': paceSentence(careerEntries, careerScope),
      };
      for (const d of score.careerDeductions) d.sentence = careerSentences[d.type] || null;
    }
  }

  // You vs You: the most recent opens scored against the opens right
  // before them, same machinery both sides. Needs 6+ opens so each side
  // holds the 3-open minimum.
  let uvu = null;
  if (opens.length >= 6) {
    const priorCount = Math.min(10, Math.floor(opens.length / 2));
    const recentCount = Math.min(10, opens.length - priorCount);
    const priorOpens = opens.slice(opens.length - priorCount - recentCount, opens.length - recentCount);
    const recentOpens = opens.slice(opens.length - recentCount);
    const priorScore = scoreFor(sliceEntries(priorOpens, recentOpens[0].ts), priorOpens.length);
    const recentScore = scoreFor(sliceEntries(recentOpens), recentOpens.length);
    if (priorScore && recentScore) {
      uvu = {
        recent: recentScore.value, prior: priorScore.value,
        delta: recentScore.value - priorScore.value,
        recentCount, priorCount,
      };
    }
  }

  // Clean-trade streaks: the one positive measure. Current run of
  // flag-free opens, and the best run on record.
  let cleanStreak = 0;
  for (let i = opens.length - 1; i >= 0; i--) {
    if ((opens[i].flags || []).length) break;
    cleanStreak++;
  }
  let bestStreak = 0, runStreak = 0;
  for (const o of opens) {
    runStreak = (o.flags || []).length ? 0 : runStreak + 1;
    bestStreak = Math.max(bestStreak, runStreak);
  }

  // Plan fidelity — reported, never scored. Coverage: opens carrying a
  // stated reason or exit plan. Reason split: realized P&L grouped by
  // the reason category of the open that started each closed trade
  // (FIFO match per symbol). Exit verdicts: closes stamped at submit
  // time against their position's numeric exit plan. Quick flips:
  // exits within 5 minutes of entry.
  // "Stated a plan" means a plan: an exit plan, or the "Following my
  // plan" reason. Any other reason ("Gut feeling") is not a plan and
  // no longer counts (audit catch, 2026-12-03).
  const plannedOpens = opens.filter((e) =>
    (e.exitPlan || '').trim() || reasonCategory(e.reason) === 'plan').length;
  const unmatched = new Map();
  const splitMap = new Map();
  for (const e of state.log) {
    if (e.type === 'open') {
      const q = unmatched.get(e.symbol) || [];
      q.push(e);
      unmatched.set(e.symbol, q);
    } else if (e.type === 'close') {
      const q = unmatched.get(e.symbol) || [];
      const open = q.length ? q.shift() : null;
      // Closes stamped at submit time carry the exact category of the
      // position they sold from (partial sells make one open back
      // several closes, which FIFO alone would misattribute).
      const cat = e.openReasonCat || (open ? reasonCategory(open.reason) : 'unlabelled');
      const cur = splitMap.get(cat) || { category: cat, closed: 0, pnl: 0 };
      cur.closed++;
      cur.pnl += e.pnl || 0;
      splitMap.set(cat, cur);
    }
  }
  const reasonSplit = [...splitMap.values()];
  const judgedCloses = closes.filter((e) => e.planVerdict);
  const planVerdicts = {
    judged: judgedCloses.length,
    onPlan: judgedCloses.filter((e) => e.planVerdict === 'on plan').length,
    pastTarget: judgedCloses.filter((e) => e.planVerdict === 'past target').length,
    throughStop: judgedCloses.filter((e) => e.planVerdict === 'through stop').length,
    unstoppedLoss: judgedCloses.filter((e) => e.planVerdict === 'unstopped loss').length,
  };
  // Quick flips count FULL exits only: a partial sell inside 5 minutes
  // is trimming or taking profit, not a flip — you never left (audit
  // catch, 2026-12-03: a planned 50% sell seconds after entry was
  // counted as a flip).
  const timedCloses = closes.filter((e) => typeof e.holdMs === 'number');
  const fullExits = timedCloses.filter((e) => !e.sellPct || e.sellPct >= 100);
  const flipFlops = {
    count: fullExits.filter((e) => e.holdMs < 5 * 60 * 1000).length,
    total: fullExits.length,
  };
  // Exit style — measurable only because partial sells exist: of the
  // exits taken in profit, how many banked a piece and let the rest run
  // vs one-clipped the whole bag. Reported, never scored — a full exit
  // at a stated target is good trading, and the plan verdicts above
  // already judge exits against the trader's own plan. (Closes logged
  // before partial sells existed carry no sellPct and count as full,
  // which is what they were.)
  const winExits = closes.filter((e) => e.pnl > 0);
  const exitStyle = {
    winExits: winExits.length,
    partialWins: winExits.filter((e) => e.sellPct && e.sellPct < 100).length,
  };

  return {
    trades: opens.length,
    closed: closes.length,
    wins,
    losses,
    flats,
    winRate: (wins + losses) ? (wins / (wins + losses)) * 100 : null,
    realized: state.realized,
    flagsTotal,
    flagsByType,
    payoffRatio,
    turnover,
    cleanTrades,
    score,
    uvu,
    cleanStreak,
    bestStreak,
    plannedOpens,
    reasonSplit,
    planVerdicts,
    flipFlops,
    exitStyle,
    mix: tradeMixText(),
    disposition,
    tilt,
    martingale,
    pace,
  };
}

const REPORT_URL = 'https://paper-desk-tc1w.onrender.com/';

function reportToText() {
  const r = habitReport();
  const lines = ['UvU Trades — Habit Report'];
  lines.push(`Trades taken: ${r.trades} · Closed trades: ${r.closed} · Win rate: ${r.winRate == null ? '—' : Math.round(r.winRate) + '%'} (${r.wins}W · ${r.losses}L${r.flats ? ` · ${r.flats} flat` : ''}) · Realized P&L: ${fmtUsd(r.realized)}`);
  lines.push(`Payoff ratio: ${r.payoffRatio == null ? '—' : r.payoffRatio.toFixed(2)} · Turnover: ${r.turnover.toFixed(1)}× your starting account · Clean trades: ${r.cleanTrades} of ${r.trades}`);
  lines.push(r.score == null
    ? 'Habit score: not enough trades yet (3 minimum)'
    : `Habit score: ${r.score.value}/100`);
  if (r.score && r.trades > r.score.windowOpens) {
    lines.push(`(Score covers your last ${r.score.windowOpens} opens — older trades age out.)`);
  }
  if (r.score && r.score.deductions.length) {
    lines.push('Deductions: ' + r.score.deductions.map((d) => `${d.type} ×${d.count} — −${d.points}`).join('; '));
  }
  if (r.score && r.score.careerDeductions && r.score.careerDeductions.length) {
    lines.push('Career patterns (before this window, half price): ' +
      r.score.careerDeductions.map((d) => `${d.type} — −${d.points}`).join('; '));
  }
  if (r.score) {
    lines.push(r.score.credits.length
      ? 'Credits earned: ' + r.score.credits.map((c) => `${c.type} ×${c.count} — +${c.points}`).join('; ')
      : 'Credits earned: none yet');
    for (const c of r.score.credits) lines.push(`✓ ${c.type}: ${c.evidence}`);
  }
  if (r.uvu) {
    lines.push(`You vs You: last ${r.uvu.recentCount} opens scored ${r.uvu.recent} vs ${r.uvu.prior} for the ${r.uvu.priorCount} before (${r.uvu.delta >= 0 ? '+' : ''}${r.uvu.delta})`);
  }
  lines.push(`Clean-trade streak: ${r.cleanStreak} (best ${r.bestStreak})`);
  lines.push(r.flagsTotal
    ? `Habit flags fired: ${r.flagsTotal} across all your trades (${r.flagsByType.map((f) => `${f.type}: ${f.count}`).join(', ')})`
    : 'Habit flags fired: 0');
  if (r.mix) lines.push(r.mix);
  lines.push(`Came in with a plan (an exit plan, or "Following my plan") on ${r.plannedOpens} of ${r.trades} opens`);
  if (r.reasonSplit.length) {
    lines.push('Results by reason: ' + r.reasonSplit.map((s) => `${s.category}: ${s.closed} closed, ${fmtUsd(s.pnl)}`).join(' · '));
  }
  if (r.planVerdicts.judged) {
    lines.push(`Exit plans: ${r.planVerdicts.onPlan} of ${r.planVerdicts.judged} exits with a numeric plan landed on plan (${r.planVerdicts.pastTarget} ran past the target, ${r.planVerdicts.throughStop} fell through the stop${r.planVerdicts.unstoppedLoss ? `, ${r.planVerdicts.unstoppedLoss} lost with no stop in the plan` : ''})`);
  }
  // The desk's own plan executions, printed from the closes that
  // carry the note (Audit50 B2 moved the line out of the habit
  // flags into planNote; the re-check found this export never
  // actually printed it — now it does).
  for (const e of state.log) {
    if (e.type === 'close' && e.planNote) lines.push(`Plan: ${e.planNote}`);
  }
  if (r.flipFlops.total) {
    lines.push(`Quick flips: ${r.flipFlops.count} of ${r.flipFlops.total} full exits came within 5 minutes of entry (partial exits never count — trimming isn't a flip)`);
  }
  if (r.exitStyle.winExits) {
    lines.push(`Exit style: ${r.exitStyle.partialWins} of ${r.exitStyle.winExits} winning exits were partial (banked a piece, let the rest run); ${r.exitStyle.winExits - r.exitStyle.partialWins} sold the whole bag`);
  }
  if (r.disposition) lines.push(r.disposition);
  if (r.tilt) lines.push(r.tilt);
  if (r.martingale) lines.push(r.martingale);
  if (r.pace) lines.push(r.pace);
  lines.push(REPORT_URL);
  return lines.join('\n');
}

function renderReport() {
  const el = document.getElementById('habit-report');
  if (!el) return;
  const btn = document.getElementById('copy-report-btn');
  const r = habitReport();
  // The headline score also lives in the account stats at the top of
  // the page — the point of the app, visible before the token list.
  const scoreStat = document.getElementById('stat-score');
  if (scoreStat) scoreStat.textContent = r.score ? String(r.score.value) : '—';
  updateHero(r);
  if (btn) btn.disabled = r.trades === 0;
  if (!r.trades) {
    el.innerHTML = '<p class="muted">Make a few trades — your report builds itself from what you do.</p>';
    return;
  }
  const flagsLine = r.flagsTotal
    ? `Habit flags fired: <strong>${r.flagsTotal}</strong> across all your trades — ` +
      r.flagsByType.map((f) => `${esc(f.type)} ×${f.count}`).join(' · ')
    : 'Habit flags fired: <strong>0</strong> — nothing flagged yet.';
  const scoreHtml = r.score == null
    ? '<p>Habit score: not enough trades yet (3 minimum)</p>'
    : `<div class="report-score"><span class="label">Habit score</span><strong class="score-big">${r.score.value}</strong><span class="muted"> / 100</span></div>` +
      (r.trades > r.score.windowOpens
        ? `<p class="muted small">Score covers your last ${r.score.windowOpens} opens — older trades age out.</p>`
        : '') +
      (r.score.deductions.length
        ? `<p class="muted small">Deductions: ${r.score.deductions.map((d) => `${esc(d.type)} ×${d.count} — −${d.points}`).join(' · ')}</p>`
        : '<p class="muted small">Deductions: none — a clean sheet.</p>') +
      (r.score.careerDeductions && r.score.careerDeductions.length
        ? `<p class="muted small">Career patterns (before this window, half price): ${r.score.careerDeductions.map((d) => `${esc(d.type)} — −${d.points}`).join(' · ')}</p>`
        : '');
  const creditsHtml = r.score == null
    ? ''
    : r.score.credits.length
      ? `<div class="report-credits"><p class="small"><strong class="pos">What's working</strong></p>` +
        r.score.credits.map((c) => `<p class="small"><span class="pos">✓ ${esc(c.type)} ×${c.count} — +${c.points}</span><br><span class="muted">${esc(c.evidence)}</span></p>`).join('') +
        `<p class="muted small">Credits earned: +${r.score.creditPoints} — good habits win points back (up to +${CREDIT_POINTS_PER_TYPE_CAP} per habit, +${CREDIT_POINTS_TOTAL_CAP} in all, inside this window).</p></div>`
      : '<p class="muted small">What\'s working: no credits yet — followed plans, clean cuts and steady sizing earn points back.</p>';
  const uvuHtml = r.uvu
    ? `<p><strong>You vs You:</strong> last ${r.uvu.recentCount} opens <strong>${r.uvu.recent}</strong> · the ${r.uvu.priorCount} before <strong>${r.uvu.prior}</strong> · <strong class="${r.uvu.delta >= 0 ? 'pos' : 'neg'}">${r.uvu.delta >= 0 ? '+' : ''}${r.uvu.delta}</strong></p>`
    : '';
  const planHtml = `
    <p class="muted small">Clean-trade streak: ${r.cleanStreak} (best ${r.bestStreak})</p>
    <p class="muted small">Came in with a plan (an exit plan, or "Following my plan") on ${r.plannedOpens} of ${r.trades} opens</p>` +
    (r.reasonSplit.length
      ? `<p class="muted small">Results by reason: ${r.reasonSplit.map((s) => `${esc(s.category)}: ${s.closed} closed, <span class="${s.pnl >= 0 ? 'pos' : 'neg'}">${fmtUsd(s.pnl)}</span>`).join(' · ')}</p>`
      : '') +
    (r.planVerdicts.judged
      ? `<p class="muted small">Exit plans: ${r.planVerdicts.onPlan} of ${r.planVerdicts.judged} exits with a numeric plan landed on plan (${r.planVerdicts.pastTarget} past target, ${r.planVerdicts.throughStop} through stop${r.planVerdicts.unstoppedLoss ? `, ${r.planVerdicts.unstoppedLoss} lost with no stop in the plan` : ''})</p>`
      : '') +
    (r.flipFlops.total
      ? `<p class="muted small">Quick flips: ${r.flipFlops.count} of ${r.flipFlops.total} full exits came within 5 minutes of entry (partial exits never count — trimming isn't a flip)</p>`
      : '') +
    (r.exitStyle.winExits
      ? `<p class="muted small">Exit style: ${r.exitStyle.partialWins} of ${r.exitStyle.winExits} winning exits were partial — banked a piece and let the rest run; ${r.exitStyle.winExits - r.exitStyle.partialWins} sold the whole bag</p>`
      : '');
  el.innerHTML = `
    <div class="report-stats">
      <div class="stat"><span class="label">Trades taken</span><strong>${r.trades}</strong></div>
      <div class="stat"><span class="label">Closed trades</span><strong>${r.closed}</strong></div>
      <div class="stat"><span class="label">Win rate</span><strong>${r.winRate == null ? '—' : Math.round(r.winRate) + '%'}</strong></div>
      <div class="stat"><span class="label">Exits W · L · Flat</span><strong>${r.wins} · ${r.losses} · ${r.flats}</strong></div>
      <div class="stat"><span class="label">Realized P&amp;L</span><strong class="${r.realized >= 0 ? 'pos' : 'neg'}">${fmtUsd(r.realized)}</strong></div>
      <div class="stat"><span class="label">Payoff ratio</span><strong>${r.payoffRatio == null ? '—' : r.payoffRatio.toFixed(2)}</strong></div>
    </div>
    ${scoreHtml}
    ${creditsHtml}
    ${uvuHtml}
    <p>${flagsLine}</p>
    <p class="muted small">Clean trades: ${r.cleanTrades} of ${r.trades}</p>
    <p class="muted small">Turnover: ${r.turnover.toFixed(1)}× your starting account</p>
    ${planHtml}
    ${r.mix ? `<p class="muted small">${esc(r.mix)}</p>` : ''}
    ${r.disposition ? `<p class="pattern-line">${esc(r.disposition)}</p>` : ''}
    ${r.tilt ? `<p class="pattern-line">${esc(r.tilt)}</p>` : ''}
    ${r.martingale ? `<p class="pattern-line">${esc(r.martingale)}</p>` : ''}
    ${r.pace ? `<p class="pattern-line">${esc(r.pace)}</p>` : ''}`;
}

// The hero at the top of the page mirrors the report's headline
// numbers — the same computed score and You vs You, never a painted
// sample. The ring fills to the score; the bars are the two You vs
// You stretches on the same 0–100 scale. Called from renderReport,
// so it tracks every trade, sample load and reset.
const HERO_RING_CIRC = 364.4; // 2π × r=58, matches the SVG in index.html
function updateHero(r) {
  const num = document.getElementById('hero-score-num');
  if (!num) return;
  const note = document.getElementById('hero-score-note');
  const ring = document.getElementById('hero-ring-fill');
  if (r.score) {
    num.textContent = String(r.score.value);
    if (ring) ring.style.strokeDashoffset = String(HERO_RING_CIRC * (1 - r.score.value / 100));
    if (note) note.textContent = `−${r.score.deductionPoints} in deductions · +${r.score.creditPoints} in credits over your last ${r.score.windowOpens} opens. The full breakdown is in the report below.`;
  } else {
    num.textContent = '—';
    if (ring) ring.style.strokeDashoffset = String(HERO_RING_CIRC);
    if (note) note.textContent = r.trades
      ? 'Your score unlocks at 3 opens — keep trading, or load the sample history in the report below to see a full one.'
      : 'Make a few paper trades — or load the sample history in the report below — and your score appears here.';
  }
  const setBar = (barId, valId, v) => {
    const bar = document.getElementById(barId);
    const val = document.getElementById(valId);
    if (val) val.textContent = v == null ? '—' : String(v);
    if (bar) bar.style.width = v == null ? '0%' : `${v}%`;
  };
  setBar('hero-uvu-recent-bar', 'hero-uvu-recent', r.uvu ? r.uvu.recent : null);
  setBar('hero-uvu-prior-bar', 'hero-uvu-prior', r.uvu ? r.uvu.prior : null);
  const uvuNote = document.getElementById('hero-uvu-note');
  if (uvuNote) {
    uvuNote.textContent = r.uvu
      ? `Delta ${r.uvu.delta >= 0 ? '+' : ''}${r.uvu.delta} — the recent stretch grades ${r.uvu.delta >= 0 ? 'better' : 'worse'} than the one before it.`
      : 'You vs You unlocks at 6 opens — your recent stretch against the one before it.';
  }
  // The hero card carries the report's chips too: every deduction as
  // a flag chip with its points, every credit as a green chip — the
  // same per-type lines the report prints, never a painted sample.
  const flagChips = document.getElementById('hero-flag-chips');
  if (flagChips) {
    flagChips.innerHTML = r.score && r.score.deductions.length
      ? r.score.deductions.map((d) => `<span class="hchip hchip-flag">${esc(d.type)} ×${d.count} · −${d.points}</span>`).join('')
      : '';
  }
  const creditChips = document.getElementById('hero-credit-chips');
  if (creditChips) {
    creditChips.innerHTML = r.score && r.score.credits.length
      ? r.score.credits.map((c) => `<span class="hchip hchip-credit">✓ ${esc(c.type)} ×${c.count} · +${c.points}</span>`).join('')
      : '';
  }
  // The callout quotes the newest thing the engine caught inside the
  // score's window, in the flag's own words — the same text the trade
  // box showed before the trade was confirmed. Nothing caught, or no
  // score yet: the callout stays hidden rather than inventing one.
  const callout = document.getElementById('hero-callout');
  const calloutText = document.getElementById('hero-callout-text');
  if (callout && calloutText) {
    let caught = '';
    if (r.score) {
      const opens = state.log.filter((e) => e.type === 'open');
      const entries = sliceEntries(opens.slice(-SCORE_WINDOW_OPENS));
      for (let i = entries.length - 1; i >= 0 && !caught; i--) {
        const fl = entries[i].flags || [];
        if (fl.length) caught = fl[fl.length - 1];
      }
    }
    calloutText.textContent = caught;
    callout.classList.toggle('hidden', !caught);
  }
}

// The habit check lives INSIDE the trade box, above the confirm
// button — a banner at the top of the page sits under the modal
// overlay and is invisible at the only moment it matters (audit
// catch, 2026-12-03). Same element for buys and sells.
function showModalFlags(flags) {
  const banner = document.getElementById('modal-flags');
  if (!banner) return;
  if (!flags.length) { banner.classList.add('hidden'); banner.innerHTML = ''; return; }
  banner.innerHTML = '<strong>Habit check before you confirm:</strong><br>' + flags.map(esc).join('<br>');
  banner.classList.remove('hidden');
}

// ---------------- reason chips ----------------
// One-tap, optional reasons. At most one chip is selected; tapping the
// selected chip again clears it. A typed reason always wins over a chip.
const REASON_CHIPS = [
  { id: 'chip-plan', label: 'Following my plan' },
  { id: 'chip-news', label: 'News' },
  { id: 'chip-gut', label: 'Gut feeling' },
  { id: 'chip-trying', label: 'Just trying it' },
];
let selectedChip = ''; // label of the selected chip, '' = none

function renderChips() {
  for (const chip of REASON_CHIPS) {
    const el = document.getElementById(chip.id);
    if (!el) continue;
    const on = selectedChip === chip.label;
    el.classList.toggle('chip-on', on);
    el.dataset.pressed = on ? 'true' : 'false';
  }
}
function clearChip() { selectedChip = ''; renderChips(); }
for (const chip of REASON_CHIPS) {
  document.getElementById(chip.id).addEventListener('click', () => {
    selectedChip = selectedChip === chip.label ? '' : chip.label;
    renderChips();
  });
}

// ---------------- trading ----------------
const modal = document.getElementById('trade-modal');
const form = document.getElementById('trade-form');

// Live position-size readout: planned size as a % of the paper cash on hand.
// Reinforces the planned-size habit at the exact moment the size is typed.
function updateSizeHint() {
  const hint = document.getElementById('f-size-hint');
  if (document.getElementById('f-side').value === 'close') { hint.textContent = ''; return; }
  const size = parseFloat(document.getElementById('f-size').value);
  if (!(size > 0)) {
    hint.textContent = saveTradeBlockReason()
      ? saveTradeBlockReason()
      : `Paper cash available: ${fmtUsd(state.cash)}. Most planned trades risk a small slice of it.`;
    return;
  }
  // Same yardstick as the oversized flag: percent of the WHOLE account
  // (cash + open positions), with the line drawn at the same 20%
  // (audit catch, 2026-12-03: the hint used cash and warned at 50%,
  // the flag used equity and fired at 20% — two rulers, one trade).
  if (saveTradeBlockReason()) { hint.textContent = saveTradeBlockReason(); return; }
  const equity = accountEquity();
  const pct = equity > 0 ? (size / equity) * 100 : 0;
  hint.textContent = size > state.cash
    ? `⚠ That is more than your paper cash (${fmtUsd(state.cash)}).`
    : `= ${pct.toFixed(1)}% of your whole account (${fmtUsd(equity)} — cash + open positions).` +
      (pct > OVERSIZED_LINE * 100 ? ' Over the 20% oversized line: one trade that can sink the account.' : '');
  // With a size typed, the banner can also judge size-based flags
  // (sizing up after a loss) — still before the trade is confirmed.
  const coin = tradeCoin(document.getElementById('f-coin-id').value);
  if (coin) showModalFlags(computeOpenFlags(coin, Date.now(), size > 0 ? size : undefined));
}

let tradeBoxSession = 0;
function abandonTradeBox() {
  tradeBoxSession += 1;
  if (slotFetchAbort) slotFetchAbort.abort();
}

function openTradeModal(coinId) {
  const coin = tradeCoin(coinId);
  if (!coin) return;
  if (isStablecoin(coin)) {
    // Say why — a silent no-open reads as a dead button, worst of all
    // from a search result (audit round 4).
    alert('This is a stablecoin pegged to $1, so there is nothing to paper-trade.');
    return;
  }
  abandonTradeBox();
  form.reset();
  clearChip();
  document.getElementById('f-coin-id').value = coin.id;
  document.getElementById('f-side').value = 'open';
  document.getElementById('f-coin-label').value = `${coin.name} (${coin.symbol.toUpperCase()}) @ ${fmtPrice(coin.current_price)}`;
  document.getElementById('trade-title').textContent = `Paper buy — ${coin.name}`;
  document.getElementById('trade-submit').textContent = 'Confirm paper buy';
  document.getElementById('f-size-wrap').style.display = '';
  document.getElementById('f-size-chips').style.display = '';
  document.getElementById('f-size').disabled = false; // the sell box disables it; buying needs it live
  document.getElementById('f-sell-wrap').classList.add('hidden');
  setExitLock(false);
  showLegacyPlan('');
  updateSizeHint();
  // Surface habit flags BEFORE the trade can be confirmed — that's the point.
  showModalFlags(computeOpenFlags(coin, Date.now()));
  updateRiskWarning(); // RugCheck warning rides alongside, in its own line
  ensureRiskFor(coin.id); // …and if this token's risk was never loaded, fetch it now
  modal.classList.remove('hidden');
}

// ---------------- partial sells ----------------
// The close modal sells a chosen percentage of the position — quick
// presets (25/50/75/100) or a typed amount — so a trader can take
// profit in pieces instead of one-clipping the whole bag. The box
// OPENS on 50% — a trim — because the default shouldn't be the
// irreversible choice; selling everything is one deliberate tap away
// (audit catch, 2026-12-03). Exit style only became measurable once
// this existed: you can't judge how someone sells until selling in
// pieces is actually possible.
let sellPct = 50;

function setSellPct(pct, fromInput) {
  const v = Number(pct);
  if (!Number.isInteger(v) || v < 1 || v > 100) return; // whole percents only, never rounded
  sellPct = v;
  const input = document.getElementById('f-sell-pct');
  if (input && !fromInput) input.value = String(sellPct);
  form.querySelectorAll('.sell-pct').forEach((b) =>
    b.classList.toggle('chip-on', Number(b.dataset.pct) === sellPct));
  updateSellSummary();
}
// The box holds no valid percent (blank, not whole, under 1, over
// 100): no chip claims a selection and the summary makes no claim.
function markSellInvalid() {
  form.querySelectorAll('.sell-pct').forEach((b) => b.classList.remove('chip-on'));
  const el = document.getElementById('f-sell-summary');
  if (el) el.textContent = '';
}

function currentClosePosition() {
  if (document.getElementById('f-side').value !== 'close') return null;
  return state.positions.find((x) => x.id === document.getElementById('f-coin-id').value) || null;
}

function updateSellSummary() {
  const el = document.getElementById('f-sell-summary');
  if (!el) return;
  const p = currentClosePosition();
  if (!p) { el.textContent = ''; return; }
  const { now } = positionValue(p);
  const qtyFmt = (q) => q.toLocaleString('en-US', { maximumFractionDigits: 6 });
  if (sellPct >= 100) {
    el.textContent = `Selling the whole position: ${qtyFmt(p.qty)} ${p.symbol.toUpperCase()} ≈ ${fmtUsd(p.qty * now)}.`;
  } else {
    const sellQty = p.qty * (sellPct / 100);
    el.textContent = `Selling ${sellPct}%: ${qtyFmt(sellQty)} ${p.symbol.toUpperCase()} ≈ ${fmtUsd(sellQty * now)} — ${qtyFmt(p.qty - sellQty)} stays open.`;
  }
}

form.querySelectorAll('.sell-pct').forEach((b) =>
  b.addEventListener('click', () => setSellPct(Number(b.dataset.pct))));
// Buy-size preset chips (gap audit Tier 0, speed pack): one tap fills
// the size box — the pre-trade flags and the confirm flow still run
// exactly as for a typed size; a chip is a keyboard shortcut, not a
// shortcut around the habit check.
function setSizeUsd(usd) {
  const el = document.getElementById('f-size');
  if (!el || !(usd > 0)) return;
  // Round DOWN to the cent, never up (Audit50 S6): the All-cash chip
  // on $9,850.126 used to fill $9,850.13 — a size the account does
  // not have, refused at confirm. A chip fill never exceeds the
  // amount it was computed from. The epsilon keeps float edges
  // honest (re-check N-S6): 0.29 stored as 28.999… cents used to
  // floor to $0.28 — a cent UNDER, safe but wrong. The step-down
  // under it is load-bearing, not decorative (final check F1): a
  // post-trade balance can sit a hair UNDER a cent (…109999999999)
  // while its ×100 lands a hair OVER the cent integer, so the
  // floored fill names a cent the account does not have and the
  // confirm refuses it. Drop one whole cent, in integer cents so
  // the fill string stays clean — never a fraction of a cent over.
  const cents = Math.floor(usd * 100 + 1e-9);
  let v = cents / 100;
  if (v > usd) v = (cents - 1) / 100;
  el.value = String(v);
  updateSizeHint();
}
form.querySelectorAll('.size-chip').forEach((b) =>
  b.addEventListener('click', () => {
    if (b.dataset.usd) setSizeUsd(Number(b.dataset.usd));
    else if (b.dataset.pctOfCash) setSizeUsd(state.cash * Number(b.dataset.pctOfCash) / 100);
  }));
const sellPctInput = document.getElementById('f-sell-pct');
if (sellPctInput) {
  sellPctInput.addEventListener('input', () => {
    const v = Number(sellPctInput.value);
    // Typing is never rewritten and never clamped: the box may sit
    // empty or out of range mid-edit. Only a WHOLE percent from 1 to
    // 100 moves the chips and the summary — 99.5 lights nothing and
    // claims nothing; it is never rounded up to a whole-position
    // sale. Confirm re-reads the box under the same rule.
    if (Number.isInteger(v) && v >= 1 && v <= 100) setSellPct(v, true);
    else markSellInvalid();
  });
}

// The sell box judges the exit BEFORE it happens, same as the buy
// box: close flags (sold the bottom) render into the modal, above the
// confirm button, instead of being recorded silently at submit.
function updateSellFlags() {
  const p = currentClosePosition();
  if (!p) { showModalFlags([]); return; }
  const { now } = positionValue(p);
  showModalFlags(computeCloseFlags(p, now));
}

// Backstop for the trade box (the Sell button itself is disabled
// with the reason on it — see renderPositions): a sell needs a fresh
// price, or the fill — and the realized P&L — would be invented.
function sellBlockReason(p) {
  const a = sellAvailability(p);
  return a.ok ? null : a.reason;
}

// Lock (sell) or unlock (buy) the two plan boxes.
function setExitLock(locked) {
  ['f-exit-target', 'f-exit-stop', 'f-exit-trail'].forEach((id) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.readOnly = locked;
    el.setAttribute('aria-readonly', locked ? 'true' : 'false');
  });
  const note = document.getElementById('f-exit-lock');
  if (note) note.classList.toggle('hidden', !locked);
  const heading = document.getElementById('f-exit-heading');
  if (heading) heading.textContent = locked
    ? 'Exit plan (set at buy)'
    : 'Exit plan (optional) — where do you take profit / cut the loss?';
}

// A record from before the number boxes: written text, no numbers.
function isLegacyPlan(rec) {
  return !!(rec && String(rec.exitPlan || '').trim() && rec.exitTarget == null && rec.exitStop == null && rec.exitTrail == null);
}
function showLegacyPlan(text) {
  const el = document.getElementById('f-exit-legacy');
  if (!el) return;
  el.textContent = text ? `Written plan from before the number boxes: "${text}" — kept in the log as written, not graded.` : '';
  el.classList.toggle('hidden', !text);
}

function closePosition(positionId) {
  const p = state.positions.find((x) => x.id === positionId);
  if (!p) return;
  const saveBlocked = saveTradeBlockReason();
  if (saveBlocked) { alert(saveBlocked); return; }
  const blocked = sellBlockReason(p);
  if (blocked) { alert(blocked); return; }
  abandonTradeBox();
  const { now, pnl } = positionValue(p);
  // Closing also goes through the log (the reason stays optional, as on opens).
  document.getElementById('f-coin-id').value = p.id; // position id in close mode
  document.getElementById('f-side').value = 'close';
  document.getElementById('f-coin-label').value = `${p.name} (${p.symbol.toUpperCase()}) @ ${fmtPrice(now)} · P&L ${fmtUsd(pnl)}`;
  document.getElementById('trade-title').textContent = `Sell — ${p.name}`;
  document.getElementById('trade-submit').textContent = 'Confirm sale';
  document.getElementById('f-size-wrap').style.display = 'none';
  document.getElementById('f-size-chips').style.display = 'none';
  document.getElementById('f-sell-wrap').classList.remove('hidden');
  setSellPct(50);
  document.getElementById('f-size').value = Math.round(p.qty * p.entryPrice);
  // The size field is hidden in the sell box and the sale never reads
  // it — but it is still required with min 1, and a leftover position
  // worth under $1 rounds its cost to 0, which made the browser
  // silently refuse the submit. Disabled fields skip validation, so
  // the sell box disables it; the buy box enables it again.
  document.getElementById('f-size').disabled = true;
  form.querySelector('#f-reason').value = '';
  // The exit plan travels with the position into the sell box (audit
  // catch, 2026-12-03: the sell box used to wipe it, so the log showed
  // "Exit plan: —" while the report judged the exit against the plan —
  // the two disagreed). The two numbers travel the same way, but LOCKED:
  // the plan stated on the open is what the sale is judged against, and
  // a plan cannot be added or changed at the moment of sale. The boxes
  // are read-only here, and runConfirm ignores them anyway and reads the
  // numbers stored on the position. A blank box means none stated.
  // A position opened before the number boxes may carry only a written
  // plan: it is shown as written and never graded by guessing.
  form.querySelector('#f-exit-target').value = p.exitTarget != null ? String(Number((p.exitTarget * 100).toFixed(4))) : '';
  form.querySelector('#f-exit-stop').value = p.exitStop != null ? String(Number((Math.abs(p.exitStop) * 100).toFixed(4))) : '';
  const trailBox = form.querySelector('#f-exit-trail');
  if (trailBox) trailBox.value = p.exitTrail != null ? String(Number((p.exitTrail * 100).toFixed(4))) : '';
  setExitLock(true);
  showLegacyPlan(isLegacyPlan(p) ? p.exitPlan : '');
  clearChip();
  updateSizeHint();
  updateSellFlags();
  modal.classList.remove('hidden');
}

let confirmInFlight = false;
form.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  // One confirm, one trade (audit round 5): the handler waits on the
  // slot fetch before it writes anything, and an unlocked button let
  // a second click spend or sell twice. The flag is set BEFORE the
  // wait and cleared on every way out — refusals included — by the
  // finally, so a refused trade never locks the next real one.
  if (confirmInFlight) return;
  confirmInFlight = true;
  const submitBtn = document.getElementById('trade-submit');
  submitBtn.disabled = true;
  try {
    await runConfirm();
  } finally {
    confirmInFlight = false;
    submitBtn.disabled = false;
  }
});

async function runConfirm() {
  const session = tradeBoxSession;
  // A save whose cash or account cannot be read takes no trade (fix 43).
  const saveBlockedAtStart = saveTradeBlockReason();
  if (saveBlockedAtStart) { alert(saveBlockedAtStart); return; }
  const side = document.getElementById('f-side').value;
  // The reason is optional: typed text wins, then the selected chip,
  // then an honest empty string. Habits are measured from behavior.
  const reason = document.getElementById('f-reason').value.trim() || selectedChip;
  // Buy: the plan comes from the two boxes (refused if not plain
  // percents). Sell: the boxes are ignored — the plan is the one stored
  // on the position, so no edit to the page can change the verdict.
  let exitTarget = null;
  let exitStop = null;
  let exitTrail = null;
  if (side === 'open') {
    const exitNums = readExitNumbers();
    if (exitNums.error) { alert(exitNums.error); return; }
    exitTarget = exitNums.target;
    exitStop = exitNums.stop;
    exitTrail = exitNums.trail;
  } else {
    const held = state.positions.find((x) => x.id === document.getElementById('f-coin-id').value);
    if (held) {
      exitTarget = held.exitTarget != null && Number.isFinite(held.exitTarget) ? held.exitTarget : null;
      exitStop = held.exitStop != null && Number.isFinite(held.exitStop) ? held.exitStop : null;
      exitTrail = held.exitTrail != null && Number.isFinite(held.exitTrail) ? held.exitTrail : null;
    }
  }
  let exitPlan = exitPlanText(exitTarget, exitStop, exitTrail);
  const now = Date.now();
  // Coin, size, and sell percentage are read BEFORE the slot wait.
  // Cancel, Escape, an outside click, or opening another box bumps
  // tradeBoxSession, and a changed session writes nothing.
  const boxId = document.getElementById('f-coin-id').value;
  const sizeUsd = parseFloat(document.getElementById('f-size').value);
  // The sell percent is read from the BOX at Confirm (typing is never
  // clamped or rewritten, so this is where the range is enforced):
  // blank, under 1, or over 100 writes no trade.
  let pctSoldAtConfirm = sellPct;
  if (side === 'close') {
    const pctRaw = Number(document.getElementById('f-sell-pct').value);
    if (!Number.isInteger(pctRaw) || pctRaw < 1 || pctRaw > 100) {
      alert('Enter a whole sell percent from 1 to 100, or tap one of the percent chips.');
      return;
    }
    pctSoldAtConfirm = pctRaw;
  }
  // The slot stamped on this trade is the reading returned at confirm.
  // The server can answer from a cache up to about 30 seconds old.
  // A failed or timed-out fetch leaves the stamp blank.
  const slotReading = await fetchSlotAtConfirm();
  if (session !== tradeBoxSession) return;
  const slotAtConfirm = slotReading.slot;
  const slotCached = slotReading.cached;
  // Checked again after the wait, before cash or positions change.
  const saveBlocked = saveTradeBlockReason();
  if (saveBlocked) { alert(saveBlocked); return; }

  if (side === 'open') {
    const coinId = boxId;
    const coin = tradeCoin(coinId);
    // No silent refusals (audit round 3): if the coin fell out of the
    // price list while the box was open, or prices are placeholders,
    // the buy says why instead of just not happening.
    if (!coin) { alert('That token is not in the current price list anymore — refresh prices and pick it again.'); return; }
    if (marketsStubbed) { alert(marketsArePlaceholders
      ? 'Prices are placeholders right now (the live feed is unreachable), so buys are paused — a fill at a placeholder price would fake the trade. Hit Refresh prices and try again.'
      : 'The live feed returned placeholder prices, so buys are paused. The prices shown are the last good ones. Hit Refresh prices and try again.'); return; }
    if (!priceOf(coin.id).fresh) { alert(`No fresh price for ${coin.name} right now — the prices on screen are the last good ones and too old to trade on, so buys are paused until a live price lands. Hit Refresh prices and try again.`); return; }
    if (!(sizeUsd > 0)) return;
    if (sizeUsd > state.cash) { alert(`Not enough paper cash — you have ${fmtUsd(state.cash)}.`); return; }
    const flags = computeOpenFlags(coin, now, sizeUsd);
    const qty = sizeUsd / coin.current_price;
    const spark = sparkPrices(coin);
    const weekHigh = spark.length ? Math.max(...spark) : null;
    const weekLow = spark.length ? Math.min(...spark) : null;
    // Buying a token you already hold ADDS to that position (audit
    // catch, 2026-12-03: a second buy used to open a duplicate row).
    // Quantity sums and the entry price blends to the weighted
    // average. Each buy is its own LOT (its own time and size) — hold
    // time is later measured from the lots actually sold. The
    // position keeps the FIRST exit plan stated for it: an add's plan
    // lives on the add's own log line and does not overwrite the
    // position's (audit round 3).
    const existing = state.positions.find((x) => x.coinId === coin.id);
    if (existing) {
      existing.entryPrice = (existing.qty * existing.entryPrice + sizeUsd) / (existing.qty + qty);
      existing.qty += qty;
      if (reason) existing.reason = reason;
      if (weekHigh != null) { existing.weekHigh = weekHigh; existing.weekLow = weekLow; }
      existing.lastPrice = coin.current_price;
      if (!Array.isArray(existing.lots) || !existing.lots.length) {
        existing.lots = [{ ts: existing.openedAt, qty: existing.qty - qty, price: existing.entryPrice }];
      }
      existing.lots.push({ ts: now, qty, price: coin.current_price });
    } else {
      state.positions.push({
        id: 'pos_' + now.toString(36) + Math.floor(Math.random() * 1e6).toString(36), coinId: coin.id, symbol: coin.symbol, name: coin.name,
        qty, entryPrice: coin.current_price, openedAt: now, reason, exitPlan, exitTarget, exitStop, exitTrail, flags,
        weekHigh, weekLow, lastPrice: coin.current_price, lastPriceAt: now,
        peakPrice: coin.current_price, // the trailing stop's high-water mark, from entry
        lots: [{ ts: now, qty, price: coin.current_price }],
      });
    }
    state.cash -= sizeUsd;
    state.log.push({ ts: now, type: 'open', coinId: coin.id, symbol: coin.symbol, name: coin.name, sizeUsd, price: coin.current_price, reason, exitPlan, exitTarget, exitStop, exitTrail, flags, slot: slotAtConfirm, slotCached, wallet: walletKey });
  } else {
    const p = state.positions.find((x) => x.id === boxId);
    if (!p) return;
    const blocked = sellBlockReason(p); // prices may have moved/failed while the box was open
    if (blocked) { alert(blocked); return; }
    const { now: priceNow } = positionValue(p);
    // Partial sell: sell sellPct% of the bag (100% = the whole position,
    // the historical close). The remainder stays open at the same entry.
    const pctSold = Math.min(100, Math.max(1, pctSoldAtConfirm));
    const sellQty = pctSold >= 100 ? p.qty : p.qty * (pctSold / 100);
    const proceeds = sellQty * priceNow;
    const pnl = (priceNow - p.entryPrice) * sellQty;
    const closeFlags = computeCloseFlags(p, priceNow);
    state.cash += proceeds;
    state.realized += pnl;
    state.lastCloseByCoin[p.coinId] = { ts: now, pnl, sizeUsd: sellQty * p.entryPrice };
    state.lastClose = { ts: now, pnl, sizeUsd: sellQty * p.entryPrice }; // entry size of the part sold, for the sizing-up check
    if (pctSold >= 100) {
      // Only a FULL exit arms rapid re-entry — a partial sell never
      // left the position.
      state.lastFullCloseByCoin[p.coinId] = { ts: now, pnl };
    }
    // Judged against the plan stored on the position (the same numbers
    // the log entry below carries) — one source, no disagreement.
    // Old positions with only a written plan: the close carries the
    // written text as recorded and gets no verdict.
    if (exitTarget == null && exitStop == null && isLegacyPlan(p)) exitPlan = String(p.exitPlan).trim();
    const planVerdict = planVerdictFor(exitTarget, exitStop, p.entryPrice ? pnl / (sellQty * p.entryPrice) : 0,
      exitTrail, { trailFloorFrac: trailFloorFracOf(p) });
    // Hold time comes from the LOTS this sale actually consumed,
    // first-in first-out, quantity-weighted: a quick exit after a
    // later add reads as quick when most of what sold was bought
    // minutes ago (audit round 3). Legacy positions without lots
    // synthesize one from their first entry.
    if (!Array.isArray(p.lots) || !p.lots.length) p.lots = [{ ts: p.openedAt, qty: p.qty, price: p.entryPrice }];
    let toConsume = sellQty;
    let weightedHold = 0;
    while (toConsume > 1e-12 && p.lots.length) {
      const lot = p.lots[0];
      const take = Math.min(lot.qty, toConsume);
      weightedHold += take * (now - lot.ts);
      lot.qty -= take;
      toConsume -= take;
      if (lot.qty <= 1e-12) p.lots.shift();
    }
    const holdMs = sellQty > 0 ? weightedHold / sellQty : now - p.openedAt;
    state.log.push({ ts: now, type: 'close', coinId: p.coinId, symbol: p.symbol, name: p.name, sizeUsd: proceeds, price: priceNow, reason, exitPlan, exitTarget, exitStop, exitTrail, pnl, holdMs, flags: closeFlags, planVerdict, sellPct: pctSold, openReasonCat: reasonCategory(p.reason), slot: slotAtConfirm, slotCached, wallet: walletKey });
    if (pctSold >= 100) {
      state.positions = state.positions.filter((x) => x.id !== p.id);
    } else {
      p.qty -= sellQty;
    }
  }

  state.lastTradeAt = now;
  save('trade');
  modal.classList.add('hidden');
  showModalFlags([]);
  renderAccount(); renderPositions(); renderLog();
}

document.getElementById('copy-report-btn').addEventListener('click', async () => {
  const btn = document.getElementById('copy-report-btn');
  const text = reportToText();
  let ok = false;
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard &&
        typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      ok = true;
    }
  } catch { /* clipboard API refused — fall through to the textarea path */ }
  if (!ok) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      if (typeof ta.select === 'function') ta.select();
      if (typeof document.execCommand === 'function') ok = document.execCommand('copy');
      ta.remove();
    } catch { ok = false; }
  }
  if (ok) {
    btn.textContent = 'Copied!';
    setTimeout(() => { btn.textContent = 'Copy report'; }, 1500);
  }
});
document.getElementById('export-json-btn').addEventListener('click', () => {
  if (!state.log.length) return;
  downloadFile(`decision-log-${exportStamp()}.json`, logToJson(), 'application/json');
});
document.getElementById('export-csv-btn').addEventListener('click', () => {
  if (!state.log.length) return;
  downloadFile(`decision-log-${exportStamp()}.csv`, logToCsv(), 'text/csv');
});
document.getElementById('f-size').addEventListener('input', updateSizeHint);
document.getElementById('trade-cancel').addEventListener('click', () => {
  abandonTradeBox();
  modal.classList.add('hidden'); showModalFlags([]);
});
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (!modal.classList.contains('hidden')) {
    abandonTradeBox();
    modal.classList.add('hidden'); showModalFlags([]);
  }
  if (resetModal && !resetModal.classList.contains('hidden')) {
    resetModal.classList.add('hidden');
  }
});
modal.addEventListener('click', (e) => {
  if (e.target === modal) {
    abandonTradeBox();
    modal.classList.add('hidden'); showModalFlags([]);
  }
});
document.getElementById('refresh-btn').addEventListener('click', loadMarkets);
document.getElementById('token-search').addEventListener('input', () => {
  renderScreener();
  // Debounced global search: the loaded 100 filters instantly above;
  // CoinGecko's own index answers for everything past it — the actual
  // long tail (audit round 3).
  clearTimeout(searchTimer);
  const q = document.getElementById('token-search').value.trim();
  // The results box belongs to the query that produced it. The moment
  // the query changes, the old results come down and the box shows a
  // searching state instead — a slow answer must never leave the
  // PREVIOUS query's tokens standing under the new one (walk catch,
  // 2026-12-12: "zzzqqq" displayed Solana tokens for ~15 s).
  if (q !== searchBoxQuery) {
    searchBoxQuery = q;
    searchSeq += 1; // any in-flight answer for the old query is orphaned now
    showSearchState(q);
  }
  searchTimer = setTimeout(() => runGlobalSearch(q), 350);
});
let searchTimer = null;
// The query the search-results box currently speaks for (results,
// searching state, or hidden). Compared against the live input so a
// changed query retires the old box immediately, not on response.
let searchBoxQuery = '';
function showSearchState(q) {
  const box = document.getElementById('search-results');
  if (!box) return;
  if (!q || q.length < 2) { box.classList.add('hidden'); box.innerHTML = ''; return; }
  box.innerHTML = '<p class="muted small">Searching beyond the top 100…</p>';
  box.classList.remove('hidden');
}
// Every search call takes the next sequence number — including the
// short-query calls that just clear the box. A response (or an error)
// that comes back after a newer call started changes nothing, so a
// slow "pepe" can never overwrite the "gusd" results on screen.
let searchSeq = 0;
async function runGlobalSearch(q) {
  const mySeq = ++searchSeq;
  const box = document.getElementById('search-results');
  if (!box) return;
  if (!q || q.length < 2) { box.classList.add('hidden'); box.innerHTML = ''; return; }
  // However the search was triggered, the box enters its searching
  // state before the fetch — never stale results under a new query.
  if (searchBoxQuery !== q) searchBoxQuery = q;
  showSearchState(q);
  try {
    const res = await fetchWithTimeout('/api/search?q=' + encodeURIComponent(q));
    if (!res.ok) throw new Error('search failed');
    const d = await res.json();
    if (mySeq !== searchSeq || searchBoxQuery !== q) return; // a newer search owns the box now
    const results = (d.results || []).filter((r) => !markets.find((mk) => mk.id === r.id));
    if (!results.length) { box.classList.add('hidden'); box.innerHTML = ''; return; }
    box.innerHTML = '<p class="muted small">Beyond the top 100 — live from CoinGecko search:</p>' + results.map((r) =>
      `<div class="search-row"><span>${r.thumb ? `<img class="search-thumb" src="${esc(r.thumb)}" alt="" width="18" height="18" loading="lazy"> ` : ''}<strong>${esc(r.name)}</strong> <span class="muted">${esc((r.symbol || '').toUpperCase())}</span>${r.market_cap_rank ? ` <span class="muted small">· rank #${r.market_cap_rank}</span>` : ''}</span>${isStablecoin({ id: r.id, symbol: r.symbol })
        ? '<span class="muted small">Stablecoin — pegged to $1, nothing to trade</span>'
        : `<button type="button" class="btn btn-small" data-search-buy="${esc(r.id)}">Paper buy</button>`}</div>`).join('');
    box.classList.remove('hidden');
    box.querySelectorAll('[data-search-buy]').forEach((b) =>
      b.addEventListener('click', () => buySearchResult(b.dataset.searchBuy)));
  } catch { if (mySeq === searchSeq && searchBoxQuery === q) { box.classList.add('hidden'); box.innerHTML = ''; } }
}
async function buySearchResult(coinId) {
  try {
    const res = await fetchWithTimeout('/api/markets?ids=' + encodeURIComponent(coinId));
    if (!res.ok) throw new Error('price fetch failed');
    const payload = await res.json();
    const coin = (payload.markets || [])[0];
    if (!coin || payload.stubbed) { alert('Could not load a live price for that token — try again in a moment.'); return; }
    bookWrite(coin);
    searchCoins[coin.id] = coin; // tradeable + priced, but never in the screener's list
    openTradeModal(coin.id);
  } catch { alert('Could not load a live price for that token — check your connection and try again.'); }
}
const screenerMoreBtn = document.getElementById('screener-more');
if (screenerMoreBtn) screenerMoreBtn.addEventListener('click', showMoreScreener);
// The ecosystem toggle is a pure view filter over the loaded list —
// flipping it re-renders, it never refetches (see visibleMarkets).
document.getElementById('solana-toggle').addEventListener('change', renderScreener);
document.getElementById('watch-toggle').addEventListener('change', renderScreener);
for (const [viewId, sort] of [['view-cap', 'cap'], ['view-gainers', 'gainers'], ['view-losers', 'losers']]) {
  const viewBtn = document.getElementById(viewId);
  if (!viewBtn) continue;
  viewBtn.addEventListener('click', () => {
    screenerSort = sort;
    for (const otherId of ['view-cap', 'view-gainers', 'view-losers']) {
      const o = document.getElementById(otherId);
      if (o) o.classList.toggle('chip-on', otherId === viewId);
    }
    screenerShown = SCREENER_PAGE;
    renderScreener();
  });
}
// Reset is a two-step: the button opens the confirmation, and only
// the confirmation's own Reset button wipes. One click on the desk
// must never be enough to erase positions, log and score (walk
// catch, 2026-12-12 — the old native confirm() read as no
// confirmation at all in the walker's browser).
const resetModal = document.getElementById('reset-modal');
document.getElementById('reset-btn').addEventListener('click', () => {
  // In sample mode Reset is the exit door, not a wipe: it restores
  // the desk that was saved when the sample was loaded.
  if (state.sample === true) { exitSample(); return; }
  resetModal.classList.remove('hidden');
});
document.getElementById('reset-cancel').addEventListener('click', () => {
  resetModal.classList.add('hidden');
});
document.getElementById('reset-confirm').addEventListener('click', () => {
  resetModal.classList.add('hidden');
  state = defaultState(); save('reset');
  renderAccount(); renderPositions(); renderLog();
});
resetModal.addEventListener('click', (e) => {
  if (e.target === resetModal) resetModal.classList.add('hidden');
});

// ---------------- sample history ----------------
// A scripted week of paper trading (24 opens, 17 closes) so a
// first-time visitor can see a full Habit Report — score, deductions,
// credits, You vs You, patterns — without making two dozen trades first. It is
// built by REPLAYING the script through the same flag engine and the
// same state mutations a real confirm performs (computeOpenFlags /
// computeCloseFlags / planVerdictFor, cash and lots and last-close
// trackers updated exactly as in runConfirm), against scripted market
// snapshots. Every flag text and deduction in the report is therefore
// the engine's own output, and the prices — plausible for each token —
// are self-consistent inside the log's math: cash, realized P&L and
// hold times all foot. The account is marked (state.sample) and the
// Habit Report card says so. The sample is a MODE, never a
// replacement: loading it first saves the visitor's real desk under
// deskBackupKey(), and leaving it — the Back to my desk button, or
// Reset while the sample is up — restores that desk exactly and
// throws the sample session's own trades away with it.
const SAMPLE_COINS = {
  bitcoin:      { symbol: 'BTC',  name: 'Bitcoin',       start: 98500,  chg: 1.0, spark: [93000, 104500] },
  solana:       { symbol: 'SOL',  name: 'Solana',        start: 142.50, chg: 1.6, spark: [128, 172] },
  ethereum:     { symbol: 'ETH',  name: 'Ethereum',      start: 3120,   chg: 1.4, spark: [2980, 3520] },
  'avalanche-2': { symbol: 'AVAX', name: 'Avalanche',     start: 38.20,  chg: 1.2, spark: [33.5, 41] },
  chainlink:    { symbol: 'LINK', name: 'Chainlink',     start: 21.80,  chg: 1.5, spark: [19.5, 24.1] },
  polkadot:     { symbol: 'DOT',  name: 'Polkadot',      start: 7.15,   chg: 0.6, spark: [6.55, 7.9] },
  uniswap:      { symbol: 'UNI',  name: 'Uniswap',       start: 13.20,  chg: 0.9, spark: [11.8, 14.2] },
  near:         { symbol: 'NEAR', name: 'Near Protocol', start: 5.30,   chg: 1.1, spark: [4.9, 5.9] },
  aave:         { symbol: 'AAVE', name: 'Aave',          start: 168,    chg: 1.8, spark: [152, 184] },
  dogecoin:     { symbol: 'DOGE', name: 'Dogecoin',      start: 0.31,   chg: 2.2, spark: [0.27, 0.36] },
  ripple:       { symbol: 'XRP',  name: 'XRP',           start: 2.28,   chg: 1.7, spark: [2.02, 2.38] },
  cardano:      { symbol: 'ADA',  name: 'Cardano',       start: 0.94,   chg: 1.0, spark: [0.88, 1.02] },
};
// The week, in order. `at` is minutes after the first trade. The early
// trades are the messy ones (a revenge trade six minutes after a losing
// close, a tilt burst, a martingale ladder, a herd buy); the later
// stretch is cleaner, so You vs You shows a trader improving.
const SAMPLE_SCRIPT = [
  { at: 0,    open: 'solana',      price: 142.50, size: 1200, target: 20, stop: 10, reason: 'Following my plan', chg: 2.1 },
  { at: 40,   close: 'solana',     price: 168.90, pct: 100 },
  { at: 180,  open: 'avalanche-2', price: 38.20,  size: 900,  chg: 3.0 },
  { at: 480,  close: 'avalanche-2', price: 35.10, pct: 100 },
  { at: 486,  open: 'avalanche-2', price: 35.60,  size: 1500, reason: 'Gut feeling', chg: -1.5, spark: [32.4, 38.6] },
  { at: 2046, close: 'avalanche-2', price: 33.40, pct: 100 },
  { at: 2050, open: 'chainlink',   price: 22.40,  size: 1900, chg: 15.5, btc: 1.0 },
  { at: 2230, open: 'ethereum',    price: 3120,   size: 1100, target: 25, stop: 12, reason: 'Following my plan', chg: 1.8 },
  { at: 2410, close: 'chainlink',  price: 20.10,  pct: 100 },
  { at: 2418, open: 'uniswap',     price: 13.20,  size: 350,  chg: 0.5 },
  { at: 2425, open: 'near',        price: 5.30,   size: 420,  chg: 1.2 },
  { at: 2434, open: 'aave',        price: 168,    size: 500,  reason: 'Gut feeling', chg: 2.4 },
  { at: 2600, open: 'polkadot',    price: 7.15,   size: 700,  reason: 'News', chg: 0.8 },
  { at: 2620, close: 'near',       price: 6.05,   pct: 100 },
  { at: 2974, close: 'aave',       price: 159.30, pct: 100 },
  { at: 2986, open: 'bitcoin',     price: 97400,  size: 300,  chg: 0.9 },
  { at: 3346, close: 'bitcoin',    price: 95900,  pct: 100 },
  { at: 3355, open: 'ethereum',    price: 3260,   size: 520,  chg: 2.2 },
  { at: 3400, close: 'uniswap',    price: 12.40,  pct: 100 },
  { at: 3435, open: 'polkadot',    price: 6.60,   size: 650,  chg: -2.0 },
  { at: 5500, close: 'ethereum',   price: 3090,   pct: 100 },
  { at: 5507, open: 'solana',      price: 151.20, size: 840,  chg: 1.6, spark: [138, 169] },
  { at: 5600, open: 'dogecoin',    price: 0.32,   size: 600,  reason: 'Just trying it', chg: 6.0, btc: 2.0, trending: 2 },
  { at: 5750, open: 'ripple',      price: 2.35,   size: 800,  chg: 3.1 },
  { at: 6020, close: 'dogecoin',   price: 0.371,  pct: 50 },
  { at: 6100, close: 'solana',     price: 163.50, pct: 100 },
  { at: 6320, close: 'dogecoin',   price: 0.358,  pct: 100 },
  { at: 6590, close: 'ripple',     price: 2.05,   pct: 100 },
  { at: 6700, open: 'cardano',     price: 0.94,   size: 550,  target: 15, stop: 8, reason: 'Following my plan', chg: 1.4 },
  { at: 6900, open: 'bitcoin',     price: 99800,  size: 950,  target: 18, stop: 9, reason: 'Following my plan', chg: 1.1 },
  { at: 7360, close: 'cardano',    price: 1.085,  pct: 25 },
  { at: 7420, open: 'chainlink',   price: 21.30,  size: 750,  target: 20, stop: 10, reason: 'Following my plan', chg: 1.9, spark: [19.8, 23.4] },
  { at: 7600, open: 'solana',      price: 158.40, size: 680,  reason: 'News', chg: 2.6, spark: [141, 174] },
  { at: 7960, close: 'solana',     price: 166.20, pct: 100 },
  { at: 7990, close: 'chainlink',  price: 25.90,  pct: 100 },
  { at: 8100, open: 'ethereum',    price: 3310,   size: 720,  target: 22, stop: 11, reason: 'Following my plan', chg: 1.3 },
  { at: 8300, open: 'avalanche-2', price: 36.90,  size: 480,  chg: 0.7, spark: [34.2, 39.8] },
  { at: 8400, close: 'polkadot',   price: 6.75,   pct: 100 },
  { at: 8500, open: 'near',        price: 5.85,   size: 610,  target: 20, stop: 10, reason: 'Following my plan', chg: 1.0, spark: [5.1, 6.3] },
  { at: 8560, open: 'uniswap',     price: 12.75,  size: 540,  reason: 'News', chg: 1.5, spark: [11.6, 13.9] },
  { at: 8620, open: 'aave',        price: 171.50, size: 590,  target: 25, stop: 12, reason: 'Following my plan', chg: 2.0 },
];
// Where each still-open token "is" when the visitor arrives — the
// positions table prices them from here (labeled last known, as for
// any token outside the loaded list).
const SAMPLE_FINAL_PRICES = { cardano: 1.02, bitcoin: 100450, ethereum: 3345, 'avalanche-2': 37.40, near: 5.92, uniswap: 12.90, aave: 173.20 };

function buildSampleHistory() {
  const MIN = 60_000;
  const now = Date.now();
  const t0 = now - 8640 * MIN; // first trade six days ago; the last lands 20 minutes before the click
  const saved = { state, markets, marketsBenchmark, marketsFetchedAt, trendingCoinIds, trendingRank };
  const simPrices = {};
  for (const [id, meta] of Object.entries(SAMPLE_COINS)) simPrices[id] = meta.start;

  // The market as the script says it stands at one step: every known
  // token at its current scripted price, the traded token carrying the
  // step's 24h change and (when given) its own 7-day range.
  const simMarkets = (step) => {
    const tradedId = step.open || step.close;
    return Object.keys(SAMPLE_COINS).map((id) => {
      const meta = SAMPLE_COINS[id];
      const range = id === tradedId && step.spark ? step.spark : meta.spark;
      const lo = range[0], hi = range[1];
      return {
        id, symbol: meta.symbol, name: meta.name,
        current_price: simPrices[id],
        price_change_percentage_24h: id === tradedId && step.chg != null ? step.chg : meta.chg,
        total_volume: 1_000_000, market_cap: 10_000_000, market_cap_rank: 1, image: '',
        sparkline_in_7d: { price: [lo, lo + (hi - lo) * 0.35, hi, lo + (hi - lo) * 0.65] },
      };
    });
  };
  const simContext = (step) => {
    markets = simMarkets(step);
    marketsBenchmark = step.btc != null ? step.btc : 1.0;
    trendingCoinIds = step.trending ? new Set([step.open]) : new Set();
    trendingRank = step.trending ? new Map([[step.open, step.trending]]) : new Map();
  };

  // One scripted buy, mutated exactly as runConfirm's open does.
  const simOpen = (step) => {
    const at = t0 + step.at * MIN;
    simPrices[step.open] = step.price;
    simContext(step);
    const meta = SAMPLE_COINS[step.open];
    const coin = markets.find((m) => m.id === step.open);
    const flags = computeOpenFlags(coin, at, step.size);
    const qty = step.size / step.price;
    const spark = sparkPrices(coin);
    const weekHigh = spark.length ? Math.max(...spark) : null;
    const weekLow = spark.length ? Math.min(...spark) : null;
    const exitTarget = step.target != null ? step.target / 100 : null;
    const exitStop = step.stop != null ? -step.stop / 100 : null;
    const exitPlan = exitPlanText(exitTarget, exitStop);
    const reason = step.reason || '';
    const existing = state.positions.find((x) => x.coinId === step.open);
    if (existing) {
      existing.entryPrice = (existing.qty * existing.entryPrice + step.size) / (existing.qty + qty);
      existing.qty += qty;
      if (reason) existing.reason = reason;
      if (weekHigh != null) { existing.weekHigh = weekHigh; existing.weekLow = weekLow; }
      existing.lastPrice = step.price;
      if (!Array.isArray(existing.lots) || !existing.lots.length) {
        existing.lots = [{ ts: existing.openedAt, qty: existing.qty - qty, price: existing.entryPrice }];
      }
      existing.lots.push({ ts: at, qty, price: step.price });
    } else {
      state.positions.push({
        id: 'pos_sample_' + step.at.toString(36), coinId: step.open, symbol: meta.symbol, name: meta.name,
        qty, entryPrice: step.price, openedAt: at, reason, exitPlan, exitTarget, exitStop, flags,
        weekHigh, weekLow, lastPrice: step.price, lastPriceAt: at,
        lots: [{ ts: at, qty, price: step.price }],
      });
    }
    state.cash -= step.size;
    state.log.push({ ts: at, type: 'open', coinId: step.open, symbol: meta.symbol, name: meta.name, sizeUsd: step.size, price: step.price, reason, exitPlan, exitTarget, exitStop, flags, slot: null, slotCached: false, wallet: walletKey });
    state.lastTradeAt = at;
  };

  // One scripted sell (full or partial), mutated exactly as
  // runConfirm's close does — FIFO lots and all.
  const simClose = (step) => {
    const at = t0 + step.at * MIN;
    simPrices[step.close] = step.price;
    simContext(step);
    const p = state.positions.find((x) => x.coinId === step.close);
    if (!p) throw new Error(`sample script: no open position for ${step.close}`);
    const pctSold = step.pct;
    const sellQty = pctSold >= 100 ? p.qty : p.qty * (pctSold / 100);
    const proceeds = sellQty * step.price;
    const pnl = (step.price - p.entryPrice) * sellQty;
    const flags = computeCloseFlags(p, step.price);
    state.cash += proceeds;
    state.realized += pnl;
    state.lastCloseByCoin[p.coinId] = { ts: at, pnl, sizeUsd: sellQty * p.entryPrice };
    state.lastClose = { ts: at, pnl, sizeUsd: sellQty * p.entryPrice };
    if (pctSold >= 100) state.lastFullCloseByCoin[p.coinId] = { ts: at, pnl };
    const exitTarget = p.exitTarget != null && Number.isFinite(p.exitTarget) ? p.exitTarget : null;
    const exitStop = p.exitStop != null && Number.isFinite(p.exitStop) ? p.exitStop : null;
    let exitPlan = exitPlanText(exitTarget, exitStop);
    if (exitTarget == null && exitStop == null && isLegacyPlan(p)) exitPlan = String(p.exitPlan).trim();
    const planVerdict = planVerdictFor(exitTarget, exitStop, p.entryPrice ? pnl / (sellQty * p.entryPrice) : 0,
      p.exitTrail != null && Number.isFinite(p.exitTrail) ? p.exitTrail : null,
      { trailFloorFrac: trailFloorFracOf(p) });
    if (!Array.isArray(p.lots) || !p.lots.length) p.lots = [{ ts: p.openedAt, qty: p.qty, price: p.entryPrice }];
    let toConsume = sellQty;
    let weightedHold = 0;
    while (toConsume > 1e-12 && p.lots.length) {
      const lot = p.lots[0];
      const take = Math.min(lot.qty, toConsume);
      weightedHold += take * (at - lot.ts);
      lot.qty -= take;
      toConsume -= take;
      if (lot.qty <= 1e-12) p.lots.shift();
    }
    const holdMs = sellQty > 0 ? weightedHold / sellQty : at - p.openedAt;
    state.log.push({ ts: at, type: 'close', coinId: p.coinId, symbol: p.symbol, name: p.name, sizeUsd: proceeds, price: step.price, reason: '', exitPlan, exitTarget, exitStop, pnl, holdMs, flags, planVerdict, sellPct: pctSold, openReasonCat: reasonCategory(p.reason), slot: null, slotCached: false, wallet: walletKey });
    if (pctSold >= 100) {
      state.positions = state.positions.filter((x) => x.id !== p.id);
    } else {
      p.qty -= sellQty;
    }
    state.lastTradeAt = at;
  };

  try {
    state = defaultState();
    state.sample = true;
    marketsFetchedAt = now;
    for (const step of SAMPLE_SCRIPT) {
      if (step.open) simOpen(step); else simClose(step);
    }
    for (const p of state.positions) {
      if (SAMPLE_FINAL_PRICES[p.coinId] != null) p.lastPrice = SAMPLE_FINAL_PRICES[p.coinId];
      p.lastPriceAt = now;
    }
    return state;
  } finally {
    // The build ran on swapped globals; the visitor's real account and
    // market view come back exactly as they were, win or lose.
    state = saved.state;
    markets = saved.markets;
    marketsBenchmark = saved.marketsBenchmark;
    marketsFetchedAt = saved.marketsFetchedAt;
    trendingCoinIds = saved.trendingCoinIds;
    trendingRank = saved.trendingRank;
  }
}

// The sample marker, on the Habit Report card where the sample does
// its work. Called from renderLog, so it tracks every load, trade,
// sample load and reset. The Back to my desk button sits with the
// note and is visible exactly while the sample is active.
function renderSampleNote() {
  const el = document.getElementById('sample-note');
  const exitBtn = document.getElementById('sample-exit-btn');
  const on = state.sample === true;
  if (el) {
    el.textContent = on
      ? 'Sample history loaded — a scripted week of example trades, graded by the same engine, so you can see a full report before making your own. These are not your trades: your real desk is saved exactly as you left it, and Back to my desk restores it. Anything you trade while the sample is loaded is thrown away when you exit.'
      : '';
    el.classList.toggle('hidden', !on);
  }
  if (exitBtn) exitBtn.classList.toggle('hidden', !on);
}

// Save the visitor's desk exactly as it stands, before the sample
// takes over the account. A flush first: save() writes the in-memory
// state for a healthy account and leaves a damaged save exactly as
// saved — either way, the text in storage is the desk as the visitor
// has it, and that text is what gets kept. Restoring it later brings
// the desk back byte for byte: trades, positions, cash, log.
function snapshotDesk() {
  save();
  let text = null;
  try { text = localStorage.getItem(activeKey()); } catch { /* storage unavailable */ }
  if (text === null) text = JSON.stringify(state);
  try { localStorage.setItem(deskBackupKey(), text); } catch { /* storage full/blocked — the sample still loads; exit then lands on a fresh account */ }
}

// Leave the sample: restore the saved desk exactly and drop the
// snapshot. The sample session's own trades are never written over
// the desk — they end with the sample.
function exitSample() {
  let text = null;
  try { text = localStorage.getItem(deskBackupKey()); } catch { /* storage unavailable */ }
  let usable = false;
  if (text !== null) { try { usable = isPlainObj(JSON.parse(text)); } catch { usable = false; } }
  try { localStorage.removeItem(deskBackupKey()); } catch { /* storage unavailable */ }
  if (usable) {
    try { localStorage.setItem(activeKey(), text); } catch { /* storage blocked — the check below keeps the sample from surviving in memory either */ }
    state = load();
    if (state.sample === true) { state = defaultState(); save('reset'); }
  } else {
    // No readable snapshot (dropped as corrupt, or storage was
    // blocked when it was taken): exit onto a fresh account rather
    // than keep the sample as if it were the visitor's desk.
    state = defaultState();
    save('reset');
  }
  renderAccount(); renderPositions(); renderLog();
}

// ---------------- first-visit sample preload ----------------
// A first-time visitor — no saved desk at all for the account this
// browser booted into — lands IN the sample instead of on an empty
// desk: the hero card and the Habit Report start filled, exactly as
// the preview presents them, badged as the sample everywhere sample
// mode already badges it. It is the manual sample load, done for
// them: their fresh desk is snapshotted first, so Back to my desk
// restores it exactly — and because the exit writes that desk back
// to storage, no later visit ever preloads again. Any saved desk
// (the visitor's own trades, or the restored post-exit one) makes
// this a no-op: returning visitors are completely unaffected. A
// failed build lands on the honest empty desk, just as a failed
// manual load leaves the account exactly as it was. Runs once at
// boot, for whichever account the boot settled on (guest, or a
// restored wallet session) — wallet connect/switch later in the
// session behaves exactly as it always has.
function preloadSampleForFirstVisit() {
  let raw = null;
  try { raw = localStorage.getItem(activeKey()); } catch { raw = null; }
  if (raw !== null) return; // a saved desk exists — not a first visit
  if (state.sample === true) return; // already in the sample (defensive)
  let built = null;
  try { built = buildSampleHistory(); } catch { built = null; }
  if (!built) return;
  snapshotDesk();
  state = built;
  save('reset');
}

// A desk snapshot only means something while the sample is loaded.
// When an account loads WITHOUT the sample — or its snapshot cannot
// be read back — the snapshot is stale and is dropped. The loaded
// state is never touched. Called after every fresh load() of an
// account: boot (guest or restored wallet) and wallet switch.
function reconcileDeskBackup() {
  let raw = null;
  try { raw = localStorage.getItem(deskBackupKey()); } catch { return; }
  if (raw === null) return;
  let usable = false;
  if (state.sample === true) {
    try { usable = isPlainObj(JSON.parse(raw)); } catch { usable = false; }
  }
  if (!usable) { try { localStorage.removeItem(deskBackupKey()); } catch { /* storage unavailable */ } }
}

document.getElementById('sample-btn').addEventListener('click', () => {
  let built = null;
  try { built = buildSampleHistory(); } catch { built = null; }
  if (!built) { alert('The sample history could not be built — your account was left as it is.'); return; }
  // Nothing is destroyed by loading, so no warning is needed — but
  // the desk is saved first. From inside the sample the snapshot is
  // never rewritten: reloading the sample over itself keeps the
  // original desk.
  if (state.sample !== true) snapshotDesk();
  state = built;
  save('reset');
  renderAccount(); renderPositions(); renderLog();
});

document.getElementById('sample-exit-btn').addEventListener('click', exitSample);

// ---------------- Solana wallet (Phantom-compatible) ----------------
// Integration point: any injected Solana provider (Phantom, Solflare, Backpack)
// exposed as window.solana / window.phantom.solana. Connect + sign-message
// proves wallet ownership without any transaction or real funds.
// ---------------- ed25519 verification ----------------
// The wallet's signature is CHECKED, not just collected (audit catch,
// 2026-12-03: the app used to say "verified" without verifying
// anything). Pure-JS ed25519 verification (RFC 8032) over BigInt —
// no dependencies. The hash is SHA-512 via WebCrypto (secure contexts
// only; without it, verification reports "unavailable" and the wallet
// is not treated as verified).
const ED_P = (1n << 255n) - 19n;
const ED_L = (1n << 252n) + 27742317777372353535851937790883648493n;
const edMod = (a) => ((a % ED_P) + ED_P) % ED_P;
function edPow(a, e) { let r = 1n; a = edMod(a); while (e > 0n) { if (e & 1n) r = edMod(r * a); a = edMod(a * a); e >>= 1n; } return r; }
const edInv = (a) => edPow(a, ED_P - 2n);
const ED_D = edMod(-121665n * edInv(121666n));
const ED_I = edPow(2n, (ED_P - 1n) / 4n);
function edRecoverX(y, signBit) {
  const xx = edMod((y * y - 1n) * edInv(edMod(ED_D * y * y + 1n)));
  let x = edPow(xx, (ED_P + 3n) / 8n);
  if (edMod(x * x - xx) !== 0n) x = edMod(x * ED_I);
  if (edMod(x * x - xx) !== 0n) return null;
  if (Number(x & 1n) !== signBit) x = ED_P - x;
  return x;
}
function edPointFromBytes(bytes) {
  if (!bytes || bytes.length !== 32) return null;
  let y = 0n;
  for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt(bytes[i]);
  const signBit = Number(y >> 255n);
  y &= (1n << 255n) - 1n;
  if (y >= ED_P) return null;
  const x = edRecoverX(y, signBit);
  if (x == null) return null;
  return [x, y, 1n, edMod(x * y)]; // extended coordinates [X, Y, Z, T]
}
function edAdd(P, Q) {
  const A = edMod((P[1] - P[0]) * (Q[1] - Q[0]));
  const B = edMod((P[1] + P[0]) * (Q[1] + Q[0]));
  const C = edMod(2n * P[3] * Q[3] * ED_D);
  const D = edMod(2n * P[2] * Q[2]);
  const E = edMod(B - A), F = edMod(D - C), G = edMod(D + C), H = edMod(B + A);
  return [edMod(E * F), edMod(G * H), edMod(F * G), edMod(E * H)];
}
function edMul(P, e) {
  let Q = [0n, 1n, 1n, 0n];
  let cur = P;
  let bits = e;
  while (bits > 0n) { if (bits & 1n) Q = edAdd(Q, cur); cur = edAdd(cur, cur); bits >>= 1n; }
  return Q;
}
const ED_BASE = (() => {
  const y = edMod(4n * edInv(5n));
  const x = edRecoverX(y, 0);
  return [x, y, 1n, edMod(x * y)];
})();
const leBytesToBigInt = (bytes) => {
  let n = 0n;
  for (let i = bytes.length - 1; i >= 0; i--) n = (n << 8n) | BigInt(bytes[i]);
  return n;
};
const B58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function base58Decode(str) {
  let n = 0n;
  for (const ch of String(str)) {
    const i = B58_ALPHABET.indexOf(ch);
    if (i < 0) return null;
    n = n * 58n + BigInt(i);
  }
  let hex = n.toString(16);
  if (hex.length % 2) hex = '0' + hex;
  const body = [];
  if (n !== 0n) for (let i = 0; i < hex.length; i += 2) body.push(parseInt(hex.slice(i, i + 2), 16));
  let zeros = 0;
  while (zeros < String(str).length && String(str)[zeros] === '1') zeros++;
  return new Uint8Array([...new Array(zeros).fill(0), ...body]);
}
async function sha512Int(parts) {
  const subtle = (typeof crypto !== 'undefined' && crypto.subtle) ? crypto.subtle : null;
  if (!subtle) return null;
  const total = parts.reduce((s, p) => s + p.length, 0);
  const buf = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { buf.set(p, off); off += p.length; }
  const digest = new Uint8Array(await subtle.digest('SHA-512', buf));
  return leBytesToBigInt(digest) % ED_L;
}
// Returns true (verified), false (checked, invalid), or null (could
// not check — no WebCrypto in this context).
async function verifyWalletSignature(pubkeyBase58, messageBytes, signatureBytes) {
  try {
    const pub = base58Decode(pubkeyBase58);
    const sig = signatureBytes instanceof Uint8Array ? signatureBytes : new Uint8Array(signatureBytes || []);
    if (!pub || pub.length !== 32 || sig.length !== 64) return false;
    const A = edPointFromBytes(pub);
    const R = edPointFromBytes(sig.slice(0, 32));
    if (!A || !R) return false;
    const S = leBytesToBigInt(sig.slice(32));
    if (S >= ED_L) return false;
    const h = await sha512Int([sig.slice(0, 32), pub, messageBytes]);
    if (h == null) return null;
    const left = edMul(ED_BASE, S);
    const right = edAdd(R, edMul(A, h));
    return edMod(left[0] * right[2] - right[0] * left[2]) === 0n &&
           edMod(left[1] * right[2] - right[1] * left[2]) === 0n;
  } catch { return false; }
}

function getSolanaProvider() {
  if (window.phantom && window.phantom.solana) return window.phantom.solana;
  const p = window.solana;
  // window.solana counts as a wallet only when it can connect. The
  // page has a <section id="solana">, and named elements surface as
  // window properties — without this shape check the section element
  // itself was returned as the "provider", so every visitor without
  // a wallet extension was told their wallet "doesn't look like a
  // Solana wallet" instead of being offered the install path
  // (Audit45 S4). A DOM element has no connect(); every real Solana
  // provider does.
  if (p && typeof p.connect === 'function') return p;
  return null;
}

const walletBtn = document.getElementById('wallet-btn');
const walletStatus = document.getElementById('wallet-status');

const isUserRejection = (err) => err && (err.code === 4001 || /user (rejected|declined|cancel)/i.test(err.message || ''));

walletBtn.addEventListener('click', async () => {
  // Disconnect: back to the guest account. The wallet's account stays
  // saved in this browser under its own key, untouched, and the
  // remembered session is cleared — a refresh now boots as guest.
  if (walletKey) {
    save();
    walletKey = null;
    try { fetch('/api/mirror/logout', { method: 'POST' }).catch(() => {}); } catch { /* the Mirror is optional */ }
    try { localStorage.removeItem(WALLET_SESSION_KEY); } catch { /* storage unavailable */ }
    state = load();
    reconcileDeskBackup();
    walletBtn.textContent = 'Connect Solana Wallet';
    walletStatus.textContent = 'Wallet disconnected. Back on the guest paper account — the wallet\u2019s account is saved in this browser and returns when you reconnect.';
    renderAccount(); renderPositions(); renderLog();
    return;
  }
  // Every click visibly answers (audit catch, 2026-12-03: a click that
  // left "Not connected" on screen read as a dead button).
  walletStatus.textContent = 'Connecting… check your wallet.';
  const provider = getSolanaProvider();
  if (!provider) {
    walletStatus.innerHTML = 'No Solana wallet detected in this browser. Install <a href="https://phantom.app" target="_blank" rel="noopener">Phantom</a> (or another Solana wallet), then try again.';
    return;
  }
  if (typeof provider.connect !== 'function') {
    walletStatus.textContent = 'That wallet doesn\'t look like a Solana wallet — try Phantom or Solflare.';
    return;
  }

  // Step 1: connect.
  let pubkey;
  try {
    const resp = await provider.connect();
    pubkey = (resp.publicKey || provider.publicKey).toString();
  } catch (err) {
    // Plain sentences only: a provider's raw exception text (e.g.
    // "provider.connect is not a function") is developer language,
    // never a user message (walk catch, 2026-12-12).
    walletStatus.textContent = isUserRejection(err)
      ? 'Connection request declined in the wallet — nothing was connected. Click Connect when you are ready to approve it.'
      : 'Couldn\'t connect to your wallet. Make sure Phantom or Solflare is installed and unlocked, then try again.';
    return;
  }
  const shortKey = `${pubkey.slice(0, 4)}…${pubkey.slice(-4)}`;
  walletStatus.textContent = `Connected: ${shortKey} — signing a proof message…`;

  // Step 2: sign-message proof (no transaction, no funds move).
  if (typeof provider.signMessage !== 'function') {
    // Unverified means unverified: the button does NOT flip to a
    // connected state and no account switches (audit round 3).
    walletStatus.textContent = `Connected: ${shortKey}. This wallet does not support message signing, so it can't be verified — no account was switched.`;
    return;
  }
  try {
    const message = `UvU Trades login proof\nWallet: ${pubkey}\nTime: ${new Date().toISOString()}`;
    const encoded = new TextEncoder().encode(message);
    const { signature } = await provider.signMessage(encoded, 'utf8');
    // Verify before believing: the signature must check out against
    // the wallet's own public key, or nothing is "verified" and no
    // account switches.
    const verdict = await verifyWalletSignature(pubkey, encoded, signature);
    if (verdict === false) {
      walletStatus.textContent = `Connected: ${shortKey}, but the signature did NOT verify against this wallet — not verified, and no account was switched.`;
      return;
    }
    if (verdict === null) {
      walletStatus.textContent = `Connected: ${shortKey}. This browser context can't run the signature check (WebCrypto unavailable), so the wallet is not treated as verified and no account was switched.`;
      return;
    }
    const sigPreview = Array.from(signature.slice(0, 8)).map((b) => b.toString(16).padStart(2, '0')).join('');
    // Verified — the wallet becomes the identity and its own paper
    // account loads (the guest account is saved first and waits,
    // untouched, for disconnect). The pubkey is remembered in this
    // browser so a refresh restores the session without re-signing;
    // the account itself is saved in this browser for this wallet —
    // nothing is stored on Solana.
    save();
    walletKey = pubkey;
    try { localStorage.setItem(WALLET_SESSION_KEY, pubkey); } catch { /* storage unavailable */ }
    state = load();
    reconcileDeskBackup();
    walletStatus.textContent = `Connected & verified: ${shortKey} (signature ${sigPreview}…) — this wallet's own paper account is loaded, saved in this browser for this wallet. Your guest account is still saved and comes back when you disconnect.`;
    walletBtn.textContent = 'Disconnect wallet';
    renderAccount(); renderPositions(); renderLog();
  } catch (err) {
    walletStatus.textContent = isUserRejection(err)
      ? `Connected: ${shortKey}, but the signature was declined — wallet not verified. Click Connect to try signing again.`
      : `Connected: ${shortKey}, but signing didn't go through — make sure the wallet is unlocked, then click Connect to try again.`;
  }
});

// ---------------- Wallet Mirror (real-wallet habit report) ----------------
// The Mirror reads the connected wallet's last 30 days of real swaps
// (server-side, from CoinGecko onchain data) and runs the same habit
// checks as the paper desk. Proof is a signed message — read-only, no
// transaction, nothing moves. The server holds the proof in a cookie
// and builds the report; the report carries flags and patterns, never
// a score.
const mirrorRunBtn = document.getElementById('mirror-run-btn');
const mirrorStatus = document.getElementById('mirror-status');
const mirrorResults = document.getElementById('mirror-results');

function mirrorB58Encode(bytes) {
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
  const digits = [0];
  for (const byte of bytes) {
    let carry = byte;
    for (let i = 0; i < digits.length; i++) { const v = digits[i] * 256 + carry; digits[i] = v % 58; carry = Math.floor(v / 58); }
    while (carry) { digits.push(carry % 58); carry = Math.floor(carry / 58); }
  }
  return '1'.repeat(zeros) + digits.reverse().map((d) => B58_ALPHABET[d]).join('');
}

function mirrorErrText(j) {
  const code = j && j.error && j.error.code;
  if (code === 'PLAN_UNAVAILABLE') return 'Wallet Mirror unavailable';
  if (code === 'RATE_LIMITED') return 'Rate limited — give it a minute and run it again.';
  if (code === 'UPSTREAM_ERROR') return 'The data source hiccuped — run it again.';
  if (code === 'NOT_PROVEN' || code === 'PROOF_EXPIRED') return 'Proof expired — run again to re-sign.';
  if (code === 'SIGNATURE_INVALID') return 'That signature did not verify — run it again.';
  return 'Something went wrong — run it again.';
}

// A server-step failure, tagged as one of OUR sentences: the catch
// at the bottom of mirrorRun may show a tagged error's message
// verbatim, and must map everything else (above all a wallet
// provider's raw exception text) to a plain fallback instead.
function mirrorServerError(j) {
  const e = new Error(mirrorErrText(j));
  e.plain = true;
  return e;
}

function mirrorEl(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

function mirrorMoney(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  return (n < 0 ? '-$' : '$') + Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function mirrorStat(label, value, cls) {
  const s = mirrorEl('div', 'stat');
  s.appendChild(mirrorEl('span', 'label', label));
  const v = mirrorEl('strong', null, value);
  if (cls) v.className = cls;
  s.appendChild(v);
  return s;
}

function mirrorProofLine(sig) {
  const wrap = mirrorEl('div', 'mirror-proof');
  const btn = mirrorEl('button', 'mirror-proof-btn', 'Proof');
  btn.type = 'button';
  const out = mirrorEl('span', 'mirror-proof-out');
  let loaded = false;
  btn.addEventListener('click', async () => {
    if (loaded) { out.style.display = out.style.display === 'none' ? '' : 'none'; return; }
    btn.disabled = true;
    out.textContent = ' loading…';
    try {
      const res = await fetch(`/api/mirror/proof?signature=${encodeURIComponent(sig)}`);
      const j = await res.json();
      if (!res.ok || !j || typeof j.slot !== 'number') throw new Error('no proof');
      const when = j.blockTime ? new Date(j.blockTime * 1000).toLocaleString('en-US') : '—';
      out.textContent = ` on-chain record: ${String(j.signature).slice(0, 8)}… · slot ${j.slot} · ${when} · ${j.status} · `;
      const a = document.createElement('a');
      a.href = `https://solscan.io/tx/${j.signature}`;
      a.target = '_blank';
      a.rel = 'noopener';
      a.textContent = 'full record';
      out.appendChild(a);
      loaded = true;
    } catch {
      out.textContent = ' proof unavailable';
    }
    btn.disabled = false;
  });
  wrap.appendChild(btn);
  wrap.appendChild(out);
  return wrap;
}

// One Mirror credit receipt as a sentence, built from the raw numbers
// the analysis ships (the wire carries numbers, never prose).
function mirrorCreditText(type, rc) {
  if (type === 'Steady sizing' && rc.sizeUsd != null && rc.typicalUsd != null) {
    return `Sized ${mirrorMoney(rc.sizeUsd)} — in line with this wallet's typical ${mirrorMoney(rc.typicalUsd)} trade.`;
  }
  if (type === 'Walked away' && rc.gapMinutes != null && rc.lossStreak != null) {
    return `After ${rc.lossStreak} losses in a row, the next buy came ${fmtHold(rc.gapMinutes * 60000)} later.`;
  }
  if (type === 'Followed the plan') return `Exit landed on plan (${mirrorMoney(rc.pnlUsd)}).`;
  if (type === 'Cut it clean' && rc.pnlPct != null && rc.stopPct != null) {
    return `Loss held to ${Math.abs(rc.pnlPct).toFixed(1)}% against a ${Math.abs(rc.stopPct).toFixed(1)}% stop (${mirrorMoney(rc.pnlUsd)}).`;
  }
  if (type === 'Took profit at target' && rc.pnlPct != null && rc.targetPct != null) {
    return `Exit at +${Number(rc.pnlPct).toFixed(1)}% against a ${Number(rc.targetPct).toFixed(1)}% target (${mirrorMoney(rc.pnlUsd)}).`;
  }
  return type;
}

function renderMirror(j) {
  mirrorResults.replaceChildren();
  const m = (j && j.meta) || {};
  const a = (j && j.analysis) || {};
  const r = a.report || {};
  const fees = a.feesLabel || 'before fees';

  if (m.window) {
    const from = new Date(m.window.from).toLocaleDateString('en-US');
    const to = new Date(m.window.to).toLocaleDateString('en-US');
    mirrorResults.appendChild(mirrorEl('p', 'muted small', `Window: ${from} → ${to} — last 30 days · ${m.swapCount != null ? m.swapCount : '—'} swaps` +
      (m.source && m.source !== 'CoinGecko' ? ` · swap history via ${m.source} (CoinGecko unavailable)` : '')));
  }

  if (m.reason && m.reason.code === 'WALLET_EMPTY') {
    mirrorResults.appendChild(mirrorEl('p', 'muted', 'No trades in this window — the Mirror found no swaps for this wallet in the last 30 days.'));
    return;
  }

  if (m.state === 'PARTIAL' && m.reason) {
    let note = 'This report is partial.';
    if (m.reason.code === 'CAP_REACHED' && m.cap) note = `Your last 30 days were bigger than the Mirror's cap — this report covers your newest ${Number(m.cap.maxRows).toLocaleString('en-US')} swaps only, back to ${new Date(m.cap.from).toLocaleDateString('en-US')}.`;
    if (m.reason.code === 'PAGE_FAILED') note = 'Some of your swap history failed to load — this report is partial. Run it again to retry the missing pages.';
    mirrorResults.appendChild(mirrorEl('p', 'pattern-line', note));
  }

  const stats = mirrorEl('div', 'report-stats');
  stats.appendChild(mirrorStat('Swaps', String(m.swapCount != null ? m.swapCount : '—')));
  if (m.counts) stats.appendChild(mirrorStat('Buys / sells', `${m.counts.buys} / ${m.counts.sells}`));
  stats.appendChild(mirrorStat('Closed', String(r.closed != null ? r.closed : '—')));
  stats.appendChild(mirrorStat('Wins', String(r.wins != null ? r.wins : '—')));
  stats.appendChild(mirrorStat('Losses', String(r.losses != null ? r.losses : '—')));
  const pnl = r.realized ? Number(r.realized.usd) : NaN;
  stats.appendChild(mirrorStat(`Realized P&L (${fees})`, mirrorMoney(r.realized && r.realized.usd), Number.isFinite(pnl) ? (pnl > 0 ? 'pos' : pnl < 0 ? 'neg' : '') : ''));
  stats.appendChild(mirrorStat('Payoff ratio', r.payoffRatio != null ? Number(r.payoffRatio).toFixed(2) : '—'));
  stats.appendChild(mirrorStat('Clean streak', String(r.cleanStreak != null ? r.cleanStreak : '—')));
  mirrorResults.appendChild(stats);

  // The grade (WQ-10 reversed, Eric 2026-12-15): the wallet's Habit
  // Score — the desk's own score computed over this wallet's opens,
  // printed with its evidence and the opens count it rests on, in the
  // desk Habit Report's own presentation.
  const grade = r.grade;
  if (grade) {
    const gbox = mirrorEl('div', 'report-score');
    gbox.appendChild(mirrorEl('span', 'label', grade.provisional ? 'Wallet grade — Habit Score (provisional)' : 'Wallet grade — Habit Score'));
    gbox.appendChild(mirrorEl('strong', 'score-big', String(grade.value)));
    gbox.appendChild(mirrorEl('span', 'muted', ' / 100'));
    mirrorResults.appendChild(gbox);
    mirrorResults.appendChild(mirrorEl('p', 'muted small', grade.provisional
      ? `Provisional — this grade rests on ${grade.windowOpens} open${grade.windowOpens === 1 ? '' : 's'} in the last 30 days (the full grade window is the last 20 opens). The same Habit Score as the paper desk — same flags, same prices, same credits — computed over this wallet's swaps, ${fees}.`
      : grade.opens > grade.windowOpens
        ? `Grade covers your last ${grade.windowOpens} opens — older trades age out. The same Habit Score as the paper desk, computed over this wallet's swaps, ${fees}.`
        : `This grade rests on ${grade.windowOpens} opens in the last 30 days. The same Habit Score as the paper desk, computed over this wallet's swaps, ${fees}.`));
    mirrorResults.appendChild(mirrorEl('p', 'muted small', grade.deductions.length
      ? `Deductions: ${grade.deductions.map((d) => `${d.type} ×${d.count} — −${d.points}`).join(' · ')}`
      : 'Deductions: none — a clean sheet.'));
    if (grade.careerDeductions && grade.careerDeductions.length) {
      mirrorResults.appendChild(mirrorEl('p', 'muted small', `Career patterns (before this window, half price): ${grade.careerDeductions.map((d) => `${d.type} — −${d.points}`).join(' · ')}`));
      for (const d of grade.careerDeductions) {
        if (d.sentence) mirrorResults.appendChild(mirrorEl('p', 'pattern-line', d.sentence));
      }
    }
    mirrorResults.appendChild(mirrorEl('p', 'muted small', grade.credits.length
      ? `Credits earned: +${grade.creditPoints} — ${grade.credits.map((c) => `${c.type} ×${c.count} — +${c.points}`).join(' · ')}`
      : 'Credits earned: none yet — steady sizing and walking away after a losing streak earn points back.'));
    if (grade.uvu) {
      const uv = mirrorEl('p', null, '');
      uv.appendChild(document.createTextNode('You vs You: last '));
      uv.appendChild(mirrorEl('strong', null, `${grade.uvu.recentCount} opens ${grade.uvu.recent}`));
      uv.appendChild(document.createTextNode(` · the ${grade.uvu.priorCount} before `));
      uv.appendChild(mirrorEl('strong', null, String(grade.uvu.prior)));
      uv.appendChild(document.createTextNode(' · '));
      uv.appendChild(mirrorEl('strong', grade.uvu.delta >= 0 ? 'pos' : 'neg', `${grade.uvu.delta >= 0 ? '+' : ''}${grade.uvu.delta}`));
      mirrorResults.appendChild(uv);
    }
  }

  const patterns = r.patterns || {};
  for (const key of ['disposition', 'tilt', 'martingale', 'pace']) {
    let text = patterns[key];
    if (!text) continue;
    if (text.includes('{time}') && patterns.tiltCloseTs) {
      text = text.replace('{time}', new Date(patterns.tiltCloseTs).toLocaleString('en-US'));
    }
    mirrorResults.appendChild(mirrorEl('p', 'pattern-line', text));
  }

  // Career patterns are no longer a separate section: since the grade
  // shipped (WQ-10 reversed), the patterns from before the grade
  // window ride inside the grade block above as its career deduction
  // lines, sentences attached — the desk's own presentation.

  const types = (r.flagsByType || []).filter((f) => f.count > 0);
  if (types.length) {
    const head = mirrorEl('p', null, `Habit flags — ${r.flagsTotal} total`);
    head.style.fontWeight = '600';
    mirrorResults.appendChild(head);
    for (const f of types) {
      const box = mirrorEl('div', 'mirror-flag');
      const h = mirrorEl('div', 'head');
      h.appendChild(mirrorEl('strong', null, f.type));
      h.appendChild(mirrorEl('span', 'flag', `×${f.count}`));
      box.appendChild(h);
      const receipts = f.receipts || [];
      for (const rc of receipts.slice(0, 5)) {
        if (rc.flag) box.appendChild(mirrorEl('p', null, String(rc.flag)));
        if (rc.swapId) box.appendChild(mirrorProofLine(rc.swapId));
      }
      if (receipts.length > 5) box.appendChild(mirrorEl('p', 'muted small', `…and ${receipts.length - 5} more like this.`));
      mirrorResults.appendChild(box);
    }
  } else {
    mirrorResults.appendChild(mirrorEl('p', 'muted', 'No habit flags fired on this window — clean trading.'));
  }

  // The good side — the same good habits the grade's credits are
  // priced from, shown here in full: a named habit with its receipts.
  // (The grade block above carries the points; this is the evidence.)
  const creditTypes = (r.credits || []).filter((c) => c.count > 0);
  if (creditTypes.length) {
    const head = mirrorEl('p', null, 'What\'s working — good habits');
    head.style.fontWeight = '600';
    mirrorResults.appendChild(head);
    for (const c of creditTypes) {
      const box = mirrorEl('div', 'mirror-flag');
      const h = mirrorEl('div', 'head');
      h.appendChild(mirrorEl('strong', null, c.type));
      h.appendChild(mirrorEl('span', 'pos', `×${c.count}`));
      box.appendChild(h);
      const receipts = c.receipts || [];
      for (const rc of receipts.slice(0, 5)) {
        box.appendChild(mirrorEl('p', null, mirrorCreditText(c.type, rc)));
        if (rc.swapId) box.appendChild(mirrorProofLine(rc.swapId));
      }
      if (receipts.length > 5) box.appendChild(mirrorEl('p', 'muted small', `…and ${receipts.length - 5} more like this.`));
      mirrorResults.appendChild(box);
    }
  }

  const cc = a.costColumn;
  if (cc && Array.isArray(cc.rows)) {
    const rows = cc.rows.filter((row) => row.trades > 0);
    if (rows.length || (cc.clean && cc.clean.trades > 0)) {
      // Context for the cost box, shown never scored: the window's
      // realized result. The engine counts only closes whose buys are
      // inside the window (a sell of an older holding has no cost basis
      // in the data and is left out); open positions are never marked.
      const pnlHead = mirrorEl('p', null, `Realized P&L (${fees}): ${mirrorMoney(r.realized && r.realized.usd)}`);
      pnlHead.style.fontWeight = '600';
      mirrorResults.appendChild(pnlHead);
      mirrorResults.appendChild(mirrorEl('p', 'muted small', 'Counted from closes in this window whose buys are in the window too. Sells of holdings bought before the window are left out, and open positions are never marked.'));
      const title = mirrorEl('p', null, `What each habit cost you (${fees})`);
      title.style.fontWeight = '600';
      mirrorResults.appendChild(title);
      const ul = mirrorEl('ul', 'mirror-cost');
      const addRow = (row) => {
        const li = mirrorEl('li');
        li.appendChild(document.createTextNode(`${row.habit} — ${row.trades} trade${row.trades === 1 ? '' : 's'} · realized `));
        const val = mirrorEl('span', Number(row.realizedPnlUsd) > 0 ? 'pos' : Number(row.realizedPnlUsd) < 0 ? 'neg' : '', mirrorMoney(row.realizedPnlUsd));
        li.appendChild(val);
        ul.appendChild(li);
      };
      rows.forEach(addRow);
      if (cc.clean && cc.clean.trades > 0) addRow(cc.clean);
      mirrorResults.appendChild(ul);
    }
  }

  if (m.skipped && m.skipped.text) mirrorResults.appendChild(mirrorEl('p', 'muted small', m.skipped.text));
  if (m.coverage && m.coverage.line) mirrorResults.appendChild(mirrorEl('p', 'muted small', `Checks: ${m.coverage.line}. The Mirror grades this wallet with the same Habit Score as the paper desk — flags, good-habit credits and patterns — and it can't judge plan fidelity, because wallet trades carry no typed plan.`));
  if (m.cached) mirrorResults.appendChild(mirrorEl('p', 'muted small', `This report was generated ${m.cacheAgeSeconds != null ? m.cacheAgeSeconds : '?'}s ago and is cached briefly — a fresh read unlocks in ${m.refreshAvailableInSeconds != null ? m.refreshAvailableInSeconds : '?'}s.`));
}

async function mirrorRun() {
  const provider = getSolanaProvider();
  if (!provider) {
    mirrorStatus.innerHTML = 'No Solana wallet detected in this browser. Install <a href="https://phantom.app" target="_blank" rel="noopener">Phantom</a> (or another Solana wallet), then try again.';
    return;
  }
  if (typeof provider.connect !== 'function') {
    // A non-Solana provider (e.g. an Ethereum-only wallet) answers
    // here — calling connect() on it threw a raw TypeError that used
    // to be printed straight into this line (walk catch, 2026-12-12).
    mirrorStatus.textContent = 'That wallet doesn\'t look like a Solana wallet — try Phantom or Solflare.';
    return;
  }
  mirrorRunBtn.disabled = true;
  try {
    let address = walletKey;
    try {
      const resp = await provider.connect();
      const pk = (resp.publicKey || provider.publicKey).toString();
      if (pk) address = pk;
    } catch (err) {
      if (!address) {
        mirrorStatus.textContent = isUserRejection(err)
          ? 'Connection declined — the Mirror needs your wallet connected to sign its proof.'
          : 'Couldn\'t connect to your wallet. Make sure Phantom or Solflare is installed and unlocked, then try again.';
        return;
      }
    }
    if (!address) {
      mirrorStatus.textContent = 'Connect your wallet at the top of the page first, then run the Mirror.';
      return;
    }
    if (typeof provider.signMessage !== 'function') {
      mirrorStatus.textContent = 'This wallet does not support message signing, so the Mirror cannot prove ownership.';
      return;
    }
    mirrorStatus.textContent = 'Asking the server for a challenge…';
    let res = await fetch('/api/mirror/challenge', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ address }) });
    let j = await res.json().catch(() => null);
    if (!res.ok) throw mirrorServerError(j);
    mirrorStatus.textContent = 'Sign the Mirror proof in your wallet — read-only, no transaction.';
    const { signature } = await provider.signMessage(new TextEncoder().encode(j.message), 'utf8');
    res = await fetch('/api/mirror/verify', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ address, message: j.message, signature: mirrorB58Encode(signature) }) });
    j = await res.json().catch(() => null);
    if (!res.ok) throw mirrorServerError(j);
    mirrorStatus.textContent = 'Proven — reading your last 30 days of swaps…';
    const poll = setInterval(async () => {
      try {
        const pr = await fetch('/api/mirror/progress');
        if (!pr.ok) return;
        const pj = await pr.json();
        if (pj && pj.fetching) mirrorStatus.textContent = `Reading your swaps… ${pj.rows} rows so far.`;
      } catch { /* progress is a nicety, never a blocker */ }
    }, 2000);
    try {
      res = await fetch('/api/mirror/report');
      j = await res.json().catch(() => null);
    } finally {
      clearInterval(poll);
    }
    if (!res.ok) throw mirrorServerError(j);
    renderMirror(j);
    mirrorStatus.textContent = 'Done — your Mirror report is below.';
  } catch (err) {
    // Only tagged errors (our own server-step sentences) may show
    // their message; a wallet provider's raw exception text maps to
    // the plain fallback, never onto the page.
    mirrorStatus.textContent = isUserRejection(err)
      ? 'Signature declined in the wallet — nothing was proven or read.'
      : (err && err.plain ? err.message : 'Something went wrong while running the Mirror — try again.');
  } finally {
    mirrorRunBtn.disabled = false;
  }
}

if (mirrorRunBtn) mirrorRunBtn.addEventListener('click', mirrorRun);

// ---------------- Solana network (live on-chain data) ----------------
// Slot, epoch and throughput from the Solana RPC, proxied by our
// server. The current slot also stamps every logged trade (see the
// trade submit), so the chain shows up inside the decision log —
// the product's record — not just as a header line. Silent when the
// RPC is unreachable — no placeholder numbers, ever.
let solanaSlot = null;
let slotFetchAbort = null;
// ONE home for a Solana status reading: the "Built on Solana" strip
// and the trade-stamp fetch both land here, so the slot the strip
// shows and the slot a trade is stamped with are the same newest
// reading — never two caches disagreeing on the page (walk catch,
// 2026-12-12: the strip sat ~264 slots behind a trade stamp). A
// reading older than the one already held changes nothing.
function applySolanaStatus(d) {
  if (!d || d.slot == null) return;
  if (solanaSlot != null && d.slot < solanaSlot) return;
  solanaSlot = d.slot;
  if (d.epoch == null) return; // slot recorded; the strip needs the full reading
  const el = document.getElementById('solana-strip');
  if (!el) return;
  el.textContent = `Solana mainnet · Slot ${Number(d.slot).toLocaleString('en-US')} · Epoch ${d.epoch}` +
    (d.epochProgressPct != null ? ` (${d.epochProgressPct}% through)` : '') +
    (d.tps != null ? ` · ~${Math.round(d.tps).toLocaleString('en-US')} TPS` : '') +
    (d.solPricePyth != null ? ` · SOL ${fmtPrice(d.solPricePyth)} (Pyth)` : '') +
    (d.source && /Helius/.test(d.source) ? ' — live from the Solana RPC (via Helius)' : ' — live from the Solana RPC');
  el.classList.remove('hidden');
}
// Slot reading returned at confirm, used as that trade's stamp — and
// applied to the shared state above, so the strip catches up to the
// stamp it just handed out. The server may answer cached: true, so
// the stamp can be up to about 30 seconds old. Null on failure or
// after the 3 second timeout.
async function fetchSlotAtConfirm() {
  const ctrl = new AbortController();
  slotFetchAbort = ctrl;
  const timer = setTimeout(() => ctrl.abort(), 3000);
  try {
    const res = await fetch('/api/solana', { signal: ctrl.signal });
    if (!res.ok) return { slot: null, cached: false };
    const d = await res.json();
    if (d && d.slot != null) applySolanaStatus(d);
    return { slot: d && d.slot != null ? d.slot : null, cached: Boolean(d && d.cached) };
  } catch {
    return { slot: null, cached: false };
  } finally {
    clearTimeout(timer);
    if (slotFetchAbort === ctrl) slotFetchAbort = null;
  }
}
async function loadSolana() {
  try {
    const res = await fetch('/api/solana');
    if (!res.ok) return;
    const d = await res.json();
    applySolanaStatus(d);
  } catch { /* chain data is a bonus; silence on failure */ }
}

// ---------------- boot ----------------
// Restore a verified wallet session: if a pubkey was remembered at
// connect time, boot straight into that wallet's paper account — a
// judge should not have to connect and sign again after a refresh
// just to see the trades (audit round 3). The signature was verified
// when the session was created; the status line says exactly that.
try {
  const savedWallet = localStorage.getItem(WALLET_SESSION_KEY);
  if (savedWallet) {
    walletKey = savedWallet;
    state = load();
    walletStatus.textContent = `Wallet session restored: ${shortWallet(savedWallet)} — signature verified earlier in this browser, so its paper account is loaded. Disconnect to return to the guest account.`;
    walletBtn.textContent = 'Disconnect wallet';
  }
} catch { /* storage unavailable — boot as guest */ }
preloadSampleForFirstVisit();
reconcileDeskBackup();
renderPlanExecBanner(); // banners render their (empty) state at boot
renderAlertBanner();
loadMarkets();
loadLaunches();
loadCooking();
loadSolana();
loadMood();
renderLog();

// Auto-refresh prices every 60s (matches the server's 60s cache, so it costs
// no extra CoinGecko calls; the cooking endpoint caches server-side for 5
// minutes). Pauses while the tab is hidden; the in-flight guards inside
// loadMarkets / loadCooking keep a slow load from stacking.
setInterval(() => { if (!document.hidden) { loadMarkets(); loadCooking(); loadSolana(); loadMood(); loadLaunches(); } }, 60_000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) { loadMarkets(); loadCooking(); } });
