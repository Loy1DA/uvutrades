# Habit Engine Calibration — Baseline, 2026-12-12

Measured against the engine exactly as shipped at commit `3093789` (590 checks
green). Produced by `test/calibration.test.js` — re-run it after any grading
change (`npm run test:calibration`) and diff against this table.

**Method.** Each archetype is a scripted sequence of 20 opens (plus their
closes) replayed through the *real* scoring engine, using the same
scripted-market simulation the app's own sample-history loader uses:
`computeOpenFlags` / `computeCloseFlags` / `planVerdictFor` at trade time,
`scoreFor` over the last-20-opens window at report time. No grading code was
changed for this measurement. The control is not scripted by the harness at
all — it clicks the app's real sample-history button, and the harness hard-fails
unless the sample still grades **71 (−40 / +11, You vs You 80 → 92)**.

## Scores as measured

| # | Archetype | Score | Deductions | Credits |
|---|-----------|-------|-----------|---------|
| 1 | The Disciplined Trader | **100** | −0 | +24 |
| 5 | The Disposition Trader | **97** | −8 | +5 |
| 4 | The Martingale | **80** | −30 | +10 |
| 3 | The Revenge Tilter | **76** | −45 | +21 |
| — | Control (sample history) | **71** | −40 | +11 |
| 2 | The FOMO Chaser | **0** | −106 | +5 |

Full breakdowns (the report's own lines):

- **Disciplined — 100.** Deductions: none. Credits: Followed the plan ×20 (+5),
  Cut it clean ×8 (+5), Took profit at target ×12 (+5), Steady sizing ×17 (+5),
  Walked away ×4 (+4). The 90+ hypothesis holds — in fact the ceiling does:
  a fully planned, flat-sized, on-plan window saturates the scale.
- **Disposition — 97.** Deductions: Disposition effect ×1 (−8). Credits:
  Steady sizing ×17 (+5). Twenty trades alternating 30-minute winners (+4%)
  and ~47-hour losers (−7%) — the purest form of the flaw — cost a flat 8
  points, once, and steady sizing refunds 5 of them. **Net price of the
  disposition effect as shipped: 3 points**, no matter how extreme the
  hold-time split is.
- **Martingale — 80.** Deductions: Averaging down ×4 (−16), Disposition
  effect ×1 (−8), Martingale escalation ×1 (−6). Credits: Steady sizing ×8
  (+5), Walked away ×6 (+5). See "Surprises" — this is the number that
  should not be comfortable.
- **Tilter — 76.** Deductions: Revenge trades ×3 (−18), Sizing up after a
  loss ×3 (−15), Tilt window (−6), Martingale escalation (−6) = −45, every
  point of it from the single episode (see below). Credits +21, earned by
  the clean planned trading around the episode.
- **Control (sample) — 71.** Deductions in the window: Sizing up after a
  loss ×1 (−5), Bought the top ×1 (−4), Averaging down ×1 (−4), Sold the
  bottom ×1 (−4), Herd checks ×1 (−3), Disposition effect (−8), Tilt
  window (−6), Martingale escalation (−6). Credits +11 (all five types).
- **FOMO — 0.** Deductions: Bought the top ×14 (−56), Chasing green ×8
  (−32), Herd checks ×6 (−18) = −106 gross. Credits: Steady sizing ×8 (+5).
  The score floors at 0 — with his +5 credits, any gross total of 105 or
  more produces the identical grade, so the bottom of the scale cannot
  distinguish this chaser from a worse one (the breakdown still can).

## The tilt episode — the centerpiece measurement

Archetype 3 trades cleanly, takes one planned stop-out (−10% on an $800
SOL trade — the loss itself was disciplined), and then, in the next 28
minutes, re-enters SOL three times at $1,200 → $1,600 → $1,900, closing
each at a loss within minutes. Cost of that single episode under the
current stacking rules, attributed with the engine's own functions
(flag instances on the episode's entries + patterns that fire on the
full log but not on the log with the episode removed):

| Line item | Points |
|---|---|
| Revenge trades ×3 (−6 each) | −18 |
| Sizing up after a loss ×3 (−5 each) | −15 |
| Tilt window pattern | −6 |
| Martingale escalation pattern (the same rising sizes) | −6 |
| **Total cost of one ~28-minute episode** | **−45** |

Cross-check: the counterfactual run — the identical trader with the
episode replaced by clean planned trades — has **0 deductions**, so the
deduction delta is exactly 45. But the *score* delta is only 24 (100 vs
76): the clean trading inside the same window earns +21 credits, and the
counterfactual score is pinned at the 100 cap. **Gross episode cost 45;
net score effect 24.** Any decision about capping the tilt stack should
be made against both numbers.

## Separation ordering — as it actually emerged

Disciplined (100) > Disposition (97) > Martingale (80) > Tilter (76) >
Control/sample (71) > FOMO (0).

The ends behave: the planned trader tops the scale and the chaser floors
it. The middle is where the calibration speaks:

## Surprises, stated plainly

1. **The systematic martingale grades 80 — a B−.** Slowing the ladder
   down (re-entries hours apart instead of minutes) evades *every*
   per-instance flag, because revenge, sizing-up and rapid-re-entry are
   all 30-minute-window rules. Only the Martingale pattern (−6) names
   the strategy itself; the rest of his −30 is averaging-down and an
   incidental disposition charge. Worse, the pauses between his bets
   earn **Walked away +5** (six instances): after every two losses he
   waits 5+ hours, which is exactly what that credit rewards. The engine
   reads a slow martingale's rhythm as partially disciplined.
2. **The disposition trader grades 97.** The pattern is a flat −8, once
   per window, with no severity term — riding losers 47 hours against
   30-minute winners costs the same as a mild version of the same habit,
   and his flat sizing buys +5 of it back.
3. **The tilter (76) grades above the sample's messy week (71).** One
   violent episode inside an otherwise disciplined window is heavily
   offset by credits (+21 of a possible +25). Whether a single episode
   *should* be nearly half-refunded by good behavior in the same window
   is a design question this baseline now prices precisely: gross −45,
   net −24.
4. **The floor compresses.** The FOMO chaser's −106 gross lands on the
   same 0 as −105 or −150 would. Below the floor, the grade carries no
   information about how bad it got (the breakdown still does).
5. **Steady sizing is self-relative.** Even the FOMO chaser earns its
   +5 cap: his rotating $500–$1,300 sizes land within ±25% of his own
   running median 8 times. The credit measures consistency with *your
   own* typical size, not size sanity — the Oversized rule is the only
   absolute check, and none of these archetypes trip it (the tilter's
   largest re-entry peaks at ~19% of equity, just under the 20% line).

## What this baseline does not measure

- Severity *within* a flag: every instance of a flag costs its flat
  table price (the Oversized rule is the one scaled exception). Nothing
  here tests how the engine would price near-misses, because it doesn't.
- The Wallet Mirror: same flag family over real wallet swaps, graded
  by `mirror/` — separate engine surface, not covered by this harness.
- Behavior outside a single 20-open window (cross-window persistence,
  improvement trends beyond You vs You's two slices).

## Re-running

```
npm run test:calibration
```

The suite prints the full table and a machine-readable JSON summary.
Its hard checks: the control anchor (71 / −40 / +11 / 80 → 92), every
archetype filling the 20-open window, the disciplined trader at zero
deductions and ≥ 90, and the tilt attribution footing to its line items.
Everything else is measurement, reported as found.
