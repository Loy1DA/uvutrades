'use strict';
/**
 * TE-3 — normalise wallet trade rows into swaps (spec §4 P3–P8, §4.1).
 *
 * P3 decimal-safe parse · P4 dedupe by id · P5 group by tx_hash, legs by li
 * P6 collapse multi-row tx into one swap [WQ-01 a1]: sold = first leg's
 *    from_token, received = last leg's to_token, USD = first leg's
 *    volume_in_usd; the hop token is never a trade.
 * P7 side = kind; traded mint = to_token (buy) / from_token (sell);
 *    both sides cash-like ⇒ skipped + counted [WQ-16 default-off].
 * P8 oldest first by (ts, block_number, li); no added tie-break [WQ-17];
 *    is_anomalous rows excluded + counted [WQ-18 default-off].
 *
 * Multi-row side [C-1, Eric 11:41 PM]: from the cash-like END — spending a
 * cash-like mint = buy, receiving one = sell; neither end cash-like ⇒
 * skipped + counted (`mixedKindTx`, spec v1.2 name); both ends ⇒ the WQ-16 cash-like
 * skip. Single-row swaps keep side = kind.
 * Legs that do not chain from→to are skipped + counted [C-4, Designer].
 * Cap boundary [C-5, Designer]: when the fetch was cut at the cap, the tx of
 * the oldest kept row may have lost its older legs; it is never collapsed —
 * skipped + counted (`capBoundaryTx`).
 */
const D = require('./decimal');
const { OPEN } = require('./config');
const { SKIP } = require('./api');

const TS_RE = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/;
const mintShort = (m) => (m && m.length > 10 ? `${m.slice(0, 4)}…${m.slice(-4)}` : m);

/** li = the id's second-to-last `_` segment (spec §2.1). */
function liOf(id) {
  const parts = String(id).split('_');
  const li = parts.length >= 3 ? parts[parts.length - 2] : '';
  if (!/^\d+$/.test(li)) throw new TypeError(`row id without li: ${String(id).slice(0, 80)}`);
  return Number(li);
}

function parseRow(row) {
  const a = row && row.attributes;
  if (!a || typeof row.id !== 'string') throw new TypeError('row without id/attributes');
  if (a.kind !== 'buy' && a.kind !== 'sell') throw new TypeError(`unknown kind ${JSON.stringify(a.kind)}`);
  if (!TS_RE.test(a.block_timestamp)) throw new TypeError(`bad block_timestamp ${JSON.stringify(a.block_timestamp)}`);
  return {
    id: row.id,
    li: liOf(row.id),
    ts: Date.parse(a.block_timestamp),
    block: a.block_number,
    tx: a.tx_hash,
    kind: a.kind,
    from: a.from_token_address,
    to: a.to_token_address,
    fromAmt: D.parse(a.from_token_amount),
    toAmt: D.parse(a.to_token_amount),
    priceFromUsd: D.parse(a.price_from_in_usd),
    priceToUsd: D.parse(a.price_to_in_usd),
    usd: D.parse(a.volume_in_usd),
    dex: a.pool_dex,
    pool: a.pool_address,
    anomalous: a.is_anomalous === true,
  };
}

function normalise(rawRows, opts = {}) {
  const cfg = { ...OPEN, ...opts };
  const cash = new Set(cfg.MIRROR_CASHLIKE_MINTS);
  const skipped = Object.fromEntries(Object.values(SKIP).map((k) => [k, 0]));
  const capTx = cfg.capBoundaryTx || null; // tx_hash of the oldest kept row when the fetch hit the cap
  const info = { rowsIn: rawRows.length, collapsedTx: 0, hopRows: 0 };

  // P4 dedupe
  const seen = new Set();
  const rows = [];
  for (const r of rawRows) {
    if (seen.has(r.id)) { skipped[SKIP.duplicateRows] += 1; continue; }
    seen.add(r.id);
    const p = parseRow(r);
    // P8 / WQ-18
    if (p.anomalous && cfg.MIRROR_EXCLUDE_ANOMALOUS) { skipped[SKIP.anomalousRows] += 1; continue; }
    rows.push(p);
  }

  // P5 group by tx, legs ordered by li
  const byTx = new Map();
  for (const p of rows) {
    if (!byTx.has(p.tx)) byTx.set(p.tx, []);
    byTx.get(p.tx).push(p);
  }

  const swaps = [];
  for (const [tx, legs] of byTx) {
    legs.sort((a, b) => a.li - b.li);
    const first = legs[0];
    const last = legs[legs.length - 1];
    const hop = legs.length > 1;
    if (capTx && tx === capTx) { skipped[SKIP.capBoundaryTx] += 1; continue; }
    let side = first.kind;
    if (hop) {
      let chained = true;
      for (let i = 1; i < legs.length; i++) if (legs[i - 1].to !== legs[i].from) chained = false;
      if (!chained) { skipped[SKIP.brokenChainTx] += 1; continue; }
      if (cfg.MIRROR_HOP_SIDE_MODE !== 'cashlike-end') throw new Error(`unknown MIRROR_HOP_SIDE_MODE ${cfg.MIRROR_HOP_SIDE_MODE}`);
      const spendsCash = cash.has(first.from);
      const getsCash = cash.has(last.to);
      if (spendsCash && getsCash) { skipped[SKIP.cashLikeSwaps] += 1; continue; }
      if (!spendsCash && !getsCash) { skipped[SKIP.mixedKindTx] += 1; continue; }
      side = spendsCash ? 'buy' : 'sell';
      info.collapsedTx += 1;
      info.hopRows += legs.length;
    }
    // P6 collapse: sold = first.from, received = last.to, USD = first leg
    const sold = first.from;
    const received = last.to;
    // P7
    const mint = side === 'buy' ? received : sold;
    const quoteMint = side === 'buy' ? sold : received;
    if (cfg.MIRROR_SKIP_CASHLIKE && cash.has(mint) && cash.has(quoteMint)) { skipped[SKIP.cashLikeSwaps] += 1; continue; }
    const qty = side === 'buy' ? last.toAmt : first.fromAmt;
    const usd = first.usd; // WQ-01 a1: first leg's volume_in_usd
    if (D.isZero(qty)) throw new TypeError(`zero traded quantity in tx ${tx.slice(0, 12)}`);
    const priceUsd = D.div(usd, qty);
    // Cross-check only (TE-3 acceptance): the row price for the traded token.
    const rowPrice = side === 'buy' ? last.priceToUsd : first.priceFromUsd;
    swaps.push({
      id: tx,
      txHash: tx,
      ts: first.ts,
      side,
      mint,
      mintShort: mintShort(mint),
      qty: D.toString(qty),
      usd: D.toString(usd),
      priceUsd: D.toString(priceUsd),
      quoteMint,
      legs: legs.map((l) => l.id),
      hop,
      dex: first.dex,
      pool: first.pool,
      anomalous: legs.some((l) => l.anomalous),
      _sort: [first.ts, first.block, first.li],
      _rowPriceUsd: D.toString(rowPrice),
    });
  }

  // P8 oldest first by (ts, block_number, li); Array.prototype.sort is stable,
  // so exact ties keep arrival order — no added tie-break [WQ-17].
  swaps.sort((a, b) => a._sort[0] - b._sort[0] || a._sort[1] - b._sort[1] || a._sort[2] - b._sort[2]);
  const priceCheck = swaps.map((s) => ({ id: s.id, hop: s.hop, derived: s.priceUsd, row: s._rowPriceUsd }));
  for (const s of swaps) { delete s._sort; delete s._rowPriceUsd; }

  const buys = swaps.filter((s) => s.side === 'buy').length;
  return {
    swaps,
    skipped,
    counts: { ...info, swaps: swaps.length, buys, sells: swaps.length - buys },
    priceCheck,
  };
}

module.exports = { normalise, mintShort, liOf, parseRow };
