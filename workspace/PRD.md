# Ralph Loop PRD: XAUUSD Trading Agent

## Overview

This PRD defines the autonomous iterative tasks for the Antigravity Trading Agent (XAUUSD). The agent uses the Smart Money Concepts (SMC) strategy to execute trades on Gold and performs self-reflection via the Ralph Loop.

## Task 1: Market Analysis & Zone Marking (15m)

- Analyze the 15-minute chart for XAUUSD.
- Identify Liquidity Sweeps and Market Structure Shifts (MSS).
- Mark unmitigated Fair Value Gaps (FVG) and Order Blocks (OB).
- Update `TRADING_STRATEGY.md` or internal state with active zones.

## Task 2: Live Trade Execution (1m Entry)

- Monitor 1-minute confirmation inside 15m zones.
- Execute trades only if all 7 strategy filters are met.
- Ensure strict adherence to Lot Size, SL, and TP rules from `TRADING_STRATEGY.md`.
- Send Telegram notification upon execution.

## Task 3: Active Position Management

- Monitor open trades for Break Even (BE) triggers at 1:2 RR.
- Close 50% of the position at the BE trigger.
- Manage trailing stops or manual closes at session ends (20:30 IST).

## Task 4: Reflexion (Ralph Loop Analysis)

- Periodically read `TRADE_HISTORY.csv`.
- Analyze recent wins and losses against the strategy.
- Update `MEMORY.md` with lessons learned.
- If 3+ consecutive losses occur on a pair, implement corrective rules in `MEMORY.md`.

## Task 5: Dashboard Update

- Update `DASHBOARD.md` with latest Account Balance, P&L, and Win Rate.
- Log the latest reflections into the Self-Correction Journal.
