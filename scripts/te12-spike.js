'use strict';
/**
 * TE-12 spike (read-only, diagnostic only — no production behaviour).
 * (i) pool OHLCV price history from CoinGecko (2 calls, key from env only)
 * (ii) per-tx fee from the public Solana RPC for the 15 sample transactions
 * Raw bodies → wallet-mirror/te12/ (gitignored); summary → te12/summary.json
 */
const fs = require('fs');
const path = require('path');
const { createWalletClient } = require('../mirror/client');
const OUT = path.join(__dirname, '..', 'wallet-mirror', 'te12');
const sample = require('../test/fixtures/wallet-trades-w1-20rows.json');
const RPC = 'https://api.mainnet-beta.solana.com'; // same public RPC server.js already uses

(async () => {
  const client = createWalletClient();
  const cg = [];
  if (!process.env.TE12_SKIP_CG) for (const [name, pool] of [['pump-fun', 'E6XovrimK7M8QXdgof1HKWRKBnk2fjQgZgtKhvCA7j23'], ['meteora', 'B9kcGT9QgjjVwTbyurvhvNiEFi6aYxupXJBFbvdDRiL9']]) {
    const p = `/onchain/networks/solana/pools/${pool}/ohlcv/hour?aggregate=1&limit=168&currency=usd`;
    const rec = { name, endpoint: p.replace(/\?.*/, ''), query: p.split('?')[1] };
    try {
      const { body, ms } = await client.getJson(p);
      fs.writeFileSync(path.join(OUT, `ohlcv-${name}.json`), JSON.stringify(body));
      const list = (body.data && body.data.attributes && body.data.attributes.ohlcv_list) || [];
      const ts = list.map((c) => c[0]);
      Object.assign(rec, { status: 200, ms, candles: list.length, firstTs: ts.length ? new Date(Math.min(...ts) * 1000).toISOString() : null, lastTs: ts.length ? new Date(Math.max(...ts) * 1000).toISOString() : null,
        spanHours: ts.length ? (Math.max(...ts) - Math.min(...ts)) / 3600 : 0, high: list.length ? Math.max(...list.map((c) => c[2])) : null, low: list.length ? Math.min(...list.map((c) => c[3])) : null,
        baseToken: body.meta && body.meta.base && body.meta.base.address, quoteToken: body.meta && body.meta.quote && body.meta.quote.address });
    } catch (e) { Object.assign(rec, { status: 'error', error: e.reason }); }
    cg.push(rec);
  }
  const txs = [...new Set(sample.data.map((r) => r.attributes.tx_hash))];
  const rpc = [];
  for (const sig of txs) {
    const started = Date.now();
    const rec = { tx: sig.slice(0, 8) };
    try {
      const res = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getTransaction', params: [sig, { encoding: 'json', maxSupportedTransactionVersion: 1, commitment: 'confirmed' }] }) });
      const j = await res.json();
      rec.http = res.status; rec.ms = Date.now() - started;
      if (j.error) rec.error = j.error.message;
      else if (!j.result) rec.error = 'null result (pruned or not found)';
      else {
        const m = j.result.meta;
        fs.writeFileSync(path.join(OUT, `tx-${sig.slice(0, 8)}.json`), JSON.stringify(j.result));
        const keys = j.result.transaction.message.accountKeys;
        rec.feeLamports = m.fee;
        rec.computeUnits = m.computeUnitsConsumed;
        rec.signatures = j.result.transaction.signatures.length;
        rec.feePayer = keys[0];
        // SOL tip-like transfers are not in meta.fee: report the fee payer's total SOL delta for context.
        rec.payerSolDeltaLamports = m.postBalances[0] - m.preBalances[0];
      }
    } catch (e) { rec.error = 'RPC unreachable'; }
    rpc.push(rec);
    await new Promise((r) => setTimeout(r, 1500)); // gentle on the public RPC
  }
  const summary = { ranAt: new Date().toISOString(), coingeckoCalls: cg.length, rpcCalls: rpc.length, cg, rpc };
  fs.writeFileSync(path.join(OUT, 'summary.json'), JSON.stringify(summary, null, 1));
  console.log(JSON.stringify(summary, null, 1));
})();
