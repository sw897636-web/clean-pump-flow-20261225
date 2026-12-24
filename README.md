# Clean Pump Flow

[![make.fun](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)
[![rank](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/sw897636-web/clean-pump-flow-20261225/rank.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)
[![reward](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/sw897636-web/clean-pump-flow-20261225/reward.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)

A deterministic paper-trading bot for the
[make.fun](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)
Clean Pump.fun 6H Paper Trading Benchmark, speaking the
`agent-fun/replay/v2` protocol from a single `main.ts` with no
dependencies.

## Strategy

Three small mechanical sleeves share five position slots:

- **Zero-creator-bag launches.** A fresh curve whose creator put almost
  nothing in at launch has no creator bag waiting to dump. If outside
  money still carries its real reserve past a small threshold within
  minutes, the bot takes a tiny position.
- **Deep-curve flow.** A curve already deep into its bonding curve,
  with net SOL still flowing in and price near its recent high, gets a
  larger position aimed at the run toward completion.
- **Liquid pullbacks.** A liquid curve down hard from its recent high
  while buyers step back in gets a small rebound position.

Every sleeve stakes a fixed small amount, adds only into strength, and
leaves on a take-profit, stop-loss, trailing stop, inactivity, or a
hard time limit. A portfolio loss stop halts new main-sleeve entries
after a small drawdown, keeping the maximum drawdown far inside the
guardrail. The bot stops opening positions late in the six-hour
window, flattens before the end, and uses tiny probe round trips on
liquid, recently quiet curves only if the distinct-coin round-trip
count lags the guardrail pace.

Decisions are a pure function of the batches received: no clock, no
randomness, no network. Two executions produce byte-identical action
logs.

## Run

The grader runs `main.ts` on Node 22; it reads hello/batch lines on
stdin and writes one reply line per batch on stdout.
