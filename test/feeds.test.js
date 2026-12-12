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

  console.log(`\nAll ${passed} checks passed.`);
})().catch((err) => { console.error(err.stack || err.message || err); process.exit(1); });
