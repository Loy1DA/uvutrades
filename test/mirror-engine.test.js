'use strict';
/**
 * Wallet Mirror engine tests: TE-5 proof + routes, TE-6 ledger, TE-7 flag
 * parity with the real paper desk, TE-8 report/cost column, TE-9 cache.
 * Zero dependencies, no network (CoinGecko is always a spy/mock; generated
 * ed25519 keypairs). Run: node test/mirror-engine.test.js
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const http = require('http');
const crypto = require('crypto');
const { spawn } = require('child_process');
const D = require('../mirror/decimal');
const { normalise } = require('../mirror/normalise');
const { analyse } = require('../mirror/analyse');
const { openFlags, coverage } = require('../mirror/flags');
const { createProofStore, PURPOSE } = require('../mirror/proof');
const { createMirrorService } = require('../mirror/service');
const { createMirrorRoutes } = require('../mirror/routes');
const { createWalletClient } = require('../mirror/client');
const { ROUTES, COOKIE } = require('../mirror/api');
const pe = require('../mirror/paperEngine');

let passed = 0;
const failures = [];
const outputs = [];
function check(name, cond) {
  if (!cond) { failures.push(name); console.log(`  FAIL — ${name}`); return; }
  passed += 1; console.log(`  ok — ${name}`);
}
const FAKE_KEY = 'CG-TESTKEY-engine-9876543210';
const FIX = path.join(__dirname, 'fixtures');
const GOLDEN = JSON.parse(fs.readFileSync(path.join(FIX, 'wallet-trades-w1-20rows.json'), 'utf8'));
const LIVE = JSON.parse(fs.readFileSync(path.join(FIX, 'wallet-trades-live-4wallets.json'), 'utf8'));
const MIN = 60000;
const T0 = Date.parse('2026-12-01T12:00:00Z');

// ---- helpers ------------------------------------------------------------
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function b58(bytes) {
  let n = BigInt('0x' + (Buffer.from(bytes).toString('hex') || '0'));
  let out = '';
  while (n > 0n) { out = B58[Number(n % 58n)] + out; n /= 58n; }
  for (const b of bytes) { if (b === 0) out = '1' + out; else break; }
  return out;
}
function keypair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const raw = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url');
  return { address: b58(raw), sign: (msg) => b58(crypto.sign(null, Buffer.from(msg, 'utf8'), privateKey)) };
}
let swapN = 0;
const sw = (side, mint, ts, qty, usd) => ({
  id: `tx${++swapN}`, txHash: `tx${swapN}`, ts, side, mint, mintShort: mint, qty, usd,
  priceUsd: D.toString(D.div(D.parse(usd), D.parse(qty))), quoteMint: 'So11111111111111111111111111111111111111112', legs: [`r${swapN}`], hop: false, dex: 'd', pool: 'p', anomalous: false,
});
const cents = (x) => Math.round(Number(x) * 100) / 100;

(async () => {
  // ======================= TE-6 ledger =======================
  console.log('\nTE-6 ledger and P&L (WQ-02 b, WQ-03 a)');
  {
    // buy 100 @1, buy 100 @2 (avg 1.5), sell 50 for $150 (+75), sell 150 for $150 (−75).
    const a = analyse([
      sw('buy', 'AAA', T0, '100', '100'),
      sw('buy', 'AAA', T0 + 10 * MIN, '100', '200'),
      sw('sell', 'AAA', T0 + 20 * MIN, '50', '150'),
      sw('sell', 'AAA', T0 + 30 * MIN, '150', '150'),
    ]);
    const [c1, c2] = a.entries.filter((e) => e.type === 'close');
    check('ledger: partial sell P&L = proceeds − avg × qty = 150 − 1.5×50 = +75.00', cents(c1.pnl) === 75);
    check('ledger: full sell P&L = 150 − 1.5×150 = −75.00', cents(c2.pnl) === -75);
    check('ledger: sellPct 25 then 100 (full exit)', c1.sellPct === 25 && c2.sellPct === 100);
    check('ledger: FIFO hold — 20 min, then (50×30 + 100×20)/150 = 23.33 min', c1.holdMs === 20 * MIN && Math.abs(c2.holdMs - (70 / 3) * MIN) < 1e-6);
    check('ledger: close sizeUsd = proceeds; realized sums to 0.00 "before fees"', c1.sizeUsd === 150 && c2.sizeUsd === 150 && cents(a.report.realized.usd) === 0 && a.report.realized.label === 'before fees');
    const t = a.costColumn.trades;
    check('cost: per-lot slices — lot 1: +75 and −25 (R = +50), lot 2: −50', t[0].slices.map((x) => cents(x.pnlUsd)).join() === '75,-25' && cents(t[0].realizedPnlUsd) === 50 && cents(t[1].realizedPnlUsd) === -50);
    check('ledger: no open lots after the full exit', a.openLots.length === 0);
  }
  {
    // §8 illustration: open flagged Revenge, consumed by two closes → R = 6×1.0 + (−20)×0.5 = −4.
    const a = analyse([
      sw('buy', 'RRR', T0, '10', '100'),
      sw('sell', 'RRR', T0 + 1 * MIN, '10', '90'),              // −10, arms revenge
      sw('buy', 'RRR', T0 + 5 * MIN, '100', '100'),             // revenge-flagged open X
      sw('sell', 'RRR', T0 + 6 * MIN, '60', '66'),              // close A: +6, 60% of X, 100% of A
      sw('buy', 'RRR', T0 + 7 * MIN, '40', '40'),               // lot Y
      sw('sell', 'RRR', T0 + 8 * MIN, '80', '60'),              // close B: −20, 40 from X + 40 from Y
    ]);
    const x = a.costColumn.trades[1];
    check('cost: §8 two-close two-lot case — X flagged Revenge, R = 6 + (−20 × 0.5) = −4.00', x.flagTypes.includes('Revenge trades') && cents(x.realizedPnlUsd) === -4 && x.slices.map((s) => cents(s.pnlUsd)).join() === '6,-10');
    const rev = a.costColumn.rows.find((r) => r.habit === 'Revenge trades');
    check('cost: Revenge row = 1 trade, 1 with a result, −4.00 before fees', rev.trades === 1 && rev.withResult === 1 && cents(rev.realizedPnlUsd) === -4 && rev.label === 'before fees');
  }
  {
    const a = analyse([sw('sell', 'NOB', T0, '5', '50'), sw('buy', 'NOB', T0 + MIN, '10', '10'), sw('sell', 'NOB', T0 + 2 * MIN, '15', '30')]);
    const closes = a.entries.filter((e) => e.type === 'close');
    check('WQ-03: a sell with no tracked buy is skipped and counted', a.skipped.sellsNoTrackedBuy === 1 && a.entries[0].type === 'open');
    check('WQ-03: sell larger than tracked is split — tracked 10 closed for 10/15 of $30 = $20, excess counted', closes.length === 1 && cents(closes[0].sizeUsd) === 20 && cents(closes[0].pnl) === 10 && closes[0].sellPct === 100 && a.skipped.sellExcessParts === 1);
    check('WQ-03: printed text "2 sells skipped: no buy in window"', a.skipped.sellsNoBuy === 2 && a.skipped.text === '2 sells skipped: no buy in window');
  }
  {
    const a = analyse([sw('buy', 'DST', T0, '1.0000000000005', '1'), sw('sell', 'DST', T0 + MIN, '1', '2')]);
    const c = a.entries[1];
    check('ledger: a lot left with ≤ 1e-12 is closed — full exit (sellPct 100), no open lot', c.sellPct === 100 && a.openLots.length === 0);
    const b = analyse([sw('buy', 'DS2', T0, '1.00000000001', '1'), sw('sell', 'DS2', T0 + MIN, '1', '2')]);
    check('ledger: a remainder above 1e-12 stays open (partial exit)', b.entries[1].sellPct < 100 && b.openLots.length === 1);
  }
  {
    const live = normalise(LIVE.wallets.w1).swaps;
    const a = analyse(live);
    let worst = 0n; let closes = 0;
    const byClose = new Map();
    for (const t of a.costColumn.trades) for (const s of t.slices) byClose.set(s.closeSwapId, D.add(byClose.get(s.closeSwapId) || { n: 0n, s: 0 }, D.parse(s.pnlUsd)));
    for (const e of a.entries.filter((x) => x.type === 'close')) {
      closes += 1;
      const diff = D.abs(D.sub(byClose.get(e.swapId) || { n: 0n, s: 0 }, D.parse(String(e.pnl.toFixed(12)))));
      if (D.cmp(diff, D.parse('0.005')) > 0) worst += 1n;
    }
    check(`cost: on live W1 (${live.length} swaps, ${closes} closes) every close's slices sum to its pnl to the cent`, closes > 50 && worst === 0n);
    const cc = a.costColumn;
    const any = cc.rows.find((r) => r.habit === 'Any flag');
    check('cost: Any-flag + Clean realized = total realized (exact decimals)', D.cmp(D.add(D.parse(any.realizedPnlUsd), D.parse(cc.clean.realizedPnlUsd)), D.parse(a.report.realized.usd)) === 0);
    check('cost: Clean count = report cleanTrades (same test as app.js:1328)', cc.clean.trades === a.report.cleanTrades);
    const so = analyse([sw('buy', 'OPN', T0, '10', '10'), sw('buy', 'OP2', T0 + MIN, '5', '10'), sw('sell', 'OP2', T0 + 2 * MIN, '1', '3')]).costColumn;
    check('cost: a trade with nothing sold is listed "still open, not counted", never valued; a part-sold one counts its result', so.stillOpen.length === 1 && so.stillOpen[0].mintShort === 'OPN'
      && so.stillOpen.every((o) => o.note === 'still open, not counted' && !('value' in o) && !('priceUsd' in o) && !('pnl' in o)) && so.clean.withResult === 1 && so.clean.trades === 2);
    const hi = analyse(live, { MIRROR_DIV_SCALE: 80 });
    check('P3: division at scale 40 vs 80 — identical flags on every entry (live W1)', JSON.stringify(a.entries.map((e) => e.flags)) === JSON.stringify(hi.entries.map((e) => e.flags)));
    const offTypes = coverage().off.map((o) => o.type);
    const ft = pe.get('flagTypeOf');
    check('flags: on live W1 no OFF type ever appears; some flags do fire', a.entries.every((e) => e.flags.every((f) => !offTypes.includes(ft(f)))) && a.report.flagsTotal > 0);
  }

  // ======================= TE-7 flags =======================
  console.log('\nTE-7 flag port');
  {
    const cov = coverage();
    check('coverage: "checks run: 5 of 11 flag types"', cov.line === 'checks run: 5 of 11 flag types' && cov.flagTypesTotal === pe.get('FLAG_TYPES').length);
    check('coverage: the six non-wallet checks each listed "not available on wallet data" with a reason', cov.off.length === 6 && cov.off.every((o) => o.status === 'not available on wallet data' && o.reason.length > 20)
      && ['Stop breach', 'Bought the top', 'Sold the bottom', 'Chasing green', 'Herd checks', 'Oversized positions'].every((t) => cov.off.some((o) => o.type === t)));
    const big = openFlags({ lastCloseByCoin: {}, lastClose: null, lastFullCloseByCoin: {}, position: { qty: 1, entryPrice: 1 } }, { mint: 'Z', ts: T0, sizeUsd: 1e9, price: 2 });
    check('flags: a huge buy never fires Oversized (equity unknown) or Chasing green / Herd / Top', big.length === 0);
    check('flags: constants come from app.js itself (REVENGE 30 min, FOMO 10 min, ESCALATION 30 min)', pe.get('REVENGE_WINDOW_MS') === 30 * MIN && pe.get('FOMO_WINDOW_MS') === 10 * MIN && pe.get('ESCALATION_WINDOW_MS') === 30 * MIN);
  }
  // Parity: drive the REAL paper desk (unchanged app.js, fake DOM, controlled clock),
  // then feed the same trades to Mirror and compare flag strings byte-for-byte.
  {
    const paper = buildPaper();
    const ops = [
      { t: 0, px: { pa: 100, pb: 50 }, op: 'open', id: 'pa', size: 1000 },
      { t: 5, px: { pa: 80 }, op: 'close', id: 'pa', pct: 100 },          // losing close (−200)
      { t: 10, px: { pa: 80 }, op: 'open', id: 'pa', size: 1500 },        // revenge + sizing up after a loss
      { t: 15, px: { pa: 100 }, op: 'close', id: 'pa', pct: 100 },        // winning close (+375)
      { t: 17, px: { pb: 50 }, op: 'open', id: 'pb', size: 1800 },        // sizing up after a win (1.2x the winning close — the Phase 1 bands price sizing from a 1.1x floor)
      { t: 19, px: { pa: 100 }, op: 'open', id: 'pa', size: 500 },        // rapid re-entry
      { t: 21, px: { pa: 90 }, op: 'open', id: 'pa', size: 300 },         // averaging down
      { t: 23, px: { pa: 90 }, op: 'close', id: 'pa', pct: 50 },          // partial
      { t: 25, px: { pa: 70 }, op: 'open', id: 'pa', size: 200 },         // averaging down again
      { t: 60, px: { pa: 120 }, op: 'close', id: 'pa', pct: 100 },
      { t: 62, px: { pa: 120 }, op: 'open', id: 'pa', size: 100 },
    ];
    const swaps = [];
    const tracked = {};
    for (const o of ops) {
      const e = await paper.step(o);
      const ts = e.ts;
      if (o.op === 'open') {
        const qty = (e.sizeUsd / e.price).toFixed(15);
        tracked[o.id] = D.add(tracked[o.id] || { n: 0n, s: 0 }, D.parse(qty));
        swaps.push(sw('buy', o.id, ts, qty, e.sizeUsd.toFixed(12)));
      } else {
        const q = o.pct === 100 ? tracked[o.id] : D.div(D.mul(tracked[o.id], D.parse(String(o.pct))), D.parse('100'), 30);
        tracked[o.id] = D.sub(tracked[o.id], q);
        swaps.push(sw('sell', o.id, ts, D.toString(q), e.sizeUsd.toFixed(12)));
      }
    }
    const paperLog = paper.log();
    const mirror = analyse(swaps).entries;
    check('parity: same number of entries, same order', paperLog.length === mirror.length && paperLog.every((e, i) => e.type === mirror[i].type && e.ts === mirror[i].ts));
    const same = paperLog.every((e, i) => JSON.stringify(e.flags) === JSON.stringify(mirror[i].flags));
    if (!same) paperLog.forEach((e, i) => { if (JSON.stringify(e.flags) !== JSON.stringify(mirror[i].flags)) console.log('   paper:', e.flags, '\n   mirror:', mirror[i].flags); });
    check('parity: every entry\'s flag strings are byte-identical (paper engine vs Mirror engine)', same);
    const fired = new Set(paperLog.flatMap((e) => e.flags.map(pe.get('flagTypeOf'))));
    check('parity: the sequence fires all five running flag types', ['Revenge trades', 'Rapid re-entries', 'Sizing up after a loss', 'Sizing up after a win', 'Averaging down'].every((t) => fired.has(t)));
    check('parity: close P&L agrees to the cent and sellPct matches', paperLog.every((e, i) => e.type !== 'close' || (cents(e.pnl) === cents(mirror[i].pnl) && e.sellPct === mirror[i].sellPct)));
    const pr = paper.report();
    const mr = analyse(swaps, { MIRROR_SHOW_SCORE: true }).report;
    check('parity: report stats match the paper desk\'s habitReport (trades, closed, W/L, payoff, flags, clean, streaks, flips, patterns)',
      ['trades', 'closed', 'wins', 'losses', 'flats', 'payoffRatio', 'flagsTotal', 'cleanTrades', 'cleanStreak', 'bestStreak'].every((k) => JSON.stringify(pr[k]) === JSON.stringify(mr[k]))
      && JSON.stringify(pr.flagsByType) === JSON.stringify(mr.flagsByType.map((f) => ({ type: f.type, count: f.count }))) && JSON.stringify(pr.flipFlops) === JSON.stringify(mr.flipFlops)
      && (mr.patterns.tilt === null ? pr.tilt === null : pr.tilt === mr.patterns.tilt.replace('{time}', new Date(mr.patterns.tiltCloseTs).toLocaleString())) && pr.martingale === mr.patterns.martingale && pr.disposition === mr.patterns.disposition && pr.pace === mr.patterns.pace);
    check('parity: the Mirror grade\'s priced content equals the paper score (value, deductions, credits, career layer)', JSON.stringify({
      value: mr.grade.value, deductions: mr.grade.deductions, creditPoints: mr.grade.creditPoints, deductionPoints: mr.grade.deductionPoints,
      careerPoints: mr.grade.careerPoints, career: mr.grade.careerDeductions.map((d) => ({ type: d.type, count: d.count, points: d.points })),
      credits: mr.grade.credits,
    }) === JSON.stringify({
      value: pr.score.value, deductions: pr.score.deductions, creditPoints: pr.score.creditPoints, deductionPoints: pr.score.deductionPoints,
      careerPoints: pr.score.careerPoints, career: pr.score.careerDeductions.map((d) => ({ type: d.type, count: d.count, points: d.points })),
      credits: pr.score.credits.map((c) => ({ type: c.type, count: c.count, points: c.points })),
    }));
    check('grade (known-habits sequence): the Mirror grade is the paper Habit Score — same value, same deduction lines, same credit lines — provisional on its 7 opens',
      mr.grade && mr.grade.value === pr.score.value && mr.grade.opens === 7 && mr.grade.windowOpens === 7 && mr.grade.provisional === true &&
      JSON.stringify(mr.grade.deductions) === JSON.stringify(pr.score.deductions) &&
      JSON.stringify(mr.grade.credits.map((c) => ({ type: c.type, count: c.count, points: c.points }))) === JSON.stringify(pr.score.credits.map((c) => ({ type: c.type, count: c.count, points: c.points }))) &&
      mr.grade.deductionPoints === pr.score.deductionPoints && mr.grade.creditPoints === pr.score.creditPoints);
    check('paper desk untouched: its state still holds only paper trades after Mirror ran', paper.log().length === paperLog.length);
  }

  // ======================= TE-8 report / cost column =======================
  console.log('\nTE-8 patterns, report stats, cost column');
  {
    const g = analyse(normalise(GOLDEN.data).swaps);
    const r = g.report;
    check('report (golden): 11 opens, 4 closes, 2 W / 2 L, no flags, 11 clean — re-baselined for Phase 1: the wallet\'s one pre-bands flag was a Sizing up after a win at 1.008x the winning close, under the bands\' 1.1x floor, so it no longer fires', r.trades === 11 && r.closed === 4 && r.wins === 2 && r.losses === 2 && r.flagsTotal === 0 && r.flagsByType.length === 0 && r.cleanTrades === 11);
    check('report: labelled "wallet"; realized labelled "before fees"; not-run stats listed with reasons (2 since the grade shipped)', r.label === 'wallet' && r.realized.label === 'before fees' && r.notRun.length === 2);
    check('credits: the golden wallet earns recognition — Steady sizing ×2 with raw-number receipts, no points on the evidence list',
      Array.isArray(r.credits) && r.credits.length === 1 && r.credits[0].type === 'Steady sizing' && r.credits[0].count === 2 &&
      r.credits[0].receipts.every((x) => typeof x.sizeUsd === 'number' && typeof x.typicalUsd === 'number' && x.side === 'buy') &&
      !JSON.stringify(r.credits).includes('points'));
    check('grade (golden, WQ-10 reversed): the wallet is graded 96 — tilt window −6, Steady sizing +2 — provisional on 11 opens, You vs You attached',
      r.grade && r.grade.value === 96 && r.grade.provisional === true && r.grade.opens === 11 && r.grade.windowOpens === 11 &&
      r.grade.deductionPoints === 6 && r.grade.creditPoints === 2 &&
      JSON.stringify(r.grade.deductions) === JSON.stringify([{ type: 'Tilt window', count: 1, points: 6 }]) &&
      r.grade.credits.length === 1 && r.grade.credits[0].type === 'Steady sizing' && r.grade.credits[0].points === 2 &&
      r.grade.uvu && r.grade.uvu.recent === 95 && r.grade.uvu.prior === 100 && r.grade.label === 'before fees');
    check('grade evidence: the deduction lines are exactly the flags/patterns the engine computed over the window entries',
      (() => {
        const res = pe.withState({ log: g.entries, realized: 0, positions: [], cash: 0, lastCloseByCoin: {}, lastClose: null, lastFullCloseByCoin: {} }, (gg) => {
          const opensE = g.entries.filter((e) => e.type === 'open');
          const s = gg('scoreFor')(gg('sliceEntries')(opensE), opensE.length);
          return JSON.stringify({ value: s.value, deductions: s.deductions, credits: s.credits.map((c) => ({ type: c.type, count: c.count, points: c.points })), creditPoints: s.creditPoints, deductionPoints: s.deductionPoints });
        });
        return res === JSON.stringify({ value: r.grade.value, deductions: r.grade.deductions, credits: r.grade.credits, creditPoints: r.grade.creditPoints, deductionPoints: r.grade.deductionPoints });
      })());
    check('grade: an empty wallet gets no grade at all (the "no trades" read stands)', analyse([]).report.grade === null && analyse([]).report.trades === 0);
    // Realized P&L (Eric, 2026-12-12): shown beside the habit costs as
    // context, never scored. The figure counts closes paired with buys
    // inside the window only — the same pairing the cost math lives by.
    const swap = (id, ts, side, qty, usd, priceUsd) => ({ id, ts, side, mint: 'Mint1111111111111111111111111111111111111111', mintShort: 'Mint…1111', qty, usd, priceUsd });
    const win = analyse([swap('b1', 1000, 'buy', '10', '1000', '100'), swap('s1', 2000, 'sell', '10', '1200', '120')]);
    check('pnl: a known window — buy 10 @ 100, sell 10 @ 120 → realized P&L is exactly 200, labelled "before fees"', win.report.realized.usd === '200' && win.report.closed === 1 && win.report.realized.label === 'before fees');
    check('grade: a one-open wallet still gets its number — 100, provisional, resting on the 1 open it has (never a grade on zero opens)', win.report.grade && win.report.grade.value === 100 && win.report.grade.provisional === true && win.report.grade.opens === 1 && win.report.grade.windowOpens === 1 && win.report.grade.deductions.length === 0);
    const orphan = analyse([swap('s0', 500, 'sell', '10', '1200', '120'), swap('b1', 1000, 'buy', '10', '1000', '100'), swap('s1', 2000, 'sell', '10', '1200', '120')]);
    check('pnl: a sell whose buy predates the window is excluded from the figure (no cost basis in the data); the paired close still counts in full', orphan.report.realized.usd === '200' && orphan.skipped.sellsNoBuy === 1 && orphan.report.closed === 1);
    const loss = analyse([swap('b1', 1000, 'buy', '10', '1000', '100'), swap('s1', 2000, 'sell', '10', '800', '80')]);
    check('pnl: a losing wallet — buy 10 @ 100, sell 10 @ 80 → realized P&L is exactly -200 (a negative figure, rendered with its sign)', loss.report.realized.usd === '-200' && loss.report.losses === 1);
    check('pnl (golden): the golden wallet\'s realized P&L is the exact figure the engine computes for its window (2 W / 2 L closes, all paired in-window)', r.realized.usd === '3.44453049322309287774971502517202676231881486114210124034732835972011267424');
    let called = 0;
    const realScoreFor = pe.get('scoreFor');
    pe.withState({ log: [] }, () => { analyse(normalise(GOLDEN.data).swaps); }, { scoreFor: (...a) => { called += 1; return realScoreFor(...a); } });
    check('grade (WQ-10 reversed): the desk score function itself prices the Mirror grade (spy sees it run)', called > 0);
    check('report: the four patterns run as-is on wallet entries (tilt fires on the golden sample)', /tilt window — 7 trades/.test(r.patterns.tilt) && r.patterns.disposition === null);
    const cc = g.costColumn;
    check('cost: rows for the 5 running habits + Any flag, plus Clean; every row "before fees"; never scored', cc.rows.length === 6 && [...cc.rows, cc.clean].every((x) => x.label === 'before fees') && cc.scored === false);
    check('cost: no pattern dollar rows and no derived "cost" figure (WQ-11 extras off)', !cc.rows.some((x) => /Disposition|Tilt|Martingale|Pace/.test(x.habit)) && !/"cost"/i.test(JSON.stringify(cc)));
    const live = normalise(LIVE.wallets.w1).swaps;
    const on = analyse(live, { MIRROR_SHOW_SCORE: true });
    const off = analyse(live, { MIRROR_SHOW_SCORE: true, MIRROR_COST_COLUMNS: 'off' });
    check('TE-8: cost-column on/off leaves the grade and its deductions byte-identical', JSON.stringify(on.report.grade) === JSON.stringify(off.report.grade) && on.report.grade && off.costColumn === null);
    check('TE-8: cost-column on/off leaves entries, flags and report byte-identical', JSON.stringify(on.entries) === JSON.stringify(off.entries) && JSON.stringify(on.report) === JSON.stringify(off.report));
    let feeThrew = false; try { analyse(live, { MIRROR_FEES_MODE: 'rpc' }); } catch (_) { feeThrew = true; }
    check('WQ-06 a: any fees mode other than "none" is refused (not available), never silently applied', feeThrew);
  }

  // ======================= TE-5 proof =======================
  console.log('\nTE-5 ownership proof');
  {
    let now = T0;
    const store = createProofStore({ now: () => now, domain: 'paper-desk.test' });
    const A = keypair(); const B = keypair();
    const ch = store.issueChallenge(A.address);
    check('challenge: message carries purpose (read-only, no transaction), wallet, domain, nonce, issue time', ch.message.includes(PURPOSE) && ch.message.includes(`Wallet: ${A.address}`) && ch.message.includes('Domain: paper-desk.test') && /Nonce: [0-9a-f]{32}/.test(ch.message) && ch.message.includes(`Issued: ${new Date(T0).toISOString()}`));
    check('challenge: valid for exactly 300 s', Date.parse(ch.expiresAt) - T0 === 300 * 1000);
    const ok = store.verify({ address: A.address, message: ch.message, signature: A.sign(ch.message) });
    check('verify: a valid signature from a generated keypair passes; proof lasts 24 h', ok.address === A.address && Date.parse(ok.expiresAt) - T0 === 86400 * 1000 && store.check(ok.token) === A.address);
    const err = (fn) => { try { fn(); return null; } catch (e) { return e.code; } };
    check('verify: replayed nonce → NONCE_REPLAYED', err(() => store.verify({ address: A.address, message: ch.message, signature: A.sign(ch.message) })) === 'NONCE_REPLAYED');
    const c2 = store.issueChallenge(A.address);
    check('verify: wrong key → SIGNATURE_INVALID', err(() => store.verify({ address: A.address, message: c2.message, signature: B.sign(c2.message) })) === 'SIGNATURE_INVALID');
    const c3 = store.issueChallenge(A.address);
    const altered = c3.message.replace(/Issued: .*/, 'Issued: 2030-01-01T00:00:00.000Z');
    check('verify: altered message → MESSAGE_ALTERED', err(() => store.verify({ address: A.address, message: altered, signature: A.sign(altered) })) === 'MESSAGE_ALTERED');
    const c4 = store.issueChallenge(A.address);
    now += 301 * 1000;
    check('verify: expired challenge (301 s) → CHALLENGE_EXPIRED', err(() => store.verify({ address: A.address, message: c4.message, signature: A.sign(c4.message) })) === 'CHALLENGE_EXPIRED');
    const c5 = store.issueChallenge(A.address);
    const short = b58(crypto.randomBytes(63));
    check('verify: wrong-length signature → SIGNATURE_LENGTH', err(() => store.verify({ address: A.address, message: c5.message, signature: short })) === 'SIGNATURE_LENGTH');
    const c6 = store.issueChallenge(B.address);
    check('verify: signature for a different address → ADDRESS_MISMATCH', err(() => store.verify({ address: A.address, message: c6.message, signature: B.sign(c6.message) })) === 'ADDRESS_MISMATCH');
    check('verify: unknown nonce → CHALLENGE_UNKNOWN; bad address → INVALID_ADDRESS', err(() => store.verify({ address: A.address, message: 'Nonce: ' + 'a'.repeat(32), signature: A.sign('x') })) === 'CHALLENGE_UNKNOWN' && err(() => store.issueChallenge('../etc')) === 'INVALID_ADDRESS');
    const reasons = new Set(['NONCE_REPLAYED', 'SIGNATURE_INVALID', 'MESSAGE_ALTERED', 'CHALLENGE_EXPIRED', 'SIGNATURE_LENGTH', 'ADDRESS_MISMATCH'].map((c) => require('../mirror/errors').CODES[c]));
    check('verify: the six rejection reasons are all distinct texts', reasons.size === 6);
    now = Date.parse(ok.expiresAt) - 1000;
    check('proof: still valid 1 s before 24 h (survives a tab close: server-side, cookie-borne)', store.check(ok.token) === A.address);
    now += 1000;
    check('proof: expired at 24 h → PROOF_EXPIRED', err(() => store.check(ok.token)) === 'PROOF_EXPIRED');
    const c7 = store.issueChallenge(A.address); const p7 = store.verify({ address: A.address, message: c7.message, signature: A.sign(c7.message) });
    check('proof: disconnect/logout revokes it → NOT_PROVEN', store.revoke(p7.token) && err(() => store.check(p7.token)) === 'NOT_PROVEN');
    const c8 = store.issueChallenge(A.address); const p8 = store.verify({ address: A.address, message: c8.message, signature: A.sign(c8.message) });
    const c9 = store.issueChallenge(B.address); const p9 = store.verify({ address: B.address, message: c9.message, signature: B.sign(c9.message), previousToken: p8.token });
    check('proof: a wallet switch (new verify) replaces the old proof — one wallet per session', err(() => store.check(p8.token)) === 'NOT_PROVEN' && store.check(p9.token) === B.address);
  }

  // ======================= TE-9 cache =======================
  console.log('\nTE-9 cache, in-flight join, manual refresh');
  {
    const A = keypair().address; const B = keypair().address;
    let now = T0;
    const calls = [];
    let gate = null;
    const fetchImpl = async (url) => {
      calls.push(url);
      if (gate) await gate;
      if (url.includes('fail')) return { ok: false, status: 429, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => GOLDEN };
    };
    // GOLDEN carries a next_cursor; serve page 2 as empty to end the walk.
    const fi = async (url) => { const r = await fetchImpl(url); if (url.includes('cursor=')) return { ok: true, status: 200, json: async () => ({ data: [], meta: { next_cursor: null } }) }; return r; };
    const client = createWalletClient({ apiKey: FAKE_KEY, plan: 'pro', fetchImpl: fi });
    const svc = createMirrorService({ client, now: () => now });
    const r1 = await svc.get(A);
    const n1 = calls.length;
    now += 299 * 1000;
    const r2 = await svc.get(A);
    check('cache: two calls inside 300 s make one page-walk (spy) — a walk is 2 calls since the 30-day window is a single API-max chunk (GOLDEN page + its empty page 2)', n1 === 2 && calls.length === 2 && r1.meta.cached === false && r2.meta.cached === true);
    check('cache: a refresh inside the window returns the cached result with a named reason', /cached result from 299 s ago — refresh available in 1 s/.test(r2.meta.cacheReason));
    now += 1000;
    await svc.get(A);
    check('cache: after 300 s a refresh re-walks the window', calls.length === 4);
    await svc.get(B);
    check('cache: keyed by proven address — another address walks separately', calls.length === 6 && calls.slice(4).every((u) => u.includes(B)));
    let release; gate = new Promise((r) => { release = r; });
    svc.clear(A); now += 1;
    const pA = svc.get(A); const pA2 = svc.get(A);
    await new Promise((r) => setImmediate(r));
    const during = calls.length;
    release(); gate = null;
    const [x, y] = await Promise.all([pA, pA2]);
    check('cache: a call while one is in flight joins it (one walk, same result)', JSON.stringify(x) === JSON.stringify(y) && calls.length === during + 1);
    release = null; gate = new Promise((r) => { release = r; });
    svc.clear(B);
    const pB = svc.get(B); await new Promise((r) => setImmediate(r));
    svc.clear(B); // disconnect while in flight
    release(); gate = null;
    const cancelled = await pB.then(() => 'resolved', (e) => e.name);
    const before = calls.length; await svc.get(B);
    check('cache: a walk cleared by a disconnect is dropped (waiters get CancelledError) and not cached', cancelled === 'CancelledError' && calls.length > before);
    const failClient = createWalletClient({ apiKey: FAKE_KEY, plan: 'pro', fetchImpl: async () => ({ ok: false, status: 429, json: async () => ({}) }) });
    const fsvc = createMirrorService({ client: failClient, now: () => now });
    const e1 = await fsvc.get(A).catch((x) => x); const e2 = await fsvc.get(A).catch((x) => x);
    check('cache: a 429 with no row rejects RATE_LIMITED (no stub data), and errors are not cached (WQ-24 default)', e1.code === 'RATE_LIMITED' && e2.code === 'RATE_LIMITED' && e1 !== e2);
    outputs.push(JSON.stringify([r1, r2, e1]));
  }
  {
    // A cap that cuts tx 59GWSG between its two legs: the boundary tx is skipped, never collapsed.
    const { fetchWindow } = require('../mirror/fetchWindow');
    const rows = GOLDEN.data.slice(0, 10); // row index 9 = 59GWSG leg li 25 (its li 20 leg is row 10, cut off)
    const client = { fetchTradesPage: async () => ({ rows: GOLDEN.data, nextCursor: 'x' }) };
    const f = await fetchWindow(client, keypair().address, { now: T0, maxRows: 10 });
    const n = normalise(f.rows, { capBoundaryTx: f.boundaryTx });
    check('C-5: a cap cutting a two-row tx skips it (capBoundaryTx = 1) and makes no phantom 3ZLe…9wBG trade', f.rows.length === 10 && JSON.stringify(f.rows) === JSON.stringify(rows) && n.skipped.capBoundaryTx === 1 && n.swaps.every((s) => !s.mint.startsWith('3ZLe')));
  }

  // ======================= Routes (P0 gate, §11.3) =======================
  console.log('\nTE-5/TE-10 routes: no proof, no data (§11.3)');
  const WSOL = 'So11111111111111111111111111111111111111112';
  const ERR_SHAPE = (j) => Object.keys(j).length === 1 && j.error && Object.keys(j.error).sort().join() === 'code,reason' && typeof j.error.code === 'string' && typeof j.error.reason === 'string';
  function startRoutes(fetchImpl, now, opts = {}) {
    const routes = createMirrorRoutes({ client: createWalletClient({ apiKey: FAKE_KEY, plan: 'pro', fetchImpl }), now, domain: 'paper-desk.test' });
    const srv = http.createServer((req, res) => routes.handle(req, res, new URL(req.url, 'http://x')));
    return new Promise((r) => srv.listen(0, '127.0.0.1', () => {
      const base = `http://127.0.0.1:${srv.address().port}`;
      const req = async (method, p, { body, cookie, ct = 'application/json', headers = {}, signal } = {}) => {
        const res = await fetch(base + p, { method, signal, headers: { ...(body !== undefined ? { 'content-type': ct } : {}), ...(cookie ? { cookie } : {}), ...headers }, body: body !== undefined ? JSON.stringify(body) : undefined });
        const text = await res.text(); outputs.push(text); outputs.push(res.headers.get('set-cookie') || '');
        return { status: res.status, json: JSON.parse(text), setCookie: res.headers.get('set-cookie'), cache: res.headers.get('cache-control') };
      };
      const prove = async (kp, extra = {}) => {
        const ch = await req('POST', ROUTES.challenge, { body: { address: kp.address }, ...extra });
        const v = await req('POST', ROUTES.verify, { body: { address: kp.address, message: ch.json.message, signature: kp.sign(ch.json.message) }, ...extra });
        return { ch, v, cookie: v.setCookie.split(';')[0] };
      };
      r({ routes, srv, req, prove, close: () => srv.close() });
    }));
  }
  {
    const calls = [];
    const fetchImpl = async (url) => {
      calls.push(url);
      if (url.includes('cursor=')) return { ok: true, status: 200, json: async () => ({ data: [], meta: { next_cursor: null } }) };
      return { ok: true, status: 200, json: async () => GOLDEN };
    };
    let now = T0;
    const S = await startRoutes(fetchImpl, () => now);
    const { req, prove } = S;
    const A = keypair(); const Other = keypair();
    const none = await req('GET', ROUTES.report);
    const none2 = await req('GET', `${ROUTES.report}?address=${Other.address}`);
    const none3 = await req('GET', ROUTES.progress);
    check('gate: /report and /progress without proof → 401 NOT_PROVEN, error body only, ZERO CoinGecko calls (spy)', none.status === 401 && none.json.error.code === 'NOT_PROVEN' && ERR_SHAPE(none.json) && none2.status === 401 && none3.status === 401 && ERR_SHAPE(none3.json) && calls.length === 0);
    check('conventions: every response carries Cache-Control: no-store', none.cache === 'no-store');
    const ses0 = await req('GET', ROUTES.session);
    check('session: no cookie → 200 {proven:false}, no Set-Cookie, no CoinGecko call', ses0.status === 200 && JSON.stringify(ses0.json) === '{"proven":false}' && !ses0.setCookie && calls.length === 0);
    const deadSes = await req('GET', ROUTES.session, { cookie: `${COOKIE}=not-a-real-token` });
    check('session: unknown cookie → 200 {proven:false} and a Max-Age=0 clearing cookie', deadSes.status === 200 && deadSes.json.proven === false && /Max-Age=0/.test(deadSes.setCookie) && ERR_SHAPE({ error: { code: 'x', reason: 'y' } }));
    const bad = await req('POST', ROUTES.challenge, { body: { address: 'a/b?c..d' } });
    check('challenge: malformed address → 400 INVALID_ADDRESS {error:{code,reason}}', bad.status === 400 && bad.json.error.code === 'INVALID_ADDRESS' && ERR_SHAPE(bad.json));
    const form = await req('POST', ROUTES.challenge, { body: { address: A.address }, ct: 'text/plain' });
    check('challenge: non-JSON POST refused → 400 BAD_REQUEST', form.status === 400 && form.json.error.code === 'BAD_REQUEST' && ERR_SHAPE(form.json));
    const ch = await req('POST', ROUTES.challenge, { body: { address: A.address } });
    check('challenge: 200 {message, expiresAt} — expiry = issue + 300 s', ch.status === 200 && Object.keys(ch.json).sort().join() === 'expiresAt,message' && Date.parse(ch.json.expiresAt) - now === 300000);
    const ver = await req('POST', ROUTES.verify, { body: { address: A.address, message: ch.json.message, signature: A.sign(ch.json.message) } });
    const cookie = ver.setCookie.split(';')[0];
    check('verify: 200 {address, expiresAt} (issue + 24 h)', ver.status === 200 && Object.keys(ver.json).sort().join() === 'address,expiresAt' && ver.json.address === A.address && Date.parse(ver.json.expiresAt) - now === 86400000);
    check('cookie (§11.7): mirror_proof, HttpOnly, SameSite=Strict, Path=/api/mirror, Max-Age=86400; plain http on 127.0.0.1 has no Secure', cookie.startsWith(`${COOKIE}=`) && /HttpOnly/.test(ver.setCookie) && /SameSite=Strict/.test(ver.setCookie) && /Path=\/api\/mirror/.test(ver.setCookie) && /Max-Age=86400/.test(ver.setCookie) && !/Secure/.test(ver.setCookie));
    const chS = await req('POST', ROUTES.challenge, { body: { address: A.address }, headers: { 'x-forwarded-proto': 'https' } });
    const verS = await req('POST', ROUTES.verify, { body: { address: A.address, message: chS.json.message, signature: A.sign(chS.json.message) }, headers: { 'x-forwarded-proto': 'https' } });
    check('cookie (§11.7): Secure on every HTTPS response', /; Secure/.test(verS.setCookie) && /HttpOnly/.test(verS.setCookie));
    const cookie2 = verS.setCookie.split(';')[0];
    check('gate: still no CoinGecko call after challenge + verify', calls.length === 0);
    const ses1 = await req('GET', ROUTES.session, { cookie: cookie2 });
    check('session: live proof → {proven:true, address, expiresAt}, no CoinGecko call', ses1.status === 200 && ses1.json.proven === true && ses1.json.address === A.address && !Number.isNaN(Date.parse(ses1.json.expiresAt)) && Object.keys(ses1.json).length === 3 && calls.length === 0);
    const pr0 = await req('GET', ROUTES.progress, { cookie: cookie2 });
    check('progress: idle → 200 {fetching:false, pages:0, rows:0}, no CoinGecko call', pr0.status === 200 && JSON.stringify(pr0.json) === '{"fetching":false,"pages":0,"rows":0}' && calls.length === 0);
    const data = await req('GET', `${ROUTES.report}?address=${Other.address}`, { cookie: cookie2 });
    check('gate: a request carrying another address gets ONLY the proven wallet\'s data', data.status === 200 && calls.length > 0 && calls.every((u) => u.includes(A.address) && !u.includes(Other.address)));
    check('report: 200 exactly {analysis, meta}', Object.keys(data.json).sort().join() === 'analysis,meta');
    const again = await req('GET', ROUTES.report, { cookie: cookie2 });
    check('report: a second call is served from the cache (no new CoinGecko call) with cached:true', again.status === 200 && again.json.meta.cached === true && again.json.meta.cacheAgeSeconds === 0 && again.json.meta.refreshAvailableInSeconds === 300 && calls.length === 2);
    const gone = await req('GET', '/api/mirror/swaps', { cookie: cookie2 });
    check('/swaps is out of the contract → 404 BAD_REQUEST "Unknown Wallet Mirror route."', gone.status === 404 && gone.json.error.code === 'BAD_REQUEST' && gone.json.error.reason === 'Unknown Wallet Mirror route.' && ERR_SHAPE(gone.json));
    const wrongMethod = await req('POST', ROUTES.report, { body: {}, cookie: cookie2 });
    const unknown = await req('GET', '/api/mirror/nope');
    check('any other path or method → 404 BAD_REQUEST', wrongMethod.status === 404 && unknown.status === 404 && ERR_SHAPE(unknown.json));
    const out = await req('POST', ROUTES.logout, { cookie: cookie2 });
    const after = await req('GET', ROUTES.report, { cookie: cookie2 });
    const ses2 = await req('GET', ROUTES.session, { cookie: cookie2 });
    check('logout: {ok:true} + Max-Age=0; clears proof and cached data → /report 401, /session {proven:false}', out.status === 200 && JSON.stringify(out.json) === '{"ok":true}' && /Max-Age=0/.test(out.setCookie) && after.status === 401 && ses2.json.proven === false && S.routes._service._size() === 0);
    const out2 = await req('POST', ROUTES.logout);
    check('logout: idempotent — 200 {ok:true} even with no session', out2.status === 200 && out2.json.ok === true && /Max-Age=0/.test(out2.setCookie));
    // second wallet replaces the first for this cookie (one wallet per player)
    const P1 = await prove(A); const B = keypair();
    const chB = await req('POST', ROUTES.challenge, { body: { address: B.address } });
    const vB = await req('POST', ROUTES.verify, { body: { address: B.address, message: chB.json.message, signature: B.sign(chB.json.message) }, cookie: P1.cookie });
    const oldTok = await req('GET', ROUTES.session, { cookie: P1.cookie });
    check('verify for a second wallet replaces the first proof (old token dead)', vB.status === 200 && oldTok.json.proven === false);
    const P2 = await prove(A);
    now += 86400 * 1000;
    const exp = await req('GET', ROUTES.report, { cookie: P2.cookie });
    check('gate: after 24 h → 401 PROOF_EXPIRED and the dead cookie is cleared (Max-Age=0)', exp.status === 401 && exp.json.error.code === 'PROOF_EXPIRED' && ERR_SHAPE(exp.json) && /Max-Age=0/.test(exp.setCookie));
    const P3 = await prove(A);
    now += 86400 * 1000;
    const expP = await req('GET', ROUTES.progress, { cookie: P3.cookie });
    check('gate: /progress after 24 h → 401 PROOF_EXPIRED', expP.status === 401 && expP.json.error.code === 'PROOF_EXPIRED');
    const P4 = await prove(A);
    now += 86400 * 1000;
    const expS = await req('GET', ROUTES.session, { cookie: P4.cookie });
    check('session: expired proof → 200 {proven:false} (never an error) + clearing cookie', expS.status === 200 && expS.json.proven === false && /Max-Age=0/.test(expS.setCookie));
    S.close();
  }

  // ======================= §11 contract shapes (one per state) =======================
  console.log('\n§11 contract: report body per state, error taxonomy, cache policy, progress, cancel');
  const iso = (x) => typeof x === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{3})?Z$/.test(x);
  const META_KEYS = 'state,reason,error,window,range,cap,rowCount,pages,swapCount,counts,skipped,coverage,cached,cacheAgeSeconds,refreshAvailableInSeconds,cacheReason,fetchedAt,source'.split(',');
  const SKIP_KEYS = 'duplicateRows,anomalousRows,cashLikeSwaps,mixedKindTx,brokenChainTx,capBoundaryTx,sellsNoBuy,sellsNoTrackedBuy,sellExcessParts,text'.split(',');
  const isInt = Number.isInteger;
  /** Every §11.4 shape and invariant; returns the list of broken rules. */
  function contractProblems(body) {
    const bad = [];
    const need = (name, ok) => { if (!ok) bad.push(name); };
    const { analysis: a, meta: m } = body;
    need('top-level keys', Object.keys(body).sort().join() === 'analysis,meta');
    need('meta keys exactly', Object.keys(m).sort().join() === [...META_KEYS].sort().join());
    need('state', m.state === 'READY' || m.state === 'PARTIAL');
    need('reason shape', m.reason === null || (['WALLET_EMPTY', 'CAP_REACHED', 'PAGE_FAILED'].includes(m.reason.code) && Object.keys(m.reason).sort().join() === 'code,text'));
    need('window', iso(m.window.from) && iso(m.window.to) && Date.parse(m.window.to) - Date.parse(m.window.from) === 30 * 86400000 && /\.\d{3}Z$/.test(m.window.from));
    need('range', m.range === null || (iso(m.range.from) && iso(m.range.to)));
    need('integers', [m.rowCount, m.pages, m.swapCount, ...Object.values(m.counts), ...Object.values(m.skipped).filter((v) => typeof v !== 'string')].every(isInt));
    need('counts keys', Object.keys(m.counts).sort().join() === 'buys,collapsedTx,hopRows,sells');
    need('skipped keys (all present)', Object.keys(m.skipped).sort().join() === [...SKIP_KEYS].sort().join());
    need('coverage', isInt(m.coverage.flagTypesRun) && isInt(m.coverage.flagTypesTotal) && typeof m.coverage.line === 'string' && Array.isArray(m.coverage.run) && m.coverage.off.every((o) => Object.keys(o).sort().join() === 'reason,status,type,wq' && o.status === 'not available on wallet data'));
    need('coverage line', m.coverage.line === 'checks run: 5 of 11 flag types' && m.coverage.run.length === 5 && m.coverage.off.length === 6);
    need('fetchedAt', /\.\d{3}Z$/.test(m.fetchedAt));
    need('source (failover layer: every report names its feed)', m.source === 'CoinGecko' || m.source === 'Helius');
    need('cached nulls', typeof m.cached === 'boolean' && (m.cached ? isInt(m.cacheAgeSeconds) && isInt(m.refreshAvailableInSeconds) && typeof m.cacheReason === 'string' : m.cacheAgeSeconds === null && m.refreshAvailableInSeconds === null && m.cacheReason === null));
    // §11.4 invariants 1-6
    const code = m.reason && m.reason.code;
    need('inv1 PARTIAL iff CAP_REACHED/PAGE_FAILED', (m.state === 'PARTIAL') === (code === 'CAP_REACHED' || code === 'PAGE_FAILED'));
    need('inv2 cap iff CAP_REACHED', (m.cap !== null) === (code === 'CAP_REACHED'));
    if (code === 'CAP_REACHED') need('inv2 cap values', m.cap.maxRows === 300 && m.rowCount === 300 && m.cap.from === m.range.from && m.cap.to === m.range.to && Object.keys(m.cap).sort().join() === 'from,maxRows,to');
    need('inv3 error iff PAGE_FAILED', (m.error !== null) === (code === 'PAGE_FAILED'));
    if (code === 'PAGE_FAILED') need('inv3 error shape', ['PLAN_UNAVAILABLE', 'RATE_LIMITED', 'UPSTREAM_ERROR'].includes(m.error.code) && typeof m.error.reason === 'string' && Object.keys(m.error).sort().join() === 'code,reason');
    if (code === 'WALLET_EMPTY') need('inv4 empty', m.state === 'READY' && m.rowCount === 0 && m.range === null && m.swapCount === 0 && m.reason.text === 'No trades in this window' && a.entries.length === 0 && a.costColumn && a.report);
    else if (m.reason) need('inv4 text null', m.reason.text === null);
    need('inv5', m.skipped.sellsNoBuy === m.skipped.sellsNoTrackedBuy + m.skipped.sellExcessParts && m.skipped.text === `${m.skipped.sellsNoBuy} sells skipped: no buy in window`);
    need('inv6', m.swapCount === m.counts.buys + m.counts.sells);
    need('inv7 boundary only when PARTIAL', m.state === 'PARTIAL' || m.skipped.capBoundaryTx === 0);
    // analysis (§11.4, 11.4.1-3)
    need('analysis keys', Object.keys(a).sort().join() === 'costColumn,entries,feesLabel,openLots,report' && a.feesLabel === 'before fees');
    need('entries', a.entries.every((e) => isInt(e.ts) && ['open', 'close'].includes(e.type) && typeof e.symbol === 'string' && typeof e.name === 'string' && typeof e.sizeUsd === 'number' && typeof e.price === 'number' && e.reason === '' && e.exitPlan === '' && Array.isArray(e.flags) && typeof e.swapId === 'string'
      && (e.type === 'open' ? !('pnl' in e) : (typeof e.pnl === 'number' && typeof e.holdMs === 'number' && typeof e.sellPct === 'number' && e.flags.length === 0))));
    need('entries oldest first', a.entries.every((e, i) => i === 0 || a.entries[i - 1].ts <= e.ts));
    need('openLots', a.openLots.every((l) => typeof l.mint === 'string' && typeof l.swapId === 'string' && isInt(l.ts) && typeof l.qty === 'string' && Object.keys(l).length === 4));
    const r = a.report;
    need('report keys', Object.keys(r).sort().join() === 'bestStreak,careerPatterns,cleanStreak,cleanTrades,closed,credits,exitStyle,flagsByType,flagsTotal,flats,flipFlops,grade,label,losses,notRun,patterns,payoffRatio,realized,trades,winRate,wins');
    need('grade shape (WQ-10 reversed): value, provisional flag, opens counts, evidence lines, uvu, fees label', r.grade === null || (Object.keys(r.grade).sort().join() === 'careerDeductions,careerPoints,creditPoints,credits,deductionPoints,deductions,label,opens,provisional,uvu,value,windowOpens'
      && Number.isInteger(r.grade.value) && r.grade.value >= 0 && r.grade.value <= 100 && typeof r.grade.provisional === 'boolean' && r.grade.label === 'before fees'
      && r.grade.deductions.every((d) => typeof d.type === 'string' && Number.isInteger(d.count) && Number.isInteger(d.points))
      && r.grade.credits.every((c) => Object.keys(c).sort().join() === 'count,points,type' && Number.isInteger(c.count) && Number.isInteger(c.points))));
    need('careerPatterns shape (Phase 1: patterns over the pre-20-swap scope, half band price; the grade deducts its own career layer)',
      Array.isArray(r.careerPatterns) && r.careerPatterns.every((c) => Object.keys(c).sort().join() === 'points,sentence,type' && isInt(c.points) && c.points >= 0 && typeof c.sentence === 'string'));
    need('credits evidence list — type/count/receipts, count = receipts.length, real swapIds, no points on the evidence list (points live in the grade)',
      Array.isArray(r.credits) && r.credits.every((c) => Object.keys(c).sort().join() === 'count,receipts,type' && c.count > 0 && c.count === c.receipts.length
        && c.receipts.every((x) => typeof x.swapId === 'string' && isInt(x.ts) && ['buy', 'sell'].includes(x.side) && a.entries.some((e) => e.swapId === x.swapId))
        && !('points' in c) && c.receipts.every((x) => !('points' in x))));
    need('report label/realized', r.label === 'wallet' && typeof r.realized.usd === 'string' && r.realized.label === 'before fees' && typeof r.realized.source === 'string');
    need('winRate', r.winRate === null ? r.wins + r.losses === 0 : r.winRate === (r.wins / (r.wins + r.losses)) * 100);
    need('payoffRatio', r.payoffRatio === null || typeof r.payoffRatio === 'number');
    need('flipFlops/exitStyle', Object.keys(r.flipFlops).sort().join() === 'count,total' && Object.keys(r.exitStyle).sort().join() === 'partialWins,winExits');
    need('patterns keys', Object.keys(r.patterns).sort().join() === 'disposition,martingale,pace,tilt,tiltCloseTs');
    need('§11.18 #6: if tilt contains {time}, tiltCloseTs is a non-null integer', !(typeof r.patterns.tilt === 'string' && r.patterns.tilt.includes('{time}')) || (r.patterns.tiltCloseTs != null && isInt(r.patterns.tiltCloseTs)));
    need('patterns tilt token', r.patterns.tilt === null ? r.patterns.tiltCloseTs === null : (r.patterns.tilt.includes('{time}') && isInt(r.patterns.tiltCloseTs)));
    need('notRun', r.notRun.every((n) => typeof n.stat === 'string' && typeof n.reason === 'string'));
    need('flagsByType only >0, count = receipts.length, receipts open-side with real swapIds', r.flagsByType.every((f) => f.count > 0 && f.count === f.receipts.length && Object.keys(f).sort().join() === 'count,receipts,type'
      && f.receipts.every((x) => Object.keys(x).sort().join() === 'flag,mint,mintShort,side,swapId,ts,usd' && x.side === 'buy' && typeof x.usd === 'string' && isInt(x.ts) && a.entries.some((e) => e.swapId === x.swapId && e.type === 'open'))));
    need('grade present iff the wallet has opens (WQ-10 reversed)', (r.grade !== null) === (r.trades > 0) && (r.grade === null || r.grade.opens === r.trades));
    const c = a.costColumn;
    need('costColumn', Object.keys(c).sort().join() === 'clean,label,rows,scored,stillOpen,trades' && c.scored === false && c.label === 'before fees' && c.rows.length === 6 && c.rows[5].habit === 'Any flag'
      && c.rows.map((x) => x.habit).slice(0, 5).join() === m.coverage.run.join()
      && [...c.rows, c.clean].every((x) => Object.keys(x).sort().join() === 'habit,label,realizedPnlUsd,trades,withResult' && typeof x.realizedPnlUsd === 'string' && x.label === 'before fees') && c.clean.habit === 'Clean');
    need('stillOpen/trades', c.stillOpen.every((o) => Object.keys(o).sort().join() === 'flags,mintShort,note,swapId,ts,usd' && o.note === 'still open, not counted' && typeof o.usd === 'string')
      && c.trades.every((t) => Object.keys(t).sort().join() === 'flagTypes,mintShort,realizedPnlUsd,settledShare,slices,swapId,ts' && (t.realizedPnlUsd === null || typeof t.realizedPnlUsd === 'string')
        && t.slices.every((s) => Object.keys(s).sort().join() === 'closeSwapId,pnlUsd,qty' && typeof s.qty === 'string' && typeof s.pnlUsd === 'string')));
    return bad;
  }
  // Synthetic wallet pages (cap, failure, progress and cancel need many rows).
  const stamp = (i) => new Date(T0 - i * 1000).toISOString().replace('.000', '');
  const synth = (i) => ({ id: `solana_${1000 + i}_tx${i}_0_1`, type: 'trade', attributes: { pool_address: 'P', pool_dex: 'd', block_number: 1000 + i, block_timestamp: stamp(i), tx_hash: `tx${i}`, tx_from_address: 'W', kind: 'buy', from_token_address: WSOL, to_token_address: `M${String(i).padStart(4, '0')}abcdefghijklmnopqrstuvwxyz0123456789`, from_token_amount: '1', to_token_amount: '10', price_from_in_usd: '100', price_to_in_usd: '10', price_from_in_currency_token: '1', price_to_in_currency_token: '0.1', volume_in_usd: '100', is_anomalous: false } });
  function stubClient(pages, { failAt, failCode = 'RATE_LIMITED', hold } = {}) {
    const calls = [];
    return {
      calls,
      async fetchTradesPage(address, { cursor, signal }) {
        calls.push({ address, cursor });
        if (hold) await hold(calls.length, signal);
        if (signal && signal.aborted) throw new MirrorError('UPSTREAM_ERROR', 'cancelled');
        if (failAt && calls.length === failAt) throw new MirrorError(failCode, 'CoinGecko responded 429');
        const i = cursor == null ? 0 : Number(String(cursor).split('~')[1]);
        return { rows: pages[i], nextCursor: i + 1 < pages.length ? `c~${i + 1}` : null, ms: 1 };
      },
    };
  }
  const PG = (n, per = 300) => Array.from({ length: n }, (_, p) => Array.from({ length: per }, (_, i) => synth(p * per + i)));
  const { MirrorError } = require('../mirror/errors');
  {
    const A = keypair().address;
    const NOWC = T0 + 1000;
    // READY — the golden sample (real normalise+analyse, incl. a hop, a tilt, a flag)
    const gc = { calls: [], async fetchTradesPage(a, { cursor }) { this.calls.push(cursor); return cursor ? { rows: [], nextCursor: null } : { rows: GOLDEN.data, nextCursor: 'x' }; } };
    const ready = await createMirrorService({ client: gc, now: () => NOWC }).get(A);
    check('contract READY (golden): every §11.4 shape and invariant holds', JSON.stringify(contractProblems(ready)) === '[]');
    check('contract READY: reason null, error null, cap null; 15 swaps = 11 buys + 4 sells; collapsed hops counted outside skipped', ready.meta.state === 'READY' && ready.meta.reason === null && ready.meta.error === null && ready.meta.cap === null
      && ready.meta.swapCount === 15 && ready.meta.counts.buys === 11 && ready.meta.counts.sells === 4 && ready.meta.counts.collapsedTx >= 1 && ready.meta.counts.hopRows >= 2 && !('collapsedTx' in ready.meta.skipped));
    check('contract: numbers are raw — realized.usd and costColumn dollars are decimal strings, entry sizes are numbers, no preformatted "$" strings anywhere', typeof ready.analysis.report.realized.usd === 'string' && /^-?\d+(\.\d+)?$/.test(ready.analysis.report.realized.usd) && typeof ready.analysis.entries[0].sizeUsd === 'number' && !/"\$|\$\d/.test(JSON.stringify(ready.analysis, (k, v) => (k === 'flags' || k === 'flag' || k === 'patterns' ? undefined : v))));
    check('contract: tilt sentence carries the literal {time} and tiltCloseTs (no server-locale clock text), other patterns unchanged', /\(\{time\}\)/.test(ready.analysis.report.patterns.tilt) && ready.analysis.report.patterns.tiltCloseTs > 0 && !/\d{1,2}\/\d{1,2}\/\d{4}|GMT|UTC/.test(ready.analysis.report.patterns.tilt));
    check('contract READY: flagsByType is empty for the golden wallet under the Phase 1 bands (its pre-bands sizing flag was a 1.008x trade, under the 1.1x floor) — no receipts to tie', ready.analysis.report.flagsByType.length === 0 && ready.analysis.report.flagsTotal === 0);
    check('contract: cap boundary — a READY result never reports capBoundaryTx (invariant 7)', ready.meta.skipped.capBoundaryTx === 0);

    // READY / WALLET_EMPTY
    const emp = await createMirrorService({ client: stubClient([[]]), now: () => NOWC }).get(A);
    check('contract READY/WALLET_EMPTY: non-error, text "No trades in this window", analysis present with zero counts', JSON.stringify(contractProblems(emp)) === '[]' && emp.meta.reason.code === 'WALLET_EMPTY' && emp.meta.state === 'READY' && emp.analysis.report.trades === 0 && emp.analysis.report.winRate === null && emp.analysis.report.payoffRatio === null);

    // PARTIAL / CAP_REACHED (pages of 100 so the 300-row cap takes a few pages to reach;
    // 50-row pages no longer fit the single-chunk walk's hard page budget — the budget is
    // chunks x (cap/perPage + 3) and the 30-day window is one chunk; production perPage is 300)
    const capClient = stubClient(PG(4, 100));
    const capSvc = createMirrorService({ client: capClient, now: () => NOWC });
    const cap = await capSvc.get(A);
    check('contract PARTIAL/CAP_REACHED: shapes + invariants; exactly the newest 300 rows; cap.from = oldest kept; text null (the FE builds the string)', JSON.stringify(contractProblems(cap)) === '[]' && cap.meta.state === 'PARTIAL' && cap.meta.reason.code === 'CAP_REACHED' && cap.meta.reason.text === null
      && cap.meta.rowCount === 300 && cap.meta.cap.from === stamp(299) && cap.meta.cap.to === stamp(0) && capClient.calls.length === 3 && cap.meta.pages === 3);
    {
      // inv 7: the oldest kept row's tx continues into the cut (same tx_hash on rows 299 and 300): skipped and counted, never collapsed.
      const pg = PG(4, 100); pg[3][0].attributes.tx_hash = pg[2][99].attributes.tx_hash;
      const c = await createMirrorService({ client: stubClient(pg), now: () => NOWC }).get(A);
      check('contract (§11.4 inv 7, C-5): CAP_REACHED skips the incomplete oldest-edge tx → skipped.capBoundaryTx 1, 299 swaps', c.meta.skipped.capBoundaryTx === 1 && c.meta.swapCount === 299 && cap.meta.skipped.capBoundaryTx === 1 && cap.meta.swapCount === 299);
      const pg2 = PG(3, 100); pg2[1][0].attributes.tx_hash = pg2[0][99].attributes.tx_hash;
      const f = await createMirrorService({ client: stubClient(pg2, { failAt: 2 }), now: () => NOWC }).get(A);
      check('contract (§11.4 inv 7, C-8): PAGE_FAILED applies the same boundary skip under the same key', f.meta.reason.code === 'PAGE_FAILED' && f.meta.skipped.capBoundaryTx === 1 && f.meta.swapCount === 99);
    }
    check('contract: no server-built cap sentence anywhere in the body ("newest 300" is the FE\'s, §11.9)', !/newest \d+/.test(JSON.stringify(cap)));
    const cap2 = await capSvc.get(A);
    check('cache (WQ-24): CAP_REACHED IS cached 300 s (no new walk), shapes still valid with cached:true', cap2.meta.cached === true && capClient.calls.length === 3 && JSON.stringify(contractProblems(cap2)) === '[]' && cap2.meta.state === 'PARTIAL');
    // exactly 300 rows, no next page → READY (single chunk: one full page, nothing older to walk)
    const exact = await createMirrorService({ client: stubClient(PG(1, 300)), now: () => NOWC }).get(A);
    check('contract: exactly 300 rows with no further page is READY, not PARTIAL', exact.meta.state === 'READY' && exact.meta.rowCount === 300 && exact.meta.cap === null && JSON.stringify(contractProblems(exact)) === '[]');

    // PARTIAL / PAGE_FAILED
    const pfClient = stubClient(PG(2, 100), { failAt: 2 });
    let nowF = NOWC;
    const pfSvc = createMirrorService({ client: pfClient, now: () => nowF });
    const pf = await pfSvc.get(A);
    check('contract PARTIAL/PAGE_FAILED: page 1 kept (100 rows), meta.error {RATE_LIMITED, reason}, cap null, text null', JSON.stringify(contractProblems(pf)) === '[]' && pf.meta.state === 'PARTIAL' && pf.meta.reason.code === 'PAGE_FAILED' && pf.meta.reason.text === null
      && pf.meta.error.code === 'RATE_LIMITED' && /CoinGecko responded 429/.test(pf.meta.error.reason) && pf.meta.cap === null && pf.meta.rowCount === 100 && pf.meta.pages === 1 && pf.meta.range.from === stamp(99));
    const tiltOk = (label, body) => {
      const t = body.analysis.report.patterns;
      const ok = !(typeof t.tilt === 'string' && t.tilt.includes('{time}')) || (t.tiltCloseTs != null && Number.isInteger(t.tiltCloseTs));
      check(`§11.18 #6 (${label}): whenever patterns.tilt contains {time}, tiltCloseTs is a non-null integer`, ok);
    };
    tiltOk('READY', ready);
    tiltOk('WALLET_EMPTY', emp);
    tiltOk('CAP_REACHED', cap);
    tiltOk('PAGE_FAILED', pf);
    tiltOk('exactly 300 rows', exact);
    const pf2 = await pfSvc.get(A);
    check('cache (WQ-24 default): PAGE_FAILED is NOT cached — the next request walks again from page 1 (and here succeeds)', pf2.meta.cached === false && pf2.meta.state === 'READY' && pfClient.calls.length === 4 && pfClient.calls[2].cursor == null);
    for (const code of ['PLAN_UNAVAILABLE', 'UPSTREAM_ERROR']) {
      const r = await createMirrorService({ client: stubClient(PG(4, 100), { failAt: 2, failCode: code }), now: () => NOWC }).get(A);
      check(`contract PAGE_FAILED carries ${code} in meta.error`, r.meta.error.code === code && r.meta.state === 'PARTIAL' && JSON.stringify(contractProblems(r)) === '[]');
    }
    const keepFailed = createMirrorService({ client: stubClient(PG(4, 100), { failAt: 3 }), now: () => NOWC, cacheFailed: true });
    await keepFailed.get(A); const kf = await keepFailed.get(A);
    check('switch MIRROR_CACHE_FAILED=true (§11.17 V-1) caches the PAGE_FAILED PARTIAL only', kf.meta.cached === true && kf.meta.reason.code === 'PAGE_FAILED');
    for (const code of ['RATE_LIMITED', 'PLAN_UNAVAILABLE', 'UPSTREAM_ERROR']) {
      const c = { calls: 0, async fetchTradesPage() { this.calls += 1; throw new MirrorError(code, 'CoinGecko responded 0'); } };
      const svc = createMirrorService({ client: c, now: () => NOWC, cacheFailed: true });
      const e1 = await svc.get(A).catch((e) => e);
      const n = c.calls;
      const e2 = await svc.get(A).catch((e) => e);
      check(`V-1: MIRROR_CACHE_FAILED=true never caches a no-row ${code} (second get walks again, cache size 0)`, e1.code === code && e2.code === code && c.calls > n && svc._size() === 0);
    }
  }

  // ---- errors with no row read: only the HTTP error body ----
  {
    const mk = (status) => async () => ({ ok: false, status, json: async () => ({ error: 'sk-leak-should-not-appear' }) });
    for (const [status, code, http_, reason] of [[401, 'PLAN_UNAVAILABLE', 503, 'Wallet Mirror unavailable'], [403, 'PLAN_UNAVAILABLE', 503, 'Wallet Mirror unavailable'], [429, 'RATE_LIMITED', 429, null], [500, 'UPSTREAM_ERROR', 502, null]]) {
      const S = await startRoutes(mk(status), () => T0);
      const p = await S.prove(keypair());
      const r = await S.req('GET', ROUTES.report, { cookie: p.cookie });
      check(`error (no row read): CoinGecko ${status} → HTTP ${http_} ${code}, body exactly {error:{code,reason}}${reason ? `, reason "${reason}"` : ''}`, r.status === http_ && r.json.error.code === code && ERR_SHAPE(r.json) && (reason === null || r.json.error.reason === reason) && !JSON.stringify(r.json).includes('sk-leak'));
      S.close();
    }
    const S = await startRoutes(async () => ({ ok: true, status: 200, json: async () => ({ junk: true }) }), () => T0);
    const p = await S.prove(keypair());
    const r = await S.req('GET', ROUTES.report, { cookie: p.cookie });
    check('error: an unreadable CoinGecko payload with no row → 502 UPSTREAM_ERROR', r.status === 502 && r.json.error.code === 'UPSTREAM_ERROR' && ERR_SHAPE(r.json));
    S.close();
    const svc = createMirrorService({ client: createWalletClient({ apiKey: FAKE_KEY, plan: 'pro', fetchImpl: mk(429) }), now: () => T0 });
    const a1 = await svc.get(keypair().address).catch((e) => e);
    check('cache: an error is not cached (size 0)', a1.code === 'RATE_LIMITED' && svc._size() === 0);
  }
  check('taxonomy (§11.6): TOO_BUSY_CAP is gone; the wire codes are exactly the contract list (proof + challenge-cap codes added by Audit45)', !('TOO_BUSY_CAP' in require('../mirror/errors').CODES)
    && Object.keys(require('../mirror/errors').CODES).sort().join() === 'ADDRESS_MISMATCH,BAD_REQUEST,CHALLENGE_EXPIRED,CHALLENGE_RATE_LIMITED,CHALLENGE_UNKNOWN,INVALID_ADDRESS,MESSAGE_ALTERED,NONCE_REPLAYED,NOT_PROVEN,PLAN_UNAVAILABLE,PROOF_EXPIRED,PROOF_NOT_FOUND,PROOF_UNAVAILABLE,RATE_LIMITED,SIGNATURE_INVALID,SIGNATURE_LENGTH,UPSTREAM_ERROR');
  {
    const api = require('../mirror/api');
    check('api.js (§11.16 #1 + proof receipts, Eric 2026-12-05): routes = challenge, verify, session, logout, report, progress, txproof (no swaps); no capReason; skip keys per §11.4; META has range and error, not boundaryTx/empty',
      Object.keys(api.ROUTES).sort().join() === 'challenge,logout,prefix,progress,report,session,txproof,verify' && !('capReason' in api.COPY) && Object.keys(api.SKIP).sort().join() === [...SKIP_KEYS].sort().join()
      && 'range' in api.META && 'error' in api.META && !('boundaryTx' in api.META) && !('empty' in api.META) && api.COOKIE === 'mirror_proof');
  }

  // ---- progress and cancel (§11.8) ----
  {
    const A = keypair().address;
    // service level: progress registry fills while walking and zeroes at the end
    let release; const gate = new Promise((r) => { release = r; });
    const client = stubClient(PG(3, 100), { hold: async (n) => { if (n === 3) await gate; } });
    const svc = createMirrorService({ client, now: () => T0 });
    check('progress: idle → {fetching:false, pages:0, rows:0}', JSON.stringify(svc.progress(A)) === '{"fetching":false,"pages":0,"rows":0}');
    const p = svc.get(A);
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
    check('progress: mid-walk → fetching:true with pages and rows so far (2 pages, 200 rows), never a total', JSON.stringify(svc.progress(A)) === '{"fetching":true,"pages":2,"rows":200}');
    release(); await p;
    check('progress: zeroed when the walk ends', JSON.stringify(svc.progress(A)) === '{"fetching":false,"pages":0,"rows":0}');

    // cancel: a single waiter leaves → the walk aborts, no further request, nothing cached
    let rel2; const g2 = new Promise((r) => { rel2 = r; });
    const c2 = stubClient(PG(5, 100), { hold: async (n, signal) => { if (n === 2) await Promise.race([g2, new Promise((r) => signal.addEventListener('abort', r, { once: true }))]); } });
    const s2 = createMirrorService({ client: c2, now: () => T0 });
    const ctl = new AbortController();
    const w = s2.get(A, { signal: ctl.signal }).then(() => 'resolved', (e) => e.name);
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
    ctl.abort();
    check('cancel: the aborted request rejects CancelledError', (await w) === 'CancelledError');
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
    rel2();
    check('cancel: the last waiter leaving aborts the walk — no further CoinGecko request (2 calls, not 5), rows discarded, nothing cached, progress zero', c2.calls.length === 2 && s2._size() === 0 && JSON.stringify(s2.progress(A)) === '{"fetching":false,"pages":0,"rows":0}');

    // two tabs joined: one leaves, the walk keeps running for the other
    let rel3; const g3 = new Promise((r) => { rel3 = r; });
    const c3 = stubClient(PG(3, 100), { hold: async (n) => { if (n === 2) await g3; } });
    const s3 = createMirrorService({ client: c3, now: () => T0 });
    const ctlA = new AbortController(); const ctlB = new AbortController();
    const wa = s3.get(A, { signal: ctlA.signal }).then(() => 'resolved', (e) => e.name);
    const wb = s3.get(A, { signal: ctlB.signal });
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
    ctlA.abort(); rel3();
    const rb = await wb;
    check('cancel: a walk another tab joined keeps running for it (TE-9 join + §11.8)', (await wa) === 'CancelledError' && rb.meta.rowCount === 300 && c3.calls.length === 3 && s3._size() === 1);

    // a disconnect (clear) mid-walk drops the result
    let rel4; const g4 = new Promise((r) => { rel4 = r; });
    const c4 = stubClient(PG(3, 100), { hold: async (n, signal) => { if (n === 2) await Promise.race([g4, new Promise((r) => signal.addEventListener('abort', r, { once: true }))]); } });
    const s4 = createMirrorService({ client: c4, now: () => T0 });
    const w4 = s4.get(A).then(() => 'resolved', (e) => e.name);
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
    s4.clear(A); rel4();
    check('logout mid-walk (clear): the in-flight result is dropped (§11.3) and the walk stops', (await w4) === 'CancelledError' && c4.calls.length === 2 && s4._size() === 0);
  }
  {
    // HTTP level: abort /report while a page is in flight → the server stops asking CoinGecko
    const calls = [];
    let release; const gate = new Promise((r) => { release = r; });
    const fetchImpl = async (url, init) => {
      calls.push(url);
      if (calls.length === 2) await Promise.race([gate, new Promise((r) => init.signal.addEventListener('abort', r, { once: true }))]);
      if (init.signal.aborted) throw new Error('aborted');
      return { ok: true, status: 200, json: async () => ({ data: PG(1)[0].slice(0, 100), meta: { next_cursor: `c${calls.length}` } }) };
    };
    const S = await startRoutes(fetchImpl, () => T0);
    const p = await S.prove(keypair());
    const ctl = new AbortController();
    const pending = S.req('GET', ROUTES.report, { cookie: p.cookie, signal: ctl.signal }).catch((e) => e.name);
    for (let i = 0; i < 20 && calls.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
    const prog = await S.req('GET', ROUTES.progress, { cookie: p.cookie });
    check('progress route: while /report is pending → {fetching:true, pages:1, rows:100}', prog.status === 200 && prog.json.fetching === true && prog.json.pages === 1 && prog.json.rows === 100);
    ctl.abort();
    await pending;
    for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 10));
    release();
    await new Promise((r) => setTimeout(r, 50));
    const prog2 = await S.req('GET', ROUTES.progress, { cookie: p.cookie });
    check('cancel (HTTP): aborting /report stops the walk — no CoinGecko request after the abort, progress back to idle, nothing cached', calls.length === 2 && prog2.json.fetching === false && S.routes._service._size() === 0);
    S.close();
  }
  {
    // §11.17 V-2: two live cookies for the same wallet
    {
      const calls = [];
      let release = null;
      let gate = null;
      const fetchImpl = async (url, init) => {
        calls.push(url);
        if (url.includes('cursor=') && gate) {
          await Promise.race([gate, new Promise((r) => init.signal.addEventListener('abort', r, { once: true }))]);
          if (init.signal.aborted) throw new Error('aborted');
        }
        if (url.includes('cursor=')) return { ok: true, status: 200, json: async () => ({ data: [], meta: { next_cursor: null } }) };
        return { ok: true, status: 200, json: async () => GOLDEN };
      };
      const S = await startRoutes(fetchImpl, () => T0);
      const A = keypair();
      const p1 = await S.prove(A);
      const p2 = await S.prove(A); // second cookie, same wallet; p1 is still live
      const s1 = await S.req('GET', ROUTES.session, { cookie: p1.cookie });
      const s2 = await S.req('GET', ROUTES.session, { cookie: p2.cookie });
      check('V-2 setup: two live proofs for the same wallet', s1.json.proven === true && s2.json.proven === true && s1.json.address === A.address && s2.json.address === A.address);
      const first = await S.req('GET', ROUTES.report, { cookie: p1.cookie });
      const nCached = calls.length;
      const hit = await S.req('GET', ROUTES.report, { cookie: p2.cookie });
      check('V-2 setup: the second cookie shares the cached READY result', first.status === 200 && hit.json.meta.cached === true && calls.length === nCached);
      const out = await S.req('POST', ROUTES.logout, { cookie: p1.cookie });
      const after1 = await S.req('GET', ROUTES.session, { cookie: p1.cookie });
      const after2 = await S.req('GET', ROUTES.session, { cookie: p2.cookie });
      const dead = await S.req('GET', ROUTES.report, { cookie: p1.cookie });
      check('V-2: logout ends only its own proof — the other cookie stays proven, the logged-out cookie is dead', out.status === 200 && after1.json.proven === false && after2.json.proven === true && after2.json.address === A.address && dead.status === 401);
      const again = await S.req('GET', ROUTES.report, { cookie: p2.cookie });
      check('V-2: logout clears the wallet cache — the remaining session re-walks (cached:false, new CoinGecko calls)', again.status === 200 && again.json.meta.cached === false && calls.length > nCached && S.routes._proofs.hasLive(A.address));
      S.close();
    }
    {
      const calls = [];
      let release = null;
      let gate = null;
      const fetchImpl = async (url, init) => {
        calls.push(url);
        if (url.includes('cursor=') && gate) {
          await Promise.race([gate, new Promise((r) => init.signal.addEventListener('abort', r, { once: true }))]);
          if (init.signal.aborted) throw new Error('aborted');
        }
        if (url.includes('cursor=')) return { ok: true, status: 200, json: async () => ({ data: [], meta: { next_cursor: null } }) };
        return { ok: true, status: 200, json: async () => GOLDEN };
      };
      const S = await startRoutes(fetchImpl, () => T0);
      const A = keypair();
      const p1 = await S.prove(A);
      const p2 = await S.prove(A);
      gate = new Promise((r) => { release = r; });
      const pending = S.req('GET', ROUTES.report, { cookie: p2.cookie });
      for (let i = 0; i < 40 && calls.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
      const mid = await S.req('GET', ROUTES.progress, { cookie: p2.cookie });
      const nMid = calls.length;
      const out = await S.req('POST', ROUTES.logout, { cookie: p1.cookie });
      const still = await S.req('GET', ROUTES.progress, { cookie: p2.cookie });
      check('V-2: logout of one cookie does not abort a walk another live proof is waiting on', out.status === 200 && mid.json.fetching === true && still.json.fetching === true && calls.length === nMid);
      release();
      const body = await pending;
      check('V-2: the remaining session still receives the in-flight report (200, not cancelled)', body.status === 200 && body.json.analysis && body.json.meta.cached === false);
      S.close();
    }
    {
      const calls = [];
      let release = null;
      let gate = null;
      const fetchImpl = async (url, init) => {
        calls.push(url);
        if (url.includes('cursor=') && gate) {
          await Promise.race([gate, new Promise((r) => init.signal.addEventListener('abort', r, { once: true }))]);
          if (init.signal.aborted) throw new Error('aborted');
        }
        if (url.includes('cursor=')) return { ok: true, status: 200, json: async () => ({ data: [], meta: { next_cursor: null } }) };
        return { ok: true, status: 200, json: async () => GOLDEN };
      };
      const S = await startRoutes(fetchImpl, () => T0);
      const p = await S.prove(keypair());
      gate = new Promise((r) => { release = r; });
      const pending = S.req('GET', ROUTES.report, { cookie: p.cookie }).catch((e) => e);
      for (let i = 0; i < 40 && calls.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
      const nMid = calls.length;
      await S.req('POST', ROUTES.logout, { cookie: p.cookie });
      const ended = await pending;
      for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 10));
      release();
      await new Promise((r) => setTimeout(r, 30));
      const prog = await S.req('GET', ROUTES.session, { cookie: p.cookie });
      check('V-2: logout of the last proof aborts the in-flight walk — no further CoinGecko call, nothing cached, proof gone', nMid === 2 && calls.length === 2 && S.routes._service._size() === 0 && prog.json.proven === false && (ended.status === 401 || (ended && ended.name)));
      S.close();
    }

    // server.js wiring: the real server answers Mirror routes and the paper routes still work.
    const port = await new Promise((r) => { const s = http.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
    const child = spawn(process.execPath, ['server.js'], { cwd: path.join(__dirname, '..'), env: { PATH: process.env.PATH, PORT: String(port), COINGECKO_API_KEY: FAKE_KEY, COINGECKO_API_PLAN: 'pro' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let log = ''; child.stdout.on('data', (d) => { log += d; }); child.stderr.on('data', (d) => { log += d; });
    for (let i = 0; i < 50 && !/listening/.test(log); i++) await new Promise((r) => setTimeout(r, 50));
    try {
      const s = await fetch(`http://127.0.0.1:${port}${ROUTES.report}`);
      const sj = await s.text(); outputs.push(sj);
      const se = await fetch(`http://127.0.0.1:${port}${ROUTES.session}`).then((r) => r.json());
      const h = await fetch(`http://127.0.0.1:${port}/api/health`).then((r) => r.json());
      check('server.js: GET /api/mirror/report without proof → 401 NOT_PROVEN; GET /session → {proven:false}', s.status === 401 && JSON.parse(sj).error.code === 'NOT_PROVEN' && se.proven === false);
      check('server.js: /api/health unchanged', h.ok === true && h.plan === 'pro');
    } finally { child.kill(); }
    outputs.push(log);
  }

  console.log('\nTE-10 key scan (engine)');
  const blob = outputs.join('\n');
  check(`key scan: no route response, cookie, cache result or server log contains the key (${outputs.length} outputs)`, outputs.length > 20 && !blob.includes(FAKE_KEY) && (!process.env.COINGECKO_API_KEY || !blob.includes(process.env.COINGECKO_API_KEY)));

  if (failures.length) { console.log(`\n${failures.length} Mirror engine check(s) FAILED`); process.exit(1); }
  console.log(`\nAll ${passed} Mirror engine checks passed.`);
  process.exit(0);
})().catch((e) => { console.error(e.stack); process.exit(1); });

// ---- paper desk harness (real app.js, fake DOM, controlled clock) -----------
function buildPaper() {
  const els = new Map();
  const mk = (id) => {
    const el = { id, value: '', checked: false, disabled: false, textContent: '', className: '', dataset: {}, style: {}, children: [], _handlers: {}, _attrs: {},
      classList: { _s: new Set(), add(c) { this._s.add(c); }, remove(c) { this._s.delete(c); }, toggle(c, f) { (f ?? !this._s.has(c)) ? this._s.add(c) : this._s.delete(c); }, contains(c) { return this._s.has(c); } },
      addEventListener(t, fn) { this._handlers[t] = fn; }, setAttribute(k, v) { this._attrs[k] = String(v); }, getAttribute(k) { return k in this._attrs ? this._attrs[k] : null; }, removeAttribute(k) { delete this._attrs[k]; },
      querySelector: (sel) => get(sel.replace(/^#/, '')), querySelectorAll: () => [], appendChild() {}, remove() {}, click() {}, reset() {}, focus() {}, select() {} };
    let html = '';
    Object.defineProperty(el, 'innerHTML', { get: () => html, set: (v) => { html = String(v); el.textContent = html.replace(/<[^>]*>/g, ''); } });
    return el;
  };
  const get = (id) => { if (!els.has(id)) els.set(id, mk(id)); return els.get(id); };
  let prices = {};
  // Spark range [1, 200]: the sequence's prices (50–120) sit mid-range,
  // so the top/bottom flags stay inert on both engines — the fixture's
  // original intent. (Pre-Phase-1 the range was [1, 10000], inert under
  // the old percent-of-high/low rules; under range-position pricing a
  // $120 close in a $1–$10000 range sits in the bottom 2% and the paper
  // desk — which, unlike the Mirror, runs close flags — fires Sold the
  // bottom, breaking byte parity on close entries.)
  const coinOf = (id) => ({ id, symbol: id, name: id, current_price: prices[id], price_change_percentage_24h: 0, total_volume: 1e6, market_cap: 1e7, market_cap_rank: 1, image: '', sparkline_in_7d: { price: [1, 200] } });
  const sandbox = {
    console: { log() {}, warn() {}, error() {}, info() {} }, TextEncoder, URL, Blob, setTimeout, clearTimeout, AbortController,
    setInterval: () => 1, clearInterval() {},
    // The desk boots as a RETURNING visitor holding the saved form of
    // the untouched $10,000 account: since the first-visit preload
    // shipped, virgin storage would boot into the sample history and
    // its 41 scripted entries would pollute the parity log.
    localStorage: { _m: new Map([['uvutrades.v1', JSON.stringify({ cash: 10_000, realized: 0, positions: [], log: [], lastCloseByCoin: {}, lastFullCloseByCoin: {}, lastClose: null, lastTradeAt: 0 })]]), getItem(k) { return this._m.has(k) ? this._m.get(k) : null; }, setItem(k, v) { this._m.set(k, String(v)); }, removeItem(k) { this._m.delete(k); } },
    fetch: async (url) => (String(url).includes('/api/markets')
      ? { ok: true, json: async () => ({ stubbed: false, source: 'test', fetchedAt: new Date(sandbox.__now).toISOString(), markets: Object.keys(prices).map(coinOf) }) }
      : { ok: true, json: async () => ({ stubbed: false, quiet: true, source: 'test', fetchedAt: '', specials: [] }) }),
    alert() {}, confirm: () => true,
    document: { hidden: false, body: mk('body'), getElementById: get, createElement: () => mk('c'), addEventListener() {}, querySelector: () => null, querySelectorAll: () => [] },
    __now: T0,
  };
  sandbox.window = sandbox; sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(`(() => { const R = Date; class C extends R { constructor(...a) { if (a.length === 0) super(globalThis.__now); else super(...a); } static now() { return globalThis.__now; } } globalThis.Date = C; })()`, sandbox);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8'), sandbox, { filename: 'app.js' });
  const run = (c) => vm.runInContext(c, sandbox);
  const tick = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)); };
  const submit = () => get('trade-form')._handlers.submit({ preventDefault() {} });
  return {
    async step(o) {
      sandbox.__now = T0 + o.t * MIN;
      Object.assign(prices, o.px);
      await run('loadMarkets()'); await tick();
      if (o.op === 'open') {
        run(`openTradeModal('${o.id}')`);
        get('f-size').value = String(o.size); get('f-reason').value = ''; get('f-exit').value = '';
      } else {
        const id = run(`state.positions.find(p => p.coinId === '${o.id}').id`);
        run(`closePosition('${id}')`); run(`setSellPct(${o.pct})`);
        get('f-sell-pct').value = String(o.pct);
      }
      await submit(); await tick();
      const e = run('state.log[state.log.length - 1]');
      if (!e || e.ts !== sandbox.__now) throw new Error(`paper harness: step at t=${o.t} wrote no trade`);
      return JSON.parse(JSON.stringify(e));
    },
    log: () => JSON.parse(JSON.stringify(run('state.log'))),
    report: () => JSON.parse(JSON.stringify(run('habitReport()'))),
  };
}
