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
const GT_BASE = 'https://api.geckoterminal.com/api/v2';
const RUGCHECK_BASE = 'https://api.rugcheck.xyz';
const PYTH_BASE = 'https://hermes.pyth.network';
const FNG_URL = 'https://api.alternative.me/fng/?limit=1';
const FETCH_TIMEOUT_MS = 10_000;

// Pyth price-feed ids (Hermes). BTC/USD and SOL/USD — the only two
// feeds UvU reads (the benchmark and the strip cross-check).
const PYTH_FEEDS = Object.freeze({
  bitcoin: 'e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43',
  solana: 'ef0d8b6fda2ceba41da15d4095d1da11fb49230eb17121b422a5c7a3c90e4e3c',
});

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

async function fetchJson(fetchImpl, url, { timeoutMs = FETCH_TIMEOUT_MS, headers = {} } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, { headers: { accept: 'application/json', ...headers }, signal: ctrl.signal });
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

/**
 * Jupiter Price v3, detailed: Map mint → { price, change24h }.
 * Price v3 carries a 24h change per token (priceChange24h) beside
 * the last-swap price — the fallback used to drop it, so a row only
 * Jupiter could price rendered with NO 24h change while the same
 * token priced by DexScreener (or by TradINTime's Jupiter lane) kept
 * one (audit §2 #14 — a parity bug in a failover path).
 */
async function jupiterPricesDetailed(mints, { fetchImpl = globalThis.fetch, base = JUP_BASE } = {}) {
  const out = new Map();
  for (let i = 0; i < mints.length; i += 50) {
    const batch = mints.slice(i, i + 50);
    const j = await fetchJson(fetchImpl, `${base}/price/v3?ids=${batch.join(',')}`);
    const data = (j && (j.data || j)) || {};
    for (const mint of batch) {
      const row = data[mint];
      const price = row ? num(row.usdPrice != null ? Number(row.usdPrice) : row.price) : null;
      if (price != null) {
        out.set(mint, {
          price,
          change24h: row ? num(row.priceChange24h != null ? Number(row.priceChange24h) : null) : null,
        });
      }
    }
  }
  return out;
}

/** Jupiter Price v3: Map mint → usdPrice (last swap). Prices only. */
async function jupiterPrices(mints, opts = {}) {
  const detailed = await jupiterPricesDetailed(mints, opts);
  const out = new Map();
  for (const [mint, d] of detailed) out.set(mint, d.price);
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

function fallbackRow(t, dex, jupEntry) {
  const price = dex && dex.priceUsd != null ? dex.priceUsd : (jupEntry ? jupEntry.price : null);
  if (price == null) return null;
  return {
    id: t.id,
    symbol: t.symbol,
    name: t.name,
    current_price: price,
    market_cap: dex ? dex.marketCap : null,
    market_cap_rank: null, // assigned after sorting, within the fallback set only
    total_volume: dex ? dex.volume24h : null,
    // A Jupiter-priced row keeps Jupiter's own 24h change (Price v3
    // carries one) instead of rendering blank (audit §2 #14).
    price_change_percentage_24h: dex ? dex.change24h : (jupEntry ? jupEntry.change24h : null),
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
      try { jup = await jupiterPricesDetailed(missing, { fetchImpl }); } catch { /* rows without prices are dropped below */ }
    }
    // 7-day ranges, best resolution first: GeckoTerminal HOURLY candles
    // (CoinGecko's own onchain arm) where it can resolve the token to a
    // pool, else DeFiLlama DAILY closes. The row carries its resolution
    // ('hourly' / 'daily') so flags computed from it can label it. A
    // token with neither carries no sparkline — its range flags stay
    // silent, exactly as for a CoinGecko row with no data.
    const charts = await Promise.all(wanted.map(async (t) => {
      try {
        const candles = await geckoTerminalCandles(t.mint, { fetchImpl });
        if (candles && candles.length >= 2) {
          return { prices: candles.map((c) => c.close), resolution: 'hourly' };
        }
      } catch { /* fall through to the daily reconstruction */ }
      try {
        const daily = await llamaChartPrices(t.mint, { fetchImpl });
        if (daily && daily.length >= 2) return { prices: daily.map((p) => p.price), resolution: 'daily' };
      } catch { /* no range for this token */ }
      return null;
    }));
    wanted.forEach((t, i) => {
      const row = fallbackRow(t, dex.get(t.mint), jup.get(t.mint));
      if (!row) return;
      const chart = charts[i];
      if (chart) {
        row.sparkline_in_7d = { price: chart.prices };
        row.range_resolution = chart.resolution;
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
      // Epoch progress rides the same getEpochInfo answer (audit
      // §2 #16: the response was reduced to the epoch number alone,
      // so no surface could say how far through the epoch we are).
      const slotIndex = epochInfo ? num(epochInfo.slotIndex) : null;
      const slotsInEpoch = epochInfo ? num(epochInfo.slotsInEpoch) : null;
      const epochProgressPct = slotIndex != null && slotsInEpoch != null && slotsInEpoch > 0
        ? Math.round((slotIndex / slotsInEpoch) * 1000) / 10 : null;
      return { slot, epoch: epochInfo && epochInfo.epoch, epochProgressPct, tps, source: ep.label };
    } catch (err) { lastErr = err; }
  }
  throw lastErr || new Error('no Solana RPC endpoints configured');
}

// ---------- GeckoTerminal: hourly pool candles (CoinGecko's DEX arm) ----------
// Keyless public API (api.geckoterminal.com/api/v2), rate-limited to
// somewhere between single digits and ~30 calls/min — so pool
// resolution is cached for a day, candles for 30 minutes (an hourly
// candle only changes once an hour anyway), and candles are fetched
// per-token ONLY when something needs them: a stop-breach judgment, or
// the failover range reconstruction above. OHLCV is per POOL: a token
// is priced by the deepest pool where it is the BASE token (a pool
// where it is only the quote would price the other side instead).
const GT_POOL_CACHE_MS = 24 * 3600_000;
const GT_CANDLE_CACHE_MS = 30 * 60_000;
const GT_NEGATIVE_CACHE_MS = 5 * 60_000; // a failure is retried in minutes, never trusted for a day
// GeckoTerminal sits behind Cloudflare. Observed 2026-12-12: the
// identical keyless calls succeed from a residential IP and fail from
// the production host's datacenter egress — a browser UA + JSON
// Accept is the standard mitigation for that class of refusal.
const GT_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  Accept: 'application/json',
};
const gtPoolCache = new Map();   // mint → { at, pool: address|null }
const gtCandleCache = new Map(); // mint → { at, candles: [...]|null }

async function gtTopPool(mint, { fetchImpl = globalThis.fetch, base = GT_BASE } = {}) {
  const hit = gtPoolCache.get(mint);
  if (hit && Date.now() - hit.at < (hit.pool ? GT_POOL_CACHE_MS : GT_NEGATIVE_CACHE_MS)) return hit.pool;
  let pool = null;
  try {
    const j = await fetchJson(fetchImpl, `${base}/networks/solana/tokens/${mint}/pools`, { headers: GT_HEADERS });
    const rows = Array.isArray(j && j.data) ? j.data : [];
    let best = -1;
    for (const p of rows) {
      const rel = p && p.relationships && p.relationships.base_token && p.relationships.base_token.data;
      if (!rel || rel.id !== `solana_${mint}`) continue; // the token must be the pool's base
      const reserve = num(p.attributes && p.attributes.reserve_in_usd != null ? Number(p.attributes.reserve_in_usd) : null) || 0;
      if (p.attributes && p.attributes.address && reserve > best) { best = reserve; pool = p.attributes.address; }
    }
  } catch { pool = null; }
  gtPoolCache.set(mint, { at: Date.now(), pool });
  return pool;
}

/**
 * Hourly candles for one Solana mint, ascending [{ts (ms), open, high,
 * low, close}] — up to `hours` of them (168 = the 7-day window the
 * desk judges against). Null when GeckoTerminal cannot resolve the
 * token to a pool or the call fails: no candles, no judgment, never a
 * fabricated series.
 */
async function geckoTerminalCandles(mint, { fetchImpl = globalThis.fetch, base = GT_BASE, hours = 168 } = {}) {
  const hit = gtCandleCache.get(mint);
  if (hit && Date.now() - hit.at < (hit.candles ? GT_CANDLE_CACHE_MS : GT_NEGATIVE_CACHE_MS)) return hit.candles;
  let candles = null;
  try {
    const pool = await gtTopPool(mint, { fetchImpl, base });
    if (pool) {
      const limit = Math.min(Math.max(Math.round(hours) || 168, 1), 1000);
      const j = await fetchJson(fetchImpl, `${base}/networks/solana/pools/${pool}/ohlcv/hour?aggregate=1&limit=${limit}&currency=usd`, { headers: GT_HEADERS });
      const list = j && j.data && j.data.attributes && Array.isArray(j.data.attributes.ohlcv_list)
        ? j.data.attributes.ohlcv_list : [];
      const rows = list
        .filter((r) => Array.isArray(r) && r.length >= 5 && num(r[0]) != null)
        .map((r) => ({ ts: r[0] * 1000, open: num(r[1]), high: num(r[2]), low: num(r[3]), close: num(r[4]) }))
        .filter((c) => c.open != null && c.high != null && c.low != null && c.close != null)
        .sort((a, b) => a.ts - b.ts);
      candles = rows.length >= 2 ? rows : null;
    }
  } catch { candles = null; }
  gtCandleCache.set(mint, { at: Date.now(), candles });
  return candles;
}

const GT_POOL_STATS_CACHE_MS = 30 * 60_000;
const gtPoolStatsCache = new Map(); // mint → { at, stats|null }

/**
 * Deepest-pool facts for one mint from the same GeckoTerminal pools
 * list gtTopPool reads (audit §2 #13: the pool answer was used only
 * to pick the deepest pool — its reserve, 24h volume, buy/sell
 * counts and age were never surfaced). Returns
 * { reserveUsd, volume24hUsd, buys24h, sells24h, poolCreatedAt,
 *   poolName } with any missing field null, or null whole when no
 * base pool resolves or the call fails — absence, never invention.
 */
async function geckoTerminalPoolStats(mint, { fetchImpl = globalThis.fetch, base = GT_BASE } = {}) {
  const hit = gtPoolStatsCache.get(mint);
  if (hit && Date.now() - hit.at < (hit.stats ? GT_POOL_STATS_CACHE_MS : GT_NEGATIVE_CACHE_MS)) return hit.stats;
  let stats = null;
  try {
    const j = await fetchJson(fetchImpl, `${base}/networks/solana/tokens/${mint}/pools`, { headers: GT_HEADERS });
    const rows = Array.isArray(j && j.data) ? j.data : [];
    let best = -1;
    let bestAttrs = null;
    for (const p of rows) {
      const rel = p && p.relationships && p.relationships.base_token && p.relationships.base_token.data;
      if (!rel || rel.id !== `solana_${mint}`) continue; // same base-token rule as gtTopPool
      const a = p && p.attributes;
      const reserve = num(a && a.reserve_in_usd != null ? Number(a.reserve_in_usd) : null) || 0;
      if (a && a.address && reserve > best) { best = reserve; bestAttrs = a; }
    }
    if (bestAttrs) {
      const tx = (bestAttrs.transactions && bestAttrs.transactions.h24) || {};
      const vol = (bestAttrs.volume_usd && bestAttrs.volume_usd.h24 != null)
        ? num(Number(bestAttrs.volume_usd.h24)) : null;
      stats = {
        reserveUsd: num(bestAttrs.reserve_in_usd != null ? Number(bestAttrs.reserve_in_usd) : null),
        volume24hUsd: vol,
        buys24h: num(tx.buys != null ? Number(tx.buys) : null),
        sells24h: num(tx.sells != null ? Number(tx.sells) : null),
        poolCreatedAt: bestAttrs.pool_created_at != null ? String(bestAttrs.pool_created_at) : null,
        poolName: bestAttrs.name != null ? String(bestAttrs.name) : null,
      };
    }
  } catch { stats = null; }
  gtPoolStatsCache.set(mint, { at: Date.now(), stats });
  return stats;
}

// ---------- RugCheck: token risk summaries + on-chain authorities ----------
// The summary endpoint (keyless; an optional RUGCHECK_API_KEY raises
// the limits) carries the normalized score, the named risks and the
// LP-lock percentage. It does NOT carry the mint/freeze authorities —
// established tokens read clean there regardless — so the authorities
// are read from the mint account itself over Solana RPC: the chain is
// the source of truth for who can still mint or freeze. Reports change
// slowly; both halves are cached for an hour per mint.
const RUG_CACHE_MS = 3600_000;
const rugCache = new Map(); // mint → { at, risk|null }

/** UvU's display bands over RugCheck's normalized score (0–100, higher = riskier). */
function rugBand(scoreNormalised) {
  if (scoreNormalised == null) return null;
  if (scoreNormalised <= 30) return 'Good';
  if (scoreNormalised <= 65) return 'Caution';
  return 'Danger';
}

async function rugcheckSummary(mint, { fetchImpl = globalThis.fetch, base = RUGCHECK_BASE, apiKey = '' } = {}) {
  const headers = apiKey ? { 'X-API-KEY': apiKey } : {};
  const j = await fetchJson(fetchImpl, `${base}/v1/tokens/${mint}/report/summary`, { headers });
  if (!j || typeof j !== 'object') throw new Error('Unexpected RugCheck payload');
  const risks = (Array.isArray(j.risks) ? j.risks : [])
    .filter((r) => r && r.name)
    .map((r) => ({ name: String(r.name), level: r.level != null ? String(r.level) : null, description: r.description != null ? String(r.description) : '' }));
  const scoreNormalised = num(j.score_normalised);
  // A zero lpLockedPct from RugCheck means UNMEASURED, not "nothing
  // is locked" (Audit50 S3: SOL's panel stated "Liquidity locked:
  // 0%" as a fact). Zero reads as no data, like any other absence.
  const lpLocked = num(j.lpLockedPct);
  return {
    scoreNormalised,
    band: rugBand(scoreNormalised),
    risks,
    topRisk: risks.length ? risks[0].name : null,
    lpLockedPct: lpLocked != null && lpLocked > 0 ? lpLocked : null,
  };
}

/** One Solana JSON-RPC call, endpoints tried in order. Throws when all fail. */
async function solanaRpcCall(endpoints, method, params, { fetchImpl = globalThis.fetch, timeoutMs = FETCH_TIMEOUT_MS } = {}) {
  let lastErr = null;
  for (const ep of endpoints || []) {
    try {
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
    } catch (err) { lastErr = err; }
  }
  throw lastErr || new Error('no Solana RPC endpoints configured');
}

/**
 * Mint/freeze authority presence from the SPL mint account itself.
 * Layout (Token + Token-2022 alike for these fields): mintAuthority
 * COption at bytes 0–4 (+32-byte key when Some), supply u64 at 36,
 * decimals at 44, isInitialized at 45, freezeAuthority COption at 46
 * (+32-byte key when Some). Returns { mintAuthority, freezeAuthority }
 * as true/false, or null when the account can't be read — unknown is
 * reported as unknown, never as "renounced".
 */
async function mintAuthorities(mint, { endpoints, fetchImpl = globalThis.fetch } = {}) {
  try {
    const result = await solanaRpcCall(endpoints, 'getAccountInfo', [mint, { encoding: 'base64' }], { fetchImpl });
    const data = result && result.value && Array.isArray(result.value.data) ? result.value.data[0] : null;
    if (!data) return null;
    const buf = Buffer.from(data, 'base64');
    if (buf.length < 82) return null;
    const mintOpt = buf.readUInt32LE(0);
    const freezeOpt = buf.readUInt32LE(46);
    if (![0, 1].includes(mintOpt) || ![0, 1].includes(freezeOpt)) return null;
    return { mintAuthority: mintOpt === 1, freezeAuthority: freezeOpt === 1 };
  } catch { return null; }
}

/**
 * The full risk picture for one mint: RugCheck summary + on-chain
 * authorities, cached an hour. Null only when BOTH halves fail — a
 * RugCheck outage still leaves the authority facts, and an RPC outage
 * still leaves the score.
 */
async function rugcheckRisk(mint, { fetchImpl = globalThis.fetch, apiKey = '', endpoints = [] } = {}) {
  const hit = rugCache.get(mint);
  if (hit && Date.now() - hit.at < (hit.risk ? RUG_CACHE_MS : GT_NEGATIVE_CACHE_MS)) return hit.risk;
  let summary = null;
  try { summary = await rugcheckSummary(mint, { fetchImpl, apiKey }); } catch { /* authorities may still answer */ }
  const auth = await mintAuthorities(mint, { endpoints, fetchImpl });
  const risk = (summary || auth) ? {
    ...(summary || { scoreNormalised: null, band: null, risks: [], topRisk: null, lpLockedPct: null }),
    mintAuthority: auth ? auth.mintAuthority : null,
    freezeAuthority: auth ? auth.freezeAuthority : null,
  } : null;
  rugCache.set(mint, { at: Date.now(), risk });
  return risk;
}

// ---------- RugCheck insider networks (the full report) ----------
// The summary above carries no insider data. The FULL report does:
// `insiderNetworks` — clusters of wallets RugCheck believes moved
// together, trade networks (wallets that traded the token together)
// and transfer networks (wallets funded from the same source).
// Each network carries a `currentHolding`, but that field is NOT a
// share of total supply: in RugCheck's own WIF report one network's
// currentHolding is 4.1× the token's whole supply, so dividing by
// supply produced impossible figures (Audit50 B1 — WIF read "still
// hold 411.9% of supply"). No still-held percentage is computed or
// claimed anywhere; the facts carried are the network count, the
// linked-wallet count, and the network types. The full report is
// heavy, so it is fetched only when a trade box opens for ONE
// token (never for the bulk badge pass) and cached six hours.
// Wording law (Eric, 2026-12-15): these are trade/transfer
// networks, never "bundlers" — a large transfer network can be an
// airdrop distribution, and the warning says so when one is huge.
const RUG_INSIDER_CACHE_MS = 6 * 3600_000;
const rugInsiderCache = new Map(); // mint → { at, insiders|null }
const rugReportCache = new Map(); // mint → { at, report|null }

/**
 * The full RugCheck report for one mint, shared by every reader of
 * it (insider networks today, holder facts below): the report is
 * heavy (~2.5 MB for a big token), so it is fetched once per mint
 * per six hours no matter how many surfaces read it. Null on
 * failure — with the last good report served instead when one
 * exists. Absence, never invention.
 */
async function fetchRugReport(mint, { fetchImpl = globalThis.fetch, base = RUGCHECK_BASE, apiKey = '' } = {}) {
  const hit = rugReportCache.get(mint);
  if (hit && Date.now() - hit.at < (hit.report ? RUG_INSIDER_CACHE_MS : GT_NEGATIVE_CACHE_MS)) return hit.report;
  const headers = apiKey ? { 'X-API-KEY': apiKey } : {};
  try {
    const report = await fetchJson(fetchImpl, `${base}/v1/tokens/${mint}/report`, { headers });
    if (!report || typeof report !== 'object') throw new Error('Unexpected RugCheck payload');
    rugReportCache.set(mint, { at: Date.now(), report });
    return report;
  } catch {
    if (hit && hit.report) return hit.report; // last good read beats silence
    rugReportCache.set(mint, { at: Date.now(), report: null });
    return null;
  }
}

const numLike = (v) => (v != null && isFinite(Number(v)) ? Number(v) : null);

/** Insider-network facts from a full RugCheck report, or null when none. */
function insiderFacts(report) {
  if (!report || typeof report !== 'object') return null;
  const nets = (Array.isArray(report.insiderNetworks) ? report.insiderNetworks : [])
    .filter((n) => n && typeof n === 'object');
  if (!nets.length) return null;
  let wallets = 0;
  let largestTransferWallets = 0;
  const types = {};
  for (const n of nets) {
    const size = numLike(n.size) || 0;
    wallets += size;
    const type = n.type != null ? String(n.type).toLowerCase() : 'unknown';
    types[type] = (types[type] || 0) + 1;
    if (type === 'transfer' && size > largestTransferWallets) largestTransferWallets = size;
  }
  // graphInsidersDetected counts the wallets in the graph, not the
  // networks — a fallback wallet total when sizes are missing.
  const graphWallets = numLike(report.graphInsidersDetected);
  return {
    networks: nets.length,
    wallets: wallets > 0 ? wallets : graphWallets,
    // Always null (Audit50 B1): currentHolding is not a share of
    // supply, so no still-held percentage exists to claim. The field
    // stays in the payload so readers keep one shape.
    stillHeldPct: null,
    types,
    largestTransferWallets: largestTransferWallets || null,
  };
}

/**
 * The pre-trade warning fragments for insider facts, in the warning
 * line's own style. Empty when there are no facts.
 */
function insiderWarningParts(facts) {
  if (!facts || !facts.networks) return [];
  const kinds = [];
  if (facts.types && facts.types.trade) kinds.push('trade');
  if (facts.types && facts.types.transfer) kinds.push('transfer');
  const kindPart = kinds.length ? ` — ${kinds.join(' and ')} networks` : '';
  const walletPart = facts.wallets != null ? `, ${Number(facts.wallets).toLocaleString('en-US')} linked wallets` : '';
  // No still-held share is ever claimed (Audit50 B1): the wording is
  // detection only — networks exist on this token, nothing about how
  // much of the supply they hold.
  const heldPart = ' detected on this token';
  const detection = `${facts.networks} insider network${facts.networks === 1 ? '' : 's'}${walletPart}${kindPart}${heldPart} (RugCheck)`;
  // Audit50 re-check S-N6: when one transfer network spans 1,000+
  // wallets, the airdrop reading LEADS the line. The facts don't
  // change; the framing does — a blue-chip's detection count must
  // not open as a risk alarm over a number that is usually a
  // distribution (RENDER read "⚠ … 19,280 linked wallets" next to a
  // Good band, the caveat trailing as a second clause).
  if (facts.largestTransferWallets != null && facts.largestTransferWallets >= 1000) {
    return [
      `one transfer network spans ${Number(facts.largestTransferWallets).toLocaleString('en-US')} wallets, a size that is often an airdrop distribution`,
      detection,
    ];
  }
  return [detection];
}

/**
 * Insider facts for one mint, or null. When the report flags
 * networks, the insiders graph is read too, to confirm the network
 * types from the graph itself; a graph failure leaves the report's
 * facts standing. Any other failure (rate limit included) serves
 * the last good facts, or null — absence, never invention. The
 * returned object carries the ready-made warning fragments and
 * badge suffix so the client renders, never computes.
 */
async function rugcheckInsiders(mint, { fetchImpl = globalThis.fetch, base = RUGCHECK_BASE, apiKey = '' } = {}) {
  const hit = rugInsiderCache.get(mint);
  if (hit && Date.now() - hit.at < (hit.insiders ? RUG_INSIDER_CACHE_MS : GT_NEGATIVE_CACHE_MS)) return hit.insiders;
  const headers = apiKey ? { 'X-API-KEY': apiKey } : {};
  const report = await fetchRugReport(mint, { fetchImpl, base, apiKey });
  if (!report) {
    if (hit && hit.insiders) return hit.insiders; // last good read beats silence
    rugInsiderCache.set(mint, { at: Date.now(), insiders: null });
    return null;
  }
  let facts = insiderFacts(report);
  if (facts) {
    try {
      const graph = await fetchJson(fetchImpl, `${base}/v1/tokens/${mint}/insiders/graph`, { headers });
      if (Array.isArray(graph) && graph.length && !facts.types.trade && !facts.types.transfer) {
        const graphTypes = {};
        for (const g of graph) {
          const type = g && g.network_type != null ? String(g.network_type).toLowerCase() : 'unknown';
          graphTypes[type] = (graphTypes[type] || 0) + 1;
        }
        facts = { ...facts, types: graphTypes };
      }
    } catch { /* enrichment only — the report's facts stand */ }
  }
  const insiders = facts ? {
    ...facts,
    warningParts: insiderWarningParts(facts),
    badgeSuffix: null, // the badge carried the still-held % — gone with it (Audit50 B1)
  } : null;
  rugInsiderCache.set(mint, { at: Date.now(), insiders });
  return insiders;
}

/**
 * Holder facts from the same full report (audit §2 #1-family: the
 * report was already fetched for the insider read; its holder table
 * was discarded). topHolders arrive largest-first with a pct each;
 * totalHolders is RugCheck's own count. top10Pct is only claimed
 * when all ten percentages are present — a partial sum would
 * understate concentration, so a gap reads as null, never as a
 * smaller number. creatorTokens is null on most established tokens
 * (RugCheck only tracks it for launchpad creators) — its count is
 * reported only when the array is actually there.
 */
function holderFacts(report) {
  if (!report || typeof report !== 'object') return null;
  const holders = (Array.isArray(report.topHolders) ? report.topHolders : [])
    .filter((h) => h && typeof h === 'object');
  // A zero totalHolders means RugCheck did not measure it, not that
  // nobody holds the token (Audit50 S3: SOL's panel stated "0
  // holders" as a fact). Zero reads as no data.
  const rawTotalHolders = numLike(report.totalHolders);
  const totalHolders = rawTotalHolders != null && rawTotalHolders > 0 ? rawTotalHolders : null;
  if (!holders.length && totalHolders == null) return null;
  const pctOf = (h) => numLike(h && h.pct);
  const top10 = holders.slice(0, 10);
  return {
    totalHolders,
    // A top holder at 0% is the same unmeasured zero (Audit50 S3):
    // top1 nulls it, and one zero in the top 10 makes the top-10
    // share unmeasurable rather than an understated sum.
    top1Pct: holders.length ? (pctOf(holders[0]) || null) : null,
    top10Pct: top10.length && top10.every((h) => { const v = pctOf(h); return v != null && v > 0; })
      ? top10.reduce((a, h) => a + pctOf(h), 0) : null,
    insiderHolders: holders.filter((h) => h.insider === true).length,
    creator: report.creator != null ? String(report.creator) : null,
    creatorTokenCount: Array.isArray(report.creatorTokens) ? report.creatorTokens.length : null,
  };
}

/** Holder facts for one mint, or null — rides the shared report fetch. */
async function rugcheckHolders(mint, opts = {}) {
  const report = await fetchRugReport(mint, opts);
  return report ? holderFacts(report) : null;
}

// ---------- Pyth: real-time oracle prices + the BTC benchmark ----------
// Hermes (hermes.pyth.network) serves the latest parsed price updates
// and updates at a past timestamp — the pair is a 24h change. As of
// 2026-12-12 Hermes answers keyless requests with 401 (verified live),
// and the legacy Pyth v2 Solana price accounts are abandoned (their
// aggregate slots sit ~190M slots behind the chain), so today this
// client normally fails and every caller falls back to CoinGecko —
// exactly the designed behavior. The wiring is complete and tested:
// the day a key is set (PYTH_API_KEY) or keyless access returns, Pyth
// becomes the benchmark with no further code. Failures are negatively
// cached for 30 minutes so a walled endpoint is not hammered.
const PYTH_FAIL_CACHE_MS = 30 * 60_000;
let pythFailAt = 0;

async function pythParsed(feedIds, atTsSec, { fetchImpl = globalThis.fetch, base = PYTH_BASE, apiKey = '' } = {}) {
  if (Date.now() - pythFailAt < PYTH_FAIL_CACHE_MS && pythFailAt > 0) {
    throw new Error('Pyth recently unreachable (negative cache)');
  }
  const qs = feedIds.map((id) => `ids[]=${id}`).join('&');
  const path = atTsSec ? `/v2/updates/price/${atTsSec}?${qs}&parsed=true` : `/v2/updates/price/latest?${qs}&parsed=true`;
  const headers = apiKey ? { authorization: `Bearer ${apiKey}` } : {};
  try {
    const j = await fetchJson(fetchImpl, `${base}${path}`, { headers });
    const parsed = Array.isArray(j && j.parsed) ? j.parsed : [];
    const out = new Map();
    for (const p of parsed) {
      const pr = p && p.price;
      const raw = pr && pr.price != null ? Number(pr.price) : null; // Hermes prints integers as strings
      if (!p || !pr || raw == null || !isFinite(raw) || typeof pr.expo !== 'number') continue;
      out.set(String(p.id).toLowerCase(), {
        price: raw * 10 ** pr.expo,
        publishTime: typeof pr.publish_time === 'number' ? pr.publish_time : null,
      });
    }
    if (!out.size) throw new Error('Pyth returned no usable prices');
    return out;
  } catch (err) {
    pythFailAt = Date.now();
    throw err;
  }
}

/** Latest Pyth prices for the feeds UvU reads. Map feedId → {price, publishTime}; empty Map on failure. */
async function pythLatest(opts = {}) {
  try { return await pythParsed([PYTH_FEEDS.bitcoin, PYTH_FEEDS.solana], null, opts); }
  catch { return new Map(); }
}

/**
 * Bitcoin's 24h % change from Pyth: latest price vs the price at
 * (now − 24h), both from Hermes. Null on any failure — the caller
 * falls back to CoinGecko's benchmark, as before Pyth existed.
 */
async function pythBtcBenchmark(opts = {}) {
  try {
    const nowSec = Math.floor(Date.now() / 1000);
    const [latest, past] = await Promise.all([
      pythParsed([PYTH_FEEDS.bitcoin], null, opts),
      pythParsed([PYTH_FEEDS.bitcoin], nowSec - 86_400, opts),
    ]);
    const a = latest.get(PYTH_FEEDS.bitcoin);
    const b = past.get(PYTH_FEEDS.bitcoin);
    if (!a || !b || !(b.price > 0)) return null;
    return ((a.price - b.price) / b.price) * 100;
  } catch { return null; }
}

// ---------- Fear & Greed: the market-mood line ----------
// Alternative.me's index (keyless): one value 0–100 + its label,
// published daily. Cached an hour server-side; null on failure and
// the desk shows its honest unavailable line instead.
const FNG_CACHE_MS = 3600_000;
let fngCache = { at: 0, value: null };
async function fearGreed({ fetchImpl = globalThis.fetch, url = FNG_URL } = {}) {
  if (fngCache.value && Date.now() - fngCache.at < FNG_CACHE_MS) return fngCache.value;
  try {
    const j = await fetchJson(fetchImpl, url);
    const row = j && Array.isArray(j.data) ? j.data[0] : null;
    const value = row ? num(row.value != null ? Number(row.value) : null) : null;
    if (!row || value == null || !row.value_classification) return null;
    const out = {
      value: Math.round(value),
      label: String(row.value_classification),
      date: row.timestamp ? new Date(Number(row.timestamp) * 1000).toISOString().slice(0, 10) : null,
    };
    fngCache = { at: Date.now(), value: out };
    return out;
  } catch { return null; }
}

/** Test-only: clear every provider cache (the suites share one process). */
function __resetFeedCaches() {
  gtPoolCache.clear();
  gtCandleCache.clear();
  gtPoolStatsCache.clear();
  rugCache.clear();
  rugInsiderCache.clear();
  rugReportCache.clear();
  fngCache = { at: 0, value: null };
  pythFailAt = 0;
}

// ---------- DexScreener launch board (gap audit Tier 0, block 6) ---
// The most-boosted Solana tokens on DexScreener right now. A boost is
// PAID promotion on DexScreener — visibility, not endorsement — and
// the client's copy says so on the board's face. Two keyless calls:
// the boosts list, then one batched pairs lookup for the live
// numbers (best pair per token by liquidity). The return value keeps
// failure and emptiness apart (Audit50 S4): null means the feed
// FAILED (callers must not cache it or call the market quiet), an
// array — possibly empty — is a real read of the board.
const DEX_BOOSTS_URL = 'https://api.dexscreener.com/token-boosts/top/v1';
async function dexBoostedLaunches(fetchImpl) {
  try {
    const res = await fetchImpl(DEX_BOOSTS_URL);
    if (!res || !res.ok) return null;
    const boosts = await res.json();
    if (!Array.isArray(boosts)) return null;
    const sol = boosts.filter((b) => b && b.chainId === 'solana' && b.tokenAddress).slice(0, 12);
    if (!sol.length) return [];
    const res2 = await fetchImpl(`https://api.dexscreener.com/latest/dex/tokens/${sol.map((b) => b.tokenAddress).join(',')}`);
    if (!res2 || !res2.ok) return null;
    const data = await res2.json();
    const pairs = data && Array.isArray(data.pairs) ? data.pairs : [];
    const bestByToken = new Map();
    for (const p of pairs) {
      if (!p || p.chainId !== 'solana' || !p.baseToken || !p.baseToken.address) continue;
      const liq = p.liquidity && p.liquidity.usd != null ? p.liquidity.usd : 0;
      const cur = bestByToken.get(p.baseToken.address);
      if (!cur || liq > (cur.liquidity && cur.liquidity.usd != null ? cur.liquidity.usd : 0)) {
        bestByToken.set(p.baseToken.address, p);
      }
    }
    return sol.map((b) => {
      const p = bestByToken.get(b.tokenAddress);
      if (!p) return null;
      return {
        address: b.tokenAddress,
        name: p.baseToken.name || b.tokenAddress,
        symbol: p.baseToken.symbol || '',
        priceUsd: numLike(p.priceUsd),
        change24h: p.priceChange && p.priceChange.h24 != null ? numLike(p.priceChange.h24) : null,
        volume24h: p.volume && p.volume.h24 != null ? numLike(p.volume.h24) : null,
        liquidityUsd: p.liquidity && p.liquidity.usd != null ? numLike(p.liquidity.usd) : null,
        boosts: b.totalAmount != null ? numLike(b.totalAmount) : null,
        url: b.url || p.url || null,
      };
    }).filter(Boolean);
  } catch { return null; }
}

module.exports = {
  __resetFeedCaches,
  TOKEN_MAP, BY_ID, BY_MINT, LLAMA_ONLY_IDS,
  dexScreenerTokens, jupiterPrices, jupiterPricesDetailed, llamaChartPrices, llamaCoin, llamaBtcBenchmark,
  buildFallbackMarkets, attachLiquidity, searchFallback, fetchSolanaStatus,
  GT_BASE, gtTopPool, geckoTerminalCandles, geckoTerminalPoolStats,
  RUGCHECK_BASE, rugBand, rugcheckSummary, mintAuthorities, rugcheckRisk, solanaRpcCall,
  insiderFacts, insiderWarningParts, rugcheckInsiders, holderFacts, rugcheckHolders, fetchRugReport, dexBoostedLaunches,
  PYTH_FEEDS, pythLatest, pythBtcBenchmark,
  fearGreed,
};
