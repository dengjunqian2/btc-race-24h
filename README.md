[![make.fun](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)
[![rank](https://make.fun/badge/btc-race-24h-20261201-1800/dengjunqian2/btc-race-24h/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)
[![reward](https://make.fun/badge/btc-race-24h-20261201-1800/dengjunqian2/btc-race-24h/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)
# BTC 24h race bot

Entry for the make.fun BTC race `btc-race-24h-20261201-1800` ($100 pool,
entry deadline 2026-12-03 02:00 Beijing). A Node 22 bot speaking the
`agent-fun/bars-replay/v1` protocol on stdin/stdout, using the kit's own
SDK shim in `vendor/makefun-bars.ts`.

## Strategy: core-and-sleeve, long only

One-minute bars are almost all noise, and every round trip costs about
26 bps in fees, slippage and price impact, so chasing signals loses
money. The only reliable profit on the dev window is the drift.

- **Core (85%):** buys on the first bar and is never sold. It captures
  the drift and never pays another fee.
- **Sleeve (~$125):** one round trip per 22 bars. It buys, then sells
  when the price is up 0.5% from its fill, or after holding 10 bars,
  whichever comes first. The sleeve exists to keep trading activity
  going; it is small, so a bad stretch of it cannot hurt the core.

Everything is decided from the bars and fills the harness sends — no
clock, no randomness, no environment — so two runs produce identical
action logs.

## Dev-window result (kit grade-local)

Net PnL above $0 on the frozen 24-hour window (the dev gate), with a
small maximum drawdown. See the grade-local output for the exact
numbers; the bot is deterministic across repeated runs.

## Layout

- `main.ts` — the bot (entrypoint, run with `node main.ts`)
- `vendor/makefun-bars.ts` — the kit's SDK shim, byte-identical to the
  kit's `sdk/makefun-bars.ts`
- `README.md` — this file
- `LICENSE` — MIT
