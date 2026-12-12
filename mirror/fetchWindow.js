'use strict';
/**
 * TE-2 — paging, window, cap, failures (spec §4 P1/P2, §10, §11.5).
 *
 * Window: fixed MIRROR_WINDOW_DAYS ending at `now`. CoinGecko rejects a
 * from/to span over 30 days (TE-1 measurements: HTTP 400), so the window
 * is walked in chunks of at most MIRROR_API_MAX_WINDOW_DAYS, newest chunk
 * first, each chunk paged by meta.next_cursor exactly as before. Chunks
 * share a boundary second, so rows are deduped by id across the walk —
 * a trade on a chunk seam is kept once. From/to are sent together on
 * every request. The walk stops at MIRROR_MAX_ROWS (the newest rows win)
 * or on any failure (401/403/429/5xx/timeout); it keeps fetched rows.
 * No automatic retry (ENGINEER.MIRROR_RETRY_LIMIT = 0).
 * Returns { state: 'READY'|'PARTIAL'|'ERROR'|'ABORTED', rows (newest first,
 * exactly as received, cut to the cap), pages, rowCount, window,
 * range: {from,to}|null (oldest/newest block_timestamp of the rows kept),
 * reasonCode: null|WALLET_EMPTY|CAP_REACHED|PAGE_FAILED (§11.5),
 * reasonText (WALLET_EMPTY only), error? ({code,reason}: PAGE_FAILED, or the
 * whole ERROR), cap?, boundaryTx? (PARTIAL only, see normalise C-5/C-8) }.
 * A page may also carry `scanCapped` (a client-side scan budget, e.g. the
 * Helius fallback's MAX_SCAN, stopped the walk before the window was
 * covered): the walk then ends PARTIAL/CAP_REACHED on that same vocabulary,
 * never READY.
 * No sentence is built here: the cap string is the FE's (§11.9).
 * ABORTED (caller's signal fired): rows are discarded, nothing is returned.
 * Anomalous rows are requested [C-2] and count toward the cap.
 * Never invents rows. `onProgress({pages, rows})` feeds GET /progress.
 */
const { LOCKED, OPEN, ENGINEER } = require('./config');
const { MirrorError, STATES } = require('./errors');
const { REASON } = require('./api');

async function fetchWindow(client, address, {
  now = Date.now(),
  windowDays = LOCKED.MIRROR_WINDOW_DAYS,
  maxRows = LOCKED.MIRROR_MAX_ROWS,
  perPage = ENGINEER.MIRROR_PER_PAGE,
  chunkDays = ENGINEER.MIRROR_API_MAX_WINDOW_DAYS,
  includeAnomalous = OPEN.MIRROR_REQUEST_ANOMALOUS,
  signal,
  onProgress,
} = {}) {
  const to = Math.floor(now / 1000);
  const from = to - windowDays * 86400;
  const window = { from: new Date(from * 1000).toISOString(), to: new Date(to * 1000).toISOString() };
  // API-legal chunks covering [from, to], newest first.
  const chunks = [];
  for (let end = to; end > from;) {
    const start = Math.max(from, end - chunkDays * 86400);
    chunks.push({ from: start, to: end });
    end = start;
  }
  const maxPages = chunks.length * (Math.ceil(maxRows / perPage) + 3); // hard stop even if upstream misbehaves (short pages and seam repeats included); repeated cursors stop the walk sooner
  const rows = [];
  const seenIds = new Set();
  let pages = 0;

  const range = () => (rows.length
    ? { from: rows[rows.length - 1].attributes.block_timestamp, to: rows[0].attributes.block_timestamp }
    : null);
  const done = (state, extra = {}) => ({ state, rows, pages, rowCount: rows.length, window, range: range(), reasonCode: null, ...extra });
  // The one capped shape (§11.5): PARTIAL + CAP_REACHED + cap fields. Used
  // for the row cap below and for a client whose own scan budget stopped
  // its walk short (page.scanCapped — the Helius fallback's MAX_SCAN).
  const cappedDone = () => {
    const r = range();
    return done('PARTIAL', { reasonCode: REASON.CAP_REACHED, cap: { maxRows, from: r ? r.from : window.from, to: r ? r.to : window.to }, boundaryTx: boundary() });
  };
  // The oldest kept row's tx may have lost older legs on an unread page.
  const boundary = () => (rows.length ? rows[rows.length - 1].attributes.tx_hash : null);
  const aborted = () => ({ state: 'ABORTED', rows: [], pages, rowCount: 0, window, range: null, reasonCode: null });
  const stopWith = (err) => (rows.length
    ? done('PARTIAL', { reasonCode: REASON.PAGE_FAILED, error: err.toJSON(), boundaryTx: boundary() })
    : done('ERROR', { error: err.toJSON() }));

  for (let ci = 0; ci < chunks.length; ci++) {
    let cursor = null;
    const seenCursors = new Set(); // cursors are only valid inside their own chunk's window
    for (;;) {
      if (signal && signal.aborted) return aborted();
      let page;
      try {
        page = await client.fetchTradesPage(address, { from: chunks[ci].from, to: chunks[ci].to, perPage, cursor, includeAnomalous, signal });
      } catch (err) {
        if (signal && signal.aborted) return aborted();
        if (err instanceof MirrorError) return stopWith(err);
        throw err;
      }
      pages += 1;
      let overflow = false;
      let added = 0;
      for (const r of page.rows) {
        const id = r && typeof r.id === 'string' && r.id ? r.id : null;
        if (id !== null) {
          if (seenIds.has(id)) continue; // chunk-seam repeat: kept once
          seenIds.add(id);
        }
        if (rows.length >= maxRows) { overflow = true; break; } // one row past the cap ⇒ the cap cut history
        rows.push(r);
        added += 1;
      }
      if (onProgress) onProgress({ pages, rows: Math.min(rows.length, maxRows) });

      if (overflow || (rows.length >= maxRows && page.nextCursor != null && added > 0)) {
        return cappedDone();
      }
      if (page.nextCursor == null) {
        // The chunk's slices are done. If the client's scan budget (not the
        // end of history) stopped the walk, the window is NOT covered:
        // report CAP_REACHED, never a READY that claims completeness.
        if (page.scanCapped) return cappedDone();
        break; // chunk exhausted → walk the next older chunk (at the cap exactly, an older row there still trips the overflow above; none anywhere ⇒ READY)
      }
      if (seenCursors.has(page.nextCursor) || pages >= maxPages) {
        return stopWith(new MirrorError('UPSTREAM_ERROR', 'CoinGecko paging did not end'));
      }
      seenCursors.add(page.nextCursor);
      cursor = page.nextCursor; // passed back unchanged
    }
  }
  return rows.length ? done('READY') : done('READY', { reasonCode: REASON.WALLET_EMPTY, reasonText: STATES.WALLET_EMPTY });
}

module.exports = { fetchWindow };
