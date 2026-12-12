'use strict';
/**
 * Free-feed failover layer — desk-side data providers (server-side only).
 *
 * GOVERNING RULE (Long Tail hackathon eligibility): "CoinGecko API data
 * must be a core part of the product. Other APIs, data and infrastructure
 * are welcome." CoinGecko stays PRIMARY for everything it serves today;
 * this module is failover + supplements only — it runs when CoinGecko
 * errors / 429s / times out, or to attach data CoinGecko doesn't carry
 * (pair liquidity). It never displaces a healthy CoinGecko response.
 *
 * Providers (all free, no npm dependencies — built-in fetch only):
 *   - DexScreener  https://api.dexscreener.com   no key, 300 req/min on
 *                  /tokens/v1/{chain}/{addresses} (≤30 mints per call).
 *                  Live Solana pair data: price, 24h change, volume,
 *                  market cap, pair liquidity. Current state only — no
 *                  history, so it cannot rebuild a 7-day range alone.
 *   - Jupiter      https://api.jup.ag/price/v3   keyless (0.5 req/s —
 *                  the server cache keeps us far under it). Last-swap
 *                  USD price for up to 50 mints per call. Prices only.
 *   - DeFiLlama    https://coins.llama.fi        no key. Current and
 *                  historical prices by {chain}:{address} or
 *                  coingecko:{id}; /chart gives a daily-resolution
 *                  series — the range fallback, labelled as such.
 *
 * The fallback universe is TOKEN_MAP: the desk's tracked Solana token
 * set (CoinGecko id ↔ Solana mint, ids verified against CoinGecko
 * search). DexScreener/Jupiter speak mint addresses; CoinGecko speaks
 * ids; the map is the bridge. It is deliberately NOT a reproduction of
 * CoinGecko's top-100: when the fallback serves, the payload says so
 * (source + fallback flag) and the UI labels it. Rows are emitted in
 * the exact CoinGecko /coins/markets shape the client already renders.
 */

const DEX_BASE = 'https://api.dexscreener.com';
const JUP_BASE = 'https://api.jup.ag';
const LLAMA_BASE = 'https://coins.llama.fi';
const FETCH_TIMEOUT_MS = 10_000;

// CoinGecko id ↔ Solana mint. Ids verified via CoinGecko search
// (2026-12-12). Extend here — one line per token.
const TOKEN_MAP = Object.freeze([
  { id: 'solana', mint: 'So11111111111111111111111111111111111111112', symbol: 'sol', name: 'Solana' },
  { id: 'bonk', mint: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263', symbol: 'bonk', name: 'Bonk' },
  { id: 'dogwifcoin', mint: 'EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm', symbol: 'wif', name: 'dogwifhat' },
  { id: 'jupiter-exchange-solana', mint: 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN', symbol: 'jup', name: 'Jupiter' },
  { id: 'pyth-network', mint: 'HZ1JovNiVvGrGNiiYvEozEVgZ58xaU3RKwX8eACQBCt3', symbol: 'pyth', name: 'Pyth Network' },
  { id: 'jito-governance-token', mint: 'jtojtomepa8beP8AuQc6eXt5FriJwfFMwQx2v2f9mCL', symbol: 'jto', name: 'Jito' },
  { id: 'raydium', mint: '4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6P', symbol: 'ray', name: 'Raydium' },
  { id: 'orca', mint: 'orcaEKTdK7LKz57vaAYr9QeNsVEPfiu6QeMU1kektZE', symbol: 'orca', name: 'Orca' },
  { id: 'render-token', mint: 'rndrizKT3MK1iimdxRdWabcF7Zg7AR5T4nud4EkHBof', symbol: 'render', name: 'Render' },
  { id: 'helium', mint: 'hntyVP6YFm1Hg25TN9WGLqM12b8TQmcknKrdu1oxWux', symbol: 'hnt', name: 'Helium' },
  { id: 'popcat', mint: '7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr', symbol: 'popcat', name: 'Popcat' },
  { id: 'cat-in-a-dogs-world', mint: 'MEW1gQWJ3nEXg2qgERiKu7FAFj79PHvQVREQUzScPP5', symbol: 'mew', name: 'cat in a dogs world' },
  { id: 'book-of-meme', mint: 'ukHH6c7mMyiWCf1b9pnWe25TSpkDDt3H5pQZgZ74J82', symbol: 'bome', name: 'BOOK OF MEME' },
  { id: 'wen-4', mint: 'WENWENvqqNya429ubCdR81ZmD69brwQaaBYY6p3LCpk', symbol: 'wen', name: 'Wen' },
  { id: 'usd-coin', mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', symbol: 'usdc', name: 'USD Coin' },
  { id: 'tether', mint: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', symbol: 'usdt', name: 'Tether' },
]);
const BY_ID = new Map(TOKEN_MAP.map((t) => [t.id, t]));
const BY_MINT = new Map(TOKEN_MAP.map((t) => [t.mint, t]));

// CoinGecko ids with no Solana mint in the map, priced via DeFiLlama's
// coingecko:{id} series when the fallback must price them by id (held
// positions in BTC/ETH opened while CoinGecko was healthy).
const LLAMA_ONLY_IDS = Object.freeze(['bitcoin', 'ethereum']);

async function fetchJson(fetchImpl, url, { timeoutMs = FETCH_TIMEOUT_MS } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, { headers: { accept: 'application/json' }, signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).hostname}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

const num = (v) => (typeof v === 'number' && isFinite(v) ? v : null);

/**
 * DexScreener batch token data. Returns Map mint →
 * { priceUsd, change24h, volume24h, marketCap, liquidityUsd }.
 * A token can have many pairs; the deepest-liquidity pair is the price
 * of record (the same pair whose liquidity we report).
 */
async function dexScreenerTokens(mints, { fetchImpl = globalThis.fetch, base = DEX_BASE } = {}) {
  const out = new Map();
  for (let i = 0; i < mints.length; i += 30) {
    const batch = mints.slice(i, i + 30);
    const j = await fetchJson(fetchImpl, `${base}/tokens/v1/solana/${batch.join(',')}`);
    // /tokens/v1 answers a bare array of pairs (verified live
    // 2026-12-12); /latest/dex/* wraps them in { pairs }. Accept both.
    const pairs = Array.isArray(j) ? j : (Array.isArray(j && j.pairs) ? j.pairs : []);
    for (const p of pairs) {
      const mint = p && p.baseToken && p.baseToken.address;
      if (!mint || !batch.includes(mint)) continue;
      const liq = num(p.liquidity && p.liquidity.usd);
      const prev = out.get(mint);
      if (prev && (prev.liquidityUsd || 0) >= (liq || 0)) continue;
      out.set(mint, {
        priceUsd: num(p.priceUsd != null ? Number(p.priceUsd) : null),
        change24h: num(p.priceChange && p.priceChange.h24),
        volume24h: num(p.volume && p.volume.h24),
        marketCap: num(p.marketCap) != null ? num(p.marketCap) : num(p.fdv),
        liquidityUsd: liq,
      });
    }
  }
  return out;
}

/** Jupiter Price v3: Map mint → usdPrice (last swap). Prices only. */
async function jupiterPrices(mints, { fetchImpl = globalThis.fetch, base = JUP_BASE } = {}) {
  const out = new Map();
  for (let i = 0; i < mints.length; i += 50) {
    const batch = mints.slice(i, i + 50);
    const j = await fetchJson(fetchImpl, `${base}/price/v3?ids=${batch.join(',')}`);
    const data = (j && (j.data || j)) || {};
    for (const mint of batch) {
      const row = data[mint];
      const price = row ? num(row.usdPrice != null ? Number(row.usdPrice) : row.price) : null;
      if (price != null) out.set(mint, price);
    }
  }
  return out;
}

/** DeFiLlama daily chart for one Solana mint → [{ts (s), price}] ascending. */
async function llamaChartPrices(mint, { fetchImpl = globalThis.fetch, base = LLAMA_BASE, span = 7 } = {}) {
  const coin = `solana:${mint}`;
  const j = await fetchJson(fetchImpl, `${base}/chart/${coin}?period=1d&span=${span}`);
  const entry = j && j.coins && j.coins[coin];
  const prices = entry && Array.isArray(entry.prices) ? entry.prices : [];
  return prices
    .filter((p) => p && typeof p.timestamp === 'number' && num(p.price) != null)
    .map((p) => ({ ts: p.timestamp, price: p.price }))
    .sort((a, b) => a.ts - b.ts);
}

/** DeFiLlama current price + 24h % for a coingecko:{id} coin (BTC/ETH). */
async function llamaCoin(id, { fetchImpl = globalThis.fetch, base = LLAMA_BASE } = {}) {
  const coin = `coingecko:${id}`;
  const [cur, pct] = await Promise.all([
    fetchJson(fetchImpl, `${base}/prices/current/${coin}`),
    fetchJson(fetchImpl, `${base}/percentage/${coin}?period=24h`).catch(() => null),
  ]);
  const row = cur && cur.coins && cur.coins[coin];
  if (!row || num(row.price) == null) throw new Error(`DeFiLlama has no price for ${id}`);
  const change = pct && pct.coins ? num(pct.coins[coin]) : null;
  return { price: row.price, change24h: change };
}

/** Bitcoin's 24h % change from DeFiLlama (fallback benchmark). Null on failure. */
async function llamaBtcBenchmark(opts = {}) {
  try {
    const { change24h } = await llamaCoin('bitcoin', opts);
    return change24h;
  } catch { return null; }
}

function fallbackRow(t, dex, priceOverride) {
  const price = dex && dex.priceUsd != null ? dex.priceUsd : priceOverride;
  if (price == null) return null;
  return {
    id: t.id,
    symbol: t.symbol,
    name: t.name,
    current_price: price,
    market_cap: dex ? dex.marketCap : null,
    market_cap_rank: null, // assigned after sorting, within the fallback set only
    total_volume: dex ? dex.volume24h : null,
    price_change_percentage_24h: dex ? dex.change24h : null,
    image: '',
    liquidity_usd: dex ? dex.liquidityUsd : null,
    sparkline_in_7d: null, // filled from DeFiLlama daily closes when available
    range_resolution: null,
  };
}

/**
 * The fallback markets payload rows, in CoinGecko /coins/markets shape.
 *   opts.ids — CoinGecko ids to price (by-id path: held coins, search
 *              picks). Omitted → the whole TOKEN_MAP universe.
 * Prices: DexScreener first, Jupiter for the mints DexScreener missed.
 * Ranges: DeFiLlama daily closes as sparkline_in_7d (7 daily points —
 * the high/low a flag reads is the DAILY-resolution range, and the row
 * carries range_resolution: 'daily' so consumers can label it).
 * BTC/ETH (no mint) price via DeFiLlama when explicitly requested by id.
 * Throws only when NOTHING could be priced — the caller then serves the
 * existing stub state, never a fabricated list.
 */
async function buildFallbackMarkets({ ids = null, fetchImpl = globalThis.fetch } = {}) {
  const wanted = ids && ids.length
    ? TOKEN_MAP.filter((t) => ids.includes(t.id))
    : [...TOKEN_MAP];
  const rows = [];
  if (wanted.length) {
    const mints = wanted.map((t) => t.mint);
    let dex = new Map();
    try { dex = await dexScreenerTokens(mints, { fetchImpl }); } catch { /* Jupiter may still price them */ }
    const missing = mints.filter((m) => !dex.has(m) || dex.get(m).priceUsd == null);
    let jup = new Map();
    if (missing.length) {
      try { jup = await jupiterPrices(missing, { fetchImpl }); } catch { /* rows without prices are dropped below */ }
    }
    // Daily-resolution ranges from DeFiLlama, in parallel, per token —
    // a token whose chart fails simply carries no sparkline (its range
    // flags stay silent, exactly as for a CoinGecko row with no data).
    const charts = await Promise.all(wanted.map(async (t) => {
      try { return await llamaChartPrices(t.mint, { fetchImpl }); } catch { return null; }
    }));
    wanted.forEach((t, i) => {
      const row = fallbackRow(t, dex.get(t.mint), jup.get(t.mint));
      if (!row) return;
      const chart = charts[i];
      if (chart && chart.length >= 2) {
        row.sparkline_in_7d = { price: chart.map((p) => p.price) };
        row.range_resolution = 'daily';
      }
      rows.push(row);
    });
  }
  if (ids && ids.length) {
    for (const id of ids) {
      if (!LLAMA_ONLY_IDS.includes(id) || rows.some((r) => r.id === id)) continue;
      try {
        const c = await llamaCoin(id, { fetchImpl });
        rows.push({
          id, symbol: id === 'bitcoin' ? 'btc' : 'eth', name: id === 'bitcoin' ? 'Bitcoin' : 'Ethereum',
          current_price: c.price, market_cap: null, market_cap_rank: id === 'bitcoin' ? 1 : 2,
          total_volume: null, price_change_percentage_24h: c.change24h, image: '',
          liquidity_usd: null, sparkline_in_7d: null, range_resolution: null,
        });
      } catch { /* unpriced — the client keeps its last known price */ }
    }
  }
  if (!rows.length) throw new Error('all fallback price sources failed');
  // Rank within the fallback set by market cap (rows without a cap last,
  // in map order). NOT CoinGecko's global ranking — the payload's source
  // label says where this list came from.
  const capped = rows.filter((r) => r.market_cap != null).sort((a, b) => b.market_cap - a.market_cap);
  const uncapped = rows.filter((r) => r.market_cap == null);
  const ordered = [...capped, ...uncapped];
  ordered.forEach((r, i) => { if (r.market_cap_rank == null) r.market_cap_rank = i + 1; });
  return ordered;
}

/**
 * Attach DexScreener pair liquidity to CoinGecko-shaped rows (the
 * always-on supplement). Only TOKEN_MAP ids can be priced (DexScreener
 * speaks mints); other rows get liquidity_usd: null — rendered as '—',
 * never invented. Failures leave every row untouched.
 */
async function attachLiquidity(rows, { fetchImpl = globalThis.fetch } = {}) {
  const mapped = rows.filter((r) => BY_ID.has(r.id));
  if (!mapped.length) return rows;
  const dex = await dexScreenerTokens(mapped.map((r) => BY_ID.get(r.id).mint), { fetchImpl });
  for (const r of mapped) {
    const d = dex.get(BY_ID.get(r.id).mint);
    r.liquidity_usd = d ? d.liquidityUsd : null;
  }
  return rows;
}

/** Search fallback: the tracked set, matched by symbol or name. */
function searchFallback(q) {
  const needle = String(q || '').trim().toLowerCase();
  if (needle.length < 2) return [];
  return TOKEN_MAP
    .filter((t) => t.symbol.includes(needle) || t.name.toLowerCase().includes(needle))
    .slice(0, 10)
    .map((t) => ({ id: t.id, name: t.name, symbol: t.symbol.toUpperCase(), market_cap_rank: null }));
}

/**
 * Solana chain status (slot / epoch / TPS) trying RPC endpoints in
 * order — the public mainnet endpoint first, Helius when keyed.
 * Returns { slot, epoch, tps, source } or throws when all fail.
 */
async function fetchSolanaStatus(endpoints, { fetchImpl = globalThis.fetch, timeoutMs = FETCH_TIMEOUT_MS } = {}) {
  let lastErr = null;
  for (const ep of endpoints) {
    try {
      const post = async (method, params) => {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), timeoutMs);
        try {
          const res = await fetchImpl(ep.url, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
            signal: ctrl.signal,
          });
          if (!res.ok) throw new Error(`Solana RPC responded ${res.status}`);
          const j = await res.json();
          if (j.error) throw new Error(j.error.message || 'Solana RPC error');
          return j.result;
        } finally { clearTimeout(timer); }
      };
      const [slot, epochInfo, perf] = await Promise.all([
        post('getSlot'),
        post('getEpochInfo'),
        post('getRecentPerformanceSamples', [1]).catch(() => null),
      ]);
      let tps = null;
      if (Array.isArray(perf) && perf[0] && perf[0].samplePeriodSecs > 0) {
        tps = perf[0].numTransactions / perf[0].samplePeriodSecs;
      }
      return { slot, epoch: epochInfo && epochInfo.epoch, tps, source: ep.label };
    } catch (err) { lastErr = err; }
  }
  throw lastErr || new Error('no Solana RPC endpoints configured');
}

module.exports = {
  TOKEN_MAP, BY_ID, BY_MINT, LLAMA_ONLY_IDS,
  dexScreenerTokens, jupiterPrices, llamaChartPrices, llamaCoin, llamaBtcBenchmark,
  buildFallbackMarkets, attachLiquidity, searchFallback, fetchSolanaStatus,
};
