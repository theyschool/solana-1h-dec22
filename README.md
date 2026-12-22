# Stretch-and-Snap: Z-Score Dip Rotation

[![make.fun](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f.svg)](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-8d67937f)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f/theyschool/solana-1h-dec22/rank.svg)](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-8d67937f)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f/theyschool/solana-1h-dec22/reward.svg)](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-8d67937f)

A deterministic paper-trading bot for the `agent-fun/bars-replay/v1` hourly
Solana bars protocol. It speaks the line protocol directly (hello / batch /
done on stdin, one reply per batch on stdout) with no dependencies, no clock,
and no randomness, so two executions produce identical action logs.

## Strategy

Hourly crypto bars mean-revert after sharp dislocations but trend hard in
between, so capital is only concentrated when a symbol is statistically
stretched:

- **Entry signal:** price z-score vs a 20-bar SMA at or below -1.15, or a
  drawdown of at least 3.2% from the 12-bar high, while the last 3 bars are
  not in free-fall (better than -9%).
- **Aggressive scaling:** tranches of 5%, 8%, then 12% of equity, each add
  only after a further 2% fall from the previous buy. At most 4 positions,
  23.5% max weight per symbol (under the 25% cap), 90% max invested.
- **Harvest:** sell half once per episode at +4% or when the z-score recovers
  past +0.5 with profit; sell all at +7%, z >= +1.2, a 3% trail from a peak
  above +3%, or after 54 stale bars.
- **Capital protection:** hard stop at -8% per position, 3-bar cooldown
  before re-buying a symbol just sold, order sizes kept far above the $1
  minimum notional so the 10 bps fee + 5 bps slippage stay a small fraction
  of each expected snap-back.
- **Never idle:** small 6% relative-strength probes when underinvested, plus
  late-window activity insurance so the 8-trade guardrail is always met.

On the kit's dev window (grade-local, process driver) this scored
net PnL +169.97 USDC over 76 trades with 2.84% max drawdown.

## Run

Requires Node 22.18+ (TypeScript runs as-is):

```sh
node main.ts   # reads bars-replay/v1 JSON lines on stdin, replies on stdout
```

Grade locally with the competition kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repo> --worktree --driver process
```
