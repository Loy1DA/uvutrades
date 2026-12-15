'use strict';
/**
 * Long Tail hackathon entry — tiny zero-dependency server.
 *
 * - Serves the static single-page app from ./public
 * - Proxies CoinGecko market data at /api/markets so the API key stays
 *   server-side (never shipped to the browser, never committed).
 * - Serves the What's Cooking trending panel at /api/cooking (trending
 *   narratives with freshness labels, snapshot-diffed; degrades to a
 *   quiet state when the API is unreachable).
 * - If the CoinGecko API is unreachable or rate-limited, /api/markets
 *   returns clearly-marked STUB data (stubbed: true) so the app still runs.
 * - Free-feed failover layer (./feeds.js, docs/data-providers.md):
 *   CoinGecko stays PRIMARY everywhere (hackathon rule: CoinGecko data
 *   must be a core part of the product; other APIs are welcome). On a
 *   CoinGecko failure the desk falls back to DexScreener/Jupiter prices
 *   with GeckoTerminal hourly / DeFiLlama daily ranges, the Mirror can
 *   fall back to Helius (only when HELIUS_API_KEY is set), and
 *   DexScreener pair liquidity rides CoinGecko rows as a supplement.
 *   Trending has NO fallback — the last good board is served, labelled
 *   stale.
 * - Pre-submission data upgrade (also ./feeds.js): GeckoTerminal hourly
 *   candles at /api/candles (the Stop breach flag's price path),
 *   RugCheck risk summaries + on-chain authorities at /api/risk, the
 *   Pyth BTC benchmark (Hermes currently key-gated; CoinGecko serves
 *   until it answers), and the Fear & Greed mood line at /api/mood.
 *
 * Run:  node server.js        (or: npm start)
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

// ---------- tiny .env loader (no dependencies) ----------
(function loadEnv() {
  const envPath = path.join(__dirname, '.env');
  if (!fs.existsSync(envPath)) return;
  for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
})();

const PORT = process.env.PORT || 3000;
const API_KEY = process.env.COINGECKO_API_KEY || '';
const API_PLAN = (process.env.COINGECKO_API_PLAN || 'demo').toLowerCase();
const CG_BASE = API_PLAN === 'pro'
  ? 'https://pro-api.coingecko.com/api/v3'
  : 'https://api.coingecko.com/api/v3';

// Free-feed failover layer (see ./feeds.js). Helius activates only when
// its key is present in the environment — never committed, never sent
// to the browser. UVU_FEED_FORCE is a LOCAL TEST HOOK ONLY (comma list:
// markets, search, solana, mirror) that simulates a primary outage so
// each failover path can be exercised by hand; unset in production.
const feeds = require('./feeds');
const HELIUS_API_KEY = process.env.HELIUS_API_KEY || '';
// Optional keys for the supplement sources (see docs/data-providers.md).
// RugCheck works keyless without one; Pyth's Hermes currently answers
// keyless requests with 401, so its wiring stays dormant — benchmark
// falls back to CoinGecko — until a key is set or access reopens.
const RUGCHECK_API_KEY = process.env.RUGCHECK_API_KEY || '';
const PYTH_API_KEY = process.env.PYTH_API_KEY || '';
const FORCE = new Set((process.env.UVU_FEED_FORCE || '').split(',').map((s) => s.trim()).filter(Boolean));

// ---------- stub data (used ONLY when the live API fails) ----------
const STUB_MARKETS = [
  { id: 'solana', symbol: 'sol', name: 'Solana', current_price: 0, market_cap: 0, total_volume: 0, price_change_percentage_24h: 0 },
  { id: 'bitcoin', symbol: 'btc', name: 'Bitcoin', current_price: 0, market_cap: 0, total_volume: 0, price_change_percentage_24h: 0 },
  { id: 'ethereum', symbol: 'eth', name: 'Ethereum', current_price: 0, market_cap: 0, total_volume: 0, price_change_percentage_24h: 0 },
].map((c, i) => ({ ...c, market_cap_rank: i + 1, image: '' }));

// ---------- CoinGecko fetch with a short in-memory cache ----------
let cache = { at: 0, key: '', payload: null };
const CACHE_MS = 60_000; // respect public rate limits
const CG_PAGE_SIZE = 100; // CoinGecko's /coins/markets per-page maximum
const MAX_MARKETS = 100;  // widest universe /api/markets will serve (top 100 = one CoinGecko page)

async function fetchMarketsPage({ category, page, pageSize, ids }) {
  const params = new URLSearchParams({
    vs_currency: 'usd',
    order: 'market_cap_desc',
    per_page: String(pageSize),
    page: String(page),
    sparkline: 'true',
    price_change_percentage: '24h',
  });
  if (category) params.set('category', category); // e.g. "solana-ecosystem"
  if (ids) params.set('ids', ids); // specific coins, e.g. held positions / search picks

  const headers = { accept: 'application/json' };
  if (API_KEY) {
    headers[API_PLAN === 'pro' ? 'x-cg-pro-api-key' : 'x-cg-demo-api-key'] = API_KEY;
  }

  const res = await fetch(`${CG_BASE}/coins/markets?${params}`, { headers });
  if (!res.ok) throw new Error(`CoinGecko responded ${res.status}`);
  const data = await res.json();
  if (!Array.isArray(data)) throw new Error('Unexpected CoinGecko payload');
  return data;
}

// DexScreener pair liquidity rides CoinGecko rows as a supplement
// (feeds.attachLiquidity). It is best-effort: any failure leaves the
// rows exactly as CoinGecko sent them.
async function withLiquidity(payload) {
  try { await feeds.attachLiquidity(payload.markets); } catch { /* supplement only */ }
  return payload;
}

// By-id lookups ride their own small keyed cache on the same 60 s
// rhythm as the list (Audit45 S6: they used to skip the cache
// entirely, so every positions refresh burned a fresh pro-key call).
let idsCache = new Map(); // "id,id,…" -> { at, payload }
const IDS_CACHE_MAX = 50;

async function fetchMarketsPrimary({ category, perPage, ids }) {
  // By-id lookups (held coins missing from the list on screen, search
  // picks) ask CoinGecko for exactly those coins, so a position can
  // be priced — and sold — even when the screener isn't showing it.
  if (ids && ids.length) {
    const key = ids.join(',');
    const hit = idsCache.get(key);
    if (hit && Date.now() - hit.at < CACHE_MS) return { ...hit.payload, cached: true };
    const rows = await fetchMarketsPage({ ids: key, page: 1, pageSize: Math.max(ids.length, 1) });
    const bench = await resolveBenchmark(rows);
    const payload = await withLiquidity({
      stubbed: false,
      source: API_KEY ? `CoinGecko API (${API_PLAN} key)` : 'CoinGecko API (keyless public)',
      fetchedAt: new Date().toISOString(),
      markets: rows,
      benchmarkBtcChange24h: bench.value,
      benchmarkSource: bench.source,
    });
    idsCache.set(key, { at: Date.now(), payload });
    if (idsCache.size > IDS_CACHE_MAX) idsCache.delete(idsCache.keys().next().value);
    return payload;
  }
  const cacheKey = `${category}|${perPage}`;
  if (cache.payload && cache.key === cacheKey && Date.now() - cache.at < CACHE_MS) {
    return { ...cache.payload, cached: true };
  }

  // CoinGecko returns at most 100 rows per page, so a wider universe is
  // fetched as parallel pages and merged. Every page comes back in
  // market-cap order, so concatenating the pages in order preserves the
  // global order.
  const pageCount = Math.ceil(perPage / CG_PAGE_SIZE);
  const pages = await Promise.all(
    Array.from({ length: pageCount }, (_, i) =>
      fetchMarketsPage({
        category,
        page: i + 1,
        // Always a full-size page: CoinGecko paginates by the requested
        // page size, so a short last page would re-read earlier rows
        // instead of the tail. The merged slice trims the excess.
        pageSize: CG_PAGE_SIZE,
      }).then((rows) => ({ ok: true, rows }), (err) => ({ ok: false, err })),
    ),
  );
  // Page 1 is the spine: if it failed, the whole request failed and the
  // route degrades to stub data exactly as before. A later page failing
  // just truncates the universe at the rows already gathered.
  if (!pages[0].ok) throw pages[0].err;
  const merged = [];
  for (const p of pages) {
    if (!p.ok) break;
    merged.push(...p.rows);
    if (p.rows.length < CG_PAGE_SIZE) break; // upstream ran out of rows
  }

  const bench = await resolveBenchmark(merged);
  const benchValue = bench.value;
  const benchSource = bench.source;
  const payload = {
    stubbed: false,
    source: API_KEY ? `CoinGecko API (${API_PLAN} key)` : 'CoinGecko API (keyless public)',
    fetchedAt: new Date().toISOString(),
    markets: merged.slice(0, perPage),
    // The Bitcoin benchmark rides every payload so the client's
    // market-relative rules judge against the same Bitcoin in every
    // view — including the Solana-ecosystem list, which has no BTC.
    // benchmarkSource names where the number came from (Pyth when the
    // oracle answers, else CoinGecko) and the flag text prints it.
    benchmarkBtcChange24h: benchValue,
    benchmarkSource: benchSource,
  };
  await withLiquidity(payload);
  cache = { at: Date.now(), key: cacheKey, payload };
  return payload;
}

// Fallback payload (DexScreener/Jupiter prices, DeFiLlama daily ranges),
// cached on the same 60 s rhythm as the primary so an outage does not
// hammer the free feeds either. The fallback universe is the desk's
// tracked Solana token set — NOT CoinGecko's top-100 — and the payload
// says so (fallback: true + source) so the UI labels it honestly.
let fbCache = { at: 0, key: '', payload: null };
async function fetchMarketsFallback({ category, perPage, ids }) {
  const key = `${category}|${perPage}|${(ids || []).join(',')}`;
  if (fbCache.payload && fbCache.key === key && Date.now() - fbCache.at < CACHE_MS) {
    return { ...fbCache.payload, cached: true };
  }
  const rows = await feeds.buildFallbackMarkets({ ids: ids && ids.length ? ids : null });
  const pythBench = await pythBenchmark();
  const payload = {
    stubbed: false,
    fallback: true,
    source: 'DexScreener + DeFiLlama (CoinGecko unreachable)',
    fetchedAt: new Date().toISOString(),
    markets: ids && ids.length ? rows : rows.slice(0, perPage),
    benchmarkBtcChange24h: pythBench != null ? pythBench : await feeds.llamaBtcBenchmark(),
    benchmarkSource: pythBench != null ? 'Pyth' : 'DeFiLlama',
  };
  fbCache = { at: Date.now(), key, payload };
  return payload;
}

// CoinGecko primary (one retry), then the free-feed fallback, then —
// only when every source failed — the throw the route turns into the
// existing clearly-marked stub state.
async function fetchMarkets(args) {
  let primaryErr = new Error('CoinGecko forced off (UVU_FEED_FORCE test hook)');
  if (!FORCE.has('markets')) {
    try { return await fetchMarketsPrimary(args); } catch (e1) {
      try { return await fetchMarketsPrimary(args); } catch (e2) { primaryErr = e2; }
    }
  }
  try {
    const fb = await fetchMarketsFallback(args);
    console.warn(`[api] CoinGecko markets failed (${primaryErr.message}); serving free-feed fallback`);
    return fb;
  } catch (_fbErr) {
    throw primaryErr;
  }
}

// The Chasing-green benchmark: Bitcoin's 24h % change, from Pyth when
// the oracle answers (latest vs 24h-ago Hermes updates), else from
// CoinGecko exactly as before Pyth existed. The winning source is
// NAMED on the payload (benchmarkSource) and printed in the flag's
// evidence — a verdict cites where its benchmark came from. Pyth
// results cache for five minutes; failures fall through silently
// (feeds.js negatively caches a walled Hermes for 30 minutes).
let pythBenchCache = { at: 0, value: null };
async function pythBenchmark() {
  if (pythBenchCache.value != null && Date.now() - pythBenchCache.at < 5 * 60 * 1000) {
    return pythBenchCache.value;
  }
  const v = await feeds.pythBtcBenchmark({ apiKey: PYTH_API_KEY });
  if (v != null) pythBenchCache = { at: Date.now(), value: v };
  return v;
}
async function resolveBenchmark(rows) {
  const pyth = await pythBenchmark();
  if (pyth != null) return { value: pyth, source: 'Pyth' };
  return { value: await btcBenchmark(rows), source: 'CoinGecko' };
}

// Bitcoin's 24h change, tracked across fetches: learned free whenever
// a fetched list contains BTC; otherwise fetched directly (one row),
// cached for five minutes.
let btcBenchmarkCache = { at: 0, value: null };
async function btcBenchmark(merged) {
  const row = (merged || []).find((m) => m.id === 'bitcoin');
  if (row && row.price_change_percentage_24h != null) {
    btcBenchmarkCache = { at: Date.now(), value: row.price_change_percentage_24h };
    return btcBenchmarkCache.value;
  }
  if (btcBenchmarkCache.value != null && Date.now() - btcBenchmarkCache.at < 5 * 60 * 1000) {
    return btcBenchmarkCache.value;
  }
  try {
    const params = new URLSearchParams({ vs_currency: 'usd', ids: 'bitcoin', price_change_percentage: '24h' });
    const headers = { accept: 'application/json' };
    if (API_KEY) headers[API_PLAN === 'pro' ? 'x-cg-pro-api-key' : 'x-cg-demo-api-key'] = API_KEY;
    const res = await fetch(`${CG_BASE}/coins/markets?${params}`, { headers });
    if (!res.ok) throw new Error(`CoinGecko responded ${res.status}`);
    const rows = await res.json();
    const v = Array.isArray(rows) && rows[0] ? rows[0].price_change_percentage_24h : null;
    if (v != null) btcBenchmarkCache = { at: Date.now(), value: v };
  } catch { /* keep the last known benchmark (or null) */ }
  return btcBenchmarkCache.value;
}

// ---------- CoinGecko search (the long tail past the top 100) ----------
// Fallback: the tracked token set matched locally (feeds.searchFallback)
// — narrower than CoinGecko's index, and the payload's fallback flag
// makes the UI's source line say so.
let searchCache = { at: 0, key: '', payload: null };
async function fetchSearch(q) {
  if (!FORCE.has('search')) {
    try { return await fetchSearchPrimary(q); } catch (err) {
      console.warn(`[api] CoinGecko search failed (${err.message}); serving tracked-set fallback`);
    }
  }
  return { results: feeds.searchFallback(q), fallback: true };
}
async function fetchSearchPrimary(q) {
  if (searchCache.payload && searchCache.key === q && Date.now() - searchCache.at < CACHE_MS) {
    return { ...searchCache.payload, cached: true };
  }
  const headers = { accept: 'application/json' };
  if (API_KEY) headers[API_PLAN === 'pro' ? 'x-cg-pro-api-key' : 'x-cg-demo-api-key'] = API_KEY;
  const res = await fetch(`${CG_BASE}/search?query=${encodeURIComponent(q)}`, { headers });
  if (!res.ok) throw new Error(`CoinGecko responded ${res.status}`);
  const j = await res.json();
  const results = (Array.isArray(j.coins) ? j.coins : []).slice(0, 10).map((c) => ({
    id: c.id, name: c.name, symbol: c.symbol, market_cap_rank: c.market_cap_rank ?? null,
    // The coin's thumbnail rides along (audit §2 #12: /search fields
    // were stripped to four) — the results list shows the token's own
    // icon instead of bare text.
    thumb: c.thumb != null ? String(c.thumb) : null,
  }));
  const payload = { results };
  searchCache = { at: Date.now(), key: q, payload };
  return payload;
}

// ---------- Solana network: live on-chain data ----------
// Primary: the public mainnet RPC (unchanged). Fallback: the same
// JSON-RPC via Helius, only when HELIUS_API_KEY is set. The payload
// names the endpoint that answered (source) and the strip labels it.
let solanaCache = { at: 0, payload: null };
const SOLANA_ENDPOINTS = [
  { url: 'https://api.mainnet-beta.solana.com', label: 'Solana RPC (public mainnet)' },
  ...(HELIUS_API_KEY ? [{ url: `https://mainnet.helius-rpc.com/?api-key=${HELIUS_API_KEY}`, label: 'Solana RPC (Helius)' }] : []),
];
async function fetchSolana() {
  if (solanaCache.payload && Date.now() - solanaCache.at < 30_000) {
    return { ...solanaCache.payload, cached: true };
  }
  const endpoints = FORCE.has('solana') ? SOLANA_ENDPOINTS.slice(1) : SOLANA_ENDPOINTS;
  const s = await feeds.fetchSolanaStatus(endpoints);
  // Pyth SOL/USD rides along as a labelled cross-check when the oracle
  // answers; null (and unmentioned by the strip) when it doesn't.
  const pyth = await feeds.pythLatest({ apiKey: PYTH_API_KEY });
  const pythSol = pyth.get(feeds.PYTH_FEEDS.solana);
  const payload = {
    slot: s.slot, epoch: s.epoch, epochProgressPct: s.epochProgressPct != null ? s.epochProgressPct : null,
    tps: s.tps, source: s.source, fetchedAt: new Date().toISOString(),
    solPricePyth: pythSol ? pythSol.price : null,
  };
  solanaCache = { at: Date.now(), payload };
  return payload;
}

// ---------- What's Cooking: trending narratives with freshness labels ----------
// Port of the standalone scanner's approach: pull CoinGecko's trending
// surface, keep a dated snapshot of what trended, and diff against the
// previous snapshot to label how fresh each narrative is.
// Snapshots live in ./data (gitignored) — one JSON file per UTC day:
//   { day, coins: { <coinId>: <consecutive-day streak> },
//         categories: { <category name>: <streak> } }
// Freshness rule (deterministic; also documented in the README):
//   - the move already happened (24h change >= +50% for a coin, >= +15%
//     market-cap change for a category), OR a streak of >= 3 days
//       -> "Everybody's already eating"
//   - first appearance in our snapshots
//       -> "Just smelling it" — but ONLY when the snapshot record is
//       deep enough to prove it (>= 2 prior days). Snapshots live on
//       the host's ephemeral disk; after a wipe, unseen items get the
//       neutral "On the grill" and a sentence saying freshness is
//       ungraded (Audit45 N3)
//   - otherwise (seen before, still building)
//       -> "On the grill"
// Everything served here is descriptive only — what people are searching
// for, never a recommendation.
const DATA_DIR = process.env.UVU_DATA_DIR || path.join(__dirname, 'data');
let cookingCache = { at: 0, payload: null };
let launchesCache = { at: 0, payload: null };
const LAUNCHES_CACHE_MS = 5 * 60_000; // the boosts board moves slowly; be gentle

async function fetchLaunches() {
  if (launchesCache.payload && Date.now() - launchesCache.at < LAUNCHES_CACHE_MS) {
    return { ...launchesCache.payload, cached: true };
  }
  const launches = await feeds.dexBoostedLaunches(fetch);
  // A failed feed (null) is never cached and never called quiet
  // (Audit50 S4): the last good board serves stale if one exists —
  // the failure must not overwrite it — and with no good board the
  // payload says the board could not be read, so the next refresh
  // retries instead of sitting on a cached failure.
  if (launches === null) {
    if (launchesCache.payload) return { ...launchesCache.payload, stale: true };
    return {
      stubbed: false,
      quiet: false,
      failed: true,
      source: 'DexScreener unreachable — the launch board could not be read',
      fetchedAt: new Date().toISOString(),
      launches: [],
    };
  }
  const payload = {
    stubbed: false,
    quiet: launches.length === 0,
    source: 'DexScreener — most-boosted Solana tokens',
    fetchedAt: new Date().toISOString(),
    launches,
  };
  launchesCache = { at: Date.now(), payload };
  return payload;
}

/** Test-only: clear the launch-board cache (the suites share one process). */
function __resetLaunchesCache() { launchesCache = { at: 0, payload: null }; }

/** Test hook: age the cached board without dropping it (staleness). */
function __ageLaunchesCache(ms) { if (launchesCache.payload) launchesCache.at -= ms; }
const COOKING_CACHE_MS = 5 * 60_000; // trending moves slowly; be gentle on rate limits
const COIN_SATURATE_PCT = 50;
const CATEGORY_SATURATE_PCT = 15;

async function cgFetchJson(pathname) {
  const headers = { accept: 'application/json' };
  if (API_KEY) {
    headers[API_PLAN === 'pro' ? 'x-cg-pro-api-key' : 'x-cg-demo-api-key'] = API_KEY;
  }
  const res = await fetch(`${CG_BASE}${pathname}`, { headers });
  if (!res.ok) throw new Error(`CoinGecko responded ${res.status}`);
  return res.json();
}

function utcDay(offsetDays = 0) {
  return new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);
}

function readSnapshot(day) {
  try {
    return JSON.parse(fs.readFileSync(path.join(DATA_DIR, `snapshot-${day}.json`), 'utf8'));
  } catch { return null; }
}

function priorSnapshotDays(today) {
  try {
    return fs.readdirSync(DATA_DIR)
      .map((fn) => { const m = /^snapshot-(\d{4}-\d{2}-\d{2})\.json$/.exec(fn); return m ? m[1] : null; })
      .filter((d) => d && d < today)
      .sort();
  } catch { return []; }
}

function previousSnapshot(today) {
  const days = priorSnapshotDays(today);
  return days.length ? readSnapshot(days[days.length - 1]) : null;
}

function writeSnapshot(snap) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(path.join(DATA_DIR, `snapshot-${snap.day}.json`), JSON.stringify(snap, null, 2));
  } catch (err) {
    console.warn(`[cooking] snapshot write failed (${err.message}) — labels continue without history`);
  }
}

function freshnessLabel({ seenBefore, streak, changePct, saturatePct, shallowHistory = false }) {
  if (changePct != null && changePct >= saturatePct) return "Everybody's already eating";
  // Shallow history (Audit45 N3): snapshots live on the host's
  // ephemeral disk, so after a deploy or restart EVERYTHING looks
  // unseen. With fewer than 2 prior days on record, "first time in
  // our snapshots" is unverifiable — the label must not claim it.
  // The neutral label applies; the sentences say why.
  if (!seenBefore) return shallowHistory ? 'On the grill' : 'Just smelling it';
  if (streak >= 3) return "Everybody's already eating";
  return 'On the grill';
}

function moveText(changePct) {
  if (changePct == null || isNaN(changePct)) return null;
  return `${changePct >= 0 ? 'up' : 'down'} ${Math.abs(changePct).toFixed(1)}% in the last day`;
}

function buildSpecials(trending, gainersById, prev, streaks, { shallowHistory = false } = {}) {
  const cats = (Array.isArray(trending.categories) ? trending.categories : [])
    .filter((c) => c && c.name);
  const catSpecials = cats.map((c) => {
    const data = (c.data && typeof c.data === 'object') ? c.data : {};
    const mcChange = (data.market_cap_change_percentage_24h && typeof data.market_cap_change_percentage_24h === 'object')
      ? data.market_cap_change_percentage_24h.usd : null;
    const change = mcChange != null ? mcChange
      : (typeof c.market_cap_1h_change === 'number' ? c.market_cap_1h_change : null);
    const streak = streaks.categories[c.name] || 1;
    const seenBefore = Boolean(prev && prev.categories && c.name in prev.categories);
    const unverified = !seenBefore && shallowHistory; // unseen, but the record is too new to prove "first"
    const freshness = freshnessLabel({ seenBefore, streak, changePct: change, saturatePct: CATEGORY_SATURATE_PCT, shallowHistory });
    const move = moveText(change);
    const tail = unverified
      ? ' Our snapshot record is only just starting, so freshness is ungraded for now.'
      : freshness === 'Just smelling it'
        ? ' It only just appeared among the trending groups.'
        : freshness === "Everybody's already eating"
          ? ' By now it is the headline, not the rumour.'
          : ` It has been trending ${streak} day${streak === 1 ? '' : 's'} running.`;
    const count = c.coins_count != null ? c.coins_count : 'several';
    // The lead must agree with the freshness label: a first sighting is
    // a new shelf, not a crowded one. (Audit catch, 2026-12-03: the old
    // text called every shelf "getting crowded", then contradicted
    // itself with "it only just appeared" on first sightings.)
    const lead = unverified
      ? `${c.name} is on the board: ${count} coins in this group are showing up in searches`
      : freshness === 'Just smelling it'
        ? `${c.name} is a new shelf on the board: ${count} coins in this group are showing up in searches`
        : freshness === "Everybody's already eating"
          ? `${c.name} is the shelf getting crowded: ${count} coins in this group keep showing up in searches`
          : `${c.name} is filling up: ${count} coins in this group keep showing up in searches`;
    return {
      kind: 'category',
      name: `The ${c.name} Special`,
      sentence: `${lead}${move ? `, and the group as a whole is ${move}` : ''}.${tail}`,
      freshness,
      change24hPct: change != null ? change : null,
      _abs: Math.abs(change || 0),
    };
  }).sort((a, b) => b._abs - a._abs).slice(0, 2);

  const coins = (Array.isArray(trending.coins) ? trending.coins : [])
    .filter((e) => e && e.item && e.item.id && e.item.name);
  const coinSpecials = coins.slice(0, 6).map((entry) => {
    const item = entry.item;
    const fromTrending = (item.data && item.data.price_change_percentage_24h)
      ? item.data.price_change_percentage_24h.usd : null;
    const change = fromTrending != null ? fromTrending : (gainersById.get(item.id) != null ? gainersById.get(item.id) : null);
    const streak = streaks.coins[item.id] || 1;
    const seenBefore = Boolean(prev && prev.coins && item.id in prev.coins);
    const unverified = !seenBefore && shallowHistory; // unseen, but the record is too new to prove "first"
    const freshness = freshnessLabel({ seenBefore, streak, changePct: change, saturatePct: COIN_SATURATE_PCT, shallowHistory });
    const move = moveText(change);
    const label = `${item.name} (${String(item.symbol || '').toUpperCase()})`;
    let sentence;
    if (unverified) {
      sentence = `${label} is on the most-searched list${move ? `, and it is ${move}` : ''}. Our snapshot record is only just starting, so this sighting carries no freshness verdict yet — a sighting, not a story yet.`;
    } else if (freshness === 'Just smelling it') {
      sentence = `${label} appeared on the most-searched list for the first time in our snapshots${move ? `, and it is ${move}` : ''}. A first sighting is where narratives show up earliest — this is a sighting, not a story yet.`;
    } else if (freshness === "Everybody's already eating") {
      sentence = streak >= 2
        ? `${label} has been on the most-searched list ${streak} days running${move ? ` and is already ${move}` : ''}. Whatever the story is, it is already on every front page — the crowd is seated.`
        : `${label} is all over the most-searched list${move ? ` and is already ${move}` : ''}. The move happened fast and in public — the crowd is seated.`;
    } else {
      sentence = `${label} has been on the most-searched list ${streak} day${streak === 1 ? '' : 's'} in a row${move ? ` and is ${move}` : ''}. The attention is sticking around instead of passing through.`;
    }
    return {
      kind: 'coin',
      coinId: item.id,
      name: `The ${item.name} Plate`,
      sentence,
      freshness,
      change24hPct: change != null ? change : null,
      // The trending payload already carries the coin's price, market
      // cap and 24h volume in item.data — only the 24h % used to be
      // read (audit §2 #11). They ride along so the board can show
      // the numbers behind the narrative. CoinGecko prints cap and
      // volume pre-formatted ("$1,234,567"); they pass through as
      // served, never recomputed.
      price: item.data && typeof item.data.price === 'number' ? item.data.price : null,
      marketCap: item.data && item.data.market_cap != null ? String(item.data.market_cap) : null,
      totalVolume: item.data && item.data.total_volume != null ? String(item.data.total_volume) : null,
    };
  });

  return [...catSpecials, ...coinSpecials].slice(0, 4)
    .map((s) => { const { _abs, ...rest } = s; return rest; });
}

async function fetchCooking() {
  if (cookingCache.payload && Date.now() - cookingCache.at < COOKING_CACHE_MS) {
    return { ...cookingCache.payload, cached: true };
  }
  const trending = await cgFetchJson('/search/trending');
  if (!trending || typeof trending !== 'object') throw new Error('Unexpected CoinGecko payload');

  // Top gainers (from the markets list, sorted by 24h change) corroborate
  // the 24h move when a trending entry does not carry one.
  let gainersById = new Map();
  try {
    const markets = await cgFetchJson('/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=100&page=1&sparkline=false&price_change_percentage=24h');
    if (Array.isArray(markets)) {
      gainersById = new Map(markets
        .filter((c) => c.price_change_percentage_24h != null)
        .sort((a, b) => b.price_change_percentage_24h - a.price_change_percentage_24h)
        .slice(0, 25)
        .map((c) => [c.id, c.price_change_percentage_24h]));
    }
  } catch { /* gainers are corroboration only — trending alone still serves */ }

  const today = utcDay();
  const prev = previousSnapshot(today);
  // Fewer than 2 prior snapshot days = the record cannot prove a
  // "first appearance" (it may have been wiped by a redeploy).
  const shallowHistory = priorSnapshotDays(today).length < 2;
  let todaySnap = readSnapshot(today);
  if (!todaySnap) {
    const cont = prev && prev.day === utcDay(-1) ? prev : null;
    todaySnap = { day: today, coins: {}, categories: {} };
    for (const entry of trending.coins || []) {
      const id = entry && entry.item && entry.item.id;
      if (id) todaySnap.coins[id] = cont && cont.coins[id] ? cont.coins[id] + 1 : 1;
    }
    for (const c of trending.categories || []) {
      if (c && c.name) todaySnap.categories[c.name] = cont && cont.categories[c.name] ? cont.categories[c.name] + 1 : 1;
    }
    writeSnapshot(todaySnap);
  }
  const streaks = { coins: todaySnap.coins || {}, categories: todaySnap.categories || {} };

  const specials = buildSpecials(trending, gainersById, prev, streaks, { shallowHistory });
  const payload = {
    stubbed: false,
    quiet: specials.length === 0,
    source: API_KEY ? `CoinGecko trending (${API_PLAN} key)` : 'CoinGecko trending (keyless public)',
    fetchedAt: new Date().toISOString(),
    specials,
  };
  cookingCache = { at: Date.now(), payload };
  return payload;
}

// ---------- static file serving ----------
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
};
const PUBLIC_DIR = path.join(__dirname, 'public');

function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const filePath = path.join(PUBLIC_DIR, rel);
  if (!filePath.startsWith(PUBLIC_DIR) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    res.writeHead(404, { 'content-type': 'text/plain' });
    return res.end('Not found');
  }
  res.writeHead(200, { 'content-type': MIME[path.extname(filePath)] || 'application/octet-stream' });
  fs.createReadStream(filePath).pipe(res);
}

/**
 * The CoinGecko ids a /api/risk call may look up: the requested ids
 * filtered to the desk's tracked Solana tokens (feeds.BY_ID), deduped,
 * capped at 100. The tracked filter runs BEFORE the cap (Audit45 S8:
 * the old slice(0, 25) ran over the raw top-100 ids first, so tracked
 * tokens ranked below 25 — RENDER, JUP — never got their badge).
 */
function trackedRiskIds(raw) {
  const seen = new Set();
  const out = [];
  for (const s of String(raw || '').split(',')) {
    const id = s.trim().toLowerCase();
    if (!/^[a-z0-9-]+$/.test(id) || seen.has(id) || !feeds.BY_ID.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= 100) break;
  }
  return out;
}

// ---------- server ----------
// Wallet Mirror (read-only, proof-gated): all routes live under /api/mirror/
// in ./mirror/routes.js. The key stays server-side; nothing else changes.
const { createMirrorRoutes } = require('./mirror/routes');
const { createWalletClient } = require('./mirror/client');
const { createHeliusClient } = require('./mirror/heliusClient');
// Helius fallback is ACTIVE ONLY with a key in the environment. Without
// one, the Mirror is CoinGecko-only, exactly as before this layer.
const heliusClient = HELIUS_API_KEY ? createHeliusClient({ apiKey: HELIUS_API_KEY }) : null;
const mirrorRoutes = createMirrorRoutes({
  // Test hook: UVU_FEED_FORCE=mirror hands the Mirror a keyless primary
  // (PLAN_UNAVAILABLE → the walk reads nothing) so the Helius fallback
  // can be exercised locally. Never set in production.
  ...(FORCE.has('mirror') ? { client: createWalletClient({ apiKey: '', plan: 'pro' }) } : {}),
  heliusClient,
  // Proof receipts read the chain through the same RPC endpoints (and
  // the same keyed Helius fallback) as the chain-status strip.
  solanaEndpoints: SOLANA_ENDPOINTS,
});
const MIRROR_PREFIX = require('./mirror/api').ROUTES.prefix;

// Safe security headers on every response (API, Mirror and static
// alike). CSP is deliberately NOT in this set yet: the desk has not
// been proven under a content policy, and a wrong one the night
// before a submission is worse than none — CSP is a post-submission
// item (Audit45 SEC-HDRS).
const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
  'strict-transport-security': 'max-age=31536000',
};

// Last-resort guard: no single request (or stray async failure) may
// take the whole process down (Audit45 B1).
process.on('unhandledRejection', (err) => {
  console.error(`[server] unhandled rejection kept alive: ${err && err.message}`);
});

const server = http.createServer(async (req, res) => {
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
  let url;
  try {
    url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  } catch {
    // A malformed request target or Host (e.g. "GET //") used to throw
    // here; inside the async handler that became an unhandled
    // rejection and the process exited (Audit45 B1, reproduced).
    // Answer 400 and keep serving.
    res.writeHead(400, { 'content-type': 'text/plain' });
    return res.end('Bad request');
  }

  if (url.pathname.startsWith(MIRROR_PREFIX)) return mirrorRoutes.handle(req, res, url);

  if (url.pathname === '/api/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({
      ok: true, apiKeyConfigured: Boolean(API_KEY), plan: API_PLAN,
      heliusConfigured: Boolean(HELIUS_API_KEY),
      rugcheckKeyConfigured: Boolean(RUGCHECK_API_KEY),
      pythKeyConfigured: Boolean(PYTH_API_KEY),
      feedForce: [...FORCE],
    }));
  }

  if (url.pathname === '/api/solana') {
    // Live on-chain data (slot, epoch, throughput) from the public
    // Solana RPC — the chain as product data, not just a login button.
    try {
      const payload = await fetchSolana();
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify(payload));
    } catch (err) {
      console.warn(`[api] Solana RPC failed (${err.message})`);
      res.writeHead(502, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Solana RPC unreachable' }));
    }
  }

  if (url.pathname === '/api/search') {
    // CoinGecko's own search — how the screener reaches past the
    // loaded top 100 into the actual long tail.
    const q = (url.searchParams.get('q') || '').trim().slice(0, 64);
    res.writeHead(200, { 'content-type': 'application/json' });
    if (q.length < 2) return res.end(JSON.stringify({ results: [] }));
    try {
      const payload = await fetchSearch(q);
      return res.end(JSON.stringify(payload));
    } catch (err) {
      console.warn(`[api] CoinGecko search failed (${err.message})`);
      return res.end(JSON.stringify({ results: [] }));
    }
  }

  if (url.pathname === '/api/candles') {
    // Hourly GeckoTerminal candles for one tracked token — the price
    // path the Stop breach flag judges against. Resolves by CoinGecko
    // id or by symbol (the decision log keys episodes by symbol).
    // Untracked tokens and GeckoTerminal failures answer candles: null
    // — no series, no judgment, never a fabricated one.
    const idParam = (url.searchParams.get('id') || '').trim().toLowerCase();
    const symParam = (url.searchParams.get('symbol') || '').trim().toLowerCase();
    const token = feeds.BY_ID.get(idParam)
      || feeds.TOKEN_MAP.find((t) => t.symbol === symParam)
      || null;
    res.writeHead(200, { 'content-type': 'application/json' });
    if (!token) return res.end(JSON.stringify({ candles: null, reason: 'token not in the tracked set' }));
    const [candles, pool] = await Promise.all([
      feeds.geckoTerminalCandles(token.mint),
      feeds.geckoTerminalPoolStats(token.mint),
    ]);
    return res.end(JSON.stringify({
      candles,
      // Deepest-pool facts from the same GeckoTerminal answer the
      // candles came from (reserve, 24h volume, buy/sell counts) —
      // the token view's tape-lite line. Null when no pool resolves.
      pool,
      source: 'GeckoTerminal hourly candles (CoinGecko onchain)',
      resolution: 'hourly',
      fetchedAt: new Date().toISOString(),
    }));
  }

  if (url.pathname === '/api/risk') {
    // RugCheck risk summaries (+ on-chain mint/freeze authorities) for
    // the tracked tokens among the requested CoinGecko ids. A token
    // with no report is simply ABSENT from the map — the client shows
    // no badge rather than an invented one.
    const idsParam = trackedRiskIds(url.searchParams.get('ids'));
    // Insider networks ride ONLY the single-token ask — that ask is
    // the trade box's path (the bulk badge pass always asks for many
    // ids at once), and the full RugCheck report behind the insider
    // facts is heavy. One token, one ticket, one read.
    const wantInsiders = idsParam.length === 1;
    const risks = {};
    await Promise.all(idsParam.map(async (id) => {
      const token = feeds.BY_ID.get(id);
      if (!token) return;
      const risk = await feeds.rugcheckRisk(token.mint, {
        apiKey: RUGCHECK_API_KEY, endpoints: SOLANA_ENDPOINTS,
      });
      let entry = risk;
      if (wantInsiders) {
        const insiders = await feeds.rugcheckInsiders(token.mint, { apiKey: RUGCHECK_API_KEY });
        if (insiders) {
          entry = {
            ...(entry || {
              scoreNormalised: null, band: null, risks: [], topRisk: null,
              lpLockedPct: null, mintAuthority: null, freezeAuthority: null,
            }),
            insiders,
          };
        }
        // Holder facts ride the same single-token ask, parsed from
        // the same full report the insider read already fetched
        // (shared fetch in feeds.js — the report is not downloaded
        // twice). Absent report → absent facts, never invented ones.
        const holders = await feeds.rugcheckHolders(token.mint, { apiKey: RUGCHECK_API_KEY });
        if (holders) {
          entry = {
            ...(entry || {
              scoreNormalised: null, band: null, risks: [], topRisk: null,
              lpLockedPct: null, mintAuthority: null, freezeAuthority: null,
            }),
            holders,
          };
        }
      }
      if (entry) risks[id] = entry;
    }));
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({
      risks,
      source: 'RugCheck (score, risks, LP lock) + Solana RPC (mint/freeze authorities)',
      fetchedAt: new Date().toISOString(),
    }));
  }

  if (url.pathname === '/api/mood') {
    // The Fear & Greed market-mood line (Alternative.me, keyless).
    // Failure answers value: null — the desk prints its unavailable
    // line rather than guessing the market's mood.
    const mood = await feeds.fearGreed();
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({
      value: mood ? mood.value : null,
      label: mood ? mood.label : null,
      date: mood ? mood.date : null,
      source: 'Alternative.me Fear & Greed Index',
      fetchedAt: new Date().toISOString(),
    }));
  }

  if (url.pathname === '/api/markets') {
    const category = url.searchParams.get('category') || '';
    const idsParam = (url.searchParams.get('ids') || '')
      .split(',').map((s) => s.trim().toLowerCase()).filter((s) => /^[a-z0-9-]+$/.test(s)).slice(0, 25);
    const perPage = Math.min(Math.max(parseInt(url.searchParams.get('per_page') || '50', 10) || 50, 1), MAX_MARKETS);
    // Solana-ecosystem marker: the CoinGecko markets payload carries
    // no chain/ecosystem field, so membership in the desk's tracked
    // Solana set (feeds.TOKEN_MAP, id ↔ mint) is the marker. The
    // client's "Tracked Solana tokens" filter reads it — the filter
    // itself is client-side over the full loaded list, so it can
    // never silently fail the way a second server view could (a
    // failed category fetch used to leave the full list on screen,
    // indistinguishable from the filter doing nothing).
    const markSolana = (rows) => {
      for (const row of rows || []) row.solana_ecosystem = feeds.BY_ID.has(row.id);
    };
    try {
      const payload = await fetchMarkets({ category, perPage, ids: idsParam.length ? idsParam : null });
      markSolana(payload.markets);
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify(payload));
    } catch (err) {
      // Graceful degradation: clearly-marked stub data so the demo never hard-fails.
      // stubReason carries the failure (e.g. "CoinGecko responded 429") so the UI
      // can show a clean, specific message instead of a generic error.
      console.warn(`[api] CoinGecko fetch failed (${err.message}); serving STUB data`);
      markSolana(STUB_MARKETS);
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({
        stubbed: true,
        stubReason: err.message,
        source: 'STUB DATA — CoinGecko API unreachable, prices are placeholders',
        fetchedAt: new Date().toISOString(),
        markets: STUB_MARKETS,
      }));
    }
  }

  if (url.pathname === '/api/cooking') {
    try {
      const payload = await fetchCooking();
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify(payload));
    } catch (err) {
      // Graceful degradation: serve the last good reading if we have one,
      // otherwise a clean "kitchen's quiet" state — never crash the app.
      console.warn(`[cooking] trending fetch failed (${err.message})`);
      res.writeHead(200, { 'content-type': 'application/json' });
      if (cookingCache.payload) {
        return res.end(JSON.stringify({ ...cookingCache.payload, stale: true }));
      }
      return res.end(JSON.stringify({
        stubbed: false,
        quiet: true,
        source: 'CoinGecko trending unreachable — the kitchen is quiet right now',
        fetchedAt: new Date().toISOString(),
        specials: [],
      }));
    }
  }

  if (url.pathname === '/api/launches') {
    try {
      const payload = await fetchLaunches();
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify(payload));
    } catch (err) {
      // Same degradation law as the kitchen: last good reading if we
      // have one, otherwise an honest failure state (never "quiet" —
      // a dead feed is not a quiet market, Audit50 S4) — never a crash.
      console.warn(`[launches] DexScreener fetch failed (${err.message})`);
      res.writeHead(200, { 'content-type': 'application/json' });
      if (launchesCache.payload) {
        return res.end(JSON.stringify({ ...launchesCache.payload, stale: true }));
      }
      return res.end(JSON.stringify({
        stubbed: false,
        quiet: false,
        failed: true,
        source: 'DexScreener unreachable — the launch board could not be read',
        fetchedAt: new Date().toISOString(),
        launches: [],
      }));
    }
  }

  if (url.pathname === '/legal') return serveStatic(req, res, '/legal.html');

  return serveStatic(req, res, url.pathname);
});

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`Long Tail entry listening on port ${PORT}`);
    console.log(`CoinGecko: ${API_KEY ? `${API_PLAN} key configured` : 'keyless public access (rate-limited)'}`);
    console.log(`Helius fallback: ${HELIUS_API_KEY ? 'configured (Mirror + Solana RPC)' : 'inactive (no HELIUS_API_KEY)'}`);
    console.log(`RugCheck: keyless${RUGCHECK_API_KEY ? ' + API key' : ''} (risk badges + authorities) · Pyth benchmark: ${PYTH_API_KEY ? 'key set' : 'keyless attempt, CoinGecko fallback'}`);
    if (FORCE.size) console.log(`UVU_FEED_FORCE active (test hook): ${[...FORCE].join(', ')}`);
  });
}

// Clean shutdown on hosted platforms (they send SIGTERM on redeploy/scale-down).
process.on('SIGTERM', () => server.close(() => process.exit(0)));

// Test surface: the suites require() this file to drive the real
// handler and the pure helpers without binding the production port.
module.exports = { server, fetchMarketsPrimary, freshnessLabel, buildSpecials, trackedRiskIds, fetchLaunches, __resetLaunchesCache, __ageLaunchesCache };
