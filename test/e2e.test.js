'use strict';
/**
 * End-to-end test for the UvU Trades front end (public/app.js).
 *
 * Runs app.js in a Node `vm` context with a minimal fake DOM, localStorage,
 * and fetch, then drives the real user flow:
 *   screener load → open (decision log + habit flags) → auto-refresh reprice
 *   → close at a loss → revenge-trade flag → log export builders
 *   → wallet connect/sign paths (verified, declined, absent, unsupported)
 *   → API failure / empty-result error states.
 *
 * Zero dependencies. Run:  npm test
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
const tick = async (n = 6) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };

// ---------------- controlled clock ----------------
// Why this exists: every trade in this suite is submitted in a tight
// loop, and the app stamps each log entry with Date.now(). Two trades
// can land in the same millisecond. The report code orders and windows
// history by those stamps (a close and the opens "after" it; the opens
// before a slice boundary), so a tie silently moves an entry across a
// boundary and the same scenario scores differently from run to run
// (You vs You delta +12 vs +8; tilt window 3 vs 2 opens). A real person
// cannot confirm two trades inside one millisecond, so the test must
// not either. Inside the app's sandbox, Date.now() is the real clock
// but never returns a value it already returned: a tie is bumped by 1 ms.
// Same-millisecond timing is thereby ruled out; nothing else about time changes
// (hold-time, freshness and 30-minute-window checks all still run on
// real, monotonic milliseconds).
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

// ---------------- fake DOM ----------------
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
  // Like a real browser, setting innerHTML also determines textContent.
  let html = '';
  Object.defineProperty(el, 'innerHTML', {
    get: () => html,
    set: (v) => { html = String(v); el.textContent = html.replace(/<[^>]*>/g, ''); },
  });
  return el;
}

// The saved form of the untouched $10,000 desk. A context built with
// NO seed is a RETURNING visitor holding exactly that save: boot
// loads it as-is and every flow below starts from the clean desk it
// always started from. A FIRST-time visitor is a different scenario
// since the first-visit preload shipped — virgin storage boots into
// the sample — so those contexts pass an explicit {} and say so.
const EMPTY_DESK_SAVE = JSON.stringify({
  cash: 10_000, realized: 0, positions: [], log: [],
  lastCloseByCoin: {}, lastFullCloseByCoin: {}, lastClose: null, lastTradeAt: 0,
});

function buildContext(seed, opts = {}) {
  const registry = new Map();
  const getEl = (id) => {
    if (!registry.has(id)) registry.set(id, makeElement(id, registry));
    return registry.get(id);
  };
  if (seed === undefined) seed = { 'uvutrades.v1': EMPTY_DESK_SAVE };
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

const coin = (id, name, symbol, price, chg) => ({
  id, name, symbol, current_price: price, price_change_percentage_24h: chg,
  total_volume: 1_000_000, market_cap: 10_000_000, market_cap_rank: 1, image: '',
});
// Same fixture with a 7-day sparkline series attached (drives the
// bought-the-top / sold-the-bottom flags).
const coinS = (id, name, symbol, price, chg, spark) => ({
  ...coin(id, name, symbol, price, chg), sparkline_in_7d: { price: spark },
});

(async () => {
  console.log('UvU Trades E2E');
  const t = buildContext();
  const { getEl, run } = t;

  // ---- boot + screener on live-shaped data ----
  t.setPayload({
    stubbed: false, source: 'CoinGecko API (test)', fetchedAt: new Date().toISOString(),
    markets: [coin('surge-token', 'Surge Token', 'srg', 100, 12), coin('steady-token', 'Steady Token', 'std', 50, 1)],
  });
  await tick();
  // boot load ran before payload was set (empty) — refresh via the timer path:
  check('auto-refresh timer registered at 60s', t.getTimer() && t.getTimer().ms === 60_000);
  t.getTimer().fn();
  await tick();
  check('screener renders live rows', getEl('screener-body').innerHTML.includes('Surge Token'));
  check('account starts at $10,000 cash', run('state.cash') === 10_000);
  check('hero card: an untraded desk shows the empty state — no chips, callout hidden, no painted score',
    getEl('hero-score-num').textContent === '—' &&
    getEl('hero-flag-chips').innerHTML === '' && getEl('hero-credit-chips').innerHTML === '' &&
    getEl('hero-callout').classList.contains('hidden'));

  // ---- open #1: chasing-green flag + size hint + decision log entry ----
  run("openTradeModal('surge-token')");
  check('chasing-green flag shown before confirming', getEl('modal-flags').innerHTML.includes('Chasing green'));
  getEl('f-size').value = '2500';
  run('updateSizeHint()');
  check('size hint shows % of paper cash', getEl('f-size-hint').textContent.includes('25.0%'));
  getEl('f-reason').value = 'Breakout over resistance with volume.';
  getEl('f-exit-target').value = '20'; getEl('f-exit-stop').value = '10';
  await getEl('trade-form')._handlers.submit({ preventDefault() {} })
  check('position opened', run('state.positions.length') === 1);
  check('cash reduced by size', run('state.cash') === 7_500);
  check('log entry written with flags attached', run('state.log.length') === 1 && run('state.log[0].flags.length') === 2); // chasing green + oversized ($2,500 = 25% of the account)

  // ---- open #2 immediately, a DIFFERENT token never closed: NOT rapid
  // re-entry (Eric's catch, 2026-12-03 — re-entry needs an exit first) ----
  run("openTradeModal('steady-token')");
  check('no rapid re-entry flag on a first buy of a different token', !getEl('modal-flags').innerHTML.includes('Rapid re-entry'));
  getEl('f-size').value = '1000';
  getEl('f-reason').value = 'Second planned position.';
  getEl('f-exit-target').value = '15'; getEl('f-exit-stop').value = '8';
  await getEl('trade-form')._handlers.submit({ preventDefault() {} })
  check('second position opened', run('state.positions.length') === 2 && run('state.cash') === 6_500);

  // ---- price drop + auto-refresh: the stated plan EXECUTES ----
  // This scenario used to close the position by hand at the dropped
  // price. Since plans execute (gap audit Tier 0, block 4), the
  // refresh that lands the $80 price sells the position itself, at
  // its stated stop — the same fill at the same price, booked by the
  // plan instead of by clicks. The manual-close path stays covered
  // by the plan-free and partial-sell scenarios elsewhere here.
  t.setPayload({
    stubbed: false, source: 'CoinGecko API (test)', fetchedAt: new Date().toISOString(),
    markets: [coin('surge-token', 'Surge Token', 'srg', 80, 12), coin('steady-token', 'Steady Token', 'std', 50, 1)],
  });
  t.getTimer().fn();
  await tick();
  check('plan execution: the refresh sold the surge position at its stop (only the steady position remains)',
    run('state.positions.length') === 1 && run('state.positions[0].coinId') === 'steady-token');
  check('plan execution: the fill is the polled price, booked at -$500',
    run("state.log.filter((e) => e.type === 'close').length") === 1 &&
    run("state.log.find((e) => e.type === 'close').price") === 80 &&
    run("state.log.find((e) => e.type === 'close').pnl") === -500);
  check('plan execution: the log entry names itself — autoPlan stop, the plan note, a through-stop verdict (the price gapped past the stop between polls)',
    run("state.log.find((e) => e.type === 'close').autoPlan") === 'stop' &&
    run("String(state.log.find((e) => e.type === 'close').planNote || '').includes('Plan executed — stop hit')") === true &&
    run("state.log.find((e) => e.type === 'close').flags.some((f) => f.includes('Plan executed'))") === false &&
    run("state.log.find((e) => e.type === 'close').planVerdict") === 'through stop');
  check('plan execution: the banner over the positions card says what happened',
    !getEl('plan-exec-banner').classList.contains('hidden') && getEl('plan-exec-banner').innerHTML.includes('Sold Surge Token'));
  check('realized P&L booked at -$500', run('state.realized') === -500);
  check('cash after close is $8,500', run('state.cash') === 8_500);
  check('close recorded for revenge detection', run("state.lastCloseByCoin['surge-token'].pnl") === -500);

  // ---- re-enter the loser immediately: revenge-trade flag ----
  run("openTradeModal('surge-token')");
  check('revenge-trade flag shown', getEl('modal-flags').innerHTML.includes('revenge trade'));
  getEl('trade-cancel')._handlers.click();
  check('cancel leaves account untouched', run('state.positions.length') === 1 && run('state.cash') === 8_500);

  // ---- decision-log export builders ----
  const csv = run('logToCsv()');
  check('CSV export has header + one row per entry', csv.startsWith('timestamp,type,symbol') && csv.trim().split('\n').length === run('state.log.length') + 1);
  check('CSV export carries reasons and flags', csv.includes('Breakout over resistance') && csv.includes('Chasing green'));
  const json = JSON.parse(run('logToJson()'));
  check('JSON export parses with all entries', json.entries.length === run('state.log.length') && json.account.realizedPnl === -500);

  // ---- wallet paths ----
  const status = getEl('wallet-status');
  const clickWallet = () => getEl('wallet-btn')._handlers.click();

  t.sandbox.phantom = undefined; t.sandbox.solana = undefined;
  await clickWallet();
  check('no wallet → clean install message', status.textContent.includes('No Solana wallet detected'));

  // A REAL ed25519 keypair: the app verifies the signature against the
  // wallet's public key (RFC 8032), so the stub must actually sign.
  const { generateKeyPairSync, sign: edSign, webcrypto } = require('node:crypto');
  t.sandbox.crypto = webcrypto;
  const kp = generateKeyPairSync('ed25519');
  const pubRaw = Buffer.from(kp.publicKey.export({ format: 'jwk' }).x, 'base64url');
  const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  const b58encode = (buf) => {
    let n = BigInt('0x' + buf.toString('hex'));
    let out = '';
    while (n > 0n) { out = B58[Number(n % 58n)] + out; n /= 58n; }
    for (const b of buf) { if (b === 0) out = '1' + out; else break; }
    return out || '1';
  };
  const pubkeyStr = b58encode(pubRaw);
  let signedMessage = null;
  t.sandbox.phantom = { solana: {
    isPhantom: true,
    connect: async () => ({ publicKey: { toString: () => pubkeyStr } }),
    signMessage: async (msg, enc) => { signedMessage = { msg, enc }; return { signature: edSign(null, Buffer.from(msg), kp.privateKey) }; },
  } };
  await clickWallet();
  check('connect + sign verifies (a real ed25519 signature)', status.textContent.includes('Connected & verified'));
  check('sign-message is the human-readable proof', signedMessage && signedMessage.enc === 'utf8' &&
    new TextDecoder().decode(signedMessage.msg).includes('UvU Trades login proof') &&
    new TextDecoder().decode(signedMessage.msg).includes(pubkeyStr));
  check('verified connect loads the wallet its own fresh paper account',
    run('state.log.length') === 0 && run('state.cash') === 10000);
  check('guest account is preserved untouched under its own key',
    run("JSON.parse(localStorage.getItem('uvutrades.v1')).realized") === -500);
  await clickWallet(); // the button is now Disconnect
  check('disconnect returns to the guest account, history intact',
    run('state.realized') === -500 && run('state.log.length') > 0 && status.textContent.includes('guest paper account'));

  // A garbage signature must NOT verify, and must not switch accounts.
  t.sandbox.phantom = { solana: {
    connect: async () => ({ publicKey: { toString: () => pubkeyStr } }),
    signMessage: async () => ({ signature: new Uint8Array(64).fill(7) }),
  } };
  await clickWallet();
  check('invalid signature → not verified, no account switch',
    status.textContent.includes('did NOT verify') && run('state.realized') === -500);

  t.sandbox.phantom = { solana: {
    connect: async () => ({ publicKey: { toString: () => pubkeyStr } }),
    signMessage: async () => { const e = new Error('User rejected the request.'); e.code = 4001; throw e; },
  } };
  await clickWallet();
  check('declined signature → clean message', status.textContent.includes('signature was declined'));

  t.sandbox.phantom = { solana: {
    connect: async () => { const e = new Error('User rejected the request.'); e.code = 4001; throw e; },
  } };
  await clickWallet();
  check('declined connect → clean message', status.textContent.includes('Connection request declined'));

  t.sandbox.phantom = { solana: {
    connect: async () => ({ publicKey: { toString: () => pubkeyStr } }),
  } };
  await clickWallet();
  check('wallet without signMessage → connected, unverified note', status.textContent.includes('does not support message signing'));

  // ---- market-data error states ----
  // A failed refresh with a good list on screen KEEPS the list and
  // says the refresh failed (round 3) — it no longer empties the app.
  t.setFetch(async () => { throw new Error('network down'); });
  await run('loadMarkets()');
  check('failed refresh keeps the last good list and says so',
    getEl('data-source').textContent.includes('Refresh failed') && getEl('screener-body').innerHTML.includes('Surge Token'));
  // A first-ever failure (nothing to keep) shows the clean error row.
  const tErr = buildContext();
  await tick(); // let the boot load (empty list) finish first
  tErr.setFetch(async () => { throw new Error('network down'); });
  await tErr.run('loadMarkets()');
  check('first-load failure → clean screener error', tErr.getEl('screener-body').innerHTML.includes('failed to load'));
  check('first-load failure → stub banner visible', !tErr.getEl('stub-banner').classList.contains('hidden'));

  t.setFetch(async () => ({ ok: true, json: async () => ({ stubbed: true, stubReason: 'CoinGecko responded 429', source: 'STUB', fetchedAt: new Date().toISOString(), markets: [coin('solana', 'Solana', 'sol', 0, 0)] }) }));
  await run('loadMarkets()');
  check('429 stub with a good list on screen → last good list kept, banner says so (full-product audit)',
    getEl('stub-banner-text').innerHTML.includes('last good prices') && getEl('screener-body').innerHTML.includes('Surge Token'));

  t.setFetch(async () => ({ ok: true, json: async () => ({ stubbed: false, source: 'CoinGecko API (test)', fetchedAt: new Date().toISOString(), markets: [] }) }));
  await run('loadMarkets()');
  check('empty result → clean empty-state message', getEl('screener-body').innerHTML.includes('No tokens returned'));

  // ---- What's Cooking panel ----
  const cookingPayload = {
    stubbed: false, quiet: false, source: 'CoinGecko trending (test)', fetchedAt: new Date().toISOString(),
    specials: [
      { kind: 'category', name: 'The Test Narrative Special', sentence: 'A shelf of test coins everyone is searching for.', freshness: 'On the grill', change24hPct: 4.2 },
      { kind: 'coin', coinId: 'fresh-token', name: 'The Fresh Token Plate', sentence: 'Fresh Token appeared on the most-searched list for the first time.', freshness: 'Just smelling it', change24hPct: 2.1 },
    ],
  };
  const routeFetch = (cooking) => async (url) => url.includes('/api/cooking')
    ? { ok: true, json: async () => cooking }
    : { ok: true, json: async () => ({ stubbed: false, source: 'CoinGecko API (test)', fetchedAt: new Date().toISOString(), markets: [] }) };
  t.setFetch(routeFetch(cookingPayload));
  await run('loadCooking()');
  check("What's Cooking renders specials", getEl('cooking-list').innerHTML.includes('The Test Narrative Special'));
  check("What's Cooking shows freshness labels", getEl('cooking-list').innerHTML.includes('On the grill') && getEl('cooking-list').innerHTML.includes('Just smelling it'));
  check("What's Cooking shows the descriptive sentence", getEl('cooking-list').innerHTML.includes('most-searched list for the first time'));
  check("What's Cooking presents the board as numbered specials with the coin evidence line",
    getEl('cooking-list').innerHTML.includes('Special Nº 1') && getEl('cooking-list').innerHTML.includes('Special Nº 2') &&
    getEl('cooking-list').innerHTML.includes('#1 on the most-searched list') &&
    getEl('cooking-list').innerHTML.includes('24h +2.10%'));

  t.setFetch(routeFetch({ stubbed: false, quiet: true, source: 'CoinGecko trending (test)', fetchedAt: new Date().toISOString(), specials: [] }));
  await run('loadCooking()');
  check("What's Cooking quiet state renders cleanly", getEl('cooking-list').innerHTML.includes("kitchen's quiet"));

  t.setFetch(async () => { throw new Error('network down'); });
  await run('loadCooking()');
  check("What's Cooking fetch failure → clean quiet state, no crash", getEl('cooking-list').innerHTML.includes("kitchen's quiet") && getEl('cooking-source').textContent.includes('could not be reached'));

  // ---- top-100 universe + token search ----
  let surgePrice = 100;
  let lastMarketUrl = '';
  const widePayload = () => ({
    stubbed: false, source: 'CoinGecko API (test)', fetchedAt: new Date().toISOString(),
    markets: [
      // surge-token carries the server's Solana-ecosystem stamp (the
      // tracked-set marker); the other two do not.
      { ...coin('surge-token', 'Surge Token', 'srg', surgePrice, 12), solana_ecosystem: true },
      coin('steady-token', 'Steady Token', 'std', 50, 1),
      coin('quiet-token', 'Quiet Token', 'qtt', 10, 0),
    ],
  });
  t.setFetch(async (url) => {
    if (url.includes('/api/markets')) {
      lastMarketUrl = url;
      return { ok: true, json: async () => widePayload() };
    }
    return { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) };
  });
  await run('loadMarkets()');
  check('app requests per_page=100', lastMarketUrl.includes('per_page=100'));
  // The Solana-ecosystem view is a client-side filter over the loaded
  // list (walk fix, 2026-12-12): the old second server view could
  // fail silently and leave the full list standing, so the toggle
  // read as doing nothing. Now flipping it refetches nothing and
  // simply re-renders the marked rows.
  lastMarketUrl = '';
  getEl('solana-toggle').checked = true;
  getEl('solana-toggle')._handlers.change();
  check('Solana filter: flipping the toggle refetches nothing (no second view to fail)',
    lastMarketUrl === '');
  check('Solana filter: only the marked Solana-ecosystem rows stay on screen',
    getEl('screener-body').innerHTML.includes('Surge Token') &&
    !getEl('screener-body').innerHTML.includes('Steady Token') &&
    !getEl('screener-body').innerHTML.includes('Quiet Token'));
  check('Solana filter: the count line tells the filtered truth',
    getEl('search-count').textContent.includes('1 of 3'));
  getEl('solana-toggle').checked = false;
  getEl('solana-toggle')._handlers.change();
  check('Solana filter: unticking restores the full list and clears the count',
    ['Surge Token', 'Steady Token', 'Quiet Token'].every((n) => getEl('screener-body').innerHTML.includes(n)) &&
    getEl('search-count').textContent === '');
  await run('loadMarkets()');

  const searchBox = getEl('token-search');
  const typeSearch = (v) => { searchBox.value = v; searchBox._handlers.input(); };
  check('no search → all rows shown', ['Surge Token', 'Steady Token', 'Quiet Token'].every((n) => getEl('screener-body').innerHTML.includes(n)));

  typeSearch('quiet');
  check('search filters rows by name', getEl('screener-body').innerHTML.includes('Quiet Token') && !getEl('screener-body').innerHTML.includes('Surge Token'));
  check('search shows result count', getEl('search-count').textContent.includes('1 of 3'));
  typeSearch('SRG');
  check('search filters rows by symbol (case-insensitive)', getEl('screener-body').innerHTML.includes('Surge Token') && !getEl('screener-body').innerHTML.includes('Steady Token'));
  typeSearch('zzz-no-match');
  check('search with no matches → clean empty-search row', getEl('screener-body').innerHTML.includes('No tokens match your search'));
  typeSearch('');
  check('clearing search restores all rows', ['Surge Token', 'Steady Token', 'Quiet Token'].every((n) => getEl('screener-body').innerHTML.includes(n)) && getEl('search-count').textContent === '');

  // ---- screener paging: 25 rows at a time, Show more widens the window ----
  const manyMarkets = Array.from({ length: 30 }, (_, i) =>
    coin(`tok-${i}`, `Token ${i}`, `tk${i}`, 10 + i, 0));
  t.setFetch(async (url) => {
    if (url.includes('/api/markets')) {
      return { ok: true, json: async () => ({ stubbed: false, source: 'CoinGecko API (test)', fetchedAt: new Date().toISOString(), markets: manyMarkets }) };
    }
    return { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) };
  });
  await run('loadMarkets()');
  const rowCount = () => (getEl('screener-body').innerHTML.match(/data-trade=/g) || []).length;
  check('screener renders only the first page of 25 rows', rowCount() === 25);
  check('Show more button offers the remaining rows', !getEl('screener-more').classList.contains('hidden') && getEl('screener-more').textContent.includes('5 of 30'));
  await run('showMoreScreener()');
  check('Show more renders all 30 rows', rowCount() === 30);
  check('Show more button hides once the list is exhausted', getEl('screener-more').classList.contains('hidden'));
  // Restore the 3-token universe for the position tests below.
  t.setFetch(async (url) => {
    if (url.includes('/api/markets')) {
      lastMarketUrl = url;
      return { ok: true, json: async () => widePayload() };
    }
    return { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) };
  });
  await run('loadMarkets()');

  // A position in a token that is filtered OUT of the screener view must
  // still reprice after a refresh — positions read the full markets array.
  run("openTradeModal('surge-token')");
  getEl('f-size').value = '1000';
  getEl('f-reason').value = 'Search-section position.';
  // Target 50, not 25: this scenario is about repricing a filtered-out
  // position, and since plans execute, a +30% refresh would sell a
  // +25%-target position before the reprice could be observed.
  getEl('f-exit-target').value = '50'; getEl('f-exit-stop').value = '10';
  await getEl('trade-form')._handlers.submit({ preventDefault() {} })
  typeSearch('quiet'); // surge-token now hidden from the table
  surgePrice = 130;
  await run('loadMarkets()'); // refresh re-applies the filter, keeps the text
  check('refresh preserves the search filter', !getEl('screener-body').innerHTML.includes('Surge Token') && getEl('screener-body').innerHTML.includes('Quiet Token'));
  const pv2 = run("positionValue(state.positions.find(p => p.coinId === 'surge-token'))");
  check('filtered-out position still reprices from full markets (P&L +$300)', pv2.now === 130 && pv2.pnl === 300);
  typeSearch('');

  // ---- optional reason: chips + trade mix (fresh account) ----
  const t2 = buildContext();
  const g2 = t2.getEl, run2 = t2.run;
  t2.setPayload({
    stubbed: false, source: 'CoinGecko API (test)', fetchedAt: new Date().toISOString(),
    markets: [coin('alpha', 'Alpha', 'alp', 100, 0), coin('beta', 'Beta', 'bet', 50, 0)],
  });
  t2.getTimer().fn();
  await tick();
  check('trade mix hidden while there are no opens', g2('log-mix').textContent === '');
  check('pattern line hidden while there are no closes', g2('log-patterns').textContent === '');

  const submit2 = () => g2('trade-form')._handlers.submit({ preventDefault() {} });
  const lastEntry2 = () => run2('state.log[state.log.length - 1]');

  // (a) no reason, no exit plan, no chip → the trade goes through, logged empty
  run2("openTradeModal('alpha')");
  g2('f-size').value = '1000';
  g2('f-reason').value = '';
  g2('f-exit').value = '';
  await submit2();
  check('trade with no reason and no exit plan goes through', run2('state.positions.length') === 1);
  check('no-reason entry stores empty strings', lastEntry2().reason === '' && lastEntry2().exitPlan === '');
  check('empty reason renders gracefully in the log', g2('log-list').innerHTML.includes('Reason:</strong> —'));

  // chip toggle: tapping the selected chip again deselects it
  run2("openTradeModal('beta')");
  g2('chip-plan')._handlers.click();
  check('chip click selects it', g2('chip-plan').classList.contains('chip-on'));
  g2('chip-plan')._handlers.click();
  check('clicking the selected chip again deselects it', !g2('chip-plan').classList.contains('chip-on'));
  g2('trade-cancel')._handlers.click();

  // (b) a selected chip becomes the stored reason
  run2("openTradeModal('beta')");
  g2('chip-gut')._handlers.click();
  g2('f-size').value = '500';
  g2('f-reason').value = '';
  g2('f-exit').value = '';
  await submit2();
  check('selected chip stored as the reason', lastEntry2().reason === 'Gut feeling');

  // (c) typed text overrides the chip
  run2("openTradeModal('alpha')");
  g2('chip-news')._handlers.click();
  g2('f-size').value = '400';
  g2('f-reason').value = 'Typed thesis wins.';
  g2('f-exit').value = '';
  await submit2();
  check('typed reason overrides the chip', lastEntry2().reason === 'Typed thesis wins.');

  // one plan-chip open completes the mix
  run2("openTradeModal('beta')");
  g2('chip-plan')._handlers.click();
  g2('f-size').value = '300';
  g2('f-reason').value = '';
  g2('f-exit').value = '';
  await submit2();
  check('chip selection resets when the modal reopens', run2("openTradeModal('alpha')") === undefined && !g2('chip-plan').classList.contains('chip-on'));
  g2('trade-cancel')._handlers.click();

  // (f) trade mix counts buckets (plan / gut feeling / written / unlabelled)
  check('trade mix counts buckets correctly',
    g2('log-mix').textContent === 'Trade mix: 1 plan · 1 gut feeling · 1 written · 1 unlabelled');

  // ---- size escalation after a loss (fresh account) ----
  const t3 = buildContext();
  const g3 = t3.getEl, run3 = t3.run;
  let gammaPrice = 100;
  const gammaPayload = () => ({
    stubbed: false, source: 'CoinGecko API (test)', fetchedAt: new Date().toISOString(),
    markets: [coin('gamma', 'Gamma', 'gam', gammaPrice, 0)],
  });
  t3.setFetch(async (url) => url.includes('/api/markets')
    ? { ok: true, json: async () => gammaPayload() }
    : { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) });
  await tick(); // let the boot load settle before reloading with the new fetch
  await run3('loadMarkets()');
  const submit3 = () => g3('trade-form')._handlers.submit({ preventDefault() {} });
  const openGamma = async (size) => {
    run3("openTradeModal('gamma')");
    g3('f-size').value = String(size);
    g3('f-reason').value = '';
    g3('f-exit').value = '';
    await submit3();
  };
  const closeGamma = async () => {
    const id = run3('state.positions[0].id');
    run3(`closePosition('${id}')`);
    run3('setSellPct(100)'); // full exit intended (the box now opens on a 50% trim)
    await submit3();
  };
  const lastFlags3 = () => run3("state.log[state.log.length - 1].flags.join(' ')");

  await openGamma(1000);              // 10 GAM @ 100
  gammaPrice = 50;
  await run3('loadMarkets()');
  await closeGamma();                 // losing close, entry size 1000
  check('last close recorded with entry size', run3('state.lastClose.pnl') === -500 && run3('state.lastClose.sizeUsd') === 1000);
  await openGamma(2000);              // bigger, within 30 min of the red close
  check('sizing-up flag fires on a bigger re-open after a loss', lastFlags3().includes('Sizing up after a loss'));

  gammaPrice = 25;
  await run3('loadMarkets()');
  await closeGamma();                 // losing close, entry size 2000
  await openGamma(500);               // smaller this time
  check('no sizing-up flag when the new trade is smaller', !lastFlags3().includes('Sizing up after a loss'));

  gammaPrice = 100;
  await run3('loadMarkets()');
  await closeGamma();                 // winning close (entry size 500)
  check('winning close recorded as last close', run3('state.lastClose.pnl') > 0);
  await openGamma(2000);              // bigger, but the last close was a win
  check('no sizing-up flag after a winning close', !lastFlags3().includes('Sizing up after a loss'));

  // ---- disposition effect pattern (fresh account) ----
  const t4 = buildContext();
  const g4 = t4.getEl, run4 = t4.run;
  let deltaPrice = 100;
  t4.setFetch(async (url) => url.includes('/api/markets')
    ? { ok: true, json: async () => ({ stubbed: false, source: 'CoinGecko API (test)', fetchedAt: new Date().toISOString(), markets: [coin('delta', 'Delta', 'del', deltaPrice, 0)] }) }
    : { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) });
  await tick(); // let the boot load settle before reloading with the new fetch
  await run4('loadMarkets()');
  const submit4 = () => g4('trade-form')._handlers.submit({ preventDefault() {} });
  // Open at the current price, backdate the position's openedAt, move the
  // price, and close — producing a close with a controlled holdMs and P&L sign.
  const roundTrip4 = async (holdMin, exitPrice) => {
    run4("openTradeModal('delta')");
    g4('f-size').value = '1000';
    g4('f-reason').value = '';
    g4('f-exit').value = '';
    await submit4();
    run4(`state.positions[state.positions.length - 1].openedAt = Date.now() - ${holdMin * 60000}`);
    run4(`state.positions[state.positions.length - 1].lots.forEach(l => { l.ts = Date.now() - ${holdMin * 60000}; })`); // hold time is measured from the lots
    deltaPrice = exitPrice;
    await run4('loadMarkets()');
    const id = run4('state.positions[0].id');
    run4(`closePosition('${id}')`);
    run4('setSellPct(100)'); // full exit intended (the box now opens on a 50% trim)
    await submit4();
    deltaPrice = 100;
    await run4('loadMarkets()');
  };

  await roundTrip4(10, 110);   // winner, held ~10 min
  await roundTrip4(20, 110);   // winner, held ~20 min
  check('close entries carry holdMs', run4("state.log.filter(e => e.type === 'close').every(e => typeof e.holdMs === 'number')"));
  check('pattern hidden with winners only', g4('log-patterns').textContent === '');
  await roundTrip4(300, 90);   // loser, held ~5 h
  check('pattern hidden with only 1 losing close', g4('log-patterns').textContent === '');
  await roundTrip4(360, 90);   // loser, held ~6 h
  check('disposition pattern appears (2 fast winners, 2 slow losers)',
    g4('log-patterns').textContent.includes('Pattern noticed') && g4('log-patterns').textContent.includes('disposition effect'));
  check('pattern line quotes both average holds',
    g4('log-patterns').textContent.includes('average win held 15 min') && g4('log-patterns').textContent.includes('average loss held 5.5 h'));
  check('log pattern line states its scope (all trades — a different scope from the report window)',
    g4('log-patterns').textContent.includes('Measured over all your trades.'));

  // ---- 7d sparklines + colspan 10 + habit report (fresh account) ----
  const t5 = buildContext();
  const g5 = t5.getEl, run5 = t5.run;
  let riserPrice = 100;
  // A rising week. The floor (80) stays below this scenario's exit prices
  // (90/120) so the sold-the-bottom flag stays out of a history that was
  // scripted for other flags.
  const sparkUp = Array.from({ length: 50 }, (_, i) => 80 + i);
  const t5Markets = () => ({
    stubbed: false, source: 'CoinGecko API (test)', fetchedAt: new Date().toISOString(),
    markets: [
      { ...coin('riser', 'Riser', 'ris', riserPrice, 12), sparkline_in_7d: { price: sparkUp } },
      coin('calm', 'Calm', 'clm', 50, 0), // no sparkline data at all
    ],
  });
  const t5Fetch = async (url) => url.includes('/api/markets')
    ? { ok: true, json: async () => t5Markets() }
    : { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) };
  t5.setFetch(t5Fetch);
  await tick(); // let the boot load settle before reloading with the new fetch
  await run5('loadMarkets()');

  // (a) sparkline renders as inline SVG; missing data degrades to a dash
  check('screener renders an SVG sparkline when data is present',
    g5('screener-body').innerHTML.includes('<svg') && g5('screener-body').innerHTML.includes('<polyline'));
  check('sparkline renders at the compact 64px width (screener table fit)',
    g5('screener-body').innerHTML.includes('width="64"'));
  check('rising week draws in the green of the pos palette', g5('screener-body').innerHTML.includes('#14f195'));
  check('token without sparkline data renders a dash, no crash',
    g5('screener-body').innerHTML.includes('Calm') && g5('screener-body').innerHTML.includes('—'));

  // (b) every screener empty-state row spans the new 8 columns
  t5.setFetch(async (url) => url.includes('/api/markets')
    ? { ok: true, json: async () => ({ stubbed: false, source: 'CoinGecko API (test)', fetchedAt: new Date().toISOString(), markets: [] }) }
    : { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) });
  await run5('loadMarkets()');
  check('no-data row uses colspan 10', g5('screener-body').innerHTML.includes('colspan="10"') && g5('screener-body').innerHTML.includes('No tokens returned'));
  t5.setFetch(async () => { throw new Error('network down'); });
  await run5('loadMarkets()');
  check('error row uses colspan 10', g5('screener-body').innerHTML.includes('colspan="10"') && g5('screener-body').innerHTML.includes('failed to load'));
  t5.setFetch(t5Fetch);
  await run5('loadMarkets()');
  const search5 = g5('token-search');
  search5.value = 'zzz-no-match'; search5._handlers.input();
  check('empty-search row uses colspan 10', g5('screener-body').innerHTML.includes('colspan="10"') && g5('screener-body').innerHTML.includes('No tokens match your search'));
  search5.value = ''; search5._handlers.input();

  // (d) habit report empty state on a fresh account
  check('report shows its empty state before any trades', g5('habit-report').textContent.includes('Make a few trades'));
  check('copy button disabled before any trades', g5('copy-report-btn').disabled === true);

  // (c) a scripted history: 3 opens, 2 closes (1 win, 1 loss), 3 flags of 2 types
  const submit5 = () => g5('trade-form')._handlers.submit({ preventDefault() {} });
  run5("openTradeModal('riser')");           // up 12% on the day → chasing green
  g5('chip-plan')._handlers.click();
  g5('f-size').value = '1000';
  g5('f-reason').value = '';
  g5('f-exit').value = '';
  await submit5();
  run5("openTradeModal('calm')");            // different token, never closed → no flag
  g5('f-size').value = '1000';
  g5('f-reason').value = '';
  g5('f-exit').value = '';
  await submit5();
  riserPrice = 120;
  await run5('loadMarkets()');
  run5(`closePosition('${run5("state.positions.find(p => p.coinId === 'riser').id")}')`);
  run5('setSellPct(100)'); // full exit intended (the box now opens on a 50% trim)
  await submit5();                                  // winning close, +$200
  run5("openTradeModal('riser')");           // rapid re-entry + chasing green again
  g5('f-size').value = '500';
  g5('f-reason').value = '';
  g5('f-exit').value = '';
  await submit5();
  riserPrice = 90;
  await run5('loadMarkets()');
  run5(`closePosition('${run5("state.positions.find(p => p.coinId === 'riser').id")}')`);
  run5('setSellPct(100)'); // full exit intended (the box now opens on a 50% trim)
  await submit5();                                  // losing close, ≈ -$125

  const rep5 = run5('habitReport()');
  check('report counts trades taken and closed trades', rep5.trades === 3 && rep5.closed === 2);
  check('report win rate is 50%', rep5.winRate === 50);
  check('report realized P&L is ≈ +$75', Math.abs(rep5.realized - 75) < 0.01);
  check('report flags total is 3', rep5.flagsTotal === 3);
  check('report breaks flags down by type',
    JSON.stringify(rep5.flagsByType) === JSON.stringify([
      { type: 'Rapid re-entries', count: 1 },
      { type: 'Chasing green', count: 2 },
    ]));
  check('report reuses the trade-mix line', rep5.mix === 'Trade mix: 1 plan · 2 unlabelled');
  check('report card renders the headline stats',
    g5('habit-report').innerHTML.includes('Trades taken') && g5('habit-report').innerHTML.includes('50%'));
  check('report card renders the flag breakdown',
    g5('habit-report').innerHTML.includes('Chasing green ×2') && g5('habit-report').innerHTML.includes('Rapid re-entries ×1'));
  check('copy button enabled once there are trades', g5('copy-report-btn').disabled === false);

  // (e) the copyable plain-text report
  const reportText5 = run5('reportToText()');
  check('report text carries title, win rate and a flag type',
    reportText5.startsWith('UvU Trades — Habit Report') &&
    reportText5.includes('Win rate: 50%') && reportText5.includes('Chasing green: 2'));
  check('report text ends with the live demo URL',
    reportText5.trimEnd().endsWith('https://paper-desk-tc1w.onrender.com/'));
  let copiedText = null;
  t5.sandbox.navigator = { clipboard: { writeText: async (txt) => { copiedText = txt; } } };
  await g5('copy-report-btn')._handlers.click();
  await tick();
  check('copy button writes the report via the clipboard API', copiedText === reportText5);
  check('copy button confirms with Copied!', g5('copy-report-btn').textContent === 'Copied!');

  // ---- (f) disposition sentence inside the habit report (fresh account) ----
  const t6 = buildContext();
  const g6 = t6.getEl, run6 = t6.run;
  let delta2Price = 100;
  t6.setFetch(async (url) => url.includes('/api/markets')
    ? { ok: true, json: async () => ({ stubbed: false, source: 'CoinGecko API (test)', fetchedAt: new Date().toISOString(), markets: [coin('delta', 'Delta', 'del', delta2Price, 0)] }) }
    : { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) });
  await tick(); // let the boot load settle before reloading with the new fetch
  await run6('loadMarkets()');
  const submit6 = () => g6('trade-form')._handlers.submit({ preventDefault() {} });
  const roundTrip6 = async (holdMin, exitPrice) => {
    run6("openTradeModal('delta')");
    g6('f-size').value = '1000';
    g6('f-reason').value = '';
    g6('f-exit').value = '';
    await submit6();
    run6(`state.positions[state.positions.length - 1].openedAt = Date.now() - ${holdMin * 60000}`);
    run6(`state.positions[state.positions.length - 1].lots.forEach(l => { l.ts = Date.now() - ${holdMin * 60000}; })`); // hold time is measured from the lots
    delta2Price = exitPrice;
    await run6('loadMarkets()');
    const id = run6('state.positions[0].id');
    run6(`closePosition('${id}')`);
    run6('setSellPct(100)'); // full exit intended (the box now opens on a 50% trim)
    await submit6();
    delta2Price = 100;
    await run6('loadMarkets()');
  };
  await roundTrip6(10, 110);   // winner, held ~10 min
  await roundTrip6(20, 110);   // winner, held ~20 min
  await roundTrip6(300, 90);   // loser, held ~5 h
  await roundTrip6(360, 90);   // loser, held ~6 h
  check('report builder carries the disposition sentence',
    (run6('habitReport().disposition') || '').includes('disposition effect'));
  check('report card renders the disposition sentence',
    g6('habit-report').innerHTML.includes('Pattern noticed') && g6('habit-report').innerHTML.includes('disposition effect'));
  check('report text carries the disposition sentence',
    run6('reportToText()').includes('average win held 15 min'));
  check('report disposition sentence states its scope (the score window, not all trades)',
    (run6('habitReport().disposition') || '').includes('score window'));
  check('report flags line counts fired flags and says so (not flag types)',
    g6('habit-report').innerHTML.includes('Habit flags fired') &&
    run6('reportToText()').includes('across all your trades'));
  check('decision log keeps a non-breaking space after P&L (never renders "P&L$…")',
    g6('log-list').innerHTML.includes('P&amp;L&nbsp;'));

  // ---- full habit engine: new per-trade flags (fresh account) ----
  const t7 = buildContext();
  const g7 = t7.getEl, run7 = t7.run;
  let toppyPrice = 99, sinkerPrice = 100, bottomyPrice = 100;
  let cooking7 = { stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] };
  const markets7 = () => ({
    stubbed: false, source: 'CoinGecko API (test)', fetchedAt: new Date().toISOString(),
    markets: [
      coinS('toppy', 'Toppy', 'top', toppyPrice, 0, [50, 100, 80]),     // 7d high 100, low 50
      coinS('sinker', 'Sinker', 'snk', sinkerPrice, 0, [10, 500]),     // wide range: top/bottom inert
      coinS('bottomy', 'Bottomy', 'bot', bottomyPrice, 0, [50, 100, 60]), // 7d low 50
      coinS('herd-coin', 'Herd Coin', 'hrd', 20, 0, [10, 500]),
      coinS('plain', 'Plain', 'pln', 30, 0, [10, 500]),
    ],
  });
  t7.setFetch(async (url) => url.includes('/api/cooking')
    ? { ok: true, json: async () => cooking7 }
    : { ok: true, json: async () => markets7() });
  await tick(); // let the boot load settle before reloading with the new fetch
  await run7('loadMarkets()');
  await run7('loadCooking()');
  const submit7 = () => g7('trade-form')._handlers.submit({ preventDefault() {} });
  const open7 = async (id, size) => {
    run7(`openTradeModal('${id}')`);
    g7('f-size').value = String(size);
    g7('f-reason').value = '';
    g7('f-exit').value = '';
    await submit7();
    return run7('state.log[state.log.length - 1]');
  };
  const close7 = async (coinId) => {
    const id = run7(`state.positions.find(p => p.coinId === '${coinId}').id`);
    run7(`closePosition('${id}')`);
    run7('setSellPct(100)'); // full exit intended (the box now opens on a 50% trim)
    await submit7();
    return run7('state.log[state.log.length - 1]');
  };

  // Bought the top: price 99 is within 2% of the 7-day high (100)
  run7("openTradeModal('toppy')");
  check('bought-the-top flag shown in the pre-confirm banner', g7('modal-flags').innerHTML.includes('Bought the top'));
  g7('trade-cancel')._handlers.click();
  const topEntry = await open7('toppy', 500);
  check('bought-the-top flag fires at 99% of the 7-day high', topEntry.flags.join(' ').includes('Bought the top'));
  // Boundary (Phase 1 bands): the zone is range position — price 94 sits
  // at 88% of the 50–100 range, below the 90% line — no flag (averaging
  // down fires instead). At 97 the flag WOULD fire now, at the −2 band.
  toppyPrice = 94;
  await run7('loadMarkets()');
  const belowTop = await open7('toppy', 500);
  check('no bought-the-top flag below 90% of the 7-day range', !belowTop.flags.join(' ').includes('Bought the top'));
  check('averaging-down flag fires when adding below the entry price', belowTop.flags.join(' ').includes('Averaging down'));

  // Averaging down on a clean coin: fires below entry, silent above it
  await open7('sinker', 1000);                       // entry 100
  sinkerPrice = 80;
  await run7('loadMarkets()');
  const avgDown = await open7('sinker', 500);
  check('averaging-down flag fires on a second underwater buy', avgDown.flags.join(' ').includes('Averaging down'));
  sinkerPrice = 120;
  await run7('loadMarkets()');
  const avgUp = await open7('sinker', 500);
  check('no averaging-down flag when adding above every entry', !avgUp.flags.join(' ').includes('Averaging down'));

  // Herding: only while the coin is a trending COIN special
  cooking7 = {
    stubbed: false, quiet: false, source: 'CoinGecko trending (test)', fetchedAt: new Date().toISOString(),
    specials: [
      { kind: 'category', name: 'The Crowd Special', sentence: 'A trending group.', freshness: 'On the grill', change24hPct: 5 },
      { kind: 'coin', coinId: 'herd-coin', name: 'The Herd Coin Plate', sentence: 'Herd Coin is being searched.', freshness: 'On the grill', change24hPct: 3 },
    ],
  };
  await run7('loadCooking()');
  const herdEntry = await open7('herd-coin', 300);
  check('herd-check flag fires for a currently-trending coin', herdEntry.flags.join(' ').includes('Herd check'));
  const plainEntry = await open7('plain', 300);
  check('no herd-check flag for a non-trending coin', !plainEntry.flags.join(' ').includes('Herd check'));
  cooking7 = { stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] };
  await run7('loadCooking()');
  const herdQuiet = await open7('herd-coin', 300);
  check('no herd-check flag when the kitchen is quiet', !herdQuiet.flags.join(' ').includes('Herd check'));

  // Sold the bottom: a close within 2% of the 7-day low (50) flags the CLOSE entry
  const botOpen = await open7('bottomy', 1000);      // entry 100
  bottomyPrice = 50;
  await run7('loadMarkets()');
  const botClose = await close7('bottomy');
  check('sold-the-bottom flag fires on a close at the 7-day low', botClose.type === 'close' && botClose.flags.join(' ').includes('Sold the bottom'));
  check('account flag counter includes close-entry flags',
    Number(g7('stat-flags').textContent) === run7('state.log.reduce((n, e) => n + (e.flags ? e.flags.length : 0), 0)'));
  bottomyPrice = 100;
  await run7('loadMarkets()');
  await open7('bottomy', 1000);
  bottomyPrice = 75;
  await run7('loadMarkets()');
  const midClose = await close7('bottomy');
  check('no sold-the-bottom flag on a mid-range close', !midClose.flags.join(' ').includes('Sold the bottom'));

  // ---- house-money sizing + tilt window (fresh account) ----
  const t8 = buildContext();
  const g8 = t8.getEl, run8 = t8.run;
  let tiltyPrice = 100;
  t8.setFetch(async (url) => url.includes('/api/markets')
    ? { ok: true, json: async () => ({ stubbed: false, source: 'CoinGecko API (test)', fetchedAt: new Date().toISOString(), markets: [coinS('tilty', 'Tilty', 'tlt', tiltyPrice, 0, [10, 500])] }) }
    : { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) });
  await tick();
  await run8('loadMarkets()');
  const submit8 = () => g8('trade-form')._handlers.submit({ preventDefault() {} });
  const open8 = async (size) => {
    run8("openTradeModal('tilty')");
    g8('f-size').value = String(size);
    g8('f-reason').value = '';
    g8('f-exit').value = '';
    await submit8();
    return run8('state.log[state.log.length - 1]');
  };
  const close8 = async () => {
    const id = run8('state.positions[0].id');
    run8(`closePosition('${id}')`);
    run8('setSellPct(100)'); // full exit intended (the box now opens on a 50% trim)
    await submit8();
  };

  await open8(1000);                                 // entry size 1000 @ 100
  tiltyPrice = 110;
  await run8('loadMarkets()');
  await close8();                                    // winning close, entry size 1000
  const smallAfterWin = await open8(500);
  check('no house-money flag when the post-win trade is smaller', !smallAfterWin.flags.join(' ').includes('Sizing up after a win'));
  tiltyPrice = 120;
  await run8('loadMarkets()');
  await close8();                                    // winning close again, entry size 500
  const bigAfterWin = await open8(2000);
  check('house-money flag fires when sizing up after a win', bigAfterWin.flags.join(' ').includes('Sizing up after a win'));
  check('house-money entry does not carry the after-a-loss flag', !bigAfterWin.flags.join(' ').includes('Sizing up after a loss'));
  await close8();                                    // flat-ish close to clear the position

  // Tilt: a red close followed by 3 opens inside 30 minutes
  tiltyPrice = 100;
  await run8('loadMarkets()');
  await open8(1000);
  tiltyPrice = 90;
  await run8('loadMarkets()');
  await close8();                                    // losing close
  await open8(100); await open8(100); await open8(100);          // three opens in the window
  check('tilt pattern appears with 3 opens after a losing close',
    (run8('tiltSentence()') || '').includes('tilt window') && (run8('tiltSentence()') || '').includes('3 trades'));
  check('tilt sentence renders in the log patterns area', g8('log-patterns').textContent.includes('tilt window'));
  check('habit report carries the tilt pattern', (run8('habitReport().tilt') || '').includes('tilt window'));
  check('report card renders the tilt pattern', g8('habit-report').innerHTML.includes('tilt window'));

  // ---- tilt stays hidden with only 2 opens in the window (fresh account) ----
  const t9 = buildContext();
  const g9 = t9.getEl, run9 = t9.run;
  let tilty2Price = 100;
  t9.setFetch(async (url) => url.includes('/api/markets')
    ? { ok: true, json: async () => ({ stubbed: false, source: 'CoinGecko API (test)', fetchedAt: new Date().toISOString(), markets: [coinS('tilty', 'Tilty', 'tlt', tilty2Price, 0, [10, 500])] }) }
    : { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) });
  await tick();
  await run9('loadMarkets()');
  const submit9 = () => g9('trade-form')._handlers.submit({ preventDefault() {} });
  const open9 = async (size) => {
    run9("openTradeModal('tilty')");
    g9('f-size').value = String(size);
    g9('f-reason').value = '';
    g9('f-exit').value = '';
    await submit9();
  };
  await open9(1000);
  tilty2Price = 90;
  await run9('loadMarkets()');
  const posId9 = run9('state.positions[0].id');
  run9(`closePosition('${posId9}')`);
  run9('setSellPct(100)'); // full exit intended (the box now opens on a 50% trim)
  await submit9();                                   // losing close
  await open9(100); await open9(100);                      // only two opens in the window
  check('tilt pattern stays hidden with only 2 opens after a losing close', run9('tiltSentence()') === null);
  check('log patterns area shows no tilt with 2 opens', !g9('log-patterns').textContent.includes('tilt'));

  // ---- report math: payoff ratio, turnover, clean trades, Habit Score ----
  // Hand-computed history (sparklines are wide, so top/bottom stay inert;
  // rapid re-entry can only fire on a same-token rebuy after a non-loss
  // close, and every size stays under the 20% oversized line, so both
  // stay out of this measurement by construction):
  //   1. open A $1000 @100            flags: none (clean)
  //   2. close A @80                  P&L -200 (proceeds 800)
  //   3. open A $1500 @80             flags: revenge (-6, re-entry inside 5 min),
  //                                   sizing up after a loss (-5, ratio 1.5x)
  //   4. close A @100                 P&L +375 (proceeds 1875)
  //   5. open B $1800 @50             flags: sizing up after a win (-3, ratio 1.2x)
  //   => score 100 - 14 = 86; payoff (375) / (200) = 1.88;
  //      turnover (4300 opens + 2675 closes) / 10000 = 0.6975; clean 1 of 3.
  //   (Phase 1 severity bands price each flag from its printed evidence;
  //   the pre-bands flat prices were -6 / -5 / -4 = 85.)
  const t10 = buildContext();
  const g10 = t10.getEl, run10 = t10.run;
  let aPrice = 100;
  t10.setFetch(async (url) => url.includes('/api/markets')
    ? { ok: true, json: async () => ({ stubbed: false, source: 'CoinGecko API (test)', fetchedAt: new Date().toISOString(), markets: [coinS('sc-a', 'Score A', 'sca', aPrice, 0, [10, 500]), coinS('sc-b', 'Score B', 'scb', 50, 0, [10, 500])] }) }
    : { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) });
  await tick();
  await run10('loadMarkets()');
  const submit10 = () => g10('trade-form')._handlers.submit({ preventDefault() {} });
  const open10 = async (id, size) => {
    run10(`openTradeModal('${id}')`);
    g10('f-size').value = String(size);
    g10('f-reason').value = '';
    g10('f-exit').value = '';
    await submit10();
    return run10('state.log[state.log.length - 1]');
  };
  const close10 = async (coinId) => {
    const id = run10(`state.positions.find(p => p.coinId === '${coinId}').id`);
    run10(`closePosition('${id}')`);
    run10('setSellPct(100)'); // full exit intended (the box now opens on a 50% trim)
    await submit10();
  };

  const cleanOpen = await open10('sc-a', 1000);
  check('scripted clean open carries no flags', cleanOpen.flags.length === 0);
  check('habit score hidden below 3 opens', run10('habitReport().score') === null);
  check('report says the score needs 3 trades', g10('habit-report').innerHTML.includes('Habit score: not enough trades yet (3 minimum)'));
  aPrice = 80;
  await run10('loadMarkets()');
  await close10('sc-a');
  check('scripted losing close books -$200', run10('state.realized') === -200);
  run10('state.lastTradeAt = 0'); // keep rapid re-entry out of this measurement
  const revengeOpen = await open10('sc-a', 1500);
  check('scripted re-entry carries exactly revenge + sizing-up-after-a-loss',
    revengeOpen.flags.length === 2 &&
    revengeOpen.flags.join(' ').includes('revenge trade') &&
    revengeOpen.flags.join(' ').includes('Sizing up after a loss'));
  check('habit score still hidden at 2 opens', run10('habitReport().score') === null);
  aPrice = 100;
  await run10('loadMarkets()');
  await close10('sc-a');
  check('scripted winning close books +$375', run10('state.realized') === 175);
  run10('state.lastTradeAt = 0');
  const houseOpen = await open10('sc-b', 1800);
  check('scripted third open carries exactly the house-money flag',
    houseOpen.flags.length === 1 && houseOpen.flags.join(' ').includes('Sizing up after a win'));

  const rep10 = run10('habitReport()');
  check('payoff ratio is avg win over avg loss (375 / 200 = 1.88)', rep10.payoffRatio === 1.88);
  check('turnover counts opens + closes against the starting account', Math.abs(rep10.turnover - 0.6975) < 0.001);
  check('clean trades counts flag-free opens', rep10.cleanTrades === 1 && rep10.trades === 3);
  check('habit score math is exact (100 - 6 - 5 - 3 = 86, severity bands)', rep10.score && rep10.score.value === 86);
  check('deduction list is grouped by type with points',
    JSON.stringify(rep10.score.deductions) === JSON.stringify([
      { type: 'Revenge trades', count: 1, points: 6 },
      { type: 'Sizing up after a loss', count: 1, points: 5 },
      { type: 'Sizing up after a win', count: 1, points: 3 },
    ]));
  check('report card renders the big score and its deductions',
    g10('habit-report').innerHTML.includes('score-big') &&
    g10('habit-report').innerHTML.includes('Revenge trades ×1 — −6') &&
    g10('habit-report').innerHTML.includes('Sizing up after a win ×1 — −3'));
  check('report card renders payoff ratio, turnover and clean trades',
    g10('habit-report').innerHTML.includes('1.88') &&
    g10('habit-report').innerHTML.includes('Turnover: 0.7× your starting account') &&
    g10('habit-report').innerHTML.includes('Clean trades: 1 of 3'));
  const text10 = run10('reportToText()');
  check('report text contains the score line and deductions',
    text10.includes('Habit score: 86/100') && text10.includes('Deductions: Revenge trades ×1 — −6'));
  check('report text contains payoff ratio, turnover and clean trades',
    text10.includes('Payoff ratio: 1.88') && text10.includes('Turnover: 0.7× your starting account') && text10.includes('Clean trades: 1 of 3'));

  // ---- habit credits: the good side of the report (Eric, 2026-12-12) ----
  // Five detections on the same entries the flags read; each instance
  // is +1 point, capped +5 per habit and +25 in total; the score is
  // 100 − deductions + credits, clamped to 0–100, both You vs You
  // periods computed the same way. Driven directly over hand-built
  // entries — creditsFor/scoreFor are pure over the entries they get.
  const tC = buildContext();
  const runC = tC.run;
  const creditsOf = (entries) => runC(`creditsFor(${JSON.stringify(entries)})`);
  const typesOf = (entries) => creditsOf(entries).map((c) => c.type);
  const mkClose = (over) => Object.assign({ ts: 0, type: 'close', symbol: 'sol', name: 'Solana', sizeUsd: 1000, price: 100, pnl: 0, flags: [], exitTarget: null, exitStop: null, planVerdict: null }, over);
  const mkOpen = (over) => Object.assign({ ts: 0, type: 'open', symbol: 'sol', name: 'Solana', sizeUsd: 500, price: 100, flags: [] }, over);

  check('credits: an on-plan exit earns Followed the plan, with its evidence',
    JSON.stringify(typesOf([mkClose({ pnl: 50, sizeUsd: 1050, exitTarget: 0.2, exitStop: -0.1, planVerdict: 'on plan' })])) === '["Followed the plan"]' &&
    creditsOf([mkClose({ pnl: 50, sizeUsd: 1050, exitTarget: 0.2, exitStop: -0.1, planVerdict: 'on plan' })])[0].evidence.includes('landed on plan'));
  check('credits: a loss held inside its stop earns Cut it clean (and Followed the plan)',
    JSON.stringify(typesOf([mkClose({ pnl: -95, sizeUsd: 905, exitTarget: 0.2, exitStop: -0.1, planVerdict: 'on plan' })])) === '["Followed the plan","Cut it clean"]');
  check('credits: a loss through the stop earns neither plan credit',
    JSON.stringify(typesOf([mkClose({ pnl: -120, sizeUsd: 880, exitTarget: 0.2, exitStop: -0.1, planVerdict: 'through stop' })])) === '[]');
  check('credits: a win at the target earns Took profit at target',
    JSON.stringify(typesOf([mkClose({ pnl: 210, sizeUsd: 1210, exitTarget: 0.2, exitStop: -0.1, planVerdict: 'past target' })])) === '["Took profit at target"]');
  check('credits: a win short of the target earns no target credit',
    JSON.stringify(typesOf([mkClose({ pnl: 100, sizeUsd: 1100, exitTarget: 0.2, exitStop: -0.1, planVerdict: 'on plan' })])) === '["Followed the plan"]');
  const steadyRun = [500, 520, 480, 510].map((s, i) => mkOpen({ ts: i * 3600000, sizeUsd: s }));
  check('credits: sizing in line with your typical trade earns Steady sizing',
    JSON.stringify(typesOf(steadyRun)) === '["Steady sizing"]' &&
    creditsOf(steadyRun)[0].evidence.includes('typical'));
  check('credits: a size far off the typical earns no Steady sizing',
    JSON.stringify(typesOf([...steadyRun, mkOpen({ ts: 4 * 3600000, sizeUsd: 900 })])) === '["Steady sizing"]');
  check('credits: a sizing-up flag on the same trade cancels its Steady sizing',
    JSON.stringify(typesOf([500, 520, 480].map((s, i) => mkOpen({ ts: i * 3600000, sizeUsd: s }))
      .concat([mkOpen({ ts: 3 * 3600000, sizeUsd: 505, flags: ['⚑ Sizing up after a loss — bigger'] })]))) === '[]');
  const H = 3600000;
  const lossPair = [mkClose({ ts: 0, pnl: -10, sizeUsd: 990 }), mkClose({ ts: 600000, pnl: -20, sizeUsd: 980 })];
  check('credits: returning hours after a losing streak earns Walked away',
    JSON.stringify(typesOf([...lossPair, mkOpen({ ts: 600000 + 5 * H })])) === '["Walked away"]' &&
    creditsOf([...lossPair, mkOpen({ ts: 600000 + 5 * H })])[0].data.lossStreak === 2);
  check('credits: returning within the hour earns no Walked away',
    JSON.stringify(typesOf([...lossPair, mkOpen({ ts: 600000 + H })])) === '[]');
  check('credits: per-type cap — 9 steady trades earn +5, not +9',
    (() => { const s = runC(`summarizeCredits(creditsFor(${JSON.stringify(Array.from({ length: 12 }, (_, i) => mkOpen({ ts: i * H, sizeUsd: 500 })))}))`); return s.credits.length === 1 && s.credits[0].count === 9 && s.credits[0].points === 5 && s.points === 5; })());
  check('credits: total cap — every habit maxed earns +25, never more',
    (() => { const inst = []; for (const t of ['Followed the plan', 'Cut it clean', 'Took profit at target', 'Steady sizing', 'Walked away']) for (let i = 0; i < 9; i++) inst.push({ type: t, evidence: 'x' }); const s = runC(`summarizeCredits(${JSON.stringify(inst)})`); return s.points === 25 && s.credits.every((c) => c.points === 5); })());
  const scoreEntries = [
    mkOpen({ ts: 0, sizeUsd: 100, flags: ['⚑ Possible revenge trade — again'] }),
    mkOpen({ ts: H, sizeUsd: 100 }), mkOpen({ ts: 2 * H, sizeUsd: 100 }),
    // The revenge open starts a tilt episode (Phase 1): no credit
    // accrues inside it, and the opens at +1h/+2h extend it (it ends
    // 4h after the LAST open, +6h), so the on-plan close sits at +7h —
    // this check measures the formula, not the episode rule.
    mkClose({ ts: 7 * H, pnl: 50, sizeUsd: 1050, exitTarget: 0.2, exitStop: -0.1, planVerdict: 'on plan' }),
  ];
  check('credits: score formula is 100 − deductions + credits (100 − 6 + 1 = 95)',
    (() => { const s = runC(`scoreFor(${JSON.stringify(scoreEntries)}, 3)`); return s.value === 95 && s.deductionPoints === 6 && s.creditPoints === 1; })());
  check('credits: the score never climbs past 100 on credits alone',
    (() => { const s = runC(`scoreFor(${JSON.stringify(steadyRun)}, 4)`); return s.value === 100 && s.creditPoints === 1; })());
  check('credits: the score still floors at 0 when deductions swamp credits',
    (() => { const bad = [0, 1, 2].map((i) => mkOpen({ ts: i * H, sizeUsd: 100, flags: Array(6).fill('⚑ Possible revenge trade — again') })); const s = runC(`scoreFor(${JSON.stringify(bad)}, 3)`); return s.value === 0; })());

  // ---- Phase 1: episode-aware credits, the reload rule, career layer ----
  // A revenge open starts a tilt episode; behavior inside it earns
  // nothing, however clean it looks. The same on-plan close earns its
  // credit only once the episode has ended (4h after the last open).
  const epInside = [
    mkOpen({ ts: 0, sizeUsd: 100, flags: ['⚑ Possible revenge trade — you closed this token at a loss ($-50.00) 2 min ago. Same token, fresh wound: is this the plan, or the feeling?'] }),
    mkClose({ ts: 1 * H, pnl: 50, sizeUsd: 1050, exitTarget: 0.2, exitStop: -0.1, planVerdict: 'on plan' }),
  ];
  check('episodes: an on-plan close inside a tilt episode earns no credit',
    JSON.stringify(typesOf(epInside)) === '[]');
  const epAfter = [
    mkOpen({ ts: 0, sizeUsd: 100, flags: ['⚑ Possible revenge trade — you closed this token at a loss ($-50.00) 2 min ago. Same token, fresh wound: is this the plan, or the feeling?'] }),
    mkClose({ ts: 5 * H, pnl: 50, sizeUsd: 1050, exitTarget: 0.2, exitStop: -0.1, planVerdict: 'on plan' }),
  ];
  check('episodes: the same close after the episode ends earns its credit',
    JSON.stringify(typesOf(epAfter)) === '["Followed the plan"]');
  // The reload rule: after a losing streak on SOL, a LARGER SOL re-entry
  // hours later is a reload, not a walk-away. A different token (or a
  // smaller return) still earns it.
  check('episodes: a larger same-token re-entry after the pause is a reload — no Walked away',
    JSON.stringify(typesOf([...lossPair, mkOpen({ ts: 600000 + 5 * H, sizeUsd: 1500 })])) === '[]');
  check('episodes: a post-pause open on a different token still earns Walked away',
    JSON.stringify(typesOf([...lossPair, mkOpen({ ts: 600000 + 5 * H, symbol: 'eth', name: 'Ethereum', sizeUsd: 1500 })])) === '["Walked away"]');
  // Career layer: patterns over pre-window entries deduct at half their
  // band price (R = 3000/30 = 100 → band 16 → half 8), as their own line.
  const careerSlice = [
    mkClose({ ts: 0, pnl: 10, sizeUsd: 1010, holdMs: 30 * 60000 }),
    mkClose({ ts: 1 * H, pnl: 12, sizeUsd: 1012, holdMs: 30 * 60000 }),
    mkClose({ ts: 2 * H, pnl: -10, sizeUsd: 990, holdMs: 3000 * 60000 }),
    mkClose({ ts: 3 * H, pnl: -12, sizeUsd: 988, holdMs: 3000 * 60000 }),
  ];
  const windowSlice = [0, 1, 2].map((i) => mkOpen({ ts: 10 * H + i * H, sizeUsd: 100 }));
  check('career layer: a pre-window disposition pattern deducts at half its band price, on its own line',
    (() => { const s = runC(`scoreFor(${JSON.stringify(windowSlice)}, 3, ${JSON.stringify(careerSlice)})`);
      return s.careerDeductions.length === 1 && s.careerDeductions[0].type === 'Disposition effect' &&
        s.careerDeductions[0].points === 8 && s.deductionPoints === 8 && s.value === 92; })());

  // You vs You parity: the same credit must count in BOTH periods.
  // Each slice below carries one chasing flag (a +9% raw chase, priced
  // −3 by the Phase 1 severity band; flat −4 before the bands) and
  // earns one steady-sizing credit (+1): both periods read 98, not 97.
  const tY = buildContext();
  const runY = tY.run;
  const chase = ['⚑ Chasing green — this token is already up +9.00% in 24h.'];
  const yLog = [
    mkOpen({ ts: 0 * H, sizeUsd: 500, flags: chase }), mkOpen({ ts: 1 * H, sizeUsd: 520 }), mkOpen({ ts: 2 * H, sizeUsd: 480 }), mkOpen({ ts: 3 * H, sizeUsd: 510 }),
    mkOpen({ ts: 4 * H, sizeUsd: 505, flags: chase }), mkOpen({ ts: 5 * H, sizeUsd: 495 }), mkOpen({ ts: 6 * H, sizeUsd: 515 }), mkOpen({ ts: 7 * H, sizeUsd: 500 }),
  ];
  runY(`state.log = ${JSON.stringify(yLog)}`);
  const uvuY = runY('habitReport().uvu');
  check('credits: You vs You counts credits in both periods (98 vs 98, not 97)',
    uvuY && uvuY.prior === 98 && uvuY.recent === 98 && uvuY.delta === 0);
  check('credits: the text report prints the credits line and evidence',
    runY('reportToText()').includes('Credits earned: Steady sizing ×5 — +5') &&
    runY('reportToText()').includes('✓ Steady sizing:'));

  // ---- measurement redesign (Eric, 2026-12-03): oversized, market-relative
  // chasing, martingale, pace break, You vs You delta, plan fidelity ----
  const t11 = buildContext();
  const g11 = t11.getEl, run11 = t11.run;
  t11.setFetch(async (url) => url.includes('/api/markets')
    ? { ok: true, json: async () => ({ stubbed: false, source: 'CoinGecko API (test)', fetchedAt: new Date().toISOString(), markets: [coinS('big', 'Big', 'big', 100, 0, [10, 500])] }) }
    : { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) });
  await tick();
  await run11('loadMarkets()');
  const submit11 = () => g11('trade-form')._handlers.submit({ preventDefault() {} });
  run11("openTradeModal('big')");
  g11('f-size').value = '3000';
  await submit11();
  check('oversized flag fires over 20% of account, with the percentage printed',
    run11("state.log[0].flags.join(' ')").includes('Oversized position') && run11("state.log[0].flags.join(' ')").includes('30%'));
  check('oversized points scale with the share at risk (30% → 5)',
    run11("pointsOfFlag(state.log[0].flags.find(f => f.includes('Oversized')))") === 5);

  // Market-relative chasing: the token must beat BITCOIN by >8 points.
  const t11b = buildContext();
  const g11b = t11b.getEl, run11b = t11b.run;
  t11b.setFetch(async (url) => url.includes('/api/markets')
    ? { ok: true, json: async () => ({ stubbed: false, source: 'CoinGecko API (test)', fetchedAt: new Date().toISOString(), markets: [coin('bitcoin', 'Bitcoin', 'btc', 100, 10), coin('hot', 'Hot', 'hot', 50, 15), coin('hotter', 'Hotter', 'htr', 50, 20)] }) }
    : { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) });
  await tick();
  await run11b('loadMarkets()');
  run11b("openTradeModal('hot')");
  check('no chasing flag when the token only matches the market weather (+15 vs BTC +10)',
    !g11b('modal-flags').innerHTML.includes('Chasing green'));
  run11b("openTradeModal('hotter')");
  check('chasing flag fires on the excess move, citing Bitcoin',
    g11b('modal-flags').innerHTML.includes('Chasing green') && g11b('modal-flags').innerHTML.includes('Bitcoin'));

  // You vs You delta: 3 flagged opens, then 3 clean ones → +9.
  // (The chase is a raw +12% with no Bitcoin in the list: the Phase 1
  // band prices it −3, so the flagged period reads 91, not 88.)
  const t11c = buildContext();
  const g11c = t11c.getEl, run11c = t11c.run;
  t11c.setFetch(async (url) => url.includes('/api/markets')
    ? { ok: true, json: async () => ({ stubbed: false, source: 'CoinGecko API (test)', fetchedAt: new Date().toISOString(), markets: [coin('up', 'Up', 'up', 50, 12), coin('flat', 'Flat', 'flt', 50, 0)] }) }
    : { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) });
  await tick();
  await run11c('loadMarkets()');
  const submit11c = () => g11c('trade-form')._handlers.submit({ preventDefault() {} });
  const open11c = async (id) => { run11c(`openTradeModal('${id}')`); g11c('f-size').value = '100'; await submit11c(); };
  await open11c('up'); await open11c('up'); await open11c('up');
  await open11c('flat'); await open11c('flat'); await open11c('flat');
  const uvu11 = run11c('habitReport().uvu');
  check('You vs You delta compares the recent opens with the ones before (+9)',
    uvu11 && uvu11.prior === 91 && uvu11.recent === 100 && uvu11.delta === 9);
  check('report card renders the You vs You line', g11c('habit-report').innerHTML.includes('You vs You'));

  // Martingale: each new loss answered with a bigger trade.
  const t11d = buildContext();
  const g11d = t11d.getEl, run11d = t11d.run;
  let martPrice = 100;
  t11d.setFetch(async (url) => url.includes('/api/markets')
    ? { ok: true, json: async () => ({ stubbed: false, source: 'CoinGecko API (test)', fetchedAt: new Date().toISOString(), markets: [coinS('mart', 'Mart', 'mrt', martPrice, 0, [1, 1000])] }) }
    : { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) });
  await tick();
  await run11d('loadMarkets()');
  const submit11d = () => g11d('trade-form')._handlers.submit({ preventDefault() {} });
  const roundTrip11d = async (size, dropTo) => {
    run11d("openTradeModal('mart')");
    g11d('f-size').value = String(size);
    await submit11d();
    martPrice = dropTo;
    await run11d('loadMarkets()');
    run11d(`closePosition('${run11d('state.positions[0].id')}')`);
    run11d('setSellPct(100)'); // full exit intended (the box opens on a 50% trim)
    await submit11d();
  };
  await roundTrip11d(100, 90);   // loss
  await roundTrip11d(200, 80);   // loss, answered bigger
  await roundTrip11d(300, 70);   // loss, answered bigger again
  run11d("openTradeModal('mart')");
  g11d('f-size').value = '400';
  await submit11d();                    // third rising answer → the pattern completes
  check('martingale pattern fires on three rising post-loss sizes',
    (run11d('martingaleSentence()') || '').includes('martingale escalation'));

  // Plan fidelity: numeric exit plans judged at the close; reason split.
  const t11e = buildContext();
  const g11e = t11e.getEl, run11e = t11e.run;
  let planPrice = 100;
  t11e.setFetch(async (url) => url.includes('/api/markets')
    ? { ok: true, json: async () => ({ stubbed: false, source: 'CoinGecko API (test)', fetchedAt: new Date().toISOString(), markets: [coinS('plany', 'Plany', 'pln', planPrice, 0, [1, 1000])] }) }
    : { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) });
  await tick();
  await run11e('loadMarkets()');
  const submit11e = () => g11e('trade-form')._handlers.submit({ preventDefault() {} });
  const plannedTrip = async (exitTo) => {
    run11e("openTradeModal('plany')");
    g11e('chip-plan')._handlers.click();
    g11e('f-size').value = '1000';
    g11e('f-exit-target').value = '20'; g11e('f-exit-stop').value = '10';
    await submit11e();
    planPrice = exitTo;
    await run11e('loadMarkets()');
    // Since plans execute (gap audit Tier 0, block 4), the refresh
    // itself closes the trips that touch the target (+25%) or the
    // stop (−15%) — with the same verdicts the manual closes used to
    // earn. Only the in-between trip (+5%) is still open for the
    // manual close here.
    if (run11e('state.positions.length')) {
      run11e(`closePosition('${run11e('state.positions[0].id')}')`);
      run11e('setSellPct(100)'); // full exit intended (the box opens on a 50% trim)
      await submit11e();
    }
    planPrice = 100;
    await run11e('loadMarkets()');
  };
  await plannedTrip(125);  // +25% → past target
  await plannedTrip(105);  // +5% → on plan
  await plannedTrip(85);   // -15% → through stop
  const verdicts11 = run11e('habitReport().planVerdicts');
  check('exit-plan verdicts judge all three exits against the stated plan',
    verdicts11.judged === 3 && verdicts11.onPlan === 1 && verdicts11.pastTarget === 1 && verdicts11.throughStop === 1);
  const split11 = run11e('habitReport().reasonSplit');
  check('reason split groups realized P&L by the opening reason (plan: +$150 over 3 closes)',
    split11.length === 1 && split11[0].category === 'plan' && split11[0].closed === 3 && Math.abs(split11[0].pnl - 150) < 0.01);
  check('plan coverage counts opens carrying a plan',
    run11e('habitReport().plannedOpens') === 3);

  // Pace break: a slow trader's burst is measured against their own pace.
  const t12 = buildContext();
  const g12 = t12.getEl, run12 = t12.run;
  t12.setFetch(async (url) => url.includes('/api/markets')
    ? { ok: true, json: async () => ({ stubbed: false, source: 'CoinGecko API (test)', fetchedAt: new Date().toISOString(), markets: [coinS('pacey', 'Pacey', 'pac', 10, 0, [1, 100])] }) }
    : { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) });
  await tick();
  await run12('loadMarkets()');
  const submit12 = () => g12('trade-form')._handlers.submit({ preventDefault() {} });
  for (let i = 0; i < 12; i++) {
    run12("openTradeModal('pacey')");
    g12('f-size').value = '50';
    await submit12();
  }
  run12(`(() => {
    const base = Date.now() - 20 * 3600000;
    state.log.forEach((e, i) => {
      e.ts = i < 8 ? base + i * 3600000 : base + 8 * 3600000 + (i - 8) * 5 * 60000;
    });
  })()`);
  check('pace break fires when a slow trader bursts (4 in 15 min vs hourly pace)',
    (run12('paceSentence()') || '').includes('pace break'));
  check('pace break stays silent without the burst history',
    run12('pacePattern(state.log.slice(0, 4))') === null);

  // ---- partial sells (Eric, 2026-12-03): presets + custom %, take profit
  // in pieces; exit style becomes measurable only once this exists ----
  const t13 = buildContext();
  const g13 = t13.getEl, run13 = t13.run;
  let bagPrice = 100;
  t13.setFetch(async (url) => url.includes('/api/markets')
    ? { ok: true, json: async () => ({ stubbed: false, source: 'CoinGecko API (test)', fetchedAt: new Date().toISOString(), markets: [coinS('bag', 'Bag', 'bag', bagPrice, 0, [1, 1000])] }) }
    : { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) });
  await tick();
  await run13('loadMarkets()');
  const submit13 = () => g13('trade-form')._handlers.submit({ preventDefault() {} });
  run13("openTradeModal('bag')");
  g13('f-size').value = '1000';
  await submit13();                                   // 10 BAG @ $100
  bagPrice = 120;
  await run13('loadMarkets()');
  const posId13 = run13('state.positions[0].id');
  run13(`closePosition('${posId13}')`);
  check('sell panel shows in close mode, opening on a 50% trim (not the whole bag)',
    !g13('f-sell-wrap').classList.contains('hidden') && run13('sellPct') === 50);
  run13('setSellPct(50)');
  check('preset updates the percentage and the custom field',
    run13('sellPct') === 50 && g13('f-sell-pct').value === '50');
  check('sell summary shows the split (half out, half stays open)',
    g13('f-sell-summary').textContent.includes('Selling 50%') && g13('f-sell-summary').textContent.includes('stays open'));
  await submit13();
  check('partial sell keeps the position open with half the quantity',
    run13('state.positions.length') === 1 && Math.abs(run13('state.positions[0].qty') - 5) < 1e-9);
  check('partial sell banks half the profit and proceeds',
    run13('state.realized') === 100 && run13('state.cash') === 9600);
  const partialEntry = run13('state.log[state.log.length - 1]');
  check('partial close is logged with its percentage',
    partialEntry.type === 'close' && partialEntry.sellPct === 50 && partialEntry.pnl === 100 && partialEntry.sizeUsd === 600);
  run13(`closePosition('${posId13}')`);
  check('reopening the sell panel resets to the 50% trim default', run13('sellPct') === 50);
  run13('setSellPct(25)');
  await submit13();                                   // sells 25% of the remaining 5 → 1.25
  check('a second partial sells a percentage of what remains',
    Math.abs(run13('state.positions[0].qty') - 3.75) < 1e-9 && run13('state.realized') === 125);
  run13(`closePosition('${posId13}')`);
  run13('setSellPct(100)'); // full exit intended (the box now opens on a 50% trim)
  await submit13();                                   // default 100% → gone
  check('selling 100% removes the position and completes the round trip (+$200)',
    run13('state.positions.length') === 0 && run13('state.realized') === 200);
  const style13 = run13('habitReport().exitStyle');
  check('exit style counts partial vs whole-bag winning exits (2 partial, 1 full)',
    style13.winExits === 3 && style13.partialWins === 2);
  check('log renders the sold percentage on partial closes',
    g13('log-list').innerHTML.includes('sold 50%'));

  // ---- audit fixes (Grok's pass, relayed by Eric, 2026-12-03): the coach
  // inside the trade box, the plan kept at sell time, flat exits, partial
  // sells arming nothing, adds merging, stablecoins untradeable ----
  const t14 = buildContext();
  const g14 = t14.getEl, run14 = t14.run;
  let auditPrice = 100;
  t14.setFetch(async (url) => url.includes('/api/markets')
    ? { ok: true, json: async () => ({ stubbed: false, source: 'CoinGecko API (test)', fetchedAt: new Date().toISOString(), markets: [
        coinS('solx', 'SolX', 'slx', auditPrice, 0, [50, 150]),
        coin('tether', 'Tether', 'usdt', 1, 0),
      ] }) }
    : { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) });
  await tick();
  await run14('loadMarkets()');
  const submit14 = () => g14('trade-form')._handlers.submit({ preventDefault() {} });
  check('stablecoin row carries no Paper buy button',
    !g14('screener-body').innerHTML.includes('data-trade="tether"') && g14('screener-body').innerHTML.includes('Stablecoin'));
  check('stablecoin note carries the wrapping class so it cannot push the table wide',
    g14('screener-body').innerHTML.includes('stable-note'));
  run14("openTradeModal('tether')");
  check('stablecoin cannot be opened for trading',
    g14('f-coin-id').value !== 'tether' && !g14('trade-title').textContent.includes('Tether'));
  run14("openTradeModal('solx')");
  g14('f-size').value = '500';
  // Stop 60, not 10: this scenario parks the price at $51, and since
  // plans execute (gap audit Tier 0, block 4) a 10% stop ($90) would
  // sell the position on the refresh below, before the sell box could
  // be tested. A 60% stop ($40) leaves the position held at $51.
  g14('f-exit-stop').value = '60';
  await submit14();
  const pid14 = run14('state.positions[0].id');
  auditPrice = 51; // within 2% of the 7-day low (50)
  await run14('loadMarkets()');
  run14(`closePosition('${pid14}')`);
  run14('setSellPct(100)'); // full exit intended (the box now opens on a 50% trim)
  check('sell box keeps the exit stop from the buy', g14('f-exit-stop').value === '60');
  check('sell box warns about selling the bottom BEFORE confirm',
    g14('modal-flags').innerHTML.includes('Sold the bottom'));
  auditPrice = 100;
  await run14('loadMarkets()');
  run14('setSellPct(50)');
  await submit14(); // flat partial sell, seconds after entry — Eric's exact case
  const flatRep = run14('habitReport()');
  check('flat exit is counted flat, not as a loss (win rate stays unset)',
    flatRep.flats === 1 && flatRep.wins === 0 && flatRep.losses === 0 && flatRep.winRate === null);
  check('a partial sell seconds after entry is not a quick flip',
    flatRep.flipFlops.count === 0 && flatRep.flipFlops.total === 0);
  check('close log carries the plan that was sold under',
    run14('state.log[state.log.length - 1].exitPlan') === 'stop 60%');
  run14("openTradeModal('solx')");
  check('no rapid re-entry after a partial sell (you never left)',
    !g14('modal-flags').innerHTML.includes('Rapid re-entry'));
  g14('f-size').value = '500';
  await submit14();
  check('buying a held token adds to the position instead of a second row',
    run14('state.positions.length') === 1 && Math.abs(run14('state.positions[0].qty') - 7.5) < 1e-9);
  run14(`closePosition('${pid14}')`);
  run14('setSellPct(100)'); // full exit intended (the box now opens on a 50% trim)
  await submit14(); // default 100% at the entry price → flat FULL exit
  run14("openTradeModal('solx')");
  check('rapid re-entry arms after a FULL exit', g14('modal-flags').innerHTML.includes('Rapid re-entry'));
  check('header stats carry the Habit Score once it exists',
    g14('stat-score').textContent !== '—' || run14('habitReport().score') === null);

  // ---- audit round 2 (Grok, 2026-12-03): price integrity, pinned
  // benchmark, honest plan verdicts, complete exports, Solana strip ----
  const t15 = buildContext();
  const g15 = t15.getEl, run15 = t15.run;
  let p15 = 100;
  let includeHeld = true;
  t15.setFetch(async (url) => {
    if (url.includes('/api/solana')) return { ok: true, json: async () => ({ slot: 123456, epoch: 800, tps: 3000 }) };
    if (url.includes('/api/markets')) return { ok: true, json: async () => ({ stubbed: false, source: 'test', fetchedAt: new Date().toISOString(), benchmarkBtcChange24h: 10, markets: includeHeld ? [coinS('held', 'Held', 'hld', p15, 0, [50, 150])] : [] }) };
    return { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) };
  });
  await tick();
  await run15('loadMarkets()');
  await run15('loadSolana()');
  check('Solana strip shows live chain data (slot, epoch, TPS)',
    g15('solana-strip').textContent.includes('Slot 123,456') && g15('solana-strip').textContent.includes('Epoch 800'));
  const submit15 = () => g15('trade-form')._handlers.submit({ preventDefault() {} });
  run15("openTradeModal('held')");
  g15('f-size').value = '500';
  await submit15(); // 5 HLD @ $100
  p15 = 130;
  await run15('loadMarkets()'); // held present at 130 → last known price updates
  includeHeld = false;
  await run15('loadMarkets()'); // held drops out of the list (ecosystem view / failed page)
  const staleVal = run15('positionValue(state.positions[0])');
  check('a position whose coin leaves the list keeps its last real price, marked stale — never fake-flat',
    staleVal.stale === true && staleVal.now === 130 && staleVal.pnl === 150);
  check('positions table labels the stale price as last known',
    g15('positions-body').innerHTML.includes('last known'));
  const pid15 = run15('state.positions[0].id');
  run15(`closePosition('${pid15}')`);
  check('with a FRESH book price the sell box opens even off-list (priced by id, not by the screener)',
    !g15('trade-modal').classList.contains('hidden'));
  g15('trade-cancel')._handlers.click();
  // Age the book price past the freshness window; the by-id refresh
  // still finds nothing (includeHeld stays false) → sells pause.
  run15('priceBook.held.at = Date.now() - 10 * 60 * 1000');
  run15('renderPositions()');
  check('once the book price goes stale, the Sell button itself is disabled and says why',
    g15('positions-body').innerHTML.includes('disabled') && g15('positions-body').innerHTML.includes('Sell — no live price'));
  run15(`closePosition('${pid15}')`);
  check('and the sell is refused outright, position untouched',
    run15('state.positions.length') === 1 && run15("state.log.filter(e => e.type === 'close').length") === 0);
  includeHeld = true;
  await run15('loadMarkets()');
  run15(`closePosition('${pid15}')`);
  run15('setSellPct(100)');
  await submit15();
  check('with the live price back, the sell fills at the real price (+$150)',
    run15('state.positions.length') === 0 && run15('state.realized') === 150);
  check('JSON export can rebuild the account (positions + entries + cash)',
    Array.isArray(JSON.parse(run15('logToJson()')).openPositions) &&
    JSON.parse(run15('logToJson()')).account.cash === run15('state.cash'));
  const csv15 = run15('logToCsv()');
  check('CSV carries sell %, hold time and the plan verdict',
    csv15.split('\n')[0].includes('sell_pct') && csv15.split('\n')[0].includes('plan_verdict') && csv15.split('\n')[0].includes('hold_seconds'));

  // Plan verdicts judge the two stored numbers only (the sentence
  // reader was retired in the full-product audit build).
  check('a loss under a target-only plan is an unstopped loss, not "on plan"',
    run15("planVerdictFor(0.20, null, -0.05)") === 'unstopped loss');
  check('a loss inside a stated stop is on plan',
    run15("planVerdictFor(null, -0.10, -0.05)") === 'on plan');
  check('an exit past the target is past target',
    run15("planVerdictFor(0.20, -0.10, 0.25)") === 'past target');
  check('an exit through the stop is through stop',
    run15("planVerdictFor(0.20, -0.10, -0.15)") === 'through stop');

  // The Bitcoin benchmark is pinned by the payload, not by the view:
  // no BTC in the list, benchmark +10 → +15% is weather, +20% is chasing.
  const t15b = buildContext();
  const g15b = t15b.getEl, run15b = t15b.run;
  let chg15 = 15;
  t15b.setFetch(async (url) => url.includes('/api/markets')
    ? { ok: true, json: async () => ({ stubbed: false, source: 'test', fetchedAt: new Date().toISOString(), benchmarkBtcChange24h: 10, markets: [coin('solo', 'Solo', 'slo', 50, chg15)] }) }
    : { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) });
  await tick();
  await run15b('loadMarkets()');
  run15b("openTradeModal('solo')");
  check('with the benchmark pinned, +15% against BTC +10% is weather, not chasing',
    !g15b('modal-flags').innerHTML.includes('Chasing green'));
  chg15 = 20;
  await run15b('loadMarkets()');
  run15b("openTradeModal('solo')");
  check('…but +20% against the same benchmark is chasing, in any view',
    g15b('modal-flags').innerHTML.includes('Chasing green'));

  // ---- the full-product audit build: price book, wallet session,
  // lots, numeric exit plans, long-tail search, slot stamps ----
  // (a) verdicts come from the two stored numbers, never from words
  const t16 = buildContext();
  const run16 = t16.run, g16 = t16.getEl;
  check('a stop is judged from its number alone',
    run16("planVerdictFor(null, -0.10, -0.12)") === 'through stop');
  check('no numbers, no verdict — a written plan is never graded by guessing',
    run16("planVerdictFor(null, null, -0.05)") === null &&
    run16("planVerdictFor(null, null, 0.6)") === null);
  check('an exit exactly on the stop is on plan; only past the slack is through',
    run16("planVerdictFor(null, -0.10, -0.10)") === 'on plan' &&
    run16("planVerdictFor(null, -0.10, -0.11)") === 'through stop');
  check('an exit exactly on the target is on plan; only past the slack is past',
    run16("planVerdictFor(0.20, null, 0.20)") === 'on plan' &&
    run16("planVerdictFor(0.20, null, 0.21)") === 'past target');
  check('the round-3 stablecoins are blocked by id; a stablecoin ticker on an unknown id is not enough (id-only rule, Audit45 S10)',
    run16("isStablecoin({ id: 'ripple-usd', symbol: 'rlusd' })") === true &&
    run16("isStablecoin({ id: 'whatever', symbol: 'usdtb' })") === false &&
    run16("isStablecoin({ id: 'usual', symbol: 'usual' })") === false);

  // (b) lots: a quick exit after a later add reads as quick
  let lotPrice = 100;
  t16.setFetch(async (url) => url.includes('/api/markets')
    ? { ok: true, json: async () => ({ stubbed: false, source: 'test', fetchedAt: new Date().toISOString(), markets: [coin('lotc', 'LotCoin', 'lot', lotPrice, 0)] }) }
    : { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) });
  await tick();
  await run16('loadMarkets()');
  const submit16 = () => g16('trade-form')._handlers.submit({ preventDefault() {} });
  run16("openTradeModal('lotc')");
  g16('f-size').value = '50'; // small first lot: 0.5 LOT @ $100
  g16('f-reason').value = ''; g16('f-exit').value = '';
  await submit16();
  run16('state.positions[0].lots.forEach(l => { l.ts = Date.now() - 60 * 60000; })'); // first lot is an hour old
  run16("openTradeModal('lotc')");
  g16('f-size').value = '950'; // big add a moment ago: +9.5 LOT
  g16('f-reason').value = ''; g16('f-exit-target').value = '5';
  await submit16();
  check('the add keeps the position\u2019s first exit plan (the add\u2019s plan lives on its log line)',
    run16('state.positions[0].exitPlan') === '' &&
    run16("state.log.filter(e => e.type === 'open')[1].exitPlan") === 'target 5%');
  check('the position now holds two lots', run16('state.positions[0].lots.length') === 2);
  run16(`closePosition('${run16('state.positions[0].id')}')`);
  run16('setSellPct(100)');
  await submit16();
  const lotClose = run16("state.log.filter(e => e.type === 'close')[0]");
  check('full-exit hold time is the lots\u2019 weighted average (mostly the fresh lot → minutes, not an hour)',
    lotClose.holdMs < 10 * 60000);
  check('…so the exit counts as a quick flip even though the first lot was old',
    run16('habitReport().flipFlops.count') === 1 && run16('habitReport().flipFlops.total') === 1);

  // (c) trades are stamped with the Solana slot + the verified wallet
  await run16('loadSolana()'); // t16 fetch has no /api/solana route → quiet; set one:
  check('log entries carry a slot field (null until the chain answers)',
    'slot' in lotClose && 'wallet' in lotClose);

  // (d) long-tail search: beyond the top 100, by name
  const t17 = buildContext();
  const g17 = t17.getEl, run17 = t17.run;
  t17.setFetch(async (url) => {
    if (url.includes('/api/search')) return { ok: true, json: async () => ({ results: [{ id: 'obscure-token', name: 'Obscure Token', symbol: 'obsc', market_cap_rank: 812 }] }) };
    if (url.includes('ids=obscure-token')) return { ok: true, json: async () => ({ stubbed: false, source: 'test', fetchedAt: new Date().toISOString(), markets: [coin('obscure-token', 'Obscure Token', 'obsc', 2.5, 3)] }) };
    if (url.includes('/api/markets')) return { ok: true, json: async () => ({ stubbed: false, source: 'test', fetchedAt: new Date().toISOString(), markets: [coin('bitcoin', 'Bitcoin', 'btc', 100, 0)] }) };
    return { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) };
  });
  await tick();
  await run17('loadMarkets()');
  await run17("runGlobalSearch('obscure')");
  check('global search surfaces tokens beyond the loaded 100',
    g17('search-results').innerHTML.includes('Obscure Token') && g17('search-results').innerHTML.includes('rank #812'));
  await run17("buySearchResult('obscure-token')");
  check('buying a search result loads its price by id and opens the trade box',
    run17('document.getElementById("f-coin-id").value') === 'obscure-token' &&
    !g17('trade-modal').classList.contains('hidden'));
  check('…without polluting the screener list (the coin is tradeable, not listed)',
    run17('markets.length') === 1 && run17("tradeCoin('obscure-token').name") === 'Obscure Token');

  // ---- the number boxes: validation, readable text, legacy plans ----
  g16('f-exit-target').value = '20'; g16('f-exit-stop').value = '10';
  check('the number boxes read as fractions (target +20%, stop −10%)',
    run16('readExitNumbers().target') === 0.2 && run16('readExitNumbers().stop') === -0.1);
  g16('f-exit-stop').value = '-10';
  check('a stop typed with its minus sign stores the same −10%',
    run16('readExitNumbers().stop') === -0.1);
  g16('f-exit-target').value = ''; g16('f-exit-stop').value = '';
  check('blank boxes mean no plan numbers at all',
    run16('readExitNumbers().target') === null && run16('readExitNumbers().stop') === null);
  g16('f-exit-target').value = '0';
  check('a target of 0% is refused with the reason',
    String(run16('readExitNumbers().error') || '').includes('Target must be a gain'));
  g16('f-exit-target').value = ''; g16('f-exit-stop').value = '150';
  check('a stop past 100% is refused with the reason',
    String(run16('readExitNumbers().error') || '').includes('Stop must be a loss'));
  g16('f-exit-stop').value = '';
  check('the stored numbers read back as one line of plan text',
    run16('exitPlanText(0.2, -0.1)') === 'target 20%, stop 10%' &&
    run16('exitPlanText(null, -0.1)') === 'stop 10%' &&
    run16('exitPlanText(null, null)') === '');
  check('a written plan with no numbers is legacy — shown as written, never graded',
    run16("isLegacyPlan({ exitPlan: 'Sell if -10%', exitTarget: null, exitStop: null })") === true &&
    run16("isLegacyPlan({ exitPlan: 'target 20%, stop 10%', exitTarget: 0.2, exitStop: -0.1 })") === false &&
    run16("isLegacyPlan({ exitPlan: '', exitTarget: null, exitStop: null })") === false);
  check('the round-10 optional stablecoins are blocked by id',
    run16("isStablecoin({ id: 'openusdt', symbol: 'usdt' })") === true &&
    run16("isStablecoin({ id: 'aquabank-btether', symbol: 'busdt' })") === true &&
    run16("isStablecoin({ id: 'evausdt', symbol: 'evausdt' })") === true);
  check('WYLDS and CASH are blocked by their CoinGecko ids',
    run16("isStablecoin({ id: 'hastra-wrapped-ylds', symbol: 'wylds' })") === true &&
    run16("isStablecoin({ id: 'cash-4', symbol: 'cash' })") === true);
  check('USDT0 is blocked by id',
    run16("isStablecoin({ id: 'usdt0', symbol: 'usdt0' })") === true);
  // A failed refresh marks the kept list stale: positions still price
  // (last known), but sells pause until a refresh succeeds again.
  const t19 = buildContext();
  const g19 = t19.getEl, run19 = t19.run;
  let p19 = 100;
  const fetch19 = async (url) => url.includes('/api/markets')
    ? { ok: true, json: async () => ({ stubbed: false, source: 'test', fetchedAt: new Date().toISOString(), markets: [coin('stal', 'StaleCoin', 'stl', p19, 0)] }) }
    : { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) };
  t19.setFetch(fetch19);
  await tick();
  await run19('loadMarkets()');
  const submit19 = () => g19('trade-form')._handlers.submit({ preventDefault() {} });
  run19("openTradeModal('stal')");
  g19('f-size').value = '500'; g19('f-reason').value = ''; g19('f-exit').value = '';
  await submit19();
  p19 = 110;
  t19.setFetch(async () => { throw new Error('network down'); });
  await run19('loadMarkets()');
  check('after a failed refresh the position still prices from the kept list',
    run19('positionValue(state.positions[0]).now') === 100);
  check('…and inside the freshness window the kept list still counts as fresh',
    run19('sellAvailability(state.positions[0]).ok') === true);
  run19('marketsFetchedAt = Date.now() - 10 * 60 * 1000'); // the last good load ages past 5 minutes
  run19('renderPositions()');
  check('once the window passes, the position is marked stale and Sell pauses',
    run19('positionValue(state.positions[0]).stale') === true &&
    run19('sellAvailability(state.positions[0]).ok') === false &&
    g19('positions-body').innerHTML.includes('Sell — no live price'));
  check('…and the positions note tells the too-old story, not the off-list one',
    g19('positions-note').textContent.includes('too old to sell on') &&
    !g19('positions-note').textContent.includes('not in the list on screen'));
  run19("openTradeModal('stal')");
  g19('f-size').value = '100'; g19('f-reason').value = ''; g19('f-exit').value = '';
  await submit19();
  check('…and buys pause too, with the trade refused',
    run19('state.positions.length') === 1 && run19("state.log.filter(e => e.type === 'open').length") === 1);
  t19.setFetch(fetch19);
  await run19('loadMarkets()');
  check('a successful refresh makes the position sellable again',
    run19('sellAvailability(state.positions[0]).ok') === true &&
    run19('positionValue(state.positions[0]).now') === 110);
  // The slot stamp is fetched at confirm: with /api/solana answering,
  // the trade carries that exact slot, labeled "observed".
  t19.setFetch(async (url) => url.includes('/api/solana')
    ? { ok: true, json: async () => ({ slot: 424242, epoch: 1, tps: 2000 }) }
    : fetch19(url));
  run19("openTradeModal('stal')");
  g19('f-size').value = '100'; g19('f-reason').value = ''; g19('f-exit').value = '';
  await submit19();
  check('the trade is stamped with the slot fetched at confirm',
    run19("state.log.filter(e => e.type === 'open').slice(-1)[0].slot") === 424242);
  check('…and the log labels it "Solana slot reading"',
    g19('log-list').innerHTML.includes('Solana slot reading'));
  t19.setFetch(fetch19); // /api/solana quiet again → next stamp is blank, never reused
  run19("openTradeModal('stal')");
  g19('f-size').value = '100'; g19('f-reason').value = ''; g19('f-exit').value = '';
  await submit19();
  check('when the slot fetch fails, the stamp is blank — not the old slot reused',
    run19("state.log.filter(e => e.type === 'open').slice(-1)[0].slot") === null);

  // ---- audit round 5 (Grok, 2026-12-03): one confirm, one trade ----
  const t20 = buildContext();
  const g20 = t20.getEl, run20 = t20.run;
  let releaseSlot = null;
  t20.setFetch(async (url) => {
    if (url.includes('/api/solana')) return new Promise((res) => { releaseSlot = () => res({ ok: true, json: async () => ({ slot: 777, epoch: 1, tps: 2000 }) }); });
    if (url.includes('/api/markets')) return { ok: true, json: async () => ({ stubbed: false, source: 'test', fetchedAt: new Date().toISOString(), markets: [coin('duo', 'Duo', 'duo', 10, 0)] }) };
    return { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) };
  });
  await tick();
  await run20('loadMarkets()');
  run20("openTradeModal('duo')");
  g20('f-size').value = '500'; g20('f-reason').value = ''; g20('f-exit').value = '';
  const click1 = g20('trade-form')._handlers.submit({ preventDefault() {} });
  const click2 = g20('trade-form')._handlers.submit({ preventDefault() {} }); // second click while the slot fetch is in flight
  check('the submit button is disabled while a confirm is in flight', g20('trade-submit').disabled === true);
  releaseSlot();
  await click1; await click2;
  check('two clicks during the slot fetch record exactly one trade',
    run20("state.log.filter(e => e.type === 'open').length") === 1 && run20('state.positions.length') === 1 && run20('state.cash') === 9500);
  check('the button is re-enabled afterwards', g20('trade-submit').disabled === false);
  run20("openTradeModal('duo')");
  g20('f-size').value = '100'; g20('f-reason').value = ''; g20('f-exit').value = '';
  const click3 = g20('trade-form')._handlers.submit({ preventDefault() {} });
  releaseSlot();
  await click3;
  check('a later confirm still works (the lock is not left set)',
    run20("state.log.filter(e => e.type === 'open').length") === 2);

  // ---- audit round 6: the no-price note prints once ----
  const t21 = buildContext();
  const g21 = t21.getEl, run21 = t21.run;
  let listHasGhost = true;
  t21.setFetch(async (url) => url.includes('/api/markets')
    ? { ok: true, json: async () => ({ stubbed: false, source: 'test', fetchedAt: new Date().toISOString(), markets: listHasGhost ? [coin('ghost', 'Ghost', 'ghx', 100, 0)] : [] }) }
    : { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) });
  await tick();
  await run21('loadMarkets()');
  run21("openTradeModal('ghost')");
  g21('f-size').value = '500'; g21('f-reason').value = ''; g21('f-exit').value = '';
  await g21('trade-form')._handlers.submit({ preventDefault() {} });
  listHasGhost = false; // the coin leaves every list and the by-id fetch finds nothing
  await run21('loadMarkets()');
  run21('priceBook = {}'); // no price anywhere: not in a list, not in the book,
  run21('state.positions[0].lastPrice = null'); // and none remembered on the position
  run21('renderPositions()');
  check('a position with no price seen yet shows the at-cost note exactly once',
    (g21('positions-note').textContent.match(/no price seen yet/g) || []).length === 1 &&
    g21('positions-note').textContent.includes('counted in equity at cost'));

  // (e) wallet session: remembered at verify, restored on boot, cleared on disconnect
  const t18 = buildContext();
  const g18 = t18.getEl, run18 = t18.run;
  const { generateKeyPairSync: gen18, sign: sign18, webcrypto: wc18 } = require('node:crypto');
  t18.sandbox.crypto = wc18;
  const kp18 = gen18('ed25519');
  const pub18 = Buffer.from(kp18.publicKey.export({ format: 'jwk' }).x, 'base64url');
  const B58_18 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  const enc18 = (buf) => { let n = BigInt('0x' + buf.toString('hex')); let out = ''; while (n > 0n) { out = B58_18[Number(n % 58n)] + out; n /= 58n; } return out || '1'; };
  const pubStr18 = enc18(pub18);
  t18.sandbox.phantom = { solana: {
    isPhantom: true,
    connect: async () => ({ publicKey: { toString: () => pubStr18 } }),
    signMessage: async (msg) => ({ signature: sign18(null, Buffer.from(msg), kp18.privateKey) }),
  } };
  await g18('wallet-btn')._handlers.click();
  check('verified connect remembers the pubkey in this browser',
    run18("localStorage.getItem('uvutrades.wallet')") === pubStr18);
  check('status says the account is saved in this browser (not on Solana)',
    g18('wallet-status').textContent.includes('saved in this browser for this wallet'));
  // A refresh boots straight into the wallet's account: seed a new
  // context's storage BEFORE the app evaluates, exactly like a real
  // browser returning to the page.
  const t18b = buildContext({
    'uvutrades.wallet': pubStr18,
    [`uvutrades.v1.${pubStr18}`]: JSON.stringify({ cash: 7777, realized: 0, positions: [], log: [{ ts: 1, type: 'open', symbol: 'SOL', name: 'Solana', sizeUsd: 1, price: 1, reason: '', exitPlan: '', flags: [] }], lastCloseByCoin: {}, lastFullCloseByCoin: {} }),
  });
  check('boot restores the remembered wallet session (no re-signing to see the trades)',
    t18b.run('walletKey') === pubStr18 && t18b.run('state.cash') === 7777 &&
    t18b.getEl('wallet-btn').textContent === 'Disconnect wallet' &&
    t18b.getEl('wallet-status').textContent.includes('session restored'));
  await t18b.getEl('wallet-btn')._handlers.click(); // disconnect in the restored session
  check('disconnect clears the remembered session and returns to guest',
    t18b.run("localStorage.getItem('uvutrades.wallet')") === null && t18b.run('walletKey') === null);

  // ---- Eric's fix list (2026-12-03, post-audit): ten scoped items ----
  // (1) chasing green needs the token itself up >8%, not just ahead
  const tF1 = buildContext(); const gF1 = tF1.getEl, runF1 = tF1.run;
  tF1.setFetch(async (url) => url.includes('/api/markets')
    ? { ok: true, json: async () => ({ stubbed: false, source: 'test', fetchedAt: new Date().toISOString(), markets: [coin('bitcoin', 'Bitcoin', 'btc', 100, -12), coin('tiny', 'Tiny', 'tny', 50, 0.0086), coin('big', 'Big', 'big', 50, 20)] }) }
    : { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) });
  await tick(); await runF1('loadMarkets()');
  runF1("openTradeModal('tiny')");
  check('fix 1: a token up 0.0086% with Bitcoin down 12% is NOT chasing green',
    !gF1('modal-flags').innerHTML.includes('Chasing green'));
  runF1("openTradeModal('big')");
  check('fix 1: a token up 20% and ahead of Bitcoin still is',
    gF1('modal-flags').innerHTML.includes('Chasing green'));

  // (2) mgusd blocked by id only — never by symbol
  check('fix 2: mgusd is a stablecoin by id, and only by id',
    runF1("isStablecoin({ id: 'mgusd', symbol: 'whatever' })") === true &&
    runF1("isStablecoin({ id: 'some-other-token', symbol: 'mgusd' })") === false);

  // (5) prices under $1: at least 6 decimals AND 2 significant digits,
  // judged on the drawn (toLocaleString) text
  check('fix 5: fmtPrice gives sub-$1 prices at least 6 decimals and 2 significant digits',
    runF1('fmtPrice(0.00000000024)') === '$0.00000000024' &&
    runF1('fmtPrice(0.00000347)') === '$0.0000035' &&
    runF1('fmtPrice(0.056)') === '$0.056000' &&
    runF1('fmtPrice(0.85)') === '$0.850000' &&
    runF1('fmtPrice(0.9985)') === '$0.998500' &&
    runF1('fmtPrice(0.999)') === '$0.999000' &&
    runF1('fmtPrice(0.9999999)') === '$0.9999999' &&
    runF1('fmtPrice(0.99999995)') === '$0.99999995' &&
    runF1('fmtPrice(0.0000004)') === '$0.00000040' &&
    runF1('fmtPrice(0.0000123)') === '$0.000012' &&
    runF1('fmtPrice(0)') === '$0.00' &&
    runF1('fmtPrice(-5)') === '—' &&
    runF1('fmtPrice(100)') === '$100.00');

  // (6) CSV formula cells are prefixed; plain numbers are not
  const tF6 = buildContext(); const runF6 = tF6.run;
  runF6("state.log.push({ ts: 1, type: 'close', symbol: 'X', name: 'X', sizeUsd: 1, price: 1, pnl: -12.5, sellPct: 100, holdMs: 1000, planVerdict: '', slot: null, wallet: '', reason: '=SUM(A1:A2)', exitPlan: '', flags: [] })");
  runF6("state.log.push({ ts: 2, type: 'open', symbol: 'Y', name: 'Y', sizeUsd: 1, price: 1, reason: '@handle', exitPlan: '', flags: [] })");
  const csvF6 = runF6('logToCsv()');
  check('fix 6: formula-leading reasons are quote-prefixed, a real -12.5 stays numeric',
    csvF6.includes("'=SUM(A1:A2)") && csvF6.includes("'@handle") &&
    csvF6.includes(',-12.5,') && !csvF6.includes("'-12.5"));

  // (7) readable-but-wrong-shaped saves are repaired, not wiped
  const tF7 = buildContext({ 'uvutrades.v1': JSON.stringify({ cash: 4321, realized: 0, positions: null, log: 'x', lastCloseByCoin: {}, lastFullCloseByCoin: {} }) });
  check('fix 7: non-array positions/log become empty; the rest of the account survives',
    tF7.run('state.cash') === 4321 && tF7.run('state.positions.length') === 0 && tF7.run('state.log.length') === 0);
  const tF7b = buildContext({ 'uvutrades.v1': JSON.stringify({ cash: 9000, realized: 0, positions: [{ id: 'p1', coinId: 'zzz', name: 'Zzz', qty: 1, entryPrice: 10, openedAt: 1, reason: '', exitPlan: '', flags: [] }], log: [], lastCloseByCoin: {}, lastFullCloseByCoin: {} }) });
  check('fix 7: a position with no symbol is kept, symbol blank',
    tF7b.run('state.positions.length') === 1 && tF7b.run('state.positions[0].symbol') === '');

  // (3) search race: a slow older search can never overwrite a newer one
  const tF3 = buildContext(); const gF3 = tF3.getEl, runF3 = tF3.run;
  let pepeResolve = null;
  tF3.setFetch(async (url) => {
    if (url.includes('/api/search')) {
      if (url.includes('q=pepe')) return new Promise((res) => { pepeResolve = () => res({ ok: true, json: async () => ({ results: [{ id: 'pepe-token', name: 'Pepe Token', symbol: 'pepe', market_cap_rank: 50 }] }) }); });
      return { ok: true, json: async () => ({ results: [{ id: 'gusd-token', name: 'Gusd Result', symbol: 'gusd', market_cap_rank: 60 }] }) };
    }
    if (url.includes('/api/markets')) return { ok: true, json: async () => ({ stubbed: false, source: 'test', fetchedAt: new Date().toISOString(), markets: [coin('bitcoin', 'Bitcoin', 'btc', 100, 0)] }) };
    return { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) };
  });
  await tick(); await runF3('loadMarkets()');
  const pepePromise = runF3("runGlobalSearch('pepe')");
  await runF3("runGlobalSearch('gusd')");
  check('fix 3: the newer search renders its results',
    gF3('search-results').innerHTML.includes('Gusd Result'));
  pepeResolve(); await pepePromise; await tick();
  check('fix 3: the delayed older search cannot replace them',
    gF3('search-results').innerHTML.includes('Gusd Result') && !gF3('search-results').innerHTML.includes('Pepe Token'));
  const pepe2 = runF3("runGlobalSearch('pepe')");
  await runF3("runGlobalSearch('')");
  pepeResolve(); await pepe2; await tick();
  check('fix 3: clearing the box cannot be undone by an older search',
    gF3('search-results').innerHTML === '' && gF3('search-results').classList.contains('hidden'));

  // (4) sell percent: box, selection, and summary always agree
  const tF4 = buildContext(); const gF4 = tF4.getEl, runF4 = tF4.run;
  tF4.setFetch(async (url) => url.includes('/api/markets')
    ? { ok: true, json: async () => ({ stubbed: false, source: 'test', fetchedAt: new Date().toISOString(), markets: [coin('sellc', 'SellCoin', 'slc', 100, 0)] }) }
    : { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) });
  await tick(); await runF4('loadMarkets()');
  const submitF4 = () => gF4('trade-form')._handlers.submit({ preventDefault() {} });
  runF4("openTradeModal('sellc')");
  gF4('f-size').value = '1000';
  await submitF4();
  runF4(`closePosition('${runF4('state.positions[0].id')}')`);
  check('fix 4: the sell box opens on 50% in the box too',
    runF4('sellPct') === 50 && gF4('f-sell-pct').value === '50');
  // Regression fix: typing is never rewritten — the box may sit empty
  // or out of range, and Confirm enforces 1-100 by writing nothing.
  gF4('f-sell-pct').value = ''; gF4('f-sell-pct')._handlers.input();
  check('fix 4: the box can be cleared and stays cleared, with no summary claim',
    gF4('f-sell-pct').value === '' && !gF4('f-sell-summary').textContent.includes('Selling'));
  const cashF4 = runF4('state.cash');
  await submitF4();
  check('fix 4: confirm with a blank box writes no trade',
    runF4('state.positions.length') === 1 && runF4('state.cash') === cashF4 &&
    runF4("state.log.filter(e => e.type === 'close').length") === 0);
  gF4('f-sell-pct').value = '150'; gF4('f-sell-pct')._handlers.input();
  check('fix 4: typing 150 is not clamped and claims no whole-position sale',
    gF4('f-sell-pct').value === '150' && !gF4('f-sell-summary').textContent.includes('whole position'));
  await submitF4();
  check('fix 4: confirm at 150 writes nothing',
    runF4('state.positions.length') === 1 && runF4('state.cash') === cashF4 &&
    runF4("state.log.filter(e => e.type === 'close').length") === 0);
  gF4('f-sell-pct').value = '99.5'; gF4('f-sell-pct')._handlers.input();
  check('fix 4: 99.5 is not rounded up — no whole-position claim, no claim at all',
    !gF4('f-sell-summary').textContent.includes('whole position') &&
    !gF4('f-sell-summary').textContent.includes('Selling'));
  await submitF4();
  check('fix 4: confirm at 99.5 writes nothing',
    runF4('state.positions.length') === 1 && runF4('state.cash') === cashF4 &&
    runF4("state.log.filter(e => e.type === 'close').length") === 0);
  gF4('f-sell-pct').value = '30'; gF4('f-sell-pct')._handlers.input();
  check('fix 4: typing 30 selects 30% and the summary agrees',
    runF4('sellPct') === 30 && gF4('f-sell-summary').textContent.includes('Selling 30%'));
  await submitF4();
  check('fix 4: deleting 50 and typing 30 sells 30% and keeps the rest',
    runF4('state.positions.length') === 1 &&
    Math.abs(runF4('state.positions[0].qty') - 7) < 1e-9 &&
    runF4("state.log.find(e => e.type === 'close').sellPct") === 30);
  // A full sell through the box still works end to end.
  runF4(`closePosition('${runF4('state.positions[0].id')}')`);
  gF4('f-sell-pct').value = '100'; gF4('f-sell-pct')._handlers.input();
  await submitF4();
  check('fix 4: typing 100 sells the whole position',
    runF4('state.positions.length') === 0);

  // (8) the sell-box heading names the locked plan; the buy box keeps its own
  check('fix 8: sell box heading reads "Exit plan (set at buy)"',
    gF4('f-exit-heading').textContent === 'Exit plan (set at buy)');
  runF4("openTradeModal('sellc')");
  check('fix 8: buy box heading is the optional wording again',
    gF4('f-exit-heading').textContent.includes('Exit plan (optional)'));

  // (3, second list) a leftover position worth under $1: the hidden
  // size field rounds its cost to 0 — the sell box disables the field
  // so the browser's required/min validation cannot silently block
  // the sale; the buy box enables it again.
  const tF3b = buildContext(); const gF3b = tF3b.getEl, runF3b = tF3b.run;
  tF3b.setFetch(async (url) => url.includes('/api/markets')
    ? { ok: true, json: async () => ({ stubbed: false, source: 'test', fetchedAt: new Date().toISOString(), markets: [coin('doge-x', 'Dogecoin', 'doge', 1, 0)] }) }
    : { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) });
  await tick(); await runF3b('loadMarkets()');
  const submitF3b = () => gF3b('trade-form')._handlers.submit({ preventDefault() {} });
  runF3b("openTradeModal('doge-x')");
  check('fix 3b: the buy box has the size field enabled',
    gF3b('f-size').disabled === false);
  gF3b('f-size').value = '1';
  await submitF3b();
  runF3b(`closePosition('${runF3b('state.positions[0].id')}')`);
  check('fix 3b: the sell box disables the hidden size field',
    gF3b('f-size').disabled === true);
  gF3b('f-sell-pct').value = '75'; gF3b('f-sell-pct')._handlers.input();
  await submitF3b();
  check('fix 3b: the 75% sale leaves a quarter of the position',
    runF3b('state.positions.length') === 1 && Math.abs(runF3b('state.positions[0].qty') - 0.25) < 1e-9);
  runF3b(`closePosition('${runF3b('state.positions[0].id')}')`);
  check('fix 3b: the leftover rounds its hidden cost to 0 and the field stays disabled',
    String(gF3b('f-size').value) === '0' && gF3b('f-size').disabled === true);
  gF3b('f-sell-pct').value = '100'; gF3b('f-sell-pct')._handlers.input();
  await submitF3b();
  check('fix 3b: confirm on 100% sells the sub-$1 leftover',
    runF3b('state.positions.length') === 0);

  // (10, fourth list) dollar sizes render at two decimals in the
  // decision log and the position row — a $0.50 sale no longer logs
  // as $1, and sub-dollar sales no longer log as $0.
  const tF10 = buildContext(); const gF10 = tF10.getEl, runF10 = tF10.run;
  tF10.setFetch(async (url) => url.includes('/api/markets')
    ? { ok: true, json: async () => ({ stubbed: false, source: 'test', fetchedAt: new Date().toISOString(), markets: [coin('doge-y', 'Dogecoin', 'doge', 1, 0)] }) }
    : { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) });
  await tick(); await runF10('loadMarkets()');
  const submitF10 = () => gF10('trade-form')._handlers.submit({ preventDefault() {} });
  const sellF10 = async (pct) => {
    runF10(`closePosition('${runF10('state.positions[0].id')}')`);
    gF10('f-sell-pct').value = String(pct); gF10('f-sell-pct')._handlers.input();
    await submitF10();
  };
  runF10("openTradeModal('doge-y')");
  gF10('f-size').value = '1';
  await submitF10();
  check('fix 10: the position row shows its dollar size at two decimals',
    gF10('positions-body').innerHTML.includes('($1.00'));
  await sellF10(50);  // sells $0.50 of the position
  await sellF10(50);  // sells $0.25
  await sellF10(25);  // sells $0.0625
  await sellF10(100); // sells the last $0.1875
  const logHtmlF10 = gF10('log-list').innerHTML;
  check('fix 10: the log shows $0.50, $0.25, $0.06 and $0.19 sales at two decimals',
    logHtmlF10.includes('$0.50 @') && logHtmlF10.includes('$0.25 @') &&
    logHtmlF10.includes('$0.06 @') && logHtmlF10.includes('$0.19 @'));

  // (11, fifth list) averaging down ignores floating-point noise:
  // repeated adds at one price can blend the stored entry a hair
  // above that price (1548.0400000000002) — only a real dip flags.
  const tF11 = buildContext(); const runF11 = tF11.run;
  runF11("state.positions.push({ id: 'px', coinId: 'ethereum', symbol: 'eth', name: 'Ethereum', qty: 0.03, entryPrice: 1548.0400000000002, openedAt: 1, reason: '', exitPlan: '', flags: [], lots: [] })");
  check('fix 11: an entry a float-hair above the price is not averaging down',
    !runF11("computeOpenFlags({ id: 'ethereum', symbol: 'eth', current_price: 1548.04, price_change_percentage_24h: 0 }, Date.now(), 50).join(' ')").includes('Averaging down'));
  check('fix 11: a real 0.04% dip still flags, as "0.04% underwater"',
    runF11("computeOpenFlags({ id: 'ethereum', symbol: 'eth', current_price: 1548.04 * 0.9996, price_change_percentage_24h: 0 }, Date.now(), 50).join(' ')").includes('0.04% underwater'));
  const tF11b = buildContext(); const gF11b = tF11b.getEl, runF11b = tF11b.run;
  tF11b.setFetch(async (url) => url.includes('/api/markets')
    ? { ok: true, json: async () => ({ stubbed: false, source: 'test', fetchedAt: new Date().toISOString(), markets: [coin('ethereum', 'Ethereum', 'eth', 1548.04, 0)] }) }
    : { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) });
  await tick(); await runF11b('loadMarkets()');
  for (let i = 0; i < 6; i++) {
    runF11b("openTradeModal('ethereum')");
    gF11b('f-size').value = '50';
    await gF11b('trade-form')._handlers.submit({ preventDefault() {} });
  }
  check('fix 11: six $50 Ethereum buys at one price — none flags averaging down',
    runF11b("state.log.filter(e => e.type === 'open').every(e => !e.flags.join(' ').includes('Averaging down'))") === true &&
    runF11b("state.log.filter(e => e.type === 'open').length") === 6);

  // (9) hung requests time out; last good data stays on screen
  const tF9 = buildContext(); const gF9 = tF9.getEl, runF9 = tF9.run;
  const hang = (url, opts) => new Promise((_, rej) => {
    if (opts && opts.signal) {
      if (opts.signal.aborted) return rej(new Error('aborted'));
      opts.signal.addEventListener('abort', () => rej(new Error('aborted')));
    }
  });
  let f9Mode = 'good';
  tF9.setFetch(async (url, opts) => {
    if (f9Mode === 'hang') return hang(url, opts);
    if (url.includes('/api/markets')) return { ok: true, json: async () => ({ stubbed: false, source: 'test', fetchedAt: new Date().toISOString(), markets: [coin('stay', 'Stay', 'sty', 100, 0)] }) };
    if (url.includes('/api/cooking')) return { ok: true, json: async () => ({ stubbed: false, quiet: false, source: 'test', fetchedAt: new Date().toISOString(), specials: [{ kind: 'coin', coinId: 'stay', name: 'The Stay Plate', sentence: 'Stay is trending.', freshness: 'On the grill' }] }) };
    return { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) };
  });
  await tick(); await runF9('loadMarkets()'); await runF9('loadCooking()');
  check('fix 9: baseline list and cooking render',
    gF9('screener-body').innerHTML.includes('Stay') && gF9('cooking-list').innerHTML.includes('Stay Plate'));
  runF9('REQUEST_TIMEOUT_MS = 60');
  f9Mode = 'hang';
  await runF9('loadMarkets()');
  check('fix 9: a hung markets request times out and keeps the last good list',
    runF9('markets.length') === 1 && runF9('marketsError') === true && gF9('screener-body').innerHTML.includes('Stay'));
  await runF9('loadCooking()');
  check('fix 9: a hung cooking request keeps the list already on screen',
    gF9('cooking-list').innerHTML.includes('Stay Plate'));

  // ---- Stored-data validation (2026-12-04, Eric's spec) ---------
  // The eight named assets stay buyable: the stablecoin lists are
  // NOT extended to them.
  const tV0 = buildContext(); const runV0 = tV0.run, gV0 = tV0.getEl;
  const namedIds = ['galaxy-usdt-quality', 'galaxy-usdc-quality', 'galaxy-usdc-quality-base', 'aave-gusd', 'geist-usdc', 'usdtez', 'fxarbusdtry', 'syrupusdt'];
  check('spec: the eight named assets are NOT blocked',
    namedIds.every((id) => runV0(`isStablecoin({ id: '${id}', symbol: 'zzz' })`) === false));
  tV0.setFetch(async (url) => url.includes('/api/markets')
    ? { ok: true, json: async () => ({ stubbed: false, source: 'test', fetchedAt: new Date().toISOString(), markets: [coin('galaxy-usdt-quality', 'Galaxy USDT Quality', 'gusdtq', 1.01, 0), coin('bitcoin', 'Bitcoin', 'btc', 100, 0)] }) }
    : { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) });
  await tick(); await runV0('loadMarkets()');
  check('spec: Galaxy USDT Quality carries a Paper buy button',
    gV0('screener-body').innerHTML.includes('data-trade="galaxy-usdt-quality"'));

  // A log of [{}] must not show "CLOSE Invalid Date".
  const tV1 = buildContext({ 'uvutrades.v1': JSON.stringify({ cash: 10000, realized: 0, positions: [], log: [{}], lastCloseByCoin: {}, lastFullCloseByCoin: {} }) });
  tV1.run('renderAccount(); renderPositions(); renderLog();');
  check('spec: a log of [{}] shows no CLOSE Invalid Date',
    tV1.run('state.log.length') === 0 && !tV1.getEl('log-list').innerHTML.includes('Invalid Date'));

  // A position with no quantity, or a quantity stored as text, must
  // not show a zero-quantity row; the valid position is untouched.
  const tV2 = buildContext({ 'uvutrades.v1': JSON.stringify({ cash: 9000, realized: 0, positions: [
    { id: 'a', coinId: 'bitcoin', symbol: 'BTC', name: 'Bitcoin', entryPrice: 100, openedAt: 1700000000000 },
    { id: 'b', coinId: 'ethereum', symbol: 'ETH', name: 'Ethereum', qty: '5', entryPrice: 100, openedAt: 1700000000000 },
    { id: 'c', coinId: 'solana', symbol: 'SOL', name: 'Solana', qty: 1, entryPrice: 10, openedAt: 1700000000000 },
  ], log: [], lastCloseByCoin: {}, lastFullCloseByCoin: {} }) });
  tV2.run('renderAccount(); renderPositions(); renderLog();');
  check('spec: missing/text quantities are not shown; the valid position and cash are',
    tV2.run('state.positions.length') === 1 && tV2.run('state.positions[0].coinId') === 'solana' &&
    !tV2.getEl('positions-body').innerHTML.includes('Bitcoin') && !tV2.getEl('positions-body').innerHTML.includes('Ethereum') &&
    tV2.getEl('stat-cash').textContent === '$9,000.00');

  // Cash "abc": no dash, the can't-read wording instead, no buy or
  // sell uses it, and the original saved text survives load plus a
  // price refresh.
  const badSave = JSON.stringify({ cash: 'abc', realized: 0, positions: [
    { id: 'c', coinId: 'solana', symbol: 'SOL', name: 'Solana', qty: 1, entryPrice: 10, openedAt: 1700000000000, lots: [{ ts: 1700000000000, qty: 1, price: 10 }] },
  ], log: [], lastCloseByCoin: {}, lastFullCloseByCoin: {} });
  const tV3 = buildContext({ 'uvutrades.v1': badSave });
  const runV3 = tV3.run, gV3 = tV3.getEl;
  tV3.setFetch(async (url) => url.includes('/api/markets')
    ? { ok: true, json: async () => ({ stubbed: false, source: 'test', fetchedAt: new Date().toISOString(), markets: [coin('solana', 'Solana', 'sol', 12, 0), coin('bitcoin', 'Bitcoin', 'btc', 100, 0)] }) }
    : { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) });
  await tick(); await runV3('loadMarkets()');
  runV3('renderAccount(); renderPositions(); renderLog();');
  check('spec: cash "abc" is stated as unreadable, never a dash',
    gV3('stat-cash').textContent === 'Saved cash cannot be read.' && gV3('stat-equity').textContent === 'Saved cash cannot be read.');
  runV3("openTradeModal('bitcoin')");
  gV3('f-size').value = '100';
  await gV3('trade-form')._handlers.submit({ preventDefault() {} });
  check('spec: no buy can go through while cash is unreadable',
    runV3('state.log.length') === 0 && runV3('state.positions.length') === 1 &&
    runV3("localStorage.getItem('uvutrades.v1')") === badSave);
  runV3("closePosition('c')");
  check('spec: no sell can start while cash is unreadable',
    runV3('state.positions.length') === 1 && runV3('state.log.length') === 0 &&
    gV3('f-coin-id').value !== 'c');
  await runV3('runConfirm()');
  check('spec: the trade execution itself refuses unreadable cash',
    runV3('state.log.length') === 0 && runV3('state.positions.length') === 1);
  check('spec: the original saved text is unchanged after load and a price refresh',
    runV3("localStorage.getItem('uvutrades.v1')") === badSave);

  // With a bad position present (missing quantity; quantity as
  // text), the ORIGINAL saved text must still be in localStorage
  // after the page loads and again after a price refresh — the
  // first price load must not save the cleaned copy back.
  const badPosSave = JSON.stringify({ cash: 9000, realized: 0, positions: [
    { id: 'a', coinId: 'bitcoin', symbol: 'BTC', name: 'Bitcoin', entryPrice: 100, openedAt: 1700000000000 },
    { id: 'b', coinId: 'ethereum', symbol: 'ETH', name: 'Ethereum', qty: '5', entryPrice: 100, openedAt: 1700000000000 },
    { id: 'c', coinId: 'solana', symbol: 'SOL', name: 'Solana', qty: 1, entryPrice: 10, openedAt: 1700000000000 },
  ], log: [], lastCloseByCoin: {}, lastFullCloseByCoin: {} });
  const tV5 = buildContext({ 'uvutrades.v1': badPosSave });
  const runV5 = tV5.run;
  check('spec: after page load, the original text survives a bad position',
    runV5("localStorage.getItem('uvutrades.v1')") === badPosSave);
  tV5.setFetch(async (url) => url.includes('/api/markets')
    ? { ok: true, json: async () => ({ stubbed: false, source: 'test', fetchedAt: new Date().toISOString(), markets: [coin('solana', 'Solana', 'sol', 12, 0)] }) }
    : { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) });
  await tick(); await runV5('loadMarkets()');
  check('spec: after a price refresh, the original text still survives a bad position',
    runV5("localStorage.getItem('uvutrades.v1')") === badPosSave);

  // A $100 buy while cash is "abc" must not go through and must not
  // save cash as null — even a direct save() writes nothing.
  runV3("document.getElementById('f-size').value = '100'");
  await runV3('runConfirm()');
  runV3('save()');
  check('spec: a $100 buy with cash "abc" does not go through and cash is never saved as null',
    runV3('state.log.length') === 0 && runV3('state.positions.length') === 1 &&
    runV3("localStorage.getItem('uvutrades.v1')") === badSave &&
    runV3("localStorage.getItem('uvutrades.v1')").includes('"cash":"abc"'));

  // A normal $10,000 account still reads as $10,000.
  const tV4 = buildContext();
  tV4.run('renderAccount(); renderPositions(); renderLog();');
  check('spec: a normal account shows its $10,000',
    tV4.getEl('stat-cash').textContent === '$10,000.00');

  // ---- sample history: one click builds a full, engine-graded report ----
  // The seed replays a scripted week through the real flag engine, so
  // these checks pin the REPORT it produces, not just the row count:
  // the score and its deductions, the You vs You delta, one of each
  // headline flag, the three patterns the week is built to trip, and
  // cash/realized footing against the log's own math.
  const tS = buildContext();
  const runS = tS.run, gS = tS.getEl;
  gS('sample-btn')._handlers.click();
  check('sample: seeds 24 opens and 17 closes',
    runS("state.log.filter((e) => e.type === 'open').length") === 24 &&
    runS("state.log.filter((e) => e.type === 'close').length") === 17);
  check('sample: includes partial exits',
    runS('state.log.filter((e) => e.type === "close" && e.sellPct && e.sellPct < 100).length') === 2);
  check('sample: account is marked as sample, and the card says so',
    runS('state.sample') === true &&
    gS('sample-note').textContent.includes('Sample history loaded') &&
    !gS('sample-note').classList.contains('hidden'));
  check('sample: seven positions stay open', runS('state.positions.length') === 7);
  check('sample: cash foots against the log (start - opens + close proceeds)',
    Math.abs(runS('state.cash') - runS('10000 - state.log.reduce((s, e) => s + (e.type === "open" ? e.sizeUsd : -e.sizeUsd), 0)')) < 0.001);
  check('sample: realized P&L foots against the closes',
    Math.abs(runS('state.realized') - runS('state.log.filter((e) => e.type === "close").reduce((s, e) => s + e.pnl, 0)')) < 0.001);
  const repS = runS('habitReport()');
  check('sample: habit score is 52 — 100 minus 59 of deductions plus 11 of credits (baseline v2)',
    repS.score && repS.score.value === 52 && repS.score.deductions.length === 8 &&
    repS.score.deductionPoints === 59 && repS.score.creditPoints === 11 &&
    gS('habit-report').innerHTML.includes('score-big">52<'));
  check('hero card: the sample fills the hero with the same computed report (52, −59/+11, YvY 76 vs 72)',
    gS('hero-score-num').textContent === '52' &&
    gS('hero-score-note').textContent.includes('−59 in deductions · +11 in credits') &&
    gS('hero-uvu-recent').textContent === '76' && gS('hero-uvu-prior').textContent === '72' &&
    gS('hero-uvu-note').textContent.includes('Delta +4'));
  check('hero card: flag chips carry every deduction line with its points, credit chips every credit',
    repS.score.deductions.every((d) => gS('hero-flag-chips').innerHTML.includes(`${d.type} ×${d.count} · −${d.points}`)) &&
    repS.score.credits.every((c) => gS('hero-credit-chips').innerHTML.includes(`${c.type} ×${c.count} · +${c.points}`)) &&
    gS('hero-flag-chips').innerHTML.includes('hchip-flag') &&
    gS('hero-credit-chips').innerHTML.includes('Steady sizing ×7 · +5'));
  check('hero card: the caught-it callout quotes the newest flag the engine caught in the window',
    !gS('hero-callout').classList.contains('hidden') &&
    gS('hero-callout-text').textContent.includes('⚑'));
  check('sample: all five good habits earn credits in the window',
    JSON.stringify(repS.score.credits.map((c) => [c.type, c.count, c.points])) === JSON.stringify([
      ['Followed the plan', 2, 2],
      ['Cut it clean', 1, 1],
      ['Took profit at target', 2, 2],
      ['Steady sizing', 7, 5],
      ['Walked away', 1, 1],
    ]) && gS('habit-report').innerHTML.includes("What's working") &&
    gS('habit-report').innerHTML.includes('Steady sizing ×7 — +5'));
  check('sample: You vs You shows the later stretch improving (+4, both periods on the two-sided formula)',
    repS.uvu && repS.uvu.recent === 76 && repS.uvu.prior === 72 && repS.uvu.delta === 4 &&
    gS('habit-report').innerHTML.includes('You vs You:'));
  const flagCount = (label) => { const f = repS.flagsByType.find((x) => x.type === label); return f ? f.count : 0; };
  check('sample: the scripted flags all fired (revenge, chasing green, herd, top, bottom, averaging down)',
    flagCount('Revenge trades') === 1 && flagCount('Chasing green') === 1 &&
    flagCount('Herd checks') === 1 && flagCount('Bought the top') === 1 &&
    flagCount('Sold the bottom') === 1 && flagCount('Averaging down') === 1);
  check('sample: sizing up after a loss fired on the revenge, chase and martingale trades — and, clock-free since Phase 1, on four later size-ups after losses',
    flagCount('Sizing up after a loss') === 7 && repS.flagsTotal === 13);
  check('sample: disposition, tilt and martingale patterns all fire (pace does not)',
    !!(repS.disposition && repS.tilt && repS.martingale) && repS.pace === null);
  check('sample: exit plans judged — 3 on plan, 1 past target',
    repS.planVerdicts.judged === 4 && repS.planVerdicts.onPlan === 3 && repS.planVerdicts.pastTarget === 1);
  check('sample: stated plans on 8 opens, 15 clean trades (clock-free sizing flags three more opens than the 30-minute rule did)',
    repS.plannedOpens === 8 && repS.cleanTrades === 15);
  check('sample: the seeded account is what got saved',
    runS("localStorage.getItem('uvutrades.v1')").includes('"sample":true'));
  // Loading the sample first saved the desk it started from — here a
  // fresh account — under its own key, and the exit door is showing.
  check('sample: loading snapshots the current desk under its own key',
    JSON.parse(runS("localStorage.getItem('uvutrades.v1.desk-backup')")).cash === 10_000 &&
    JSON.parse(runS("localStorage.getItem('uvutrades.v1.desk-backup')")).log.length === 0 &&
    !gS('sample-exit-btn').classList.contains('hidden'));
  // Reloading the sample over itself rebuilds it — and must NOT
  // overwrite the saved desk with sample state.
  gS('sample-btn')._handlers.click();
  check('sample: reloading over the sample rebuilds the same history',
    runS('state.log.length') === 41 && runS('habitReport().score.value') === 52);
  check('sample: reloading the sample does not overwrite the saved desk',
    JSON.parse(runS("localStorage.getItem('uvutrades.v1.desk-backup')")).cash === 10_000 &&
    JSON.parse(runS("localStorage.getItem('uvutrades.v1.desk-backup')")).log.length === 0);
  // Reset in sample mode is the exit door, not a wipe: it restores
  // the saved desk (here the fresh account it started from) and
  // drops the snapshot.
  gS('reset-btn')._handlers.click();
  check('sample: reset in sample mode restores the saved desk instead of wiping it',
    runS('state.log.length') === 0 && runS('state.sample') !== true && runS('state.cash') === 10_000 &&
    runS("localStorage.getItem('uvutrades.v1.desk-backup')") === null &&
    gS('sample-note').classList.contains('hidden') &&
    gS('sample-exit-btn').classList.contains('hidden'));

  // The sample is a mode, never a replacement. This context's
  // confirm always says NO — if loading still asked, it would stop
  // here. Loading over a desk with the visitor's OWN trades just
  // loads: the desk is saved whole under its own key, a trade made
  // inside the sample belongs to the sample session, and Back to my
  // desk restores the desk exactly — log, positions and cash.
  const deskSave = JSON.stringify({
    cash: 8200, realized: -300,
    positions: [{ id: 'p1', coinId: 'solana', symbol: 'SOL', name: 'Solana', qty: 5, entryPrice: 100, openedAt: 1700000000000, reason: '', exitPlan: '', exitTarget: null, exitStop: null, flags: [], lastPrice: 100, lastPriceAt: 1700000000000, lots: [{ ts: 1700000000000, qty: 5, price: 100 }] }],
    log: [
      { ts: 1700000000000, type: 'open', symbol: 'SOL', name: 'Solana', sizeUsd: 500, price: 100, reason: '', exitPlan: '', exitTarget: null, exitStop: null, flags: [] },
      { ts: 1700003600000, type: 'open', symbol: 'BTC', name: 'Bitcoin', sizeUsd: 1000, price: 50000, reason: '', exitPlan: '', exitTarget: null, exitStop: null, flags: [] },
      { ts: 1700007200000, type: 'close', symbol: 'BTC', name: 'Bitcoin', sizeUsd: 700, price: 35000, reason: '', exitPlan: '', exitTarget: null, exitStop: null, pnl: -300, holdMs: 3600000, flags: [], planVerdict: null, sellPct: 100 },
    ],
    lastCloseByCoin: { bitcoin: { ts: 1700007200000, pnl: -300 } },
    lastFullCloseByCoin: { bitcoin: { ts: 1700007200000, pnl: -300 } },
    lastClose: { ts: 1700007200000, pnl: -300, sizeUsd: 1000 }, lastTradeAt: 1700007200000,
  });
  const deskShape = (ctx) => ctx.run("JSON.stringify({ cash: state.cash, positions: state.positions, log: state.log })");
  const backupShape = (ctx) => ctx.run("(() => { const b = JSON.parse(localStorage.getItem('uvutrades.v1.desk-backup')); return JSON.stringify({ cash: b.cash, positions: b.positions, log: b.log }); })()");
  const tDesk = buildContext({ 'uvutrades.v1': deskSave }, { confirm: false });
  await tick(); // let the boot market load settle before driving the page
  const deskBefore = deskShape(tDesk);
  tDesk.getEl('sample-btn')._handlers.click();
  check('sample: loading over your own desk needs no confirm and loads the sample',
    tDesk.run('state.sample') === true && tDesk.run('state.log.length') === 41);
  check('sample: the snapshot holds the desk exactly as it was',
    backupShape(tDesk) === deskBefore);
  // A trade made inside the sample belongs to the sample session.
  tDesk.setPayload({ stubbed: false, source: 'test', fetchedAt: new Date().toISOString(), markets: [coin('test-token', 'Test Token', 'tst', 50, 1)] });
  await tDesk.run('loadMarkets()');
  tDesk.run("openTradeModal('test-token')");
  tDesk.getEl('f-size').value = '100';
  await tDesk.getEl('trade-form')._handlers.submit({ preventDefault() {} });
  check('sample: a trade can be made inside the sample session',
    tDesk.run('state.log.length') === 42 && tDesk.run("state.log.filter((e) => e.type === 'open').length") === 25);
  // Reloading the sample rebuilds it (the in-sample trade goes with
  // the rebuild) and the saved desk is STILL the original.
  tDesk.getEl('sample-btn')._handlers.click();
  check('sample: reloading the sample rebuilds it and keeps the original saved desk',
    tDesk.run('state.log.length') === 41 && backupShape(tDesk) === deskBefore);
  // Back to my desk: the desk returns exactly, the sample session —
  // its trade included — is gone, and the snapshot is dropped.
  tDesk.getEl('sample-exit-btn')._handlers.click();
  check('sample: exit restores the desk exactly — log, positions and cash',
    deskShape(tDesk) === deskBefore &&
    tDesk.run('state.sample') !== true &&
    tDesk.run("localStorage.getItem('uvutrades.v1.desk-backup')") === null &&
    !tDesk.run("localStorage.getItem('uvutrades.v1')").includes('"sample":true') &&
    tDesk.getEl('sample-note').classList.contains('hidden') &&
    tDesk.getEl('sample-exit-btn').classList.contains('hidden'));

  // The snapshot lives in localStorage, so it survives a reload:
  // seed a new page with a live sample session's storage and the
  // session — and its exit — still work exactly.
  const tLive = buildContext({ 'uvutrades.v1': deskSave });
  tLive.getEl('sample-btn')._handlers.click();
  const savedMain = tLive.run("localStorage.getItem('uvutrades.v1')");
  const savedBackup = tLive.run("localStorage.getItem('uvutrades.v1.desk-backup')");
  const tReload = buildContext({ 'uvutrades.v1': savedMain, 'uvutrades.v1.desk-backup': savedBackup });
  check('sample: a reloaded page is still in the sample session, snapshot intact',
    tReload.run('state.sample') === true &&
    tReload.run("localStorage.getItem('uvutrades.v1.desk-backup')") === savedBackup &&
    !tReload.getEl('sample-exit-btn').classList.contains('hidden'));
  tReload.getEl('sample-exit-btn')._handlers.click();
  check('sample: exiting after a reload still restores the desk exactly',
    deskShape(tReload) === deskBefore &&
    tReload.run("localStorage.getItem('uvutrades.v1.desk-backup')") === null);

  // A snapshot left beside a NON-sample account is stale: boot drops
  // it and leaves the account itself untouched.
  const tStale = buildContext({ 'uvutrades.v1': deskSave, 'uvutrades.v1.desk-backup': deskSave });
  check('sample: a snapshot beside a non-sample account is cleared at boot, account untouched',
    tStale.run("localStorage.getItem('uvutrades.v1.desk-backup')") === null &&
    tStale.run('state.cash') === 8200 && tStale.run('state.log.length') === 3);

  // A snapshot that cannot be read is dropped at boot without
  // touching the sample session; exiting then fails safe to a fresh
  // account — never a crash, never the sample kept as the desk.
  const tCorrupt = buildContext({ 'uvutrades.v1': savedMain, 'uvutrades.v1.desk-backup': '{not json' });
  check('sample: a corrupt snapshot is cleared at boot and the session state is untouched',
    tCorrupt.run("localStorage.getItem('uvutrades.v1.desk-backup')") === null &&
    tCorrupt.run('state.sample') === true && tCorrupt.run('state.log.length') === 41);
  tCorrupt.getEl('sample-exit-btn')._handlers.click();
  check('sample: exiting with no readable snapshot lands on a fresh account, never the sample',
    tCorrupt.run('state.sample') !== true && tCorrupt.run('state.cash') === 10_000 && tCorrupt.run('state.log.length') === 0);

  // ---- first-visit preload: virgin storage boots INTO the sample ----
  // Eric's ruling (2026-12-12): a first-time visitor lands on the
  // filled report the preview shows, not the honest empty desk. The
  // preload is the manual load done for them — the fresh desk is
  // snapshotted first, the exit restores it exactly, and the restored
  // save means no later visit ever preloads again. These contexts
  // pass an explicit {}: nothing saved anywhere, a true first visit.
  const tFirst = buildContext({});
  const runF = tFirst.run, gF = tFirst.getEl;
  await tick();
  check('preload: a first-time visitor boots straight into the sample',
    runF('state.sample') === true && runF('state.log.length') === 41 &&
    runF("state.log.filter((e) => e.type === 'open').length") === 24 &&
    runF("state.log.filter((e) => e.type === 'close').length") === 17);
  check('preload: the hero starts filled with the report the live engine computes',
    gF('hero-score-num').textContent === String(runF('habitReport().score.value')) &&
    gF('hero-score-num').textContent !== '—' &&
    gF('hero-flag-chips').innerHTML !== '' && gF('hero-credit-chips').innerHTML !== '' &&
    !gF('hero-callout').classList.contains('hidden'));
  check('preload: the sample is badged as the sample, and the exit door is showing',
    gF('sample-note').textContent.includes('Sample history loaded') &&
    !gF('sample-note').classList.contains('hidden') &&
    !gF('sample-exit-btn').classList.contains('hidden'));
  check('preload: the desk shows the sample positions (seven still open)',
    runF('state.positions.length') === 7);
  check('preload: the fresh desk was snapshotted before the sample took over',
    JSON.parse(runF("localStorage.getItem('uvutrades.v1.desk-backup')")).cash === 10_000 &&
    JSON.parse(runF("localStorage.getItem('uvutrades.v1.desk-backup')")).log.length === 0);
  check('preload: the sample session is what got saved',
    runF("localStorage.getItem('uvutrades.v1')").includes('"sample":true'));
  // A trade made inside the preloaded sample belongs to the sample
  // session — it is thrown away on exit with the rest of the sample.
  tFirst.setPayload({ stubbed: false, source: 'test', fetchedAt: new Date().toISOString(), markets: [coin('test-token', 'Test Token', 'tst', 50, 1)] });
  await runF('loadMarkets()');
  runF("openTradeModal('test-token')");
  gF('f-size').value = '100';
  await gF('trade-form')._handlers.submit({ preventDefault() {} });
  check('preload: a trade can be made inside the preloaded sample',
    runF('state.log.length') === 42 && runF('state.positions.length') === 8);
  // The Mirror never reads desk state: with no wallet present its
  // answer is the same one it gives on any desk, sample or not.
  await gF('mirror-run-btn')._handlers.click();
  check('preload: the Mirror path answers normally while the sample is preloaded',
    gF('mirror-status').innerHTML.includes('No Solana wallet detected'));
  // Back to my desk: the pristine first-visit desk returns, the
  // in-sample trade goes with the sample, and the snapshot is gone.
  gF('sample-exit-btn')._handlers.click();
  check('preload: exit lands on the clean empty desk the visitor started with',
    runF('state.sample') !== true && runF('state.log.length') === 0 &&
    runF('state.positions.length') === 0 && runF('state.cash') === 10_000 &&
    runF("localStorage.getItem('uvutrades.v1.desk-backup')") === null &&
    !runF("localStorage.getItem('uvutrades.v1')").includes('"sample":true') &&
    gF('sample-note').classList.contains('hidden') &&
    gF('hero-score-num').textContent === '—');
  // The exit wrote the desk back to storage, so the next visit is a
  // returning one: reboot on the post-exit storage and the preload
  // must not fire again — the empty desk, not the sample, is home.
  const afterExitSave = runF("localStorage.getItem('uvutrades.v1')");
  const tBack = buildContext({ 'uvutrades.v1': afterExitSave });
  check('preload: a visitor who exited the sample never sees the preload again',
    tBack.run('state.sample') !== true && tBack.run('state.log.length') === 0 &&
    tBack.run('state.cash') === 10_000 &&
    tBack.getEl('hero-score-num').textContent === '—' &&
    tBack.run("localStorage.getItem('uvutrades.v1.desk-backup')") === null);
  // And a returning visitor with a desk of their own is untouched by
  // the whole mechanism: no sample, no snapshot, their numbers as-is.
  const tOwn = buildContext({ 'uvutrades.v1': deskSave });
  check('preload: a returning visitor with their own desk boots into it, sample nowhere in sight',
    tOwn.run('state.sample') !== true && tOwn.run('state.cash') === 8200 &&
    tOwn.run('state.log.length') === 3 &&
    tOwn.run("localStorage.getItem('uvutrades.v1.desk-backup')") === null &&
    tOwn.getEl('sample-note').classList.contains('hidden'));

  // ---- share cards + What's Cooking default state (static page) ----
  const pageHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  check('og: Open Graph tags complete (title, description, type, url, image)',
    pageHtml.includes('property="og:title"') && pageHtml.includes('property="og:description"') &&
    pageHtml.includes('property="og:type" content="website"') &&
    pageHtml.includes('property="og:url" content="https://paper-desk-tc1w.onrender.com/"') &&
    pageHtml.includes('property="og:image" content="https://paper-desk-tc1w.onrender.com/og-lockup.png"'));
  check('og: X card tags complete (summary_large_image, title, description, image)',
    pageHtml.includes('name="twitter:card" content="summary_large_image"') &&
    pageHtml.includes('name="twitter:title"') && pageHtml.includes('name="twitter:description"') &&
    pageHtml.includes('name="twitter:image" content="https://paper-desk-tc1w.onrender.com/og-lockup.png"'));
  check('og: the card image ships in public/ where the server serves it',
    fs.existsSync(path.join(__dirname, '..', 'public', 'og-lockup.png')));
  const legalHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'legal.html'), 'utf8');
  check('legal: the Privacy & Terms page carries the title, effective date, contact and desk back-link',
    legalHtml.includes('<title>Privacy &amp; Terms — UvU Trades</title>') &&
    legalHtml.includes('Effective December 12, 2026') &&
    legalHtml.includes('mailto:uvutrades@gmail.com') &&
    legalHtml.includes('href="/">← Back to the desk</a>'));
  check('legal: the footer links to the Privacy & Terms page',
    pageHtml.includes('<a href="/legal">Privacy &amp; Terms</a>'));
  check("cooking: the What's Cooking panel renders open by default",
    pageHtml.includes('<details class="cooking-details" open>'));
  check('layout: the Wallet Mirror section precedes the Habit report section',
    pageHtml.indexOf('id="mirror"') !== -1 &&
    pageHtml.indexOf('id="mirror"') < pageHtml.indexOf('id="report"'));
  // ---- exact-layout rebuild (Eric, 2026-12-12): the live page wears
  // the approved preview's layout, not its colors on the old skeleton ----
  check('layout: the header carries the centered section nav (Mirror · Report · Screener · On Solana)',
    pageHtml.includes('href="#mirror">Wallet Mirror</a>') &&
    pageHtml.includes('href="#report">Habit Report</a>') &&
    pageHtml.includes('href="#desk">Screener</a>') &&
    pageHtml.includes('href="#solana">On Solana</a>') &&
    pageHtml.includes('<span class="brand-sub">You vs You</span>'));
  check('layout: the Solana status strip lives outside the header (in the On Solana section)',
    pageHtml.indexOf('id="solana-strip"') > pageHtml.indexOf('</header>') &&
    pageHtml.indexOf('id="solana-strip"') > pageHtml.indexOf('id="solana"'));
  check('layout: the hero wears the preview composition (badge, integrated script line, CTAs, checkmarks)',
    pageHtml.includes('Launching on SOL.. built to read your SouL') &&
    pageHtml.includes('Your habits are <span class="grad">you.</span>') &&
    pageHtml.includes('Start paper trading — $10,000 on us') &&
    pageHtml.includes('Mirror my real wallet') &&
    pageHtml.includes('✓ No real funds, ever') &&
    pageHtml.includes('✓ No sign-up to start') &&
    pageHtml.includes('✓ Every flag shows its numbers'));
  check('layout: the hero card has the report-card slots (flag chips, credit chips, caught-it callout)',
    pageHtml.includes('id="hero-flag-chips"') &&
    pageHtml.includes('id="hero-credit-chips"') &&
    pageHtml.includes('id="hero-callout"') &&
    pageHtml.includes('Caught it before it cost you'));
  check('layout: the feature sections carry the preview headlines',
    pageHtml.includes('Your real wallet,') && pageHtml.includes('held up to the light.') &&
    pageHtml.includes('A score you can') && pageHtml.includes('win back.') &&
    pageHtml.includes('The whole market,') && pageHtml.includes('one tap from a trade.') &&
    pageHtml.includes('Born on Solana..') && pageHtml.includes('Built for those who live there too') &&
    pageHtml.includes('See what your last 30 days say about you'));
  check('layout: the proof strip is the preview four-stat row (flags · patterns · score · $0)',
    pageHtml.includes('<strong>11</strong><span>habit flag types') &&
    pageHtml.includes('<strong>4</strong><span>whole-history patterns') &&
    pageHtml.includes('<strong>100</strong><span>the Habit Score, out of 100 over your last 20 opens') &&
    pageHtml.includes('<strong>$0</strong><span>at risk'));
  check('layout: the On Solana section carries Eric\'s exact intro and card copy (30 days, partnership as ambition)',
    pageHtml.includes("UvU isn't chain shopping.. We chose Solana because we believe this chain will be a foundational pillar in the world of finance in the near future. That's why the desk, the Mirror and the wallet connect are Solana-first from the first line — this product only works at the speed and price Solana runs at. The ambition on the label: launch on SOL, grow inside the ecosystem, and earn a partnership by being worth one.") &&
    pageHtml.includes('earn a partnership by being worth one') &&
    pageHtml.includes('Fast enough to read you live') &&
    pageHtml.includes('The Mirror reads Solana, natively') &&
    pageHtml.includes('last 30 days of real Solana swaps') &&
    pageHtml.includes('Paper first, on-chain by design') &&
    pageHtml.includes('built in the open with the Superteam and hackathon community'));
  check('layout: the Market Mood section sits between What\'s Cooking and Built on Solana, with its eyebrow, headline and description',
    pageHtml.indexOf('cooking-section') !== -1 &&
    pageHtml.indexOf('cooking-section') < pageHtml.indexOf('id="mood"') &&
    pageHtml.indexOf('id="mood"') < pageHtml.indexOf('id="solana"') &&
    pageHtml.includes('>Market Mood</p>') && pageHtml.includes("The market's mood,") &&
    pageHtml.includes('Sentiment is the weather your worst habits happen in') &&
    pageHtml.includes('Extreme Fear') && pageHtml.includes('Extreme Greed'));
  check('layout: the Where this goes vision block sits INSIDE the Built on Solana panel (after its cards, before the closing CTA), in the panel\'s kicker-and-cards language, with Eric\'s exact approved copy',
    pageHtml.indexOf('id="solana"') !== -1 &&
    pageHtml.indexOf('id="solana"') < pageHtml.indexOf('id="vision"') &&
    pageHtml.indexOf('The Launch') < pageHtml.indexOf('id="vision"') &&
    pageHtml.indexOf('id="vision"') < pageHtml.indexOf('id="solana-strip"') &&
    pageHtml.indexOf('id="vision"') < pageHtml.indexOf('<section class="cta">') &&
    !pageHtml.includes('vision-section') && !pageHtml.includes('feature-bullets vision-list') &&
    pageHtml.includes('<p class="kicker">Where this goes</p>') &&
    pageHtml.includes('class="solana-point vision-point"') &&
    pageHtml.includes('The desk is the first room, not the whole house.') &&
    pageHtml.includes('<strong>Seasons</strong> — fixed windows graded by the same engine, so your habits get judged across a season, not just a session.') &&
    pageHtml.includes('<strong>The engine learns you</strong> — today it grades your last twenty opens; tomorrow it grades you live, learns your pace, your size creep and your revenge window, and keeps score of a grade that\'s alive — every trade moves it, and it can always be won back.') &&
    pageHtml.includes('<strong>Proof you can check</strong> — decision-log hashes anchored on Solana, so a Habit Report can be verified instead of believed.') &&
    pageHtml.includes('<strong>A report worth posting</strong> — your Habit Report as a card built to be shared.') &&
    pageHtml.includes('<p class="vision-close">In the works. No dates, no promises — the desk comes first.</p>'));
  check('layout: the old one-line mood readout is gone from the desk — the section supersedes it',
    !pageHtml.includes('id="market-mood"'));
  const stylesCss = fs.readFileSync(path.join(__dirname, '..', 'public', 'styles.css'), 'utf8');
  check('layout: the screener-fit rules ship in the stylesheet (tight cells, wrapping stablecoin note)',
    stylesCss.includes('#screener-table th, #screener-table td') &&
    stylesCss.includes('#screener-table .stable-note') && stylesCss.includes('white-space: normal'));
  const stickyScopeIdx = stylesCss.indexOf('@media (min-width: 861px)');
  const stickyScopeBlock = stickyScopeIdx === -1 ? '' :
    stylesCss.slice(stickyScopeIdx, stylesCss.indexOf('\n}', stickyScopeIdx));
  check('layout: the Habit Report intro column is sticky ONLY above the grid breakpoint (two-column layouts; never at phone widths, where a pinned copy overlapped the scrolling report card)',
    stickyScopeIdx !== -1 &&
    stickyScopeBlock.includes('#report .feature-copy { position: sticky; top: 1.25rem; }') &&
    stylesCss.indexOf('#report .feature-copy') === stylesCss.lastIndexOf('#report .feature-copy') &&
    stylesCss.indexOf('#report .feature-copy') > stickyScopeIdx);
  check('layout: the desk account stat is labelled as fired flags, matching the report',
    pageHtml.includes('>Habit flags fired</span>'));
  check('layout: What\'s Cooking wears the blue label, the specials headline and the herd-flag intro',
    pageHtml.includes('kicker kicker-blue') &&
    pageHtml.includes("Tonight's specials:") && pageHtml.includes('what the crowd is hungry for.') &&
    pageHtml.includes('buying straight off this board raises the herd flag'));
  check('layout: the closing CTA is the lockup, Eric\'s told-on-you headline, the demo button and the fine print',
    pageHtml.includes('<img class="cta-lockup" src="logo-lockup.webp"') &&
    pageHtml.includes('Your next trade already told on you, <span class="grad">fix it before it happens.</span>') &&
    pageHtml.includes('Open the live desk') &&
    pageHtml.includes('Watch the 3-minute demo') &&
    pageHtml.includes('https://www.youtube.com/watch?v=9OR4aj1e778') &&
    pageHtml.includes('Free · paper trading only · not financial advice'));
  check('layout: the teaser line sits verbatim directly beneath the closing headline, and no teaser block remains beneath the fine print',
    pageHtml.includes("iT's always you vs you....... or is IT?") &&
    pageHtml.indexOf('Your next trade already told on you,') <
      pageHtml.indexOf("iT's always you vs you....... or is IT?") &&
    pageHtml.indexOf("iT's always you vs you....... or is IT?") <
      pageHtml.indexOf('Free · paper trading only · not financial advice') &&
    !pageHtml.includes('cta-teaser-line') && !pageHtml.includes('cta-teaser-hook'));

  // ---- Wallet Mirror window + P&L line (Eric, 2026-12-12) ----
  const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  check('mirror copy: the page and the app speak of the 30-day Mirror window, never the old 7 days',
    pageHtml.includes("Mirror reads your real wallet's last 30 days of swaps") &&
    appJs.includes('reading your last 30 days of swaps') &&
    !appJs.includes('last 7 days') && !pageHtml.includes("wallet's last 7 days"));
  check('mirror report: the coverage line prints the window and the swap count on the report\'s face',
    appJs.includes('— last 30 days · ${m.swapCount != null ? m.swapCount : \'—\'} swaps'));
  check('mirror report: a capped read says plainly that it covers the newest swaps only, back to the oldest date read',
    appJs.includes('Your last 30 days were bigger than the Mirror\'s cap — this report covers your newest') &&
    appJs.includes('swaps only, back to ${new Date(m.cap.from).toLocaleDateString(\'en-US\')}'));
  check('mirror report: the realized P&L line sits beside the habit cost box, labelled before fees, with its counting basis stated',
    appJs.includes('`Realized P&L (${fees}): ${mirrorMoney(r.realized && r.realized.usd)}`') &&
    appJs.includes('Counted from closes in this window whose buys are in the window too. Sells of holdings bought before the window are left out, and open positions are never marked.') &&
    appJs.indexOf('Realized P&L (${fees})') < appJs.indexOf('What each habit cost you'));
  check('mirror grade: the report face carries the wallet grade — Habit Score with deductions, credits, career lines and the opens count it rests on (WQ-10 reversed, Eric 2026-12-15)',
    appJs.includes("'Wallet grade — Habit Score (provisional)'") && appJs.includes("'Wallet grade — Habit Score'") &&
    appJs.includes('Provisional — this grade rests on ${grade.windowOpens} open') &&
    appJs.includes('Deductions: ${grade.deductions.map') && appJs.includes('Credits earned: +${grade.creditPoints}') &&
    appJs.includes('Career patterns (before this window, half price): ${grade.careerDeductions.map') &&
    appJs.indexOf('const grade = r.grade') > appJs.indexOf('function renderMirror') &&
    appJs.indexOf('const grade = r.grade') < appJs.indexOf('Habit flags —'));
  check('mirror copy: no surface still promises "never a score" — the page and the coverage line tell the new truth',
    !pageHtml.includes('never a score') &&
    pageHtml.includes('then grades the wallet with the same Habit Score') &&
    appJs.includes('The Mirror grades this wallet with the same Habit Score as the paper desk'));

  // ---- free-feed failover layer: liquidity column, fallback attribution, stale board ----
  {
    const tf = buildContext();
    const gf = tf.getEl;
    const liqCoin = { ...coin('solana', 'Solana', 'sol', 150, 2), liquidity_usd: 250_000_000 };
    const dryCoin = coin('steady-token', 'Steady Token', 'std', 50, 1); // no liquidity_usd — renders '—'
    tf.setFetch(async (url) => url.includes('/api/cooking')
      ? { ok: true, json: async () => ({ stubbed: false, quiet: false, stale: true, source: 'CoinGecko trending (test)', fetchedAt: new Date(Date.now() - 3600_000).toISOString(), specials: [{ kind: 'coin', coinId: 'solana', name: 'The Solana Plate', sentence: 'Solana is on the most-searched list.', freshness: 'On the grill', change24hPct: 2.1 }] }) }
      : { ok: true, json: async () => ({ stubbed: false, fallback: true, source: 'DexScreener + DeFiLlama (CoinGecko unreachable)', fetchedAt: new Date().toISOString(), markets: [liqCoin, dryCoin], benchmarkBtcChange24h: 1.5 }) });
    await tick(); // let the boot loadMarkets settle so the loading guard is free
    await tf.run('loadMarkets()');
    await tick();
    check('failover: the liquidity column renders the DexScreener pair liquidity', gf('screener-body').innerHTML.includes('$250M'));
    check('failover: a row with no liquidity data shows —, never an invented number', gf('screener-body').innerHTML.includes('Steady Token') && gf('screener-body').innerHTML.includes('—'));
    check('failover: the data-source line names the fallback feeds', gf('data-source').textContent.includes('DexScreener'));
    check('failover: attribution switches to the fallback source (CoinGecko is not credited for data it did not serve)',
      gf('markets-attribution').innerHTML.includes('DexScreener') && gf('markets-attribution').innerHTML.includes('CoinGecko was unreachable'));
    await tf.run('loadCooking()');
    await tick();
    check("failover: a stale What's Cooking board is labelled STALE with the last good reading's time",
      gf('cooking-source').textContent.includes('STALE') && gf('cooking-source').textContent.includes('last good reading from'));
    tf.setFetch(async () => ({ ok: true, json: async () => ({ stubbed: false, source: 'CoinGecko API (test)', fetchedAt: new Date().toISOString(), markets: [liqCoin] }) }));
    await tf.run('loadMarkets()');
    await tick();
    check('failover: when CoinGecko recovers, attribution returns to CoinGecko',
      gf('markets-attribution').innerHTML.includes('Market data provided by') && gf('markets-attribution').innerHTML.includes('CoinGecko API'));
  }

  // ---- pre-submission upgrade: stop breach, RugCheck layer, mood, Pyth benchmark ----
  {
    const H = 3600_000;
    const hourStart = Math.floor(Date.now() / H) * H;
    // 40 hourly candles ending at the current hour. `lows` maps
    // candle-index-from-open → low; the path rides at 96, crosses the
    // 90 stop level at +24h, bottoms at 84 and stays there.
    const seriesFrom = (startTs, lows) => lows.map((low, i) => ({
      ts: startTs + i * H, open: low + 4, high: low + 6, low, close: low + 4,
    }));
    const openTs = hourStart - 30 * H;
    const breachLows = Array.from({ length: 40 }, (_, i) => (i < 24 ? 96 : 84));
    const breachCandles = seriesFrom(hourStart - 39 * H, breachLows);
    const seedA = {
      'uvutrades.v1': JSON.stringify({
        cash: 9000, realized: 0,
        positions: [{ id: 'p1', coinId: 'solana', symbol: 'sol', name: 'Solana', qty: 10, entryPrice: 100, openedAt: openTs, reason: 'Following my plan', exitPlan: 'Target +20% · Stop −10%', exitTarget: 0.2, exitStop: -0.1, flags: [], lots: [{ ts: openTs, qty: 10, price: 100 }], lastPrice: 84, lastPriceAt: Date.now() }],
        log: [{ ts: openTs, type: 'open', symbol: 'sol', name: 'Solana', sizeUsd: 1000, price: 100, reason: 'Following my plan', exitPlan: 'Target +20% · Stop −10%', exitTarget: 0.2, exitStop: -0.1, flags: [] }],
        lastCloseByCoin: {}, lastFullCloseByCoin: {}, lastClose: null, lastTradeAt: openTs,
      }),
    };
    const tB = buildContext(seedA);
    const gB = tB.getEl, runB = tB.run;
    tB.setFetch(async (url) => {
      const u = String(url);
      if (u.includes('/api/candles')) return { ok: true, json: async () => ({ candles: breachCandles, source: 'GeckoTerminal hourly candles (CoinGecko onchain)', resolution: 'hourly' }) };
      if (u.includes('/api/risk')) return { ok: true, json: async () => ({ risks: { solana: { scoreNormalised: 82, band: 'Danger', risks: [{ name: 'High holder concentration', level: 'warn', description: '' }], topRisk: 'High holder concentration', lpLockedPct: 12, mintAuthority: false, freezeAuthority: true } }, source: 'RugCheck' }) };
      if (u.includes('/api/mood')) return { ok: true, json: async () => ({ value: 74, label: 'Greed', date: '2026-12-12', source: 'Alternative.me Fear & Greed Index' }) };
      if (u.includes('/api/solana')) return { ok: true, json: async () => ({ slot: 123456, epoch: 800, tps: 3000, solPricePyth: 57.55, source: 'Solana RPC (public mainnet)' }) };
      if (u.includes('/api/markets')) return { ok: true, json: async () => ({ stubbed: false, source: 'CoinGecko API (test)', fetchedAt: new Date().toISOString(), benchmarkBtcChange24h: 1.0, benchmarkSource: 'Pyth', markets: [coin('solana', 'Solana', 'sol', 84, 20)] }) };
      return { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) };
    });
    await tick(10); // let the boot load (empty default payload) settle first
    await runB('loadMarkets()');
    await tick(20);
    check('stop breach: sitting through the stop earns the flag on the open entry',
      runB("state.log[0].flags.some((f) => f.includes('Stop breach'))") === true);
    check('stop breach: the flag prints its resolution and measured evidence',
      runB("state.log[0].flags.find((f) => f.includes('Stop breach'))").includes('hourly candles')
      && runB("state.log[0].flags.find((f) => f.includes('Stop breach'))").includes('6.7% through the stop'));
    check('stop breach: the report counts it as its own flag type',
      runB("habitReport().flagsByType.some((f) => f.type === 'Stop breach' && f.count === 1)") === true);
    check('stop breach: severity bands price the depth (≤2% → 3 · 2–6% → 5 · beyond → 7)',
      runB("pointsOfFlag('⚑ Stop breach — x 1.5% through the stop y')") === 3
      && runB("pointsOfFlag('⚑ Stop breach — x 4.0% through the stop y')") === 5
      && runB("pointsOfFlag('⚑ Stop breach — x 9.0% through the stop y')") === 7);
    check('rugcheck: the screener row carries the Danger badge with its top risk',
      gB('screener-body').innerHTML.includes('risk-badge') && gB('screener-body').innerHTML.includes('Danger')
      && gB('screener-body').innerHTML.includes('High holder concentration'));
    await runB('loadMood()');
    check('market mood: the meter shows the value and its label, big',
      gB('mood-value').textContent === '74' && gB('mood-label').textContent === 'Greed');
    check('market mood: the needle sits at the value on the meter, visible',
      gB('mood-needle').style.left === '74%' && !gB('mood-needle').classList.contains('hidden'));
    check('market mood: the source line names the index, the provider and the reading date',
      gB('mood-source').textContent.includes('Fear & Greed Index') && gB('mood-source').textContent.includes('Alternative.me')
      && gB('mood-source').textContent.includes('2026-12-12'));
    await runB('loadSolana()');
    check('solana strip: the Pyth SOL cross-check rides along, labelled',
      gB('solana-strip').textContent.includes('(Pyth)') && gB('solana-strip').textContent.includes('57.55'));
    runB("openTradeModal('solana')");
    check('chasing green: the evidence names its benchmark source (Pyth)',
      gB('modal-flags').innerHTML.includes('Chasing green') && gB('modal-flags').innerHTML.includes('(per Pyth)'));
    check('rugcheck: the trade box warns about the live freeze authority before confirm',
      !gB('modal-risk').classList.contains('hidden') && gB('modal-risk').textContent.includes('freeze'));
    gB('f-size').value = '500';
    await gB('trade-form')._handlers.submit({ preventDefault() {} });
    await tick();
    check('rugcheck: the warning never blocks — the trade still confirms',
      runB("state.log.filter((e) => e.type === 'open').length") === 2);

    // The disciplined exit: price reaches the stop and the position is
    // closed AT it, inside the crossing candle — no breach.
    const seedB = {
      'uvutrades.v1': JSON.stringify({
        cash: 9900, realized: -100, positions: [],
        log: [
          { ts: openTs, type: 'open', symbol: 'sol', name: 'Solana', sizeUsd: 1000, price: 100, reason: 'Following my plan', exitPlan: 'Stop −10%', exitTarget: null, exitStop: -0.1, flags: [] },
          { ts: openTs + 2.5 * H, type: 'close', symbol: 'sol', name: 'Solana', sizeUsd: 900, price: 90, reason: '', exitPlan: 'Stop −10%', exitTarget: null, exitStop: -0.1, pnl: -100, holdMs: 2.5 * H, flags: [], planVerdict: 'on plan', sellPct: 100 },
        ],
        lastCloseByCoin: {}, lastFullCloseByCoin: {}, lastClose: null, lastTradeAt: openTs + 2.5 * H,
      }),
    };
    const tC = buildContext(seedB);
    const runC = tC.run;
    const flatLows = Array.from({ length: 40 }, (_, i) => (i === 11 || i === 12 ? 90 : 96));
    tC.setFetch(async (url) => {
      const u = String(url);
      if (u.includes('/api/candles')) return { ok: true, json: async () => ({ candles: seriesFrom(hourStart - 39 * H, flatLows) }) };
      if (u.includes('/api/markets')) return { ok: true, json: async () => ({ stubbed: false, source: 'CoinGecko API (test)', fetchedAt: new Date().toISOString(), markets: [coin('solana', 'Solana', 'sol', 95, 1)] }) };
      return { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) };
    });
    await tick(10);
    await runC('loadMarkets()');
    await tick(20);
    check('stop breach: an exit AT the stop inside the crossing candle earns no flag',
      runC("state.log[0].flags.some((f) => f.includes('Stop breach'))") === false);

    // Crossed, but exited inside the candle AFTER the crossing — still
    // not a full candle sat through, so still no flag.
    const seedC = JSON.parse(seedB['uvutrades.v1']);
    seedC.log[1] = { ...seedC.log[1], ts: openTs + 25.5 * H, holdMs: 25.5 * H };
    const tD = buildContext({ 'uvutrades.v1': JSON.stringify(seedC) });
    const runD = tD.run;
    const crossLows = Array.from({ length: 40 }, (_, i) => (i >= 33 ? 80 : 96));
    tD.setFetch(async (url) => {
      const u = String(url);
      if (u.includes('/api/candles')) return { ok: true, json: async () => ({ candles: seriesFrom(hourStart - 39 * H, crossLows) }) };
      if (u.includes('/api/markets')) return { ok: true, json: async () => ({ stubbed: false, source: 'CoinGecko API (test)', fetchedAt: new Date().toISOString(), markets: [coin('solana', 'Solana', 'sol', 95, 1)] }) };
      return { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) };
    });
    await tick(10);
    await runD('loadMarkets()');
    await tick(20);
    check('stop breach: an exit inside the candle after the crossing earns no flag either',
      runD("state.log[0].flags.some((f) => f.includes('Stop breach'))") === false);

    // Detector edges, called directly: no plan, no series, no verdict.
    check('stop breach: no stored stop or too-short a series → no flag, ever',
      runB("stopBreachFlag({ symbol: 'sol', opens: [{ ts: 0, price: 100, sizeUsd: 100 }], exitStop: null, endTs: 999999999, candles: [] })") === null
      && runB("stopBreachFlag({ symbol: 'sol', opens: [{ ts: 0, price: 100, sizeUsd: 100 }], exitStop: -0.1, endTs: 999999999, candles: [{ ts: 0, open: 1, high: 1, low: 1, close: 1 }] })") === null);
  }

  // ---- plan execution: target, stop, and trailing stop fire on
  // fresh prices; the guards (stale, placeholder, sample, no plan)
  // never execute (gap audit Tier 0, block 4) ----
  {
    const tX = buildContext();
    const gX = tX.getEl, runX = tX.run;
    let pxPrice = 100;
    tX.setFetch(async (url) => url.includes('/api/markets')
      ? { ok: true, json: async () => ({ stubbed: false, source: 'CoinGecko API (test)', fetchedAt: new Date().toISOString(), markets: [coinS('planx', 'PlanX', 'plx', pxPrice, 0, [90, 110])] }) }
      : { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) });
    await tick();
    await runX('loadMarkets()');
    const submitX = () => gX('trade-form')._handlers.submit({ preventDefault() {} });
    const buyX = async (fields) => {
      runX("openTradeModal('planx')");
      gX('f-size').value = '1000';
      gX('f-exit-target').value = fields.target || '';
      gX('f-exit-stop').value = fields.stop || '';
      gX('f-exit-trail').value = fields.trail || '';
      await submitX();
    };

    // Target fires.
    await buyX({ target: '20' });
    check('executor: the open log entry carries the plan incl. the trail field',
      runX('state.log[0].exitTarget') === 0.2 && runX('state.log[0].exitTrail') === null);
    pxPrice = 121; await runX('loadMarkets()');
    check('executor: a fresh price through the target sells the whole position',
      runX('state.positions.length') === 0 &&
      runX("state.log[state.log.length - 1].autoPlan") === 'target' &&
      Math.abs(runX('state.realized') - 210) < 1e-9);
    check('executor: the target execution is judged past target (it filled beyond the line)',
      runX('state.log[state.log.length - 1].planVerdict') === 'past target');

    // Trail fires off the peak, not the entry.
    pxPrice = 100; await runX('loadMarkets()');
    await buyX({ trail: '10' });
    check('executor: a trail-only plan stores its trail and no target/stop',
      runX('state.positions[0].exitTrail') === 0.1 && runX('state.positions[0].exitTarget') === null &&
      runX('state.positions[0].peakPrice') === 100);
    pxPrice = 130; await runX('loadMarkets()');
    check('executor: the peak follows fresh prices up (130) and the position rides',
      runX('state.positions.length') === 1 && runX('state.positions[0].peakPrice') === 130);
    pxPrice = 118; await runX('loadMarkets()'); // 130 × 0.9 = 117 — not yet
    check('executor: a dip that stays above the trail line does not fire', runX('state.positions.length') === 1);
    pxPrice = 116; await runX('loadMarkets()'); // through 117
    check('executor: crossing the trail line sells, judged on plan for a trail-only plan',
      runX('state.positions.length') === 0 &&
      runX("state.log[state.log.length - 1].autoPlan") === 'trail' &&
      runX('state.log[state.log.length - 1].planVerdict') === 'on plan' &&
      runX("String(state.log[state.log.length - 1].planNote || '').includes('Plan executed — trailing stop hit')") === true &&
      runX("state.log[state.log.length - 1].flags.some((f) => f.includes('Plan executed'))") === false);

    // Audit50 S1(a): target + trail, NO stop — the trail closes the
    // position at a LOSS. The old verdict called that an "unstopped
    // loss"; the trail WAS the plan's loss limiter.
    pxPrice = 100; await runX('loadMarkets()');
    await buyX({ target: '20', trail: '10' });
    pxPrice = 105; await runX('loadMarkets()'); // peak 105 → trail line 94.5
    pxPrice = 94; await runX('loadMarkets()');  // through the line, at a loss
    check('executor S1: a target+trail plan closed by its trail at a loss is on plan, not an unstopped loss (Audit50 S1a)',
      runX('state.positions.length') === 0 &&
      runX("state.log[state.log.length - 1].autoPlan") === 'trail' &&
      runX('state.log[state.log.length - 1].planVerdict') === 'on plan');

    // Audit50 S1(b): a trail-only plan closed BY HAND at a loss
    // inside the trail's room earns the same verdict the desk
    // execution gets — the old code gave it no verdict at all.
    pxPrice = 100; await runX('loadMarkets()');
    await buyX({ trail: '10' });
    pxPrice = 105; await runX('loadMarkets()'); // peak 105 → trail line 94.5
    pxPrice = 97; await runX('loadMarkets()');  // dipped, still above the line — rides
    runX(`closePosition('${runX('state.positions[0].id')}')`);
    runX('setSellPct(100)');
    await submitX();
    check('executor S1: a manual close of a trail-only plan inside the trail room is on plan too (Audit50 S1b)',
      runX('state.positions.length') === 0 &&
      runX('state.log[state.log.length - 1].planVerdict') === 'on plan' &&
      runX('state.log[state.log.length - 1].autoPlan') === undefined);
    check('executor S1: the plan text names the trail it judged (Audit50 S1c)',
      runX('exitPlanText(null, null, 0.10)') === 'trail 10%' &&
      runX('exitPlanText(0.2, null, 0.10)') === 'target 20%, trail 10%');
    check('verdicts S1: a trail-only manual close past the trail line is through stop; a target-only loss stays unstopped; no plan, no verdict (Audit50 S1)',
      runX("planVerdictFor(null, null, -0.25, 0.10, { trailFloorFrac: -0.10 })") === 'through stop' &&
      runX("planVerdictFor(0.20, null, -0.05, null)") === 'unstopped loss' &&
      runX("planVerdictFor(null, null, -0.05, null)") === null &&
      runX("planVerdictFor(0.20, null, -0.055, 0.10, { executedBy: 'trail' })") === 'on plan');

    // Audit50 re-check S-N4: an executed trail is MEASURED against
    // its floor, not stamped on plan by construction — a fill that
    // gaps far through the line is "through stop", exactly like a
    // fixed stop in the same spot.
    pxPrice = 100; await runX('loadMarkets()');
    await buyX({ trail: '10' });
    pxPrice = 105; await runX('loadMarkets()'); // peak 105 → trail line 94.5
    pxPrice = 70; await runX('loadMarkets()');  // one poll gaps straight to −30%
    check('executor S-N4: a trail execution that gaps to −30% is judged through stop, not on plan (Audit50 re-check S-N4)',
      runX('state.positions.length') === 0 &&
      runX("state.log[state.log.length - 1].autoPlan") === 'trail' &&
      runX('state.log[state.log.length - 1].planVerdict') === 'through stop');
    check('verdicts S-N4: the same measurement at the function — a −30% gap is through stop (Audit50 re-check S-N4)',
      runX("planVerdictFor(null, null, -0.30, 0.10, { executedBy: 'trail', trailFloorFrac: -0.10 })") === 'through stop');
    // And a −11% executed fill INSIDE the slack of its floor stays
    // on plan: the stored peak (99) sits under the blended entry
    // (100) — recorded before a later add-on lifted the average —
    // so the 10% trail's floor is $89.10 and the gap fill at $89
    // lands within the half-percent slack of it.
    runX(`state.positions.push({ id: 'gapx', coinId: 'planx', symbol: 'PLX', name: 'PlanX', qty: 10, entryPrice: 100, peakPrice: 99, openedAt: Date.now(), reason: 'test', exitPlan: 'trail 10%', exitTarget: null, exitStop: null, exitTrail: 0.10, flags: [], lots: [{ ts: Date.now(), qty: 10, price: 100 }] })`);
    pxPrice = 89; await runX('loadMarkets()');
    check('executor S-N4: a −11% trail fill inside the slack of its peak-based floor stays on plan (Audit50 re-check S-N4)',
      runX('state.positions.length') === 0 &&
      runX("state.log[state.log.length - 1].autoPlan") === 'trail' &&
      runX('state.log[state.log.length - 1].planVerdict') === 'on plan');

    // Stop is judged before target when a wild print touches both.
    pxPrice = 100; await runX('loadMarkets()');
    await buyX({ target: '5', stop: '5' });
    pxPrice = 94; await runX('loadMarkets()');
    check('executor: the stop wins over the target when both are in reach (risk first)',
      runX("state.log[state.log.length - 1].autoPlan") === 'stop');

    // Guards: no plan → never; stale price → never; then a fresh
    // price at the same level executes.
    pxPrice = 100; await runX('loadMarkets()');
    await buyX({});
    pxPrice = 50; await runX('loadMarkets()');
    check('executor: a position with no plan is never auto-sold', runX('state.positions.length') === 1);
    runX(`closePosition('${runX('state.positions[0].id')}')`);
    runX('setSellPct(100)');
    await submitX();
    pxPrice = 100; await runX('loadMarkets()'); // re-enter at $100 so the stop line is $90
    await buyX({ stop: '10' });
    pxPrice = 80;
    runX('marketsFetchedAt = 0'); // the held price is now older than the poll
    check('executor: a stale price never executes, even through the stop',
      runX('runPlanExecutions().length') === 0 && runX('state.positions.length') === 1);
    await runX('loadMarkets()'); // fresh $80 lands
    check('executor: the same level on a fresh price executes',
      runX('state.positions.length') === 0 && runX("state.log[state.log.length - 1].autoPlan") === 'stop');

    // Guards: placeholder data and the sample never execute.
    const tX2 = buildContext();
    const runX2 = tX2.run;
    tX2.setPayload({ stubbed: true, source: 'placeholder', fetchedAt: new Date().toISOString(), markets: [coinS('planx', 'PlanX', 'plx', 10, 0, [9, 11])] });
    await tick();
    runX2('state.positions.push({ id: "px1", coinId: "planx", symbol: "PLX", name: "PlanX", qty: 10, entryPrice: 100, openedAt: Date.now(), reason: "test", exitPlan: "stop 10%", exitTarget: null, exitStop: -0.1, exitTrail: null, flags: [], lots: [{ ts: Date.now(), qty: 10, price: 100 }] })');
    await runX2('loadMarkets()');
    check('executor: placeholder (stubbed) prices never execute',
      runX2('state.positions.length') === 1 && runX2('runPlanExecutions().length') === 0);
    runX2('state.sample = true');
    check('executor: the scripted sample never executes', runX2('runPlanExecutions().length') === 0);
  }

  // ---- Audit50 B2: a desk-executed plan exit must score IDENTICALLY
  // to the same exit closed by hand. The "Plan executed" line used to
  // ride the trade's habit flags, and scoring counted it as a generic
  // flagged close: −2 Habit Score points per execution (the auditor
  // proved −12 over six identical trades). ----
  {
    const parityRun = async (executed) => {
      const t = buildContext();
      const g = t.getEl, run = t.run;
      const prices = { par1: 100, par2: 100, par3: 100 };
      t.setFetch(async (url) => url.includes('/api/markets')
        ? { ok: true, json: async () => ({ stubbed: false, source: 'CoinGecko API (test)', fetchedAt: new Date().toISOString(), markets: [
            coinS('par1', 'Par One', 'pa1', prices.par1, 0, [90, 110]),
            coinS('par2', 'Par Two', 'pa2', prices.par2, 0, [90, 110]),
            coinS('par3', 'Par Three', 'pa3', prices.par3, 0, [90, 110])] }) }
        : { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) });
      await tick();
      await run('loadMarkets()');
      const submit = () => g('trade-form')._handlers.submit({ preventDefault() {} });
      for (const id of ['par1', 'par2', 'par3']) {
        run(`openTradeModal('${id}')`);
        g('f-size').value = '1000';
        g('f-exit-target').value = '';
        g('f-exit-stop').value = '10';
        g('f-exit-trail').value = '';
        await submit();
      }
      if (executed) {
        for (const id of ['par1', 'par2', 'par3']) prices[id] = 80;
        await run('loadMarkets()'); // the refresh executes all three stops
      } else {
        run('markets.forEach((m) => { m.current_price = 80; })'); // prices land, no execution pass
        for (const id of ['par1', 'par2', 'par3']) {
          run(`closePosition('${run(`state.positions.find((p) => p.coinId === '${id}').id`)}')`);
          run('setSellPct(100)');
          await submit();
        }
      }
      return { run };
    };
    const A = await parityRun(true);
    const B = await parityRun(false);
    const closesOf = (run) => run("state.log.filter((e) => e.type === 'close').map((e) => ({ coinId: e.coinId, flags: e.flags, planVerdict: e.planVerdict })).sort((a, b) => (a.coinId < b.coinId ? -1 : 1))");
    check('B2 parity: all three stops executed in run A and all three hand closes landed in run B (Audit50 B2)',
      A.run('state.positions.length') === 0 && B.run('state.positions.length') === 0 &&
      A.run("state.log.filter((e) => e.type === 'close').length") === 3 &&
      B.run("state.log.filter((e) => e.type === 'close').length") === 3);
    check('B2 parity: the executed closes carry the plan note, never a plan flag (Audit50 B2)',
      A.run("state.log.filter((e) => e.type === 'close').every((e) => String(e.planNote || '').includes('Plan executed — stop hit') && !e.flags.some((f) => f.includes('Plan executed')))") === true);
    check('B2 parity: executed and manual closes carry IDENTICAL habit flags and verdicts (Audit50 B2)',
      JSON.stringify(closesOf(A.run)) === JSON.stringify(closesOf(B.run)));
    check('B2 parity: the Habit Score is identical for executed and manual exits (Audit50 B2)',
      typeof A.run('habitReport().score.value') === 'number' &&
      A.run('habitReport().score.value') === B.run('habitReport().score.value'));
  }
  {
    // A history saved by the old build carries the line in flags;
    // loading it moves the line to the plan note.
    const tMig = buildContext({ 'uvutrades.v1': JSON.stringify({
      cash: 9000, realized: -200,
      positions: [],
      log: [
        { ts: 1700000000000, type: 'open', symbol: 'OLD', name: 'Old Token', sizeUsd: 1000, price: 100, reason: '', exitPlan: '', exitTarget: null, exitStop: -0.1, exitTrail: null, flags: [] },
        { ts: 1700000060000, type: 'close', symbol: 'OLD', name: 'Old Token', sizeUsd: 800, price: 80, reason: '', exitPlan: '', exitTarget: null, exitStop: -0.1, exitTrail: null, pnl: -200, holdMs: 60000, flags: ['Plan executed — stop hit (auto, at $80.00)'], planVerdict: 'through stop', sellPct: 100 },
      ],
      lastCloseByCoin: {}, lastFullCloseByCoin: {}, lastClose: null, lastTradeAt: 1700000060000,
    }) });
    await tick(10);
    check('B2 migration: a saved history\'s plan-execution flags move to the plan note on load (Audit50 B2)',
      tMig.run("state.log[1].flags.some((f) => f.includes('Plan executed'))") === false &&
      tMig.run("String(state.log[1].planNote || '').includes('Plan executed — stop hit')") === true);
  }
  {
    // Audit50 S1(c), isolated: the "Followed the plan" credit's
    // evidence used to describe the plan WITHOUT its trail ("on a
    // target — · stop — plan" for a trail-only trade). The evidence
    // must name the trail the verdict judged.
    const tC = buildContext();
    const runC = tC.run;
    await tick();
    runC(`state.log.push(
      { ts: Date.now() - 120000, type: 'open', coinId: 'cred', symbol: 'CRD', name: 'Cred Token', sizeUsd: 1000, price: 100, reason: 'planned', exitPlan: '', exitTarget: null, exitStop: null, exitTrail: 0.10, flags: [] },
      { ts: Date.now() - 60000, type: 'close', coinId: 'cred', symbol: 'CRD', name: 'Cred Token', sizeUsd: 970, price: 97, reason: '', exitPlan: '', exitTarget: null, exitStop: null, exitTrail: 0.10, pnl: -30, holdMs: 60000, flags: [], planVerdict: 'on plan', sellPct: 100 })`);
    check('credits S1: the plan credit\'s evidence names the trail (Audit50 S1c)',
      runC("creditsFor(state.log).some((c) => c.type === 'Followed the plan' && c.evidence.includes('on a trail 10% plan'))") === true);
  }
  {
    // Eric's ruling on the Audit50 re-check's open question (§4):
    // a "Followed the plan" credit that rests on a trailing stop
    // requires a trail of 1% or more. Grok's repro — trail 0.01%,
    // exit at −$5.00 stamped on plan and credited — must earn NO
    // credit; a 1% trail earns it as before; a credit the stop or
    // the target earned stands even with a hair trail riding along.
    const tF = buildContext();
    const runF = tF.run;
    await tick();
    const closeWith = (over) => JSON.stringify({
      ts: Date.now() - 60000, type: 'close', coinId: 'tf', symbol: 'TF', name: 'TrailFloor',
      sizeUsd: 995, price: 99.5, reason: '', exitPlan: '', exitTarget: null, exitStop: null,
      exitTrail: null, pnl: -5, holdMs: 60000, flags: [], planVerdict: 'on plan', sellPct: 100, ...over,
    });
    const hasPlanCredit = () => runF("creditsFor(state.log).some((c) => c.type === 'Followed the plan')");
    runF(`state.log = [${closeWith({ exitTrail: 0.0001 })}]`);
    check('trail floor: a 0.01% trail exit earns NO Followed-the-plan credit (Eric\'s ruling, Audit50 re-check §4)',
      hasPlanCredit() === false);
    runF(`state.log = [${closeWith({ exitTrail: 0.01 })}]`);
    check('trail floor: a 1% trail exit earns the plan credit as before (Eric\'s ruling, Audit50 re-check §4)',
      hasPlanCredit() === true);
    runF(`state.log = [${closeWith({ exitTrail: 0.10 })}]`);
    check('trail floor: a 10% trail exit still earns the plan credit (Eric\'s ruling, Audit50 re-check §4)',
      hasPlanCredit() === true);
    runF(`state.log = [${closeWith({ exitTrail: 0.0001, exitStop: -0.10, sizeUsd: 920, price: 92, pnl: -80 })}]`);
    check('trail floor: a credit the STOP earned stands with a 0.01% trail riding along (Eric\'s ruling, Audit50 re-check §4)',
      hasPlanCredit() === true);
    runF(`state.log = [${closeWith({ exitTrail: 0.0001, exitTarget: 0.20, sizeUsd: 1200, price: 120, pnl: 200 })}]`);
    check('trail floor: a credit the TARGET earned stands with a 0.01% trail riding along (Eric\'s ruling, Audit50 re-check §4)',
      hasPlanCredit() === true);
    runF(`state.log = [${closeWith({ exitTrail: 0.0001, exitTarget: 0.20 })}]`);
    check('trail floor: a loss whose on-plan verdict rests on the 0.01% trail earns no credit (Eric\'s ruling, Audit50 re-check §4)',
      hasPlanCredit() === false);
  }
  {
    // Final check F4: any stop in the plan defeated the gate
    // above — re-judged without the trail, a loss inside the stop
    // still reads "on plan", so a desk exit BY a sub-1% trail
    // collected "Followed the plan" anyway, plus "Cut it clean"
    // for a loss the stop never touched. Grok's fact pattern:
    // stop 10% + trail 0.5%, the trail exits at −0.5% → neither
    // credit. A ≥1% trail and a target-earned credit stand.
    const t4 = buildContext();
    const run4 = t4.run;
    await tick();
    const closeWith = (over) => JSON.stringify({
      ts: Date.now() - 60000, type: 'close', coinId: 'f4', symbol: 'F4', name: 'GateFour',
      sizeUsd: 995, price: 99.5, reason: '', exitPlan: '', exitTarget: null, exitStop: null,
      exitTrail: null, pnl: -5, holdMs: 60000, flags: [], planVerdict: 'on plan', sellPct: 100, ...over,
    });
    const types = () => run4("JSON.stringify(creditsFor(state.log).map((c) => c.type))");
    run4(`state.log = [${closeWith({ exitStop: -0.10, exitTrail: 0.005, autoPlan: 'trail' })}]`);
    check('trail gate F4: stop 10% + trail 0.5%, desk-exited by the trail at −0.5% — NO plan credit and NO Cut it clean (final check F4)',
      types() === '[]');
    run4(`state.log = [${closeWith({ exitStop: -0.10, exitTrail: 0.0099, autoPlan: 'trail' })}]`);
    check('trail gate F4: the same bypass at a 0.99% trail is closed too (final check F4)',
      types() === '[]');
    run4(`state.log = [${closeWith({ exitTarget: 0.20, exitTrail: 0.0001, autoPlan: 'trail', sizeUsd: 1189, price: 118.9, pnl: 189 })}]`);
    check('trail gate F4: target 20% + 0.01% trail, the trail fires at +18.9% — no plan credit (final check F4)',
      types() === '[]');
    run4(`state.log = [${closeWith({ exitStop: -0.10, exitTrail: 0.05, autoPlan: 'trail', sizeUsd: 950, price: 95, pnl: -50 })}]`);
    check('trail gate F4: a 5% trail exit inside a 10% stop still earns both credits — the ≥1% boundary stands (final check F4)',
      types() === '["Followed the plan","Cut it clean"]');
    run4(`state.log = [${closeWith({ exitTarget: 0.20, exitTrail: 0.0001, autoPlan: 'target', sizeUsd: 1200, price: 120, pnl: 200 })}]`);
    check('trail gate F4: a credit the TARGET earned stands with a hair trail riding along (final check F4)',
      types() === '["Followed the plan","Took profit at target"]');
  }
  {
    // Final check F4, driven through the real executor: stop 10%
    // + trail 0.5% — a 0.6% dip and the TRAIL takes the exit. The
    // booked close must collect neither credit.
    const tE = buildContext();
    const gE = tE.getEl, runE = tE.run;
    let ePrice = 100;
    tE.setFetch(async (url) => url.includes('/api/markets')
      ? { ok: true, json: async () => ({ stubbed: false, source: 'CoinGecko API (test)', fetchedAt: new Date().toISOString(), markets: [coinS('f4x', 'GateX', 'f4x', ePrice, 0, [90, 110])] }) }
      : { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) });
    await tick();
    await runE('loadMarkets()');
    runE("openTradeModal('f4x')");
    gE('f-size').value = '1000';
    gE('f-exit-stop').value = '10';
    gE('f-exit-trail').value = '0.5';
    await gE('trade-form')._handlers.submit({ preventDefault() {} });
    check('trail gate F4 (executor): the stop+trail position opens (final check F4)',
      runE('state.positions.length') === 1);
    ePrice = 99.4; await runE('loadMarkets()');
    check('trail gate F4 (executor): the 0.5% trail takes the exit, not the 10% stop (final check F4)',
      runE('state.positions.length') === 0 && runE("state.log[state.log.length - 1].autoPlan") === 'trail' &&
      runE("state.log[state.log.length - 1].planVerdict") === 'on plan');
    check('trail gate F4 (executor): the executed hair-trail exit earns NEITHER plan credit NOR Cut it clean (final check F4)',
      runE("creditsFor(state.log).some((c) => c.type === 'Followed the plan' || c.type === 'Cut it clean')") === false);
  }
  {
    // Audit50 re-check catch: the fix handoff said the text report
    // prints a plan execution as "Plan: …" — reportToText never
    // did. Now it does, from the close's planNote.
    const tR = buildContext();
    const runR = tR.run;
    await tick();
    runR(`state.log.push({ ts: Date.now() - 60000, type: 'close', coinId: 'rp', symbol: 'RP', name: 'ReportToken', sizeUsd: 900, price: 90, reason: '', exitPlan: 'stop 10%', exitTarget: null, exitStop: -0.1, exitTrail: null, pnl: -100, holdMs: 60000, flags: [], planNote: 'Plan executed — stop hit: sold at $90.00 (stop 10% under entry $100.00)', planVerdict: 'through stop', sellPct: 100 })`);
    check('report export: the text report prints the plan-execution note as a Plan: line (Audit50 re-check)',
      runR("reportToText().includes('Plan: Plan executed — stop hit')") === true);
  }

  // ---- watchlist + price alerts (gap audit Tier 0, block 5) ----
  {
    const tW = buildContext();
    const gW = tW.getEl, runW = tW.run;
    let wPrice = 100;
    let wStub = false;
    tW.setFetch(async (url) => url.includes('/api/markets')
      ? { ok: true, json: async () => ({ stubbed: wStub, source: 'CoinGecko API (test)', fetchedAt: new Date().toISOString(), markets: [coinS('wone', 'WatchOne', 'w1', wPrice, 0, [90, 110]), coinS('wtwo', 'WatchTwo', 'w2', 50, 0, [45, 55])] }) }
      : { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) });
    await tick();
    await runW('loadMarkets()');
    check('watchlist: rows render a star button per token',
      gW('screener-body').innerHTML.includes('data-watch="wone"') && gW('screener-body').innerHTML.includes('☆'));
    runW("toggleWatch('wone')");
    check('watchlist: starring stores the coin id and the row shows the filled star',
      JSON.stringify(runW('state.watchlist')) === '["wone"]' && gW('screener-body').innerHTML.includes('★'));
    gW('watch-toggle').checked = true;
    runW('renderScreener()');
    check('watchlist: the Watching-only view leaves just the starred rows',
      gW('screener-body').innerHTML.includes('WatchOne') && !gW('screener-body').innerHTML.includes('WatchTwo') &&
      gW('search-count').textContent.includes('1 of 2'));
    runW("toggleWatch('wone')");
    check('watchlist: unstarring empties the view with the honest empty line',
      gW('screener-body').innerHTML.includes('not watching any tokens yet'));
    gW('watch-toggle').checked = false;
    runW('renderScreener()');

    // Alerts: set above the price, cross it, spent. Then below.
    runW("setPriceAlert(markets.find((c) => c.id === 'wone'), 120)");
    check('alerts: an alert above the current price is stored as an above alert',
      runW('state.priceAlerts.length') === 1 && runW('state.priceAlerts[0].dir') === 'above' && runW('state.priceAlerts[0].target') === 120);
    wPrice = 119; await runW('loadMarkets()');
    check('alerts: no fire before the level', runW('state.priceAlerts.length') === 1 && gW('alert-banner').classList.contains('hidden'));
    wPrice = 121; await runW('loadMarkets()');
    check('alerts: crossing the level fires once, posts the notice, and spends the alert',
      runW('state.priceAlerts.length') === 0 && !gW('alert-banner').classList.contains('hidden') &&
      gW('alert-banner').innerHTML.includes('WatchOne crossed above'));
    runW("setPriceAlert(markets.find((c) => c.id === 'wone'), 90)");
    check('alerts: an alert below the current price is stored as a below alert',
      runW('state.priceAlerts[0].dir') === 'below');
    runW("removePriceAlert(state.priceAlerts[0].id)");
    check('alerts: removal works', runW('state.priceAlerts.length') === 0);
    runW("setPriceAlert(markets.find((c) => c.id === 'wone'), 90)");
    wStub = true; // the feed degrades to placeholder rows
    wPrice = 80; await runW('loadMarkets()');
    check('alerts: placeholder prices never fire an alert',
      runW('state.priceAlerts.length') === 1);

    // Audit50 S7: an alert set exactly AT the current price must not
    // fire on a flat refresh — a crossing needs two sides.
    wStub = false;
    wPrice = 100; await runW('loadMarkets()'); // real prices back; the below-90 alert re-baselines at 100
    runW("setPriceAlert(markets.find((c) => c.id === 'wone'), 100)");
    check('alerts S7: an alert set at the current price is stored with its set-time baseline (Audit50 S7)',
      runW('state.priceAlerts.length') === 2 && runW('state.priceAlerts[1].lastPrice') === 100);
    await runW('loadMarkets()'); // a flat refresh at the same 100
    check('alerts S7: a flat refresh at the set price fires nothing (Audit50 S7)',
      runW('state.priceAlerts.length') === 2);
    wPrice = 99; await runW('loadMarkets()');
    check('alerts S7: dipping to the far side still fires nothing — no crossing yet (Audit50 S7)',
      runW('state.priceAlerts.length') === 2);
    wPrice = 100; await runW('loadMarkets()');
    check('alerts S7: crossing back through the level fires the alert, once (Audit50 S7)',
      runW('state.priceAlerts.length') === 1 && runW('state.priceAlerts[0].target') === 90);
  }

  // ---- buy-size preset chips (gap audit Tier 0, speed pack) ----
  {
    const pageHtml3 = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    check('size chips: the trade box carries fixed and percent-of-cash presets',
      pageHtml3.includes('data-usd="100"') && pageHtml3.includes('data-usd="1000"') &&
      pageHtml3.includes('data-pct-of-cash="25"') && pageHtml3.includes('data-pct-of-cash="100"'));
    const tS = buildContext();
    const gS = tS.getEl, runS = tS.run;
    tS.setPayload({ stubbed: false, source: 'CoinGecko API (test)', fetchedAt: new Date().toISOString(), markets: [coin('s1', 'SizeOne', 's1', 10, 0)] });
    await tick();
    runS("openTradeModal('s1')");
    runS('setSizeUsd(250)');
    check('size chips: a preset fills the size box and the hint follows',
      gS('f-size').value === '250' && gS('f-size-hint').textContent.includes('2.5%'));
    runS('setSizeUsd(state.cash * 50 / 100)');
    check('size chips: a percent-of-cash preset fills half the account',
      gS('f-size').value === '5000');
    gS('f-reason').value = 'Chip test position.';
    await gS('trade-form')._handlers.submit({ preventDefault() {} });
    runS(`closePosition('${runS('state.positions[0].id')}')`);
    check('size chips: the chip row hides in sell mode, like the size box itself',
      gS('f-size-chips').style.display === 'none');
    runS("openTradeModal('s1')");
    check('size chips: the chip row returns in buy mode', gS('f-size-chips').style.display === '');
    // Audit50 S6: the All-cash chip on $9,850.126 used to fill
    // $9,850.13 — rounded UP past the cash on hand, refused at
    // confirm. Chip fills round DOWN to the cent, always.
    runS('state.cash = 9850.126');
    runS('setSizeUsd(state.cash)');
    check('size chips: an all-cash fill rounds DOWN to the cent, never past the cash (Audit50 S6)',
      gS('f-size').value === '9850.12' && Number(gS('f-size').value) <= 9850.126);
    // Re-check N-S6: the bare floor lost a cent on float edges —
    // 0.29 stored as 28.999… cents floored to $0.28. The epsilon
    // keeps the fill at the true cent, still never above the cash.
    runS('setSizeUsd(0.29)');
    const fill29 = gS('f-size').value;
    runS('setSizeUsd(1.15)');
    const fill115 = gS('f-size').value;
    runS('setSizeUsd(8.2)');
    const fill82 = gS('f-size').value;
    check('size chips: float edges fill the true cent — 0.29, 1.15 and 8.2 keep their cent (re-check N-S6)',
      fill29 === '0.29' && fill115 === '1.15' && fill82 === '8.2');
    // Final check F1: the N-S6 epsilon itself over-filled residue
    // balances — cash a hair UNDER a cent (…109999999999, what a
    // buy leaves behind) whose floored fill named the cent above
    // it, and the confirm refused the trade. The fill now steps
    // down a whole cent whenever the floored cent sits above the
    // amount it was computed from.
    runS('state.cash = 8353.109999999999');
    runS('setSizeUsd(state.cash)');
    check('size chips F1: a residue balance fills at or under the cash — 8353.109999999999 fills 8353.1 (final check F1)',
      gS('f-size').value === '8353.1' && Number(gS('f-size').value) <= 8353.109999999999);
    runS('setSizeUsd(2629.5699999999997)');
    check('size chips F1: the residue class whose ×100 rounds UP over the cent integer steps down too — …6999999999997 fills 2629.56 (final check F1)',
      gS('f-size').value === '2629.56' && Number(gS('f-size').value) <= 2629.5699999999997);
    check('size chips F1: a 2,000-balance residue sweep never over-fills and never loses more than a cent (final check F1)',
      runS(`(() => { let seed = 424242; const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
        for (let i = 0; i < 2000; i++) { const cash = 10000 - Math.floor(rnd() * 900000) / 100; setSizeUsd(cash);
          const v = Number(document.getElementById('f-size').value); if (!(v <= cash) || v < cash - 0.010000001) return false; } return true; })()`) === true);
    // End to end (Grok's flow: one buy, then All cash — 7 of 200
    // were refused before the fix): the confirm must ACCEPT. The
    // block already holds an s1 position, so acceptance shows as
    // the booked open in the log and the cash actually leaving —
    // a refusal would leave both untouched.
    runS('state.cash = 8353.109999999999');
    runS("openTradeModal('s1')");
    const logBeforeF1 = runS('state.log.length');
    runS('setSizeUsd(state.cash * 100 / 100)');
    gS('f-reason').value = 'Residue all-in.';
    await gS('trade-form')._handlers.submit({ preventDefault() {} });
    check('size chips F1: an All-cash buy on a residue balance is accepted end to end (final check F1)',
      runS('state.log.length') === logBeforeF1 + 1 &&
      runS('state.log[state.log.length - 1].type') === 'open' &&
      runS('state.log[state.log.length - 1].sizeUsd') === 8353.1 &&
      Math.abs(runS('state.cash')) < 0.01);
  }

  // ---- launch board (gap audit Tier 0, block 6) ----
  {
    const tL = buildContext();
    const gL = tL.getEl, runL = tL.run;
    tL.setFetch(async (url) => {
      if (url.includes('/api/launches')) {
        return { ok: true, json: async () => ({ stubbed: false, quiet: false, source: 'DexScreener — most-boosted Solana tokens', fetchedAt: new Date().toISOString(), launches: [
          { address: 'AAA', name: 'Alpha Launch', symbol: 'alp', priceUsd: 1.55, change24h: 13, volume24h: 90000, liquidityUsd: 25000, boosts: 500, url: 'https://dexscreener.com/solana/p2' },
        ] }) };
      }
      return { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [], markets: [] }) };
    });
    await tick(); // let the boot-time loadLaunches settle before driving it
    await runL('loadLaunches()');
    check('launch board: a boosted token renders with its numbers and the outbound link',
      gL('launch-list').innerHTML.includes('Alpha Launch') && gL('launch-list').innerHTML.includes('dexscreener.com/solana/p2') &&
      gL('launch-source').textContent.includes('DexScreener'));
    check('launch board: every row carries a RugCheck link for the token (Audit50 S5)',
      gL('launch-list').innerHTML.includes('rugcheck.xyz/tokens/AAA'));
    tL.setFetch(async (url) => url.includes('/api/launches')
      ? { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'DexScreener', fetchedAt: new Date().toISOString(), launches: [] }) }
      : { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [], markets: [] }) });
    await runL('loadLaunches()');
    check('launch board: an empty feed renders the quiet state, no invented rows',
      gL('launch-list').innerHTML.includes('No boosted Solana launches') && gL('launch-source').textContent.includes('quiet'));
    // Audit50 S4, client side: a FAILED feed renders a failure —
    // never the quiet line (a dead feed is not a quiet market).
    tL.setFetch(async (url) => url.includes('/api/launches')
      ? { ok: true, json: async () => ({ stubbed: false, failed: true, quiet: false, source: 'DexScreener could not be read — showing a failure, not a quiet market', fetchedAt: null, launches: [] }) }
      : { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [], markets: [] }) });
    await runL('loadLaunches()');
    check('launch board: a failed feed renders a failure, not a quiet market (Audit50 S4)',
      gL('launch-list').innerHTML.includes('data outage') && !gL('launch-source').textContent.includes('quiet right now'));
    const pageHtml4 = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    check('launch board: the card states on its face that a boost is paid promotion, not endorsement',
      pageHtml4.includes('A boost is paid promotion on DexScreener'));
    check('launch board: the card points at RugCheck, not the token view (Audit50 S5)',
      pageHtml4.includes('check any of them on RugCheck') && !pageHtml4.includes("token view's due diligence"));
  }

  // ---- Audit50 S4, server side: a failed launch feed is never
  // cached, never overwrites the last good board, and never reads
  // as a quiet market. The feeds lane is stubbed at the module
  // boundary (server.js calls feeds.dexBoostedLaunches). ----
  {
    const srv = require(path.join(__dirname, '..', 'server.js'));
    const feedsMod = require(path.join(__dirname, '..', 'feeds.js'));
    const realLane = feedsMod.dexBoostedLaunches;
    const goodRows = [{ address: 'AAA', name: 'Alpha Launch', symbol: 'alp', priceUsd: 1.55, change24h: 13, volume24h: 90000, liquidityUsd: 25000, boosts: 500, url: 'https://dexscreener.com/solana/p2' }];
    try {
      srv.__resetLaunchesCache();
      let feedCalls = 0;
      feedsMod.dexBoostedLaunches = async () => { feedCalls += 1; return null; };
      const failed1 = await srv.fetchLaunches();
      check('launches S4: a failed feed with no good board reads as a FAILURE, not a quiet market (Audit50 S4)',
        failed1.failed === true && failed1.quiet === false && failed1.launches.length === 0);
      await srv.fetchLaunches();
      check('launches S4: the failure is not cached — the next read retries the feed (Audit50 S4)',
        feedCalls === 2);
      feedsMod.dexBoostedLaunches = async () => { feedCalls += 1; return goodRows; };
      const good = await srv.fetchLaunches();
      check('launches S4: a good read caches and serves the board (Audit50 S4)',
        good.quiet === false && good.launches.length === 1 && good.launches[0].address === 'AAA');
      srv.__ageLaunchesCache(6 * 60_000); // past the 5-minute cache life
      feedsMod.dexBoostedLaunches = async () => { feedCalls += 1; return null; };
      const stale = await srv.fetchLaunches();
      check('launches S4: a failure after a good board serves the last good board, marked stale — never a quiet empty (Audit50 S4)',
        stale.stale === true && stale.failed !== true && stale.launches.length === 1 && stale.launches[0].address === 'AAA');
      const callsBefore = feedCalls;
      await srv.fetchLaunches();
      check('launches S4: the stale serve did not refresh the cache — the feed is retried again (Audit50 S4)',
        feedCalls === callsBefore + 1);
      feedsMod.dexBoostedLaunches = async () => [];
      srv.__resetLaunchesCache();
      const quiet = await srv.fetchLaunches();
      check('launches S4: a genuinely empty feed still reads quiet (Audit50 S4)',
        quiet.quiet === true && quiet.failed !== true && quiet.launches.length === 0);
    } finally {
      feedsMod.dexBoostedLaunches = realLane;
      srv.__resetLaunchesCache();
    }
  }

  // ---- market mood meter: the unavailable state is shown, never faked ----
  {
    const tM = buildContext();
    const gM = tM.getEl, runM = tM.run;
    tM.setFetch(async (url) => String(url).includes('/api/mood')
      ? { ok: true, json: async () => ({ value: null, label: null, date: null, source: 'Alternative.me Fear & Greed Index' }) }
      : { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) });
    await tick(10);
    await runM('loadMood()');
    await tick();
    check('market mood: an unreadable index shows the unavailable state — no needle, no invented number',
      gM('mood-value').textContent === '—' && gM('mood-label').textContent.includes('unavailable')
      && gM('mood-needle').classList.contains('hidden') && gM('mood-needle').style.left !== '0%');
    check('market mood: the unavailable source line says the index could not be read',
      gM('mood-source').textContent.includes('could not be read'));
    tM.setFetch(async () => { throw new Error('network down'); });
    await runM('loadMood()');
    await tick();
    check('market mood: a failed fetch lands in the same honest unavailable state',
      gM('mood-value').textContent === '—' && gM('mood-needle').classList.contains('hidden'));
  }

  // ---- walk fix pass 2 (2026-12-12): reset gate, wallet error
  // language, on-demand risk, search state, loading line, slot unity --
  {
    // FIX 2 — reset is a two-step: the desk button opens a
    // confirmation; only the confirmation's Reset button wipes.
    const tR = buildContext({ 'uvutrades.v1': JSON.stringify({
      cash: 5000, realized: -100,
      positions: [{ id: 'p1', coinId: 'solana', symbol: 'SOL', name: 'Solana', qty: 5, entryPrice: 100, openedAt: 1700000000000, reason: '', exitPlan: '', exitTarget: null, exitStop: null, flags: [], lastPrice: 100, lastPriceAt: 1700000000000, lots: [{ ts: 1700000000000, qty: 5, price: 100 }] }],
      log: [{ ts: 1700000000000, type: 'open', symbol: 'SOL', name: 'Solana', sizeUsd: 500, price: 100, reason: '', exitPlan: '', exitTarget: null, exitStop: null, flags: [] }],
      lastCloseByCoin: {}, lastFullCloseByCoin: {}, lastClose: null, lastTradeAt: 1700000000000,
    }) });
    const gR = tR.getEl, runR = tR.run;
    await tick(10);
    gR('reset-btn')._handlers.click();
    check('reset gate: one click on Reset wipes nothing — it opens the confirmation',
      runR('state.cash') === 5000 && runR('state.log.length') === 1 && runR('state.positions.length') === 1 &&
      !gR('reset-modal').classList.contains('hidden'));
    gR('reset-cancel')._handlers.click();
    check('reset gate: Cancel closes the confirmation and still wipes nothing',
      gR('reset-modal').classList.contains('hidden') && runR('state.cash') === 5000 && runR('state.log.length') === 1);
    gR('reset-btn')._handlers.click();
    gR('reset-confirm')._handlers.click();
    check('reset gate: only the confirmation\'s Reset button wipes — back to a clean $10,000 desk',
      gR('reset-modal').classList.contains('hidden') && runR('state.cash') === 10_000 &&
      runR('state.log.length') === 0 && runR('state.positions.length') === 0);
    check('reset gate: the confirmation names what a reset clears (positions, log, score, back to $10,000)',
      pageHtml.includes('Reset everything?') && pageHtml.includes('id="reset-confirm"') &&
      pageHtml.includes('id="reset-cancel"') && pageHtml.includes('puts the paper account back to $10,000'));
  }
  {
    // FIX 3 — wallet failures speak plain sentences; a provider's
    // raw exception text never reaches the page.
    const tW = buildContext();
    const gW = tW.getEl;
    await tick(10);
    tW.sandbox.phantom = { solana: { isPhantom: true } }; // present, but no connect()
    await gW('wallet-btn')._handlers.click();
    check('wallet errors: a non-Solana provider gets a plain sentence, not a raw error',
      gW('wallet-status').textContent.includes("doesn't look like a Solana wallet") &&
      gW('wallet-status').textContent.includes('Phantom or Solflare') &&
      !gW('wallet-status').textContent.includes('is not a function'));
    tW.sandbox.phantom = { solana: { connect: async () => { throw new Error('provider.connect is not a function'); } } };
    await gW('wallet-btn')._handlers.click();
    check('wallet errors: a raw provider failure maps to the plain connect message',
      gW('wallet-status').textContent.includes("Couldn't connect to your wallet") &&
      gW('wallet-status').textContent.includes('installed and unlocked') &&
      !gW('wallet-status').textContent.includes('is not a function'));

    const tMi = buildContext();
    const gMi = tMi.getEl, runMi = tMi.run;
    await tick(10);
    tMi.sandbox.phantom = { solana: {} }; // a provider, but not a Solana one
    await runMi('mirrorRun()');
    check('wallet errors: the Mirror names a non-Solana wallet plainly (the walk\'s raw TypeError is gone)',
      gMi('mirror-status').textContent.includes("doesn't look like a Solana wallet") &&
      !gMi('mirror-status').textContent.includes('is not a function'));
    tMi.sandbox.phantom = { solana: { connect: async () => { throw new Error('provider.connect exploded internally'); } } };
    await runMi('mirrorRun()');
    check('wallet errors: the Mirror maps a raw connect failure to the plain message',
      gMi('mirror-status').textContent.includes("Couldn't connect to your wallet") &&
      !gMi('mirror-status').textContent.includes('exploded internally'));
    tMi.sandbox.phantom = { solana: {
      connect: async () => ({ publicKey: { toString: () => 'SomePubkey1111111111111111111111111111111' } }),
      signMessage: async () => { throw new Error('signMessage blew up: 0xdeadbeef'); },
    } };
    tMi.setFetch(async (url) => String(url).includes('/api/mirror/challenge')
      ? { ok: true, json: async () => ({ message: 'challenge' }) }
      : { ok: true, json: async () => ({}) });
    await runMi('mirrorRun()');
    check('wallet errors: a raw signing failure lands on the plain Mirror fallback',
      gMi('mirror-status').textContent.includes('Something went wrong while running the Mirror') &&
      !gMi('mirror-status').textContent.includes('blew up'));
    check('wallet errors: app.js never interpolates a raw error message into a wallet or Mirror status',
      !appJs.includes("'Wallet connection failed: ' +") && !appJs.includes("'Mirror stopped: ' +") &&
      !appJs.includes("'but signing failed: ' +"));
  }
  {
    // FIX 4 — the trade box fetches its own token's risk on demand.
    const tK = buildContext();
    const gK = tK.getEl, runK = tK.run;
    const riskCalls = [];
    tK.setFetch(async (url) => {
      const u = String(url);
      if (u.includes('/api/risk')) {
        riskCalls.push(u);
        // The bulk ask (several ids) answers with nothing for bonk —
        // only the single-token ask gets its report, like a token the
        // bulk answer never reached.
        if (/ids=bonk$/.test(u)) {
          return { ok: true, json: async () => ({ risks: { bonk: { scoreNormalised: 91, band: 'Danger', risks: [], topRisk: 'High holder concentration', lpLockedPct: 5, mintAuthority: true, freezeAuthority: false } }, source: 'RugCheck' }) };
        }
        return { ok: true, json: async () => ({ risks: {}, source: 'RugCheck' }) };
      }
      if (u.includes('/api/markets')) return { ok: true, json: async () => ({ stubbed: false, source: 'test', fetchedAt: new Date().toISOString(), markets: [coin('bonk', 'Bonk', 'bonk', 0.2, 5), coin('plain-token', 'Plain Token', 'pln', 3, 1)] }) };
      return { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) };
    });
    await tick(10);
    await runK('loadMarkets()');
    await tick(10);
    check('risk on demand: the bulk pass left bonk without a badge (nothing loaded, nothing shown)',
      !gK('screener-body').innerHTML.includes('risk-badge'));
    runK("openTradeModal('bonk')");
    await tick(10);
    check('risk on demand: opening the trade box fetched this token\'s risk and the warning fired',
      riskCalls.some((u) => /ids=bonk$/.test(u)) &&
      !gK('modal-risk').classList.contains('hidden') && gK('modal-risk').textContent.includes('mint'));
    gK('f-size').value = '100';
    await gK('trade-form')._handlers.submit({ preventDefault() {} });
    await tick();
    check('risk on demand: the fetched warning still never blocks the trade',
      runK("state.log.filter((e) => e.type === 'open').length") === 1);
    runK("openTradeModal('plain-token')");
    await tick(10);
    check('risk on demand: a token with no RugCheck report gets no warning — absence stays absence',
      gK('modal-risk').classList.contains('hidden') && gK('modal-risk').textContent === '');
  }
  {
    // FIX 5 — a changed query retires the old results immediately.
    const tS5 = buildContext();
    const gS5 = tS5.getEl, runS5 = tS5.run;
    let zzzResolve = null;
    tS5.setFetch(async (url) => {
      const u = String(url);
      if (u.includes('/api/search')) {
        if (u.includes('q=alpha')) return { ok: true, json: async () => ({ results: [{ id: 'alpha-token', name: 'Alpha Token', symbol: 'alp', market_cap_rank: 300 }] }) };
        if (u.includes('q=zzzqqq')) return new Promise((res) => { zzzResolve = () => res({ ok: true, json: async () => ({ results: [] }) }); });
        return { ok: true, json: async () => ({ results: [] }) };
      }
      if (u.includes('/api/markets')) return { ok: true, json: async () => ({ stubbed: false, source: 'test', fetchedAt: new Date().toISOString(), markets: [coin('bitcoin', 'Bitcoin', 'btc', 100, 0)] }) };
      return { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) };
    });
    await tick(10);
    await runS5('loadMarkets()');
    await runS5("runGlobalSearch('alpha')");
    check('search state: the first query renders its results',
      gS5('search-results').innerHTML.includes('Alpha Token'));
    const zzzPromise = runS5("runGlobalSearch('zzzqqq')");
    await tick(3);
    check('search state: a new query replaces the old results with a searching state at once',
      gS5('search-results').innerHTML.includes('Searching beyond the top 100') &&
      !gS5('search-results').innerHTML.includes('Alpha Token') &&
      !gS5('search-results').classList.contains('hidden'));
    zzzResolve(); await zzzPromise; await tick();
    check('search state: an empty answer clears the box (no stale results, no stuck searching state)',
      gS5('search-results').classList.contains('hidden') && gS5('search-results').innerHTML === '');
    await runS5("runGlobalSearch('alpha')");
    const sbox = gS5('token-search');
    sbox.value = 'zzzqqq'; sbox._handlers.input();
    check('search state: the keystroke itself retires the old results, before any answer',
      gS5('search-results').innerHTML.includes('Searching beyond the top 100') &&
      !gS5('search-results').innerHTML.includes('Alpha Token'));
  }
  {
    // FIX 7 — the loading line always lands: data rendered ⇒ no
    // "Loading market data…" left standing.
    const tL = buildContext();
    const gL = tL.getEl, runL = tL.run;
    let marketsResolve = null;
    tL.setFetch(async (url) => {
      const u = String(url);
      if (u.includes('/api/markets')) return new Promise((res) => { marketsResolve = () => res({ ok: true, json: async () => ({ stubbed: false, source: 'CoinGecko API (test)', fetchedAt: new Date().toISOString(), markets: [coin('solana', 'Solana', 'sol', 150, 2)] }) }); });
      return { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) };
    });
    await tick(10); // let the boot load (default payload) settle first
    const inFlight = runL('loadMarkets()'); // this load hangs on the deferred response
    await tick(3);
    check('loading line: while a load is in flight the line says so',
      gL('data-source').textContent === 'Loading market data…');
    marketsResolve();
    await inFlight; await tick(10);
    check('loading line: when data renders, the line becomes the source line',
      gL('data-source').textContent.includes('CoinGecko API (test)') && gL('screener-body').innerHTML.includes('Solana'));
    gL('data-source').textContent = 'Loading market data…'; // a stray writer, as the walker found it
    runL('renderScreener()');
    check('loading line: rendering with no load in flight retires a stuck loading line',
      gL('data-source').textContent.includes('CoinGecko API (test)'));
  }
  {
    // FIX 8 — one slot reading, page-wide: the strip and the trade
    // stamp read through the same state.
    const tU = buildContext();
    const gU = tU.getEl, runU = tU.run;
    let slotNow = 1000;
    tU.setFetch(async (url) => {
      const u = String(url);
      if (u.includes('/api/solana')) return { ok: true, json: async () => ({ slot: slotNow, epoch: 900, tps: 2500, source: 'Solana RPC (public mainnet)' }) };
      if (u.includes('/api/markets')) return { ok: true, json: async () => ({ stubbed: false, source: 'test', fetchedAt: new Date().toISOString(), markets: [coin('solana', 'Solana', 'sol', 150, 2)] }) };
      return { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) };
    });
    await tick(10);
    await runU('loadMarkets()');
    await runU('loadSolana()');
    check('slot unity: the strip shows the current reading',
      gU('solana-strip').textContent.includes('Slot 1,000'));
    slotNow = 1264; // the chain moved on; a trade confirm fetches the newer slot
    runU("openTradeModal('solana')");
    gU('f-size').value = '100';
    await gU('trade-form')._handlers.submit({ preventDefault() {} });
    await tick();
    check('slot unity: the trade is stamped with the confirm-time slot',
      runU("state.log.filter((e) => e.type === 'open').slice(-1)[0].slot") === 1264);
    check('slot unity: the strip caught up to the stamp — one reading, page-wide',
      gU('solana-strip').textContent.includes('Slot 1,264'));
    slotNow = 900; // a stale (older) reading must never move the strip backwards
    await runU('loadSolana()');
    check('slot unity: an older reading never drags the strip backwards',
      gU('solana-strip').textContent.includes('Slot 1,264'));
  }
  // FIX 6 — anchor offsets live in the stylesheet, sized to the header.
  check('anchors: the anchored sections carry a header-sized scroll margin (nav jumps land on the section)',
    stylesCss.includes('.feature, .solana-section { scroll-margin-top: 6.5rem; }') &&
    stylesCss.includes('.desk { display: flex; flex-direction: column; gap: 1rem; scroll-margin-top: 6.5rem; }'));
  const mobileCssIdx = stylesCss.indexOf('@media (max-width: 860px)');
  check('anchors: the wrapped (mobile) header gets a taller anchor offset to match',
    mobileCssIdx !== -1 && stylesCss.slice(mobileCssIdx).includes('.feature, .desk, .solana-section { scroll-margin-top: 11rem; }'));

  // ---- Privacy & Terms route (the real server, not the static file) ----
  {
    const http = require('http');
    const { spawn } = require('child_process');
    const freePort = await new Promise((resolve, reject) => {
      const probe = http.createServer();
      probe.once('error', reject);
      probe.listen(0, '127.0.0.1', () => {
        const port = probe.address().port;
        probe.close(() => resolve(port));
      });
    });
    const child = spawn(process.execPath, ['server.js'], {
      cwd: path.join(__dirname, '..'),
      env: { ...process.env, PORT: String(freePort), COINGECKO_API_KEY: '', HELIUS_API_KEY: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('legal route: server did not start')), 5000);
        child.stdout.on('data', (chunk) => {
          if (String(chunk).includes('listening on port')) { clearTimeout(timer); resolve(); }
        });
        child.once('error', reject);
        child.once('exit', (code) => reject(new Error(`legal route: server exited early (${code})`)));
      });
      const legalRes = await fetch(`http://127.0.0.1:${freePort}/legal`);
      const legalText = await legalRes.text();
      check('legal route: /legal serves the Privacy & Terms page over HTTP',
        legalRes.status === 200 && legalRes.headers.get('content-type').includes('text/html') &&
        legalText.includes('<title>Privacy &amp; Terms — UvU Trades</title>'));
      const homeRes = await fetch(`http://127.0.0.1:${freePort}/`);
      const homeText = await homeRes.text();
      check('legal route: the served desk footer resolves its link target in the same server',
        homeRes.status === 200 && homeText.includes('<a href="/legal">Privacy &amp; Terms</a>'));
    } finally {
      child.kill('SIGTERM');
    }
  }

  // ---- Audit45 fix pass (2026-12-13): B1 crash, security headers,
  // S6a ids cache, S8 risk selection, N3 freshness, S4 wallet shape,
  // S10 id-only stablecoins, S5 sample marks ----
  {
    const http = require('http');
    const net = require('net');
    const { spawn } = require('child_process');
    const freePort = await new Promise((resolve, reject) => {
      const probe = http.createServer();
      probe.once('error', reject);
      probe.listen(0, '127.0.0.1', () => { const p = probe.address().port; probe.close(() => resolve(p)); });
    });
    const child = spawn(process.execPath, ['server.js'], {
      cwd: path.join(__dirname, '..'),
      env: { ...process.env, PORT: String(freePort), COINGECKO_API_KEY: '', HELIUS_API_KEY: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const rawGet = (rawPath) => new Promise((resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port: freePort, path: rawPath, method: 'GET' }, (res) => {
        let body = '';
        res.on('data', (c) => { body += c; });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
      });
      r.once('error', reject);
      r.end();
    });
    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('audit45: server did not start')), 5000);
        child.stdout.on('data', (chunk) => {
          if (String(chunk).includes('listening on port')) { clearTimeout(timer); resolve(); }
        });
        child.once('error', reject);
        child.once('exit', (code) => reject(new Error(`audit45: server exited early (${code})`)));
      });
      // B1: the exact request that killed the process at HEAD.
      const crash = await rawGet('//');
      check('audit45 B1: GET // answers 400 instead of crashing the process',
        crash.status === 400 && child.exitCode === null);
      // B1: a malformed Host header (Node's own parser may reject it
      // before the handler — either way the process must survive).
      await new Promise((resolve) => {
        const sock = net.connect(freePort, '127.0.0.1', () => {
          sock.end('GET / HTTP/1.1\r\nHost: ]\r\nConnection: close\r\n\r\n');
        });
        sock.on('data', () => {});
        sock.on('error', () => resolve());
        sock.on('close', () => resolve());
        setTimeout(resolve, 1500);
      });
      const health = await rawGet('/api/health');
      check('audit45 B1: /api/health still answers after the malformed requests',
        health.status === 200 && child.exitCode === null);
      const home = await rawGet('/');
      check('audit45 headers: the safe four ride on the homepage',
        home.headers['x-content-type-options'] === 'nosniff' &&
        home.headers['referrer-policy'] === 'no-referrer' &&
        home.headers['x-frame-options'] === 'DENY' &&
        String(home.headers['strict-transport-security']).includes('max-age='));
      check('audit45 headers: the safe four ride on API responses too',
        health.headers['x-content-type-options'] === 'nosniff' &&
        health.headers['x-frame-options'] === 'DENY');
    } finally {
      child.kill('SIGTERM');
    }
  }
  {
    // Server internals, required in-process (server.js only listens
    // when run as main, so this binds no port).
    const srv = require(path.join(__dirname, '..', 'server.js'));
    const feeds = require(path.join(__dirname, '..', 'feeds.js'));
    const tracked = [...feeds.BY_ID.keys()];
    const rawIds = [...Array.from({ length: 95 }, (_, i) => `fake-coin-${i}`), ...tracked].join(',');
    const picked = srv.trackedRiskIds(rawIds);
    check('audit45 S8: risk selection keeps tracked tokens ranked below 25 (and drops untracked ids)',
      tracked.every((id) => picked.includes(id)) && picked.every((id) => feeds.BY_ID.has(id)) && picked.length === tracked.length);
    // S6a: two identical by-id lookups, one upstream CoinGecko call.
    const realFetch = globalThis.fetch;
    let marketsCalls = 0;
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/coins/markets')) {
        marketsCalls += 1;
        return { ok: true, status: 200, json: async () => [{ id: 'bitcoin', symbol: 'btc', name: 'Bitcoin', current_price: 50000, price_change_percentage_24h: 1.5, market_cap: 1, total_volume: 1, market_cap_rank: 1, sparkline_in_7d: { price: [1, 2] } }] };
      }
      return { ok: false, status: 404, json: async () => ({}), text: async () => '' };
    };
    try {
      const first = await srv.fetchMarketsPrimary({ ids: ['bitcoin'] });
      const second = await srv.fetchMarketsPrimary({ ids: ['bitcoin'] });
      check('audit45 S6: by-id markets lookups are cached on the same 60 s rhythm as the list',
        marketsCalls === 1 && first.markets.length === 1 && second.cached === true);
    } finally {
      globalThis.fetch = realFetch;
    }
    // N3: freshness honesty vs snapshot-history depth.
    check('audit45 N3: with a deep snapshot record an unseen coin is "Just smelling it"',
      srv.freshnessLabel({ seenBefore: false, streak: 1, changePct: 2, saturatePct: 50 }) === 'Just smelling it');
    check('audit45 N3: with a shallow record an unseen coin gets the neutral label',
      srv.freshnessLabel({ seenBefore: false, streak: 1, changePct: 2, saturatePct: 50, shallowHistory: true }) === 'On the grill');
    const trendingFixture = {
      categories: [],
      coins: [{ item: { id: 'bitcoin', name: 'Bitcoin', symbol: 'BTC', data: { price_change_percentage_24h: { usd: 2 } } } }],
    };
    const shallowBoard = srv.buildSpecials(trendingFixture, new Map(), null, { coins: {}, categories: {} }, { shallowHistory: true });
    const deepBoard = srv.buildSpecials(trendingFixture, new Map(), null, { coins: {}, categories: {} });
    check('audit45 N3: shallow-history board copy never claims a first appearance',
      shallowBoard.length === 1 && shallowBoard[0].freshness === 'On the grill' &&
      !shallowBoard[0].sentence.includes('first time') && shallowBoard[0].sentence.includes('no freshness verdict'));
    check('audit45 N3: deep-history board keeps the first-appearance label and sentence',
      deepBoard.length === 1 && deepBoard[0].freshness === 'Just smelling it' &&
      deepBoard[0].sentence.includes('first time in our snapshots'));
  }
  {
    // S4: window.solana as a non-provider (what a browser exposes
    // when the <section id="solana"> element claims the global).
    const tW45 = buildContext();
    const gW45 = tW45.getEl, runW45 = tW45.run;
    await tick(10);
    tW45.sandbox.solana = { nodeType: 1, tagName: 'SECTION', className: 'solana-section' }; // element-shaped, no connect()
    check('audit45 S4: an element-shaped window.solana is not a provider',
      runW45('getSolanaProvider()') === null);
    await gW45('wallet-btn')._handlers.click();
    check('audit45 S4: the desk wallet button offers the install path, not the wrong-wallet message',
      gW45('wallet-status').textContent.includes('No Solana wallet detected') &&
      gW45('wallet-status').innerHTML.includes('Install') &&
      !gW45('wallet-status').textContent.includes("doesn't look like"));
    await runW45('mirrorRun()');
    check('audit45 S4: the Mirror button offers the install path too',
      gW45('mirror-status').textContent.includes('No Solana wallet detected') &&
      !gW45('mirror-status').textContent.includes("doesn't look like"));
  }
  {
    // S10: the stablecoin predicate is id-only.
    const tS10 = buildContext();
    const runS10 = tS10.run;
    check('audit45 S10: stablecoin blocking is id-only — symbol twins stay tradeable',
      runS10("isStablecoin({ id: 'frax-share', symbol: 'FRAX' })") === false &&
      runS10("isStablecoin({ id: 'dai-on-pulsechain', symbol: 'DAI' })") === false &&
      runS10("isStablecoin({ id: 'usd-coin', symbol: 'USDC' })") === true &&
      runS10("isStablecoin({ id: 'tether', symbol: 'USDT' })") === true);
  }
  {
    // S5: sample positions keep the sample's own marks under a live
    // price load; the report (score 52) is untouched.
    const tS45 = buildContext();
    const runS45 = tS45.run, gS45 = tS45.getEl;
    gS45('sample-btn')._handlers.click();
    runS45("markets = [{ id: 'bitcoin', symbol: 'BTC', name: 'Bitcoin', current_price: 48014, price_change_percentage_24h: -3.2, total_volume: 1, market_cap: 1, market_cap_rank: 1, sparkline_in_7d: { price: [99000, 48014] } }]; marketsFetchedAt = Date.now(); renderPositions(); renderAccount();");
    const btcVal = runS45("positionValue(state.positions.find((p) => p.coinId === 'bitcoin'))");
    check('audit45 S5: the sample BTC position marks at the sample final price ($100,450), not the live price',
      btcVal.now === 100450 && btcVal.pnlPct > -5);
    check('audit45 S5: sample equity foots against the sample\'s own final prices',
      Math.abs(runS45('accountEquity()') - runS45('state.cash + state.positions.reduce((s, p) => s + p.qty * SAMPLE_FINAL_PRICES[p.coinId], 0)')) < 0.01);
    check('audit45 S5: the sample report is unchanged by live prices (score still 52)',
      runS45('habitReport().score.value') === 52);
  }
  {
    // Gap audit Tier 0 (2026-12-15): data the desk already fetched,
    // finally on screen — the LP-lock % in the risk badge's tooltip,
    // epoch progress on the Solana strip, the numbers behind the
    // What's Cooking narratives, and CoinGecko search thumbnails.
    const tG = buildContext();
    const gG = tG.getEl, runG = tG.run;
    tG.setFetch(async (url) => {
      const u = String(url);
      if (u.includes('/api/risk')) return { ok: true, json: async () => ({ risks: { solana: { scoreNormalised: 20, band: 'Good', risks: [], topRisk: null, lpLockedPct: 62, mintAuthority: false, freezeAuthority: false } }, source: 'RugCheck' }) };
      if (u.includes('/api/solana')) return { ok: true, json: async () => ({ slot: 777_000, epoch: 900, epochProgressPct: 25, tps: 2500, source: 'Solana RPC (public mainnet)' }) };
      if (u.includes('/api/cooking')) return { ok: true, json: async () => ({ stubbed: false, quiet: false, source: 'CoinGecko trending (test)', fetchedAt: new Date().toISOString(), specials: [{ kind: 'coin', coinId: 'solana', name: 'The Solana Plate', sentence: 'Solana is on the most-searched list.', freshness: 'On the grill', change24hPct: 2.1, price: 150.25, marketCap: '$90,123,456', totalVolume: '$1,234,567' }] }) };
      if (u.includes('/api/search')) return { ok: true, json: async () => ({ results: [{ id: 'pepe-token', name: 'Pepe Token', symbol: 'PEPE', market_cap_rank: 321, thumb: 'https://assets.example/pepe.png' }] }) };
      if (u.includes('/api/markets')) return { ok: true, json: async () => ({ stubbed: false, source: 'CoinGecko API (test)', fetchedAt: new Date().toISOString(), markets: [coin('solana', 'Solana', 'sol', 150.25, 2.1)] }) };
      return { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) };
    });
    await tick(10); // let the boot load settle
    await runG('loadMarkets()');
    await tick();
    check('tier0: the risk badge tooltip carries the LP-lock % the risk answer already held (audit §2 #1)',
      gG('screener-body').innerHTML.includes('LP 62% locked'));
    await runG('loadSolana()');
    await tick();
    check('tier0: the Solana strip shows how far through the epoch we are (audit §2 #16)',
      gG('solana-strip').textContent.includes('Epoch 900') && gG('solana-strip').textContent.includes('25% through'));
    await runG('loadCooking()');
    await tick();
    check("tier0: a What's Cooking special shows the price, market cap and volume behind the narrative (audit §2 #11)",
      gG('cooking-list').innerHTML.includes('price $150.25') &&
      gG('cooking-list').innerHTML.includes('mcap $90,123,456') &&
      gG('cooking-list').innerHTML.includes('vol $1,234,567'));
    await runG("runGlobalSearch('pepe')");
    await tick();
    check('tier0: a search result wears the token thumbnail CoinGecko search already returned (audit §2 #12)',
      gG('search-results').innerHTML.includes('https://assets.example/pepe.png'));
    // Server side of the same surfacing: buildSpecials passes the
    // trending item.data figures through untouched.
    const srvMod = require(path.join(__dirname, '..', 'server.js'));
    const srvBoard = srvMod.buildSpecials(
      { categories: [], coins: [{ item: { id: 'bitcoin', name: 'Bitcoin', symbol: 'BTC', data: { price: 97_123.45, market_cap: '$1,900,000,000', total_volume: '$40,000,000', price_change_percentage_24h: { usd: 3 } } } }] },
      new Map(), null, { coins: {}, categories: {} });
    check('tier0: buildSpecials passes trending price / market cap / volume through to the board',
      srvBoard.length === 1 && srvBoard[0].price === 97_123.45 &&
      srvBoard[0].marketCap === '$1,900,000,000' && srvBoard[0].totalVolume === '$40,000,000');
  }
  {
    // Gap audit Tier 0, blocks 2 + 3 (2026-12-15): the token view —
    // a real chart with the trader's own trades plotted, plus the
    // due-diligence panel. The chart library itself is not loaded in
    // this harness, so the checks drive the pure shaping functions
    // and the panel rendering; the library's presence is asserted on
    // the shipped files below.
    const H = 3600_000;
    const hourStart = Math.floor(Date.now() / H) * H;
    const seedTV = {
      'uvutrades.v1': JSON.stringify({
        cash: 9000, realized: 0, positions: [],
        log: [
          { ts: hourStart - 2 * H, type: 'open', symbol: 'sol', name: 'Solana', sizeUsd: 750, price: 100, flags: [] },
          { ts: hourStart - 1 * H, type: 'close', symbol: 'sol', name: 'Solana', sizeUsd: 800, price: 110, pnl: 50, flags: [] },
          { ts: hourStart - 1 * H, type: 'open', symbol: 'btc', name: 'Bitcoin', sizeUsd: 100, price: 90000, flags: [] },
        ],
        lastCloseByCoin: {}, lastFullCloseByCoin: {}, lastClose: null, lastTradeAt: hourStart - H,
      }),
    };
    const tV = buildContext(seedTV);
    const gV = tV.getEl, runV = tV.run;
    const candles48 = Array.from({ length: 48 }, (_, i) => ({ ts: hourStart - (47 - i) * H, open: 100, high: 110, low: 90, close: 105 }));
    tV.sandbox.__candles48 = candles48;
    const solRow = { id: 'solana', symbol: 'sol', name: 'Solana', current_price: 150, price_change_percentage_24h: 2, total_volume: 1_000_000_000, market_cap: 90_000_000_000, market_cap_rank: 5, liquidity_usd: 500_000_000, sparkline_in_7d: { price: Array.from({ length: 168 }, () => 150) } };
    tV.sandbox.__solRow = solRow;
    check('token view: real candles shape as candlesticks, and the 24h range keeps only the final day',
      runV("chartPointsFor(__solRow, __candles48, '7d').kind") === 'candles' &&
      runV("chartPointsFor(__solRow, __candles48, '7d').points.length") === 48 &&
      runV("chartPointsFor(__solRow, __candles48, '24h').points.length") === 25);
    check('token view: without candles the chart falls back to the CoinGecko hourly closes, labelled as closes',
      runV("chartPointsFor(__solRow, null, '7d').kind") === 'line' &&
      runV("chartPointsFor(__solRow, null, '7d').source").includes('CoinGecko') &&
      runV("chartPointsFor({ id: 'x', symbol: 'x' }, null, '7d').kind") === null);
    check("token view: the trader's own solana trades plot as markers; other tokens' trades do not",
      runV("tradeMarkersFor(__solRow, chartPointsFor(__solRow, __candles48, '7d').points).length") === 2 &&
      runV("tradeMarkersFor(__solRow, chartPointsFor(__solRow, __candles48, '7d').points)[0].shape") === 'arrowUp' &&
      runV("tradeMarkersFor(__solRow, chartPointsFor(__solRow, __candles48, '7d').points)[1].shape") === 'arrowDown');
    // Audit50 S2: markers match by token ID, and the scripted
    // sample's trades never plot on a live chart (the sample's SOL
    // story was pinned at $142.50/$168.90 over a real ~$56 line).
    check('token view S2: a same-symbol impostor token gets none of solana\'s markers (Audit50 S2)',
      runV("tradeMarkersFor({ id: 'solana-2', symbol: 'sol', name: 'Solana Two' }, chartPointsFor(__solRow, __candles48, '7d').points).length") === 0);
    runV(`state.log.push({ ts: ${hourStart - H}, type: 'open', coinId: 'solana-2', symbol: 'sol', name: 'Solana Two', sizeUsd: 10, price: 42, flags: [] })`);
    check('token view S2: an ID-stamped trade plots only on its own token (Audit50 S2)',
      runV("tradeMarkersFor(__solRow, chartPointsFor(__solRow, __candles48, '7d').points).length") === 2 &&
      runV("tradeMarkersFor({ id: 'solana-2', symbol: 'sol', name: 'Solana Two' }, chartPointsFor(__solRow, __candles48, '7d').points).length") === 1);
    runV('state.sample = true');
    check('token view S2: in the scripted sample, NO trades plot on the live chart (Audit50 S2)',
      runV("tradeMarkersFor(__solRow, chartPointsFor(__solRow, __candles48, '7d').points).length") === 0);
    // Audit50 re-check S-N1: the "sample's trades are not plotted"
    // note is scoped to tokens the sample actually traded — the
    // seed history traded solana and bitcoin, never dogecoin.
    check('token view S-N1: the sample chart note is scoped to tokens the sample traded (Audit50 re-check S-N1)',
      runV('sampleTradedCoin(__solRow)') === true &&
      runV("sampleTradedCoin({ id: 'dogecoin', symbol: 'doge', name: 'Dogecoin' })") === false);
    runV('state.sample = false');
    // Audit50 re-check S-N3: the closes note is neutral — closes
    // are the normal case, not a feed failure.
    check('token view S-N3: the closes source note is neutral, with no failure wording (Audit50 re-check S-N3)',
      runV("chartPointsFor(__solRow, null, '7d').source") === 'Hourly closes · CoinGecko');
    // Audit50 re-check S-N2: the series ends at the LIVE price, so
    // the chart's tag agrees with the header — the sparkline's own
    // last close (150) is stale next to the live 155.
    tV.sandbox.__liveRow = { ...solRow, current_price: 155 };
    check('token view S-N2: the closes series ends at the live price (Audit50 re-check S-N2)',
      runV("chartPointsFor(__liveRow, null, '7d').points.length") === 168 &&
      runV("chartPointsFor(__liveRow, null, '7d').points[167].value") === 155);
    check('token view S-N2: the last candle closes at the live price too (Audit50 re-check S-N2)',
      runV("chartPointsFor(__liveRow, __candles48, '7d').points[47].close") === 155 &&
      runV("chartPointsFor(__liveRow, __candles48, '7d').points[47].high") === 155);
    // The full panel: candles + pool facts from /api/candles, the
    // single-token risk answer (band, LP lock, insiders, holders).
    tV.setFetch(async (url) => {
      const u = String(url);
      if (u.includes('/api/candles')) return { ok: true, json: async () => ({ candles: candles48, pool: { reserveUsd: 5_000_000, volume24hUsd: 2_500_000, buys24h: 1840, sells24h: 1102, poolCreatedAt: '2024-02-03T04:05:06Z', poolName: 'SOL / USDC' }, source: 'GeckoTerminal hourly candles (CoinGecko onchain)' }) };
      if (u.includes('/api/risk')) return { ok: true, json: async () => ({ risks: { solana: { scoreNormalised: 20, band: 'Good', risks: [{ name: 'Low liquidity', level: 'warn', description: '' }], topRisk: 'Low liquidity', lpLockedPct: 62, mintAuthority: false, freezeAuthority: false, insiders: { networks: 1, wallets: 48, stillHeldPct: null, types: { transfer: 1 }, warningParts: ['1 insider network, 48 linked wallets — transfer networks detected on this token (RugCheck)'], badgeSuffix: null }, holders: { totalHolders: 2_131_289, top1Pct: 10.62, top10Pct: 40.34, insiderHolders: 0, creator: '9AhKqLR67hwapvG8SA2JFXaCshXc9nALJjpKaHZrsbkw', creatorTokenCount: null } } }, source: 'RugCheck' }) };
      if (u.includes('/api/markets')) return { ok: true, json: async () => ({ stubbed: false, source: 'CoinGecko API (test)', fetchedAt: new Date().toISOString(), markets: [solRow] }) };
      return { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: new Date().toISOString(), specials: [] }) };
    });
    await tick(10);
    await runV('loadMarkets()');
    await tick();
    check('token view: screener rows carry the token-view opener',
      gV('screener-body').innerHTML.includes('data-token="solana"'));
    await runV("openTokenModal('solana')");
    await tick(10);
    check('token view: the title and price line name the token',
      gV('token-title').textContent.includes('Solana (SOL)') && gV('token-price-line').textContent.includes('$150'));
    check('token view: pool facts from the candles answer land in the stats grid',
      gV('token-stats').innerHTML.includes('Pool buys / sells (24h)') && gV('token-stats').innerHTML.includes('1,840 / 1,102'));
    check('token view: the diligence panel shows the LP lock, the insider line and the holder facts',
      gV('token-diligence').innerHTML.includes('Liquidity locked:') && gV('token-diligence').innerHTML.includes('62%') &&
      gV('token-diligence').innerHTML.includes('transfer networks detected on this token') &&
      !gV('token-diligence').innerHTML.includes('% of supply') &&
      gV('token-diligence').innerHTML.includes('2,131,289 holders') && gV('token-diligence').innerHTML.includes('top 10 hold 40.3%'));
    check('token view: the insider wording never says "bundlers"',
      !gV('token-diligence').innerHTML.toLowerCase().includes('bundler'));
    // Final check N-F3: a real sub-1% LP lock (RENDER's 0.097%)
    // printed as "0%" under Math.round — a nonzero figure reading
    // as zero. The display now says "<1%"; the stored value and
    // the null/unmeasured behaviour are untouched.
    runV("riskById['solana'].lpLockedPct = 0.097");
    runV('renderTokenDiligence(__solRow)');
    check('token view N-F3: a sub-1% LP lock renders as <1%, never 0% (final check N-F3)',
      gV('token-diligence').innerHTML.includes('Liquidity locked: <strong><1%</strong>') &&
      !gV('token-diligence').innerHTML.includes('<strong>0%</strong>'));
    check('token view N-F3: the helper and the badge tooltip carry the same sub-1% form (final check N-F3)',
      runV("lpLockPctText(0.097)") === '<1' && runV("lpLockPctText(62)") === '62' &&
      runV("riskBadge(__solRow).includes('LP &lt;1% locked')") === true);
    runV("riskById['solana'].lpLockedPct = 62");
    runV('renderTokenDiligence(__solRow)');
    check('token view: without the chart library the panel says so and still stands (the live page ships it)',
      gV('token-chart-note').textContent.includes('chart library did not load'));
    // Audit50 re-check S-N1: in the sample, the alert box itself
    // says alerts never fire there — the judge sets one in this
    // box, so the honesty lives in this box. Same for the stars:
    // the screener carries the watchlist note while the sample is up.
    runV('state.sample = true');
    runV('renderTmAlerts(__solRow)');
    check('token view S-N1: the alert box says alerts fire on your own desk, not the sample (Audit50 re-check S-N1)',
      gV('tm-alerts').innerHTML.includes('alerts fire on your own desk, not the sample'));
    runV('renderScreener()');
    check('token view S-N1: the screener says watchlist stars live on your own desk while the sample is up (Audit50 re-check S-N1)',
      gV('watch-note').textContent.includes('watchlist stars live on your own desk') &&
      !gV('watch-note').classList.contains('hidden'));
    runV('state.sample = false');
    runV('renderTmAlerts(__solRow)');
    runV('renderScreener()');
    check('token view S-N1: both sample notes retire on the trader\'s own desk (Audit50 re-check S-N1)',
      !gV('tm-alerts').innerHTML.includes('not the sample') &&
      gV('watch-note').classList.contains('hidden'));
    const pageHtml2 = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    check('token view S-N7: the alert field carries the set-above-or-below helper (Audit50 re-check S-N7)',
      pageHtml2.includes('Set the level above or below the current price'));
    check('token view: the page loads the vendored Lightweight Charts build before app.js, and the file ships',
      pageHtml2.indexOf('lightweight-charts.standalone.production.js') !== -1 &&
      pageHtml2.indexOf('lightweight-charts.standalone.production.js') < pageHtml2.indexOf('src="app.js"') &&
      fs.existsSync(path.join(__dirname, '..', 'public', 'lightweight-charts.standalone.production.js')));
  }

  console.log(`\nAll ${passed} checks passed.`);
})().catch((err) => { console.error(err.message || err); process.exit(1); });
