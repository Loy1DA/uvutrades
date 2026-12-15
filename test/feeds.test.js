'use strict';
/**
 * Free-feed failover layer — fixture-driven checks (no network).
 *
 * CoinGecko stays primary everywhere; this suite proves the fallbacks:
 *   feeds.js            DexScreener/Jupiter/DeFiLlama mapping, the
 *                       fallback markets payload, liquidity supplement,
 *                       search fallback, Solana RPC endpoint order.
 *   mirror/heliusClient Helius parsed history → CoinGecko-shaped rows,
 *                       priced honestly or omitted, memoised per wallet.
 *   mirror/service      the failover rule: only a CoinGecko walk that
 *                       read NOTHING (ERROR) retries on Helius; PARTIAL
 *                       is never re-walked; meta.source names the feed.
 *
 * Run:  npm run test:feeds
 */

const feeds = require('../feeds');
const { createHeliusClient, decStr } = require('../mirror/heliusClient');
const { fetchWindow } = require('../mirror/fetchWindow');
const { createMirrorService } = require('../mirror/service');
const { MirrorError } = require('../mirror/errors');
const { normalise, liOf } = require('../mirror/normalise');
const { RULED } = require('../mirror/config');

let passed = 0;
function check(name, cond) {
  if (!cond) throw new Error(`FAIL: ${name}`);
  passed += 1;
  console.log(`  ok — ${name}`);
}
const okJson = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
/** Route a fake fetch by URL substring; a handler may throw or return a response. */
const router = (routes) => async (url, opts) => {
  const u = String(url);
  for (const [needle, handler] of routes) {
    if (u.includes(needle)) return typeof handler === 'function' ? handler(u, opts) : handler;
  }
  throw new Error(`no fixture route for ${u}`);
};

const SOL = 'So11111111111111111111111111111111111111112';
const BONK = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
const WIF = 'EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm';
const JUP = 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const WALLET = '11111111111111111111111111111111';

// /tokens/v1 answers a BARE ARRAY of pairs (verified live 2026-12-12).
const DEX_PAIRS = [
  { baseToken: { address: SOL }, priceUsd: '150.50', priceChange: { h24: 2.5 }, volume: { h24: 1_000_000 }, marketCap: 90_000_000_000, liquidity: { usd: 500_000_000 } },
  { baseToken: { address: SOL }, priceUsd: '149.00', priceChange: { h24: 2.4 }, volume: { h24: 500 }, marketCap: 89_000_000_000, liquidity: { usd: 100 } }, // shallow pair must lose
  { baseToken: { address: BONK }, priceUsd: '0.00002', priceChange: { h24: -3.2 }, volume: { h24: 5_000_000 }, marketCap: 1_300_000_000, liquidity: { usd: 800_000 } },
  { baseToken: { address: 'SomeOtherMint1111111111111111111111111111' }, priceUsd: '1', liquidity: { usd: 1 } }, // not requested
];
const dexRoute = ['api.dexscreener.com', okJson(DEX_PAIRS)];
const jupRoute = ['api.jup.ag', okJson({ [WIF]: { usdPrice: 0.55 } })];
const llamaChart = (mint, prices) => [`coins.llama.fi/chart/solana:${mint}`, okJson({ coins: { [`solana:${mint}`]: { prices } } })];
const DAY = 86_400;
const chartPrices = (start, step) => Array.from({ length: 7 }, (_, i) => ({ timestamp: 1_700_000_000 + i * DAY, price: start + i * step }));

(async () => {
  console.log('Free-feed failover layer');

  // ---------- feeds.js: DexScreener mapping ----------
  {
    const dex = await feeds.dexScreenerTokens([SOL, BONK], { fetchImpl: router([dexRoute]) });
    const sol = dex.get(SOL);
    check('dexscreener: deepest-liquidity pair is the price of record', sol.priceUsd === 150.5 && sol.liquidityUsd === 500_000_000);
    check('dexscreener: 24h change, volume and market cap map through', sol.change24h === 2.5 && sol.volume24h === 1_000_000 && sol.marketCap === 90_000_000_000);
    check('dexscreener: a second token maps independently', dex.get(BONK).priceUsd === 0.00002 && dex.get(BONK).change24h === -3.2);
    check('dexscreener: pairs for unrequested mints are ignored', dex.size === 2);
    const wrapped = await feeds.dexScreenerTokens([SOL], { fetchImpl: router([['api.dexscreener.com', okJson({ pairs: DEX_PAIRS })]]) });
    check('dexscreener: the { pairs } envelope shape is accepted too', wrapped.get(SOL).priceUsd === 150.5);
  }

  // ---------- feeds.js: Jupiter mapping ----------
  {
    const jup = await feeds.jupiterPrices([WIF, BONK], { fetchImpl: router([jupRoute]) });
    check('jupiter: usdPrice maps by mint', jup.get(WIF) === 0.55);
    check('jupiter: a mint it cannot price is absent, not zero', !jup.has(BONK));
  }

  // ---------- feeds.js: DeFiLlama chart + coin ----------
  {
    const fetchImpl = router([
      llamaChart(SOL, [{ timestamp: 3, price: 30 }, { timestamp: 1, price: 10 }, { timestamp: 2, price: 20 }]),
      ['coins.llama.fi/prices/current/coingecko:bitcoin', okJson({ coins: { 'coingecko:bitcoin': { price: 97_000 } } })],
      ['coins.llama.fi/percentage/coingecko:bitcoin', okJson({ coins: { 'coingecko:bitcoin': 1.25 } })],
    ]);
    const chart = await feeds.llamaChartPrices(SOL, { fetchImpl });
    check('defillama: chart series comes back ascending by time', JSON.stringify(chart.map((p) => p.price)) === '[10,20,30]');
    const btc = await feeds.llamaCoin('bitcoin', { fetchImpl });
    check('defillama: current price + 24h % for a coingecko id', btc.price === 97_000 && btc.change24h === 1.25);
    check('defillama: the BTC benchmark reads the same source', (await feeds.llamaBtcBenchmark({ fetchImpl })) === 1.25);
    check('defillama: benchmark failure is null, never a fabricated number', (await feeds.llamaBtcBenchmark({ fetchImpl: async () => { throw new Error('down'); } })) === null);
  }

  // ---------- feeds.js: the fallback markets payload ----------
  {
    const fetchImpl = router([
      dexRoute, jupRoute,
      llamaChart(SOL, chartPrices(140, 2)),
      llamaChart(BONK, chartPrices(0.00001, 0.000001)),
      ['coins.llama.fi/chart/', () => { throw new Error('no chart'); }],
      ['coins.llama.fi/prices/current/coingecko:bitcoin', okJson({ coins: { 'coingecko:bitcoin': { price: 97_000 } } })],
      ['coins.llama.fi/percentage/coingecko:bitcoin', okJson({ coins: { 'coingecko:bitcoin': 1.25 } })],
    ]);
    const rows = await feeds.buildFallbackMarkets({ fetchImpl });
    const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
    check('fallback markets: priced rows come back in CoinGecko shape', rows.length === 3 && byId.solana.current_price === 150.5 && byId.solana.symbol === 'sol');
    check('fallback markets: DexScreener liquidity rides the row', byId.solana.liquidity_usd === 500_000_000 && byId.bonk.liquidity_usd === 800_000);
    check('fallback markets: DeFiLlama daily closes become the sparkline, labelled daily resolution',
      byId.solana.sparkline_in_7d.price.length === 7 && byId.solana.range_resolution === 'daily');
    check('fallback markets: Jupiter prices the token DexScreener missed', byId.dogwifcoin.current_price === 0.55 && byId.dogwifcoin.sparkline_in_7d === null);
    check('fallback markets: ranks are assigned within the fallback set by market cap', byId.solana.market_cap_rank === 1 && byId.bonk.market_cap_rank === 2 && byId.dogwifcoin.market_cap_rank === 3);
    const btcOnly = await feeds.buildFallbackMarkets({ ids: ['bitcoin'], fetchImpl });
    check('fallback markets: a by-id BTC lookup prices via DeFiLlama (price + change, no invented cap)',
      btcOnly.length === 1 && btcOnly[0].current_price === 97_000 && btcOnly[0].price_change_percentage_24h === 1.25 && btcOnly[0].market_cap === null);
    let threw = false;
    try { await feeds.buildFallbackMarkets({ fetchImpl: async () => { throw new Error('all down'); } }); } catch { threw = true; }
    check('fallback markets: when every free source fails it throws — the caller serves the honest stub, not a fabricated list', threw);
  }

  // ---------- feeds.js: liquidity supplement + search fallback ----------
  {
    const rows = [{ id: 'solana', current_price: 1 }, { id: 'not-in-the-map', current_price: 2 }];
    await feeds.attachLiquidity(rows, { fetchImpl: router([dexRoute]) });
    check('liquidity supplement: mapped CoinGecko rows gain pair liquidity', rows[0].liquidity_usd === 500_000_000);
    check('liquidity supplement: unmapped rows are left untouched (no invented liquidity)', !('liquidity_usd' in rows[1]));
    check('search fallback: the tracked set answers by symbol and name',
      feeds.searchFallback('bonk')[0].id === 'bonk' && feeds.searchFallback('solana')[0].id === 'solana');
    check('search fallback: unknown or too-short queries answer empty', feeds.searchFallback('zzz').length === 0 && feeds.searchFallback('x').length === 0);
  }

  // ---------- feeds.js: Solana RPC endpoint order ----------
  {
    const rpc = (result) => okJson({ jsonrpc: '2.0', id: 1, result });
    const fetchImpl = async (url, opts) => {
      const u = String(url);
      if (u.includes('bad.example')) return { ok: false, status: 500, json: async () => ({}) };
      const { method } = JSON.parse(opts.body);
      if (method === 'getSlot') return rpc(123_456);
      if (method === 'getEpochInfo') return rpc({ epoch: 800 });
      return rpc([{ numTransactions: 180_000, samplePeriodSecs: 60 }]);
    };
    const s = await feeds.fetchSolanaStatus([
      { url: 'https://bad.example', label: 'Solana RPC (public mainnet)' },
      { url: 'https://good.example', label: 'Solana RPC (Helius)' },
    ], { fetchImpl });
    check('solana status: a dead primary endpoint falls through to the next, named in source',
      s.slot === 123_456 && s.epoch === 800 && s.tps === 3000 && s.source === 'Solana RPC (Helius)');
    let threw = false;
    try { await feeds.fetchSolanaStatus([{ url: 'https://bad.example', label: 'x' }], { fetchImpl }); } catch { threw = true; }
    check('solana status: when every endpoint fails it throws (the route keeps its honest 502)', threw);
  }

  // ---------- decStr ----------
  check('decStr: plain decimal strings only (the Mirror parser rejects exponents)',
    decStr(0.000000001) === '0.000000001' && decStr(1e-7) === '0.0000001' && decStr(123.456) === '123.456' &&
    decStr(0) === '0' && decStr(0.30000000000000004) === '0.3' && decStr(2_500_000) === '2500000');

  // ---------- mirror/heliusClient: conversion ----------
  const T0 = Math.floor(Date.parse('2026-12-10T12:00:00Z') / 1000);
  const tx = (signature, ts, extra) => ({ signature, timestamp: ts, slot: 999, type: 'SWAP', source: 'JUPITER', ...extra });
  const BONK_PRICE = 0.01, JUP_PRICE = 2;
  const heliusTxs = [
    tx('sigBuy', T0 - 100, { tokenTransfers: [
      { fromUserAccount: WALLET, mint: USDC, tokenAmount: 100 },
      { toUserAccount: WALLET, mint: BONK, tokenAmount: 10 },
    ] }),
    tx('sigSell', T0 - 200, { tokenTransfers: [
      { fromUserAccount: WALLET, mint: BONK, tokenAmount: 5 },
      { toUserAccount: WALLET, mint: USDC, tokenAmount: 60 },
    ] }),
    tx('sigTokenToken', T0 - 300, { tokenTransfers: [
      { fromUserAccount: WALLET, mint: WIF, tokenAmount: 2 },
      { toUserAccount: WALLET, mint: BONK, tokenAmount: 5000 },
    ] }),
    tx('sigSolSpend', T0 - 400, {
      nativeTransfers: [{ fromUserAccount: WALLET, amount: 1_000_000_000 }],
      tokenTransfers: [{ toUserAccount: WALLET, mint: JUP, tokenAmount: 20 }],
    }),
    tx('sigComplex', T0 - 500, { tokenTransfers: [
      { fromUserAccount: WALLET, mint: BONK, tokenAmount: 1 },
      { fromUserAccount: WALLET, mint: JUP, tokenAmount: 1 },
      { toUserAccount: WALLET, mint: USDC, tokenAmount: 10 },
    ] }),
    tx('sigUnpriced', T0 - 600, { tokenTransfers: [
      { fromUserAccount: WALLET, mint: 'UnknownMint11111111111111111111111111111', tokenAmount: 3 },
      { toUserAccount: WALLET, mint: 'OtherUnknown1111111111111111111111111111', tokenAmount: 7 },
    ] }),
  ];
  let heliusCalls = 0;
  const heliusFetch = router([
    ['helius.test', () => { heliusCalls += 1; return okJson(heliusTxs); }],
    [`coins.llama.fi/prices/historical`, (u) => {
      if (u.includes(BONK)) return okJson({ coins: { [`solana:${BONK}`]: { price: BONK_PRICE } } });
      if (u.includes(JUP)) return okJson({ coins: { [`solana:${JUP}`]: { price: JUP_PRICE } } });
      if (u.includes(SOL)) return okJson({ coins: { [`solana:${SOL}`]: { price: 150 } } });
      return okJson({ coins: {} });
    }],
  ]);
  {
    const client = createHeliusClient({ apiKey: 'test-key', fetchImpl: heliusFetch, base: 'https://helius.test', llamaBase: 'https://coins.llama.fi' });
    check('helius client: keyed → available', client.available === true);
    const page = await client.fetchTradesPage(WALLET, { from: T0 - 90 * DAY, to: T0 });
    check('helius client: clean swaps convert, complex and unpriced are omitted (never guessed)',
      page.rows.length === 4 && client._stats.complex === 1 && client._stats.unpriced === 1);
    const buy = page.rows.find((r) => r.attributes.tx_hash === 'sigBuy');
    check('helius client: a USDC-funded buy prices exactly off the cash leg',
      buy.attributes.kind === 'buy' && buy.attributes.from_token_amount === '100' && buy.attributes.to_token_amount === '10' &&
      buy.attributes.volume_in_usd === '100' && buy.attributes.price_to_in_usd === '10');
    check('helius client: rows carry the CoinGecko shape (li-bearing id, second-precision ISO time)',
      liOf(buy.id) === 0 && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(buy.attributes.block_timestamp));
    const tt = page.rows.find((r) => r.attributes.tx_hash === 'sigTokenToken');
    check('helius client: a token↔token swap prices from DeFiLlama history', tt.attributes.volume_in_usd === '50' && tt.attributes.kind === 'buy');
    const solSpend = page.rows.find((r) => r.attributes.tx_hash === 'sigSolSpend');
    check('helius client: a native-SOL spend reads as WSOL out, priced off the received token',
      solSpend.attributes.from_token_address === SOL && solSpend.attributes.from_token_amount === '1' && solSpend.attributes.volume_in_usd === '40');
    const norm = normalise(page.rows);
    check('helius client: converted rows run through the unchanged normaliser',
      norm.counts.swaps === 4 && norm.counts.buys === 3 && norm.counts.sells === 1);
    const callsBefore = heliusCalls;
    const slice = await client.fetchTradesPage(WALLET, { from: T0 - 250, to: T0 - 50 });
    check('helius client: the memo serves later chunk calls without re-reading history',
      heliusCalls === callsBefore && slice.rows.length === 2);
    const noKey = createHeliusClient({ apiKey: '', fetchImpl: heliusFetch });
    let e; try { await noKey.fetchTradesPage(WALLET, { from: 1, to: 2 }); } catch (err) { e = err; }
    check('helius client: no key → unavailable and PLAN_UNAVAILABLE (the fallback stays silently off)',
      noKey.available === false && e instanceof MirrorError && e.code === 'PLAN_UNAVAILABLE');
  }

  // ---------- mirror/heliusClient: MAX_SCAN is per-walk, exhaustion is honest ----------
  // Regression for the audit blocker: the scan counter used to live on the
  // client instance (created once at startup) and never reset, so after
  // 2,000 txs scanned across ALL wallets, every later walk truncated to a
  // single page yet reported READY. The mock below serves paged Helius
  // history (100/page, `before` cursor) generated per address.
  const WALLET2 = BONK; // any valid 32-byte base58 address serves as wallet #2
  const makeScanFetch = (sizes, cleanEvery = 1) => {
    const calls = new Map(); // address → Helius history pages served
    const fetchImpl = async (url) => {
      const u = new URL(String(url));
      if (u.hostname === 'coins.llama.fi') return okJson({ coins: {} });
      const address = u.pathname.split('/')[3];
      calls.set(address, (calls.get(address) || 0) + 1);
      const before = u.searchParams.get('before');
      const start = before ? Number(before.split('-').pop()) + 1 : 0;
      const total = sizes[address] || 0;
      const page = [];
      for (let i = start; i < Math.min(start + 100, total); i++) {
        const clean = i % cleanEvery === 0;
        page.push(tx(`${address.slice(0, 4)}-${i}`, T0 - i * 60, { tokenTransfers: clean ? [
          { fromUserAccount: address, mint: USDC, tokenAmount: 10 },
          { toUserAccount: address, mint: BONK, tokenAmount: 5 },
        ] : [ // complex (multi-mint out): scanned and counted, never converted to a row
          { fromUserAccount: address, mint: BONK, tokenAmount: 1 },
          { fromUserAccount: address, mint: JUP, tokenAmount: 1 },
          { toUserAccount: address, mint: USDC, tokenAmount: 10 },
        ] }));
      }
      return okJson(page);
    };
    return { fetchImpl, calls };
  };
  const collectAll = async (client, address) => {
    let cursor = null; let total = 0; let first; let last;
    do {
      const p = await client.fetchTradesPage(address, { from: T0 - 90 * DAY, to: T0, cursor });
      if (!first) first = p;
      last = p; total += p.rows.length; cursor = p.nextCursor;
    } while (cursor != null);
    return { total, first, last };
  };
  {
    // Test A: two sequential walks through the SAME client instance. The
    // first walk burns its whole 2,000-tx budget (2,500 waiting); the
    // second wallet's walk must still get a full budget of its own.
    const { fetchImpl, calls } = makeScanFetch({ [WALLET]: 2500, [WALLET2]: 1500 });
    const client = createHeliusClient({ apiKey: 'test-key', fetchImpl, base: 'https://helius.test', llamaBase: 'https://coins.llama.fi' });
    const w1 = await collectAll(client, WALLET);
    check('helius scan budget (Test A): the first walk stops at its own 2000-tx budget (20 pages, 2000 rows kept)',
      w1.total === 2000 && calls.get(WALLET) === 20);
    check('helius scan budget (Test A): the budget-stopped first walk flags scanCapped, not full coverage',
      w1.first.scanCapped === true && w1.last.scanCapped === true);
    const w2 = await collectAll(client, WALLET2);
    check('helius scan budget (Test A): a second wallet through the same client still walks fully — all 1500 rows, not one truncated page',
      w2.total === 1500 && calls.get(WALLET2) === 16); // 15 full pages + the empty page that proves natural end of history
    check('helius scan budget (Test A): the fully-walked second wallet is NOT flagged capped',
      w2.last.scanCapped === false);
  }
  {
    // Test B: one walk that hits the 2,000 budget mid-way. Only every 20th
    // tx converts, so the walk keeps 100 rows — far under fetchWindow's
    // 300-row cap; any CAP_REACHED here can only come from the scan budget.
    const { fetchImpl } = makeScanFetch({ [WALLET]: 2500 }, 20);
    const client = createHeliusClient({ apiKey: 'test-key', fetchImpl, base: 'https://helius.test', llamaBase: 'https://coins.llama.fi' });
    const f = await fetchWindow(client, WALLET, { now: T0 * 1000 });
    check('helius scan budget (Test B): a walk stopped by the scan budget reports PARTIAL / CAP_REACHED, never READY-complete',
      f.state === 'PARTIAL' && f.reasonCode === 'CAP_REACHED');
    check('helius scan budget (Test B): the cap is the scan budget, not the row cap — only the 100 converted rows are kept',
      f.rowCount === 100 && f.cap && f.cap.maxRows === 300);
  }

  // ---------- mirror/service: the failover rule ----------
  const iso = (sec) => new Date(sec * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const cgRow = (id, txHash, tsSec, kind, fromMint, toMint, fromAmt, toAmt, usd) => ({
    id,
    attributes: {
      kind, block_timestamp: iso(tsSec), block_number: 1000, tx_hash: txHash,
      from_token_address: fromMint, to_token_address: toMint,
      from_token_amount: fromAmt, to_token_amount: toAmt,
      price_from_in_usd: String(usd / Number(fromAmt)), price_to_in_usd: String(usd / Number(toAmt)),
      volume_in_usd: String(usd), pool_dex: 'raydium', pool_address: '', is_anomalous: false,
    },
  });
  const NOW = Date.parse('2026-12-10T12:00:00.000Z');
  const T0S = Math.floor(NOW / 1000);
  const ROWS = [
    cgRow('solana_0_txBuy', 'txBuy', T0S - 1000, 'buy', USDC, BONK, '100', '10', 100),
    cgRow('solana_0_txSell', 'txSell', T0S - 500, 'sell', BONK, USDC, '5', '60', 60),
  ];
  const errClient = { available: true, fetchTradesPage: async () => { throw new MirrorError('UPSTREAM_ERROR', 'CoinGecko did not return wallet trades.'); } };
  const okClient = (rows, counter) => ({ available: true, fetchTradesPage: async () => { if (counter) counter.n += 1; return { rows, nextCursor: null }; } });
  {
    const hel = { n: 0 };
    const svc = createMirrorService({ client: errClient, fallbackClient: okClient(ROWS, hel), now: () => NOW });
    const r = await svc.get(WALLET);
    check('service failover: a CoinGecko walk that read nothing retries on Helius and names it',
      r.meta.source === 'Helius' && r.meta.swapCount === 2 && hel.n >= 1);
  }
  {
    const hel = { n: 0 };
    const svc = createMirrorService({ client: okClient(ROWS), fallbackClient: okClient(ROWS, hel), now: () => NOW });
    const r = await svc.get(WALLET);
    check('service failover: a healthy CoinGecko walk never touches the fallback', r.meta.source === 'CoinGecko' && hel.n === 0);
  }
  {
    const hel = { n: 0 };
    const partialClient = { available: true, fetchTradesPage: async (_a, { cursor }) => {
      if (cursor == null) return { rows: [ROWS[0]], nextCursor: 'x' };
      throw new MirrorError('UPSTREAM_ERROR', 'page two died');
    } };
    const svc = createMirrorService({ client: partialClient, fallbackClient: okClient(ROWS, hel), now: () => NOW });
    const r = await svc.get(WALLET);
    check('service failover: a PARTIAL CoinGecko report is kept, never re-walked on the fallback',
      r.meta.state === 'PARTIAL' && r.meta.source === 'CoinGecko' && hel.n === 0);
  }
  {
    const svc = createMirrorService({ client: errClient, fallbackClient: errClient, now: () => NOW });
    const e = await svc.get(WALLET).catch((err) => err);
    check('service failover: when both sources fail, the CoinGecko error is the one that surfaces', e instanceof MirrorError && e.code === 'UPSTREAM_ERROR');
    const svc2 = createMirrorService({ client: errClient, fallbackClient: createHeliusClient({ apiKey: '' }), now: () => NOW });
    const e2 = await svc2.get(WALLET).catch((err) => err);
    check('service failover: an unkeyed Helius client is never walked', e2 instanceof MirrorError && e2.code === 'UPSTREAM_ERROR');
  }

  // ---------- pre-submission upgrade: GeckoTerminal candles ----------
  console.log('GeckoTerminal candles');
  feeds.__resetFeedCaches();
  const GT_POOLS = { data: [
    // WIF is only the QUOTE here — deepest reserve, but it would price the other token.
    { attributes: { address: 'PoolQuoteSide', reserve_in_usd: '9000000' }, relationships: { base_token: { data: { id: 'solana_SomeOtherMint' } }, quote_token: { data: { id: `solana_${WIF}` } } } },
    { attributes: { address: 'PoolShallow', reserve_in_usd: '1000' }, relationships: { base_token: { data: { id: `solana_${WIF}` } }, quote_token: { data: { id: `solana_${USDC}` } } } },
    { attributes: { address: 'PoolDeep', reserve_in_usd: '5000000' }, relationships: { base_token: { data: { id: `solana_${WIF}` } }, quote_token: { data: { id: `solana_${USDC}` } } } },
  ] };
  const GT_OHLCV = { data: { attributes: { ohlcv_list: [
    [1700003600, 152, 155, 149, 154, 1200], // newest first, as served
    [1700000000, 150, 153, 148, 152, 1000],
  ] } } };
  {
    let calls = 0;
    const gtFetch = router([
      ['/tokens/', () => { calls++; return okJson(GT_POOLS); }],
      ['/ohlcv/', () => { calls++; return okJson(GT_OHLCV); }],
    ]);
    const pool = await feeds.gtTopPool(WIF, { fetchImpl: gtFetch });
    check('geckoterminal: pool pick requires the token as BASE and takes the deepest reserve', pool === 'PoolDeep');
    const candles = await feeds.geckoTerminalCandles(WIF, { fetchImpl: gtFetch });
    check('geckoterminal: OHLCV maps to ascending hourly candles in ms', candles.length === 2
      && candles[0].ts === 1700000000000 && candles[0].low === 148 && candles[1].close === 154);
    const callsBefore = calls;
    const again = await feeds.geckoTerminalCandles(WIF, { fetchImpl: gtFetch });
    check('geckoterminal: candles are cached (no second fetch inside 30 min)', again === candles && calls === callsBefore);
    const dead = await feeds.geckoTerminalCandles(BONK, { fetchImpl: router([['api.geckoterminal.com', () => { throw new Error('down'); }]]) });
    check('geckoterminal: an unreachable API yields null candles, never a fabricated series', dead === null);
    // A failure is cached only briefly (rate-limit politeness), never
    // for the full success TTL: a second call inside the negative
    // window makes no new request, and once the caches are reset the
    // retry reaches the API again.
    let failCalls = 0;
    const failFetch = router([['api.geckoterminal.com', () => { failCalls++; throw new Error('down'); }]]);
    await feeds.geckoTerminalCandles(JUP, { fetchImpl: failFetch });
    await feeds.geckoTerminalCandles(JUP, { fetchImpl: failFetch });
    check('geckoterminal: failures are negatively cached (no refetch inside the short window)', failCalls === 1);
  }

  // ---------- pre-submission upgrade: fallback ranges prefer GT hourly ----------
  console.log('Fallback ranges (GeckoTerminal hourly first)');
  {
    const HOUR = 3600;
    const gtOhlcv = { data: { attributes: { ohlcv_list: Array.from({ length: 168 }, (_, i) => {
      const ts = 1700000000 + (167 - i) * HOUR; const p = 100 + ((167 - i) % 24);
      return [ts, p, p + 2, p - 2, p, 10];
    }) } } };
    const routes = [
      dexRoute, jupRoute,
      ['geckoterminal.com/api/v2/networks/solana/tokens/', okJson({ data: [
        { attributes: { address: 'PoolSol', reserve_in_usd: '5000000' }, relationships: { base_token: { data: { id: `solana_${SOL}` } }, quote_token: { data: { id: `solana_${USDC}` } } } },
        { attributes: { address: 'PoolBonk', reserve_in_usd: '500000' }, relationships: { base_token: { data: { id: `solana_${BONK}` } }, quote_token: { data: { id: `solana_${SOL}` } } } },
      ] })],
      ['geckoterminal.com/api/v2/networks/solana/pools/', okJson(gtOhlcv)],
      llamaChart(SOL, chartPrices(140, 1)), llamaChart(BONK, chartPrices(0.00002, 0)),
    ];
    feeds.__resetFeedCaches();
    const rows = await feeds.buildFallbackMarkets({ ids: ['solana', 'bonk'], fetchImpl: router(routes) });
    const sol = rows.find((r) => r.id === 'solana');
    check('fallback ranges: GeckoTerminal hourly closes become the sparkline, labelled hourly',
      sol.range_resolution === 'hourly' && sol.sparkline_in_7d.price.length === 168);
  }
  {
    // GeckoTerminal down → DeFiLlama daily reconstruction, labelled daily (the pre-upgrade path).
    const jupDex = ['api.dexscreener.com', okJson([
      { baseToken: { address: JUP }, priceUsd: '0.80', priceChange: { h24: 1.5 }, volume: { h24: 900000 }, marketCap: 1000000000, liquidity: { usd: 4000000 } },
    ])];
    const routes = [jupDex, jupRoute,
      ['api.geckoterminal.com', () => { throw new Error('gt down'); }],
      llamaChart(JUP, chartPrices(0.7, 0.01))];
    feeds.__resetFeedCaches();
    const rows = await feeds.buildFallbackMarkets({ ids: ['jupiter-exchange-solana'], fetchImpl: router(routes) });
    check('fallback ranges: with GeckoTerminal down, DeFiLlama daily closes serve, labelled daily',
      rows[0].range_resolution === 'daily' && rows[0].sparkline_in_7d.price.length === 7);
  }

  // ---------- pre-submission upgrade: RugCheck + on-chain authorities ----------
  console.log('RugCheck risk');
  feeds.__resetFeedCaches();
  const mintAccount = (mintOpt, freezeOpt) => {
    const buf = Buffer.alloc(82);
    buf.writeUInt32LE(mintOpt, 0);
    buf.writeUInt32LE(freezeOpt, 46);
    return okJson({ result: { value: { data: [buf.toString('base64'), 'base64'] } } });
  };
  const RPC = [{ url: 'https://rpc.test', label: 'test rpc' }];
  {
    const summary = { tokenProgram: 'Tokenkeg', risks: [{ name: 'High holder concentration', level: 'warn', description: 'Top 10 hold a lot', score: 900 }], score: 5100, score_normalised: 82, lpLockedPct: 12.5 };
    const f = router([
      ['api.rugcheck.xyz', okJson(summary)],
      ['rpc.test', mintAccount(1, 0)],
    ]);
    const risk = await feeds.rugcheckRisk(BONK, { fetchImpl: f, endpoints: RPC });
    check('rugcheck: summary maps score, band, risks and LP lock', risk.scoreNormalised === 82 && risk.band === 'Danger'
      && risk.topRisk === 'High holder concentration' && risk.lpLockedPct === 12.5);
    check('rugcheck: authorities come from the mint account (mint live, freeze renounced)', risk.mintAuthority === true && risk.freezeAuthority === false);
    check('rugcheck bands: low score reads Good, mid reads Caution', feeds.rugBand(7) === 'Good' && feeds.rugBand(50) === 'Caution' && feeds.rugBand(null) === null);
    // Audit50 S3: a RugCheck zero is UNMEASURED, not a measured
    // zero — the SOL panel printed "Liquidity locked: 0% of the
    // pool" and "0 holders" as facts.
    const zeroSummary = { tokenProgram: 'Tokenkeg', risks: [], score: 0, score_normalised: 0, lpLockedPct: 0 };
    const fz = router([
      ['api.rugcheck.xyz', okJson(zeroSummary)],
      ['rpc.test', mintAccount(0, 0)],
    ]);
    const riskZ = await feeds.rugcheckRisk('ZEROTEST1111111111111111111111111111111111', { fetchImpl: fz, endpoints: RPC });
    check('rugcheck: an lpLockedPct of 0 reads as unmeasured (null), never a fact (Audit50 S3)',
      riskZ != null && riskZ.lpLockedPct === null);
  }
  {
    // RugCheck down, RPC up: the authority facts still serve.
    const f = router([
      ['api.rugcheck.xyz', () => { throw new Error('rugcheck down'); }],
      ['rpc.test', mintAccount(0, 1)],
    ]);
    const risk = await feeds.rugcheckRisk(WIF, { fetchImpl: f, endpoints: RPC });
    check('rugcheck: a RugCheck outage still leaves the on-chain authorities', risk.band === null && risk.freezeAuthority === true && risk.mintAuthority === false);
    // Both down → null, and an unreadable account reports authorities as unknown, not renounced.
    const dead = await feeds.rugcheckRisk(JUP, { fetchImpl: router([['api.rugcheck.xyz', () => { throw new Error('down'); }], ['rpc.test', () => { throw new Error('down'); }]]), endpoints: RPC });
    check('rugcheck: both sources down → null risk (no badge, no invention)', dead === null);
    const noAcct = await feeds.mintAuthorities(JUP, { endpoints: RPC, fetchImpl: router([['rpc.test', okJson({ result: { value: null } })]]) });
    check('rugcheck: a missing mint account reads as unknown authorities (null), never as renounced', noAcct === null);
  }

  // ---------- RugCheck insider networks (full report, trade-box only) ----------
  console.log('RugCheck insider networks');
  feeds.__resetFeedCaches();
  {
    // JUP-shaped full report: 10 networks whose currentHolding sums
    // to 6.49% of a 1e15-raw supply (a figure Audit50 B1 proved
    // meaningless — currentHolding is not a share of supply); the
    // biggest a 3,888-wallet transfer network.
    const fullReport = {
      token: { supply: '1000000000000000', decimals: 6 },
      graphInsidersDetected: 4008,
      insiderNetworks: [
        { id: 'airdrop-net', size: 3888, type: 'transfer', currentHolding: 50000000000000 },
        { id: 't1', size: 30, type: 'trade', currentHolding: 4000000000000 },
        { id: 't2', size: 25, type: 'trade', currentHolding: 3000000000000 },
        { id: 't3', size: 20, type: 'trade', currentHolding: 2500000000000 },
        { id: 't4', size: 15, type: 'trade', currentHolding: 2000000000000 },
        { id: 'x1', size: 12, type: 'transfer', currentHolding: 1500000000000 },
        { id: 'x2', size: 8, type: 'transfer', currentHolding: 900000000000 },
        { id: 'x3', size: 5, type: 'transfer', currentHolding: 500000000000 },
        { id: 'x4', size: 3, type: 'transfer', currentHolding: 300000000000 },
        { id: 'x5', size: 2, type: 'transfer', currentHolding: 200000000000 },
      ],
    };
    const facts = feeds.insiderFacts(fullReport);
    check('insiders: networks counted', facts.networks === 10);
    check('insiders: linked wallets counted', facts.wallets === 4008);
    // Audit50 B1: RugCheck's currentHolding is NOT a share of total
    // supply (the WIF fixture below has one network at 4.1× the
    // whole supply), so no still-held percentage is ever produced.
    check('insiders: still-held percentage is never computed (Audit50 B1)', facts.stillHeldPct === null);
    check('insiders: trade and transfer networks told apart', facts.types.trade === 4 && facts.types.transfer === 6);
    check('insiders: a clean report has no facts', feeds.insiderFacts({ insiderNetworks: [] }) === null);
    check('insiders: no report, no facts', feeds.insiderFacts(null) === null);
    {
      // The auditor's WIF numbers: a network whose currentHolding
      // is 4.1× the total supply. The old math printed "still hold
      // 411.9% of supply"; the fix must produce NO percentage.
      const wif = feeds.insiderFacts({
        token: { supply: 1_000_000_000, decimals: 0 },
        insiderNetworks: [{ id: 'w1', size: 31, type: 'transfer', currentHolding: 4_100_000_000 }],
      });
      check('insiders: a network at 4.1× supply yields NO percentage (Audit50 B1, WIF numbers)',
        wif != null && wif.stillHeldPct === null && wif.networks === 1 && wif.wallets === 31 &&
        feeds.insiderWarningParts(wif).every((p) => !/%/.test(p)));
    }
    const parts = feeds.insiderWarningParts(facts);
    check('insiders: warning names networks and says detected, never a share',
      parts.some((p) => p.includes('10 insider networks') && p.includes('detected on this token')) &&
      !parts.some((p) => /still hold|of supply/i.test(p)));
    check('insiders: a giant transfer network carries the airdrop caveat',
      parts.some((p) => p.includes('3,888 wallets') && p.includes('airdrop')));
    // Audit50 re-check S-N6: with a 1,000+ wallet transfer network,
    // the airdrop reading LEADS the line — the detection count no
    // longer opens as a risk alarm on a blue-chip.
    check('insiders S-N6: a giant transfer network leads with the airdrop reading (Audit50 re-check S-N6)',
      parts[0].includes('airdrop') && parts[0].includes('3,888 wallets') &&
      parts[1].includes('10 insider networks'));
    {
      // RENDER's shape from the re-check: one network, 19,280
      // wallets, Good band — the line must open as information.
      const render = feeds.insiderWarningParts(feeds.insiderFacts({
        insiderNetworks: [{ id: 'r1', size: 19280, type: 'transfer', currentHolding: 1 }],
      }));
      check('insiders S-N6: a one-network blue-chip read leads with the airdrop sentence (Audit50 re-check S-N6)',
        render.length === 2 && render[0].includes('19,280 wallets') && render[0].includes('airdrop') &&
        render[1].includes('1 insider network') && render[1].includes('detected on this token'));
      // Under 1,000 wallets there is no caveat to lead with: the
      // detection part stands alone, first as before.
      const small = feeds.insiderWarningParts(feeds.insiderFacts({
        insiderNetworks: [{ id: 's1', size: 999, type: 'transfer', currentHolding: 1 }],
      }));
      check('insiders S-N6: under 1,000 wallets the detection part leads, uncaveated (Audit50 re-check S-N6)',
        small.length === 1 && small[0].includes('detected on this token') && !small[0].includes('airdrop'));
    }
    check('insiders: no warning part ever says bundler', parts.every((p) => !/bundler/i.test(p)));

    let reportCalls = 0;
    let graphCalls = 0;
    const f = router([
      ['/insiders/graph', () => { graphCalls += 1; return okJson([{ net_id: 'g1', network_type: 'transfer', nodes: [] }]); }],
      ['api.rugcheck.xyz', () => { reportCalls += 1; return okJson(fullReport); }],
    ]);
    const insiders = await feeds.rugcheckInsiders(JUP, { fetchImpl: f });
    check('insiders: the lane returns facts with ready warning parts',
      insiders.networks === 10 && insiders.warningParts.length === 2);
    check('insiders: badge suffix is null — no percentage rides the badge (Audit50 B1)',
      insiders.badgeSuffix === null);
    check('insiders: a flagged token reads report + graph', reportCalls === 1 && graphCalls === 1);
    await feeds.rugcheckInsiders(JUP, { fetchImpl: f });
    check('insiders: the 6h cache serves the second trade box', reportCalls === 1 && graphCalls === 1);

    // Clean token: null, and the graph is never asked.
    feeds.__resetFeedCaches();
    let cleanGraphCalls = 0;
    const clean = await feeds.rugcheckInsiders(BONK, {
      fetchImpl: router([
        ['/insiders/graph', () => { cleanGraphCalls += 1; return okJson([]); }],
        ['api.rugcheck.xyz', okJson({ token: { supply: '1000' }, insiderNetworks: [] })],
      ]),
    });
    check('insiders: a clean token returns null', clean === null);
    check('insiders: the graph is never asked about a clean token', cleanGraphCalls === 0);

    // Lane down cold → null, never a throw; 400 absence → null.
    feeds.__resetFeedCaches();
    const down = await feeds.rugcheckInsiders(WIF, { fetchImpl: router([['api.rugcheck.xyz', () => { throw new Error('down'); }]]) });
    check('insiders: RugCheck down → null, no invention', down === null);
    feeds.__resetFeedCaches();
    const absent = await feeds.rugcheckInsiders(WIF, { fetchImpl: router([['api.rugcheck.xyz', okJson({ error: 'not found' }, 400)]]) });
    check('insiders: a 400 no-report answer → null', absent === null);
  }

  // ---------- pre-submission upgrade: Pyth benchmark ----------
  console.log('Pyth benchmark');
  feeds.__resetFeedCaches();
  const pythUpdate = (id, priceStr, expo, ts) => ({ id, price: { price: priceStr, expo, conf: '1000', publish_time: ts }, ema_price: { price: priceStr, expo, conf: '1000', publish_time: ts } });
  {
    const nowSec = Math.floor(Date.now() / 1000);
    const f = router([
      ['updates/price/latest', okJson({ parsed: [pythUpdate(feeds.PYTH_FEEDS.bitcoin, '11000000000000', -8, nowSec)] })],
      [`updates/price/${''}`, okJson({ parsed: [pythUpdate(feeds.PYTH_FEEDS.bitcoin, '10000000000000', -8, nowSec - 86400)] })],
    ]);
    // The timestamped route is matched by prefix; the router's first match wins, and 'latest' is checked first above.
    const bench = await feeds.pythBtcBenchmark({ fetchImpl: f });
    check('pyth: benchmark = latest vs 24h-ago Hermes prices, exponent applied', bench != null && Math.abs(bench - 10) < 1e-9);
    const latest = await feeds.pythLatest({ fetchImpl: router([['hermes.pyth.network', okJson({ parsed: [pythUpdate(feeds.PYTH_FEEDS.solana, '5755000000', -8, nowSec)] })]]) });
    check('pyth: latest prices parse by feed id (string integers, expo math)', Math.abs(latest.get(feeds.PYTH_FEEDS.solana).price - 57.55) < 1e-9);
    const walled = await feeds.pythBtcBenchmark({ fetchImpl: router([['hermes.pyth.network', () => { throw new Error('HTTP 401'); }]]) });
    check('pyth: a walled Hermes yields a null benchmark (CoinGecko fallback serves)', walled === null);
  }

  // ---------- pre-submission upgrade: Fear & Greed ----------
  console.log('Fear & Greed');
  {
    // Failure first: the module caches a success for an hour, so the
    // outage case must be exercised before the cache fills.
    feeds.__resetFeedCaches();
    const down = await feeds.fearGreed({ fetchImpl: router([['api.alternative.me', () => { throw new Error('down'); }]]) });
    check('fear&greed: an unreachable index yields null (the desk prints its unavailable line)', down === null);
    const f = router([['api.alternative.me', okJson({ data: [{ value: '74', value_classification: 'Greed', timestamp: '1765584000' }] })]]);
    const mood = await feeds.fearGreed({ fetchImpl: f });
    check('fear&greed: value, label and date map through', mood.value === 74 && mood.label === 'Greed' && mood.date === '2025-12-13');
  }

  // ---------- gap audit Tier 0: data already fetched, now surfaced ----------
  console.log('Gap audit Tier 0 — surfaced data');
  {
    feeds.__resetFeedCaches();
    // Jupiter Price v3 carries a 24h change the fallback used to drop.
    const jupDetailedRoute = ['api.jup.ag', okJson({ [WIF]: { usdPrice: 0.55, priceChange24h: -7.5 } })];
    const det = await feeds.jupiterPricesDetailed([WIF], { fetchImpl: router([jupDetailedRoute]) });
    check('jupiter detailed: price and 24h change both map through', det.get(WIF).price === 0.55 && det.get(WIF).change24h === -7.5);
    const plain = await feeds.jupiterPrices([WIF], { fetchImpl: router([jupDetailedRoute]) });
    check('jupiter: the plain price map keeps its numeric shape', plain.get(WIF) === 0.55);

    // The fallback row a Jupiter-only price serves keeps the change.
    const fbFetch = router([
      dexRoute, jupDetailedRoute,
      llamaChart(WIF, chartPrices(0.5, 0.01)),
      ['coins.llama.fi/chart/', () => { throw new Error('no chart'); }],
    ]);
    const fbRows = await feeds.buildFallbackMarkets({ ids: ['dogwifcoin'], fetchImpl: fbFetch });
    const wifRow = fbRows.find((r) => r.id === 'dogwifcoin');
    check('fallback parity: a Jupiter-priced row keeps its 24h change (audit §2 #14)',
      wifRow && wifRow.current_price === 0.55 && wifRow.price_change_percentage_24h === -7.5);

    // Epoch progress from the same getEpochInfo answer.
    const rpcBody = (opts) => JSON.parse(opts.body);
    const solFetch = async (url, opts) => {
      const { method } = rpcBody(opts);
      const result = method === 'getSlot' ? 777_000
        : method === 'getEpochInfo' ? { epoch: 900, slotIndex: 108_000, slotsInEpoch: 432_000, absoluteSlot: 777_000 }
        : method === 'getRecentPerformanceSamples' ? [{ numTransactions: 3000, samplePeriodSecs: 1 }]
        : null;
      return okJson({ jsonrpc: '2.0', id: 1, result });
    };
    const st = await feeds.fetchSolanaStatus([{ url: 'https://rpc.example', label: 'Solana RPC (test)' }], { fetchImpl: solFetch });
    check('solana status: epoch progress computes from slotIndex / slotsInEpoch (audit §2 #16)',
      st.epoch === 900 && st.epochProgressPct === 25 && st.tps === 3000);

    // GeckoTerminal deepest-pool facts (reserve, volume, buy/sell counts).
    feeds.__resetFeedCaches();
    const gtPools = { data: [
      { attributes: { address: 'PoolQuote', name: 'USDC / JUP', reserve_in_usd: '999999', volume_usd: { h24: '1' }, transactions: { h24: { buys: 1, sells: 1 } }, pool_created_at: '2024-01-01T00:00:00Z' },
        relationships: { base_token: { data: { id: `solana_${USDC}` } } } },
      { attributes: { address: 'PoolDeep', name: 'JUP / SOL', reserve_in_usd: '5000000', volume_usd: { h24: '2500000' }, transactions: { h24: { buys: 1840, sells: 1102 } }, pool_created_at: '2024-02-03T04:05:06Z' },
        relationships: { base_token: { data: { id: `solana_${JUP}` } } } },
      { attributes: { address: 'PoolShallow', name: 'JUP / USDC', reserve_in_usd: '1200', volume_usd: { h24: '10' }, transactions: { h24: { buys: 2, sells: 3 } }, pool_created_at: '2025-01-01T00:00:00Z' },
        relationships: { base_token: { data: { id: `solana_${JUP}` } } } },
    ] };
    const stats = await feeds.geckoTerminalPoolStats(JUP, { fetchImpl: router([['api.geckoterminal.com', okJson(gtPools)]]) });
    check('gt pool stats: the deepest BASE pool wins (a deeper quote-side pool is not the token\'s pool)',
      stats && stats.reserveUsd === 5_000_000 && stats.poolName === 'JUP / SOL');
    check('gt pool stats: 24h volume and buy/sell counts map through (audit §2 #13)',
      stats.volume24hUsd === 2_500_000 && stats.buys24h === 1840 && stats.sells24h === 1102 && stats.poolCreatedAt === '2024-02-03T04:05:06Z');
    const noStats = await feeds.geckoTerminalPoolStats(BONK, { fetchImpl: router([['api.geckoterminal.com', () => { throw new Error('down'); }]]) });
    check('gt pool stats: an unreachable GeckoTerminal yields null, never invented figures', noStats === null);

    // Holder facts from the full RugCheck report.
    const holdersFixture = {
      totalHolders: 2_131_269, creator: 'CreatorWallet111', creatorTokens: null,
      topHolders: [
        { pct: 10.62, insider: false }, { pct: 5.5, insider: true }, { pct: 4, insider: false },
        { pct: 3, insider: false }, { pct: 2.5, insider: false }, { pct: 2, insider: false },
        { pct: 1.5, insider: false }, { pct: 1.2, insider: false }, { pct: 1, insider: false },
        { pct: 0.9, insider: false }, { pct: 0.5, insider: false },
      ],
    };
    const hf = feeds.holderFacts(holdersFixture);
    check('holder facts: total holders, top-1 and top-10 concentration map through',
      hf.totalHolders === 2_131_269 && hf.top1Pct === 10.62 && Math.abs(hf.top10Pct - 32.22) < 1e-9);
    check('holder facts: insider-flagged holders counted; a null creatorTokens reads as unknown, not zero',
      hf.insiderHolders === 1 && hf.creator === 'CreatorWallet111' && hf.creatorTokenCount === null);
    const partial = feeds.holderFacts({ totalHolders: 10, topHolders: [{ pct: 50 }, {}] });
    check('holder facts: a missing holder percentage makes top10Pct null, never an understated sum',
      partial.top10Pct === null && partial.top1Pct === 50);
    check('holder facts: a report with no holder data at all yields null',
      feeds.holderFacts({ risks: [] }) === null && feeds.holderFacts(null) === null);
    // Audit50 S3, holder side: zeros are unmeasured, not facts.
    const zeroHolders = feeds.holderFacts({ totalHolders: 0, creator: 'CreatorWallet111', topHolders: [{ pct: 0 }, { pct: 5 }] });
    check('holder facts: 0 holders and a 0% top holder read as unmeasured (Audit50 S3)',
      zeroHolders != null && zeroHolders.totalHolders === null && zeroHolders.top1Pct === null && zeroHolders.top10Pct === null);

    // The insider read and the holder read share ONE report fetch.
    feeds.__resetFeedCaches();
    let reportFetches = 0;
    const sharedFetch = router([
      ['/insiders/graph', okJson([])],
      ['/report', () => { reportFetches += 1; return okJson({
        token: { supply: 10_000 },
        insiderNetworks: [{ size: 48, type: 'transfer', currentHolding: 100 }],
        ...holdersFixture,
      }); }],
    ]);
    const ins = await feeds.rugcheckInsiders(BONK, { fetchImpl: sharedFetch });
    const hol = await feeds.rugcheckHolders(BONK, { fetchImpl: sharedFetch });
    check('rugcheck: insider facts still parse through the shared report fetch',
      ins && ins.networks === 1 && ins.wallets === 48 && ins.stillHeldPct === null);
    check('rugcheck: holder facts ride the same fetch — the heavy report is downloaded once',
      hol && hol.totalHolders === 2_131_269 && reportFetches === 1);
  }

  // ---- DexScreener launch board (block 6): boosts → best pairs ----
  {
    const boosts = [
      { chainId: 'solana', tokenAddress: 'AAA', totalAmount: 500, url: 'https://dexscreener.com/solana/aaa' },
      { chainId: 'ethereum', tokenAddress: 'BBB', totalAmount: 900, url: 'https://dexscreener.com/ethereum/bbb' },
      { chainId: 'solana', tokenAddress: 'CCC', totalAmount: 100, url: 'https://dexscreener.com/solana/ccc' },
    ];
    const pairs = { pairs: [
      { chainId: 'solana', baseToken: { address: 'AAA', name: 'Alpha', symbol: 'alp' }, priceUsd: '1.50', priceChange: { h24: 12.5 }, volume: { h24: 40000 }, liquidity: { usd: 5000 }, url: 'https://dexscreener.com/solana/p1' },
      { chainId: 'solana', baseToken: { address: 'AAA', name: 'Alpha', symbol: 'alp' }, priceUsd: '1.55', priceChange: { h24: 13 }, volume: { h24: 90000 }, liquidity: { usd: 25000 }, url: 'https://dexscreener.com/solana/p2' },
      { chainId: 'solana', baseToken: { address: 'CCC', name: 'Gamma', symbol: 'gam' }, priceUsd: '0.25', priceChange: { h24: -3 }, volume: { h24: 1000 }, liquidity: { usd: 800 }, url: 'https://dexscreener.com/solana/p3' },
    ] };
    const fetchImpl = router([
      ['token-boosts', okJson(boosts)],
      ['latest/dex/tokens', okJson(pairs)],
    ]);
    const rows = await feeds.dexBoostedLaunches(fetchImpl);
    check('launches: only Solana boosts, in boost order, enriched from pairs',
      rows.length === 2 && rows[0].address === 'AAA' && rows[1].address === 'CCC');
    check('launches: the best pair wins by liquidity (price 1.55, vol 90k)',
      rows[0].priceUsd === 1.55 && rows[0].volume24h === 90000 && rows[0].liquidityUsd === 25000);
    check('launches: boost counts and change carry through',
      rows[0].boosts === 500 && rows[0].change24h === 13 && rows[1].change24h === -3);
    const down = await feeds.dexBoostedLaunches(async () => { throw new Error('down'); });
    check('launches: a dead feed returns null — failure is never an empty board (Audit50 S4)',
      down === null);
    const badBoosts = await feeds.dexBoostedLaunches(router([
      ['token-boosts', () => ({ ok: false, status: 503, json: async () => ({}) })],
    ]));
    check('launches: a non-200 boosts read is a failure too (Audit50 S4)', badBoosts === null);
    const noPairs = await feeds.dexBoostedLaunches(router([
      ['token-boosts', okJson(boosts)],
      ['latest/dex/tokens', okJson({ pairs: null })],
    ]));
    check('launches: boosts with no pairs resolve to no rows', noPairs.length === 0);
  }

  console.log(`\nAll ${passed} checks passed.`);
})().catch((err) => { console.error(err.stack || err.message || err); process.exit(1); });
