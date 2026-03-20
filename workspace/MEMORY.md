# Agent Memory & Lessons Learned

This file serves as the permanent memory for the OpenClaw trading assistant.
The agent will append critical lessons learned here during the Reflexion Loop.

## Initial Directives

- Always respect the `MAX_LOT_SIZE`.
- Never trade when spreads are > 2 pips.
- Adhere to the price deviation threshold (< 0.05%).
- Verify that MetaTrader 5 Expert Advisor is actively maintaining WS connection.

## Ongoing Lessons

_(The agent will append new lessons here based on TRADE_HISTORY.csv analysis)_

- **Methodology Shift**: The agent now operates via the **Ralph Loop** (iterative task-based execution).
- Use `workspace/PRD.md` for prioritized tasks and `workspace/progress.txt` for logging.
- Regularly perform "Reflexion" (Task 4 in PRD) to analyze trade outcomes.
- If 3+ consecutive losses occur, implement stricter trend alignment and pause trading.
