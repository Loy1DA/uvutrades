'use strict';
/**
 * The Paper Desk's own habit engine, loaded read-only from public/app.js.
 *
 * TE-7 requires flag texts and constants "imported from the same
 * definitions as the paper desk (no copies of numbers)", and TE-8 calls the
 * existing pure pattern/report functions. app.js is a browser script with no
 * exports, so it is evaluated once, unmodified, in a private `vm` sandbox
 * with an inert DOM (no network: fetch never resolves; timers are no-ops).
 * The paper desk itself is not touched: the browser still loads the same
 * file, and nothing here writes back to it. If app.js changes a constant or a
 * flag text, Mirror follows automatically.
 *
 * All access goes through `withState(stateLike, fn)`: the sandbox globals
 * that the engine reads (`state`, `markets`, `marketsBenchmark`,
 * `trendingCoinIds`, `trendingRank`) are set for the duration of one
 * synchronous call and restored afterwards.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { COPY } = require('./api');

const APP_JS = path.join(__dirname, '..', 'public', 'app.js');
let ctx = null;

function inertElement() {
  const handler = {
    get(target, prop) {
      if (prop in target) return target[prop];
      if (prop === Symbol.toPrimitive) return () => '';
      return inert; // any unknown property: another inert callable
    },
    set(target, prop, value) { target[prop] = value; return true; },
  };
  const base = function () { return inert; };
  Object.assign(base, { value: '', textContent: '', innerHTML: '', checked: false, disabled: false, dataset: {}, style: {}, hidden: false });
  const inert = new Proxy(base, handler);
  return inert;
}

function load() {
  if (ctx) return ctx;
  const els = new Map();
  const el = (id) => { if (!els.has(id)) els.set(id, inertElement()); return els.get(id); };
  const sandbox = {
    console: { log() {}, warn() {}, error() {}, info() {} },
    TextEncoder, URL, setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {}, AbortController,
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    fetch: () => new Promise(() => {}), // never resolves: no network, ever
    alert() {}, confirm: () => false,
    document: {
      hidden: true, body: el('body'), getElementById: el, createElement: () => inertElement(),
      addEventListener() {}, querySelector: () => inertElement(), querySelectorAll: () => [],
    },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(APP_JS, 'utf8'), sandbox, { filename: 'app.js' });
  const run = (code) => vm.runInContext(code, sandbox);
  // §11.14 C-9: the paper tilt sentence prints new Date(ts).toLocaleString() (app.js:1024).
  // On a server that would be the SERVER's time zone, so inside this private sandbox
  // only, a Date subclass renders that call as the literal token {time}; the FE
  // fills it in from tiltCloseTs in the viewer's locale. app.js is untouched.
  run(`globalThis.Date = class MirrorDate extends Date { toLocaleString() { return ${JSON.stringify(COPY.tiltTimeToken)}; } };`);
  // Setter/getter bridge for the script-scope `let` bindings the engine reads.
  run(`globalThis.__mirrorSwap = (s) => {
    const prev = { state, markets, marketsBenchmark, trendingCoinIds, trendingRank, scoreFor, accountEquity };
    state = s.state; markets = s.markets; marketsBenchmark = s.marketsBenchmark;
    trendingCoinIds = s.trendingCoinIds; trendingRank = s.trendingRank;
    if (s.scoreFor) scoreFor = s.scoreFor;
    if (s.accountEquity) accountEquity = s.accountEquity;
    return prev;
  };`);
  ctx = { sandbox, run, swap: sandbox.__mirrorSwap };
  return ctx;
}

/** Read a top-level constant or function from app.js by name. */
function get(name) {
  if (!/^[A-Za-z_$][\w$]*$/.test(name)) throw new TypeError('bad name');
  return load().run(name);
}

/**
 * Run `fn(engine)` with the sandbox's live globals replaced by a Mirror-only
 * state. Never leaks between calls; synchronous only.
 */
function withState(mirrorState, fn, { scoreFor } = {}) {
  const c = load();
  const prev = c.swap({
    state: mirrorState,
    markets: [],               // no live market list: chasing green has no BTC benchmark and no 24h move
    marketsBenchmark: null,
    trendingCoinIds: new Set(), // herd check cannot run on wallet data
    trendingRank: new Map(),
    scoreFor,
    accountEquity: () => 0,    // a wallet's equity is unknown [WQ-07]: the oversized check cannot fire
  });
  try {
    return fn(get);
  } finally {
    c.swap(prev);
  }
}

module.exports = { get, withState, APP_JS };
