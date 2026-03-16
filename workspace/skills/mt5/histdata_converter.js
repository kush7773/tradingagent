/**
 * histdata_converter.js — Multi-source Historical Data Converter
 *
 * Converts XAUUSD historical CSV from various sources to our standard format.
 * Output: time(unix),open,high,low,close,volume
 *
 * Supported input formats:
 *   1. ForexTester export:     "YYYY.MM.DD HH:MM,O,H,L,C,V"
 *   2. ForexTester 2-col date: "YYYY.MM.DD,HH:MM,O,H,L,C,V"
 *   3. HistData ASCII:         "YYYYMMDD HHMMSS,O,H,L,C,V"
 *   4. MT5 dump (already ok):  "unix_ts,O,H,L,C,V"
 *   5. MetaTrader HST text:    "YYYY.MM.DD HH:MM:SS,O,H,L,C,V"
 *
 * Usage:
 *   node histdata_converter.js --in XAUUSD_M15_raw.csv [--out XAUUSD_M15.csv] [--indf M1|M5|M15]
 *   node histdata_converter.js --folder ./histdata_raw --out XAUUSD_M15.csv --indf M1
 *   node histdata_converter.js --folder ./histdata_raw --split-by-year --indf M1
 *
 * --split-by-year:
 *   Reads ALL files in the folder (any mix of years), groups candles by calendar year,
 *   and writes one output file per year:  XAUUSD_M15_2020.csv, XAUUSD_M15_2021.csv, ...
 *   Output files go to the same folder as --out, or DATA_DIR by default.
 */

import { execSync } from "child_process";
import fs from "fs";
import { createReadStream } from "fs";
import path from "path";
import { createInterface } from "readline";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, "../../data");

// ─── TIMESTAMP PARSING ────────────────────────────────────────────────────────

function parseTimestamp(raw) {
  raw = raw.trim();

  // Already Unix timestamp
  if (/^\d{10}$/.test(raw)) return parseInt(raw);

  // HistData: "20250103 080100"
  if (/^\d{8} \d{6}$/.test(raw)) {
    const iso = `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}T${raw.slice(9, 11)}:${raw.slice(11, 13)}:${raw.slice(13, 15)}Z`;
    return Math.floor(new Date(iso).getTime() / 1000);
  }

  // ForexTester: "2025.01.03 08:00" or "2025.01.03 08:00:00"
  const ftMatch = raw.match(/^(\d{4})\.(\d{2})\.(\d{2}) (\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (ftMatch) {
    const [, yr, mo, dy, hh, mm, ss = "00"] = ftMatch;
    return Math.floor(new Date(`${yr}-${mo}-${dy}T${hh}:${mm}:${ss}Z`).getTime() / 1000);
  }

  // ISO-like: "2025-01-03 08:00" or "2025-01-03T08:00:00"
  const isoMatch = raw.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2})?)$/);
  if (isoMatch) {
    return Math.floor(new Date(`${isoMatch[1]}T${isoMatch[2]}Z`).getTime() / 1000);
  }

  return null;
}

// ─── CANDLE PARSING ───────────────────────────────────────────────────────────

function parseLine(line) {
  const parts = line.trim().split(/[,;]/);
  if (parts.length < 5) return null;

  let t, o, h, l, c, v;

  // ForexTester sometimes splits date and time into two columns
  // Detect: if first col is "YYYY.MM.DD" and second is "HH:MM"
  if (/^\d{4}\.\d{2}\.\d{2}$/.test(parts[0]) && /^\d{2}:\d{2}/.test(parts[1])) {
    t = parseTimestamp(`${parts[0]} ${parts[1]}`);
    [, , o, h, l, c, v = 0] = parts;
  } else {
    t = parseTimestamp(parts[0]);
    [, o, h, l, c, v = 0] = parts;
  }

  if (!t || isNaN(parseFloat(o))) return null;

  return {
    t,
    o: parseFloat(o),
    h: parseFloat(h),
    l: parseFloat(l),
    c: parseFloat(c),
    v: parseInt(v) || 0,
  };
}

// ─── FILE READER ──────────────────────────────────────────────────────────────

async function readCandlesFromFile(filePath) {
  const candles = [];
  const rl = createInterface({ input: createReadStream(filePath) });
  let first = true;

  for await (const line of rl) {
    if (!line.trim()) continue;
    // Skip header (contains non-numeric first token that isn't a known date pattern)
    if (first) {
      first = false;
      const parts = line.split(/[,;]/);
      const t = parseTimestamp(parts[0]);
      if (!t) continue; // is a header line, skip
    }
    const candle = parseLine(line);
    if (candle) candles.push(candle);
  }

  return candles;
}

// ─── AGGREGATION ─────────────────────────────────────────────────────────────

function aggregateToM15(candles, srcMinutes) {
  if (srcMinutes === 15) return candles;
  const n = Math.round(15 / srcMinutes);
  const result = [];
  for (let i = 0; i + n <= candles.length; i += n) {
    const sl = candles.slice(i, i + n);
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

// ─── WRITE OUTPUT ─────────────────────────────────────────────────────────────

function writeOutput(candles, outFile) {
  const lines = ["time,open,high,low,close,volume"];
  for (const c of candles) {
    lines.push(
      `${c.t},${c.o.toFixed(5)},${c.h.toFixed(5)},${c.l.toFixed(5)},${c.c.toFixed(5)},${c.v}`,
    );
  }
  fs.writeFileSync(outFile, lines.join("\n"), "utf8");
}

// ─── MAIN ─────────────────────────────────────────────────────────────────────

function sortAndDedup(candles) {
  candles.sort((a, b) => a.t - b.t);
  const seen = new Set();
  return candles.filter((c) => {
    if (seen.has(c.t)) return false;
    seen.add(c.t);
    return true;
  });
}

async function main() {
  const args = process.argv.slice(2);
  const inIdx = args.indexOf("--in");
  const folderIdx = args.indexOf("--folder");
  const outIdx = args.indexOf("--out");
  const tfIdx = args.indexOf("--indf");
  const splitByYear = args.includes("--split-by-year");

  const outFile = outIdx >= 0 ? args[outIdx + 1] : path.join(DATA_DIR, "XAUUSD_M15.csv");
  const outDir = outIdx >= 0 ? path.dirname(args[outIdx + 1]) : DATA_DIR;
  const srcTF = tfIdx >= 0 ? parseInt(args[tfIdx + 1].replace(/\D/g, "")) : 15;

  let allCandles = [];

  if (folderIdx >= 0) {
    const folder = args[folderIdx + 1];
    if (!fs.existsSync(folder)) {
      console.error(`❌ Folder not found: ${folder}`);
      process.exit(1);
    }
    const files = fs
      .readdirSync(folder)
      .filter((f) => /\.(csv|asc|txt)$/i.test(f))
      .sort();
    console.log(`📂 Found ${files.length} files in ${folder}`);
    for (const f of files) {
      const fp = path.join(folder, f);
      const candles = await readCandlesFromFile(fp);
      process.stdout.write(`  ${f}: ${candles.length} bars\n`);
      allCandles = allCandles.concat(candles); // concat avoids spread stack overflow on large files
    }
  } else if (inIdx >= 0) {
    const inFile = args[inIdx + 1];
    if (!fs.existsSync(inFile)) {
      console.error(`❌ File not found: ${inFile}`);
      process.exit(1);
    }
    allCandles = await readCandlesFromFile(inFile);
    console.log(`📊 Loaded ${allCandles.length} raw bars from ${inFile}`);
  } else {
    console.error(
      "Usage: node histdata_converter.js --in <file> [--out <file>] [--indf M1|M5|M15]",
    );
    console.error("       node histdata_converter.js --folder <dir> [--out <file>] [--indf M1]");
    console.error("       node histdata_converter.js --folder <dir> --split-by-year [--indf M1]");
    process.exit(1);
  }

  // Sort + deduplicate all loaded candles
  allCandles = sortAndDedup(allCandles);
  console.log(`\n  Total after dedup: ${allCandles.length} M1 bars`);

  if (allCandles.length === 0) {
    console.error("❌ No candles parsed. Check format of input file.");
    process.exit(1);
  }

  if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });

  if (splitByYear) {
    // ── Split mode: group by calendar year, write one CSV per year ──────────
    const byYear = {};
    for (const c of allCandles) {
      const yr = new Date(c.t * 1000).getUTCFullYear();
      if (!byYear[yr]) byYear[yr] = [];
      byYear[yr].push(c);
    }

    const years = Object.keys(byYear).sort();
    console.log(`\n📅 Years found: ${years.join(", ")}\n`);

    for (const yr of years) {
      let yc = byYear[yr];
      if (srcTF !== 15) {
        yc = aggregateToM15(yc, srcTF);
      }
      const first = new Date(yc[0].t * 1000).toISOString().slice(0, 10);
      const last = new Date(yc[yc.length - 1].t * 1000).toISOString().slice(0, 10);
      const outPath = path.join(outDir, `XAUUSD_M15_${yr}.csv`);
      writeOutput(yc, outPath);
      console.log(`  ✅ ${yr}: ${yc.length} M15 bars  (${first} → ${last})  →  ${outPath}`);
    }

    console.log(`\n▶  Run multi-year backtest:`);
    console.log(`   node run_multiyear.js --years ${years.join(" ")}`);
  } else {
    // ── Single file mode ────────────────────────────────────────────────────
    if (srcTF !== 15) {
      console.log(`  Aggregating M${srcTF} → M15...`);
      allCandles = aggregateToM15(allCandles, srcTF);
      console.log(`  → ${allCandles.length} M15 bars`);
    }
    const first = new Date(allCandles[0].t * 1000).toISOString().slice(0, 10);
    const last = new Date(allCandles[allCandles.length - 1].t * 1000).toISOString().slice(0, 10);
    console.log(`\n✅ ${allCandles.length} M15 bars ready`);
    console.log(`📅 Range: ${first} → ${last}`);
    writeOutput(allCandles, outFile);
    console.log(`💾 Saved: ${outFile}`);
    console.log(`\n▶  Run backtest: node backtest_v2.js --data "${outFile}"`);
  }
}

main().catch((err) => {
  console.error("❌", err.message);
  process.exit(1);
});
