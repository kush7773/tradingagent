/**
 * daily_summary.js — Daily 6pm trade summary via Telegram
 *
 * Reads live_state.json + live_trades.json, asks Claude to write a concise
 * end-of-day summary, and sends it to the notification Telegram channel.
 *
 * Schedule via Task Scheduler: daily at 18:00
 * Usage: node daily_summary.js
 */

import fs from "fs";
import https from "https";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, "../../data");

const SECRETS_FILE = path.join(DATA_DIR, "secrets.json");
const STATE_FILE = path.join(DATA_DIR, "live_state.json");
const TRADES_FILE = path.join(DATA_DIR, "live_trades.json");

const BOT_TOKEN = "8061191257:AAE32UIlpj_R76WjvQVpIZgPzTDN1NiNCZI";
const CHAT_ID = "1098155402";

let ANTHROPIC_API_KEY = "";
try {
  ANTHROPIC_API_KEY = JSON.parse(fs.readFileSync(SECRETS_FILE, "utf8")).ANTHROPIC_API_KEY || "";
} catch {
  /* no secrets */
}

if (!ANTHROPIC_API_KEY) {
  console.error("No ANTHROPIC_API_KEY found");
  process.exit(1);
}

function httpsPost(hostname, path, headers, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = https.request(
      {
        hostname,
        path,
        method: "POST",
        headers: { ...headers, "Content-Length": Buffer.byteLength(data) },
      },
      (res) => {
        let raw = "";
        res.on("data", (c) => (raw += c));
        res.on("end", () => {
          try {
            resolve(JSON.parse(raw));
          } catch {
            resolve(raw);
          }
        });
      },
    );
    req.on("error", reject);
    req.write(data);
    req.end();
  });
}

function sendTelegram(text) {
  return httpsPost(
    "api.telegram.org",
    `/bot${BOT_TOKEN}/sendMessage`,
    { "Content-Type": "application/json" },
    {
      chat_id: CHAT_ID,
      text,
      parse_mode: "Markdown",
    },
  );
}

async function main() {
  // Load state
  let state = {};
  try {
    state = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
  } catch {
    /* no state */
  }

  // Load trades
  let trades = [];
  try {
    trades = JSON.parse(fs.readFileSync(TRADES_FILE, "utf8") || "[]");
  } catch {
    /* no trades */
  }

  const today = new Date().toISOString().slice(0, 10);
  const todayTrades = trades.filter((t) => t.date && t.date.startsWith(today));
  const last15 = trades.slice(-15);

  const todayStats = state.daily?.[today] || {};
  const currentDD =
    state.peakBal > 0
      ? (((state.peakBal - (state.balance || state.peakBal)) / state.peakBal) * 100).toFixed(2)
      : "0.00";

  const prompt = `You are the AI brain of an autonomous XAUUSD trading bot. Write a concise end-of-day summary for the trader. Be direct and clear. Use emojis. Max 300 words.

TODAY (${today}):
- Trades taken: ${todayStats.trades || todayTrades.length || 0}
- Losses today: ${todayStats.losses || 0}
- Today's trades: ${todayTrades.map((t) => `${t.type?.toUpperCase()} → ${t.result} $${t.pnl}`).join(", ") || "none"}

ACCOUNT STATE:
- Peak balance: $${state.peakBal?.toFixed(2) || "100000.00"}
- Max DD ever: ${state.maxDD?.toFixed(2) || "0.00"}%
- Consecutive losses: ${state.consecLosses || 0}
- Kill switch: ${state.accountKilled ? "TRIGGERED" : "safe"}
- Monthly kill: ${state.monthKilled ? "TRIGGERED" : "safe"}
- Open trade: ${state.openTrade ? JSON.stringify(state.openTrade) : "none"}
- Pending order: ${state.pendingOrder ? JSON.stringify(state.pendingOrder) : "none"}

LAST 15 TRADES:
${last15.map((t) => `${t.date} ${t.type?.toUpperCase()} ${t.zoneType} → ${t.result} $${t.pnl}`).join("\n") || "none"}

Write a summary covering: today's performance, overall account health, notable patterns, and what to watch tomorrow.`;

  const response = await httpsPost(
    "api.anthropic.com",
    "/v1/messages",
    {
      "Content-Type": "application/json",
      "x-api-key": ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
    },
    {
      model: "claude-haiku-4-5-20251001",
      max_tokens: 600,
      messages: [{ role: "user", content: prompt }],
    },
  );

  const summary = response?.content?.[0]?.text;
  if (!summary) {
    console.error("No summary from Claude:", JSON.stringify(response));
    process.exit(1);
  }

  const message = `📊 *Daily Summary — ${today}*\n\n${summary}`;
  const result = await sendTelegram(message);
  if (result.ok) {
    console.log("✅ Daily summary sent");
  } else {
    console.error("❌ Telegram send failed:", JSON.stringify(result));
    process.exit(1);
  }
}

main().catch((e) => {
  console.error("❌", e.message);
  process.exit(1);
});
