# Habit Engine Calibration — Baseline v2, 2026-12-12 (Phase 1 grading)

Measured against the engine after the Phase 1 grading build (severity
bands, clock-free sizing, episode-aware credits, lifetime pattern
layer). Produced by `test/calibration.test.js` — re-run it after any
grading change (`npm run test:calibration`) and diff against this table.

**Method.** Each archetype is a scripted sequence of 20 opens (plus
their closes) replayed through the *real* scoring engine, using the
same scripted-market simulation the app's own sample-history loader
uses: `computeOpenFlags` / `computeCloseFlags` / `planVerdictFor` at
trade time, `scoreFor` over the last-20-opens window at report time.
The control is not scripted by the harness at all — it clicks the app's
real sample-history button, and the harness hard-fails unless the
sample still grades **52 (−59 / +11, You vs You 72 → 76)**.

## What Phase 1 changed (the short version)

- **Severity bands** replace flat deductions: each flag's printed
  evidence (range position, ratio, minutes, excess over Bitcoin, add
  count, trending rank) sets its price inside a published band. The
  old flat price sits mid-band.
- **Sizing up after a loss is clock-free** and fires from a 1.1× floor,
  against the most recent losing close overall or on the same token.
  (Sizing up after a win keeps its 30-minute window and shares the
  1.1× floor.)
- **Bought the top / Sold the bottom** are measured by *range
  position* — where the trade sits between the 7-day low and high —
  firing in the outer deciles (≥90% / ≤10%) and priced by depth.
- **Episode-aware credits:** a tilt episode (starting at a Revenge or
  Rapid re-entry flag, or the second consecutive sizing-up-after-a-
  loss; ending after 4 quiet hours) earns NO credits from behavior
  inside it. And a larger same-token re-entry after a pause is a
  reload, not a Walked away.
- **Patterns are priced by their measured values:** Disposition by
  R (losers held ÷ winners held), Martingale by ladder steps and
  total escalation, over the full window's ladder. Tilt (−6) and
  Pace (−4) stay flat.
- **Career layer:** the four patterns also run over pre-window
  history at half price, as their own "Career patterns" line.

## Scores as measured — v1 → v2

| # | Archetype | v1 (flat) | v2 (Phase 1) | Deductions | Credits |
|---|-----------|-----------|--------------|------------|---------|
| 1 | The Disciplined Trader | **100** | **100** | −0 | +24 |
| 5 | The Disposition Trader | **97** | **89** | −16 | +5 |
| 3 | The Revenge Tilter | **76** | **75** | −46 | +21 |
| — | Control (sample history) | **71** | **52** | −59 | +11 |
| 4 | The Martingale | **80** | **44** | −65 | +9 |
| 2 | The FOMO Chaser | **0** | **0** | −141 | +1 |

Full breakdowns (the report's own lines):

- **Disciplined — 100.** Unchanged: zero deductions, +24 credits
  (Followed the plan ×20, Cut it clean ×8, Took profit at target ×12,
  Steady sizing ×17, Walked away ×4 — points capped per type). Flat
  $800 sizing never trips the 1.1× sizing floor; no episode ever
  starts. The ceiling still saturates.
- **Disposition — 89.** His flaw is now priced by its own number:
  R ≈ 93 (47-hour losers vs 30-minute winners) lands in the top band,
  −16 instead of the flat −8. Steady sizing still refunds +5, so the
  net price of the disposition effect rose from 3 points to 11.
- **Tilter — 75.** Deductions −46, every point of it from the single
  episode (see below). Credits +21, ALL of it earned by the clean
  planned trading outside the episode span — the episode itself now
  refunds nothing.
- **Control (sample) — 52.** Deductions: Sizing up after a loss ×5
  (−25, clock-free: the 30-minute rule caught one of these in-window
  before), Bought the top ×1 (−2, in the 90–95% band), Averaging down ×1
  (−3, add #1), Sold the bottom ×1 (−2), Herd checks ×1 (−4, rank 2),
  Disposition (−8, R in the 3–5 band), Tilt window (−6), Martingale
  escalation (−9, a 4-step ladder). Credits +11 (all five types;
  Steady sizing now counts ×7 instances — two instances fell inside
  the sample's early tilt episode and no longer earn). You vs You
  72 → 76 (+4).
- **Martingale — 44.** The slow ladder is caught now: Sizing up after
  a loss ×8 (−40) fires clock-free at every rung (ratios 1.5–1.6×,
  mid-band), Averaging down ×4 (−12, first adds), Disposition (−4,
  R 2.8), Martingale escalation (−9, 4 steps). Credits +9 — his
  pauses still earn some Walked away credit where the return is a
  different token or a smaller size, but the episode rule and the
  reload rule strip most of what v1 refunded (+10 → +9 points on
  fewer instances, against far heavier deductions).
- **FOMO — 0.** Deductions −141 gross: Bought the top ×14 (−56, at
  96% of range, mid-band), Sizing up after a loss ×9 (−37, clock-free
  — rotating sizes after losses), Chasing green ×8 (−24, excess
  15 pts, low band), Herd checks ×6 (−24, top-5 ranks). The floor
  still compresses everything past −100 into the same 0.

## The tilt episode — v2 measurement

One ~28-minute episode (three SOL re-entries at $1,200 → $1,600 →
$1,900 after an $800 planned stop-out):

| Line item | v1 | v2 |
|---|---|---|
| Revenge trades ×3 | −18 | −18 (each inside 5 min: top band) |
| Sizing up after a loss ×3 | −15 | −11 (ratios 1.5× / 1.33× / 1.19×) |
| Sold the bottom ×1 (an episode exit at 5% of range) | — | −2 |
| Tilt window pattern | −6 | −6 (flat) |
| Martingale escalation pattern | −6 | −9 (the ladder is 4 rungs: the stopped-out $800 trade is rung one) |
| **Total episode cost** | **−45** | **−46** |

Cross-check: the counterfactual run — the identical trader with the
episode replaced by clean planned trades — has **0 deductions**, so
the deduction delta is the full 46 (v1: also 45 gross, but the score
delta was only 24 because in-window credits refunded the episode;
now the +21 credits are all earned outside the episode span, and the
score delta of 25 is the 100-cap compressing the counterfactual, not
a refund). **Gross episode cost 46; net deduction effect 46.**

## Separation ordering — v2

Disciplined (100) > Disposition (89) > Tilter (75) > Control/sample
(52) > Martingale (44) > FOMO (0).

Against the Phase 1 targets: Disciplined stays ≥95 ✔ · Disposition
drops materially from 97 ✔ (89) · slow Martingale drops materially
from 80 ✔ (44) · the episode lands at its gross ✔ (−46, fully
attributed) · FOMO stays 0 ✔ · the sample re-baselines 71 → 52 ✔.

## What v1's surprises look like now

1. **The slow martingale (was: grades 80, a B−).** Fixed by the
   clock-free sizing rule: the ladder itself is now the most
   expensive thing he does (−40 of −65). His rhythm no longer reads
   as discipline — episodes and the reload rule strip most of the
   Walked away refund, and sizing-flagged opens never earn Steady
   sizing.
2. **The disposition effect was nearly free (net 3 points).** Now
   priced by R: the pure archetype pays −16 (net 11 after his steady
   refund). A mild case (R 2–3) pays −4 — the band, not the flat 8.
3. **The tilter graded above the sample week.** Still true (75 vs
   52), but for an honest reason now: his window is one bad half-hour
   inside otherwise disciplined trading, while the sample week is
   messy throughout — and the sample's own early tilt episode drags
   its grade under the new rules. No part of his 75 is an episode
   refund.
4. **The floor still compresses.** FOMO's −141 gross is the same 0
   as −105 would be. The breakdown carries the information; the
   grade cannot. Unchanged by design.
5. **Steady sizing is still self-relative.** It measures consistency
   with your own typical size, not size sanity — the Oversized rule
   remains the only absolute check. Unchanged.

## History — baseline v1 (flat deductions, pre-Phase 1)

Measured at commit `3093789` (590 checks green), same method:
Disciplined **100** (−0 / +24) · Disposition **97** (−8 / +5) ·
Martingale **80** (−30 / +10) · Tilter **76** (−45 / +21) · Control
**71** (−40 / +11, You vs You 80 → 92) · FOMO **0** (−106 / +5).
Tilt episode: −45 gross, −24 net score effect. The v1 table is kept
here so any future grading change can diff against both baselines.

## Addendum — Stop breach gate (pre-submission data upgrade, 2026-12-12)

The Stop breach flag (11th flag type) judges a price PATH, so it runs
as an evaluation pass (`refreshStopBreaches`) over hourly
GeckoTerminal candles rather than inside the open/close flag
detectors. The calibration harness now feeds that pass fixture
candles built from each script's own price steps and asserts the
gate:

- **No archetype moves.** Disciplined 100 · FOMO 0 · Tilter 75 ·
  Martingale 44 · Disposition 89 · counterfactual 100 — identical
  scores AND deduction totals before and after the candle pass. Every
  archetype exit lands exactly ON its stop or carries no stop; the
  detector's strict crossing test (candle low below the stop level,
  with a 0.1% float-noise tolerance) never fires on a correct exit.
- **The sample does not move either — by design.** The pass skips
  sample state (scripted prices cannot be judged by real candles),
  so the control anchor holds at 52 / −59 / +11, You vs You 72 → 76.
  This corrects the build brief's expectation that the sample would
  move: it cannot, honestly, and the harness now pins the exemption.
- **Positive control — the Stop Sitter.** A new script: SOL opened at
  $145 with a −10% stop (level $130.50), trimmed 10% at $128 ten
  hours in, 10% more at $122, fully closed at $120 fifty hours after
  the open, plus 19 clean winning planned trades. Before candles:
  score 100 (ceiling-clamped from 104; −12 / +16). After the pass:
  deductions 12 → 19 — exactly the −7 depth band (8.0% through the
  stop), credits untouched, score 97. The flag text: "hourly candles
  (GeckoTerminal) show SOL traded through your stop at $130.50 …
  down to $120.00 — 8.0% through the stop — and you were still
  holding 39h after the crossing candle closed."

Severity bands for Stop breach (priced from the printed depth):
≤2% through the stop → −3 · 2–6% → −5 · beyond 6% → −7.

## Re-running

```
npm run test:calibration
```

The suite prints the full table and a machine-readable JSON summary.
Its hard checks: the control anchor (52 / −59 / +11 / 72 → 76), every
archetype filling the 20-open window, the disciplined trader at zero
deductions and ≥ 90, the tilt attribution footing to its line items,
and the Phase 1 regression guards (Disposition ≤ 92, Martingale ≤ 65,
episode cost ≥ 40 with every window deduction episode-caused).
Everything else is measurement, reported as found.
