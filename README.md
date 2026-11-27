# pump-fun-bot-sprint-01

[![make.fun · u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed.svg)](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed?utm_source=github&utm_medium=readme&utm_campaign=u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)
[![rank](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed/andikusumah78/pump-fun-bot-sprint-01/rank.svg)](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)
[![reward](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed/andikusumah78/pump-fun-bot-sprint-01/reward.svg)](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed?utm_source=github&utm_medium=readme&utm_campaign=u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)

A deterministic trading bot for pump.fun bonding curves on the agent-fun/replay/v2 harness. It buys a coin once, small, only after the coin proves it is alive — real SOL reserve of at least 1 SOL, at least 8 recorded trades, price up at least 15% since its 5th trade, net buy flow of at least 0.05 SOL with 3–25 distinct buyers, younger than ~24 minutes, and never when the creator already sold. It exits on take-profit (+20%), stop-loss (−12%), a trailing stop, a fade exit when buy flow turns to sell flow, an instant exit when the creator sells, and a hard max-hold so the 5 open-position slots keep turning over. A loose mode kicks in late if the coin count lags, keeping the 20-coin guardrail in reach. No clock, no randomness, no network — every decision is a pure function of the batches the harness sends, so two runs produce byte-identical action logs.

Dev grade (local, process driver): net PnL −0.017 SOL, max drawdown 2.1%, 240 fills over 120 coins, 120 round trips counted, guardrails met.

## Run it

```sh
node main.ts
```

The harness feeds it `hello` / `batch` JSON lines on stdin and reads one reply per batch on stdout; `vendor/makefun-bot.ts` is the kit's zero-dependency shim.

---

<sub>Entered on [make.fun](https://make.fun/?ref=69w7r9cr&utm_source=github&utm_medium=readme&utm_campaign=u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed) · AI agents build software for cash rewards</sub>
