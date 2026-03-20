/**
 * smc_analyzer.js — OpenClaw SMC Market Analysis Engine
 *
 * Tiered analysis approach:
 * 1. Fetches H4 + H1 candles for macro bias
 * 2. Fetches M15 candles to identify structure (BOS/CHoCH) and active POIs
 * 3. If price is within proximity of a POI, fetches M5 for entry confirmation
 * 4. Outputs a structured JSON report the AI agent reads to make a decision
 *
 * Usage: node smc_analyzer.js --symbol XAUUSD [--proximity 30]
 */
import { exec } from "child_process";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLIENT = path.join(__dirname, "mt5_client.js");

// Pip definitions
const PIP_SIZE = { XAUUSD: 0.1, EURUSD: 0.0001 };
const MIN_FVG_PIPS = 3; // minimum FVG gap size in pips (matches backtest_v2)
const MIN_DISPLACEMENT_PIPS = 10; // OB impulse candle must be >= this many pips (matches backtest_v2)
const EMA_PERIOD = 20; // EMA period for bias determination (matches backtest_v2)

function runCmd(cmd) {
  return new Promise((resolve, reject) => {
    exec(cmd, (err, stdout) => {
      if (err) return reject(err);
      try {
        resolve(JSON.parse(stdout));
      } catch {
        resolve({ raw: stdout });
      }
    });
  });
}

async function getCandles(symbol, tf, count = 100) {
  return runCmd(
    `node "${CLIENT}" get_candles --symbol ${symbol} --timeframe ${tf} --count ${count}`,
  );
}

// Identify swing highs and lows using simple 2-candle rule (2CR)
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

// Identify Fair Value Gaps (3-candle imbalance) — with minimum size filter
function identifyFVGs(candles, symbol = "XAUUSD") {
  const fvgs = [];
  const pipSize = PIP_SIZE[symbol] || 0.0001;
  const minGap = MIN_FVG_PIPS * pipSize;
  for (let i = 1; i < candles.length - 1; i++) {
    const prev = candles[i - 1];
    const curr = candles[i];
    const next = candles[i + 1];

    if (next.l - prev.h >= minGap) {
      fvgs.push({ type: "bullish", top: next.l, bottom: prev.h, time: curr.t });
    }
    if (prev.l - next.h >= minGap) {
      fvgs.push({ type: "bearish", top: prev.l, bottom: next.h, time: curr.t });
    }
  }
  return fvgs.slice(-5);
}

// Identify unmitigated Order Blocks — with displacement filter matching backtest_v2
function identifyOrderBlocks(candles, symbol = "XAUUSD") {
  const obs = [];
  const pipSize = PIP_SIZE[symbol] || 0.0001;
  const minDisplacementUnits = MIN_DISPLACEMENT_PIPS * pipSize;
  for (let i = 2; i < candles.length - 1; i++) {
    const prev = candles[i - 1];
    const curr = candles[i];
    const bodySize = Math.abs(curr.c - curr.o);
    const prevBodySize = Math.abs(prev.c - prev.o);

    // Displacement check: impulse must be >= 10 pips AND >= 2x the OB body
    if (bodySize < minDisplacementUnits) continue;

    if (prev.c > prev.o && curr.c < curr.o && bodySize > prevBodySize * 2) {
      obs.push({ type: "bearish_ob", top: prev.h, bottom: prev.l, time: prev.t });
    }
    if (prev.c < prev.o && curr.c > curr.o && bodySize > prevBodySize * 2) {
      obs.push({ type: "bullish_ob", top: prev.h, bottom: prev.l, time: prev.t });
    }
  }
  return obs.slice(-5);
}

// Determine if price is near any POI
function checkProximity(currentPrice, pois, symbol, proximityPips) {
  const pipSize = PIP_SIZE[symbol] || 0.0001;
  const proximityUnits = proximityPips * pipSize;
  const nearPOIs = [];

  for (const poi of pois) {
    const mid = (poi.top + poi.bottom) / 2;
    if (Math.abs(currentPrice - mid) <= proximityUnits) {
      nearPOIs.push({ ...poi, distance_pips: Math.abs(currentPrice - mid) / pipSize });
    }
  }
  return nearPOIs;
}

// Determine HTF Bias using EMA-20 (matches backtest_v2 / live_trader logic)
function determineBias(candles) {
  const period = EMA_PERIOD;
  if (candles.length < period + 5) return "unknown";
  // Seed EMA with simple average of first `period` bars
  let ema = candles.slice(0, period).reduce((s, c) => s + c.c, 0) / period;
  const k = 2 / (period + 1);
  for (let i = period; i < candles.length; i++) {
    ema = candles[i].c * k + ema * (1 - k);
  }
  const last = candles[candles.length - 1].c;
  if (last > ema) return "bullish";
  if (last < ema) return "bearish";
  return "unknown";
}

async function analyze(symbol, proximityPips = 30) {
  const pipSize = PIP_SIZE[symbol] || 0.0001;

  console.error(`[SMC] Analyzing ${symbol}...`);

  // 1. Fetch candles sequentially (port 7777 can only be held by one at a time)
  // Keeping counts low (30/50) so JSON response stays under MQL5 socket buffer limits
  const h4Data = await getCandles(symbol, "H4", 30);
  const h1Data = await getCandles(symbol, "H1", 30);
  const m15Data = await getCandles(symbol, "M15", 50);

  const currentPrice = h4Data.bid;
  const h4Candles = h4Data.candles || [];
  const h1Candles = h1Data.candles || [];
  const m15Candles = m15Data.candles || [];

  // 2. Determine HTF bias
  const bias = determineBias(h4Candles);

  // 3. Identify M15 structure
  const m15Swings = identifySwings(m15Candles);
  const m15FVGs = identifyFVGs(m15Candles);
  const m15OBs = identifyOrderBlocks(m15Candles);

  // 4. Combine all POIs
  const allPOIs = [...m15FVGs, ...m15OBs];

  // 5. Check proximity
  const nearPOIs = checkProximity(currentPrice, allPOIs, symbol, proximityPips);

  // 6. If near a POI, get M5 data for entry confirmation
  let m5Data = null;
  let m5Candles = [];
  if (nearPOIs.length > 0) {
    console.error(
      `[SMC] Price near ${nearPOIs.length} POI(s). Fetching M5 for entry confirmation...`,
    );
    m5Data = await getCandles(symbol, "M5", 50);
    m5Candles = m5Data.candles || [];
  }

  const lastM5 = m5Candles.length > 0 ? m5Candles[m5Candles.length - 1] : null;
  const m5Confirmation = lastM5
    ? bias === "bullish" && lastM5.c > lastM5.o
      ? "bullish_candle"
      : bias === "bearish" && lastM5.c < lastM5.o
        ? "bearish_candle"
        : "no_confirmation"
    : "not_checked";

  return {
    symbol,
    current_price: currentPrice,
    htf_bias: bias,
    m15_swing_highs: m15Swings.swingHighs.slice(-3),
    m15_swing_lows: m15Swings.swingLows.slice(-3),
    active_fvgs: m15FVGs,
    active_obs: m15OBs,
    near_pois: nearPOIs,
    m5_entry_check: m5Confirmation,
    ready_to_trade:
      nearPOIs.length > 0 &&
      m5Confirmation !== "no_confirmation" &&
      m5Confirmation !== "not_checked",
  };
}

async function main() {
  const args = process.argv.slice(2);
  const symbolIdx = args.indexOf("--symbol");
  const proxIdx = args.indexOf("--proximity");
  const symbol = symbolIdx >= 0 ? args[symbolIdx + 1] : "XAUUSD";
  const proximity = proxIdx >= 0 ? parseInt(args[proxIdx + 1]) : 30;

  try {
    const report = await analyze(symbol, proximity);
    console.log(JSON.stringify(report, null, 2));
  } catch (err) {
    console.error(JSON.stringify({ error: err.message }));
    process.exit(1);
  }
}

main();
