'use strict';
/**
 * TE-1 — pro-host CoinGecko wallet client (server-side only).
 *
 * - Always the pro host for Mirror, even if other routes use the demo host.
 * - Key only in the `x-cg-pro-api-key` request header. Never in a URL, a
 *   return value, an error message or a log line.
 * - Key missing or plan not `pro` ⇒ PLAN_UNAVAILABLE, and no request is made
 *   (never falls back to the public host; spec §10).
 * - Address validated (base58 → 32 bytes) before any URL is built (§12.3).
 */
const { ENGINEER } = require('./config');
const { MirrorError, fromStatus } = require('./errors');
const { isSolanaAddress } = require('./address');

function createWalletClient({
  apiKey = process.env.COINGECKO_API_KEY || '',
  plan = (process.env.COINGECKO_API_PLAN || 'demo').toLowerCase(),
  fetchImpl = globalThis.fetch,
  timeoutMs = ENGINEER.MIRROR_REQUEST_TIMEOUT_MS,
  base = ENGINEER.MIRROR_PRO_BASE,
} = {}) {
  const unavailable = !apiKey
    ? 'no CoinGecko key configured'
    : plan !== 'pro' ? 'COINGECKO_API_PLAN is not pro' : null;

  async function getJson(pathAndQuery, { signal } = {}) {
    if (unavailable) throw new MirrorError('PLAN_UNAVAILABLE', unavailable);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    const onAbort = () => ctrl.abort();
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    const started = Date.now();
    let res;
    try {
      res = await fetchImpl(`${base}${pathAndQuery}`, {
        headers: { accept: 'application/json', 'x-cg-pro-api-key': apiKey },
        signal: ctrl.signal,
      });
    } catch (_err) {
      // Never surface the raw error: it may echo request details.
      if (signal && signal.aborted) throw new MirrorError('UPSTREAM_ERROR', 'cancelled');
      if (ctrl.signal.aborted) throw new MirrorError('UPSTREAM_ERROR', `CoinGecko did not respond within ${timeoutMs / 1000} s`);
      throw new MirrorError('UPSTREAM_ERROR', 'CoinGecko unreachable');
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    }
    if (!res.ok) throw fromStatus(res.status);
    let body;
    try { body = await res.json(); } catch (_e) { throw new MirrorError('UPSTREAM_ERROR', 'CoinGecko returned unreadable JSON'); }
    return { body, ms: Date.now() - started };
  }

  /**
   * One trades page. `from`/`to` are sent together or not at all (docs: one
   * alone is a 400). Values are unix seconds (format measured live, TE-1).
   */
  async function fetchTradesPage(address, { from, to, perPage = ENGINEER.MIRROR_PER_PAGE, cursor, includeAnomalous, signal } = {}) {
    if (!isSolanaAddress(address)) throw new MirrorError('INVALID_ADDRESS');
    if ((from == null) !== (to == null)) throw new TypeError('from and to must be sent together');
    const q = new URLSearchParams();
    if (from != null) { q.set('from', String(from)); q.set('to', String(to)); }
    q.set('per_page', String(perPage));
    if (includeAnomalous) q.set('include_anomalous', 'true');
    if (cursor != null) q.set('cursor', cursor); // URLSearchParams encodes; server decodes back byte-for-byte
    const { body, ms } = await getJson(`/onchain/networks/solana/wallets/${address}/trades?${q}`, { signal });
    if (!body || !Array.isArray(body.data) || !body.meta || !('next_cursor' in body.meta)) {
      throw new MirrorError('UPSTREAM_ERROR', 'unexpected CoinGecko payload');
    }
    return { rows: body.data, nextCursor: body.meta.next_cursor, ms };
  }

  return { available: !unavailable, unavailableReason: unavailable, fetchTradesPage, getJson };
}

module.exports = { createWalletClient };
