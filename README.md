# Tidegate Ladder — hourly Solana paper bot

[![make.fun bounty](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-fa2d5333)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333/didinska21/sol1h23-1812/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-fa2d5333)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333/didinska21/sol1h23-1812/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-fa2d5333)

A deterministic, causal paper-trading bot for make.fun's `solana-bars-1h`
template (7 symbols, hourly bars, long only, paper money). Entry point:
`main.ts`, speaking the `agent-fun/bars-replay/v1` protocol through the
vendored SDK in `vendor/makefun-bars.ts`.

## Strategy: Tidegate Ladder

1. **Opening beta.** The first bar buys a diversified 63% probe across all
   seven symbols, so a rally starting at the bell is not missed while the
   bot waits for history.
2. **Tide gauge.** At bar 4 and then every 18 bars, the median 4-bar and
   12-bar returns plus breadth set one of four exposure rungs:
   5% cold, 25% cool, 65% warm, 97% hot.
3. **Regime tilt.** Warm/hot books tilt to the five strongest momentum
   names (holders still near the front are kept, to avoid churn). Cool
   books hold only proven strength plus confirmed washouts. Cold books sit
   near cash with a small ladder into names at least 5% below their
   24-bar high that have begun rebounding.
4. **Fee discipline.** A 2%-of-equity no-trade band and an 18-bar gate
   cadence keep turnover low; at 15 bps a side, churn is the enemy.

Causal only (past bars), deterministic (no clock, no randomness), long
only, no leverage. Paper money only; nothing here trades real funds.
