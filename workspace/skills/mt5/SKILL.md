---
name: mt5_bridge
description: "A skill to communicate with the MetaTrader 5 trading terminal to fetch market data, get account balance, and execute or modify trades."
---

# `mt5_bridge` Skill

This skill provides direct access to the MetaTrader 5 (MT5) terminal via a local WebSocket connection to the MT5 Expert Advisor. You must use this skill whenever you need to execute a trade, check positions, or get account balance.

## Commands

### `balance`

Fetches the current account balance, equity, and margin levels from MT5.
Usage:

```bash
node /Users/tokenadmin/Desktop/clawdbot/workspace/skills/mt5/mt5_client.js balance
```

### `positions`

Fetches all currently open positions.
Usage:

```bash
node /Users/tokenadmin/Desktop/clawdbot/workspace/skills/mt5/mt5_client.js positions
```

### `trade`

Executes a market order.
Arguments:

- `action`: "buy" or "sell"
- `symbol`: e.g., "EURUSD"
- `volume`: the lot size (e.g., "0.01")
- `sl`: Stop Loss price (optional)
- `tp`: Take Profit price (optional)

Usage:

```bash
node /Users/tokenadmin/Desktop/clawdbot/workspace/skills/mt5/mt5_client.js trade <action> <symbol> <volume> [sl] [tp]
```

### `close`

Closes an open position by ticket number.
Usage:

```bash
node /Users/tokenadmin/Desktop/clawdbot/workspace/skills/mt5/mt5_client.js close <ticket>
```

**CRITICAL RULE**: Before executing any `trade` command, you MUST check the `balance` and ensure your `volume` does not exceed the allowed risk parameter.
