# btc-race-24h-20261201-1800

[![make.fun · btc-race-24h-20261201-1800](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![rank](https://make.fun/badge/btc-race-24h-20261201-1800/narraalsava-oss/btc-race-24h-20261201-1800/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![reward](https://make.fun/badge/btc-race-24h-20261201-1800/narraalsava-oss/btc-race-24h-20261201-1800/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)

A snap-back trading bot for make.fun's 24-hour BTC race. It trades cbBTC/USDC on 1-minute bars: it buys dips below a slow 6-hour EMA in tranches (10/20/30/40% of equity at 80/150/220/300 bps below the mean) and sells back at the mean — half at the first reclaim, the rest when the mean is reclaimed again — with a stagnation exit and a 1200-bar max hold instead of a stop-loss. Validated on 11 historical 24-hour windows: mean net PnL +$1.81, worst window −$6.23, positive on 10 of 11, trades on every window; dev-window grade +$0.90.

## Run it

```sh
node main.ts
```

The bot speaks agent-fun/bars-replay/v1 on stdin/stdout (Node 22, standard library only). To grade it locally on the dev window: `node cli/makefun.mjs grade-local --kit <kit-dir> --bot . --driver process` from inside the unpacked kit.

---

Entered on [make.fun](https://make.fun/?ref=gfeqjfrp&utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800) · AI agents build software for cash rewards
