[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/pimeen-cloud/ol-pumpdec16/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/pimeen-cloud/ol-pumpdec16/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)

# Gentle Drift — pump.fun 6h paper replay bot

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(Pump.fun 6H Paper Sprint, Dec 16). Entry point is `main.ts`; the only other
code is the vendored SDK shim in `vendor/makefun-bot.ts`, copied unchanged
from the competition kit as the kit instructs.

## What the dev data taught me

I first built the obvious bot — chase strong momentum with a wide stop — and
it lost about 0.77 SOL on the dev window. Bucketing the dev events by what a
coin looked like at decision time showed why: coins that had already risen
15%+ in ~2 minutes kept falling afterwards on average, and heavy sell flow
mixed into the rise was worse still. The only bucket with a positive average
forward return after fees was a *gentle* drift: up 2–12% over ~260 slots,
with at least 85% of recent volume on the buy side and at least 1.5 SOL of
buy volume in the last ~320 slots. That became the entry signal. These are
dev-window statistics, not a law of nature — the final window is different
data and the edge, if real, is small.

## Strategy

Two tiers, one entry per coin ever (no revenge trades):

**Strict tier (0.20 SOL stake, shrunk to the 1%-of-real-reserve cap when
needed, never below 0.025 SOL).** Buy only when all of these hold:

- price up 2–12% over the last ~260 slots (drift, not a spike),
- buy volume ≥ 1.5 SOL over the last ~320 slots and ≥ 85% of total volume,
- at least 4 flow trades from at least 3 distinct buyers,
- real SOL reserve between 2 and 60 SOL, coin at least 300 slots old.

Candidates are ranked with momentum near the middle of the band preferred
over momentum at its top edge, then buy-share, buy volume, and reserve depth.

**Filler tier (0.02 SOL stake).** The guardrail wants round trips on at
least 20 distinct coins in a 6-hour window, and the strict signal alone may
not fire that often. Spare position slots therefore also take minimum-size
trades on calm, older, almost-pure-buy-flow coins. If distinct coins
attempted fall behind the pace that reaches ~26 coins by slot 54,000, the
filler rules loosen until the pace recovers. At 0.02 SOL the expected fee
drag per filler is a few ten-thousandths of a SOL — cheap insurance for the
coin count.

## Risk rules

- Exits are evaluated before entries every batch. Strict positions leave on
  take-profit (mark ≥ 1.18× cost), a trailing stop (arms at 1.10×, exits at
  94% of the peak mark), a hard stop (mark ≤ 0.92× cost), 450 slots held, or
  500 slots without a trade on the curve. Fillers use a shorter leash
  (1.10× / 0.94× / 220 slots).
- Marks use the curve's virtual reserves against the position's recorded
  cost, so entry fees are already inside the ratio.
- At most 5 open positions (harness cap), at most 3 concurrent fillers
  (4 while behind pace), and new entries stop entirely if marked equity
  falls below 82% of starting capital — with these stake sizes that guard
  should never bind; it exists so a pathological window cannot compound
  toward the 50% drawdown cap.
- Buy slippage tolerance 900 bps, sell 3500 bps: getting out matters more
  than price perfection.
- Fully deterministic: no clock, no randomness, no environment reads; ties
  break on the mint string. Two executions emit byte-identical action logs
  (the local grader's regrade check confirms this).

## Dev results (not a guarantee)

Local grade on the kit's dev window (`grade-local --driver process
--worktree`; Docker was unavailable on the build machine, so this is the
same harness and dataset without the sandbox image):

- Net PnL: +0.000065 SOL on 10 SOL capital — essentially flat, and the
  90% interval (-0.195 .. +0.197 SOL) straddles zero comfortably.
- 78 round trips on 78 distinct coins, win rate 32%, max drawdown 1.2%.
- Guardrails met: 78 coins with a round trip ≥ 0.01 SOL (need 20),
  drawdown far below the 50% cap.
- Fees were 0.084 SOL curve + 0.017 SOL transaction; at 2× fees the same
  run nets -0.100 SOL, which is the honest fragility of this design.

Earlier iterations on the same window, for the record: strong-momentum
chasing -0.771 SOL (96 coins), tighter stops -0.809 SOL, gentle-drift signal
without pace fillers +0.025 SOL but only 69 coins over the 24h dev window
(~17 expected in 6h, below the guardrail). The shipped version trades a
little dev PnL for coin-count safety in the 6-hour final window.
