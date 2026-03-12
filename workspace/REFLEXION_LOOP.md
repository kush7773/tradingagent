# Reflexion Loop

This document outlines the self-correction mechanism for the Trading Agent. You must regularly apply these steps to learn from past executions and refine the system over time.

## Step 1: Read Trade History

- Open and read the `TRADE_HISTORY.csv` file periodically to analyze recent execution logs of trades.

## Step 2: Analyze Outcomes & Consecutive Losses

- Review the details of winning and losing trades. Analyze deep context based on the market conditions at the time of the trade.
- **CRITICAL**: Identify any consecutive losses tied to a specific currency pair or instrument.

## Step 3: Compare Against Strategy

- Evaluate the trades against the core strategy defined in `AGENTS.md` (e.g., Was the 50 EMA truly above the 200 EMA? Was the pullback criteria met?).
- Determine whether a loss was a result of a strategy violation, an adverse macro news event, or acceptable statistical variance.

## Step 4: Update Memory & Execute Protective Actions

- Write the lessons learned directly into `MEMORY.md`.
- **Protective Action**: If you observe 3 consecutive losses on a specific pair, write a rule to `MEMORY.md` to PAUSE trading on that pair or demand stricter trend alignment and greater confirmation before re-entering.
