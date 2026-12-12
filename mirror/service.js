'use strict';
/**
 * TE-9 — per-proven-wallet fetch cache, in-flight join, progress and cancel
 * (spec §11.5, §11.8; WQ-13, WQ-24 default).
 *
 * Manual refresh only (no timers anywhere). Only READY (incl. WALLET_EMPTY)
 * and PARTIAL/CAP_REACHED results are cached for MIRROR_CACHE_SECONDS (300)
 * per proven address. PARTIAL/PAGE_FAILED and errors are NOT cached
 * (OPEN.MIRROR_CACHE_FAILED = false). Concurrent requests for one address
 * join one walk. Cancel: when the LAST waiting request leaves, the walk is
 * aborted (no further CoinGecko request) and its rows are discarded. The
 * cache and the walk are keyed by the PROVEN address only.
 *
 * get(address, {signal}) → Promise<{analysis, meta}> (§11.4), or rejects with
 *   MirrorError (no row read: PLAN_UNAVAILABLE / RATE_LIMITED / UPSTREAM_ERROR)
 *   or CancelledError (caller aborted, or the proof was cleared).
 *
 * Failover layer (2026-12-12): an optional fallbackClient (Helius) is
 * walked only when the CoinGecko walk ends in ERROR — no rows read.
 * PARTIAL CoinGecko results are never re-walked on the fallback. The
 * winning walk's source is named in meta.source.
 */
const { LOCKED, OPEN } = require('./config');
const { MirrorError } = require('./errors');
const { fetchWindow } = require('./fetchWindow');
const { normalise } = require('./normalise');
const { analyse, analysisBody } = require('./analyse');
const { META: M, STATE, REASON, SKIP_COUNT_KEYS, COUNTS, COPY } = require('./api');

class CancelledError extends Error {
  constructor() { super('cancelled'); this.name = 'CancelledError'; }
}

function createMirrorService({ client, fallbackClient = null, now = () => Date.now(), cacheMs = LOCKED.MIRROR_CACHE_SECONDS * 1000, cacheFailed = OPEN.MIRROR_CACHE_FAILED } = {}) {
  const cache = new Map();    // address → { at, outcome: {body}|{error} }
  const inflight = new Map(); // address → { promise, ctrl, waiters, progress }

  /** §11.4 meta + analysis from one finished walk. */
  function build(f, source = 'CoinGecko') {
    const n = normalise(f.rows, { capBoundaryTx: f.state === 'PARTIAL' ? f.boundaryTx : null });
    const a = analyse(n.swaps);
    const skipped = {};
    for (const k of SKIP_COUNT_KEYS) skipped[k] = (n.skipped[k] || 0) + (a.skipped[k] || 0);
    skipped.text = a.skipped.text || COPY.sellsSkipped(skipped.sellsNoBuy);
    const counts = {};
    for (const k of COUNTS) counts[k] = n.counts[k] || 0;
    const reason = f.reasonCode ? { code: f.reasonCode, text: f.reasonCode === REASON.WALLET_EMPTY ? f.reasonText : null } : null;
    const meta = {
      [M.state]: f.state === 'PARTIAL' ? STATE.PARTIAL : STATE.READY,
      [M.reason]: reason,
      [M.error]: f.reasonCode === REASON.PAGE_FAILED ? f.error : null,
      [M.window]: f.window,
      [M.range]: f.range,
      [M.cap]: f.cap || null,
      [M.rowCount]: f.rowCount,
      [M.pages]: f.pages,
      [M.swapCount]: n.swaps.length,
      [M.counts]: counts,
      [M.skipped]: skipped,
      [M.coverage]: a.coverage,
      [M.cached]: false,
      [M.cacheAgeSeconds]: null,
      [M.refreshAvailableInSeconds]: null,
      [M.cacheReason]: null,
      [M.fetchedAt]: new Date(now()).toISOString(),
      [M.source]: source,
    };
    return { analysis: analysisBody(a), meta };
  }

  async function walkWith(which, address, ctrl, progress) {
    return fetchWindow(which, address, {
      now: now(), signal: ctrl.signal,
      onProgress: (p) => { progress.pages = p.pages; progress.rows = p.rows; },
    });
  }

  async function walk(address, ctrl, progress) {
    let f;
    try {
      f = await walkWith(client, address, ctrl, progress);
    } catch (_e) {
      return { error: new MirrorError('UPSTREAM_ERROR', 'internal error') }; // never surface a raw error
    }
    if (f.state === 'ABORTED' || ctrl.signal.aborted) return { cancelled: true };
    // Failover (free-feed layer): only a walk that read NOTHING (ERROR)
    // retries on the fallback client. A PARTIAL CoinGecko report is a
    // real report — its rows were read and its honesty labels apply —
    // so it is never discarded for a second source's version.
    let source = 'CoinGecko';
    if (f.state === 'ERROR' && fallbackClient && fallbackClient.available) {
      let f2 = null;
      try { f2 = await walkWith(fallbackClient, address, ctrl, progress); } catch (_e) { f2 = null; }
      if (f2 && f2.state !== 'ABORTED' && f2.state !== 'ERROR') { f = f2; source = 'Helius'; }
      if (ctrl.signal.aborted) return { cancelled: true };
    }
    if (f.state === 'ERROR') return { error: MirrorError.from(f.error) };
    try {
      return { body: build(f, source), cacheable: f.reasonCode !== REASON.PAGE_FAILED };
    } catch (_e) {
      return { error: new MirrorError('UPSTREAM_ERROR', 'internal error') };
    }
  }

  function fromCache(hit) {
    if (hit.outcome.error) throw hit.outcome.error;
    const ageS = Math.floor((now() - hit.at) / 1000);
    const waitS = Math.ceil((cacheMs - (now() - hit.at)) / 1000);
    const { analysis, meta } = hit.outcome.body;
    return { analysis, meta: { ...meta, [M.cached]: true, [M.cacheAgeSeconds]: ageS, [M.refreshAvailableInSeconds]: waitS, [M.cacheReason]: `cached result from ${ageS} s ago — refresh available in ${waitS} s` } };
  }

  /** `address` MUST come from a verified proof. */
  function get(address, { signal } = {}) {
    if (signal && signal.aborted) return Promise.reject(new CancelledError());
    const hit = cache.get(address);
    if (hit && now() - hit.at < cacheMs) {
      try { return Promise.resolve(fromCache(hit)); } catch (e) { return Promise.reject(e); }
    }
    let job = inflight.get(address);
    if (!job) {
      const ctrl = new AbortController();
      const progress = { pages: 0, rows: 0 };
      job = { ctrl, progress, waiters: 0 };
      job.promise = walk(address, ctrl, progress).then((outcome) => {
        if (inflight.get(address) === job) inflight.delete(address);
        if (outcome.cancelled) return outcome;
        // READY / CAP_REACHED always cache. PAGE_FAILED caches only when the
        // WQ-24 switch is on. A no-row error is NEVER cached (§11.17 V-1).
        if (outcome.body && (outcome.cacheable || cacheFailed)) cache.set(address, { at: now(), outcome: { body: outcome.body } });
        return outcome;
      });
      inflight.set(address, job);
    }
    job.waiters += 1;
    return new Promise((resolve, reject) => {
      let left = false;
      const leave = () => {
        if (left) return false;
        left = true; job.waiters -= 1;
        if (signal) signal.removeEventListener('abort', onAbort);
        return true;
      };
      const onAbort = () => {
        if (!leave()) return;
        if (job.waiters === 0) { // last waiter gone: stop the walk, discard its rows
          job.ctrl.abort();
          if (inflight.get(address) === job) inflight.delete(address);
        }
        reject(new CancelledError());
      };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      job.promise.then((outcome) => {
        if (!leave()) return;
        if (outcome.cancelled) return reject(new CancelledError());
        if (outcome.error) return reject(outcome.error);
        return resolve({ analysis: outcome.body.analysis, meta: outcome.body.meta });
      });
    });
  }

  /** §11.8 — { fetching, pages, rows } for the one in-flight walk; zeros when none. Never calls CoinGecko. */
  function progress(address) {
    const job = inflight.get(address);
    return job ? { fetching: true, pages: job.progress.pages, rows: job.progress.rows } : { fetching: false, pages: 0, rows: 0 };
  }

  /**
   * Drop the cached result for `address`. Abort the in-flight walk only when
   * `abort` is true (last live proof gone — §11.17 V-2).
   */
  function forget(address, { abort = false } = {}) {
    cache.delete(address);
    if (!abort) return;
    const job = inflight.get(address);
    if (job) { job.ctrl.abort(); inflight.delete(address); }
  }

  /** Last disconnect: drop the cache and abort+discard any in-flight walk. */
  function clear(address) { forget(address, { abort: true }); }

  return { get, progress, clear, forget, _size: () => cache.size };
}

module.exports = { createMirrorService, CancelledError };
