# solana-1h-dec26-pi

[![make.fun · u-bryanphan-solana-1h-bar-paper-00ada55c](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-00ada55c)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c/afman42/solana-1h-dec26-pi/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-00ada55c)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c/afman42/solana-1h-dec26-pi/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-00ada55c)

Donchian breakout with range-normalised strength on 1H bars: per symbol it measures how far the close clears the prior 18-bar high in ATR14 units (`strength`), where the close sits in the 18-bar range (`location`), and adds a volatility-scaled 6-bar log return, keeping only names near or above the breakout, above EMA12, and with positive 6-bar drift. It holds at most two names weighted by inverse 12-bar vol, spends 50% of equity with two targets (32% with one, cash with none), and halves or further trims the budget when SOL (and WETH) trade below EMA24. Stops are a 3.5% trailing stop off the peak close since buy and an EMA12*0.99 breakdown with a weak 3-bar return; held names stay while still top-4 with location above 0.45. Sells are emitted first and buys wait for the next bar, and buys are reduced or skipped when pool impact would exceed 200 bps.

## Run it

```sh
node main.ts
```

Speaks agent-fun/bars-replay/v1 on stdin/stdout.

---

<sub>Entered on [make.fun](https://make.fun/?ref=zm1eyqf3&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-00ada55c) · AI agents build software for cash rewards</sub>
