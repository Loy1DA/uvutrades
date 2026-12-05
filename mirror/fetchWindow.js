'use strict';
/**
 * TE-2 — paging, window, cap, failures (spec §4 P1/P2, §10, §11.5).
 *
 * Window: fixed MIRROR_WINDOW_DAYS ending at `now`, from/to sent together.
 * Follows meta.next_cursor unchanged until null or MIRROR_MAX_ROWS.
 * Stops on any failure (401/403/429/5xx/timeout); keeps fetched rows.
 * No automatic retry (ENGINEER.MIRROR_RETRY_LIMIT = 0).
 * Returns { state: 'READY'|'PARTIAL'|'ERROR'|'ABORTED', rows (newest first,
 * exactly as received, cut to the cap), pages, rowCount, window,
 * range: {from,to}|null (oldest/newest block_timestamp of the rows kept),
 * reasonCode: null|WALLET_EMPTY|CAP_REACHED|PAGE_FAILED (§11.5),
 * reasonText (WALLET_EMPTY only), error? ({code,reason}: PAGE_FAILED, or the
 * whole ERROR), cap?, boundaryTx? (PARTIAL only, see normalise C-5/C-8) }.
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
  includeAnomalous = OPEN.MIRROR_REQUEST_ANOMALOUS,
  signal,
  onProgress,
} = {}) {
  const to = Math.floor(now / 1000);
  const from = to - windowDays * 86400;
  const window = { from: new Date(from * 1000).toISOString(), to: new Date(to * 1000).toISOString() };
  const maxPages = Math.ceil(maxRows / perPage) + 1; // hard stop even if upstream misbehaves
  const rows = [];
  const seenCursors = new Set();
  let cursor = null;
  let pages = 0;

  const range = () => (rows.length
    ? { from: rows[rows.length - 1].attributes.block_timestamp, to: rows[0].attributes.block_timestamp }
    : null);
  const done = (state, extra = {}) => ({ state, rows, pages, rowCount: rows.length, window, range: range(), reasonCode: null, ...extra });
  // The oldest kept row's tx may have lost older legs on an unread page.
  const boundary = () => (rows.length ? rows[rows.length - 1].attributes.tx_hash : null);
  const aborted = () => ({ state: 'ABORTED', rows: [], pages, rowCount: 0, window, range: null, reasonCode: null });
  const stopWith = (err) => (rows.length
    ? done('PARTIAL', { reasonCode: REASON.PAGE_FAILED, error: err.toJSON(), boundaryTx: boundary() })
    : done('ERROR', { error: err.toJSON() }));

  for (;;) {
    if (signal && signal.aborted) return aborted();
    let page;
    try {
      page = await client.fetchTradesPage(address, { from, to, perPage, cursor, includeAnomalous, signal });
    } catch (err) {
      if (signal && signal.aborted) return aborted();
      if (err instanceof MirrorError) return stopWith(err);
      throw err;
    }
    pages += 1;
    rows.push(...page.rows);
    if (onProgress) onProgress({ pages, rows: Math.min(rows.length, maxRows) });

    if (rows.length >= maxRows) {
      const capped = page.nextCursor != null || rows.length > maxRows;
      rows.length = Math.min(rows.length, maxRows); // newest first ⇒ keep the newest N
      if (capped) {
        const r = range();
        return done('PARTIAL', { reasonCode: REASON.CAP_REACHED, cap: { maxRows, from: r.from, to: r.to }, boundaryTx: boundary() });
      }
    }
    if (page.nextCursor == null) {
      return rows.length ? done('READY') : done('READY', { reasonCode: REASON.WALLET_EMPTY, reasonText: STATES.WALLET_EMPTY });
    }
    if (seenCursors.has(page.nextCursor) || pages >= maxPages) {
      return stopWith(new MirrorError('UPSTREAM_ERROR', 'CoinGecko paging did not end'));
    }
    seenCursors.add(page.nextCursor);
    cursor = page.nextCursor; // passed back unchanged
  }
}

module.exports = { fetchWindow };
