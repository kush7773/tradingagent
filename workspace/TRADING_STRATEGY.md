# XAUUSD ALGO CHEAT-SHEET — DETAILED RULEBOOK

## 1. CORE SYSTEM OVERVIEW

- **Instrument:** XAUUSD (Gold)
- **Broker:** OANDA (or relevant Prop Firm)
- **Structure Timeframe:** 15 Minutes (15m)
- **Entry Timeframe:** 1 Minute (1m)
- **Lot Sizes:** Full Lot = 0.1, Half Lot = 0.05
- **Maximum Trades Per Day:** 5 (Hard cap for prop firm safety)
- **Daily Loss Stop:** Stop trading after 5 losses (Hard daily loss cap).
- **Session Rules:** No re-entry from the same zone after Stop Loss is hit.
- **Trend Requirement:** ONLY trade WITH the 15m trend. Do not counter-trend trade.
- **Trading Sessions (IST):**
  - Asian: 05:30 – 08:00
  - London: 11:30 – 14:00
  - New York: 17:00 – 20:30

## 2. MARKET STRUCTURE LOGIC (15 MIN)

**Bullish Structure**
`Impulse → 2CR → Confirm High → Break High → Confirm Low → New Impulse`

- **2CR (2 Candle Retracement):** Two consecutive red candles where the second candle closes BELOW the low of the first candle. This confirms the previous swing HIGH (CH).
- **Confirmed Low (CL):** After CH, when one green candle closes above that CH, the retracement low becomes confirmed.
- _Rule:_ Do NOT search for a new 2CR until the previous CH is broken. High is always confirmed before Low.

**Bearish Structure**
`Impulse → 2CR → Confirm Low → Break Low → Confirm High → New Impulse Down`

- **2CR (2 Candle Retracement):** Two consecutive green candles where the second candle closes ABOVE the high of the first candle. Confirms previous swing LOW (CL).
- **Confirmed High (CH):** After CL, when one red candle closes below that CL, the swing high becomes confirmed.
- _Rule:_ Do NOT search for a new 2CR until the previous CL is broken. Low is always confirmed before High.

## 3. ZONE MARKING RULES

Zones become ACTIVE only after full structural completion.

- **Bullish Market:**
  - TJL1 = CH TOP WICK (mark wick only)
  - TJL2 = CL BOTTOM WICK (mark wick only)
- **Bearish Market:**
  - TJL1 = CL BOTTOM WICK (mark wick only)
  - TJL2 = CH TOP WICK (mark wick only)

## 4. CHOCH LEVEL RULES

- **CHOCH Confirmation:** 2 candles closing beyond last Support/Resistance. The first candle must match the direction of the break. The second candle can be any colour but must close beyond the level.
- **After CHOCH draw:** RBS = Top Wick, SBR = Bottom Wick
- **A+ Levels:**
  - Bullish CHOCH → A+ = Bottom Wick
  - Bearish CHOCH → A+ = Top Wick
- **Double Structures:** Double Top = Top Wick, Double Bottom = Bottom Wick
- **CHOCH Zone Marking:** Wick + 1% of candle body must be included.

## 5. ENTRY SETUP (1 MINUTE)

Trade only if ALL the following conditions are met:

1. Structure is fully confirmed on the 15m timeframe.
2. Zone is active (TJL1, TJL2, RBS, SBR, A+, DT, DB).
3. Price taps the zone.
4. **1-minute confirmation candle appears:**
   - **Bullish Entry:** 1-minute green candle closing inside/above the zone. Entry at the close of this candle.
   - **Bearish Entry:** 1-minute red candle closing inside/below the zone. Entry at the close of this candle.

## 6. STOP LOSS, TAKE PROFIT, & POSITION MANAGEMENT

**Risk to Reward Target:** 1:3 for the final position.
**Prop Firm / Trade Management:**
Determine Zone Size in pips (OANDA: 1 pip = $0.1 price change per ounce).

- **If Zone Size < 40 pips:**
  - Stop Loss = 20 pips
  - Lot Size = 0.1
  - Initial TP Target = 60 pips (1:3 RR)
- **If Zone Size ≥ 40 pips:**
  - Stop Loss = 40 pips
  - Lot Size = 0.05
  - Initial TP Target = 120 pips (1:3 RR)

**Active Trade Management:**

- **Break Even Rule:** Move Stop Loss to Break Even (Entry Price) when price reaches a **1:2 Risk-to-Reward ratio** (e.g., +40 pips if SL is 20, or +80 pips if SL is 40).
- At 1:2 RR (+40 pips / +80 pips), Close 50% of the position. Let the remaining 50% run to the full 1:3 target.

## 7. EXECUTION & SAFETY PARAMETERS (PROP FIRM SAFE)

- **Slippage:** 0
- **Spread:** Fixed at 2 pips (account for this in SL/TP limits).
- **News Filter:** No trade 10 minutes before or 10 minutes after HIGH impact news (Source: Forex Factory / MCP integration).
- **Max Trades Per Day:** 5 (Hard Limit).
- **Max Losses Per Day:** 5 losses trigger a full trading pause until the next daily session.
- **No Revenge Trading:** Do not attempt to force trades outside these rules. If a setup misses a parameter by 0.1%, SKIP IT.
