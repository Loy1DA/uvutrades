'use strict';
// Offline analysis of the recorded live bodies (no network).
const fs = require('fs');
const path = require('path');
const { normalise } = require('../mirror/normalise');
const D = require('../mirror/decimal');
const dir = path.join(__dirname, '..', 'wallet-mirror', 'live');
const f = (n) => JSON.parse(fs.readFileSync(path.join(dir, n)));
const sets = {
  w1: [...f('02-w1-trades-7d-unix-p1.json').data, ...f('04-w1-trades-7d-unix-p2.json').data],
  x1: f('12-extra-wallet-1-trades.json').data,
  x2: f('13-extra-wallet-2-trades.json').data,
  x3: f('14-extra-wallet-3-trades.json').data,
};
const out = {};
for (const [k, rows] of Object.entries(sets)) {
  const pool = new Map(); let viol = 0; const kinds = {}; const dex = {};
  for (const r of rows) {
    const a = r.attributes;
    kinds[a.kind] = (kinds[a.kind] || 0) + 1; dex[a.pool_dex] = (dex[a.pool_dex] || 0) + 1;
    const m = a.kind === 'buy' ? a.to_token_address : a.from_token_address;
    if (pool.has(a.pool_address) && pool.get(a.pool_address) !== m) viol++;
    pool.set(a.pool_address, m);
  }
  const tx = new Map();
  for (const r of rows) { const a = r.attributes; if (!tx.has(a.tx_hash)) tx.set(a.tx_hash, []); tx.get(a.tx_hash).push(r); }
  const multi = [...tx.values()].filter((v) => v.length > 1);
  const sizes = {}; multi.forEach((v) => { sizes[v.length] = (sizes[v.length] || 0) + 1; });
  let n; let err = null;
  try { n = normalise(rows); } catch (e) { err = e.message; }
  let maxRelSingle = '0'; let singleOver1e9 = 0; let maxRelHop = '0';
  if (n) for (const c of n.priceCheck) {
    const rel = D.div(D.abs(D.sub(D.parse(c.derived), D.parse(c.row))), D.parse(c.row), 20);
    if (c.hop) { if (D.cmp(rel, D.parse(maxRelHop)) > 0) maxRelHop = D.toString(rel); continue; }
    if (D.cmp(rel, D.parse(maxRelSingle)) > 0) maxRelSingle = D.toString(rel);
    if (D.cmp(rel, D.parse('0.000000001')) > 0) singleOver1e9++;
  }
  out[k] = {
    rows: rows.length, span: [rows[rows.length - 1].attributes.block_timestamp, rows[0].attributes.block_timestamp],
    kinds, dex, pools: pool.size, kindRuleViolations: viol, multiTx: multi.length, sizes,
    anomalous: rows.filter((r) => r.attributes.is_anomalous).length,
    normaliseError: err, counts: n && n.counts, skipped: n && n.skipped, maxRelSingle, singleOver1e9, maxRelHop,
  };
}
const iso = f('08-w1-trades-7d-iso.json');
out.iso = { rows: iso.data.length, first: iso.data[0] && iso.data[0].attributes.block_timestamp, unixFirst: sets.w1[0].attributes.block_timestamp };
fs.writeFileSync(path.join(dir, 'analysis.json'), JSON.stringify(out, null, 1));
console.log(JSON.stringify(out, null, 1));
