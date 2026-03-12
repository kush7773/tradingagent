/**
 * backtest.js — SMC Strategy Backtester
 *
 * Replays XAUUSD M15 historical data bar by bar through the SMC analysis
 * logic and simulates trade execution based on TRADING_STRATEGY.md rules.
 *
 * Usage: node backtest.js --data C:\openclaw\workspace\data\XAUUSD_M15.csv
 *
 * Outputs:
 *   workspace/data/BACKTEST_TRADES.csv    — every simulated trade
 *   workspace/data/BACKTEST_SUMMARY.json  — win rate, P&L, drawdown stats
 */

import fs from "fs";
import { createReadStream } from "fs";
import path from "path";
import { createInterface } from "readline";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, "../../data");

// ─── CONFIG (matches TRADING_STRATEGY.md) ────────────────────────────────────
const CONFIG = {
  symbol: "XAUUSD",
  pipSize: 0.1, // 1 pip = $0.1 for XAUUSD
  startingBalance: 10000,
  riskPercent: 0.0075, // 0.75% per trade
  maxDailyLosses: 5, // kill switch
  maxTradesPerDay: 5,
  smallZoneThreshold: 40, // pips — determines lot size tier
  smallZoneSL: 20, // pips SL if zone < 40 pips
  smallZoneLot: 0.1,
  smallZoneTP: 60, // pips TP (1:3 RR)
  largeZoneSL: 40, // pips SL if zone >= 40 pips
  largeZoneLot: 0.05,
  largeZoneTP: 120, // pips TP (1:3 RR)
  breakevenAt: 2, // move SL to BE at 1:2 RR
  maxSpreadPips: 2,
  warmupBars: 50, // bars needed before first trade (to build indicators)
  // Rolling window sizes for each timeframe (derived from M15)
  h4BarsNeeded: 16, // 1 H4 bar = 16 M15 bars
  h1BarsNeeded: 4, // 1 H1 bar = 4 M15 bars
};

// ─── SMC ANALYSIS FUNCTIONS (same logic as smc_analyzer.js) ──────────────────

function identifySwings(candles, count = 3) {
  const swingHighs = [];
  const swingLows = [];
  for (let i = count; i < candles.length - count; i++) {
    const c = candles[i];
    let isHigh = true,
      isLow = true;
    for (let j = i - count; j <= i + count; j++) {
      if (j === i) continue;
      if (candles[j].h > c.h) isHigh = false;
      if (candles[j].l < c.l) isLow = false;
    }
    if (isHigh) swingHighs.push({ price: c.h, time: c.t, index: i });
    if (isLow) swingLows.push({ price: c.l, time: c.t, index: i });
  }
  return { swingHighs, swingLows };
}

function identifyFVGs(candles) {
  const fvgs = [];
  for (let i = 1; i < candles.length - 1; i++) {
    const prev = candles[i - 1];
    const next = candles[i + 1];
    if (prev.h < next.l) {
      fvgs.push({ type: "bullish", top: next.l, bottom: prev.h, time: candles[i].t });
    }
    if (prev.l > next.h) {
      fvgs.push({ type: "bearish", top: prev.l, bottom: next.h, time: candles[i].t });
    }
  }
  return fvgs.slice(-5);
}

function identifyOrderBlocks(candles) {
  const obs = [];
  for (let i = 2; i < candles.length - 1; i++) {
    const prev = candles[i - 1];
    const curr = candles[i];
    const bodySize = Math.abs(curr.c - curr.o);
    const prevBodySize = Math.abs(prev.c - prev.o);
    if (prev.c > prev.o && curr.c < curr.o && bodySize > prevBodySize * 1.5) {
      obs.push({ type: "bearish_ob", top: prev.h, bottom: prev.l, time: prev.t });
    }
    if (prev.c < prev.o && curr.c > curr.o && bodySize > prevBodySize * 1.5) {
      obs.push({ type: "bullish_ob", top: prev.h, bottom: prev.l, time: prev.t });
    }
  }
  return obs.slice(-5);
}

function determineBias(candles) {
  if (candles.length < 10) return "unknown";
  const recentHigh = Math.max(...candles.slice(-10).map((c) => c.h));
  const recentLow = Math.min(...candles.slice(-10).map((c) => c.l));
  const lastClose = candles[candles.length - 1].c;
  const midRange = (recentHigh + recentLow) / 2;
  return lastClose > midRange ? "bullish" : "bearish";
}

function checkProximity(price, pois, proximityPips) {
  const proximityUnits = proximityPips * CONFIG.pipSize;
  return pois.filter((poi) => {
    const mid = (poi.top + poi.bottom) / 2;
    return Math.abs(price - mid) <= proximityUnits;
  });
}

// Aggregate M15 candles into higher timeframe candles
function aggregateCandles(m15Candles, barsPerCandle) {
  const result = [];
  for (let i = 0; i + barsPerCandle <= m15Candles.length; i += barsPerCandle) {
    const slice = m15Candles.slice(i, i + barsPerCandle);
    result.push({
      t: slice[0].t,
      o: slice[0].o,
      h: Math.max(...slice.map((c) => c.h)),
      l: Math.min(...slice.map((c) => c.l)),
      c: slice[slice.length - 1].c,
      v: slice.reduce((s, c) => s + c.v, 0),
    });
  }
  return result;
}

// Determine trading session from Unix timestamp (IST = UTC+5:30)
function getSession(unixTs) {
  const date = new Date(unixTs * 1000);
  const istHour = (date.getUTCHours() + 5) % 24;
  const istMin =
    date.getUTCMinutes() + 30 >= 60 ? date.getUTCMinutes() - 30 : date.getUTCMinutes() + 30;
  const istTime = istHour * 60 + istMin;

  if (istTime >= 330 && istTime <= 480) return "asian"; // 05:30–08:00
  if (istTime >= 690 && istTime <= 840) return "london"; // 11:30–14:00
  if (istTime >= 1020 && istTime <= 1230) return "newyork"; // 17:00–20:30
  return "offhours";
}

function getDateStr(unixTs) {
  return new Date(unixTs * 1000).toISOString().slice(0, 10);
}

// ─── CSV LOADER ───────────────────────────────────────────────────────────────

async function loadCSV(filePath) {
  const candles = [];
  const rl = createInterface({ input: createReadStream(filePath) });
  let header = true;
  for await (const line of rl) {
    if (header) {
      header = false;
      continue;
    }
    const [t, o, h, l, c, v] = line.split(",");
    if (!t || !o) continue;
    candles.push({
      t: parseInt(t),
      o: parseFloat(o),
      h: parseFloat(h),
      l: parseFloat(l),
      c: parseFloat(c),
      v: parseInt(v) || 0,
    });
  }
  // Ensure oldest→newest order regardless of CSV direction
  candles.sort((a, b) => a.t - b.t);
  return candles;
}

// ─── BACKTESTER ───────────────────────────────────────────────────────────────

async function runBacktest(dataFile) {
  console.log(`\n📊 Loading ${dataFile}...`);
  const allCandles = await loadCSV(dataFile);
  console.log(`✅ Loaded ${allCandles.length} M15 bars`);
  console.log(
    `📅 Range: ${new Date(allCandles[0].t * 1000).toISOString().slice(0, 10)} → ${new Date(allCandles[allCandles.length - 1].t * 1000).toISOString().slice(0, 10)}\n`,
  );

  let balance = CONFIG.startingBalance;
  let peakBalance = CONFIG.startingBalance;
  let maxDrawdown = 0;
  let openTrade = null; // only 1 trade at a time (intraday)
  const trades = [];
  const dailyStats = {}; // date → { losses, tradeCount }

  // Slide window bar by bar starting after warmup
  for (let i = CONFIG.warmupBars; i < allCandles.length; i++) {
    const bar = allCandles[i];
    const dateStr = getDateStr(bar.t);

    if (!dailyStats[dateStr]) dailyStats[dateStr] = { losses: 0, trades: 0 };
    const today = dailyStats[dateStr];

    // ── Manage open trade ──────────────────────────────────────────────────
    if (openTrade) {
      const { type, entry, sl, tp, lot, breakevenMoved } = openTrade;

      // Check SL hit
      const slHit = type === "buy" ? bar.l <= sl : bar.h >= sl;
      // Check TP hit
      const tpHit = type === "buy" ? bar.h >= tp : bar.l <= tp;

      // Move SL to breakeven at 1:2 RR
      if (!breakevenMoved) {
        const bePips =
          type === "buy" ? (bar.h - entry) / CONFIG.pipSize : (entry - bar.l) / CONFIG.pipSize;
        if (bePips >= openTrade.slPips * CONFIG.breakevenAt) {
          openTrade.sl = entry;
          openTrade.breakevenMoved = true;
        }
      }

      // Session end — close if past NY close (20:30 IST)
      const date = new Date(bar.t * 1000);
      const istHour = (date.getUTCHours() + 5) % 24;
      const sessionEnd = istHour >= 21;

      if (tpHit || slHit || sessionEnd) {
        const closePrice = tpHit ? tp : slHit ? sl : bar.c;
        const pips =
          type === "buy"
            ? (closePrice - entry) / CONFIG.pipSize
            : (entry - closePrice) / CONFIG.pipSize;
        // XAUUSD: $1 per pip per 0.01 lot → lot * 100 * pips * pipSize
        const pnl = pips * lot * 100 * CONFIG.pipSize;
        const result = pnl > 0 ? "WIN" : pnl < 0 ? "LOSS" : "BE";

        balance += pnl;
        if (balance > peakBalance) peakBalance = balance;
        const drawdown = ((peakBalance - balance) / peakBalance) * 100;
        if (drawdown > maxDrawdown) maxDrawdown = drawdown;

        if (result === "LOSS") today.losses++;

        trades.push({
          id: trades.length + 1,
          date: dateStr,
          symbol: CONFIG.symbol,
          type,
          entry: entry.toFixed(5),
          sl: sl.toFixed(5),
          tp: tp.toFixed(5),
          lot,
          closePrice: closePrice.toFixed(5),
          pips: pips.toFixed(1),
          pnl: pnl.toFixed(2),
          result,
          balance: balance.toFixed(2),
          reason: tpHit ? "TP" : slHit ? "SL" : "SessionEnd",
        });

        openTrade = null;
      }

      continue; // don't look for new entries while in a trade
    }

    // ── Kill switch checks ─────────────────────────────────────────────────
    if (today.losses >= CONFIG.maxDailyLosses) continue;
    if (today.trades >= CONFIG.maxTradesPerDay) continue;

    // ── Session filter ─────────────────────────────────────────────────────
    const session = getSession(bar.t);
    if (session === "offhours") continue;

    // ── Build rolling windows ──────────────────────────────────────────────
    const m15Window = allCandles.slice(Math.max(0, i - 50), i + 1);
    const h1Window = aggregateCandles(
      allCandles.slice(Math.max(0, i - 80), i + 1),
      CONFIG.h1BarsNeeded,
    );
    const h4Window = aggregateCandles(
      allCandles.slice(Math.max(0, i - 320), i + 1),
      CONFIG.h4BarsNeeded,
    );

    if (h4Window.length < 10) continue;

    // ── SMC Analysis ──────────────────────────────────────────────────────
    const bias = determineBias(h4Window);
    if (bias === "unknown") continue;

    const fvgs = identifyFVGs(m15Window);
    const obs = identifyOrderBlocks(m15Window);
    const allPOIs = [...fvgs, ...obs];

    const currentPrice = bar.c;
    const nearPOIs = checkProximity(currentPrice, allPOIs, 15);
    if (nearPOIs.length === 0) continue;

    // ── M5 confirmation — use last 3 M15 bars as proxy ─────────────────────
    const lastBar = m15Window[m15Window.length - 1];
    const bullishCandle = lastBar.c > lastBar.o;
    const bearishCandle = lastBar.c < lastBar.o;

    const confirmation =
      bias === "bullish" && bullishCandle
        ? "bullish"
        : bias === "bearish" && bearishCandle
          ? "bearish"
          : null;

    if (!confirmation) continue;

    // ── Spread check ───────────────────────────────────────────────────────
    // Simulate 2 pip spread on XAUUSD
    const spread = 2;
    if (spread > CONFIG.maxSpreadPips) continue;

    // ── Find best POI for zone size calculation ────────────────────────────
    const poi = nearPOIs[0];
    const zoneSize = Math.abs(poi.top - poi.bottom) / CONFIG.pipSize;

    let slPips, lot, tpPips;
    if (zoneSize < CONFIG.smallZoneThreshold) {
      slPips = CONFIG.smallZoneSL;
      lot = CONFIG.smallZoneLot;
      tpPips = CONFIG.smallZoneTP;
    } else {
      slPips = CONFIG.largeZoneSL;
      lot = CONFIG.largeZoneLot;
      tpPips = CONFIG.largeZoneTP;
    }

    // ── Calculate entry, SL, TP ────────────────────────────────────────────
    let entry, sl, tp;
    if (confirmation === "bullish") {
      entry = bar.c;
      sl = entry - slPips * CONFIG.pipSize;
      tp = entry + tpPips * CONFIG.pipSize;
    } else {
      entry = bar.c;
      sl = entry + slPips * CONFIG.pipSize;
      tp = entry - tpPips * CONFIG.pipSize;
    }

    // ── Open simulated trade ───────────────────────────────────────────────
    openTrade = {
      type: confirmation === "bullish" ? "buy" : "sell",
      entry,
      sl,
      tp,
      lot,
      slPips,
      breakevenMoved: false,
      openBar: i,
    };
    today.trades++;
  }

  // Close any trade still open at end of data
  if (openTrade) {
    const lastBar = allCandles[allCandles.length - 1];
    const pips =
      openTrade.type === "buy"
        ? (lastBar.c - openTrade.entry) / CONFIG.pipSize
        : (openTrade.entry - lastBar.c) / CONFIG.pipSize;
    const pnl = pips * openTrade.lot * 100 * CONFIG.pipSize;
    balance += pnl;
    trades.push({
      id: trades.length + 1,
      date: getDateStr(lastBar.t),
      symbol: CONFIG.symbol,
      type: openTrade.type,
      entry: openTrade.entry.toFixed(5),
      sl: openTrade.sl.toFixed(5),
      tp: openTrade.tp.toFixed(5),
      lot: openTrade.lot,
      closePrice: lastBar.c.toFixed(5),
      pips: pips.toFixed(1),
      pnl: pnl.toFixed(2),
      result: pnl > 0 ? "WIN" : pnl < 0 ? "LOSS" : "BE",
      balance: balance.toFixed(2),
      reason: "DataEnd",
    });
  }

  return { trades, balance, maxDrawdown, peakBalance };
}

// ─── OUTPUT ───────────────────────────────────────────────────────────────────

function writeTradesToCSV(trades, outFile) {
  const headers = "ID,Date,Symbol,Type,Entry,SL,TP,Lot,ClosePrice,Pips,PnL,Result,Balance,Reason";
  const rows = trades.map(
    (t) =>
      `${t.id},${t.date},${t.symbol},${t.type},${t.entry},${t.sl},${t.tp},${t.lot},${t.closePrice},${t.pips},${t.pnl},${t.result},${t.balance},${t.reason}`,
  );
  fs.writeFileSync(outFile, [headers, ...rows].join("\n"), "utf8");
}

function printSummary(trades, finalBalance, maxDrawdown) {
  const wins = trades.filter((t) => t.result === "WIN").length;
  const losses = trades.filter((t) => t.result === "LOSS").length;
  const bes = trades.filter((t) => t.result === "BE").length;
  const total = trades.length;
  const winRate = total > 0 ? ((wins / total) * 100).toFixed(1) : 0;
  const totalPnL = (finalBalance - CONFIG.startingBalance).toFixed(2);
  const totalPnLPct = (
    ((finalBalance - CONFIG.startingBalance) / CONFIG.startingBalance) *
    100
  ).toFixed(2);

  const grossWin = trades
    .filter((t) => t.result === "WIN")
    .reduce((s, t) => s + parseFloat(t.pnl), 0);
  const grossLoss = Math.abs(
    trades.filter((t) => t.result === "LOSS").reduce((s, t) => s + parseFloat(t.pnl), 0),
  );
  const profitFactor = grossLoss > 0 ? (grossWin / grossLoss).toFixed(2) : "∞";

  const summary = {
    totalTrades: total,
    wins,
    losses,
    breakevens: bes,
    winRate: `${winRate}%`,
    startBalance: `$${CONFIG.startingBalance.toFixed(2)}`,
    finalBalance: `$${finalBalance.toFixed(2)}`,
    totalPnL: `$${totalPnL}`,
    totalPnLPct: `${totalPnLPct}%`,
    maxDrawdown: `${maxDrawdown.toFixed(2)}%`,
    profitFactor,
    grossWin: `$${grossWin.toFixed(2)}`,
    grossLoss: `$${grossLoss.toFixed(2)}`,
  };

  console.log("═══════════════════════════════════════════");
  console.log("          BACKTEST RESULTS SUMMARY          ");
  console.log("═══════════════════════════════════════════");
  console.log(`  Total Trades   : ${total}`);
  console.log(`  Wins           : ${wins}`);
  console.log(`  Losses         : ${losses}`);
  console.log(`  Breakevens     : ${bes}`);
  console.log(`  Win Rate       : ${winRate}%`);
  console.log(`  Profit Factor  : ${profitFactor}`);
  console.log("───────────────────────────────────────────");
  console.log(`  Start Balance  : $${CONFIG.startingBalance.toFixed(2)}`);
  console.log(`  Final Balance  : $${finalBalance.toFixed(2)}`);
  console.log(`  Total P&L      : $${totalPnL} (${totalPnLPct}%)`);
  console.log(`  Max Drawdown   : ${maxDrawdown.toFixed(2)}%`);
  console.log("═══════════════════════════════════════════\n");

  return summary;
}

// ─── MAIN ─────────────────────────────────────────────────────────────────────

async function main() {
  const args = process.argv.slice(2);
  const dataIdx = args.indexOf("--data");
  const dataFile = dataIdx >= 0 ? args[dataIdx + 1] : path.join(DATA_DIR, "XAUUSD_M15.csv");

  if (!fs.existsSync(dataFile)) {
    console.error(`❌ Data file not found: ${dataFile}`);
    console.error(`   Run the dump command first to generate it.`);
    process.exit(1);
  }

  const { trades, balance, maxDrawdown } = await runBacktest(dataFile);

  if (trades.length === 0) {
    console.log(
      "⚠️  No trades were generated. Check that the CSV has enough data and the SMC conditions were met.",
    );
    process.exit(0);
  }

  // Write outputs
  const tradesFile = path.join(DATA_DIR, "BACKTEST_TRADES.csv");
  const summaryFile = path.join(DATA_DIR, "BACKTEST_SUMMARY.json");

  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

  const summary = printSummary(trades, balance, maxDrawdown);
  writeTradesToCSV(trades, tradesFile);
  fs.writeFileSync(summaryFile, JSON.stringify(summary, null, 2), "utf8");

  console.log(`📁 Trades saved  : ${tradesFile}`);
  console.log(`📁 Summary saved : ${summaryFile}`);
}

main().catch((err) => {
  console.error("❌ Backtest failed:", err.message);
  process.exit(1);
});
