'use strict';
/**
 * TE-7 — per-trade flag port (spec §6). Flags 1–5 run with the Paper Desk's
 * own computeOpenFlags (exact texts, same constants: see paperEngine.js);
 * flags 6–10 never run on wallet data and are reported in `coverage` as
 * "not available on wallet data", never as a clean result.
 */
const pe = require('./paperEngine');

const RUN_TYPES = Object.freeze(['Revenge trades', 'Rapid re-entries', 'Sizing up after a loss', 'Sizing up after a win', 'Averaging down']);
const OFF = Object.freeze([
  { type: 'Stop breach', wq: null, reason: "Needs the position's stored stop plan judged against the hourly candle path (the desk runs the same detector over GeckoTerminal candles); wallet trades carry no exit plan, so there is no stop to breach." },
  { type: 'Bought the top', wq: 'WQ-05', reason: "Needs the token's 7-day high at the time of the buy; wallet trades carry no price series." },
  { type: 'Sold the bottom', wq: 'WQ-05', reason: "Needs the token's 7-day low at the time of the sell; wallet trades carry no price series." },
  { type: 'Chasing green', wq: 'WQ-05', reason: "Needs the token's and Bitcoin's 24h change at the time of the trade; neither is in wallet data." },
  { type: 'Herd checks', wq: null, reason: 'Needs the trending list at the time of the trade; no point-in-time trending series by mint exists.' },
  { type: 'Oversized positions', wq: 'WQ-07', reason: "Needs the account's total equity; a wallet's cash and other holdings are not in the data." },
]);
const NOT_AVAILABLE = 'not available on wallet data';

function coverage() {
  const total = pe.get('FLAG_TYPES').length;
  return {
    flagTypesRun: RUN_TYPES.length,
    flagTypesTotal: total,
    line: `checks run: ${RUN_TYPES.length} of ${total} flag types`,
    run: RUN_TYPES.slice(),
    off: OFF.map((o) => ({ ...o, status: NOT_AVAILABLE })),
  };
}

/**
 * Open-side flags for one buy, computed BEFORE the ledger update (app.js
 * 1934 → 1949). `view` = { lastCloseByCoin, lastClose, lastFullCloseByCoin,
 * entries, position: {qty, entryPrice} | null } with JS Numbers (flag-engine
 * boundary). `entries` is the running entry list, handed to the engine as
 * its log: since the Phase 1 severity bands the Averaging-down flag counts
 * prior adds from the log, exactly as the desk counts them from its own.
 */
function openFlags(view, { mint, ts, sizeUsd, price }) {
  const state = {
    log: view.entries || [], cash: 0, realized: 0,
    lastCloseByCoin: view.lastCloseByCoin,
    lastClose: view.lastClose,
    lastFullCloseByCoin: view.lastFullCloseByCoin,
    positions: view.position ? [{ coinId: mint, qty: view.position.qty, entryPrice: view.position.entryPrice, lots: [] }] : [],
  };
  const coin = { id: mint, current_price: price, price_change_percentage_24h: null };
  return pe.withState(state, (g) => {
    const flags = g('computeOpenFlags')(coin, ts, sizeUsd);
    const flagTypeOf = g('flagTypeOf');
    // Belt and braces: an OFF type can never leak through as a flag.
    return flags.filter((f) => RUN_TYPES.includes(flagTypeOf(f)));
  });
}

module.exports = { openFlags, coverage, RUN_TYPES, OFF, NOT_AVAILABLE };
