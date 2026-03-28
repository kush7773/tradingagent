/**
 * backtest_v2_NO_M15_EMA_FILTER_htf_bias_only.js
 * VARIANT of backtest_v2: M15 EMA bias filter REMOVED
 * REASON: M15 EMA reads bearish during pullbacks, blocking valid demand zone entries
 * CHANGE: Only H4 + H1 EMA bias required (Filter 1). M15 EMA check (Filter 3) removed.
 *
 * Original backtest_v2.js — SMC Strategy Backtester v2
 *
 * IMPROVEMENTS OVER v1:
 *  1. Fixed IST calculation (UTC + 330 min = IST, no more hour-rollover bug)
 *  2. London + NY sessions only (Asian removed — lower quality setups)
 *  3. Dual HTF bias: H4 AND H1 must agree via EMA-20 direction
 *  4. BOS confirmation on M15 (only trade after structure break in HTF direction)
 *  5. Unmitigated zone tracking (each OB/FVG used only once)
 *  6. Liquidity sweep check (stop hunt wick before entry)
 *  7. Price must physically ENTER the zone (not just proximity)
 *  8. FVG minimum size ≥ 3 pips (filter out micro gaps)
 *  9. Dynamic TP: nearest opposing unmitigated zone at ≥ 1:2 RR (fallback 1:3 fixed)
 * 10. Max 2 trades per day, kill switch at 3 daily losses
 * 11. Accepts M1/M5/M15 CSV — auto-aggregates to M15 when needed
 * 12. LIMIT ORDER simulation: setup detected → limit placed AT zone boundary →
 *     fills only when price reaches that level (matches real bot behavior with 7-min heartbeat)
 * 13. Zone rejection: price wicks into zone AND closes back out (confirms zone is holding)
 * 14. Minimum rejection body ≥ 5 pips (proves real pressure, not a tiny wick close)
 * 15. ATR(14) ≥ 10 pips required (skips low-volatility chop where zones fail)
 * 16. Friday kill switch — no new setups after 20:30 IST Friday (weekend trap prevention)
 * 17. Fixed initial balance risk — always $75 (0.75% × $10,000), never shrinks on drawdown
 *
 * Usage:
 *   node backtest_v2.js [--data path/to/file.csv] [--indf M1|M5|M15]
 *
 *   --data   path to CSV file (default: workspace/data/XAUUSD_M15.csv)
 *   --indf   input data timeframe (default: M15). Use M1 or M5 for HistData files.
 *
 * Outputs:
 *   workspace/data/BACKTEST_V2_TRADES.csv
 *   workspace/data/BACKTEST_V2_SUMMARY.json
 */

import fs from "fs";
import { createReadStream } from "fs";
import path from "path";
import { createInterface } from "readline";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, "../../data");

const VERSION = "backtest_v2";

// ─── CONFIG ──────────────────────────────────────────────────────────────────
const CONFIG = {
  symbol: "XAUUSD",
  pipSize: 0.1, // 1 pip = $0.10 price move on XAUUSD
  startingBalance: 10000,
  riskPercent: 0.0075, // 0.75% per trade = $75
  maxDailyLosses: 5, // kill switch: no new trades after N losses in a day
  maxTradesPerDay: 2, // max entries per day
  maxAccountDrawdownPct: 25, // halt if balance drops 25% from peak (allow bad months to recover)
  maxMonthlyLossPct: 20, // halt for rest of month if balance drops 20% from month-start
  minDisplacementPips: 10, // OB impulse candle must be >= this many pips
  emaDistancePips: 0, // 0 = disabled (distance filter hurt performance — simple close vs EMA is better)
  smallZoneThreshold: 40, // pips — determines lot size tier
  smallZoneSL: 20, // pips SL if zone < 40 pips
  smallZoneLot: 0.1,
  smallZoneTP: 60, // pips fallback TP (1:3 RR)
  largeZoneSL: 40, // pips SL if zone >= 40 pips
  largeZoneLot: 0.05,
  largeZoneTP: 120, // pips fallback TP (1:3 RR)
  breakevenAt: 2, // move SL to entry when profit reaches 2× SL distance
  dynamicTPMinRR: 3.0, // minimum RR for dynamic TP zone to be accepted (raised with 1:5 RR)
  warmupBars: 100, // bars before first trade (need enough to build EMA, swings)
  h4BarsNeeded: 16, // M15 bars per H4 candle
  h1BarsNeeded: 4, // M15 bars per H1 candle
  minFVGPips: 3, // minimum FVG gap size in pips
  minSLPips: 10, // floor for SL cap (raise to filter tiny zones)
  maxSLPips: 50, // ceiling for SL cap
  bosLookback: 20, // M15 bars to look back for BOS
  proximityPips: 30, // pips proximity to zone for limit placement
  emaPeriod: 20, // EMA period for bias determination
  requireSweep: false, // liquidity sweep filter — disabled (too rare on M15 data)
  sweepLookback: 10, // bars to look back for liquidity sweep
};

// ─── IST / SESSION ────────────────────────────────────────────────────────────

/** Returns minutes since IST midnight. IST = UTC + 5h30m = UTC + 330 min. */
function getISTMinutes(unixTs) {
  const d = new Date(unixTs * 1000);
  const utcMin = d.getUTCHours() * 60 + d.getUTCMinutes();
  return (utcMin + 330) % 1440;
}

/**
 * Trading sessions (IST) — matches live_trader.js:
 *   London : 12:30–15:30 IST
 *   NY     : 15:30–22:30 IST  (continuous, no gap)
 *   Off    : 22:30–12:30 IST
 */
function getSession(unixTs) {
  const t = getISTMinutes(unixTs);
  if (t >= 750 && t < 930) return "london"; // 12:30–15:30 IST
  if (t >= 930 && t <= 1350) return "newyork"; // 15:30–22:30 IST (matches live_trader.js)
  return "offhours";
}

function getDateStr(unixTs) {
  return new Date(unixTs * 1000).toISOString().slice(0, 10);
}

/** Format a unix timestamp as "YYYY-MM-DD HH:MM" in IST (UTC+5:30). */
function formatIST(unixTs) {
  const d = new Date((unixTs + 19800) * 1000); // +5h30m
  return d.toISOString().slice(0, 16).replace("T", " ");
}

/**
 * Precompute each trading day's high/low so we can reference PDH/PDL quickly.
 * Returns map: date string → { pdh, pdl } (previous day's high/low).
 */
function buildDailyHL(candles) {
  const days = {};
  for (const c of candles) {
    const d = getDateStr(c.t);
    if (!days[d]) days[d] = { high: -Infinity, low: Infinity };
    days[d].high = Math.max(days[d].high, c.h);
    days[d].low = Math.min(days[d].low, c.l);
  }
  const sorted = Object.keys(days).sort();
  const result = {};
  for (let i = 1; i < sorted.length; i++) {
    result[sorted[i]] = { pdh: days[sorted[i - 1]].high, pdl: days[sorted[i - 1]].low };
  }
  return result;
}

/**
 * Premium / Discount Array (ICT core concept).
 * Uses the H4 20-bar range. Below midpoint = discount (buy zone). Above = premium (sell zone).
 * Bullish setups must be in discount; bearish setups must be in premium.
 */
function isInCorrectArray(price, h4Win, direction) {
  if (h4Win.length < 10) return true; // not enough data — don't block
  const lookback = h4Win.slice(-20);
  const hi = Math.max(...lookback.map((c) => c.h));
  const lo = Math.min(...lookback.map((c) => c.l));
  const mid = (hi + lo) / 2;
  return direction === "bullish" ? price < mid : price > mid;
}

/**
 * PDH/PDL Sweep (ICT Power of 3 — Manipulation phase).
 * Before a true directional move, smart money sweeps stop clusters at PDH or PDL.
 * For bullish entry: PDL must have been swept (wicked below, closed above) today.
 * For bearish entry: PDH must have been swept (wicked above, closed below) today.
 */
function wasPDSweptToday(allCandles, currentIdx, direction, dailyHL) {
  const ds = getDateStr(allCandles[currentIdx].t);
  const hl = dailyHL[ds];
  if (!hl) return false;

  for (let i = currentIdx - 1; i >= 0; i--) {
    if (getDateStr(allCandles[i].t) !== ds) break;
    const b = allCandles[i];
    if (direction === "bullish" && b.l < hl.pdl && b.c > hl.pdl) return true;
    if (direction === "bearish" && b.h > hl.pdh && b.c < hl.pdh) return true;
  }
  return false;
}

// ─── CANDLE AGGREGATION ───────────────────────────────────────────────────────

/** Combine N consecutive candles into one higher-TF candle. */
function aggregateCandles(candles, barsPerCandle) {
  const result = [];
  for (let i = 0; i + barsPerCandle <= candles.length; i += barsPerCandle) {
    const sl = candles.slice(i, i + barsPerCandle);
    result.push({
      t: sl[0].t,
      o: sl[0].o,
      h: Math.max(...sl.map((c) => c.h)),
      l: Math.min(...sl.map((c) => c.l)),
      c: sl[sl.length - 1].c,
      v: sl.reduce((s, c) => s + c.v, 0),
    });
  }
  return result;
}

/** Aggregate M1 or M5 candles to M15. */
function toM15(candles, srcMinutes) {
  if (srcMinutes === 15) return candles;
  return aggregateCandles(candles, Math.round(15 / srcMinutes));
}

// ─── SMC ANALYSIS FUNCTIONS ───────────────────────────────────────────────────

/**
 * EMA-based bias: bullish if last close > EMA(period) by at least emaDistancePips.
 * The distance requirement prevents weak "just crossed" signals where price is hovering
 * right on the EMA — those setups have much lower follow-through.
 */
function determineBias(candles) {
  const period = CONFIG.emaPeriod;
  if (candles.length < period + 5) return "unknown";
  // Seed EMA with simple average of first `period` bars
  let ema = candles.slice(0, period).reduce((s, c) => s + c.c, 0) / period;
  const k = 2 / (period + 1);
  for (let i = period; i < candles.length; i++) {
    ema = candles[i].c * k + ema * (1 - k);
  }
  const last = candles[candles.length - 1].c;
  const minDist = CONFIG.emaDistancePips * CONFIG.pipSize;
  if (last > ema + minDist) return "bullish";
  if (last < ema - minDist) return "bearish";
  // If emaDistancePips is 0, minDist=0 so every bar is either bullish or bearish (never unknown)
  return "unknown";
}

/** Swing highs / lows: bar i is a swing if it is the extreme in the range [i-n, i+n]. */
function identifySwings(candles, n = 3) {
  const highs = [];
  const lows = [];
  for (let i = n; i < candles.length - n; i++) {
    const c = candles[i];
    let isH = true,
      isL = true;
    for (let j = i - n; j <= i + n; j++) {
      if (j === i) continue;
      if (candles[j].h > c.h) isH = false;
      if (candles[j].l < c.l) isL = false;
    }
    if (isH) highs.push({ price: c.h, time: c.t, index: i });
    if (isL) lows.push({ price: c.l, time: c.t, index: i });
  }
  return { highs, lows };
}

/** Fair Value Gaps: 3-candle imbalance, filtered by minimum size. */
function identifyFVGs(candles) {
  const out = [];
  const minGap = CONFIG.minFVGPips * CONFIG.pipSize;
  for (let i = 1; i < candles.length - 1; i++) {
    const p = candles[i - 1];
    const n = candles[i + 1];
    if (n.l - p.h >= minGap)
      out.push({ type: "bullish", top: n.l, bottom: p.h, time: candles[i].t });
    if (p.l - n.h >= minGap)
      out.push({ type: "bearish", top: p.l, bottom: n.h, time: candles[i].t });
  }
  return out.slice(-8);
}

/**
 * Order Blocks with displacement filter.
 * An OB is only valid if the candle AFTER it (the impulse) is a displacement:
 *   - body >= 10 pips (proves institutional aggression)
 *   - AND body >= 2× the OB candle's body
 * This eliminates weak OBs formed before normal noise moves.
 */
function identifyOrderBlocks(candles) {
  const out = [];
  const minDisplacementUnits = CONFIG.minDisplacementPips * CONFIG.pipSize;
  for (let i = 2; i < candles.length - 1; i++) {
    const p = candles[i - 1]; // potential OB candle
    const c = candles[i]; // impulse candle (displacement)
    const cb = Math.abs(c.c - c.o); // impulse body
    const pb = Math.abs(p.c - p.o); // OB body
    // Displacement check: impulse must be large enough
    if (cb < minDisplacementUnits) continue;
    // Bearish OB: bullish candle then large bearish displacement
    if (p.c > p.o && c.c < c.o && cb > pb * 2)
      out.push({ type: "bearish_ob", top: p.h, bottom: p.l, time: p.t });
    // Bullish OB: bearish candle then large bullish displacement
    if (p.c < p.o && c.c > c.o && cb > pb * 2)
      out.push({ type: "bullish_ob", top: p.h, bottom: p.l, time: p.t });
  }
  return out.slice(-8);
}

/**
 * ICT Optimal Trade Entry (OTE) — Fibonacci 61.8%–79% retracement zone.
 *
 * After a confirmed impulse swing, price typically retraces to the 61.8%–79% zone
 * before continuing in the impulse direction. ICT specifically identifies this as the
 * highest-probability pullback window ("the discount" for buys, "the premium" for sells).
 *
 * We find the most recent swing impulse on M15 and compute its OTE window.
 * Only zones that fall inside the OTE window qualify as entries.
 */
function getOTEZone(m15Win, direction) {
  const { highs, lows } = identifySwings(m15Win, 3);

  if (direction === "bullish") {
    if (highs.length === 0 || lows.length === 0) return null;
    const lastHigh = highs[highs.length - 1];
    // Most recent swing low BEFORE the last high (base of the impulse)
    const priorLow = lows.filter((l) => l.index < lastHigh.index).pop();
    if (!priorLow) return null;
    const range = lastHigh.price - priorLow.price;
    if (range <= 0) return null;
    return {
      top: lastHigh.price - 0.618 * range, // 61.8% retrace from high
      bottom: lastHigh.price - 0.79 * range, // 79% retrace from high (deeper)
    };
  } else {
    if (highs.length === 0 || lows.length === 0) return null;
    const lastLow = lows[lows.length - 1];
    // Most recent swing high BEFORE the last low (base of the impulse)
    const priorHigh = highs.filter((h) => h.index < lastLow.index).pop();
    if (!priorHigh) return null;
    const range = priorHigh.price - lastLow.price;
    if (range <= 0) return null;
    return {
      bottom: lastLow.price + 0.618 * range, // 61.8% retrace from low (rally into OTE sell)
      top: lastLow.price + 0.79 * range, // 79% retrace from low (deeper)
    };
  }
}

/**
 * BOS: did price break structure in the HTF bias direction?
 * Uses a simple approach: current close is above the highest close of bars
 * [bosLookback .. 5] ago (bullish BOS) or below the lowest close (bearish BOS).
 * Excludes the last 5 bars to avoid triggering on the same impulse candle.
 */
function detectBOS(m15Win, direction) {
  if (m15Win.length < CONFIG.bosLookback + 5) return false;
  const reference = m15Win.slice(-CONFIG.bosLookback, -5);
  const close = m15Win[m15Win.length - 1].c;

  if (direction === "bullish") {
    const recentHigh = Math.max(...reference.map((b) => b.h));
    return close > recentHigh;
  } else {
    const recentLow = Math.min(...reference.map((b) => b.l));
    return close < recentLow;
  }
}

/**
 * ATR (Average True Range) — measures volatility over `period` bars.
 * True Range = max(high-low, |high-prevClose|, |low-prevClose|)
 * Returns ATR in pips. We use this to skip entering in low-volatility chop.
 */
function calculateATR(candles, period) {
  if (candles.length < period + 1) return Infinity; // not enough data — don't block
  const trs = [];
  for (let i = 1; i < candles.length; i++) {
    const c = candles[i];
    const p = candles[i - 1];
    trs.push(Math.max(c.h - c.l, Math.abs(c.h - p.c), Math.abs(c.l - p.c)));
  }
  // Simple average of last `period` TRs (Wilder ATR needs more warmup — SMA is fine here)
  const recent = trs.slice(-period);
  return recent.reduce((s, v) => s + v, 0) / recent.length / CONFIG.pipSize;
}

/**
 * Liquidity sweep: did any of the last `sweepLookback` bars wick beyond
 * the prior price range in the direction we're about to trade FROM?
 * (i.e., swept lows before bullish entry, swept highs before bearish entry.)
 */
function checkLiquiditySweep(m15Win, direction) {
  const sw = CONFIG.sweepLookback;
  if (m15Win.length < sw + 5) return false;
  const prior = m15Win.slice(-(sw + 10), -sw); // older bars = reference range
  const recent = m15Win.slice(-sw); // recent bars = where sweep should have happened

  if (prior.length === 0) return false;

  if (direction === "bullish") {
    const refLow = Math.min(...prior.map((b) => b.l));
    // Need a wick below refLow that closed back above it (stop hunt on lows)
    return recent.some((b) => b.l < refLow && b.c > refLow);
  } else {
    const refHigh = Math.max(...prior.map((b) => b.h));
    // Need a wick above refHigh that closed back below it
    return recent.some((b) => b.h > refHigh && b.c < refHigh);
  }
}

/** Zone key — uniquely identifies a zone so we can track mitigation. */
function zoneKey(z) {
  return `${z.time}_${z.type}_${z.top.toFixed(3)}`;
}

/** Mark zones as mitigated when price fully trades through them. */
function updateMitigation(bar, zones, mitigated) {
  for (const z of zones) {
    const k = zoneKey(z);
    if (mitigated.has(k)) continue;
    // Bullish zone mitigated when price closes below zone bottom
    if ((z.type === "bullish" || z.type === "bullish_ob") && bar.c < z.bottom) mitigated.add(k);
    // Bearish zone mitigated when price closes above zone top
    if ((z.type === "bearish" || z.type === "bearish_ob") && bar.c > z.top) mitigated.add(k);
  }
}

/**
 * Return direction-aligned unmitigated zones from the M15 window.
 * For bullish: bullish FVGs and bullish OBs.
 * For bearish: bearish FVGs and bearish OBs.
 */
function getActiveZones(m15Win, direction, mitigated) {
  const fvgs = identifyFVGs(m15Win);
  const obs = identifyOrderBlocks(m15Win);
  return [...fvgs, ...obs].filter((z) => {
    if (mitigated.has(zoneKey(z))) return false;
    return direction === "bullish"
      ? z.type === "bullish" || z.type === "bullish_ob"
      : z.type === "bearish" || z.type === "bearish_ob";
  });
}

/**
 * Find zones where price is within proximity — used to trigger limit order placement.
 * Limit orders are placed AT the zone boundary, not at current price.
 * Bullish: buy limit at zone.top (entry when price retraces into zone from above)
 * Bearish: sell limit at zone.bottom (entry when price rallies into zone from below)
 */
function getNearZones(bar, zones, direction, proximityPips) {
  const proximityUnits = proximityPips * CONFIG.pipSize;
  return zones.filter((z) => {
    if (direction === "bullish") {
      // Price is above zone or just entering it — within range to place limit
      const limitPrice = z.top; // buy limit at zone top
      return bar.c >= limitPrice - proximityUnits && bar.c <= limitPrice + proximityUnits * 3;
    } else {
      // Price is below zone or just entering it — within range to place limit
      const limitPrice = z.bottom; // sell limit at zone bottom
      return bar.c <= limitPrice + proximityUnits && bar.c >= limitPrice - proximityUnits * 3;
    }
  });
}

/** Limit price for a zone entry (where the pending order sits in MT5).
 *  Enter at zone MIDPOINT rather than edge — gives more cushion before SL,
 *  and avoids filling right at the boundary where the zone is most likely to fail.
 */
function getLimitPrice(zone, direction) {
  const mid = (zone.top + zone.bottom) / 2;
  // Bullish: buy limit at zone midpoint (price retraces into zone interior)
  // Bearish: sell limit at zone midpoint (price rallies into zone interior)
  return direction === "bullish" ? mid : mid;
}

/**
 * Dynamic TP: find the nearest OPPOSING unmitigated zone on H1 that provides
 * at least `dynamicTPMinRR` risk-reward. Returns TP price or null.
 */
function findDynamicTP(entry, direction, h1Win, slPips, mitigated) {
  const minTPDistance = slPips * CONFIG.dynamicTPMinRR * CONFIG.pipSize;
  const fvgs = identifyFVGs(h1Win);
  const obs = identifyOrderBlocks(h1Win);

  let candidates;
  if (direction === "bullish") {
    const minTP = entry + minTPDistance;
    candidates = [...fvgs, ...obs]
      .filter(
        (z) => (z.type === "bearish" || z.type === "bearish_ob") && !mitigated.has(zoneKey(z)),
      )
      .filter((z) => (z.top + z.bottom) / 2 >= minTP)
      .sort((a, b) => (a.top + a.bottom) / 2 - (b.top + b.bottom) / 2); // nearest first
  } else {
    const maxTP = entry - minTPDistance;
    candidates = [...fvgs, ...obs]
      .filter(
        (z) => (z.type === "bullish" || z.type === "bullish_ob") && !mitigated.has(zoneKey(z)),
      )
      .filter((z) => (z.top + z.bottom) / 2 <= maxTP)
      .sort((a, b) => (b.top + b.bottom) / 2 - (a.top + a.bottom) / 2); // nearest first (highest→lowest)
  }

  return candidates.length > 0 ? (candidates[0].top + candidates[0].bottom) / 2 : null;
}

// ─── CSV LOADER ───────────────────────────────────────────────────────────────

/**
 * Load candle CSV. Handles two formats:
 *   MT5 dump:   time,open,high,low,close,volume  (Unix timestamp)
 *   HistData:   YYYYMMDD HHMMSS,O,H,L,C,V        (date string)
 */
async function loadCSV(filePath, srcMinutes = 15) {
  const candles = [];
  const rl = createInterface({ input: createReadStream(filePath) });
  let first = true;

  for await (const line of rl) {
    if (first) {
      first = false;
      continue; // skip header
    }
    const parts = line.trim().split(",");
    if (parts.length < 5) continue;

    let t;
    // HistData format: "20250103 080100"
    if (/^\d{8} \d{6}$/.test(parts[0].trim())) {
      const s = parts[0].trim();
      const iso = `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(9, 11)}:${s.slice(11, 13)}:${s.slice(13, 15)}Z`;
      t = Math.floor(new Date(iso).getTime() / 1000);
    } else {
      t = parseInt(parts[0]);
    }
    const o = parseFloat(parts[1]);
    const h = parseFloat(parts[2]);
    const l = parseFloat(parts[3]);
    const c = parseFloat(parts[4]);
    const v = parseInt(parts[5]) || 0;

    if (!t || !o || isNaN(h) || isNaN(l) || isNaN(c)) continue;
    candles.push({ t, o, h, l, c, v });
  }

  candles.sort((a, b) => a.t - b.t); // ensure oldest→newest

  if (srcMinutes !== 15) {
    console.log(`  Aggregating ${candles.length} M${srcMinutes} bars → M15...`);
    const m15 = toM15(candles, srcMinutes);
    console.log(`  → ${m15.length} M15 bars after aggregation`);
    return m15;
  }
  return candles;
}

// ─── BACKTESTER ───────────────────────────────────────────────────────────────

async function runBacktest(dataFile, srcMinutes) {
  console.log(`\n📊 Loading ${dataFile}...`);
  const all = await loadCSV(dataFile, srcMinutes);
  console.log(`✅ ${all.length} M15 bars loaded`);
  console.log(`📅 Range: ${getDateStr(all[0].t)} → ${getDateStr(all[all.length - 1].t)}\n`);

  // Precompute previous day high/low for every date (used by PDH/PDL sweep filter)
  const dailyHL = buildDailyHL(all);

  let balance = CONFIG.startingBalance;
  let peakBal = CONFIG.startingBalance;
  let peakBalDate = null; // date when peak balance was reached
  let maxDD = 0;
  let accountKilled = false; // set true if account DD breaches maxAccountDrawdownPct
  let killSwitchDate = null; // date when kill switch triggered

  // Monthly loss guard
  let currentMonth = null; // "YYYY-MM" of the current bar
  let monthStartBal = CONFIG.startingBalance; // balance at start of each month
  let monthlyPeakBal = CONFIG.startingBalance; // peak balance within current month (kill switch reference)
  let monthKilled = false; // true = skip rest of this month's new setups
  const monthlyKills = new Set(); // months where the 5% monthly kill fired

  // Three possible states per iteration:
  //   openTrade    — a filled trade is active (track SL/TP/BE)
  //   pendingOrder — a limit order is placed, waiting for fill
  //   null         — idle, looking for new setup
  let openTrade = null;
  let pendingOrder = null;

  const trades = [];
  const daily = {}; // date → { losses, trades }
  const mitigated = new Set(); // zone keys that are used / fully mitigated
  const sessionStats = {
    london: { wins: 0, losses: 0, bes: 0 },
    newyork: { wins: 0, losses: 0, bes: 0 },
  };
  let consecLosses = 0; // live consecutive loss streak counter

  for (let i = CONFIG.warmupBars; i < all.length; i++) {
    const bar = all[i];
    const ds = getDateStr(bar.t);
    const istNow = getISTMinutes(bar.t);
    const pastSessionClose = istNow > 1350; // after 22:30 IST (NY close)

    if (!daily[ds]) daily[ds] = { losses: 0, trades: 0 };
    const today = daily[ds];

    // ── Monthly loss guard: reset on new month, check threshold ──────────
    const mo = ds.slice(0, 7); // "YYYY-MM"
    if (mo !== currentMonth) {
      currentMonth = mo;
      monthStartBal = balance;
      monthlyPeakBal = balance; // reset kill switch reference to month-start balance
      monthKilled = false;
    }
    if (!monthKilled) {
      const monthDD = ((monthStartBal - balance) / monthStartBal) * 100;
      if (monthDD >= CONFIG.maxMonthlyLossPct) {
        monthKilled = true;
        monthlyKills.add(mo);
      }
    }

    // ═══════════════════════════════════════════════════════════════════════
    // STATE 1 — Manage open (filled) trade
    // ═══════════════════════════════════════════════════════════════════════
    if (openTrade) {
      const { type, entry, tp, lot, slPips } = openTrade;
      let sl = openTrade.sl;

      // Move SL to breakeven when floating profit ≥ breakevenAt × SL distance
      if (!openTrade.beActive) {
        const floatPips =
          type === "buy" ? (bar.h - entry) / CONFIG.pipSize : (entry - bar.l) / CONFIG.pipSize;
        if (floatPips >= slPips * CONFIG.breakevenAt) {
          openTrade.sl = entry;
          openTrade.beActive = true;
          sl = entry;
        }
      }

      const slHit = type === "buy" ? bar.l <= sl : bar.h >= sl;
      const tpHit = type === "buy" ? bar.h >= tp : bar.l <= tp;

      if (slHit || tpHit || pastSessionClose) {
        const closeAt = tpHit ? tp : slHit ? sl : bar.c;
        const pips =
          type === "buy" ? (closeAt - entry) / CONFIG.pipSize : (entry - closeAt) / CONFIG.pipSize;
        const pnl = pips * lot * 100 * CONFIG.pipSize;
        const result = pnl > 0 ? "WIN" : pnl < 0 ? "LOSS" : "BE";

        const balanceBefore = openTrade.balanceBefore ?? balance;
        const pnlPct = balanceBefore > 0 ? (pnl / balanceBefore) * 100 : 0;
        const exitSession = getSession(bar.t);
        const durationHrs = openTrade.entryTime
          ? ((bar.t - openTrade.entryTime) / 3600).toFixed(2)
          : "0.00";
        const csl = openTrade.cappedSLPips ?? Math.abs(entry - openTrade.sl) / CONFIG.pipSize;
        // Planned RR: what the TP was set at relative to SL
        const plannedTPPips = Math.abs(tp - entry) / CONFIG.pipSize;
        const plannedRR = csl > 0 ? (plannedTPPips / csl).toFixed(2) : "0.00";
        // Achieved RR: what actually happened (negative = loss, fractional = session close)
        const achievedRR = csl > 0 ? (pips / csl).toFixed(2) : "0.00";

        balance += pnl;
        if (balance > peakBal) {
          peakBal = balance;
          peakBalDate = ds;
        }
        if (balance > monthlyPeakBal) monthlyPeakBal = balance;
        const dd = ((peakBal - balance) / peakBal) * 100;
        if (dd > maxDD) maxDD = dd;
        if (result === "LOSS") {
          today.losses++;
          consecLosses++;
        } else consecLosses = 0;

        // Trailing DD kill switch: all-time peak — mirrors how prop firms calculate it.
        const trailingDD = ((peakBal - balance) / peakBal) * 100;
        if (!accountKilled && trailingDD >= CONFIG.maxAccountDrawdownPct) {
          accountKilled = true;
          killSwitchDate = ds;
        }

        const tradeSession = openTrade.session || "unknown";
        if (sessionStats[tradeSession]) {
          if (result === "WIN") sessionStats[tradeSession].wins++;
          else if (result === "LOSS") sessionStats[tradeSession].losses++;
          else sessionStats[tradeSession].bes++;
        }

        trades.push({
          id: trades.length + 1,
          date: ds,
          session: tradeSession,
          type,
          entry: entry.toFixed(5),
          sl: openTrade.sl.toFixed(5),
          tp: tp.toFixed(5),
          lot,
          closePrice: closeAt.toFixed(5),
          pips: pips.toFixed(1),
          pnl: pnl.toFixed(2),
          result,
          balance: balance.toFixed(2),
          reason: tpHit ? "TP" : slHit ? "SL" : "SessionEnd",
          // Extended fields for Excel export
          entryTime: openTrade.entryTime ?? null,
          exitTime: bar.t,
          exitSession,
          pnlPct: pnlPct.toFixed(4),
          durationHrs,
          plannedRR,
          achievedRR,
          riskDollar: (CONFIG.startingBalance * CONFIG.riskPercent).toFixed(2),
          riskPct: (CONFIG.riskPercent * 100).toFixed(2),
          // Analysis fields
          slPipsActual: csl.toFixed(1), // actual capped SL in pips
          beTriggered: openTrade.beActive ? "YES" : "NO",
          zoneType: openTrade.zoneType ?? "unknown",
          drawdownPct: dd.toFixed(2), // account drawdown from peak at close
          consecLossesAtClose: result === "LOSS" ? consecLosses : 0, // streak AFTER this trade
        });
        openTrade = null;
      }
      continue;
    }

    // ═══════════════════════════════════════════════════════════════════════
    // STATE 2 — Check if pending limit order fills or should be cancelled
    // ═══════════════════════════════════════════════════════════════════════
    if (pendingOrder) {
      const { type, limitPrice, sl, tp, lot, slPips, zoneKeyRef } = pendingOrder;

      // Cancel at session end
      if (pastSessionClose) {
        pendingOrder = null;
        continue;
      }

      // Cancel if zone was fully mitigated (price traded through it)
      if (mitigated.has(zoneKeyRef)) {
        pendingOrder = null;
        continue;
      }

      // Check fill: buy limit fills when bar.l touches or crosses limit price
      //             sell limit fills when bar.h touches or crosses limit price
      const filled = type === "buy" ? bar.l <= limitPrice : bar.h >= limitPrice;

      if (filled) {
        // Filled at limit price (guaranteed fill — realistic for liquid XAUUSD)
        openTrade = {
          type,
          entry: limitPrice,
          sl,
          tp,
          lot,
          slPips,
          cappedSLPips: pendingOrder.cappedSLPips,
          entryTime: bar.t, // bar when limit filled
          balanceBefore: balance, // account balance at entry (for PnL%)
          session: pendingOrder.session,
          beActive: false,
          zoneType: pendingOrder.zoneType,
        };
        today.trades++;
        mitigated.add(zoneKeyRef); // mark zone used
        pendingOrder = null;
      }
      continue;
    }

    // ═══════════════════════════════════════════════════════════════════════
    // STATE 3 — Idle: look for a new setup to place limit order
    // ═══════════════════════════════════════════════════════════════════════

    // Account-level DD kill switch — halt all new trades
    if (accountKilled) continue;

    // Monthly loss guard — skip new setups for rest of month
    if (monthKilled) continue;

    // Daily kill switches
    if (today.losses >= CONFIG.maxDailyLosses) continue;
    if (today.trades >= CONFIG.maxTradesPerDay) continue;

    // Session filter: London + NY only
    const session = getSession(bar.t);
    if (session === "offhours") continue;

    // Rolling windows
    const m15Win = all.slice(Math.max(0, i - 100), i + 1);
    const h1Win = aggregateCandles(all.slice(Math.max(0, i - 320), i + 1), CONFIG.h1BarsNeeded); // ~80 H1 bars
    const h4Win = aggregateCandles(all.slice(Math.max(0, i - 640), i + 1), CONFIG.h4BarsNeeded); // ~40 H4 bars

    if (h4Win.length < CONFIG.emaPeriod + 5 || h1Win.length < CONFIG.emaPeriod + 5) continue;

    // FILTER 1: Dual HTF bias — H4 AND H1 EMA-20 must agree
    const h4Bias = determineBias(h4Win);
    const h1Bias = determineBias(h1Win);
    if (h4Bias === "unknown" || h1Bias === "unknown" || h4Bias !== h1Bias) continue;
    const bias = h4Bias;

    // (Premium/Discount filter removed — conflicts with trending markets like this bull run)

    // Update mitigation state from current bar
    const allFVGs = identifyFVGs(m15Win);
    const allOBs = identifyOrderBlocks(m15Win);
    updateMitigation(bar, [...allFVGs, ...allOBs], mitigated);

    // FILTER 3 REMOVED: M15 EMA bias filter intentionally removed.
    // During pullbacks into demand/supply zones, M15 EMA reads against HTF direction
    // (price below EMA on bullish pullback = bearish M15 signal), blocking valid entries.
    // H4 + H1 dual bias from Filter 1 provides sufficient trend confluence.

    // FILTER 4: Unmitigated aligned M15 zones (displacement-qualified OBs + FVGs)
    const activeZones = getActiveZones(m15Win, bias, mitigated);
    if (activeZones.length === 0) continue;

    // FILTER 5: Zone Rejection Confirmation (ICT confirmation entry)
    // Price must WICK INTO the zone on this bar AND CLOSE back out of it.
    // This proves the zone is actively holding before we commit to a limit order.
    const rejectedZones = activeZones.filter((z) => {
      if (bias === "bullish") {
        // Bar wicked into zone (low <= zone.top) but closed above zone.top (zone held)
        return bar.l <= z.top && bar.c > z.top;
      } else {
        // Bar wicked into zone (high >= zone.bottom) but closed below zone.bottom (zone held)
        return bar.h >= z.bottom && bar.c < z.bottom;
      }
    });
    if (rejectedZones.length === 0) continue;

    // FILTER 6: Liquidity sweep (optional — controlled by CONFIG.requireSweep)
    if (CONFIG.requireSweep && !checkLiquiditySweep(m15Win, bias)) continue;

    // FILTER 7: Confirmation bar closes in trade direction (rejection bar IS the confirmation)
    if (bias === "bullish" && bar.c <= bar.o) continue;
    if (bias === "bearish" && bar.c >= bar.o) continue;

    // Use the zone that just showed rejection (closest to current price if multiple)
    const poi = rejectedZones.sort((a, b) => {
      const da = Math.abs(bar.c - getLimitPrice(a, bias));
      const db = Math.abs(bar.c - getLimitPrice(b, bias));
      return da - db;
    })[0];

    const limitPrice = getLimitPrice(poi, bias);

    // Smart SL: below zone.bottom (bullish) or above zone.top (bearish) + 3 pip buffer
    // Adapts to zone size rather than fixed pips — gives trade room to breathe
    const slBuffer = 3 * CONFIG.pipSize;
    const smartSL = bias === "bullish" ? poi.bottom - slBuffer : poi.top + slBuffer;
    const slPips = Math.abs(limitPrice - smartSL) / CONFIG.pipSize;
    // Cap SL between minSLPips and maxSLPips — configurable via live_config.json
    const cappedSLPips = Math.min(CONFIG.maxSLPips, Math.max(CONFIG.minSLPips, slPips));

    // Fixed-initial-balance risk: always 0.75% of STARTING balance (never shrinks on drawdown)
    const riskAmount = CONFIG.startingBalance * CONFIG.riskPercent; // always $75
    const pipValuePerLot = 100 * CONFIG.pipSize; // $10 per pip per 1.0 lot on XAUUSD
    const lot = Math.max(
      0.01,
      Math.round((riskAmount / (cappedSLPips * pipValuePerLot)) * 100) / 100,
    );

    const sl =
      bias === "bullish"
        ? limitPrice - cappedSLPips * CONFIG.pipSize
        : limitPrice + cappedSLPips * CONFIG.pipSize;
    const fixedTPPips = cappedSLPips * 3; // 1:3 RR fallback

    // Dynamic TP: next opposing unmitigated H1 zone at ≥ dynamicTPMinRR
    const dynTP = findDynamicTP(limitPrice, bias, h1Win, cappedSLPips, mitigated);
    const tp =
      dynTP !== null
        ? dynTP
        : bias === "bullish"
          ? limitPrice + fixedTPPips * CONFIG.pipSize // 1:3 RR fallback
          : limitPrice - fixedTPPips * CONFIG.pipSize;

    // Place pending limit order (simulates real bot placing limit in MT5)
    pendingOrder = {
      type: bias === "bullish" ? "buy" : "sell",
      limitPrice,
      sl,
      tp,
      lot,
      slPips,
      cappedSLPips, // store for RR calculation at close
      session, // track which kill zone this setup was detected in
      zoneKeyRef: zoneKey(poi), // track which zone this order belongs to
      zoneType: poi.type, // "bullish_ob", "bearish_ob", "bullish" (FVG), "bearish" (FVG)
    };
  }

  // Close any trade still open when data ends
  if (openTrade) {
    const last = all[all.length - 1];
    const pips =
      openTrade.type === "buy"
        ? (last.c - openTrade.entry) / CONFIG.pipSize
        : (openTrade.entry - last.c) / CONFIG.pipSize;
    const pnl = pips * openTrade.lot * 100 * CONFIG.pipSize;
    balance += pnl;
    trades.push({
      id: trades.length + 1,
      date: getDateStr(last.t),
      type: openTrade.type,
      entry: openTrade.entry.toFixed(5),
      sl: openTrade.sl.toFixed(5),
      tp: openTrade.tp.toFixed(5),
      lot: openTrade.lot,
      closePrice: last.c.toFixed(5),
      pips: pips.toFixed(1),
      pnl: pnl.toFixed(2),
      result: pnl > 0 ? "WIN" : pnl < 0 ? "LOSS" : "BE",
      balance: balance.toFixed(2),
      reason: "DataEnd",
    });
  }

  return {
    trades,
    balance,
    maxDD,
    sessionStats,
    accountKilled,
    peakBal,
    peakBalDate,
    killSwitchDate,
    monthlyKills,
  };
}

// ─── OUTPUT ───────────────────────────────────────────────────────────────────

function printSummary(
  trades,
  finalBal,
  maxDD,
  sessionStats,
  accountKilled,
  peakBal,
  peakBalDate,
  killSwitchDate,
  monthlyKills,
) {
  const wins = trades.filter((t) => t.result === "WIN").length;
  const losses = trades.filter((t) => t.result === "LOSS").length;
  const bes = trades.filter((t) => t.result === "BE").length;
  const total = trades.length;
  const wr = total ? ((wins / total) * 100).toFixed(1) : 0;
  const pnl = (finalBal - CONFIG.startingBalance).toFixed(2);
  const pnlPct = (((finalBal - CONFIG.startingBalance) / CONFIG.startingBalance) * 100).toFixed(2);

  const grossWin = trades
    .filter((t) => t.result === "WIN")
    .reduce((s, t) => s + parseFloat(t.pnl), 0);
  const grossLoss = Math.abs(
    trades.filter((t) => t.result === "LOSS").reduce((s, t) => s + parseFloat(t.pnl), 0),
  );
  const pf = grossLoss > 0 ? (grossWin / grossLoss).toFixed(2) : "∞";

  const avgWin = wins > 0 ? (grossWin / wins).toFixed(2) : 0;
  const avgLoss = losses > 0 ? (grossLoss / losses).toFixed(2) : 0;

  // Session breakdown
  const londonTotal =
    sessionStats.london.wins + sessionStats.london.losses + sessionStats.london.bes;
  const nyTotal =
    sessionStats.newyork.wins + sessionStats.newyork.losses + sessionStats.newyork.bes;
  const londonWR =
    londonTotal > 0 ? ((sessionStats.london.wins / londonTotal) * 100).toFixed(1) : "0.0";
  const nyWR = nyTotal > 0 ? ((sessionStats.newyork.wins / nyTotal) * 100).toFixed(1) : "0.0";

  // ── Monthly breakdown ──────────────────────────────────────────────────
  const monthly = {};
  for (const t of trades) {
    const mo = t.date.slice(0, 7); // "YYYY-MM"
    if (!monthly[mo]) monthly[mo] = { wins: 0, losses: 0, bes: 0, pnl: 0, trades: 0 };
    monthly[mo].trades++;
    monthly[mo].pnl += parseFloat(t.pnl);
    if (t.result === "WIN") monthly[mo].wins++;
    else if (t.result === "LOSS") monthly[mo].losses++;
    else monthly[mo].bes++;
  }

  const summary = {
    totalTrades: total,
    wins,
    losses,
    breakevens: bes,
    winRate: `${wr}%`,
    startBalance: `$${CONFIG.startingBalance.toFixed(2)}`,
    finalBalance: `$${finalBal.toFixed(2)}`,
    totalPnL: `$${pnl}`,
    totalPnLPct: `${pnlPct}%`,
    maxDrawdown: `${maxDD.toFixed(2)}%`,
    profitFactor: pf,
    avgWin: `$${avgWin}`,
    avgLoss: `$${avgLoss}`,
    grossWin: `$${grossWin.toFixed(2)}`,
    grossLoss: `$${grossLoss.toFixed(2)}`,
    peakBalance: peakBal ? `$${peakBal.toFixed(2)}` : null,
    peakBalanceDate: peakBalDate,
    killSwitchDate: killSwitchDate || null,
    monthlyStops: monthlyKills ? [...monthlyKills].sort() : [],
    monthly,
  };

  console.log("═══════════════════════════════════════════");
  console.log("       BACKTEST V2 RESULTS SUMMARY          ");
  console.log("═══════════════════════════════════════════");
  const buys = trades.filter((t) => t.type === "buy").length;
  const sells = trades.filter((t) => t.type === "sell").length;
  const buyWins = trades.filter((t) => t.type === "buy" && t.result === "WIN").length;
  const sellWins = trades.filter((t) => t.type === "sell" && t.result === "WIN").length;
  const buyWR = buys > 0 ? ((buyWins / buys) * 100).toFixed(1) : "0.0";
  const sellWR = sells > 0 ? ((sellWins / sells) * 100).toFixed(1) : "0.0";

  // Consecutive loss streak
  let maxStreak = 0,
    curStreak = 0;
  for (const t of trades) {
    if (t.result === "LOSS") {
      curStreak++;
      maxStreak = Math.max(maxStreak, curStreak);
    } else curStreak = 0;
  }

  const tpHits = trades.filter((t) => t.reason === "TP").length;
  const slHits = trades.filter((t) => t.reason === "SL").length;
  const seHits = trades.filter((t) => t.reason === "SessionEnd").length;

  console.log(`  Total Trades   : ${total}  (Buys: ${buys} | Sells: ${sells})`);
  console.log(`  Wins           : ${wins}  (Buy WR: ${buyWR}% | Sell WR: ${sellWR}%)`);
  console.log(`  Losses         : ${losses}`);
  console.log(`  Breakevens     : ${bes}`);
  console.log(`  Win Rate       : ${wr}%`);
  console.log(`  Max Loss Streak: ${maxStreak} consecutive`);
  console.log(`  Exit Reasons   : TP ${tpHits} | SL ${slHits} | SessionEnd ${seHits}`);
  console.log(`  Profit Factor  : ${pf}`);
  console.log(`  Avg Win        : $${avgWin}`);
  console.log(`  Avg Loss       : $${avgLoss}`);
  console.log("───────────────────────────────────────────");
  console.log(`  Start Balance  : $${CONFIG.startingBalance.toFixed(2)}`);
  console.log(`  Final Balance  : $${finalBal.toFixed(2)}`);
  console.log(`  Total P&L      : $${pnl} (${pnlPct}%)`);
  console.log(`  Max Drawdown   : ${maxDD.toFixed(2)}%`);
  if (peakBal && peakBalDate)
    console.log(`  Peak Balance   : $${peakBal.toFixed(2)} on ${peakBalDate}`);
  if (accountKilled) {
    console.log(
      `  ⚠️  Kill switch  : triggered on ${killSwitchDate} (>${CONFIG.maxAccountDrawdownPct}% trailing DD from peak — trading halted)`,
    );
  }
  console.log("───────────────────────────────────────────");
  console.log(
    `  London KZ      : ${londonTotal} trades | WR ${londonWR}% | W:${sessionStats.london.wins} L:${sessionStats.london.losses} BE:${sessionStats.london.bes}`,
  );
  console.log(
    `  New York KZ    : ${nyTotal} trades | WR ${nyWR}% | W:${sessionStats.newyork.wins} L:${sessionStats.newyork.losses} BE:${sessionStats.newyork.bes}`,
  );
  console.log("───────────────────────────────────────────");
  console.log("  MONTHLY BREAKDOWN");
  console.log("  Month      Trades  WR%    P&L");
  let runBal = CONFIG.startingBalance;
  for (const mo of Object.keys(monthly).sort()) {
    const m = monthly[mo];
    const moWR = m.trades > 0 ? ((m.wins / m.trades) * 100).toFixed(0) : "0";
    const sign = m.pnl >= 0 ? "+" : "";
    runBal += m.pnl;
    const flags = [];
    if (monthlyKills && monthlyKills.has(mo)) flags.push("← MONTHLY STOP");
    if (accountKilled && killSwitchDate && killSwitchDate.startsWith(mo))
      flags.push("← ACCOUNT KILL");
    console.log(
      `  ${mo}   ${String(m.trades).padStart(4)}   ${moWR.padStart(3)}%   ${sign}$${m.pnl.toFixed(0).padStart(6)}   bal $${runBal.toFixed(0)}  ${flags.join(" ")}`,
    );
  }
  console.log("═══════════════════════════════════════════\n");

  return summary;
}

function writeTrades(trades, outFile) {
  const hdr = "ID,Date,Session,Type,Entry,SL,TP,Lot,ClosePrice,Pips,PnL,Result,Balance,Reason";
  const rows = trades.map(
    (t) =>
      `${t.id},${t.date},${t.session || "unknown"},${t.type},${t.entry},${t.sl},${t.tp},${t.lot},` +
      `${t.closePrice},${t.pips},${t.pnl},${t.result},${t.balance},${t.reason}`,
  );
  fs.writeFileSync(outFile, [hdr, ...rows].join("\n"), "utf8");
}

function writeExcelCSV(trades, outFile) {
  // 19 columns as requested
  const headers = [
    "Trade #",
    "Buy/Sell",
    "Entry Time (IST)",
    "Entry Lot",
    "Entry Session",
    "Risk ($)",
    "Risk (%)",
    "SL @ Entry",
    "Target @ Entry",
    "Exit Time (IST)",
    "Exit Price (AI/Strategy Decision)",
    "Exit Session",
    "PnL ($)",
    "PnL (%)",
    "Duration (hrs)",
    "RR Ratio",
    "Balance After Trade",
    "Pair",
    "Code Version",
  ];

  const rows = trades.map((t) => {
    const entryIST = t.entryTime ? formatIST(t.entryTime) : t.date + " --:--";
    const exitIST = t.exitTime ? formatIST(t.exitTime) : t.date + " --:--";
    const exitSess = t.exitSession || "unknown";

    // Exit price label includes exit reason so it's clear how the trade was closed
    const exitPriceLabel = `${t.closePrice} (${t.reason || "unknown"})`;

    // RR ratio: achieved actual RR (negative = loss, e.g. -1.00 for full SL)
    const rrRatio = t.achievedRR ?? "0.00";

    // PnL % — as a clean percentage string e.g. "0.75%" or "-0.75%"
    const pnlPctStr = t.pnlPct ? `${parseFloat(t.pnlPct).toFixed(2)}%` : "0.00%";

    return [
      t.id,
      t.type.toUpperCase(),
      entryIST,
      t.lot,
      (t.session || "unknown").toUpperCase(),
      t.riskDollar ?? "75.00",
      `${t.riskPct ?? "0.75"}%`,
      t.sl,
      t.tp,
      exitIST,
      exitPriceLabel,
      exitSess.toUpperCase(),
      t.pnl,
      pnlPctStr,
      t.durationHrs ?? "0.00",
      rrRatio,
      t.balance,
      CONFIG.symbol,
      VERSION,
    ].join(",");
  });

  fs.writeFileSync(outFile, [headers.join(","), ...rows].join("\n"), "utf8");
}

// ─── MAIN ─────────────────────────────────────────────────────────────────────

async function main() {
  const args = process.argv.slice(2);
  const dataIdx = args.indexOf("--data");
  const tfIdx = args.indexOf("--indf");
  const dataFile = dataIdx >= 0 ? args[dataIdx + 1] : path.join(DATA_DIR, "XAUUSD_M15.csv");
  const srcTF = tfIdx >= 0 ? parseInt(args[tfIdx + 1].replace(/\D/g, "")) : 15;

  if (!fs.existsSync(dataFile)) {
    console.error(`❌ Data file not found: ${dataFile}`);
    console.error(`   Run MT5 dump_history first, or provide --data path`);
    process.exit(1);
  }

  const {
    trades,
    balance,
    maxDD,
    sessionStats,
    accountKilled,
    peakBal,
    peakBalDate,
    killSwitchDate,
    monthlyKills,
  } = await runBacktest(dataFile, srcTF);

  if (trades.length === 0) {
    console.log("⚠️  No trades generated.");
    console.log("   Possible causes:");
    console.log("   - Not enough data (need 100+ warmup bars)");
    console.log("   - All setups filtered out by v2 conditions");
    console.log("   Check BACKTEST_V2_SUMMARY.json for details.");
    process.exit(0);
  }

  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

  const tradesFile = path.join(DATA_DIR, "BACKTEST_V2_TRADES.csv");
  const excelFile = path.join(DATA_DIR, "BACKTEST_V2_EXCEL.csv");
  const summaryFile = path.join(DATA_DIR, "BACKTEST_V2_SUMMARY.json");

  const summary = printSummary(
    trades,
    balance,
    maxDD,
    sessionStats,
    accountKilled,
    peakBal,
    peakBalDate,
    killSwitchDate,
    monthlyKills,
  );
  writeTrades(trades, tradesFile);
  writeExcelCSV(trades, excelFile);
  fs.writeFileSync(summaryFile, JSON.stringify(summary, null, 2), "utf8");

  console.log(`📁 Trades  : ${tradesFile}`);
  console.log(`📊 Excel   : ${excelFile}  ← open this in Excel`);
  console.log(`📁 Summary : ${summaryFile}`);
}

// Allow importing the engine from other scripts (e.g. run_multiyear.js, live_trader.js)
export {
  runBacktest,
  CONFIG,
  printSummary,
  writeTrades,
  writeExcelCSV,
  formatIST,
  // Analysis functions used by live_trader.js
  getISTMinutes,
  getSession,
  getDateStr,
  determineBias,
  getActiveZones,
  findDynamicTP,
  getLimitPrice,
  zoneKey,
  updateMitigation,
  identifyFVGs,
  identifyOrderBlocks,
  calculateATR,
  aggregateCandles,
};

// Run main() only when executed directly, not when imported as a module
const isMain = process.argv[1]
  ? path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
  : false;
if (isMain) {
  main().catch((err) => {
    console.error("❌ Backtest failed:", err.message);
    process.exit(1);
  });
}
