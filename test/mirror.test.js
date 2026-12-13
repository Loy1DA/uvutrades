'use strict';
/**
 * Wallet Mirror server pipeline tests (TE-1 … TE-4, TE-10 parts).
 * Zero dependencies, no network: every CoinGecko response is a recorded
 * fixture or a mock. Run: npm run test:mirror
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const D = require('../mirror/decimal');
const { isSolanaAddress } = require('../mirror/address');
const { MirrorError, CODES, STATES } = require('../mirror/errors');
const { createWalletClient } = require('../mirror/client');
const { fetchWindow } = require('../mirror/fetchWindow');
const { normalise, liOf } = require('../mirror/normalise');
const { LOCKED } = require('../mirror/config');

let passed = 0;
const failures = [];
const outputs = []; // everything a caller could see — scanned for the key at the end
function check(name, cond) {
  if (!cond) { failures.push(name); console.log(`  FAIL — ${name}`); return; }
  passed += 1;
  console.log(`  ok — ${name}`);
}
const see = (x) => { outputs.push(typeof x === 'string' ? x : JSON.stringify(x)); return x; };

const FAKE_KEY = 'CG-TESTKEY-0123456789abcdefXYZ';
const W1 = 'Wa11etW1Wa11etW1Wa11etW1Wa11etW1Wa11etW1Wa1';
const FIX = path.join(__dirname, 'fixtures');
const GOLDEN = JSON.parse(fs.readFileSync(path.join(FIX, 'wallet-trades-w1-20rows.json'), 'utf8'));
const LIVE = JSON.parse(fs.readFileSync(path.join(FIX, 'wallet-trades-live-4wallets.json'), 'utf8'));

// ---- mock fetch -------------------------------------------------------
function mockFetch(handler) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init });
    const r = await handler(new URL(url), calls.length, init);
    if (r instanceof Error) throw r;
    return { ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => r.body };
  };
  fn.calls = calls;
  return fn;
}
const row = (i, ts = '2026-12-05T00:00:00Z') => ({
  id: `solana_1000${i}_tx${i}_${i % 50}_1796430000`,
  type: 'trade',
  attributes: {
    pool_address: 'P', pool_dex: 'd', block_number: 1000 + i, block_timestamp: ts, tx_hash: `tx${i}`,
    tx_from_address: W1, kind: 'buy', from_token_address: 'So11111111111111111111111111111111111111112',
    to_token_address: `M${i}`, from_token_amount: '1', to_token_amount: '10', price_from_in_usd: '100',
    price_to_in_usd: '10', price_from_in_currency_token: '1', price_to_in_currency_token: '0.1',
    volume_in_usd: '100', is_anomalous: false,
  },
});
function pagedServer(pages, { failAt, failStatus = 429 } = {}) {
  // pages: array of row arrays; cursor i+1 → page i+1
  return mockFetch((u, n) => {
    if (failAt && n === failAt) return { status: failStatus, body: {} };
    const c = u.searchParams.get('cursor');
    const i = c == null ? 0 : Number(c.split('~')[1]);
    const next = i + 1 < pages.length ? `cur~${i + 1}` : null;
    return { status: 200, body: { data: pages[i], meta: { next_cursor: next } } };
  });
}
const client = (fetchImpl, o = {}) => createWalletClient({ apiKey: FAKE_KEY, plan: 'pro', fetchImpl, ...o });

(async () => {
  console.log('\nTE-3 P3 decimal');
  const long = GOLDEN.data[0].attributes.volume_in_usd;
  check('decimal: a 70+ digit volume_in_usd round-trips with no digit lost', long.replace('.', '').length >= 70 && D.toString(D.parse(long)) === long);
  check('decimal: add/sub/mul exact', D.toString(D.add(D.parse('0.1'), D.parse('0.2'))) === '0.3'
    && D.toString(D.sub(D.parse('1'), D.parse('0.000000000000000000000000000001'))) === '0.999999999999999999999999999999'
    && D.toString(D.mul(D.parse('1.5'), D.parse('-2.25'))) === '-3.375');
  check('decimal: division rounds half away from zero at the given scale', D.toString(D.div(D.parse('2'), D.parse('3'), 4)) === '0.6667'
    && D.toString(D.div(D.parse('-1'), D.parse('8'), 2)) === '-0.13' && D.toString(D.div(D.parse('1'), D.parse('4'), 40)) === '0.25');
  let rejects = 0;
  for (const bad of ['1e5', '', ' 1', '1.', '.5', 'NaN', '0x10', null, 12]) { try { D.parse(bad); } catch (_) { rejects += 1; } }
  check('decimal: non-decimal strings (exponent, blank, number type) are refused, never coerced', rejects === 9);

  console.log('\nTE-10 address validation (before any URL)');
  check('address: a real Solana wallet passes', isSolanaAddress(W1));
  const badAddrs = ['', '../../key', `${W1.slice(0, 20)}/${W1.slice(21)}`, `${W1}?x=1`, `${W1.slice(0, 22)} ${W1.slice(23)}`,
    W1.slice(0, 31), `${W1}A`, '11111111111111111111111111111111111111111111', 'O0Il'.repeat(10)];
  check('address: /, ?, .., spaces, wrong length, wrong decoded size are all rejected', badAddrs.every((a) => !isSolanaAddress(a)));

  console.log('\nTE-1 wallet client');
  {
    const spy = mockFetch(() => ({ status: 200, body: { data: [], meta: { next_cursor: null } } }));
    const noKey = createWalletClient({ apiKey: '', plan: 'pro', fetchImpl: spy });
    let e1; try { await noKey.fetchTradesPage(W1); } catch (e) { e1 = see(e); }
    const demo = createWalletClient({ apiKey: FAKE_KEY, plan: 'demo', fetchImpl: spy });
    let e2; try { await demo.fetchTradesPage(W1); } catch (e) { e2 = see(e); }
    check('client: key missing ⇒ PLAN_UNAVAILABLE "Wallet Mirror unavailable" and no request', e1 && e1.code === 'PLAN_UNAVAILABLE' && e1.reason === 'Wallet Mirror unavailable' && spy.calls.length === 0);
    check('client: plan not pro ⇒ PLAN_UNAVAILABLE and the public host is never called', e2 && e2.code === 'PLAN_UNAVAILABLE' && spy.calls.length === 0);
  }
  {
    const spy = mockFetch(() => ({ status: 200, body: GOLDEN }));
    const r = see(await client(spy).fetchTradesPage(W1, { from: 1, to: 2 }));
    const { url, init } = spy.calls[0];
    check('client: pro host, wallet trades path, per_page=300', url.startsWith('https://pro-api.coingecko.com/api/v3/onchain/networks/solana/wallets/' + W1 + '/trades?') && new URL(url).searchParams.get('per_page') === '300');
    check('client: key only in the x-cg-pro-api-key header, never in the URL', init.headers['x-cg-pro-api-key'] === FAKE_KEY && !url.includes(FAKE_KEY));
    check('client: returns the rows and the cursor unchanged', r.rows.length === 20 && r.nextCursor === GOLDEN.meta.next_cursor);
    check('client: from and to are sent together', new URL(url).searchParams.get('from') === '1' && new URL(url).searchParams.get('to') === '2');
    let threw = false; try { await client(spy).fetchTradesPage(W1, { from: 1 }); } catch (_) { threw = true; }
    check('client: from without to is refused before any request', threw && spy.calls.length === 1);
  }
  {
    const spy = mockFetch(() => ({ status: 200, body: {} }));
    let e; try { await client(spy).fetchTradesPage('bad/../addr?x'); } catch (x) { e = see(x); }
    check('client: invalid address ⇒ INVALID_ADDRESS and no request is built', e && e.code === 'INVALID_ADDRESS' && spy.calls.length === 0);
  }
  for (const [status, code] of [[401, 'PLAN_UNAVAILABLE'], [403, 'PLAN_UNAVAILABLE'], [429, 'RATE_LIMITED'], [500, 'UPSTREAM_ERROR'], [503, 'UPSTREAM_ERROR']]) {
    let e; try { await client(mockFetch(() => ({ status, body: { error: `bad key ${FAKE_KEY}` } }))).fetchTradesPage(W1); } catch (x) { e = see(x); }
    check(`client: HTTP ${status} ⇒ ${code} with ${code === 'PLAN_UNAVAILABLE' ? '"Wallet Mirror unavailable" (§11.6)' : `"CoinGecko responded ${status}"`} and no body echo`, e && e.code === code && !e.reason.includes('bad key')
      && (code === 'PLAN_UNAVAILABLE' ? e.reason === 'Wallet Mirror unavailable' : e.reason.endsWith(`CoinGecko responded ${status}`)));
  }
  {
    let e; try { await client(mockFetch(() => new Error(`connect failed, header x-cg-pro-api-key: ${FAKE_KEY}`))).fetchTradesPage(W1); } catch (x) { e = see(x); }
    check('client: a network error never surfaces its raw message (could echo the key)', e && e.code === 'UPSTREAM_ERROR' && !e.reason.includes(FAKE_KEY) && /unreachable/.test(e.reason));
    const hang = (u, n, init) => new Promise((_, rej) => init.signal.addEventListener('abort', () => rej(new Error('aborted'))));
    let t; try { await client(mockFetch(hang), { timeoutMs: 20 }).fetchTradesPage(W1); } catch (x) { t = see(x); }
    check('client: a hung request times out with its own reason', t && t.code === 'UPSTREAM_ERROR' && /did not respond within/.test(t.reason));
    let j; try { await client(mockFetch(() => ({ status: 200, body: { nope: 1 } }))).fetchTradesPage(W1); } catch (x) { j = see(x); }
    check('client: a payload without data[]/meta is an UPSTREAM_ERROR, not rows', j && j.code === 'UPSTREAM_ERROR');
  }

  console.log('\nTE-2 paging, window, cap, failures');
  const NOW = Date.parse('2026-12-05T01:00:00Z');
  {
    const pages = [0, 1, 2, 3].map((p) => Array.from({ length: p < 3 ? 300 : 7 }, (_, i) => row(p * 300 + i)));
    const srv = pagedServer(pages);
    const progress = [];
    const r = see(await fetchWindow(client(srv), W1, { now: NOW, windowDays: 7, maxRows: 2000, onProgress: (x) => progress.push(x) }));
    check('fetch: K=4 mocked pages are all read and the counts match', r.state === 'READY' && r.pages === 4 && r.rowCount === 907 && srv.calls.length === 4);
    check('fetch: progress reports pages and rows so far', progress.length === 4 && progress[3].rows === 907 && progress[3].pages === 4);
    check('fetch (§11.5): READY has reasonCode null, no cap, range = oldest/newest block_timestamp', r.reasonCode === null && !r.cap && r.range.from === r.rows[906].attributes.block_timestamp && r.range.to === r.rows[0].attributes.block_timestamp);
    const q = new URL(srv.calls[0].url).searchParams;
    check('fetch: the requested window is sent as from/to together on every page (7 days here, ending at now)', srv.calls.every((c) => { const s = new URL(c.url).searchParams; return s.get('from') === q.get('from') && s.get('to') === q.get('to'); })
      && Number(q.get('to')) - Number(q.get('from')) === 7 * 86400 && Number(q.get('to')) === NOW / 1000);
    check('fetch: no rows invented (every row came from the mock)', r.rows.every((x, i) => x === pages[Math.floor(i / 300)][i % 300]));
  }
  {
    const srv = pagedServer([[row(1)]]);
    await fetchWindow(client(srv), W1, { now: NOW });
    check('C-2: the fetch asks for anomalous rows (include_anomalous=true)', new URL(srv.calls[0].url).searchParams.get('include_anomalous') === 'true');
    const pages = Array.from({ length: 8 }, (_, p) => Array.from({ length: 300 }, (_, i) => { const r = row(p * 300 + i); r.attributes.is_anomalous = i % 10 === 0; return r; }));
    const r = await fetchWindow(client(pagedServer(pages)), W1, { now: NOW, windowDays: 7, maxRows: 2000 });
    const anomalousKept = r.rows.filter((x) => x.attributes.is_anomalous).length;
    check('C-2: anomalous rows count toward the row cap (2000, pinned for this test)', r.state === 'PARTIAL' && r.rows.length === 2000 && anomalousKept === 200);
    const n = normalise(r.rows, { capBoundaryTx: r.boundaryTx });
    check('C-2: anomalous rows are then excluded and counted', n.skipped.anomalousRows === 200 && n.swaps.length === 1800 - n.skipped.capBoundaryTx);
    check('C-5: a capped fetch names the boundary tx (oldest kept row)', r.boundaryTx === r.rows[1999].attributes.tx_hash);
  }
  for (const cur of ['eyJidCI6IjIwMjYtMTItMDVUMDA6MjA6NDkuMDAwWiIsImxpIjozM30', 'a+b/c=d&e?f%20g#h~é']) {
    const seen = [];
    const srv = mockFetch((u, n) => { seen.push(u.searchParams.get('cursor')); return { status: 200, body: { data: [row(n)], meta: { next_cursor: n === 1 ? cur : null } } }; });
    await fetchWindow(client(srv), W1, { now: NOW });
    check(`fetch: cursor passed back byte-for-byte (${cur.length > 30 ? 'base64url' : 'symbols'})`, seen[1] === cur);
  }
  {
    const pages = Array.from({ length: 8 }, (_, p) => Array.from({ length: 300 }, (_, i) => row(p * 300 + i, new Date(NOW - (p * 300 + i) * 1000).toISOString().replace('.000', ''))));
    const srv = pagedServer(pages);
    const r = see(await fetchWindow(client(srv), W1, { now: NOW, windowDays: 7, maxRows: 2000 }));
    const oldest = r.rows[r.rows.length - 1].attributes.block_timestamp;
    check('fetch: cap ⇒ PARTIAL with exactly the newest 2000 rows (cap pinned for this test)', r.state === 'PARTIAL' && r.rows.length === 2000 && r.rows[0] === pages[0][0] && r.rows[1999] === pages[6][199]);
    check('fetch (§11.5/§11.9): CAP_REACHED, no server-built sentence; cap.from = range.from (oldest kept), cap.to = range.to', r.reasonCode === 'CAP_REACHED' && r.reason === undefined && r.cap.maxRows === 2000
      && r.cap.from === oldest && r.cap.from === r.range.from && r.cap.to === r.range.to && r.error === undefined);
    check('fetch: the walk stops at the cap (7 pages, not 8)', srv.calls.length === 7);
  }
  {
    const pages = [Array.from({ length: 300 }, (_, i) => row(i)), Array.from({ length: 300 }, (_, i) => row(300 + i))];
    const r = see(await fetchWindow(client(pagedServer(pages)), W1, { now: NOW, windowDays: 7, maxRows: 600 }));
    check('fetch: exactly at the cap with no next page is READY, not PARTIAL', r.state === 'READY' && r.rowCount === 600);
  }
  {
    // Default window (Eric, 2026-12-12): 30 days at the 300-row cap.
    // The window equals the API's max from/to span (TE-1 measurements),
    // so the default walk is a single chunk. This mock is window-aware:
    // it serves only the rows inside the requested [from, to].
    const DAY = 86400;
    const toS = NOW / 1000;
    const ages = [1, 15, 29, 30, 31, 45, 89]; // days old (minus up to 4 h) — 29/30 are the last ages inside the window; 31+ must be excluded
    const spread = [];
    ages.forEach((d, k) => { for (let j = 0; j < 5; j++) spread.push(row(5000 + k * 10 + j, new Date(NOW - d * DAY * 1000 + j * 3600000).toISOString().replace('.000', ''))); });
    const winSrv = mockFetch((u) => {
      const s = u.searchParams;
      const f = Number(s.get('from')); const t = Number(s.get('to'));
      const inWin = spread.filter((r) => { const ts = Date.parse(r.attributes.block_timestamp) / 1000; return ts >= f && ts <= t; });
      return { status: 200, body: { data: inWin, meta: { next_cursor: null } } };
    });
    const r = see(await fetchWindow(client(winSrv), W1, { now: NOW }));
    const spans = winSrv.calls.map((c) => { const s = new URL(c.url).searchParams; return [Number(s.get('from')), Number(s.get('to'))]; });
    check('fetch (30-day default): a wallet with swaps spread over 89 days is read only inside the window — days 1/15/29/30 in, day 31+ out, one chunk, READY', r.state === 'READY' && r.rowCount === 20 && winSrv.calls.length === 1
      && new Set(r.rows.map((x) => x.id)).size === 20
      && r.rows.every((x) => { const ts = Date.parse(x.attributes.block_timestamp) / 1000; return ts >= toS - 30 * DAY && ts <= toS; }));
    check('fetch (30-day default): the single request span is exactly the 30 days ending at now (the API max, never wider)', spans.length === 1 && spans.every(([f, t]) => t - f <= 30 * DAY && f < t)
      && spans[0][1] === toS && spans[spans.length - 1][0] === toS - LOCKED.MIRROR_WINDOW_DAYS * DAY
      && Date.parse(r.window.to) - Date.parse(r.window.from) === LOCKED.MIRROR_WINDOW_DAYS * 86400000);
    // Chunk-seam dedupe still exercised on an explicit wider window
    // (60 days = two API-legal chunks sharing the 30-day seam second).
    const seamRow = row(6001, new Date(NOW - 30 * DAY * 1000).toISOString().replace('.000', ''));
    const seamSrv = mockFetch((u) => {
      const s = u.searchParams;
      const f = Number(s.get('from')); const t = Number(s.get('to'));
      const all = [row(6002, new Date(NOW - 10 * DAY * 1000).toISOString().replace('.000', '')), seamRow, row(6003, new Date(NOW - 40 * DAY * 1000).toISOString().replace('.000', ''))];
      const inWin = all.filter((r) => { const ts = Date.parse(r.attributes.block_timestamp) / 1000; return ts >= f && ts <= t; });
      return { status: 200, body: { data: inWin, meta: { next_cursor: null } } };
    });
    const sr = see(await fetchWindow(client(seamSrv), W1, { now: NOW, windowDays: 60 }));
    check('fetch (chunk seam): a trade on a chunk seam is returned by both chunks but kept once', sr.state === 'READY' && sr.rowCount === 3 && seamSrv.calls.length === 2 && sr.rows.filter((x) => x.id === seamRow.id).length === 1);
    const bigPages = [0, 1, 2].map((p) => Array.from({ length: 300 }, (_, i) => row(7000 + p * 300 + i)));
    const bigSrv = pagedServer(bigPages);
    const br = see(await fetchWindow(client(bigSrv), W1, { now: NOW }));
    check('fetch (300 default cap): the pull stops at the 300 most recent swaps — PARTIAL/CAP_REACHED after one full page', br.state === 'PARTIAL' && br.reasonCode === 'CAP_REACHED' && br.rowCount === 300 && br.rows[0] === bigPages[0][0] && br.rows[299] === bigPages[0][299] && bigSrv.calls.length === 1);
    check('fetch (300 default cap): cap carries maxRows = the locked 300 and the kept range', br.cap.maxRows === 300 && br.cap.maxRows === LOCKED.MIRROR_MAX_ROWS && br.cap.from === br.range.from && br.cap.to === br.range.to);
  }
  for (const status of [429, 401, 503]) {
    const pages = [0, 1, 2, 3].map((p) => Array.from({ length: 300 }, (_, i) => row(p * 300 + i)));
    const r = see(await fetchWindow(client(pagedServer(pages, { failAt: 3, failStatus: status })), W1, { now: NOW, windowDays: 7, maxRows: 2000 }));
    check(`fetch: ${status} on page 3 ⇒ PARTIAL with pages 1–2 and the reason`, r.state === 'PARTIAL' && r.rowCount === 600 && r.reasonCode === 'PAGE_FAILED' && r.cap === undefined
      && r.error.code === (status === 429 ? 'RATE_LIMITED' : status === 401 ? 'PLAN_UNAVAILABLE' : 'UPSTREAM_ERROR') && (status === 401 || r.error.reason.endsWith(`CoinGecko responded ${status}`)) && r.range.to === r.rows[0].attributes.block_timestamp);
  }
  {
    const r = see(await fetchWindow(client(pagedServer([[row(1)]], { failAt: 1, failStatus: 500 })), W1, { now: NOW }));
    check('fetch: failure on page 1 ⇒ ERROR with the reason and no rows', r.state === 'ERROR' && r.rowCount === 0 && r.range === null && /CoinGecko responded 500/.test(r.error.reason));
    const e = see(await fetchWindow(client(pagedServer([[]])), W1, { now: NOW }));
    check('fetch: empty wallet ⇒ READY / WALLET_EMPTY "No trades in this window", range null (not an error)', e.state === 'READY' && e.reasonCode === 'WALLET_EMPTY' && e.reasonText === STATES.WALLET_EMPTY && e.range === null && e.error === undefined);
    const loop = mockFetch((u, n) => ({ status: 200, body: { data: [row(n)], meta: { next_cursor: 'same' } } }));
    const l = see(await fetchWindow(client(loop), W1, { now: NOW }));
    check('fetch: a repeating cursor stops the walk (PARTIAL, own reason), no endless loop', l.state === 'PARTIAL' && loop.calls.length === 2 && l.reasonCode === 'PAGE_FAILED' && /paging did not end/.test(l.error.reason));
    const nk = see(await fetchWindow(createWalletClient({ apiKey: '', plan: 'pro', fetchImpl: loop }), W1, { now: NOW }));
    check('fetch: key missing ⇒ ERROR "Wallet Mirror unavailable", no request', nk.state === 'ERROR' && nk.error.code === 'PLAN_UNAVAILABLE' && nk.error.reason === 'Wallet Mirror unavailable' && loop.calls.length === 2);
    const ctrl = new AbortController(); ctrl.abort();
    const c = see(await fetchWindow(client(loop), W1, { now: NOW, signal: ctrl.signal }));
    check('fetch: cancel before the first page ⇒ ABORTED (nothing returned), no request', c.state === 'ABORTED' && c.rows.length === 0 && c.range === null && loop.calls.length === 2);
    const ctrl2 = new AbortController();
    const slow = mockFetch((u, n) => { if (n === 2) ctrl2.abort(); return { status: 200, body: { data: [row(n)], meta: { next_cursor: 'c' + n } } }; });
    const c2 = await fetchWindow(client(slow), W1, { now: NOW, signal: ctrl2.signal });
    check('fetch: cancel mid-walk discards the rows read so far and sends no further request', c2.state === 'ABORTED' && c2.rows.length === 0 && c2.rowCount === 0 && slow.calls.length === 2);
  }

  console.log('\nTE-4 golden fixture (20-row sample, WQ-01 a1)');
  const g = see(normalise(GOLDEN.data));
  check('golden: 20 rows ⇒ 15 swaps', g.counts.rowsIn === 20 && g.swaps.length === 15);
  check('golden: 11 buys and 4 sells', g.counts.buys === 11 && g.counts.sells === 4);
  check('golden: 5 two-row transactions collapsed (10 rows)', g.counts.collapsedTx === 5 && g.counts.hopRows === 10);
  const expectHops = [['44tLsE', '2026-12-05T00:33:30Z', 'sell'], ['23WqSQ', '2026-12-05T00:33:17Z', 'buy'], ['fTNU7h', '2026-12-05T00:33:00Z', 'buy'], ['PTZsar', '2026-12-05T00:22:01Z', 'sell'], ['3iucKg', '2026-12-05T00:21:38Z', 'buy']];
  const hops = g.swaps.filter((s) => s.hop);
  check('golden: the 5 collapsed txs are exactly 44tLsE sell, 23WqSQ buy, fTNU7h buy, PTZsar sell, 3iucKg buy (with times)',
    hops.length === 5 && expectHops.every(([tx, ts, side]) => hops.some((s) => s.txHash.startsWith(tx) && s.side === side && s.ts === Date.parse(ts) && s.legs.length === 2)));
  const HOP_TOKENS = ['3ZLekZYq2qkZiSpnSvabjit34tUkjSwD1JFuW9as9wBG', GOLDEN.data.find((r) => r.attributes.from_token_address.startsWith('XsP7')).attributes.from_token_address];
  check('golden: hop tokens 3ZLe…9wBG and XsP7…xxyZ are never a traded mint', HOP_TOKENS[1].endsWith('xxyZ') && g.swaps.every((s) => !HOP_TOKENS.includes(s.mint)));
  const single = g.swaps.find((s) => s.txHash.startsWith('4pi9SH'));
  check('golden: the single-row swap paid in XsP7…xxyZ keeps it as the quote, A8Rm…pump as the trade', single && !single.hop && single.quoteMint === HOP_TOKENS[1] && single.mintShort === 'A8Rm…pump');
  check('golden: swaps are sorted oldest first', g.swaps.every((s, i) => i === 0 || g.swaps[i - 1].ts <= s.ts) && g.swaps[0].txHash.startsWith('4pi9SH') && g.swaps[14].txHash.startsWith('25wKY5'));
  const s59 = g.swaps.find((s) => s.txHash.startsWith('44tLsE'));
  const raw59 = GOLDEN.data.filter((r) => r.attributes.tx_hash === s59.txHash).sort((a, b) => liOf(a.id) - liOf(b.id));
  check('golden: legs ordered by li; collapsed sell = first leg from-token, USD = first leg volume_in_usd',
    s59.legs[0] === raw59[0].id && liOf(s59.legs[0]) === 20 && liOf(s59.legs[1]) === 25
    && s59.mint === raw59[0].attributes.from_token_address && s59.usd === raw59[0].attributes.volume_in_usd
    && s59.qty === raw59[0].attributes.from_token_amount && s59.quoteMint === 'So11111111111111111111111111111111111111112');
  const b4z = g.swaps.find((s) => s.txHash.startsWith('23WqSQ'));
  const raw4z = GOLDEN.data.filter((r) => r.attributes.tx_hash === b4z.txHash).sort((a, b) => liOf(a.id) - liOf(b.id));
  check('golden: collapsed buy = last leg to-token and amount, USD = first leg volume_in_usd',
    b4z.mint === raw4z[1].attributes.to_token_address && b4z.qty === raw4z[1].attributes.to_token_amount && b4z.usd === raw4z[0].attributes.volume_in_usd);
  check('golden: swap object has the §4.1 fields', g.swaps.every((s) => ['id', 'txHash', 'ts', 'side', 'mint', 'mintShort', 'qty', 'usd', 'priceUsd', 'quoteMint', 'legs', 'hop', 'dex', 'pool', 'anomalous'].every((k) => k in s) && Number.isInteger(s.ts) && typeof s.qty === 'string'));
  const rel = (c) => D.div(D.abs(D.sub(D.parse(c.derived), D.parse(c.row))), D.parse(c.row), 30);
  const tiny = D.parse('0.000000000001');
  check('golden: on every single-row swap usd ÷ qty equals the row price to 1e-12', g.priceCheck.filter((c) => !c.hop).every((c) => D.cmp(rel(c), tiny) <= 0));
  const mism = g.priceCheck.filter((c) => c.hop && D.cmp(rel(c), tiny) > 0).map((c) => c.id.slice(0, 6)).sort();
  check('golden: listed mismatches = the 3 collapsed buys (first-leg USD vs last-leg qty, WQ-01 a1)', JSON.stringify(mism) === JSON.stringify(['23WqSQ', '3iucKg', 'fTNU7h']));
  check('golden: nothing skipped in the sample', Object.values(g.skipped).every((v) => v === 0));

  console.log('\nTE-3 normalise rules');
  {
    const dup = normalise([...GOLDEN.data, GOLDEN.data[3], GOLDEN.data[10]]);
    check('normalise: repeated row ids are dropped and counted', dup.skipped.duplicateRows === 2 && dup.swaps.length === 15);
    const an = JSON.parse(JSON.stringify(GOLDEN.data)); an[0].attributes.is_anomalous = true;
    const a = normalise(an);
    check('normalise: is_anomalous rows excluded and counted (WQ-18 default-off)', a.skipped.anomalousRows === 1 && a.swaps.length === 14);
    const cash = row(1); cash.attributes.to_token_address = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
    const c = normalise([cash, row(2)]);
    check('normalise: SOL ↔ USDC swap skipped and counted (WQ-16 default-off)', c.skipped.cashLikeSwaps === 1 && c.swaps.length === 1);
    // C-1 (Eric 11:41 PM): a multi-hop swap's side comes from its cash-like END.
    const WSOL = 'So11111111111111111111111111111111111111112';
    const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
    const USDT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';
    const hopTx = (tx, path, kinds) => path.slice(0, -1).map((from, i) => {
      const r = row(i); const a = r.attributes;
      r.id = `solana_9_${tx}_${20 + i}_1`; a.tx_hash = tx; a.block_number = 9; a.kind = kinds[i];
      a.from_token_address = from; a.to_token_address = path[i + 1]; a.volume_in_usd = String(100 - i);
      return r;
    });
    const spend = normalise(hopTx('txS', [WSOL, 'HOPmint', 'TOKmint'], ['sell', 'buy']));
    check('C-1: hop that SPENDS cash-like is a buy, whatever the legs\' kind says (mixed kinds)', spend.swaps.length === 1 && spend.swaps[0].side === 'buy' && spend.swaps[0].mint === 'TOKmint' && spend.swaps[0].quoteMint === WSOL);
    const recv = normalise(hopTx('txR', ['TOKmint', 'HOPmint', USDC], ['buy', 'buy']));
    check('C-1: hop that RECEIVES cash-like is a sell (traded mint = first leg from-token)', recv.swaps.length === 1 && recv.swaps[0].side === 'sell' && recv.swaps[0].mint === 'TOKmint' && recv.swaps[0].quoteMint === USDC);
    const neither = normalise(hopTx('txN', ['TOKmint', 'HOPmint', 'pumpCmXqMfrsAkQ5r49WcJnRayYRqmXz6ae8H7H9Dfn'], ['sell', 'sell']));
    check('C-1: hop with neither end cash-like is skipped and counted (mixedKindTx)', neither.swaps.length === 0 && neither.skipped.mixedKindTx === 1);
    const both = normalise(hopTx('txB', [WSOL, 'HOPmint', USDT], ['buy', 'sell']));
    check('C-1: hop with both ends cash-like takes the cash-like skip', both.swaps.length === 0 && both.skipped.cashLikeSwaps === 1 && both.skipped.mixedKindTx === 0);
    check('C-3: cash-like list is exactly WSOL, USDC (Circle), USDT (Tether)', JSON.stringify(require('../mirror/config').OPEN.MIRROR_CASHLIKE_MINTS) === JSON.stringify([WSOL, USDC, USDT]));
    const usdt = row(3); usdt.attributes.to_token_address = USDT;
    check('C-3: USDT counts as cash-like (SOL ↔ USDT single-row swap skipped)', normalise([usdt]).skipped.cashLikeSwaps === 1);
    // C-6 (Designer): dex/pool from the first leg; every leg id kept in legs[].
    const three = hopTx('tx3', [WSOL, 'HOPa', 'HOPb', 'TOKmint'], ['buy', 'sell', 'buy']);
    three[0].attributes.pool_dex = 'first-dex'; three[0].attributes.pool_address = 'firstPool';
    const t3 = normalise(three.slice().reverse()).swaps[0];
    check('C-6: 3-leg hop keeps ALL leg ids in legs[] (li order), dex/pool from the first leg', t3 && JSON.stringify(t3.legs) === JSON.stringify(three.map((r) => r.id)) && t3.dex === 'first-dex' && t3.pool === 'firstPool' && t3.usd === '100');
    // C-5 (Designer): a tx at the cap boundary is never collapsed from partial legs.
    const g59 = GOLDEN.data.filter((r) => r.attributes.tx_hash.startsWith('44tLsE'));
    const cut = normalise([g59[0]], { capBoundaryTx: g59[0].attributes.tx_hash });
    check('C-5: cap-boundary tx with a missing leg is skipped and counted (capBoundaryTx), never collapsed', cut.swaps.length === 0 && cut.skipped.capBoundaryTx === 1);
    const uncut = normalise([g59[0]]);
    check('C-5: (control) the same lone leg without the boundary mark would have become a phantom swap', uncut.swaps.length === 1 && uncut.swaps[0].mint.startsWith('3ZLe'));
    const br = JSON.parse(JSON.stringify(GOLDEN.data.filter((r) => r.attributes.tx_hash.startsWith('44tLsE'))));
    br.forEach((r) => { if (r.attributes.from_token_address.startsWith('3ZLe')) r.attributes.from_token_address = 'Elsewhere1111111111111111111111111'; });
    const b = normalise(br);
    check('normalise: multi-row tx whose legs do not chain is not guessed (skipped, counted)', b.skipped.brokenChainTx === 1 && b.swaps.length === 0);
    let bad = 0;
    for (const mut of [(r) => { r.attributes.kind = 'swap'; }, (r) => { r.attributes.block_timestamp = '2026-12-05 00:00'; }, (r) => { r.id = 'solana_x'; }, (r) => { r.attributes.volume_in_usd = '1e3'; }]) {
      const r = JSON.parse(JSON.stringify(GOLDEN.data[0])); mut(r);
      try { normalise([r]); } catch (_) { bad += 1; }
    }
    check('normalise: unknown kind, bad timestamp, id without li, non-decimal number all refuse loudly', bad === 4);
    const tie = [row(5, '2026-12-05T00:00:01Z'), row(6, '2026-12-05T00:00:01Z')];
    tie[0].attributes.block_number = 7; tie[1].attributes.block_number = 7;
    tie[0].id = 'solana_7_tx5_9_1'; tie[1].id = 'solana_7_tx6_9_1';
    const t = normalise(tie);
    check('normalise: exact (ts, block, li) ties keep arrival order — no added tie-break (WQ-17)', t.swaps[0].txHash === 'tx5' && normalise([tie[1], tie[0]]).swaps[0].txHash === 'tx6');
  }

  console.log('\nTE-3 kind ⇒ traded side on recorded live wallets');
  for (const [k, rows] of Object.entries(LIVE.wallets)) {
    const pool = new Map(); let viol = 0;
    for (const r of rows) {
      const a = r.attributes; const m = a.kind === 'buy' ? a.to_token_address : a.from_token_address;
      if (pool.has(a.pool_address) && pool.get(a.pool_address) !== m) viol += 1;
      pool.set(a.pool_address, m);
    }
    const n = normalise(rows);
    check(`live ${k}: ${rows.length} rows, ${pool.size} pools — kind names one fixed traded mint per pool; normalise runs`, viol === 0 && n.counts.rowsIn === rows.length);
  }
  check('live: ≥ 3 additional wallets beyond the sample wallet', Object.keys(LIVE.wallets).filter((k) => k !== 'w1').length >= 3);

  console.log('\nTE-10 key scan');
  const blob = outputs.join('\n');
  check(`key scan: no output, error or result above contains the key (${outputs.length} outputs scanned)`, outputs.length >= 20 && !blob.includes(FAKE_KEY));
  const real = process.env.COINGECKO_API_KEY;
  // Always counted (Audit45 T1): this check used to run only when the
  // key was set in the environment, so the suite printed 86 locally
  // and 87 anywhere the key existed — the published total depended on
  // who ran it. The check now always runs; with no key configured it
  // is vacuously true, and the count is the same everywhere.
  check('key scan: the real key from env appears in no output either', !real || !blob.includes(real));
  const srcDirs = ['mirror', 'test', 'scripts', 'wallet-mirror'].map((d) => path.join(__dirname, '..', d));
  let leaked = false;
  const walk = (d) => { if (!fs.existsSync(d)) return; for (const f of fs.readdirSync(d)) { const p = path.join(d, f); if (fs.statSync(p).isDirectory()) walk(p); else if (real && fs.readFileSync(p, 'utf8').includes(real)) leaked = true; } };
  srcDirs.forEach(walk);
  check('key scan: no Mirror source, fixture, script or measurement file contains the real key', !leaked);

  if (failures.length) { console.log(`\n${failures.length} Mirror check(s) FAILED`); process.exit(1); }
  console.log(`\nAll ${passed} Mirror checks passed.`);
})().catch((e) => { console.error(e.message); process.exit(1); });
