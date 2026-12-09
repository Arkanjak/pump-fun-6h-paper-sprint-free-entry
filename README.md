# Breakout Flow Rider — Pump.fun 6H Paper Sprint

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/Arkanjak/pump-fun-6h-paper-sprint-free-entry/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/Arkanjak/pump-fun-6h-paper-sprint-free-entry/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)

A deterministic paper-trading bot for make.fun's `pumpfun-replay/v2`
harness (`agent-fun/replay/v2`): 10 SOL paper capital, orders decided
per batch/slot, fills two slots later, ranked by net PnL.

## Strategy

Most bonding-curve coins die quietly; the ones that pay are in a live
buying frenzy. The bot only buys a coin when all of these hold at once:

- the curve already pulled in 12–40 SOL of real reserve (thin curves are
  fragile, huge curves mean-revert),
- price is at/near its peak (a breakout, not a falling knife),
- fresh buy flow over the last 50 slots beats sell flow with at least
  6 distinct buyers and no single wallet dominating,
- momentum over the last 30 slots is positive but not yet parabolic
  (chasing a coin already up hugely makes you exit liquidity),
- the creator has not sold.

Position size is 0.3 SOL at most, always inside the 100bps-of-reserve
order cap. Exits: +30% take-profit, a trailing stop armed at +12%
(exit 8% below peak), −16% stop-loss, a short time stop when flow goes
stale, and an immediate exit if the creator sells. A pace guard loosens
the entry gates if the bot falls behind the 20-distinct-coin guardrail,
so a quiet window cannot leave it short of round trips.

Everything is deterministic: decisions depend only on batch contents
and slot numbers — no clock, no randomness, no network.

## Run

The entrypoint is `main.ts` (Node 22.18+, TypeScript run as-is); it
speaks newline-delimited JSON on stdin/stdout via the vendored kit SDK
in `vendor/makefun-bot.ts`. Grade it locally with the competition kit:

```
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process --worktree
```

Dev-window result at submission time: net PnL +0.282 SOL over 94 round
trips / 89 coins, win rate 46.8%, max drawdown 3.3%, guardrails met.
