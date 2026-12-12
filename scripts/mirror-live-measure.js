'use strict';
/**
 * TE-1 / TE-3 live measurement (run by hand, never by tests).
 * Records every call (endpoint path, status, ms) — never the key or headers —
 * in wallet-mirror/live/calls.json and raw bodies beside it.
 * Run: COINGECKO_API_PLAN=pro node scripts/mirror-live-measure.js
 */
const fs = require('fs');
const path = require('path');
const { createWalletClient } = require('../mirror/client');
const { isSolanaAddress } = require('../mirror/address');

const OUT = path.join(__dirname, '..', 'wallet-mirror', 'live');
// Wallet under test: set WALLET_UNDER_TEST to a real address for a live run.
// The fallback is a synthetic stand-in (not a real wallet) — never hardcode a real one.
const W1 = process.env.WALLET_UNDER_TEST || 'Wa11etW1Wa11etW1Wa11etW1Wa11etW1Wa11etW1Wa1';
const client = createWalletClient();
if (!client.available) { console.log(`unavailable: ${client.unavailableReason}`); process.exit(1); }
const calls = [];

async function call(name, p) {
  const rec = { n: calls.length + 1, name, endpoint: p.replace(/\?.*$/, ''), query: (p.split('?')[1] || ''), at: new Date().toISOString() };
  try {
    const { body, ms } = await client.getJson(p);
    Object.assign(rec, { status: 200, ms });
    fs.writeFileSync(path.join(OUT, `${String(rec.n).padStart(2, '0')}-${name}.json`), JSON.stringify(body, null, 1));
    calls.push(rec);
    return body;
  } catch (e) {
    Object.assign(rec, { status: 'error', error: e.reason || 'error' });
    calls.push(rec);
    return null;
  }
}
const credits = (k) => (k ? k.current_total_monthly_calls : null);

(async () => {
  const now = Math.floor(Date.now() / 1000);
  const from = now - 7 * 86400;
  const k0 = await call('key-before', '/key');
  const t1 = await call('w1-trades-7d-unix-p1', `/onchain/networks/solana/wallets/${W1}/trades?from=${from}&to=${now}&per_page=300`);
  const k1 = await call('key-after-trades', '/key');
  let t2 = null;
  if (t1 && t1.meta.next_cursor) {
    const q = new URLSearchParams({ from: String(from), to: String(now), per_page: '300', cursor: t1.meta.next_cursor });
    t2 = await call('w1-trades-7d-unix-p2', `/onchain/networks/solana/wallets/${W1}/trades?${q}`);
  }
  const k2 = await call('key-after-p2', '/key');
  const pnl = await call('w1-pnl', `/onchain/wallets/${W1}/pnl?networks=solana&per_page=20`);
  const k3 = await call('key-after-pnl', '/key');
  const isoTo = new Date(now * 1000).toISOString().slice(0, 16);
  const isoFrom = new Date(from * 1000).toISOString().slice(0, 16);
  const iso = await call('w1-trades-7d-iso', `/onchain/networks/solana/wallets/${W1}/trades?from=${isoFrom}&to=${isoTo}&per_page=5`);
  const over = await call('w1-trades-31d-unix', `/onchain/networks/solana/wallets/${W1}/trades?from=${now - 31 * 86400}&to=${now}&per_page=5`);
  const p1 = await call('pool-meteora-trades', '/onchain/networks/solana/pools/B9kcGT9QgjjVwTbyurvhvNiEFi6aYxupXJBFbvdDRiL9/trades');
  const p2 = await call('pool-raydium-clmm-trades', '/onchain/networks/solana/pools/2ngTuP7xA581dqX9uJkGRqxmKuehY3k4SDfPebeoRG2J/trades');
  const wallets = [];
  for (const body of [p1, p2]) {
    for (const r of (body && body.data) || []) {
      const w = r.attributes.tx_from_address;
      if (w && w !== W1 && isSolanaAddress(w) && !wallets.includes(w)) { wallets.push(w); break; }
    }
  }
  // third wallet: next distinct trader from the meteora pool
  for (const r of (p1 && p1.data) || []) {
    const w = r.attributes.tx_from_address;
    if (wallets.length < 3 && w !== W1 && isSolanaAddress(w) && !wallets.includes(w)) wallets.push(w);
  }
  let i = 0;
  for (const w of wallets.slice(0, 3)) {
    i += 1;
    await call(`extra-wallet-${i}-trades`, `/onchain/networks/solana/wallets/${w}/trades?per_page=300`);
  }
  const k4 = await call('key-end', '/key');
  const summary = {
    creditsUsedByCall: {
      trades300p1: credits(k1) - credits(k0) - 1,
      trades300p2_plus_key: credits(k2) - credits(k1),
      pnl20_plus_key: credits(k3) - credits(k2),
    },
    raw: { k0: credits(k0), k1: credits(k1), k2: credits(k2), k3: credits(k3), k4: credits(k4) },
    w1p1Rows: t1 ? t1.data.length : null,
    w1p2Rows: t2 ? t2.data.length : null,
    isoOk: Boolean(iso), over30Ok: Boolean(over),
    wallets: wallets.slice(0, 3),
  };
  fs.writeFileSync(path.join(OUT, 'calls.json'), JSON.stringify({ calls, summary }, null, 1));
  console.log(JSON.stringify({ calls: calls.map((c) => [c.n, c.name, c.status, c.ms, c.error]), summary }, null, 1));
})();
