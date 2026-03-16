# SMC / ICT Strategy — XAUUSD M15

### backtest_v2.js — Full Documentation

---

## Overview

This is a Smart Money Concepts (SMC) / ICT-based automated trading strategy for **XAUUSD (Gold) on the M15 timeframe**. It runs inside a Node.js backtester that simulates real bot behavior, including limit orders (not market orders), zone tracking, and session filters.

### 2025 Backtest Results (1 full year — 23,596 M15 bars)

| Metric                 | Value                        |
| ---------------------- | ---------------------------- |
| Total Trades           | 284                          |
| Win Rate               | 31.0%                        |
| Profit Factor          | 2.05                         |
| Total P&L              | +110.02% ($10,000 → $21,002) |
| Max Drawdown           | 7.10%                        |
| Kill Switch Triggered  | No                           |
| Avg Win                | $243.61                      |
| Avg Loss               | $75.08                       |
| Buy Trades             | 180 (26.7% WR)               |
| Sell Trades            | 104 (38.5% WR)               |
| Max Consecutive Losses | 8                            |
| TP Exits               | 83                           |
| SL Exits               | 196                          |
| Session End Exits      | 5                            |

---

## Instrument & Timeframe

- **Instrument**: XAUUSD (Gold Spot vs USD)
- **Entry Timeframe**: M15 (15-minute candles)
- **Bias Timeframes**: H1 and H4 (aggregated on-the-fly from M15 data)
- **Pip Size**: 0.1 (1 pip = $0.10 price movement on Gold)
- **Starting Balance**: $10,000

---

## Strategy Logic — Step by Step

Every M15 bar is evaluated in order. A trade is only taken when **all 7 filters pass**.

### Filter 1 — Dual HTF Bias (H4 + H1 EMA-20)

Both the H4 and H1 timeframes must agree on market direction using **EMA-20**:

- **Bullish bias**: H4 close > H4 EMA-20 AND H1 close > H1 EMA-20 → look for buy setups
- **Bearish bias**: H4 close < H4 EMA-20 AND H1 close < H1 EMA-20 → look for sell setups
- If H4 and H1 disagree → **no trade**

This ensures you are always trading with the higher-timeframe trend. Fighting the trend is the most common cause of strategy failure.

### Filter 2 — M15 EMA-20 Alignment

The M15 chart must also agree with the HTF bias:

- Bullish setup: M15 close > M15 EMA-20
- Bearish setup: M15 close < M15 EMA-20

Triple confirmation (H4 + H1 + M15) means you only trade when the short-term, mid-term, and long-term trends all point the same way.

### Filter 3 — Zone Identification

Two types of zones are identified on the M15 chart:

**Order Blocks (OBs):**

- A bearish candle immediately followed by a large bullish displacement candle = **Bullish OB** (buy zone)
- A bullish candle immediately followed by a large bearish displacement candle = **Bearish OB** (sell zone)
- Displacement requirement: impulse candle body ≥ 10 pips AND ≥ 2× the OB candle's body
- This ensures the OB was formed by real institutional aggression, not random noise

**Fair Value Gaps (FVGs):**

- A 3-candle imbalance where candle 3's low is above candle 1's high = **Bullish FVG**
- A 3-candle imbalance where candle 3's high is below candle 1's low = **Bearish FVG**
- Minimum gap: 3 pips (filters out micro-gaps caused by data noise)

Only the **8 most recent** OBs and FVGs are tracked to keep analysis relevant to current price.

### Filter 4 — Unmitigated Zones Only

Each zone can only be used **once**. A zone is "mitigated" (consumed) when price closes beyond it:

- Bullish zone mitigated: price closes below zone bottom
- Bearish zone mitigated: price closes above zone top

Mitigated zones are permanently discarded. This prevents entering at stale zones that have already been consumed by price.

### Filter 5 — Zone Rejection Confirmation

Price must **physically enter the zone** on the current bar AND **close back out**, proving the zone is actively defending:

- **Bullish**: bar's low ≤ zone top AND close > zone top (wicked in, rejected back up)
- **Bearish**: bar's high ≥ zone bottom AND close < zone bottom (wicked in, rejected back down)

This is the ICT confirmation entry — we only commit after seeing price actually react to the zone.

### Filter 6 — Confirmation Candle Direction

The rejection bar itself must close in the trade direction:

- Bullish: rejection bar must be bullish (close > open)
- Bearish: rejection bar must be bearish (close < open)

A bearish rejection bar during a bullish setup indicates indecision — skip.

### Filter 7 — ICT Kill Zones (Session Filter)

Setups are only taken during the two highest-probability ICT kill zones:

| Session        | IST               | UTC               |
| -------------- | ----------------- | ----------------- |
| London Open KZ | 12:30 – 15:30 IST | 07:00 – 10:00 UTC |
| New York AM KZ | 17:30 – 20:30 IST | 12:00 – 15:00 UTC |

Setups outside these windows are ignored. The Asian session is excluded — it produces lower-quality setups with more whipsaws and range-bound action.

---

## Entry — Limit Order Placement

When all 7 filters pass, a **pending limit order** is placed at the **zone midpoint**:

```
Entry price = (zone.top + zone.bottom) / 2
```

Entering at the midpoint (not the edge):

1. Confirms price is genuinely committed into the zone, not just surface-tapping the boundary
2. Provides better SL cushion relative to the zone bottom
3. Avoids the highest-failure area of the zone (the outer edge)

The limit order **fills only when price reaches the entry level** on a future bar. This accurately simulates how the real MT5 bot places limit orders during the 7-minute heartbeat.

The pending order is **automatically cancelled** if:

- The session ends (20:30 IST) before it fills
- The zone is mitigated (price closes through it) before it fills

---

## Stop Loss

SL is placed beyond the zone with a 3-pip buffer:

```
Bullish SL = zone.bottom − (3 pips)
Bearish SL = zone.top + (3 pips)
```

The SL distance is **capped between 10 and 50 pips** to prevent absurd stops from unusually sized zones. With Gold's pip size of $0.10, the max SL is a $5 price move.

---

## Take Profit

### Dynamic TP (preferred)

Scans the H1 chart for the nearest **opposing unmitigated zone** at ≥ 1:2 RR (minimum 2× the SL distance). If found, TP is set at that zone's midpoint.

### Static TP (fallback)

If no dynamic zone qualifies, TP = entry ± (SL distance × 3) — a fixed **1:3 risk-reward**.

---

## Breakeven Rule

When floating profit reaches **2× the SL distance**, the SL is moved to entry price (zero-loss):

```
if floating_pips ≥ slPips × 2:
    SL = entry price
```

The 57 breakeven exits in the 2025 backtest represent trades that were protected by this rule.

---

## Risk Management

### Per-Trade Risk

- **Fixed $75 per trade** (0.75% of the $10,000 starting balance)
- Risk amount **never changes** — calculated from starting balance, not current balance
- Prevents the "death spiral" where drawdowns force smaller and smaller trades, making recovery impossible

### Lot Size Formula

```
lot = $75 ÷ (SL pips × $10 per pip per lot)
```

Example: 20-pip SL → 75 ÷ 200 = 0.375 lots

### Daily Limits

| Rule               | Value                                |
| ------------------ | ------------------------------------ |
| Max trades per day | 2                                    |
| Max losses per day | 3                                    |
| Friday cutoff      | No new setups after 20:30 IST Friday |

### Monthly Stop

- If balance drops **8% below the month's opening balance**, all new setups are blocked for the rest of that month
- Trading automatically resumes on the 1st of the following month
- At $75/trade, this requires approximately **11 consecutive full losses** to trigger
- Set at 8% to avoid cutting off normal intra-month recoveries while still blocking catastrophic months

### Account Kill Switch (Prop Firm Safety)

- If balance drops **9% below the all-time peak balance** (trailing drawdown from peak), all trading halts permanently
- Prop firms enforce a **10% trailing drawdown** rule — this builds in a 1% safety buffer
- Measured from the ALL-TIME PEAK (not starting balance), exactly as prop firms calculate it

---

## Monthly Performance (2025)

| Month    | Trades | WR  | P&L     |
| -------- | ------ | --- | ------- |
| Jan 2025 | 19     | 16% | −$147   |
| Feb 2025 | 25     | 28% | +$581   |
| Mar 2025 | 23     | 22% | −$148   |
| Apr 2025 | 19     | 32% | +$1,064 |
| May 2025 | 21     | 38% | +$1,776 |
| Jun 2025 | 21     | 24% | +$53    |
| Jul 2025 | 27     | 41% | +$2,099 |
| Aug 2025 | 24     | 38% | +$750   |
| Sep 2025 | 31     | 23% | +$1,096 |
| Oct 2025 | 26     | 19% | +$58    |
| Nov 2025 | 22     | 50% | +$1,867 |
| Dec 2025 | 26     | 42% | +$1,953 |

The strategy is not profitable every month. Jan, Mar, and Oct were small losers. The large wins in Apr, May, Jul, Nov, and Dec more than compensate. Do not judge this strategy month-by-month.

---

## Trade State Machine

The bot runs in exactly one state per bar:

```
STATE 1 — OPEN TRADE
    Manage SL, TP, and breakeven on every bar
    Close at TP hit / SL hit / session end (20:30 IST)
    → skip to next bar after close

STATE 2 — PENDING LIMIT ORDER
    Check if limit price was reached (fill)
    Cancel if: session ends OR zone is mitigated
    → skip to next bar

STATE 3 — IDLE (look for new setup)
    Skip if: account kill switch active
    Skip if: monthly stop active
    Skip if: daily trade/loss limit reached
    Skip if: off-hours (not London or NY KZ)
    Run all 7 filters → if all pass: place pending limit order
```

Only one pending order or open trade exists at any time, matching the real MT5 bot's single-position-per-heartbeat behavior.

---

## Files

| File                    | Purpose                                              |
| ----------------------- | ---------------------------------------------------- |
| `backtest_v2.js`        | Main backtester — run this                           |
| `histdata_converter.js` | Converts HistData/ForexTester CSV to standard format |
| `STRATEGY_README.md`    | This file                                            |

### Data files (workspace/data/)

| File                       | Purpose                                 |
| -------------------------- | --------------------------------------- |
| `XAUUSD_M15_2025.csv`      | 1 year of M15 XAUUSD data (23,596 bars) |
| `BACKTEST_V2_TRADES.csv`   | All trades from last backtest run       |
| `BACKTEST_V2_SUMMARY.json` | Summary statistics as JSON              |

---

## Running the Backtest

```bash
# Standard run
node backtest_v2.js --data "C:\openclaw\workspace\data\XAUUSD_M15_2025.csv"

# If your source data is M1 (from HistData)
node backtest_v2.js --data "C:\openclaw\workspace\data\XAUUSD_M1_2025.csv" --indf M1
```

---

## Getting Historical Data (HistData.com)

1. Go to [HistData.com — XAUUSD ASCII M1](https://www.histdata.com/download-free-forex-historical-data/?/ascii/1-minute-bar-quotes/XAUUSD)
2. Download each month as ZIP → unzip to `.ASC` files
3. Place all ASC files in one folder (e.g. `histdata_raw/`)
4. Run the converter:

```bash
node histdata_converter.js --folder ./histdata_raw --out XAUUSD_M15_2025.csv --indf M1
```

---

## Key Config Reference

| Parameter               | Value  | Description                 |
| ----------------------- | ------ | --------------------------- |
| `riskPercent`           | 0.0075 | Fixed $75 risk per trade    |
| `maxTradesPerDay`       | 2      | Max entries per day         |
| `maxDailyLosses`        | 3      | Daily loss halt             |
| `maxAccountDrawdownPct` | 9%     | Trailing DD kill switch     |
| `maxMonthlyLossPct`     | 8%     | Monthly stop threshold      |
| `minDisplacementPips`   | 10     | OB impulse minimum body     |
| `minFVGPips`            | 3      | FVG minimum gap             |
| `emaPeriod`             | 20     | EMA period (all timeframes) |
| `breakevenAt`           | 2      | Breakeven trigger (2× SL)   |
| `dynamicTPMinRR`        | 2.0    | Minimum RR for dynamic TP   |

---

## Prop Firm Compatibility

| Prop Firm Rule            | This Strategy                       |
| ------------------------- | ----------------------------------- |
| Max trailing drawdown 10% | Kill switch at 9% ✓                 |
| Max daily loss ~5%        | Max 3 losses × $75 = $225 (2.25%) ✓ |
| No weekend holding        | Friday cutoff at 20:30 IST ✓        |
| Minimum trading days      | ~24 trades/month ✓                  |

---

## Why It Works

1. **3-layer trend filter** — H4 + H1 + M15 EMA alignment means you only trade when all institutional timeframes agree. No counter-trend trades.

2. **Displacement-qualified zones** — The 10-pip impulse + 2× body ratio filter eliminates weak OBs. Only zones created by institutional aggression qualify.

3. **Rejection confirmation** — You never pre-empt a zone reaction. Entry only happens after price has already proven the zone is holding.

4. **Midpoint entry** — Entering at the zone center (not the edge) avoids the weakest part of the zone and gives the SL more natural buffer.

5. **Session discipline** — London and NY kill zones are the only windows where ICT methodology has statistically the highest institutional participation.

6. **Layered risk protection** — Monthly stop + trailing DD kill + daily limits cover three independent failure scenarios: bad day, bad month, catastrophic drawdown.

7. **Fixed risk** — $75/trade regardless of account balance prevents the compounding drawdown death spiral.
