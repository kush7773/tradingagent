/**
 * trade_analyzer.js — Weekly Strategy Analyzer with Claude Brain
 *
 * Reads live trade history, computes statistical insights, sends them to
 * Claude (Anthropic API), and forwards Claude's suggestions to Telegram
 * for your YES/NO approval before anything changes.
 *
 * Run weekly via Task Scheduler:
 *   node trade_analyzer.js
 *
 * Requirements:
 *   npm install @anthropic-ai/sdk   (run once in C:\openclaw)
 *
 * Files read:
 *   workspace/data/live_trades.json   — trade log written by live_trader.js
 *   workspace/data/live_state.json    — current risk state
 *   workspace/data/live_config.json   — current active CONFIG overrides
 *
 * Files written:
 *   workspace/data/pending_change.json — pending suggestion waiting for approval
 */

import fs from "fs";
import https from "https";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, "../../data");

const TRADES_FILE = path.join(DATA_DIR, "live_trades.json");
const STATE_FILE = path.join(DATA_DIR, "live_state.json");
const CONFIG_FILE = path.join(DATA_DIR, "live_config.json");
const PENDING_FILE = path.join(DATA_DIR, "pending_change.json");
const SECRETS_FILE = path.join(DATA_DIR, "secrets.json");

// Load secrets from secrets.json (drag-and-drop friendly — no env var setup needed)
function loadSecrets() {
  try {
    return JSON.parse(fs.readFileSync(SECRETS_FILE, "utf8"));
  } catch {
    return {};
  }
}
const secrets = loadSecrets();

const BOT_TOKEN =
  process.env.TELEGRAM_BOT_TOKEN || "8061191257:AAE32UIlpj_R76WjvQVpIZgPzTDN1NiNCZI";
const CHAT_ID = process.env.TELEGRAM_CHAT_ID || "1098155402";
const API_KEY = process.env.ANTHROPIC_API_KEY || secrets.ANTHROPIC_API_KEY || "";

// ─── HELPERS ──────────────────────────────────────────────────────────────────

function loadJSON(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function sendTelegram(text) {
  return new Promise((resolve) => {
    const body = JSON.stringify({ chat_id: CHAT_ID, text, parse_mode: "Markdown" });
    const req = https.request(
      {
        hostname: "api.telegram.org",
        path: `/bot${BOT_TOKEN}/sendMessage`,
        method: "POST",
        headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
      },
      (res) => {
        let d = "";
        res.on("data", (c) => (d += c));
        res.on("end", () => resolve(JSON.parse(d)));
      },
    );
    req.on("error", () => resolve({ ok: false }));
    req.write(body);
    req.end();
  });
}

function callClaude(prompt) {
  return new Promise((resolve, reject) => {
    if (!API_KEY) {
      reject(new Error("ANTHROPIC_API_KEY not set — add it to workspace/data/secrets.json"));
      return;
    }
    const body = JSON.stringify({
      model: "claude-sonnet-4-6",
      max_tokens: 1024,
      messages: [{ role: "user", content: prompt }],
    });
    const req = https.request(
      {
        hostname: "api.anthropic.com",
        path: "/v1/messages",
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": API_KEY,
          "anthropic-version": "2023-06-01",
          "Content-Length": Buffer.byteLength(body),
        },
      },
      (res) => {
        let d = "";
        res.on("data", (c) => (d += c));
        res.on("end", () => {
          try {
            const r = JSON.parse(d);
            resolve(r.content?.[0]?.text || "No response from Claude");
          } catch {
            reject(new Error("Bad Claude response"));
          }
        });
      },
    );
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

// ─── STATISTICS ───────────────────────────────────────────────────────────────

function computeStats(trades) {
  if (!trades || trades.length === 0) return null;

  const total = trades.length;
  const wins = trades.filter((t) => t.result === "WIN").length;
  const losses = trades.filter((t) => t.result === "LOSS").length;
  const bes = trades.filter((t) => t.result === "BE").length;
  const wr = ((wins / total) * 100).toFixed(1);
  const totalPnL = trades.reduce((s, t) => s + parseFloat(t.pnl || 0), 0);

  // By zone type
  const byZone = {};
  for (const t of trades) {
    const z = t.zoneType || "unknown";
    if (!byZone[z]) byZone[z] = { wins: 0, losses: 0, bes: 0, total: 0, pnl: 0 };
    byZone[z].total++;
    byZone[z].pnl += parseFloat(t.pnl || 0);
    if (t.result === "WIN") byZone[z].wins++;
    if (t.result === "LOSS") byZone[z].losses++;
    if (t.result === "BE") byZone[z].bes++;
  }

  // By session
  const bySession = {};
  for (const t of trades) {
    const s = t.session || "unknown";
    if (!bySession[s]) bySession[s] = { wins: 0, losses: 0, total: 0, pnl: 0 };
    bySession[s].total++;
    bySession[s].pnl += parseFloat(t.pnl || 0);
    if (t.result === "WIN") bySession[s].wins++;
    if (t.result === "LOSS") bySession[s].losses++;
  }

  // By direction (buy/sell)
  const buys = trades.filter((t) => t.type === "buy");
  const sells = trades.filter((t) => t.type === "sell");
  const buyWR = buys.length
    ? ((buys.filter((t) => t.result === "WIN").length / buys.length) * 100).toFixed(1)
    : "0";
  const sellWR = sells.length
    ? ((sells.filter((t) => t.result === "WIN").length / sells.length) * 100).toFixed(1)
    : "0";

  // Consecutive loss streaks
  let maxStreak = 0,
    curStreak = 0;
  for (const t of trades) {
    if (t.result === "LOSS") {
      curStreak++;
      maxStreak = Math.max(maxStreak, curStreak);
    } else curStreak = 0;
  }

  // Recent 20 trades trend
  const recent = trades.slice(-20);
  const recentWR = recent.length
    ? ((recent.filter((t) => t.result === "WIN").length / recent.length) * 100).toFixed(1)
    : "0";

  // BE analysis — trades that went to breakeven (protected) but could have won
  const beCount = bes;
  const beAfterWinCount = trades.filter((t) => t.result === "BE" && t.beTriggered === "YES").length;

  return {
    total,
    wins,
    losses,
    bes,
    wr,
    totalPnL: totalPnL.toFixed(2),
    buyWR,
    sellWR,
    maxConsecLosses: maxStreak,
    recentWR,
    beCount,
    beAfterWinCount,
    byZone,
    bySession,
  };
}

function formatStatsForClaude(stats, state, currentConfig) {
  const zoneLines = Object.entries(stats.byZone)
    .map(([z, d]) => {
      const zwr = d.total ? ((d.wins / d.total) * 100).toFixed(0) : "0";
      return `  ${z}: ${d.total} trades, ${zwr}% WR, P&L $${d.pnl.toFixed(0)}`;
    })
    .join("\n");

  const sessionLines = Object.entries(stats.bySession)
    .map(([s, d]) => {
      const swr = d.total ? ((d.wins / d.total) * 100).toFixed(0) : "0";
      return `  ${s}: ${d.total} trades, ${swr}% WR, P&L $${d.pnl.toFixed(0)}`;
    })
    .join("\n");

  return `
You are a trading strategy optimizer for an SMC/ICT automated bot trading XAUUSD M15.

CURRENT CONFIG (key parameters):
- minFVGPips: ${currentConfig.minFVGPips ?? 3} (minimum Fair Value Gap size in pips)
- minDisplacementPips: ${currentConfig.minDisplacementPips ?? 10} (Order Block impulse minimum)
- maxMonthlyLossPct: ${currentConfig.maxMonthlyLossPct ?? 8} (% drop before monthly stop)
- maxAccountDrawdownPct: ${currentConfig.maxAccountDrawdownPct ?? 9} (% kill switch threshold)
- breakevenAt: ${currentConfig.breakevenAt ?? 2} (move SL to entry at N × SL distance profit)
- dynamicTPMinRR: ${currentConfig.dynamicTPMinRR ?? 2.0} (minimum RR for dynamic TP)
- maxTradesPerDay: ${currentConfig.maxTradesPerDay ?? 2}
- maxDailyLosses: ${currentConfig.maxDailyLosses ?? 3}

LIVE TRADE STATISTICS (${stats.total} trades):
- Overall Win Rate: ${stats.wr}%
- Total P&L: $${stats.totalPnL}
- Buy WR: ${stats.buyWR}%  |  Sell WR: ${stats.sellWR}%
- Max Consecutive Losses: ${stats.maxConsecLosses}
- Recent 20 trades WR: ${stats.recentWR}%
- Breakeven exits: ${stats.beCount} (${stats.beAfterWinCount} triggered after BE rule)

BY ZONE TYPE:
${zoneLines}

BY SESSION:
${sessionLines}

ACCOUNT STATE:
- Balance: $${state.balance?.toFixed(2) ?? "?"}
- Peak: $${state.peakBal?.toFixed(2) ?? "?"}
- Max DD seen: ${state.maxDD?.toFixed(2) ?? "?"}%
- Consecutive losses now: ${state.consecLosses ?? 0}
- Monthly kills: ${state.monthlyKills?.length ?? 0}

STRATEGY LOGIC (for context):
- 7 filters: H4+H1+M15 EMA-20 triple alignment, displacement-qualified OBs, FVGs with min gap, zone rejection (wick in + close out), confirmation bar direction, ICT kill zones (London 12:30-15:30 IST, NY 17:30-20:30 IST)
- Entry: zone midpoint limit order
- SL: zone bottom/top ± 3 pip buffer, capped 10-50 pips
- TP: nearest opposing H1 zone at ≥ 1:2 RR, fallback 1:3 static
- Risk: fixed $75 per trade (0.75% of $10,000 starting balance)

TASK:
Analyze the statistics above. Identify the ONE most impactful CONFIG parameter change that would likely improve performance. Consider:
1. Which zone type or session is underperforming and why?
2. Is the win rate too low (filter quality issue) or is it acceptable with good RR?
3. Are breakeven exits helping or cutting off winners too early?
4. Is the risk management too tight or too loose?

Respond in this EXACT format (no other text):
PARAM: <parameter_name>
CURRENT: <current_value>
SUGGESTED: <new_value>
REASON: <2-3 sentence explanation of why this change will help>
CONFIDENCE: <LOW|MEDIUM|HIGH>
`.trim();
}

// ─── PARSE CLAUDE SUGGESTION ──────────────────────────────────────────────────

function parseSuggestion(claudeText) {
  const get = (key) => {
    const match = claudeText.match(new RegExp(`${key}:\\s*(.+)`));
    return match ? match[1].trim() : null;
  };
  return {
    param: get("PARAM"),
    current: get("CURRENT"),
    suggested: get("SUGGESTED"),
    reason: get("REASON"),
    confidence: get("CONFIDENCE"),
  };
}

// ─── MAIN ──────────────────────────────────────────────────────────────────────

async function main() {
  console.log("📊 Trade Analyzer starting...\n");

  // Load data
  const trades = loadJSON(TRADES_FILE, []);
  const state = loadJSON(STATE_FILE, {});
  const liveConfig = loadJSON(CONFIG_FILE, {});

  if (trades.length < 10) {
    console.log(
      `⚠️  Only ${trades.length} live trades recorded — need at least 10 for meaningful analysis`,
    );
    console.log("   Run the bot live for a few weeks first.");
    return;
  }

  console.log(`✅ Loaded ${trades.length} live trades`);

  // Check if there's already a pending change awaiting approval
  if (fs.existsSync(PENDING_FILE)) {
    const pending = loadJSON(PENDING_FILE, {});
    if (pending.param) {
      console.log(`⏳ Already a pending change: ${pending.param} → ${pending.suggested}`);
      console.log("   Waiting for your YES/NO. Run telegram_listener.js to check.");
      return;
    }
  }

  // Compute statistics
  const stats = computeStats(trades);
  console.log(`📈 Stats: ${stats.total} trades | ${stats.wr}% WR | $${stats.totalPnL} P&L`);

  // Build prompt and call Claude
  const prompt = formatStatsForClaude(stats, state, liveConfig);

  console.log("\n🤖 Asking Claude for strategy insight...");
  let claudeResponse;
  try {
    claudeResponse = await callClaude(prompt);
    console.log("\nClaude says:\n" + claudeResponse);
  } catch (err) {
    console.error("❌ Claude API error:", err.message);
    console.error("   Make sure workspace/data/secrets.json contains your ANTHROPIC_API_KEY.");
    return;
  }

  // Parse the suggestion
  const suggestion = parseSuggestion(claudeResponse);
  if (!suggestion.param || !suggestion.suggested) {
    console.error("❌ Could not parse Claude's suggestion — unexpected response format");
    await sendTelegram(
      `🤖 *Trade Analyzer ran* but Claude gave an unstructured response:\n\n${claudeResponse.slice(0, 500)}`,
    );
    return;
  }

  // Save pending change
  const pendingChange = {
    ...suggestion,
    stats: { total: stats.total, wr: stats.wr, pnl: stats.totalPnL },
    timestamp: new Date().toISOString(),
    status: "pending",
  };
  fs.writeFileSync(PENDING_FILE, JSON.stringify(pendingChange, null, 2), "utf8");
  console.log(`\n💾 Pending change saved: ${suggestion.param} → ${suggestion.suggested}`);

  // Send to Telegram
  const confidenceEmoji = { HIGH: "🟢", MEDIUM: "🟡", LOW: "🔴" }[suggestion.confidence] || "⚪";
  const msg =
    `🤖 *Strategy Suggestion* ${confidenceEmoji} (${suggestion.confidence} confidence)\n\n` +
    `📊 Based on ${stats.total} live trades (${stats.wr}% WR)\n\n` +
    `*Parameter:* \`${suggestion.param}\`\n` +
    `*Current value:* ${suggestion.current}\n` +
    `*Suggested:* ${suggestion.suggested}\n\n` +
    `*Why:* ${suggestion.reason}\n\n` +
    `Reply *YES* to apply this change\n` +
    `Reply *NO* to reject it\n\n` +
    `_(telegram\\_listener.js must be running to detect your reply)_`;

  const result = await sendTelegram(msg);
  if (result.ok) {
    console.log("✅ Suggestion sent to Telegram — waiting for your YES/NO");
  } else {
    console.error("❌ Telegram send failed:", result.description);
  }
}

main().catch((err) => {
  console.error("❌ Analyzer failed:", err.message);
  process.exit(1);
});
