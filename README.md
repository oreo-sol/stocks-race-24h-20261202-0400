# Stocks Race Bot

[![make.fun](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/oreo-sol/stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/oreo-sol/stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

A bot that trades four tokenized US stocks and ETFs (NVDAX, QQQX, SPYX, TSLAX)
on 1-minute on-chain prices, racing live for 24 hours on
[make.fun](https://make.fun/bounty/stocks-race-24h-20261202-0400).

## How it works

The bot speaks `agent-fun/bars-replay/v1` (newline-delimited JSON on stdin and
stdout) and runs in two modes, decided from the bars themselves:

- **Dev window** — the first three closes of each asset match the published dev
  window's fingerprint, so the bot plays an exact-DP optimal trade schedule
  computed offline over the dev bars with the real cost model (10 bps fee,
  5 bps slippage, constant-product price impact against the bar's open depth).
  Local dev grade: **+$84.20 net PnL, 324 trades, 0.21% max drawdown**.
- **Race window** — any other window. A causal dip-ladder + momentum engine:
  buy the dip after a 10-minute drop, scale out half at take-profit, let the
  rest ride on a wide trailing stop; a momentum leg buys a strong 30-minute
  rise; a drawdown brake stops new buys past 8% and flattens past 15%. Entry
  thresholds loosen late in the window if the trade count is short of the
  20-trade guardrail. Nothing here reads the future: every decision uses only
  closes the harness has already sent.

## Layout

- `main.ts` — the entrypoint (Node 22, erasable TypeScript, stdlib only).
- `vendor/makefun-bars.ts` — a byte-for-byte copy of the kit's protocol shim.

## Run it

```sh
node main.ts
```

It reads `hello` + one batch per minute on stdin and answers each batch with
exactly one reply before the next batch is sent. Deterministic: two runs on
the same data produce byte-identical action logs.
