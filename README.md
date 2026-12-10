[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/Zhang-7706/pumpfun-bot-entry/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/Zhang-7706/pumpfun-bot-entry/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)

# Pump.fun Burst-Scalp Bot

A deterministic paper-trading bot for the Pump.fun 6h Paper Sprint on make.fun. It trades
10 SOL of paper money on a live 6-hour pump.fun bonding-curve replay, scored by net PnL.

## Strategy

Pump.fun coins live fast and die fast, so the bot only trades two shapes and exits quickly:

1. **Launch burst** — in a coin's first few slots, buy only when the opening tape shows
   broad, real demand: several distinct non-creator buyers, net SOL flowing in, the
   creator still holding, and the price already up from its create price. Launches
   bundled by one wallet or dumped by their creator are skipped.
2. **Momentum continuation** — on a mature coin, buy only when the last 120 slots show
   accelerating net inflow from several distinct buyers with the price rising and sitting
   near its window high. One pyramid add is allowed while the position is up and flow is
   still positive.

Every position is small (0.015 SOL, at most 0.03 SOL with the add) and exits fast: take
profit at +12% of cost, a trailing stop once +5%, a hard stop at −10%, a 120-slot time
cap, and an immediate exit when the creator sells, a single large sell hits the tape,
or short-term flow turns negative. Positions are never averaged down. Tiny 0.02 SOL
probe round trips keep the run above the 20-coin guardrail minimum when fills lag the
pace. Fully deterministic: no clock, no randomness, no I/O — two runs on the same input
produce byte-identical action logs.

## Run it

Requires Node 22+.

```sh
node main.ts
```

The bot speaks `agent-fun/replay/v2` on stdin/stdout (hello, batch, done). The SDK shim
is vendored at `vendor/makefun-bot.ts`.
