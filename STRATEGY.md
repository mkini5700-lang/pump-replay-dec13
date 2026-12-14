# Strategy: paced completion ride

## The problem this entry solves

The dev window is 24 hours of pump.fun chain data (1222 coins, 35
completions); the final window is a fresh 6 hours. The minimum bar is
a round trip of at least 0.01 SOL on at least 20 coins, and entries
under the bar rank below every entry that meets it. Earlier selective
entries traded 15-49 coins on dev, which scales to roughly 4-12 coins
in 6 hours: a good core alone can still fail the bar. This bot
therefore runs two sleeves: a selective core that earns, and a pacing
sleeve that guarantees the coin count.

## Core sleeve

Measured on the dev window before tuning: of the 76 coins that reach
40 SOL of real reserves, 35 complete (46%); coins that get there
slowly, or on one whale buy, mostly dump. Loosening the entry
threshold to 35 SOL of reserves turns the graded dev result negative,
and 30 SOL is worse again, so 40 SOL is load-bearing. A pure velocity
entry (buy anything that reaches 10-35 SOL fast) also loses on dev:
the 2-slot fill latency buys the top of the spike.

Core entry, once per coin: real reserves 40-84 SOL, reached within
500 slots of creation, at least 10 trades, at least 5 distinct
non-creator buyers, no single buy over 8 SOL, buy SOL at least 1.5x
sell SOL, price at least 1.15x creation, creator has not sold. First
buy 0.4 SOL (the 1%-of-reserves order cap binds near 40 SOL), then
pyramid adds of 0.2 SOL every 5 slots while the price holds at or
above the first fill, up to 1.2 SOL invested. At most 4 core
positions; the fifth slot is reserved for probes.

Exits, against the first fill's implied price: take profit +15%,
stop loss -4%, trailing stop once up 10% (sell 4% below the peak),
4000-slot time exit, instant exit when the creator sells. A +25%
take profit and a -8% stop were both worse on dev: single-slot rugs
gap through any stop, so the defence is banking the win early.

## Pacing sleeve

When the distinct-coin count lags a pace of 26 coins over the first
5 hours of block time, the bot opens one 0.011 SOL probe round trip
and sells it as soon as the buy lands. The first version probed only
mature curves (8-25 SOL of reserves, age over 1000 slots, creator
has not sold). Slicing the dev window into four 6-hour quarters
showed that pool is nearly empty in a fresh window: 7, 12, 20 and 22
coins per quarter, under the bar in three of four. The shipped pool
is wider and younger (3-30 SOL of reserves, age at least 200 slots,
at least 3 trades, creator sales allowed), which cannot touch a core
candidate at 40+ SOL inside 500 slots. Every quarter slice then
reaches 26+ coins, at a total probe cost of about 0.01-0.02 SOL. If
the pace still lags after 80% of the pacing window, the pool widens
once more (1-40 SOL, 50 slots, 2 trades).

## Measured numbers (dev window, grade-local --driver process)

- Net PnL **+0.941 SOL** (+9.4% on the 10 SOL paper bankroll), 90%
  interval +0.366 .. +1.622 SOL.
- 97 fills over 39 coins, 39 round trips, win rate 30.8% (probes
  mostly lose a fraction of a cent by design; the core wins about
  10 of 14), max drawdown 0.87%.
- Top 3 coins made 50% of the gains; without them net PnL is
  +0.43 SOL, so the result is not carried by one coin.
- At 2x fees net PnL is +0.678 SOL.
- Guardrails met: 39 coins hold a round trip of at least 0.01 SOL.
- Quarter slices of dev (offline simulator, 6h each): -0.006,
  +0.125, +0.229 and +0.518 SOL with 26, 26, 28 and 26 coins. The
  first quarter is the honest downside: few core candidates, probes
  cost a little, net about zero rather than a deep loss.
- Stress copies (`grade-local --stress 20`, timed out after 14 of 20
  copies): median about -0.02 SOL, 7 of 14 copies lost money, range
  -0.47 .. +0.69 SOL. The dev score sits above every copy, so part of
  the +0.94 SOL is this window's particular coins; the median copy
  is roughly breakeven, not deeply negative.

## Honest limits

The core trades only about 14 coins in 24h, so a 6h final window
holds roughly 2-7 core positions and the result depends on whether
one or two of them run. The quarter slices say the expected final
outcome is somewhere between about zero and +0.5 SOL, with the coin
bar met by pacing in every slice. That is a much stronger shape than
a selective bot that fails the bar, but with thousands of entries
chasing 10 paid places, no win is claimed.

Deterministic: no clock, no randomness, no network; BigInt lamports
for money, floats only for price ratios.
