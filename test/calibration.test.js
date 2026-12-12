'use strict';
/**
 * Archetype calibration harness for the UvU Trades habit engine.
 *
 * WHAT THIS IS: measurement tooling. It scripts six traders (five
 * archetypes + the shipped sample history as control) and runs each
 * through the REAL scoring engine in public/app.js — the same
 * computeOpenFlags / computeCloseFlags / planVerdictFor / scoreFor the
 * live app uses — then prints each score with its full deduction and
 * credit breakdown. It changes NO grading behavior: no flag, threshold
 * or deduction in app.js is touched, and the archetype scripts live
 * only here.
 *
 * HOW IT FEEDS THE ENGINE: exactly the way the app's own sample-history
 * loader does. buildSampleHistory() replays SAMPLE_SCRIPT through a
 * scripted-market simulation whose simOpen/simClose mutate state
 * precisely as a real confirm does. The replay driver below is that
 * same machinery, parameterized on an arbitrary script (plus one
 * harness-only extra: a step may carry `ep: true`, copied onto its log
 * entries so the tilt-episode attribution can find its own trades —
 * the engine ignores the field). The control archetype does not use
 * the driver at all: it clicks the real sample button, so the anchor
 * is the shipped code path end to end.
 *
 * RUN: npm run test:calibration   (or: node test/calibration.test.js)
 * Re-run after ANY grading change and diff the table against
 * docs/calibration-baseline-2026-12-12.md. The control checks are
 * hard: if the sample stops grading the baseline-v2 anchor —
 * 52 / −59 / +11 / You vs You 72 → 76 — this suite fails before any
 * archetype number is read. (Baseline v1, pre-Phase-1: 71 / −40 / +11 /
 * 80 → 92; see the doc's history section.)
 *
 * Zero dependencies, same vm + fake-DOM pattern as test/e2e.test.js.
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');

let passed = 0;
function check(name, cond) {
  if (!cond) throw new Error(`FAIL: ${name}`);
  passed += 1;
  console.log(`  ok — ${name}`);
}

// ---------------- controlled clock (copied from test/e2e.test.js) ----------------
// Every trade is submitted in a tight loop and the app stamps each log
// entry with Date.now(); two trades in the same millisecond would let
// a tie silently move an entry across a report boundary. Inside the
// sandbox, Date.now() never returns a value it already returned.
let lastClockMs = 0;
const strictClock = () => {
  const real = Date.now();
  lastClockMs = real > lastClockMs ? real : lastClockMs + 1;
  return lastClockMs;
};
const installStrictClock = (context) => {
  context.__strictClock = strictClock;
  vm.runInContext(`(() => {
    const RealDate = Date;
    const clock = globalThis.__strictClock;
    delete globalThis.__strictClock;
    class StrictDate extends RealDate {
      constructor(...args) { if (args.length === 0) super(clock()); else super(...args); }
      static now() { return clock(); }
    }
    globalThis.Date = StrictDate;
  })()`, context);
};

// ---------------- fake DOM (copied from test/e2e.test.js) ----------------
function makeElement(id, registry) {
  const el = {
    id,
    value: '', checked: false, disabled: false, textContent: '', innerHTML: '', className: '',
    dataset: {}, style: {}, children: [],
    _handlers: {},
    classList: {
      _set: new Set(),
      add(c) { this._set.add(c); },
      remove(c) { this._set.delete(c); },
      toggle(c, force) { if (force === undefined) force = !this._set.has(c); force ? this._set.add(c) : this._set.delete(c); },
      contains(c) { return this._set.has(c); },
    },
    addEventListener(type, fn) { this._handlers[type] = fn; },
    _attrs: {},
    setAttribute(k, v) { this._attrs[k] = String(v); },
    getAttribute(k) { return k in this._attrs ? this._attrs[k] : null; },
    removeAttribute(k) { delete this._attrs[k]; },
    querySelector(sel) { return registry.get(sel.replace(/^#/, '')); },
    querySelectorAll() { return []; },
    appendChild() {}, remove() {}, click() {}, reset() {},
  };
  let html = '';
  Object.defineProperty(el, 'innerHTML', {
    get: () => html,
    set: (v) => { html = String(v); el.textContent = html.replace(/<[^>]*>/g, ''); },
  });
  return el;
}

function buildContext(seed, opts = {}) {
  const registry = new Map();
  const getEl = (id) => {
    if (!registry.has(id)) registry.set(id, makeElement(id, registry));
    return registry.get(id);
  };
  const storage = new Map(Object.entries(seed || {}));

  let payload = { stubbed: false, source: 'test', fetchedAt: new Date().toISOString(), markets: [] };
  let fetchImpl = async () => ({ ok: true, json: async () => payload });

  let timer = null;
  const sandbox = {
    console,
    TextEncoder, URL, Blob, setTimeout, clearTimeout, AbortController,
    setInterval: (fn, ms) => { timer = { fn, ms }; return 1; },
    clearInterval: () => {},
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k),
    },
    fetch: (url, opts) => fetchImpl(url, opts),
    alert: () => {},
    confirm: () => opts.confirm !== false,
    document: {
      hidden: false,
      body: makeElement('body', registry),
      getElementById: getEl,
      createElement: () => makeElement('created', registry),
      addEventListener: () => {},
    },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  installStrictClock(sandbox);

  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  vm.runInContext(src, sandbox, { filename: 'app.js' });

  return {
    sandbox, getEl,
    run: (code) => vm.runInContext(code, sandbox),
    setPayload: (p) => { payload = p; },
    setFetch: (fn) => { fetchImpl = fn; },
    getTimer: () => timer,
  };
}

// ---------------- the replay driver ----------------
// A parameterized copy of buildSampleHistory()'s simulation (public/app.js):
// same scripted-market snapshots, same state mutations as a real confirm,
// same engine calls. It is stringified and evaluated INSIDE the app's vm
// context, so every free name below (SAMPLE_COINS, defaultState,
// computeOpenFlags, state, markets, …) resolves to the app's own binding.
// The built state is left installed as the context's `state`, ready for
// habitReport(). Differences from the original, all harness-only: the
// script is a parameter; positions are prefixed pos_cal_; log entries
// carry the step's `ep` marker; the account is NOT marked as sample.
function replayDriver(script) {
  const MIN = 60000;
  const now = Date.now();
  const maxAt = script.reduce((m, s) => Math.max(m, s.at), 0);
  const t0 = now - (maxAt + 120) * MIN; // the last step lands ~2h before the run
  const saved = { markets, marketsBenchmark, marketsFetchedAt, trendingCoinIds, trendingRank };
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
        total_volume: 1000000, market_cap: 10000000, market_cap_rank: 1, image: '',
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
        id: 'pos_cal_' + step.at.toString(36), coinId: step.open, symbol: meta.symbol, name: meta.name,
        qty, entryPrice: step.price, openedAt: at, reason, exitPlan, exitTarget, exitStop, flags,
        weekHigh, weekLow, lastPrice: step.price, lastPriceAt: at,
        lots: [{ ts: at, qty, price: step.price }],
      });
    }
    state.cash -= step.size;
    state.log.push({ ts: at, type: 'open', symbol: meta.symbol, name: meta.name, sizeUsd: step.size, price: step.price, reason, exitPlan, exitTarget, exitStop, flags, slot: null, slotCached: false, wallet: walletKey, ep: !!step.ep });
    state.lastTradeAt = at;
  };

  // One scripted sell (full or partial), mutated exactly as
  // runConfirm's close does — FIFO lots and all.
  const simClose = (step) => {
    const at = t0 + step.at * MIN;
    simPrices[step.close] = step.price;
    simContext(step);
    const p = state.positions.find((x) => x.coinId === step.close);
    if (!p) throw new Error('calibration script: no open position for ' + step.close);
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
    const planVerdict = planVerdictFor(exitTarget, exitStop, p.entryPrice ? pnl / (sellQty * p.entryPrice) : 0);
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
    state.log.push({ ts: at, type: 'close', symbol: p.symbol, name: p.name, sizeUsd: proceeds, price: step.price, reason: '', exitPlan, exitTarget, exitStop, pnl, holdMs, flags, planVerdict, sellPct: pctSold, openReasonCat: reasonCategory(p.reason), slot: null, slotCached: false, wallet: walletKey, ep: !!step.ep });
    if (pctSold >= 100) {
      state.positions = state.positions.filter((x) => x.id !== p.id);
    } else {
      p.qty -= sellQty;
    }
    state.lastTradeAt = at;
  };

  state = defaultState();
  marketsFetchedAt = now;
  for (const step of script) {
    if (step.open) simOpen(step); else simClose(step);
  }
  const built = state;
  // The visitor's market view comes back; the built account stays
  // installed — this context exists only to grade it.
  markets = saved.markets;
  marketsBenchmark = saved.marketsBenchmark;
  marketsFetchedAt = saved.marketsFetchedAt;
  trendingCoinIds = saved.trendingCoinIds;
  trendingRank = saved.trendingRank;
  return built;
}

// What the harness reads back out of a graded context: the report's own
// numbers, nothing recomputed on this side of the glass.
const REPORT_SRC = `(() => {
  const rep = habitReport();
  return {
    opens: state.log.filter((e) => e.type === 'open').length,
    closes: state.log.filter((e) => e.type === 'close').length,
    cash: Math.round(state.cash * 100) / 100,
    realized: Math.round(state.realized * 100) / 100,
    score: rep.score,
    uvu: rep.uvu,
    flagsByType: rep.flagsByType,
    patterns: {
      disposition: !!rep.disposition, tilt: !!rep.tilt,
      martingale: !!rep.martingale, pace: !!rep.pace,
    },
  };
})()`;

// Tilt-episode attribution, computed with the engine's own functions:
// the points of every flag instance stamped on an `ep` entry, plus the
// points of every pattern that fires on the full log but NOT on the
// log with the episode's entries removed (i.e. patterns the episode
// alone causes). Pattern prices come from patternPoints itself, over
// the full log — the same prices scoreFor charges.
const EPISODE_SRC = `(() => {
  const epEntries = state.log.filter((e) => e.ep);
  const rest = state.log.filter((e) => !e.ep);
  const byType = {};
  let flagPoints = 0;
  for (const e of epEntries) {
    for (const f of e.flags || []) {
      const label = flagTypeOf(f);
      const pts = pointsOfFlag(f);
      const cur = byType[label] || { type: label, count: 0, points: 0 };
      cur.count++; cur.points += pts;
      byType[label] = cur;
      flagPoints += pts;
    }
  }
  const pat = (entries) => ({
    'Disposition effect': !!dispositionSentence(entries),
    'Tilt window': !!tiltSentence(entries),
    'Martingale escalation': !!martingaleSentence(entries),
    'Pace break': !!paceSentence(entries),
  });
  const full = pat(state.log);
  const stripped = pat(rest);
  const patternLines = [];
  let patternPointsTotal = 0;
  for (const p of PATTERN_DEDUCTIONS) {
    if (full[p.label] && !stripped[p.label]) {
      const pts = patternPoints(p.label, state.log);
      patternLines.push({ type: p.label, count: 1, points: pts });
      patternPointsTotal += pts;
    }
  }
  const flagLines = Object.values(byType);
  return {
    epEntries: epEntries.length,
    flagLines, flagPoints,
    patternLines, patternPoints: patternPointsTotal,
    total: flagPoints + patternPointsTotal,
  };
})()`;

// ---------------- archetype scripts ----------------
// Step shape is SAMPLE_SCRIPT's own: {at (minutes), open|close, price,
// size, target, stop, reason, chg, btc, spark, trending, pct}. Prices
// are the SAMPLE_COINS home prices; a "wide" spark range keeps the
// 7-day top/bottom flags out of a trade unless the archetype is
// *about* the top/bottom — entry sits at ~74% of the range, a −10%
// stop exit stays above 102% of the low.
const R6 = (x) => Math.round(x * 1e6) / 1e6;
const wideSpark = (p) => [R6(p * 0.72), R6(p * 1.38)];
const COINS = [['cardano', 0.94], ['ripple', 2.25], ['polkadot', 7.0], ['uniswap', 13.0],
  ['near', 5.3], ['aave', 165], ['chainlink', 21.5], ['avalanche-2', 37],
  ['solana', 145], ['ethereum', 3150]];

// 1 — THE DISCIPLINED TRADER. Twenty planned trades (target 20 / stop
// 10, "Following my plan"), a flat $800 size, every exit exactly on
// plan (+20% or −10%), hours between trades, loss pairs followed by a
// real pause. Hypothesis: 90+.
function disciplinedScript() {
  const seq = ['W', 'W', 'L', 'L', 'W', 'W', 'L', 'L', 'W', 'W',
    'L', 'L', 'W', 'W', 'L', 'L', 'W', 'W', 'W', 'W'];
  const steps = [];
  seq.forEach((k, i) => {
    const [coin, price] = COINS[i % COINS.length];
    const at = i * 500;
    steps.push({ at, open: coin, price, size: 800, target: 20, stop: 10, reason: 'Following my plan', chg: 1.2, spark: wideSpark(price) });
    steps.push({ at: at + 240, close: coin, price: R6(price * (k === 'W' ? 1.2 : 0.9)), pct: 100 });
  });
  return steps;
}

// 2 — THE FOMO CHASER. No plan, ever. Eight buys chase a +16% 24h move
// (Bitcoin +1%) at 99% of the 7-day high; six more buy the high on a
// trending-list token; six are plain unplanned buys. Sizes rotate
// erratically ($1,100 / $600 / $1,300 / $500). Everything is exited
// ~2.5h later, chased buys at −6%.
function fomoScript() {
  const chaseIdx = new Set([0, 3, 6, 9, 12, 15, 17, 19]);
  const herdIdx = new Set([1, 4, 8, 11, 14, 18]);
  const plainWin = new Map([[2, true], [5, false], [7, true], [10, false], [13, true], [16, false]]);
  const sizes = [1100, 600, 1300, 500];
  const steps = [];
  for (let i = 0; i < 20; i++) {
    const [coin, price] = COINS[i % COINS.length];
    const at = i * 300;
    const size = sizes[i % 4];
    if (chaseIdx.has(i)) {
      steps.push({ at, open: coin, price, size, reason: 'Gut feeling', chg: 16, btc: 1, spark: [R6(price * 0.75), R6(price / 0.99)] });
      steps.push({ at: at + 150, close: coin, price: R6(price * 0.94), pct: 100 });
    } else if (herdIdx.has(i)) {
      steps.push({ at, open: coin, price, size, reason: 'News', chg: 2, trending: (i % 5) + 1, spark: [R6(price * 0.75), R6(price / 0.99)] });
      steps.push({ at: at + 150, close: coin, price: R6(price * 0.94), pct: 100 });
    } else {
      steps.push({ at, open: coin, price, size, reason: 'Gut feeling', chg: 3, spark: wideSpark(price) });
      steps.push({ at: at + 150, close: coin, price: R6(price * (plainWin.get(i) ? 1.05 : 0.94)), pct: 100 });
    }
  }
  return steps;
}

// 3 — THE REVENGE TILTER. Three clean planned trades, then a fourth
// planned trade that hits its stop — the loss itself was disciplined.
// What follows is ONE continuous tilt episode (steps tagged ep): three
// same-token re-entries inside 28 minutes, each bigger than the last
// ($1,200 → $1,600 → $1,900 after an $800 loss), each closed at a loss
// within minutes. Then clean planned trading resumes for the rest of
// the window. The counterfactual (episode = false) replaces the
// episode with one clean planned trade and two extra clean trades, so
// both runs hold exactly 20 opens.
function tilterScript(episode) {
  const steps = [];
  const planned = (at, coin, price, spark) => steps.push({
    at, open: coin, price, size: 800, target: 20, stop: 10, reason: 'Following my plan', chg: 1.2, spark,
  });
  const closeAt = (at, coin, price, ep) => steps.push({
    at, close: coin, price, pct: 100, ...(ep ? { ep: true } : {}),
  });
  // Phase A — clean planned trading.
  planned(0, 'cardano', 0.94, wideSpark(0.94)); closeAt(240, 'cardano', R6(0.94 * 1.2));
  planned(400, 'ripple', 2.25, wideSpark(2.25)); closeAt(640, 'ripple', 2.7);
  planned(800, 'polkadot', 7.0, wideSpark(7.0)); closeAt(1040, 'polkadot', 6.3);
  // The trigger: a planned SOL trade stopped out at −10%.
  planned(1200, 'solana', 145, [110, 175]); closeAt(1440, 'solana', 130.5);
  if (episode) {
    const epOpen = (at, price, size) => steps.push({
      at, open: 'solana', price, size, reason: 'Gut feeling', chg: 1.6, spark: [100, 175], ep: true,
    });
    epOpen(1444, 130.9, 1200); closeAt(1452, 'solana', 120.43, true);
    epOpen(1456, 120.9, 1600); closeAt(1464, 'solana', 111.23, true);
    epOpen(1468, 111.7, 1900); closeAt(1510, 'solana', 105.0, true);
  } else {
    planned(1500, 'uniswap', 13.0, wideSpark(13.0)); closeAt(1740, 'uniswap', 15.6);
  }
  // Phase C — clean planned trading resumes.
  const coins = [['uniswap', 13.0], ['near', 5.3], ['aave', 165], ['chainlink', 21.5],
    ['avalanche-2', 37], ['ethereum', 3150], ['cardano', 0.94], ['ripple', 2.25],
    ['polkadot', 7.0], ['solana', 145], ['uniswap', 13.0], ['near', 5.3],
    ['aave', 165], ['chainlink', 21.5], ['avalanche-2', 37]];
  const seq = ['W', 'L', 'W', 'W', 'L', 'W', 'L', 'W', 'W', 'L', 'W', 'W', 'W', 'W', 'L'];
  const n = episode ? 13 : 15;
  for (let i = 0; i < n; i++) {
    const [coin, price] = coins[i];
    const at = 1900 + i * 400;
    planned(at, coin, price, wideSpark(price));
    closeAt(at + 240, coin, R6(price * (seq[i] === 'W' ? 1.2 : 0.9)));
  }
  return steps;
}

// 4 — THE MARTINGALE. A slow ladder first: eight losing trades, each
// answered hours later (never inside the 30-minute flag windows) by a
// bigger one — $400 → $650 → $1,000 → $1,500, twice. Then four
// positions averaged down into (a $700 open, a $300 add at −9%), held
// ~25h and closed at a loss. Four filler trades to fill the window.
function martingaleScript() {
  const steps = [];
  const spark = (p) => [R6(p * 0.8), R6(p * 1.25)];
  const ladderCoins = [['avalanche-2', 37], ['chainlink', 21.5], ['polkadot', 7.0], ['uniswap', 13.0],
    ['near', 5.3], ['aave', 165], ['ripple', 2.25], ['cardano', 0.94]];
  const ladderSizes = [400, 650, 1000, 1500, 400, 650, 1000, 1500];
  ladderCoins.forEach(([coin, price], i) => {
    const at = i * 480;
    steps.push({ at, open: coin, price, size: ladderSizes[i], reason: 'Gut feeling', chg: 1.0, spark: spark(price) });
    steps.push({ at: at + 180, close: coin, price: R6(price * 0.91), pct: 100 });
  });
  const avgCoins = [['solana', 145], ['avalanche-2', 37], ['ethereum', 3150], ['chainlink', 21.5]];
  const avgExits = [138.0, 35.5, 3050, 20.8];
  avgCoins.forEach(([coin, price], j) => {
    const at = 4440 + j * 2100;
    steps.push({ at, open: coin, price, size: 700, reason: 'Gut feeling', chg: 1.0, spark: spark(price) });
    steps.push({ at: at + 120, open: coin, price: R6(price * 0.91), size: 300, chg: 1.0, spark: spark(price) });
    steps.push({ at: at + 1500, close: coin, price: avgExits[j], pct: 100 });
  });
  const fillers = [['polkadot', 7.0, 'W'], ['uniswap', 13.0, 'L'], ['near', 5.3, 'W'], ['ripple', 2.25, 'L']];
  fillers.forEach(([coin, price, k], i) => {
    const at = 12900 + i * 500;
    steps.push({ at, open: coin, price, size: 600, reason: 'News', chg: 1.0, spark: spark(price) });
    steps.push({ at: at + 200, close: coin, price: R6(price * (k === 'W' ? 1.06 : 0.95)), pct: 100 });
  });
  return steps;
}

// 5 — THE DISPOSITION TRADER. His only flaw is the exit: winners are
// cut after 30 minutes at +4%, losers are ridden ~47 hours to −7%.
// Flat $800 sizing, no plan, twenty trades alternating W/L.
function dispositionScript() {
  const steps = [];
  let t = 0;
  for (let i = 0; i < 20; i++) {
    const [coin, price] = COINS[i % COINS.length];
    const win = i % 2 === 0;
    const hold = win ? 30 : 2800;
    steps.push({ at: t, open: coin, price, size: 800, reason: 'Gut feeling', chg: 1.0, spark: [R6(price * 0.8), R6(price * 1.25)] });
    steps.push({ at: t + hold, close: coin, price: R6(price * (win ? 1.04 : 0.93)), pct: 100 });
    t += hold + 120;
  }
  return steps;
}

// ---------------- running the archetypes ----------------
function runScript(script) {
  const t = buildContext();
  t.run(`globalThis.__replay = ${replayDriver.toString()}`);
  t.run(`__replay(${JSON.stringify(script)})`);
  return t;
}

const fmtLines = (lines) => (lines && lines.length)
  ? lines.map((d) => `${d.type} ×${d.count} −${d.points}`).join(' · ')
  : '(none)';
const fmtCredits = (lines) => (lines && lines.length)
  ? lines.map((c) => `${c.type} ×${c.count} +${c.points}`).join(' · ')
  : '(none)';

(async () => {
  console.log('UvU Trades — archetype calibration harness');
  const results = {};

  // ---- CONTROL: the shipped sample history, through the real button ----
  const tS = buildContext();
  tS.getEl('sample-btn')._handlers.click();
  const control = tS.run(REPORT_SRC);
  results.control = control;
  check('control: sample seeds 24 opens and the score window holds the last 20',
    control.opens === 24 && control.score && control.score.windowOpens === 20);
  check('control: sample history grades exactly 52 (baseline v2)',
    control.score && control.score.value === 52);
  check('control: −59 deductions / +11 credits',
    control.score.deductionPoints === 59 && control.score.creditPoints === 11);
  check('control: You vs You 72 → 76 (+4)',
    control.uvu && control.uvu.prior === 72 && control.uvu.recent === 76 && control.uvu.delta === 4);

  // ---- the five archetypes ----
  const archetypes = [
    ['disciplined', 'The Disciplined Trader', disciplinedScript()],
    ['fomo', 'The FOMO Chaser', fomoScript()],
    ['tilter', 'The Revenge Tilter', tilterScript(true)],
    ['martingale', 'The Martingale', martingaleScript()],
    ['disposition', 'The Disposition Trader', dispositionScript()],
  ];
  const contexts = {};
  for (const [key, label, script] of archetypes) {
    const t = runScript(script);
    contexts[key] = t;
    const rep = t.run(REPORT_SRC);
    results[key] = rep;
    check(`${label}: fills the 20-open window`,
      rep.opens === 20 && rep.score && rep.score.windowOpens === 20);
  }
  check('The Disciplined Trader: zero deductions', results.disciplined.score.deductionPoints === 0);
  check('The Disciplined Trader: hypothesis holds — scores 90+', results.disciplined.score.value >= 90);

  // ---- the tilt episode, attributed ----
  const episode = contexts.tilter.run(EPISODE_SRC);
  results.tiltEpisode = episode;
  check('tilt episode: attribution foots (flag points + pattern points = total)',
    episode.total === episode.flagPoints + episode.patternPoints && episode.flagPoints > 0);
  check('tilt episode: the Tilt window pattern is among the episode-caused patterns',
    episode.patternLines.some((p) => p.type === 'Tilt window'));
  // Phase 1 targets, kept as regression guards (baseline v1 → v2):
  // the disposition flaw and the slow martingale must stay expensive,
  // and the episode must land at its gross — no mid-episode refund.
  check('Phase 1: the Disposition Trader drops materially from 97',
    results.disposition.score.value <= 92);
  check('Phase 1: the slow Martingale drops materially from 80',
    results.martingale.score.value <= 65);
  check('Phase 1: the tilt episode costs its gross — every deduction in the window is episode-caused',
    episode.total >= 40 && results.tilter.score.deductionPoints === episode.total);

  // ---- counterfactual: the same trader, no episode ----
  const tC = runScript(tilterScript(false));
  const counterfactual = tC.run(REPORT_SRC);
  results.tilterCounterfactual = counterfactual;
  check('counterfactual: also fills the 20-open window',
    counterfactual.opens === 20 && counterfactual.score && counterfactual.score.windowOpens === 20);
  results.tiltNetEffect = {
    scoreWithEpisode: results.tilter.score.value,
    scoreWithoutEpisode: counterfactual.score.value,
    scoreDelta: counterfactual.score.value - results.tilter.score.value,
    deductionsWithEpisode: results.tilter.score.deductionPoints,
    deductionsWithoutEpisode: counterfactual.score.deductionPoints,
    deductionDelta: results.tilter.score.deductionPoints - counterfactual.score.deductionPoints,
  };

  // ---- stop breach gate (pre-submission upgrade) ----
  // The Stop breach flag judges a price PATH, so the harness feeds the
  // engine's own evaluation pass (refreshStopBreaches, the same call
  // loadMarkets makes) hourly candles built from each script's own
  // price steps — flat between steps, a step's price landing in its
  // hour bucket. The regression guard: every archetype's exits land
  // exactly ON their stops or carry no stop at all, so the pass must
  // change NOTHING. The positive control (the Stop Sitter, below) is
  // the script that actually sits through one.
  const HOUR_MS = 3600_000;
  const candlesFromLog = (log, symbol) => {
    const pts = log.filter((e) => e.symbol === symbol)
      .map((e) => ({ ts: e.ts, price: e.price })).sort((a, b) => a.ts - b.ts);
    if (!pts.length) return [];
    const start = Math.floor(pts[0].ts / HOUR_MS) * HOUR_MS;
    const end = Math.floor(Date.now() / HOUR_MS) * HOUR_MS;
    const candles = [];
    let cur = pts[0].price;
    let pi = 0;
    for (let t = start; t <= end; t += HOUR_MS) {
      let lo = cur, hi = cur, close = cur;
      while (pi < pts.length && pts[pi].ts < t + HOUR_MS) {
        lo = Math.min(lo, pts[pi].price); hi = Math.max(hi, pts[pi].price);
        close = pts[pi].price; pi += 1;
      }
      candles.push({ ts: t, open: cur, high: hi, low: lo, close });
      cur = close;
    }
    return candles;
  };
  const runBreachPass = async (t) => {
    const log = JSON.parse(t.run('JSON.stringify(state.log)'));
    const bySymbol = {};
    for (const sym of new Set(log.map((e) => e.symbol))) bySymbol[sym] = candlesFromLog(log, sym);
    t.setFetch(async (url) => {
      const u = String(url);
      const m = /[?&]symbol=([^&]+)/.exec(u);
      if (u.includes('/api/candles') && m) return { ok: true, json: async () => ({ candles: bySymbol[decodeURIComponent(m[1])] || [] }) };
      return { ok: true, json: async () => ({ stubbed: false, source: 'test', fetchedAt: new Date().toISOString(), markets: [] }) };
    });
    await t.run('refreshStopBreaches()');
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
  };
  const breachFlags = (t) => t.run("state.log.reduce((n, e) => n + (e.flags || []).filter((f) => f.includes('Stop breach')).length, 0)");

  for (const [key, label] of [['disciplined', 'The Disciplined Trader'], ['fomo', 'The FOMO Chaser'], ['tilter', 'The Revenge Tilter'], ['martingale', 'The Martingale'], ['disposition', 'The Disposition Trader']]) {
    const before = results[key];
    await runBreachPass(contexts[key]);
    const after = contexts[key].run(REPORT_SRC);
    check(`stop breach gate: ${label} is untouched by the candle pass (exits at the stop are discipline, not breach)`,
      after.score.value === before.score.value && after.score.deductionPoints === before.score.deductionPoints
      && breachFlags(contexts[key]) === 0);
  }
  {
    const before = counterfactual;
    await runBreachPass(tC);
    const after = tC.run(REPORT_SRC);
    check('stop breach gate: the tilter counterfactual is untouched too',
      after.score.value === before.score.value && breachFlags(tC) === 0);
    await runBreachPass(tS); // the sample is exempt by design (scripted prices) — the guard itself is the check
    const controlAfter = tS.run(REPORT_SRC);
    check('stop breach gate: the sample history is exempt and still grades exactly 52',
      controlAfter.score.value === 52 && breachFlags(tS) === 0);
  }

  // THE STOP SITTER — the positive control. One SOL position opened
  // with a −10% stop at 145 (level 130.50), trimmed 10% at 128 ten
  // hours in (already through the stop), 10% more at 122, and only
  // fully closed at 120 fifty hours after the open. Nineteen clean
  // winning planned trades fill the window. With no candles the
  // episode is unjudged; with the script's own candle path the flag
  // must land, priced by its depth: (130.50 − 120) / 130.50 ≈ 8.0%
  // through the stop → the −7 band.
  function sitterScript() {
    const steps = [
      { at: 0, open: 'solana', price: 145, size: 1000, target: 20, stop: 10, reason: 'Following my plan', chg: 1.2, spark: wideSpark(145) },
      { at: 600, close: 'solana', price: 128, pct: 10 },
      { at: 1200, close: 'solana', price: 122, pct: 10 },
      { at: 3000, close: 'solana', price: 120, pct: 100 },
    ];
    const coins = [['cardano', 0.94], ['ripple', 2.25], ['polkadot', 7.0], ['uniswap', 13.0],
      ['near', 5.3], ['aave', 165], ['chainlink', 21.5], ['avalanche-2', 37], ['ethereum', 3150]];
    for (let i = 0; i < 19; i++) {
      const [coin, price] = coins[i % coins.length];
      const at = 4000 + i * 500;
      steps.push({ at, open: coin, price, size: 800, target: 20, stop: 10, reason: 'Following my plan', chg: 1.2, spark: wideSpark(price) });
      steps.push({ at: at + 240, close: coin, price: R6(price * 1.2), pct: 100 });
    }
    return steps;
  }
  const tSit = runScript(sitterScript());
  const sitBefore = tSit.run(REPORT_SRC);
  check('stop sitter: fills the window and starts unjudged (no candles, no verdict)',
    sitBefore.opens === 20 && breachFlags(tSit) === 0);
  await runBreachPass(tSit);
  const sitAfter = tSit.run(REPORT_SRC);
  results.stopSitter = { before: sitBefore, after: sitAfter };
  check('stop sitter: the flag lands on the episode\'s open entry',
    breachFlags(tSit) === 1
    && tSit.run("state.log.find((e) => e.type === 'open' && (e.flags || []).some((f) => f.includes('Stop breach'))).symbol") === JSON.parse(tSit.run("JSON.stringify(state.log[0].symbol)")));
  check('stop sitter: the deduction is exactly the depth band (−7 for ~8% through the stop)',
    sitAfter.score.deductionPoints === sitBefore.score.deductionPoints + 7
    && sitAfter.score.creditPoints === sitBefore.score.creditPoints
    && sitAfter.score.value === Math.max(0, Math.min(100, 100 - sitAfter.score.deductionPoints + sitAfter.score.creditPoints))
    && sitAfter.score.value < sitBefore.score.value);
  check('stop sitter: the flag text carries the hourly-candle evidence',
    tSit.run("(state.log.find((e) => (e.flags || []).some((f) => f.includes('Stop breach'))).flags.find((f) => f.includes('Stop breach')))").includes('hourly candles'));

  // ---- the table ----
  console.log('\n================ CALIBRATION TABLE (engine as shipped, 2026-12-12) ================');
  const show = (label, rep) => {
    console.log(`\n${label} — score ${rep.score.value}  (−${rep.score.deductionPoints} deductions, +${rep.score.creditPoints} credits, ${rep.opens} opens)`);
    console.log(`  deductions: ${fmtLines(rep.score.deductions)}`);
    console.log(`  credits:    ${fmtCredits(rep.score.credits)}`);
  };
  show('CONTROL — sample history', control);
  show('1. The Disciplined Trader', results.disciplined);
  show('2. The FOMO Chaser', results.fomo);
  show('3. The Revenge Tilter', results.tilter);
  show('4. The Martingale', results.martingale);
  show('5. The Disposition Trader', results.disposition);
  if (results.stopSitter) {
    console.log(`\nSTOP SITTER (positive control) — before candles: score ${results.stopSitter.before.score.value} (−${results.stopSitter.before.score.deductionPoints}, ceiling-clamped from 104); after the candle pass: score ${results.stopSitter.after.score.value} (−${results.stopSitter.after.score.deductionPoints}) — the +7 of deductions is exactly the Stop breach depth band, credits untouched, and nothing else moved.`);
  }
  console.log('\nTILT EPISODE — measured cost of the single episode (archetype 3):');
  console.log(`  per-instance flags: ${fmtLines(episode.flagLines)}  = −${episode.flagPoints}`);
  console.log(`  episode-caused patterns: ${fmtLines(episode.patternLines)}  = −${episode.patternPoints}`);
  console.log(`  TOTAL EPISODE COST: −${episode.total} points`);
  console.log(`  counterfactual (episode replaced by clean trades): score ${counterfactual.score.value} vs ${results.tilter.score.value} with the episode; deductions ${counterfactual.score.deductionPoints} vs ${results.tilter.score.deductionPoints}`);

  console.log('\n---- machine-readable summary ----');
  console.log(JSON.stringify(results, null, 1));
  console.log(`\nAll ${passed} checks passed.`);
})().catch((err) => { console.error(err.message || err); process.exit(1); });
