# Pump.fun 6H Paper Sprint (Dec 14) — birth-tape sniper

[![make.fun bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/samidyt/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2-makefun/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/samidyt/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2-makefun/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template:
10 SOL of paper money on a 6-hour pump.fun bonding-curve replay, ranked by
net PnL after every fee. Paper money only — no real funds are traded.

## Strategy

**Birth-tape sniper with a rug filter.** Every launch is watched from its
CreateEvent and judged once its opening tape is readable (1 slot after
creation). It buys only the narrow middle of launches: exactly 5 distinct
early buyers (fewer means nobody is joining; more usually means a bundled
supply waiting to dump), the creator has not sold, opening sells are small
next to opening buys, and the curve already holds enough real SOL that the
1%-of-reserve order cap allows a real position. One entry per coin, sized
at that cap, at most 5 open positions. (The 4–5 buyer widening was tested:
similar dev PnL but a worse stress median, so the narrow filter stayed;
late-window probes cover the 20-coin guardrail if snipes run short.)

**Mechanical value-based exits.** Each batch, estimated net sell proceeds
(curve impact + fees + tx fee) are compared with the position's full cost:
take profit at +60%, stop loss at −15%, a trailing giveback lock once up
15%+, a hard 16-slot time stop, and an instant exit if the creator sells
while held. The wide bands are deliberate: on a curve this young, tight
stops mostly sell the noise and pay the fee drag twice.

**Guardrail pacing.** The bar needs at least 20 coins with ≥ 0.01 SOL round
trips and ≤ 50% drawdown. If completed round trips project short late in the
window, tiny probe round trips on liquid curves top the count up.

Deterministic: a pure function of the harness hello + batches. No clock, no
randomness, no network, no environment reads, so the two grading executions
produce byte-identical action logs.

## Layout

- `main.ts` — entrypoint (`node main.ts`), wires the strategy to the shim.
- `strategy.ts` — the trading logic and its parameters.
- `vendor/makefun-bot.ts` — the kit's SDK shim, copied verbatim as its header
  instructs.
- `LICENSE` — MIT.

## Grade locally

From the kit directory:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process
```
