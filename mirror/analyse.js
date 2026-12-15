'use strict';
/**
 * P9 analyse(swaps, config) — one pure function over normalised swaps
 * (spec §5–§8). Runs on the server (WQ-14 is the engineer's switch:
 * ENGINEER.MIRROR_ANALYSE_AT); the contract is the same anywhere.
 *
 * TE-6 ledger: per mint FIFO lots + blended average cost, exactly as
 *   app.js:1947-1950 (blend) and 1976-2012 (pnl, lastClose*, FIFO hold).
 *   Decimal-safe; JS Numbers only at the flag-engine boundary.
 * TE-7 flags: flags.js (paper engine's own texts).
 * TE-8 patterns + report stats via the paper engine's pure functions, and
 *   the cost column (§8): per-lot pro-rata slices, flagged vs clean,
 *   still-open list, "before fees". The report also carries the wallet's
 *   Habit Score grade (WQ-10 reversed, Eric 2026-12-15): the desk's own
 *   scoreFor over the wallet's opens — see reportFor's grade block.
 */
const D = require('./decimal');
const pe = require('./paperEngine');
const { openFlags, coverage, RUN_TYPES } = require('./flags');
const { LOCKED, OPEN, ENGINEER } = require('./config');

const DUST = D.parse('0.000000000001'); // app.js:2004/2010 lot epsilon 1e-12
const ZERO = { n: 0n, s: 0 };
const { COPY } = require('./api');
const FEES_LABEL = COPY.feesLabel;

function analyse(swaps, config = {}) {
  const cfg = { ...LOCKED, ...OPEN, ...ENGINEER, ...config };
  if (cfg.MIRROR_FEES_MODE !== 'none') throw new Error('MIRROR_FEES_MODE other than "none" is not available (WQ-06 a)');
  if (cfg.MIRROR_COST_BASIS !== 'paper-desk') throw new Error('MIRROR_COST_BASIS must be "paper-desk" (WQ-02 b)');
  if (cfg.MIRROR_PREWINDOW_MODE !== 'skip') throw new Error('MIRROR_PREWINDOW_MODE must be "skip" (WQ-03 a)');
  const scale = cfg.MIRROR_DIV_SCALE;
  const div = (a, b) => D.div(a, b, scale);

  const positions = new Map(); // mint → { qty, avg, lots:[{ts, qty, open}], openedAt }
  const view = { lastCloseByCoin: {}, lastClose: null, lastFullCloseByCoin: {} };
  const entries = [];
  const opens = []; // trade records for the cost column
  const skipped = { sellsNoBuy: 0, sellsNoTrackedBuy: 0, sellExcessParts: 0 };
  let realized = ZERO;

  for (const s of swaps) {
    const qty = D.parse(s.qty);
    const usd = D.parse(s.usd);
    const price = D.parse(s.priceUsd);
    let pos = positions.get(s.mint);

    if (s.side === 'buy') {
      // Flags BEFORE the ledger update (app.js 1934 → 1949).
      const flags = openFlags({
        ...view,
        entries,
        position: pos ? { qty: D.toNumber(pos.qty), entryPrice: D.toNumber(pos.avg) } : null,
      }, { mint: s.mint, ts: s.ts, sizeUsd: D.toNumber(usd), price: D.toNumber(price) });
      const rec = { swapId: s.id, mint: s.mint, mintShort: s.mintShort, ts: s.ts, qty, usd, consumed: ZERO, slices: [], flags, entryIndex: entries.length };
      opens.push(rec);
      if (pos) {
        // app.js:1949 blend: (qty × entry + size) / (qty + addQty)
        pos.avg = div(D.add(D.mul(pos.qty, pos.avg), usd), D.add(pos.qty, qty));
        pos.qty = D.add(pos.qty, qty);
        pos.lots.push({ ts: s.ts, qty, open: rec });
      } else {
        pos = { qty, avg: price, openedAt: s.ts, lots: [{ ts: s.ts, qty, open: rec }] };
        positions.set(s.mint, pos);
      }
      entries.push({
        ts: s.ts, type: 'open', symbol: s.mintShort, name: s.mint, sizeUsd: D.toNumber(usd), price: D.toNumber(price),
        reason: '', exitPlan: '', flags, swapId: s.id,
      });
      continue;
    }

    // ---- sell ----
    if (!pos || D.cmp(pos.qty, DUST) <= 0) { skipped.sellsNoBuy += 1; skipped.sellsNoTrackedBuy += 1; continue; }
    const qtyBefore = pos.qty;
    let sellQty = qty;
    let proceeds = usd;
    if (D.cmp(qty, qtyBefore) > 0) {
      // WQ-03 a: tracked part closes, the excess is skipped and counted.
      sellQty = qtyBefore;
      proceeds = div(D.mul(usd, sellQty), qty); // tracked part's share of the swap USD
      skipped.sellsNoBuy += 1; skipped.sellExcessParts += 1;
    }
    const pnl = D.sub(proceeds, D.mul(pos.avg, sellQty)); // app.js:1979
    const closeSizeAtEntry = D.mul(sellQty, pos.avg);       // app.js:1984
    // FIFO hold (app.js:2002-2012) + cost-column slices (§8).
    let toConsume = sellQty;
    let weighted = ZERO;
    const slices = [];
    while (D.cmp(toConsume, DUST) > 0 && pos.lots.length) {
      const lot = pos.lots[0];
      const take = D.cmp(lot.qty, toConsume) < 0 ? lot.qty : toConsume;
      weighted = D.add(weighted, D.mul(take, D.parse(String(s.ts - lot.ts))));
      slices.push({ open: lot.open, qty: take });
      lot.qty = D.sub(lot.qty, take);
      toConsume = D.sub(toConsume, take);
      if (D.cmp(lot.qty, DUST) <= 0) pos.lots.shift();
    }
    const holdMs = D.isZero(sellQty) ? s.ts - pos.openedAt : D.toNumber(div(weighted, sellQty));
    pos.qty = D.sub(pos.qty, sellQty);
    const full = D.cmp(pos.qty, DUST) <= 0;
    const sellPct = full ? 100 : D.toNumber(div(D.mul(sellQty, D.parse('100')), qtyBefore));
    const pnlNum = D.toNumber(pnl);
    const entryIndex = entries.length;
    // Per-lot pro-rata slices: slicePnl = closePnl × sliceQty ÷ sellQty; the
    // last slice takes the remainder so slices sum to the close pnl exactly.
    let allotted = ZERO;
    slices.forEach((sl, i) => {
      const sp = i === slices.length - 1 ? D.sub(pnl, allotted) : div(D.mul(pnl, sl.qty), sellQty);
      allotted = D.add(allotted, sp);
      sl.open.consumed = D.add(sl.open.consumed, sl.qty);
      sl.open.slices.push({ closeIndex: entryIndex, swapId: s.id, qty: sl.qty, pnl: sp });
    });
    realized = D.add(realized, pnl);
    view.lastCloseByCoin = { ...view.lastCloseByCoin, [s.mint]: { ts: s.ts, pnl: pnlNum, sizeUsd: D.toNumber(closeSizeAtEntry) } };
    view.lastClose = { ts: s.ts, pnl: pnlNum, sizeUsd: D.toNumber(closeSizeAtEntry) };
    if (full) {
      view.lastFullCloseByCoin = { ...view.lastFullCloseByCoin, [s.mint]: { ts: s.ts, pnl: pnlNum } };
      positions.delete(s.mint);
    }
    entries.push({
      ts: s.ts, type: 'close', symbol: s.mintShort, name: s.mint, sizeUsd: D.toNumber(proceeds), price: D.toNumber(price),
      reason: '', exitPlan: '', pnl: pnlNum, holdMs, sellPct, flags: [], swapId: s.id,
      // Close-side flags (Sold the bottom) do not run [WQ-05 off].
    });
  }

  const openLots = [];
  for (const [mint, pos] of positions) {
    for (const lot of pos.lots) openLots.push({ mint, swapId: lot.open.swapId, ts: lot.ts, qty: D.toString(lot.qty) });
  }

  const report = reportFor(entries, realized, cfg, opens);
  const costColumn = cfg.MIRROR_COST_COLUMNS === 'off' ? null : costColumnFor(opens);

  return {
    entries,
    openLots,
    skipped: { ...skipped, text: COPY.sellsSkipped(skipped.sellsNoBuy) },
    coverage: coverage(),
    report,
    costColumn,
    feesLabel: FEES_LABEL,
  };
}

/** §7 report statistics — the paper desk's own habitReport over Mirror entries. */
function reportFor(entries, realized, cfg, opens) {
  const mirrorState = { log: entries, realized: D.toNumber(realized), positions: [], cash: 0, lastCloseByCoin: {}, lastClose: null, lastFullCloseByCoin: {} };
  // WQ-10 reversed (Eric, 2026-12-15): the real scoreFor runs for the
  // Mirror too — the wallet is graded with the desk's own Habit Score.
  // The off branch remains only so tests can still pin the old shape.
  const opts = cfg.MIRROR_SHOW_SCORE ? {} : { scoreFor: () => null };
  const { r, tiltCloseTs, flagTypeOf } = pe.withState(mirrorState, (g) => {
    const tilt = g('tiltPattern')(entries);
    return { r: g('habitReport')(), tiltCloseTs: tilt ? tilt.closeTs : null, flagTypeOf: g('flagTypeOf') };
  }, opts);
  // §11.4.2: each flag type carries its receipts (open-side, oldest first); count = receipts.length.
  const receipts = new Map();
  for (const o of opens) {
    for (const flag of o.flags) {
      const t = flagTypeOf(flag);
      if (!receipts.has(t)) receipts.set(t, []);
      receipts.get(t).push({ swapId: o.swapId, ts: o.ts, mint: o.mint, mintShort: o.mintShort, side: 'buy', usd: D.toString(o.usd), flag });
    }
  }
  const flagsByType = r.flagsByType.map((f) => ({ type: f.type, count: f.count, receipts: receipts.get(f.type) || [] }));
  // Good-habit credits with receipts: the paper engine's own credit
  // detections over the same entries, grouped by type with receipts
  // like the flags above. This list carries no points — it is the
  // evidence view. The points themselves are priced by scoreFor inside
  // the grade (same caps, same tilt rule as the desk). The plan credits
  // never fire — wallet trades carry no plan — and the two that can run
  // (steady sizing, walked away) run as-is.
  const creditReceipts = new Map();
  for (const inst of pe.get('creditsFor')(entries)) {
    const e = inst.entry;
    if (!creditReceipts.has(inst.type)) creditReceipts.set(inst.type, []);
    creditReceipts.get(inst.type).push({
      swapId: e.swapId, ts: inst.ts, mint: e.name, mintShort: e.symbol,
      side: e.type === 'open' ? 'buy' : 'sell', ...inst.data,
    });
  }
  const credits = pe.get('CREDIT_TYPES')
    .filter((t) => creditReceipts.has(t))
    .map((t) => ({ type: t, count: creditReceipts.get(t).length, receipts: creditReceipts.get(t) }));
  // Career patterns (Phase 1 parity with the desk): the four patterns
  // over the part of the window OLDER than the most recent 20 swaps'
  // opens, priced at half their band price, rounded down — the same
  // half-weight rule the desk's career layer uses. These sentences are
  // the display view; the grade's careerDeductions carry the same
  // patterns as deducted lines, priced by scoreFor itself. Silent when
  // the window holds 20 or fewer opens.
  let careerPatterns = [];
  const openTsList = entries.filter((e) => e.type === 'open').map((e) => e.ts);
  if (openTsList.length > 20) {
    const windowStartTs = openTsList[openTsList.length - 20];
    const careerEntries = entries.filter((e) => e.ts < windowStartTs);
    careerPatterns = pe.withState(mirrorState, (g) => {
      const out = [];
      for (const [label, sentenceFn] of [
        ['Disposition effect', 'dispositionSentence'],
        ['Tilt window', 'tiltSentence'],
        ['Martingale escalation', 'martingaleSentence'],
        ['Pace break', 'paceSentence'],
      ]) {
        const sentence = g(sentenceFn)(careerEntries);
        if (sentence) {
          out.push({ type: label, points: Math.floor(g('patternPoints')(label, careerEntries) / 2), sentence });
        }
      }
      return out;
    });
  }
  // The grade (WQ-10 reversed, Eric 2026-12-15): the wallet's Habit
  // Score, computed by the desk's own scoreFor inside habitReport over
  // the wallet's opens in this window — same flag pricing, same credits
  // with the same caps and tilt rule, same 20-open window and half-price
  // career layer. The grade is shown WITH its evidence and the opens
  // count it rests on. Below the full 20-open window the number is the
  // engine's real number for the opens there are, labelled provisional.
  // Below scoreFor's own 3-open silence gate (1–2 opens) the gate is a
  // display policy, not a price: the same scoreFor computes the number
  // over those entries and it is shown, provisional, with its count.
  // Zero opens: no grade at all — the "no trades" read stands.
  const totalOpens = entries.filter((e) => e.type === 'open').length;
  let grade = null;
  if (cfg.MIRROR_SHOW_SCORE && totalOpens > 0) {
    let score = r.score;
    let provisional = false;
    if (score) {
      provisional = score.windowOpens < 20; // SCORE_WINDOW_OPENS in app.js
    } else if (totalOpens < 3) { // SCORE_MIN_TRADES in app.js
      score = pe.withState(mirrorState, (g) => {
        const windowOpens = entries.filter((e) => e.type === 'open').slice(-20);
        const s = g('scoreFor')(g('sliceEntries')(windowOpens), 3);
        if (s) s.windowOpens = windowOpens.length;
        return s;
      });
      provisional = true;
    }
    if (score) {
      grade = {
        value: score.value,
        provisional,
        opens: totalOpens,
        windowOpens: score.windowOpens,
        deductions: score.deductions,
        careerDeductions: score.careerDeductions || [],
        careerPoints: score.careerPoints || 0,
        // Credit lines ship as type/count/points only: scoreFor's
        // per-credit evidence is a human sentence with "$" amounts in
        // it, and the wire contract (§11.4) keeps numbers raw — the
        // evidence itself is already on the report as the credits
        // receipts list above.
        credits: score.credits.map((c) => ({ type: c.type, count: c.count, points: c.points })),
        creditPoints: score.creditPoints,
        deductionPoints: score.deductionPoints,
        uvu: r.uvu || null,
        label: FEES_LABEL,
      };
    }
  }
  const out = {
    label: 'wallet',
    trades: r.trades,
    closed: r.closed,
    wins: r.wins, losses: r.losses, flats: r.flats,
    winRate: r.winRate,
    realized: { usd: D.toString(realized), label: FEES_LABEL, source: 'Mirror closes in the window (PnL endpoint unused, WQ-19)' },
    payoffRatio: r.payoffRatio,
    flagsTotal: r.flagsTotal,
    flagsByType,
    credits,
    cleanTrades: r.cleanTrades,
    cleanStreak: r.cleanStreak,
    bestStreak: r.bestStreak,
    flipFlops: r.flipFlops,
    exitStyle: r.exitStyle,
    patterns: { disposition: r.disposition, tilt: r.tilt, martingale: r.martingale, pace: r.pace, tiltCloseTs },
    careerPatterns,
    grade,
    notRun: [
      { stat: 'Turnover', reason: 'a wallet has no starting paper account' },
      { stat: 'Plan fidelity (reasons, exit plans, trade mix, reason split)', reason: 'wallet trades carry no typed reason or exit plan' },
    ],
  };
  // The raw desk score object is NOT attached: the grade above is the
  // wire shape (raw numbers only, §11.4 contract). It is built from
  // r.score/r.uvu, so nothing the desk computed is lost.
  return out;
}

/** §8 "What each habit cost you" — shown, never scored; open-side flags only. */
function costColumnFor(opens) {
  const flagTypeOf = pe.get('flagTypeOf');
  const typesOf = (o) => new Set(o.flags.map(flagTypeOf));
  const R = (o) => o.slices.reduce((a, sl) => D.add(a, sl.pnl), ZERO);
  const row = (label, list) => {
    const settled = list.filter((o) => !D.isZero(o.consumed));
    const sum = settled.reduce((a, o) => D.add(a, R(o)), ZERO);
    return { habit: label, trades: list.length, withResult: settled.length, realizedPnlUsd: D.toString(sum), label: FEES_LABEL };
  };
  const rows = RUN_TYPES.map((t) => row(t, opens.filter((o) => typesOf(o).has(t))));
  rows.push(row('Any flag', opens.filter((o) => o.flags.length > 0)));
  const clean = row('Clean', opens.filter((o) => o.flags.length === 0)); // same test as app.js:1328
  const stillOpen = opens.filter((o) => D.isZero(o.consumed)).map((o) => ({
    swapId: o.swapId, ts: o.ts, mintShort: o.mintShort, usd: D.toString(o.usd), flags: [...typesOf(o)], note: 'still open, not counted',
  }));
  const trades = opens.map((o) => ({
    swapId: o.swapId, ts: o.ts, mintShort: o.mintShort, flagTypes: [...typesOf(o)],
    settledShare: D.toString(D.div(o.consumed, o.qty, 6)),
    realizedPnlUsd: D.isZero(o.consumed) ? null : D.toString(R(o)),
    slices: o.slices.map((sl) => ({ closeSwapId: sl.swapId, qty: D.toString(sl.qty), pnlUsd: D.toString(sl.pnl) })),
  }));
  return { rows, clean, stillOpen, trades, label: FEES_LABEL, scored: false };
}

/** §11.4: the `analysis` object on the wire. `skipped` and `coverage` live in `meta`. */
function analysisBody(a) {
  const { entries, openLots, report, costColumn, feesLabel } = a;
  return { entries, openLots, report, costColumn, feesLabel };
}

module.exports = { analyse, analysisBody };
