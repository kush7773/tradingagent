/**
 * backtest_v3.js — Asian Range Breakout (ARB) Strategy
 *
 * Core idea:
 *   Gold (XAUUSD) consolidates during Asian session (00:00–07:00 UTC) and then
 *   makes a directional move during London or NY open. Trading the breakout of
 *   the Asian range gives a natural SL (opposite side of range) and rides the
 *   day's momentum, achieving higher win rates than pullback-based strategies.
 *
 * Rules:
 *   1. Build Asian range each day: high/low of M15 bars from 00:00–06:45 UTC
 *   2. Range validity: 10–80 pips (too narrow = no energy, too wide = high risk)
 *   3. Trend filter: H1 EMA 200 (only buy if price above EMA, only sell if below)
 *   4. Entry window: London 07:00–10:00 UTC  OR  NY 12:00–15:00 UTC
 *   5. BUY  when M15 bar CLOSES > asianHigh + 2pip  AND  bar is bullish  AND  trend bullish
 *      SELL when M15 bar CLOSES < asianLow  – 2pip  AND  bar is bearish  AND  trend bearish
 *   6. SL:  asianLow – 3pip  (buy)  |  asianHigh + 3pip  (sell)
 *   7. TP:  entry + 3× SL distance  (1:3 RR)
 *   8. Breakeven: move SL to entry when floating profit ≥ 2× SL distance
 *   9. Close at market if trade still open after 15:00 UTC (NY session end)
 *  10. Max 1 trade per day; 8% account drawdown kill switch
 *
 * Usage:
 *   node backtest_v3.js [--data path/to/XAUUSD_M15.csv]
 */

import fs from "fs";
import { createReadStream } from "fs";
import path from "path";
import { createInterface } from "readline";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, "../../data");

// ─── CONFIG ──────────────────────────────────────────────────────────────────
const CONFIG = {
  symbol: "XAUUSD",
  pipSize: 0.1, // 1 pip = $0.10 on XAUUSD
  startingBalance: 10000,
  riskPercent: 0.0075, // 0.75% per trade = $75
  maxAccountDrawdownPct: 8, // halt all trading if balance drops 8% below start
  breakoutConfirmPips: 10, // close must be $1 beyond Asian H/L (2 pips was $0.20 — too tight for gold)
  slBuffer: 20, // $2 buffer beyond opposite range boundary for SL
  minAsianRangePips: 50, // $5 minimum — gold's Asian range is almost always >$5
  maxAsianRangePips: 1000, // $100 maximum — exclude extreme news event days
  minSLPips: 50, // $5 minimum SL for lot sizing
  maxSLPips: 150, // $15 maximum SL — TP at 3× = $45 move, achievable in a session
  rrTarget: 3, // 1:3 RR take profit
  breakevenAt: 2, // move SL to entry when floating profit ≥ 2× SL
  warmupBars: 840, // need 200 H1 bars = 800 M15 bars for EMA 200
  ema200Period: 200, // H1 EMA period for trend filter
};

// ─── TIME HELPERS ─────────────────────────────────────────────────────────────

function getUTCMinutes(unixTs) {
  const d = new Date(unixTs * 1000);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
}

function getDateStr(unixTs) {
  return new Date(unixTs * 1000).toISOString().slice(0, 10);
}

// Asian session: 00:00–06:45 UTC (last M15 bar starts at 06:45)
function isAsianSession(unixTs) {
  const m = getUTCMinutes(unixTs);
  return m >= 0 && m < 420; // 00:00–07:00 UTC
}

// London: 07:00–10:00 UTC | NY: 12:00–15:00 UTC
function getSession(unixTs) {
  const m = getUTCMinutes(unixTs);
  if (m >= 420 && m < 600) return "london"; // 07:00–10:00 UTC
  if (m >= 720 && m < 900) return "newyork"; // 12:00–15:00 UTC
  return "offhours";
}

// ─── EMA ──────────────────────────────────────────────────────────────────────

function computeEMA(closes, period) {
  if (closes.length < period) return null;
  let ema = closes.slice(0, period).reduce((a, b) => a + b, 0) / period;
  const k = 2 / (period + 1);
  for (let i = period; i < closes.length; i++) {
    ema = closes[i] * k + ema * (1 - k);
  }
  return ema;
}

// Aggregate M15 → H1 (every 4 M15 bars)
function toH1(m15Win) {
  const result = [];
  for (let i = 0; i + 4 <= m15Win.length; i += 4) {
    const sl = m15Win.slice(i, i + 4);
    result.push({ c: sl[3].c });
  }
  return result;
}

// ─── CSV LOADER ───────────────────────────────────────────────────────────────

async function loadCSV(filePath) {
  const candles = [];
  const rl = createInterface({ input: createReadStream(filePath) });
  let first = true;
  for await (const line of rl) {
    if (first) {
      first = false;
      continue;
    } // skip header
    const p = line.trim().split(",");
    if (p.length < 5) continue;
    const t = parseInt(p[0]);
    const o = parseFloat(p[1]);
    const h = parseFloat(p[2]);
    const l = parseFloat(p[3]);
    const c = parseFloat(p[4]);
    if (!t || isNaN(o) || isNaN(h) || isNaN(l) || isNaN(c)) continue;
    candles.push({ t, o, h, l, c });
  }
  candles.sort((a, b) => a.t - b.t);
  return candles;
}

// ─── BACKTESTER ───────────────────────────────────────────────────────────────

async function runBacktest(dataFile) {
  console.log(`\n📊 Loading ${dataFile}...`);
  const all = await loadCSV(dataFile);
  console.log(`✅ ${all.length} M15 bars loaded`);
  console.log(`📅 Range: ${getDateStr(all[0].t)} → ${getDateStr(all[all.length - 1].t)}\n`);

  // Pre-compute Asian range for every date
  const asianRanges = {};
  for (const bar of all) {
    if (!isAsianSession(bar.t)) continue;
    const ds = getDateStr(bar.t);
    if (!asianRanges[ds]) asianRanges[ds] = { high: -Infinity, low: Infinity };
    asianRanges[ds].high = Math.max(asianRanges[ds].high, bar.h);
    asianRanges[ds].low = Math.min(asianRanges[ds].low, bar.l);
  }

  let balance = CONFIG.startingBalance;
  let peakBal = CONFIG.startingBalance;
  let maxDD = 0;
  let accountKilled = false;

  let openTrade = null;
  const trades = [];
  const daily = {}; // date → { traded }
  const sessionStats = {
    london: { wins: 0, losses: 0, bes: 0 },
    newyork: { wins: 0, losses: 0, bes: 0 },
  };

  for (let i = CONFIG.warmupBars; i < all.length; i++) {
    const bar = all[i];
    const ds = getDateStr(bar.t);
    const utcMin = getUTCMinutes(bar.t);

    if (!daily[ds]) daily[ds] = { traded: false };
    const today = daily[ds];

    // ─── STATE 1: manage open trade ───────────────────────────────────────
    if (openTrade) {
      const { type, entry, tp, lot, slPips } = openTrade;
      let sl = openTrade.sl;

      // Breakeven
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
      // Close at end of full trading day (21:00 UTC = 16:30 EST)
      // Gives London trades 14 hours and NY trades 9 hours to hit TP
      const pastClose = utcMin >= 1260;

      if (slHit || tpHit || pastClose) {
        const closeAt = tpHit ? tp : slHit ? sl : bar.c;
        const pips =
          type === "buy" ? (closeAt - entry) / CONFIG.pipSize : (entry - closeAt) / CONFIG.pipSize;
        const pnl = pips * lot * 100 * CONFIG.pipSize;
        const result = pnl > 0.01 ? "WIN" : pnl < -0.01 ? "LOSS" : "BE";

        balance += pnl;
        if (balance > peakBal) peakBal = balance;
        const dd = ((peakBal - balance) / peakBal) * 100;
        if (dd > maxDD) maxDD = dd;

        const acctDD = ((CONFIG.startingBalance - balance) / CONFIG.startingBalance) * 100;
        if (acctDD >= CONFIG.maxAccountDrawdownPct) accountKilled = true;

        const trSess = openTrade.session;
        if (sessionStats[trSess]) {
          if (result === "WIN") sessionStats[trSess].wins++;
          else if (result === "LOSS") sessionStats[trSess].losses++;
          else sessionStats[trSess].bes++;
        }

        trades.push({
          id: trades.length + 1,
          date: ds,
          session: trSess,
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
        });
        openTrade = null;
      }
      continue;
    }

    // ─── STATE 2: look for new setup ──────────────────────────────────────
    if (accountKilled) continue;
    if (today.traded) continue; // max 1 trade per day

    const session = getSession(bar.t);
    if (session === "offhours") continue;

    // Asian range check
    const ar = asianRanges[ds];
    if (!ar || ar.high === -Infinity || ar.low === Infinity) continue;
    const rangePips = (ar.high - ar.low) / CONFIG.pipSize;
    if (rangePips < CONFIG.minAsianRangePips || rangePips > CONFIG.maxAsianRangePips) continue;

    // H1 EMA 200 trend filter
    const m15Win = all.slice(Math.max(0, i - 840), i + 1);
    const h1Bars = toH1(m15Win);
    const h1Closes = h1Bars.map((b) => b.c);
    const ema200 = computeEMA(h1Closes, CONFIG.ema200Period);
    if (ema200 === null) continue;
    const h1Trend = h1Closes[h1Closes.length - 1] > ema200 ? "bullish" : "bearish";

    const confirmUnits = CONFIG.breakoutConfirmPips * CONFIG.pipSize;

    // ── BUY setup ──────────────────────────────────────────────────────────
    // Direction: Asian range breakout to upside.
    // SL/TP: Fixed distance (capped at maxSLPips=$15) so 1:3 TP is achievable in a session.
    if (
      h1Trend === "bullish" &&
      bar.c > ar.high + confirmUnits && // closed above Asian high
      bar.c > bar.o // bullish close (not a wick)
    ) {
      const entry = bar.c;
      const rawSLPips = (entry - ar.low) / CONFIG.pipSize + CONFIG.slBuffer;
      const slPips = Math.min(CONFIG.maxSLPips, Math.max(CONFIG.minSLPips, rawSLPips));
      const sl = entry - slPips * CONFIG.pipSize;
      const tp = entry + slPips * CONFIG.rrTarget * CONFIG.pipSize; // true 1:3 on actual SL used
      const riskAmount = CONFIG.startingBalance * CONFIG.riskPercent;
      const lot = Math.max(
        0.01,
        Math.round((riskAmount / (slPips * 100 * CONFIG.pipSize)) * 100) / 100,
      );

      openTrade = { type: "buy", entry, sl, tp, lot, slPips, session, beActive: false };
      today.traded = true;
    }

    // ── SELL setup ─────────────────────────────────────────────────────────
    else if (
      h1Trend === "bearish" &&
      bar.c < ar.low - confirmUnits && // closed below Asian low
      bar.c < bar.o // bearish close (not a wick)
    ) {
      const entry = bar.c;
      const rawSLPips = (ar.high - entry) / CONFIG.pipSize + CONFIG.slBuffer;
      const slPips = Math.min(CONFIG.maxSLPips, Math.max(CONFIG.minSLPips, rawSLPips));
      const sl = entry + slPips * CONFIG.pipSize;
      const tp = entry - slPips * CONFIG.rrTarget * CONFIG.pipSize;
      const riskAmount = CONFIG.startingBalance * CONFIG.riskPercent;
      const lot = Math.max(
        0.01,
        Math.round((riskAmount / (slPips * 100 * CONFIG.pipSize)) * 100) / 100,
      );

      openTrade = { type: "sell", entry, sl, tp, lot, slPips, session, beActive: false };
      today.traded = true;
    }
  }

  return { trades, balance, maxDD, sessionStats, accountKilled };
}

// ─── OUTPUT ───────────────────────────────────────────────────────────────────

function printSummary(trades, finalBal, maxDD, sessionStats, accountKilled) {
  const wins = trades.filter((t) => t.result === "WIN").length;
  const losses = trades.filter((t) => t.result === "LOSS").length;
  const bes = trades.filter((t) => t.result === "BE").length;
  const total = trades.length;
  const wr = total ? ((wins / total) * 100).toFixed(1) : "0.0";
  const pnl = (finalBal - CONFIG.startingBalance).toFixed(2);
  const pnlPct = (((finalBal - CONFIG.startingBalance) / CONFIG.startingBalance) * 100).toFixed(2);

  const grossWin = trades
    .filter((t) => t.result === "WIN")
    .reduce((s, t) => s + parseFloat(t.pnl), 0);
  const grossLoss = Math.abs(
    trades.filter((t) => t.result === "LOSS").reduce((s, t) => s + parseFloat(t.pnl), 0),
  );
  const pf = grossLoss > 0 ? (grossWin / grossLoss).toFixed(2) : "∞";
  const avgWin = wins > 0 ? (grossWin / wins).toFixed(2) : "0";
  const avgLoss = losses > 0 ? (grossLoss / losses).toFixed(2) : "0";

  const londonTotal =
    sessionStats.london.wins + sessionStats.london.losses + sessionStats.london.bes;
  const nyTotal =
    sessionStats.newyork.wins + sessionStats.newyork.losses + sessionStats.newyork.bes;
  const londonWR =
    londonTotal > 0 ? ((sessionStats.london.wins / londonTotal) * 100).toFixed(1) : "0.0";
  const nyWR = nyTotal > 0 ? ((sessionStats.newyork.wins / nyTotal) * 100).toFixed(1) : "0.0";

  console.log("═══════════════════════════════════════════");
  console.log("   ASIAN RANGE BREAKOUT — RESULTS SUMMARY  ");
  console.log("═══════════════════════════════════════════");
  console.log(`  Total Trades   : ${total}`);
  console.log(`  Wins           : ${wins}`);
  console.log(`  Losses         : ${losses}`);
  console.log(`  Breakevens     : ${bes}`);
  console.log(`  Win Rate       : ${wr}%`);
  console.log(`  Profit Factor  : ${pf}`);
  console.log(`  Avg Win        : $${avgWin}`);
  console.log(`  Avg Loss       : $${avgLoss}`);
  console.log("───────────────────────────────────────────");
  console.log(`  Start Balance  : $${CONFIG.startingBalance.toFixed(2)}`);
  console.log(`  Final Balance  : $${finalBal.toFixed(2)}`);
  console.log(`  Total P&L      : $${pnl} (${pnlPct}%)`);
  console.log(`  Max Drawdown   : ${maxDD.toFixed(2)}%`);
  if (accountKilled)
    console.log(
      `  ⚠️  Account DD kill switch triggered (>${CONFIG.maxAccountDrawdownPct}% from start)`,
    );
  console.log("───────────────────────────────────────────");
  console.log(
    `  London KZ      : ${londonTotal} trades | WR ${londonWR}% | W:${sessionStats.london.wins} L:${sessionStats.london.losses} BE:${sessionStats.london.bes}`,
  );
  console.log(
    `  New York KZ    : ${nyTotal} trades | WR ${nyWR}% | W:${sessionStats.newyork.wins} L:${sessionStats.newyork.losses} BE:${sessionStats.newyork.bes}`,
  );
  console.log("═══════════════════════════════════════════\n");

  return {
    strategy: "Asian Range Breakout",
    totalTrades: total,
    wins,
    losses,
    breakevens: bes,
    winRate: `${wr}%`,
    profitFactor: pf,
    avgWin: `$${avgWin}`,
    avgLoss: `$${avgLoss}`,
    startBalance: `$${CONFIG.startingBalance}`,
    finalBalance: `$${finalBal.toFixed(2)}`,
    totalPnL: `$${pnl}`,
    totalPnLPct: `${pnlPct}%`,
    maxDrawdown: `${maxDD.toFixed(2)}%`,
    london: { trades: londonTotal, winRate: `${londonWR}%`, ...sessionStats.london },
    newyork: { trades: nyTotal, winRate: `${nyWR}%`, ...sessionStats.newyork },
  };
}

function writeTrades(trades, outFile) {
  const hdr = "ID,Date,Session,Type,Entry,SL,TP,Lot,ClosePrice,Pips,PnL,Result,Balance,Reason";
  const rows = trades.map(
    (t) =>
      `${t.id},${t.date},${t.session},${t.type},${t.entry},${t.sl},${t.tp},${t.lot},` +
      `${t.closePrice},${t.pips},${t.pnl},${t.result},${t.balance},${t.reason}`,
  );
  fs.writeFileSync(outFile, [hdr, ...rows].join("\n"), "utf8");
}

// ─── MAIN ─────────────────────────────────────────────────────────────────────

async function main() {
  const args = process.argv.slice(2);
  const dataIdx = args.indexOf("--data");
  const dataFile = dataIdx >= 0 ? args[dataIdx + 1] : path.join(DATA_DIR, "XAUUSD_M15.csv");

  if (!fs.existsSync(dataFile)) {
    console.error(`❌ Data file not found: ${dataFile}`);
    process.exit(1);
  }

  const { trades, balance, maxDD, sessionStats, accountKilled } = await runBacktest(dataFile);

  if (trades.length === 0) {
    console.log(
      "⚠️  No trades generated. Check that data covers full years with Asian session bars.",
    );
    process.exit(0);
  }

  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

  const tradesFile = path.join(DATA_DIR, "ARB_TRADES.csv");
  const summaryFile = path.join(DATA_DIR, "ARB_SUMMARY.json");

  const summary = printSummary(trades, balance, maxDD, sessionStats, accountKilled);
  writeTrades(trades, tradesFile);
  fs.writeFileSync(summaryFile, JSON.stringify(summary, null, 2), "utf8");

  console.log(`📁 Trades  : ${tradesFile}`);
  console.log(`📁 Summary : ${summaryFile}`);
}

main().catch((err) => {
  console.error("❌", err.message);
  process.exit(1);
});
