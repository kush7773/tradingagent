/**
 * run_multiyear_NO_M15_NO_REJECTION_DYNAMIC_SL_STOP_AFTER_2_DAILY_SL.js — Multi-Year Backtest Runner
 * VARIANT: Uses backtest_v2_NO_M15_NO_REJECTION_DYNAMIC_SL_STOP_AFTER_2_DAILY_SL.js
 *          (M15 EMA + rejection removed + dynamic max SL + stop after 2 SL hits per day)
 *
 * Runs backtest_v2 engine on each year's CSV and produces:
 *   1. Console summary table (year-by-year comparison)
 *   2. BACKTEST_MULTIYEAR_SUMMARY.json  — machine-readable
 *   3. BACKTEST_MULTIYEAR_EXCEL.csv     — open in Excel
 *
 * Usage:
 *   node run_multiyear.js
 *   node run_multiyear.js --years 2020 2021 2022 2023 2024 2025
 *   node run_multiyear.js --datadir "C:\my\data" --years 2022 2023
 *
 * Data files expected:  <datadir>/XAUUSD_M15_<YEAR>.csv
 * Default datadir:      workspace/data/
 *
 * How to get data for each year (HistData.com):
 *   1. Go to https://www.histdata.com/download-free-forex-historical-data/?/ascii/1-minute-bar-quotes/XAUUSD
 *   2. Select the year, download all 12 monthly ZIPs
 *   3. Unzip all ZIPs into one folder per year, e.g.  data/raw/2023/
 *   4. Convert each year:
 *        node histdata_converter.js --folder data/raw/2023 --out data/XAUUSD_M15_2023.csv --indf M1
 *   5. Repeat for each year, then run this script.
 */

import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import {
  runBacktest,
  writeExcelCSV,
  CONFIG,
} from "./backtest_v2_NO_M15_NO_REJECTION_DYNAMIC_SL_STOP_AFTER_2_DAILY_SL_LOWER_RR_MIN_BE1_5_MIN_FVG5.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, "../../data");

// live_config.json is for live bot only — backtest uses pure CONFIG defaults
// (minFVGPips:3, minDisplacementPips:10, minSLPips:10 give cleaner historical results)

// ─── ARGS ────────────────────────────────────────────────────────────────────

const args = process.argv.slice(2);

const datadirIdx = args.indexOf("--datadir");
const dataDir = datadirIdx >= 0 ? args[datadirIdx + 1] : DATA_DIR;

const yearsIdx = args.indexOf("--years");
const years =
  yearsIdx >= 0
    ? args
        .slice(yearsIdx + 1)
        .filter((a) => /^\d{4}$/.test(a))
        .map(Number)
    : [2020, 2021, 2022, 2023, 2024, 2025];

// ─── HELPERS ─────────────────────────────────────────────────────────────────

function pad(str, len, right = false) {
  const s = String(str);
  return right ? s.padEnd(len) : s.padStart(len);
}

function sign(n) {
  return n >= 0 ? "+" : "";
}

// ─── MAIN ─────────────────────────────────────────────────────────────────────

async function main() {
  console.log("═══════════════════════════════════════════════════════════════════");
  console.log(
    "     MULTI-YEAR BACKTEST — NO_M15_NO_REJECTION_DYNAMIC_SL_STOP_AFTER_2_DAILY_SL      ",
  );
  console.log("═══════════════════════════════════════════════════════════════════");

  const results = [];
  const allTrades = []; // collects every trade across all years for per-trade Excel
  let globalTradeId = 1; // continuous trade numbering across years

  for (const year of years) {
    const csvFile = path.join(dataDir, `XAUUSD_M15_${year}.csv`);
    if (!fs.existsSync(csvFile)) {
      console.log(`\n⚠️  ${year}: data file not found — ${csvFile}`);
      console.log(
        `   Run: node histdata_converter.js --folder data/raw/${year} --out data/XAUUSD_M15_${year}.csv --indf M1`,
      );
      results.push({ year, missing: true });
      continue;
    }

    process.stdout.write(`\n📊 ${year}: loading...`);
    const { trades, balance, maxDD, sessionStats, accountKilled, killSwitchDate, monthlyKills } =
      await runBacktest(csvFile, 15);

    // Each year resets to $10,000 — balance column shows per-year balance.
    // Global trade ID is sequential across all years for easy filtering.
    for (const t of trades) {
      allTrades.push({ ...t, id: globalTradeId++ });
    }

    const startBal = CONFIG.startingBalance;
    const wins = trades.filter((t) => t.result === "WIN").length;
    const losses = trades.filter((t) => t.result === "LOSS").length;
    const bes = trades.filter((t) => t.result === "BE").length;
    const total = trades.length;
    const wr = total ? ((wins / total) * 100).toFixed(1) : "0.0";
    const pnl = balance - startBal;
    const pnlPct = ((pnl / startBal) * 100).toFixed(2);

    const grossWin = trades
      .filter((t) => t.result === "WIN")
      .reduce((s, t) => s + parseFloat(t.pnl), 0);
    const grossLoss = Math.abs(
      trades.filter((t) => t.result === "LOSS").reduce((s, t) => s + parseFloat(t.pnl), 0),
    );
    const pf = grossLoss > 0 ? (grossWin / grossLoss).toFixed(2) : "∞";

    const buys = trades.filter((t) => t.type === "buy").length;
    const sells = trades.filter((t) => t.type === "sell").length;
    const buyWins = trades.filter((t) => t.type === "buy" && t.result === "WIN").length;
    const sellWins = trades.filter((t) => t.type === "sell" && t.result === "WIN").length;

    // Month-by-month breakdown
    const monthly = {};
    for (const t of trades) {
      const mo = t.date.slice(0, 7);
      if (!monthly[mo]) monthly[mo] = { wins: 0, losses: 0, bes: 0, pnl: 0, trades: 0 };
      monthly[mo].trades++;
      monthly[mo].pnl += parseFloat(t.pnl);
      if (t.result === "WIN") monthly[mo].wins++;
      else if (t.result === "LOSS") monthly[mo].losses++;
      else monthly[mo].bes++;
    }
    const monthlyStops = monthlyKills ? [...monthlyKills] : [];

    // Best / worst month
    let bestMo = null,
      worstMo = null;
    for (const [mo, m] of Object.entries(monthly)) {
      if (!bestMo || m.pnl > monthly[bestMo].pnl) bestMo = mo;
      if (!worstMo || m.pnl < monthly[worstMo].pnl) worstMo = mo;
    }

    process.stdout.write(` done — ${total} trades\n`);

    results.push({
      year,
      total,
      wins,
      losses,
      bes,
      wr,
      pnl: pnl.toFixed(2),
      pnlPct,
      maxDD: maxDD.toFixed(2),
      pf,
      buys,
      sells,
      buyWins,
      sellWins,
      accountKilled,
      killSwitchDate: killSwitchDate || null,
      monthlyStops,
      monthly,
      bestMonth: bestMo ? { month: bestMo, pnl: monthly[bestMo].pnl.toFixed(2) } : null,
      worstMonth: worstMo ? { month: worstMo, pnl: monthly[worstMo].pnl.toFixed(2) } : null,
    });
  }

  // ─── PRINT YEAR-BY-YEAR TABLE ──────────────────────────────────────────────

  const divider = "─".repeat(95);
  console.log("\n" + divider);
  console.log(
    pad("Year", 6) +
      pad("Trades", 8) +
      pad("WR%", 7) +
      pad("P&L%", 9) +
      pad("P&L $", 10) +
      pad("MaxDD%", 8) +
      pad("PF", 6) +
      pad("B/S", 8) +
      pad("Best Mo", 12) +
      pad("Worst Mo", 12) +
      pad("Status", 15),
  );
  console.log(divider);

  let totalPnL = 0;
  let totalTrades = 0;

  for (const r of results) {
    if (r.missing) {
      console.log(pad(r.year, 6) + "  ── data file missing ──");
      continue;
    }
    const status = r.accountKilled
      ? `KILLED ${r.killSwitchDate}`
      : r.monthlyStops.length > 0
        ? `${r.monthlyStops.length} mo stop(s)`
        : "Full year ✓";
    const bs = `${r.buys}B/${r.sells}S`;
    totalPnL += parseFloat(r.pnl);
    totalTrades += r.total;
    console.log(
      pad(r.year, 6) +
        pad(r.total, 8) +
        pad(r.wr + "%", 7) +
        pad(sign(parseFloat(r.pnlPct)) + r.pnlPct + "%", 9) +
        pad(sign(parseFloat(r.pnl)) + "$" + r.pnl, 10) +
        pad(r.maxDD + "%", 8) +
        pad(r.pf, 6) +
        pad(bs, 8) +
        pad(r.bestMonth ? r.bestMonth.month : "--", 12) +
        pad(r.worstMonth ? r.worstMonth.month : "--", 12) +
        pad(status, 15),
    );
  }

  console.log(divider);
  const available = results.filter((r) => !r.missing);
  if (available.length > 0) {
    const allWins = available.reduce((s, r) => s + r.wins, 0);
    const allTotal = available.reduce((s, r) => s + r.total, 0);
    const avgWR = allTotal ? ((allWins / allTotal) * 100).toFixed(1) : "0.0";
    const totalPnLPct = ((totalPnL / CONFIG.startingBalance) * 100).toFixed(2);
    console.log(
      pad("TOTAL", 6) +
        pad(totalTrades, 8) +
        pad(avgWR + "%", 7) +
        pad(sign(parseFloat(totalPnLPct)) + totalPnLPct + "%", 9) +
        pad(sign(totalPnL) + "$" + totalPnL.toFixed(2), 10),
    );
  }
  console.log(divider);

  // ─── DETAILED MONTHLY BREAKDOWN ───────────────────────────────────────────

  console.log("\n  MONTHLY DETAIL (all years)\n");
  for (const r of results.filter((r) => !r.missing)) {
    console.log(
      `  ── ${r.year} ── (${r.total} trades | ${r.wr}% WR | ${sign(parseFloat(r.pnlPct))}${r.pnlPct}% P&L)`,
    );
    let runBal = CONFIG.startingBalance;
    for (const mo of Object.keys(r.monthly).sort()) {
      const m = r.monthly[mo];
      const mwr = m.trades > 0 ? ((m.wins / m.trades) * 100).toFixed(0) : "0";
      runBal += m.pnl;
      const flags = [];
      if (r.monthlyStops.includes(mo)) flags.push("← MONTHLY STOP");
      if (r.accountKilled && r.killSwitchDate && r.killSwitchDate.startsWith(mo))
        flags.push("← ACCOUNT KILL");
      console.log(
        `    ${mo}  ` +
          pad(m.trades, 4) +
          " trades  " +
          pad(mwr + "%", 5) +
          " WR  " +
          pad((m.pnl >= 0 ? "+" : "") + "$" + m.pnl.toFixed(0), 9) +
          "  bal $" +
          runBal.toFixed(0) +
          (flags.length ? "  " + flags.join(" ") : ""),
      );
    }
    console.log();
  }

  // ─── WRITE OUTPUTS ────────────────────────────────────────────────────────

  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

  // JSON summary
  const jsonOut = path.join(
    DATA_DIR,
    "BACKTEST_MULTIYEAR_SUMMARY_NO_M15_NO_REJECTION_DYNAMIC_SL_STOP_AFTER_2_DAILY_SL_LOWER_RR_MIN_BE1_5_MIN_FVG5.json",
  );
  fs.writeFileSync(jsonOut, JSON.stringify(results, null, 2), "utf8");

  // Excel CSV — one row per year
  const excelHeaders = [
    "Year",
    "Trades",
    "Wins",
    "Losses",
    "Breakevens",
    "Win Rate",
    "P&L ($)",
    "P&L (%)",
    "Max DD%",
    "Profit Factor",
    "Buys",
    "Sells",
    "Buy WR%",
    "Sell WR%",
    "Best Month",
    "Best Month P&L",
    "Worst Month",
    "Worst Month P&L",
    "Monthly Stops",
    "Account Killed",
    "Kill Switch Date",
  ];
  const excelRows = results
    .filter((r) => !r.missing)
    .map((r) => {
      const buyWR = r.buys > 0 ? ((r.buyWins / r.buys) * 100).toFixed(1) : "0.0";
      const sellWR = r.sells > 0 ? ((r.sellWins / r.sells) * 100).toFixed(1) : "0.0";
      return [
        r.year,
        r.total,
        r.wins,
        r.losses,
        r.bes,
        r.wr + "%",
        r.pnl,
        r.pnlPct + "%",
        r.maxDD + "%",
        r.pf,
        r.buys,
        r.sells,
        buyWR + "%",
        sellWR + "%",
        r.bestMonth ? r.bestMonth.month : "",
        r.bestMonth ? r.bestMonth.pnl : "",
        r.worstMonth ? r.worstMonth.month : "",
        r.worstMonth ? r.worstMonth.pnl : "",
        r.monthlyStops.join(";"),
        r.accountKilled ? "YES" : "NO",
        r.killSwitchDate || "",
      ].join(",");
    });
  const excelOut = path.join(
    DATA_DIR,
    "BACKTEST_MULTIYEAR_EXCEL_NO_M15_NO_REJECTION_DYNAMIC_SL_STOP_AFTER_2_DAILY_SL_LOWER_RR_MIN_BE1_5_MIN_FVG5.csv",
  );
  fs.writeFileSync(excelOut, [excelHeaders.join(","), ...excelRows].join("\n"), "utf8");

  // Per-trade Excel — all trades across all years, 19 columns
  const allTradesOut = path.join(
    DATA_DIR,
    "BACKTEST_ALL_TRADES_NO_M15_NO_REJECTION_DYNAMIC_SL_STOP_AFTER_2_DAILY_SL_LOWER_RR_MIN_BE1_5_MIN_FVG5.csv",
  );
  writeExcelCSV(allTrades, allTradesOut);

  console.log("═══════════════════════════════════════════════════════════════════");
  console.log(`📁 Summary JSON : ${jsonOut}`);
  console.log(`📊 Year Summary : ${excelOut}  ← open in Excel`);
  console.log(`📋 All Trades   : ${allTradesOut}  ← every trade, 19 columns`);
  console.log("═══════════════════════════════════════════════════════════════════\n");
}

main().catch((err) => {
  console.error("❌ Multi-year run failed:", err.message);
  process.exit(1);
});
