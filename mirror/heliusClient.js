'use strict';
/**
 * Wallet Mirror FALLBACK client — Helius parsed transaction history.
 *
 * CoinGecko /onchain is the Mirror's primary source and stays primary:
 * the service only walks this client when a CoinGecko walk produced NO
 * rows at all (an ERROR state), and only when HELIUS_API_KEY is set —
 * without the key this client reports itself unavailable and the Mirror
 * behaves exactly as it did before the fallback existed.
 *
 * The client speaks the wallet-client interface (fetchTradesPage →
 * CoinGecko-shaped rows), so fetchWindow, normalise and analyse run
 * unchanged on Helius-sourced history. Honesty rules carry over
 * identically: the same 30-day window, the same 300-row cap (one row
 * here is one swap tx, so the cap lands on swaps directly), unmatched
 * sells still counted by the ledger, everything before fees. The report
 * names its source in meta.source.
 *
 * Source differences that shape this adapter:
 *   - Helius parses txs, it does not price them. USD values come from
 *     the cash-like leg when a swap touches USDC/USDT (exact); WSOL
 *     legs price at DeFiLlama's SOL price for that day; token↔token
 *     swaps price the received token from DeFiLlama history. A swap no
 *     source can price is OMITTED (and counted in `stats.unpriced`) —
 *     never priced at a guess.
 *   - Helius token amounts are JSON numbers (already decimal-adjusted),
 *     where CoinGecko sends exact decimal strings. Amounts here are
 *     rounded to 9 dp (Solana's max mint decimals) before formatting —
 *     a fallback-grade precision, documented in docs/data-providers.md.
 *   - Multi-mint txs (more than one net mint in or out for the wallet)
 *     are skipped: the netted two-sided swap is the only shape this
 *     adapter will swear to.
 */
const { ENGINEER, RULED } = require('./config');
const { MirrorError } = require('./errors');
const { isSolanaAddress } = require('./address');

const HELIUS_BASE = 'https://api-mainnet.helius-rpc.com';
const LLAMA_BASE = 'https://coins.llama.fi';
const PAGE_LIMIT = 100;         // Helius history page size
const MAX_SCAN = 2000;          // hard stop: parsed txs scanned per wallet walk
const WSOL = 'So11111111111111111111111111111111111111112';
const STABLES = new Set(RULED.MIRROR_CASHLIKE_MINTS.filter((m) => m !== WSOL));
const CASH = new Set(RULED.MIRROR_CASHLIKE_MINTS);

/** Plain decimal string for the Mirror's decimal parser (no exponents). */
function decStr(n) {
  if (typeof n !== 'number' || !isFinite(n)) return '0';
  const r = Math.round(n * 1e9) / 1e9;
  if (r === 0) return '0';
  const s = String(r);
  if (!/[eE]/.test(s)) return s;
  const [mant, expS] = s.split(/[eE]/);
  const exp = parseInt(expS, 10);
  const neg = mant.startsWith('-');
  const digits = mant.replace('-', '').replace('.', '');
  const dotAt = (mant.replace('-', '').split('.')[0] || '').length + exp;
  let out;
  if (dotAt <= 0) out = '0.' + '0'.repeat(-dotAt) + digits;
  else if (dotAt >= digits.length) out = digits + '0'.repeat(dotAt - digits.length);
  else out = `${digits.slice(0, dotAt)}.${digits.slice(dotAt)}`;
  return (neg ? '-' : '') + out;
}

const isoNoMillis = (sec) => new Date(sec * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');

function createHeliusClient({
  apiKey = process.env.HELIUS_API_KEY || '',
  fetchImpl = globalThis.fetch,
  timeoutMs = ENGINEER.MIRROR_REQUEST_TIMEOUT_MS,
  base = HELIUS_BASE,
  llamaBase = LLAMA_BASE,
} = {}) {
  const available = Boolean(apiKey);
  const unavailableReason = available ? null : 'no Helius key configured';
  const stats = { scanned: 0, unpriced: 0, complex: 0 };
  const memo = new Map();       // address → { rows: [cgRow newest-first], coveredFrom: sec, exhausted: bool }
  const priceCache = new Map(); // `${mint}|${utcDay}` → number|null

  function heliusError(code, reason) {
    const e = new MirrorError(code);
    e.message = e.reason = reason; // name the actual source, like MirrorError.from does
    return e;
  }

  async function getJson(url, { signal } = {}) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    const onAbort = () => ctrl.abort();
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    let res;
    try {
      res = await fetchImpl(url, { headers: { accept: 'application/json' }, signal: ctrl.signal });
    } catch (_err) {
      if (signal && signal.aborted) throw heliusError('UPSTREAM_ERROR', 'cancelled');
      if (ctrl.signal.aborted) throw heliusError('UPSTREAM_ERROR', `Helius did not respond within ${timeoutMs / 1000} s`);
      throw heliusError('UPSTREAM_ERROR', 'Helius unreachable');
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    }
    if (!res.ok) {
      if (res.status === 401 || res.status === 403) throw heliusError('PLAN_UNAVAILABLE', `Helius responded ${res.status}`);
      if (res.status === 429) throw heliusError('RATE_LIMITED', 'Helius rate limit reached. Try again in a minute.');
      throw heliusError('UPSTREAM_ERROR', `Helius responded ${res.status}`);
    }
    try { return await res.json(); } catch (_e) { throw heliusError('UPSTREAM_ERROR', 'Helius returned unreadable JSON'); }
  }

  /** DeFiLlama historical USD price of a mint on a UTC day (null when unknown). */
  async function priceAt(mint, tsSec, { signal } = {}) {
    const day = new Date(tsSec * 1000).toISOString().slice(0, 10);
    const key = `${mint}|${day}`;
    if (priceCache.has(key)) return priceCache.get(key);
    let price = null;
    try {
      const coin = `solana:${mint}`;
      const j = await getJson(`${llamaBase}/prices/historical/${tsSec}/${coin}`, { signal });
      const row = j && j.coins && j.coins[coin];
      if (row && typeof row.price === 'number' && isFinite(row.price)) price = row.price;
    } catch (_e) { price = null; }
    priceCache.set(key, price);
    return price;
  }

  /**
   * One parsed swap tx → one CoinGecko-shaped row, or null when the tx
   * is not a clean two-sided wallet swap or cannot be USD-priced.
   */
  async function convertTx(tx, address, { signal } = {}) {
    if (!tx || typeof tx.signature !== 'string' || typeof tx.timestamp !== 'number') return null;
    const outs = new Map(); const ins = new Map();
    const add = (map, mint, amt) => { if (mint && typeof amt === 'number' && isFinite(amt) && amt !== 0) map.set(mint, (map.get(mint) || 0) + amt); };
    for (const t of tx.tokenTransfers || []) {
      if (t.fromUserAccount === address) add(outs, t.mint, t.tokenAmount);
      if (t.toUserAccount === address) add(ins, t.mint, t.tokenAmount);
    }
    for (const t of tx.nativeTransfers || []) {
      if (t.fromUserAccount === address) add(outs, WSOL, (t.amount || 0) / 1e9);
      if (t.toUserAccount === address) add(ins, WSOL, (t.amount || 0) / 1e9);
    }
    const net = new Map();
    for (const [m, v] of outs) net.set(m, (net.get(m) || 0) - v);
    for (const [m, v] of ins) net.set(m, (net.get(m) || 0) + v);
    const spent = [...net.entries()].filter(([, v]) => v < 0);
    const received = [...net.entries()].filter(([, v]) => v > 0);
    if (spent.length !== 1 || received.length !== 1) { stats.complex += 1; return null; }
    const [fromMint, fromNet] = spent[0];
    const [toMint, toNet] = received[0];
    const fromAmt = Math.abs(fromNet); const toAmt = toNet;

    let usd = null;
    if (STABLES.has(fromMint)) usd = fromAmt;
    else if (STABLES.has(toMint)) usd = toAmt;
    if (usd == null) {
      const pTo = await priceAt(toMint, tx.timestamp, { signal });
      if (pTo != null) usd = toAmt * pTo;
    }
    if (usd == null) {
      const pFrom = await priceAt(fromMint, tx.timestamp, { signal });
      if (pFrom != null) usd = fromAmt * pFrom;
    }
    if (usd == null || !(usd > 0)) { stats.unpriced += 1; return null; }

    const kind = CASH.has(fromMint) && !CASH.has(toMint) ? 'buy'
      : CASH.has(toMint) && !CASH.has(fromMint) ? 'sell' : 'buy';
    return {
      id: `helius_0_${tx.signature}`,
      attributes: {
        kind,
        block_timestamp: isoNoMillis(tx.timestamp),
        block_number: typeof tx.slot === 'number' ? tx.slot : 0,
        tx_hash: tx.signature,
        from_token_address: fromMint,
        to_token_address: toMint,
        from_token_amount: decStr(fromAmt),
        to_token_amount: decStr(toAmt),
        price_from_in_usd: decStr(usd / fromAmt),
        price_to_in_usd: decStr(usd / toAmt),
        volume_in_usd: decStr(usd),
        pool_dex: typeof tx.source === 'string' ? tx.source.toLowerCase() : '',
        pool_address: '',
        is_anomalous: false,
      },
    };
  }

  /** Extend the memo until it covers `fromSec` or history is exhausted. */
  async function ensureCoverage(address, fromSec, { signal } = {}) {
    let m = memo.get(address);
    // Walk boundary: a memo entry is created exactly once, when a wallet's
    // walk begins. The MAX_SCAN budget lives ON the entry (m.scanned), not
    // on the client — the client is created once at server startup, so a
    // client-wide counter starved every later wallet once 2,000 txs had
    // been scanned across ALL wallets ever served. Per-entry, each new
    // wallet walk gets its full budget; an existing entry keeps its count
    // (and its capped flag) so the memo's resume behaviour is unchanged.
    if (!m) { m = { rows: [], coveredFrom: Infinity, exhausted: false, lastSig: null, scanned: 0, capped: false }; memo.set(address, m); }
    while (!m.exhausted && m.coveredFrom > fromSec) {
      const q = new URLSearchParams({ 'api-key': apiKey, type: 'SWAP', limit: String(PAGE_LIMIT) });
      if (m.lastSig) q.set('before', m.lastSig);
      const page = await getJson(`${base}/v0/addresses/${address}/transactions?${q}`, { signal });
      if (!Array.isArray(page)) throw heliusError('UPSTREAM_ERROR', 'unexpected Helius payload');
      if (!page.length) { m.exhausted = true; break; }
      stats.scanned += page.length; // cumulative diagnostic only — never the budget
      m.scanned += page.length;
      for (const tx of page) {
        const row = await convertTx(tx, address, { signal });
        if (row) m.rows.push(row);
        if (typeof tx.timestamp === 'number' && tx.timestamp < m.coveredFrom) m.coveredFrom = tx.timestamp;
        m.lastSig = tx.signature;
      }
      if (page.length < PAGE_LIMIT) { m.exhausted = true; } // history genuinely ended
      else if (m.scanned >= MAX_SCAN) { m.exhausted = true; m.capped = true; } // budget stopped the walk short
    }
    return m;
  }

  async function fetchTradesPage(address, { from, to, perPage = ENGINEER.MIRROR_PER_PAGE, cursor, signal } = {}) {
    if (!available) throw heliusError('PLAN_UNAVAILABLE', unavailableReason);
    if (!isSolanaAddress(address)) throw new MirrorError('INVALID_ADDRESS');
    if ((from == null) !== (to == null)) throw new TypeError('from and to must be sent together');
    const started = Date.now();
    const m = await ensureCoverage(address, from != null ? from : 0, { signal });
    const inWindow = m.rows.filter((r) => {
      const ts = Date.parse(r.attributes.block_timestamp) / 1000;
      return (from == null || ts >= from) && (to == null || ts <= to);
    });
    const offset = cursor != null ? Number(cursor) : 0;
    const rows = inWindow.slice(offset, offset + perPage);
    const nextCursor = offset + perPage < inWindow.length ? String(offset + perPage) : null;
    // Honest exhaustion: when this walk's scan budget stopped it before it
    // covered the requested window, say so — fetchWindow turns this into
    // PARTIAL / CAP_REACHED instead of a READY that claims full coverage.
    // A capped walk whose scanned rows DO cover the request is not flagged:
    // nothing the caller asked for is missing.
    const scanCapped = Boolean(m.capped && m.coveredFrom > (from != null ? from : 0));
    return { rows, nextCursor, ms: Date.now() - started, scanCapped };
  }

  return { available, unavailableReason, fetchTradesPage, _stats: stats, _source: 'Helius' };
}

module.exports = { createHeliusClient, decStr };
