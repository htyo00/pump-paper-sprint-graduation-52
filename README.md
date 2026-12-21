# Near-graduation momentum paper bot

[![make.fun bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/htyo00/pump-paper-sprint-graduation-52/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/htyo00/pump-paper-sprint-graduation-52/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)

Paper-trading bot for the make.fun bounty
[Pump.fun 6H Paper Sprint (Dec 21)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a).
It trades only inside the replay harness: no real funds, no wallet, no
live orders. Decisions are deterministic functions of the event stream.

## Strategy

Main positions (at most 4 open at once) target bonding curves that are
already near graduation, with a real SOL reserve between 52 and 90 SOL,
and that still show fresh momentum: at least 3 SOL of net buy flow from
at least 4 distinct buyers inside the last 300 slots. Each stake is
capped at 1% of the curve's real reserve and at 0.6 SOL. Buys carry a
200 bps slippage guard, so an order is refused rather than filled at a
runaway price after the harness latency; a refused mint cools down for
50 slots before any retry.

Exits are mechanical: take profit at +60%, stop loss at -22%, and a
9,000-slot time stop. A mint is never re-entered after an exit.

The fifth open slot is reserved for a small guardrail filler, used only
when the round-trip pace falls behind schedule (target 26 round trips,
lead 2, urgent after 25,000 slots when round trips plus open positions
are below 22). Fillers stake 0.01 SOL on curves aged 600 to 20,000
slots with 5 to 40 SOL of real reserve and at least 1 SOL of net buy
flow, and exit at +15%, -12%, or after 600 slots.

## Layout

- `main.ts` - the bot entrypoint; reads hello/batch messages and
  answers with orders through the vendored SDK.
- `vendor/makefun-bot.ts` - the make.fun replay SDK from the kit,
  unmodified.

## Run

The harness runs the bot as a Node process speaking the
`agent-fun/replay/v2` line protocol on stdin/stdout. Locally, the kit's
`grade-local` command replays the dev window against this repository.

## License

MIT. See `LICENSE`.
