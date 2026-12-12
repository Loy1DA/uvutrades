'use strict';
// ONE live call: confirm CoinGecko accepts include_anomalous=true (C-2 ruling). Key from env only.
const fs = require('fs'); const path = require('path');
const { createWalletClient } = require('../mirror/client');
// Wallet under test: set WALLET_UNDER_TEST to a real address for a live run.
// The fallback is a synthetic stand-in (not a real wallet) — never hardcode a real one.
const WALLET_UNDER_TEST = process.env.WALLET_UNDER_TEST || 'Wa11etW1Wa11etW1Wa11etW1Wa11etW1Wa11etW1Wa1';
(async () => {
  const c = createWalletClient(); const to = Math.floor(Date.now() / 1000); const from = to - 7 * 86400;
  const rec = { name: 'w1-trades-7d-include-anomalous', endpoint: `/onchain/networks/solana/wallets/${WALLET_UNDER_TEST}/trades`, query: `from=${from}&to=${to}&per_page=300&include_anomalous=true`, at: new Date().toISOString() };
  try {
    const { rows, nextCursor, ms } = await c.fetchTradesPage(WALLET_UNDER_TEST, { from, to, perPage: 300, includeAnomalous: true });
    Object.assign(rec, { status: 200, ms, rows: rows.length, anomalous: rows.filter((r) => r.attributes && r.attributes.is_anomalous).length, hasNext: !!nextCursor });
  } catch (e) { Object.assign(rec, { status: 'error', error: e.reason }); }
  fs.writeFileSync(path.join(__dirname, '..', 'wallet-mirror', 'live', 'confirm-anomalous.json'), JSON.stringify(rec, null, 1));
  console.log(JSON.stringify(rec));
})();
