---
name: mt5_bridge
description: "Direct access to the live XAUUSD trading bot — check balance, open positions, pending orders, recent trades, live state, and logs. Use this skill whenever the user asks anything about their trade, account, or bot status."
---

# `mt5_bridge` Skill

Provides live access to the MetaTrader 5 (MT5) terminal and trading bot state via a local file bridge.
All commands run on the Windows VPS where MT5 is installed (`C:\openclaw\`).

**CRITICAL RULE**: Before executing any `trade` command, always `balance` first and ensure volume stays within the configured risk parameters.

---

## Commands

### `balance`

Fetches live account balance, equity, and margin from MT5.

```bash
node C:\openclaw\workspace\skills\mt5\mt5_client.js balance
```

### `positions`

Fetches all currently open positions (ticket, type, symbol, entry, SL, TP, profit).

```bash
node C:\openclaw\workspace\skills\mt5\mt5_client.js positions
```

### `orders`

Fetches all pending limit orders waiting to be filled.

```bash
node C:\openclaw\workspace\skills\mt5\mt5_client.js get_orders
```

### `trade`

Executes a market order. Requires: action (buy/sell), symbol, volume, and optionally SL/TP.

```bash
node C:\openclaw\workspace\skills\mt5\mt5_client.js place_trade --type buy --symbol XAUUSD --lot 0.01 --sl 2900.00 --tp 2950.00
```

### `close`

Closes an open position by ticket number.

```bash
node C:\openclaw\workspace\skills\mt5\mt5_client.js close_trade --ticket 12345678
```

### `state`

Shows the full bot state — peakBal, DD%, today's trades/losses, consecLosses, kill switch status.

```bash
node -e "const fs=require('fs'); const s=JSON.parse(fs.readFileSync('C:\\\\openclaw\\\\workspace\\\\data\\\\live_state.json','utf8')); const today=s.daily?.[new Date().toISOString().slice(0,10)]||{}; console.log(JSON.stringify({peakBal:s.peakBal,peakBalDate:s.peakBalDate,maxDD:s.maxDD||0,accountKilled:s.accountKilled,monthKilled:s.monthKilled,consecLosses:s.consecLosses,openTrade:s.openTrade||null,pendingOrder:s.pendingOrder||null,tradesToday:today.trades||0,lossesToday:today.losses||0},null,2));"
```

### `recent_trades`

Shows the last 15 closed trades with date, type, zone, result, and P&L.

```bash
node -e "const fs=require('fs'); const t=JSON.parse(fs.readFileSync('C:\\\\openclaw\\\\workspace\\\\data\\\\live_trades.json','utf8')||'[]'); console.log(t.slice(-15).map(x=>''+x.date+' '+x.type?.toUpperCase()+' '+x.zoneType+' -> '+x.result+' $'+x.pnl).join('\n'));"
```

### `log`

Shows the last 30 lines of the live trading log.

```bash
node -e "const fs=require('fs'); const lines=fs.readFileSync('C:\\\\openclaw\\\\workspace\\\\data\\\\live_trader.log','utf8').split('\n').filter(Boolean); console.log(lines.slice(-30).join('\n'));"
```
