/**
 * live_trader.js — Live Trading Heartbeat (backtest_v2 strategy)
 *
 * Runs ONE heartbeat cycle of the exact backtest_v2.js strategy against live MT5 data.
 * Schedule this with Windows Task Scheduler every 1 minute.
 *
 * Architecture:
 *   - Fetches live M15 candles from MT5 via file bridge (mt5_server.mq5)
 *   - Runs the identical 7-filter SMC logic from backtest_v2.js
 *   - Persists all risk state between runs in live_state.json
 *   - Sends Telegram notifications on every action
 *
 * Usage:
 *   node live_trader.js             — run one heartbeat (normal)
 *   node live_trader.js --dry-run   — analyse only, no orders placed or modified
 *   node live_trader.js --reset     — wipe state and start fresh ($10,000 balance)
 *
 * Files:
 *   workspace/data/live_state.json  — persisted risk state
 *   workspace/data/live_trader.log  — activity log (appended)
 */

import { spawn } from "child_process";
import fs from "fs";
import https from "https";
import path from "path";
import { fileURLToPath } from "url";
import {
  CONFIG,
  getISTMinutes,
  getDateStr,
  formatIST,
  determineBias,
  getActiveZones,
  findDynamicTP,
  getLimitPrice,
  zoneKey,
  updateMitigation,
  identifyFVGs,
  identifyOrderBlocks,
  aggregateCandles,
  calculateATR,
} from "./backtest_v2.js";

/**
 * Live session windows (IST) — overrides backtest_v2 getSession():
 *   prescan  : 10:00–12:30 IST  → scan + notify setups, no new orders, manages open trades
 *   london   : 12:30–15:30 IST  → full trading
 *   prescan  : 15:30–17:30 IST  → scan + notify setups, no new orders, manages open trades
 *   newyork  : 17:30–22:30 IST  → full trading
 *   offhours : 22:30–10:00 IST  → no scanning (open trades still managed)
 * Session close (pending orders cancelled): 22:30 IST
 *
 * Note: open trade management + pending order management runs on EVERY heartbeat
 * regardless of session. The session gate only controls NEW order placement.
 *
 * 6-year backtest: NY starting 17:30 outperforms 15:30 (~$1.27M vs ~$1.03M compounded)
 * The 15:30–17:30 window is London close chop — prescan only, orders deferred to 17:30.
 */
function getSession(unixTs) {
  const t = getISTMinutes(unixTs);
  if (t >= 600 && t < 750) return "prescan"; // 10:00–12:30 IST (morning pre-London)
  if (t >= 750 && t < 930) return "london"; // 12:30–15:30 IST
  if (t >= 930 && t < 1050) return "prescan"; // 15:30–17:30 IST (pre-NY prescan)
  if (t >= 1050 && t <= 1350) return "newyork"; // 17:30–22:30 IST
  return "offhours";
}
import { isNewsBlocked } from "./news_filter.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, "../../data");
const STATE_FILE = path.join(DATA_DIR, "live_state.json");
const LOG_FILE = path.join(DATA_DIR, "live_trader.log");
const CONFIG_FILE = path.join(DATA_DIR, "live_config.json"); // Claude-approved overrides
const TRADES_FILE = path.join(DATA_DIR, "live_trades.json"); // trade log for analyzer
const TRADES_CSV = path.join(DATA_DIR, "LIVE_TRADES.csv"); // Excel-ready per-trade log
const LESSONS_FILE = path.join(DATA_DIR, "trading_lessons.md"); // Claude-generated lessons from past trades (approved)
const LESSONS_PENDING_FILE = path.join(DATA_DIR, "trading_lessons_pending.md"); // waiting for your approval
const TG_OFFSET_FILE = path.join(DATA_DIR, "tg_offset.json"); // Telegram polling offset
const SECRETS_FILE = path.join(DATA_DIR, "secrets.json"); // API keys

// Load API keys from secrets.json
let ANTHROPIC_API_KEY = "";
let WA_TARGET = ""; // group JID (WA_GROUP_JID) takes priority over WA_NUMBER
try {
  const secrets = JSON.parse(fs.readFileSync(SECRETS_FILE, "utf8"));
  ANTHROPIC_API_KEY = secrets.ANTHROPIC_API_KEY || "";
  WA_TARGET = secrets.WA_GROUP_JID || secrets.WA_NUMBER || "";
} catch {
  /* no secrets file — Claude confirmation will be skipped */
}

const WA_SCRIPT = path.join(__dirname, "whatsapp_notify.js");

// Merge any Claude-approved CONFIG overrides from live_config.json
try {
  const overrides = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
  Object.assign(CONFIG, overrides);
  console.log("🔧 live_config.json overrides applied:", overrides);
} catch {
  /* no overrides file yet — use backtest_v2 defaults */
}

// ─── MT5 FILE BRIDGE ──────────────────────────────────────────────────────────

const MT5_COMMON =
  process.env.MT5_COMMON_PATH ||
  "C:\\Users\\Administrator\\AppData\\Roaming\\MetaQuotes\\Terminal\\Common\\Files";

const CMD_FILE = path.join(MT5_COMMON, "openclaw_cmd.json");
const RSP_FILE = path.join(MT5_COMMON, "openclaw_rsp.json");
const POLL_MS = 200;
const TIMEOUT_MS = 15000;

// Lock file prevents heartbeat + manage-only from talking to MT5 simultaneously
const LOCK_FILE = path.join(MT5_COMMON, "openclaw_lock");
const LOCK_WAIT_MS = 8000; // wait up to 8s for lock to release

// Heartbeat-level lock — prevents two heartbeat instances running at the same time.
// If a heartbeat is already running, the new one exits immediately (no duplicate orders).
const HEARTBEAT_LOCK_FILE = path.join(DATA_DIR, "heartbeat_running.lock");
const HEARTBEAT_MAX_AGE_MS = 55000; // 55s — steal lock if previous crashed without releasing

function acquireHeartbeatLock() {
  try {
    // If lock file exists, check if it's stale (crashed process)
    if (fs.existsSync(HEARTBEAT_LOCK_FILE)) {
      const age = Date.now() - fs.statSync(HEARTBEAT_LOCK_FILE).mtimeMs;
      if (age < HEARTBEAT_MAX_AGE_MS) return false; // another instance is running
      // Stale lock — steal it
    }
    fs.writeFileSync(HEARTBEAT_LOCK_FILE, String(process.pid), { flag: "w" });
    return true;
  } catch {
    return false;
  }
}

function releaseHeartbeatLock() {
  try {
    fs.unlinkSync(HEARTBEAT_LOCK_FILE);
  } catch {}
}

async function acquireLock() {
  const deadline = Date.now() + LOCK_WAIT_MS;
  while (Date.now() < deadline) {
    try {
      // Atomic exclusive create — fails if file already exists
      fs.writeFileSync(LOCK_FILE, String(process.pid), { flag: "wx" });
      return true;
    } catch {
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  // Lock held too long (crashed process?) — steal it
  try {
    fs.writeFileSync(LOCK_FILE, String(process.pid), "utf8");
  } catch {}
  return true;
}

function releaseLock() {
  try {
    fs.unlinkSync(LOCK_FILE);
  } catch {}
}

async function sendMT5(payload) {
  await acquireLock();
  try {
    // Remove stale response
    try {
      fs.unlinkSync(RSP_FILE);
    } catch {}
    fs.writeFileSync(CMD_FILE, JSON.stringify(payload), "utf8");
    return await new Promise((resolve, reject) => {
      const start = Date.now();
      const iv = setInterval(() => {
        if (Date.now() - start > TIMEOUT_MS) {
          clearInterval(iv);
          try {
            fs.unlinkSync(CMD_FILE);
          } catch {}
          reject(new Error("MT5 timeout — is the EA attached with AutoTrading ON?"));
          return;
        }
        if (fs.existsSync(RSP_FILE)) {
          clearInterval(iv);
          try {
            const raw = fs.readFileSync(RSP_FILE, "utf8");
            fs.unlinkSync(RSP_FILE);
            resolve(JSON.parse(raw));
          } catch (e) {
            reject(new Error("Bad MT5 response: " + e.message));
          }
        }
      }, POLL_MS);
    });
  } finally {
    releaseLock();
  }
}

// How many M15 candles to fetch:
//   640 bars = H4 window (640/16 = 40 H4 bars, enough for EMA-20 + buffer)
//   +100 for M15 analysis window
const CANDLE_FETCH = 750;

// MT5 data is considered stale if the latest bar is older than this
const STALE_THRESHOLD_MS = 2 * 60 * 60 * 1000; // 2 hours

async function getCandles(symbol, tf, count) {
  const r = await sendMT5({ action: "get_candles", symbol, timeframe: tf, count: String(count) });
  if (!r.ok) throw new Error("get_candles failed: " + JSON.stringify(r));
  return r.candles || [];
}

async function getBalance() {
  const r = await sendMT5({ action: "balance" });
  if (!r.ok) throw new Error("balance failed: " + JSON.stringify(r));
  return { balance: r.balance, equity: r.equity };
}

async function getPositions() {
  const r = await sendMT5({ action: "get_open_trades" });
  if (!r.ok) throw new Error("get_open_trades failed: " + JSON.stringify(r));
  return r.trades || [];
}

async function getPendingOrders() {
  const r = await sendMT5({ action: "get_orders" });
  if (!r.ok) throw new Error("get_orders failed: " + JSON.stringify(r));
  return r.orders || [];
}

async function placeOrder(symbol, type, lot, price, sl, tp) {
  const r = await sendMT5({
    action: "place_trade",
    symbol,
    type,
    lot: String(lot),
    price: String(price),
    sl: String(sl),
    tp: String(tp),
  });
  if (!r.ok) throw new Error("place_trade failed: " + JSON.stringify(r));
  return r.ticket;
}

async function cancelOrder(ticket) {
  const r = await sendMT5({ action: "cancel_order", ticket: String(ticket) });
  return r.ok;
}

async function moveStopLoss(ticket, newSl) {
  const r = await sendMT5({ action: "move_sl", ticket: String(ticket), sl: String(newSl) });
  return r.ok;
}

async function closeTrade(ticket) {
  const r = await sendMT5({ action: "close_trade", ticket: String(ticket) });
  return r.ok;
}

const TG_BOT_TOKEN = "8061191257:AAE32UIlpj_R76WjvQVpIZgPzTDN1NiNCZI";
const TG_CHAT_ID = "1098155402";

function notify(msg) {
  // ── Telegram ──────────────────────────────────────────────────────────────
  const body = JSON.stringify({ chat_id: TG_CHAT_ID, text: msg, parse_mode: "Markdown" });
  const tgReq = https.request(
    {
      hostname: "api.telegram.org",
      path: `/bot${TG_BOT_TOKEN}/sendMessage`,
      method: "POST",
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
    },
    (res) => {
      res.resume();
    },
  );
  tgReq.on("error", () => {});
  tgReq.write(body);
  tgReq.end();

  // ── WhatsApp backup via Baileys (set WA_GROUP_JID or WA_NUMBER in secrets.json) ──
  if (WA_TARGET) {
    const waMsg = msg.replace(/[*_`]/g, "").replace(/\n+/g, " | ").slice(0, 1600);
    const child = spawn(process.execPath, [WA_SCRIPT, WA_TARGET, waMsg], {
      detached: true,
      stdio: "ignore",
    });
    child.unref(); // don't block the heartbeat
  }
}

/** Send a Telegram message with Approve / Discard inline buttons for lesson review. */
function notifyWithLessonButtons(text) {
  return new Promise((resolve) => {
    const body = JSON.stringify({
      chat_id: TG_CHAT_ID,
      text,
      parse_mode: "Markdown",
      reply_markup: {
        inline_keyboard: [
          [
            { text: "✅ Approve lessons", callback_data: "approve_lessons" },
            { text: "❌ Discard", callback_data: "discard_lessons" },
          ],
        ],
      },
    });
    const req = https.request(
      {
        hostname: "api.telegram.org",
        path: `/bot${TG_BOT_TOKEN}/sendMessage`,
        method: "POST",
        headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
      },
      (res) => {
        let d = "";
        res.on("data", (c) => (d += c));
        res.on("end", () => {
          resolve();
        });
      },
    );
    req.on("error", () => resolve());
    req.write(body);
    req.end();
  });
}

/** Answer a Telegram callback query (removes the spinner on the button). */
function answerCallback(callbackQueryId, text) {
  return new Promise((resolve) => {
    const body = JSON.stringify({ callback_query_id: callbackQueryId, text });
    const req = https.request(
      {
        hostname: "api.telegram.org",
        path: `/bot${TG_BOT_TOKEN}/answerCallbackQuery`,
        method: "POST",
        headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
      },
      (res) => {
        res.resume();
        res.on("end", resolve);
      },
    );
    req.on("error", () => resolve());
    req.write(body);
    req.end();
  });
}

/** Poll Telegram for new callback button presses. Returns array of updates. */
function getTelegramUpdates(offset) {
  return new Promise((resolve) => {
    const path = `/bot${TG_BOT_TOKEN}/getUpdates?timeout=0&allowed_updates=callback_query&offset=${offset}`;
    const req = https.request({ hostname: "api.telegram.org", path, method: "GET" }, (res) => {
      let d = "";
      res.on("data", (c) => (d += c));
      res.on("end", () => {
        try {
          resolve(JSON.parse(d).result || []);
        } catch {
          resolve([]);
        }
      });
    });
    req.on("error", () => resolve([]));
    req.end();
  });
}

/** Load the Telegram polling offset (to avoid processing old button presses). */
function loadTgOffset() {
  try {
    return JSON.parse(fs.readFileSync(TG_OFFSET_FILE, "utf8")).offset || 0;
  } catch {
    return 0;
  }
}

function saveTgOffset(offset) {
  try {
    fs.writeFileSync(TG_OFFSET_FILE, JSON.stringify({ offset }), "utf8");
  } catch {}
}

/** Check for pending lesson approval/discard buttons pressed in Telegram. */
async function checkTelegramLessonApproval() {
  if (!fs.existsSync(LESSONS_PENDING_FILE)) return; // nothing pending

  const offset = loadTgOffset();
  const updates = await getTelegramUpdates(offset);

  for (const upd of updates) {
    const newOffset = upd.update_id + 1;
    saveTgOffset(newOffset);

    const cb = upd.callback_query;
    if (!cb) continue;
    // Only handle buttons from the owner's chat
    if (String(cb.message?.chat?.id) !== String(TG_CHAT_ID)) continue;

    if (cb.data === "approve_lessons") {
      try {
        const pending = fs.readFileSync(LESSONS_PENDING_FILE, "utf8");
        const approved = pending
          .split("\n")
          .filter((l) => !l.startsWith("#"))
          .join("\n")
          .trim();
        const header = `# Trading Lessons (approved ${new Date().toISOString().slice(0, 10)})\n\n`;
        fs.writeFileSync(LESSONS_FILE, header + approved, "utf8");
        fs.unlinkSync(LESSONS_PENDING_FILE);
        await answerCallback(cb.id, "✅ Lessons approved!");
        notify("✅ *Trading lessons approved* — Claude will apply new rules from next trade");
        log("🧠 Trading lessons approved via Telegram");
      } catch (e) {
        log(`⚠️  Could not approve lessons: ${e.message}`);
        await answerCallback(cb.id, "Error approving — check logs");
      }
    } else if (cb.data === "discard_lessons") {
      try {
        fs.unlinkSync(LESSONS_PENDING_FILE);
        await answerCallback(cb.id, "❌ Lessons discarded");
        notify("❌ *Trading lessons discarded* — current rules unchanged");
        log("🧠 Trading lessons discarded via Telegram");
      } catch {
        await answerCallback(cb.id, "Already discarded");
      }
    }
  }
}

// ─── LOGGING ──────────────────────────────────────────────────────────────────

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  console.log(line);
  try {
    fs.appendFileSync(LOG_FILE, line + "\n");
  } catch {}
}

// ─── STATE MANAGEMENT ─────────────────────────────────────────────────────────

function defaultState() {
  return {
    balance: CONFIG.startingBalance,
    peakBal: CONFIG.startingBalance,
    peakBalDate: null,
    maxDD: 0,
    accountKilled: false,
    killSwitchDate: null,
    currentMonth: null,
    monthStartBal: CONFIG.startingBalance,
    monthKilled: false,
    monthlyKills: [],
    daily: {}, // "YYYY-MM-DD" → { losses, trades }
    mitigated: [], // array of zone key strings
    pendingOrder: null, // { ticket, type, limitPrice, sl, tp, lot, cappedSLPips, session, zoneKeyRef, zoneType, setupBar }
    openTrade: null, // { ticket, type, entry, sl, tp, lot, cappedSLPips, session, zoneType, entryTime, balanceBefore, beActive }
    consecLosses: 0,
  };
}

function loadState() {
  if (!fs.existsSync(STATE_FILE)) return defaultState();
  try {
    const s = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    // Convert mitigated array back to Set for use in strategy, then back to array for save
    return s;
  } catch {
    log("⚠️  State file corrupted — starting fresh");
    return defaultState();
  }
}

function saveState(s) {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(STATE_FILE, JSON.stringify(s, null, 2), "utf8");
}

// ─── HELPERS ──────────────────────────────────────────────────────────────────

/** True if the MT5 order/position list contains our tracked ticket. */
function hasTicket(list, ticket) {
  return list.some((x) => Number(x.ticket) === Number(ticket));
}

// ─── CLAUDE TRADE CONFIRMATION ────────────────────────────────────────────────

/**
 * Asks Claude to confirm or reject a trade setup before placing the order.
 * Returns { approved: true } or { approved: false, reason: string }
 * Falls OPEN — if API unavailable, trade proceeds without confirmation.
 */
async function askClaudeConfirmation(setup, state) {
  if (!ANTHROPIC_API_KEY) {
    log("⚠️  No ANTHROPIC_API_KEY — skipping Claude confirmation, proceeding with trade");
    return { approved: true };
  }

  // Load recent trade history for context
  let recentTrades = [];
  try {
    const all = JSON.parse(fs.readFileSync(TRADES_FILE, "utf8"));
    recentTrades = all.slice(-20); // last 20 trades for deeper pattern analysis
  } catch {
    /* no trades yet */
  }

  const recentSummary =
    recentTrades.length === 0
      ? "No live trades yet."
      : recentTrades
          .map(
            (t) =>
              `  ${t.date} ${t.type.toUpperCase()} ${t.zoneType} [${t.session}] → ${t.result} $${t.pnl} (BE: ${t.beTriggered || "N/A"})`,
          )
          .join("\n");

  // Win rate and performance stats from recent trades
  const recentWins = recentTrades.filter((t) => t.result === "WIN").length;
  const recentLosses = recentTrades.filter((t) => t.result === "LOSS").length;
  const recentWR =
    recentTrades.length > 0 ? ((recentWins / recentTrades.length) * 100).toFixed(1) : "N/A";
  const recentPnL = recentTrades.reduce((s, t) => s + parseFloat(t.pnl || 0), 0).toFixed(2);

  // Session-specific performance
  const sessionTrades = recentTrades.filter((t) => t.session === setup.session);
  const sessionWins = sessionTrades.filter((t) => t.result === "WIN").length;
  const sessionWR =
    sessionTrades.length > 0 ? ((sessionWins / sessionTrades.length) * 100).toFixed(1) : "N/A";

  // Zone-type performance
  const zoneTypeTrades = recentTrades.filter((t) => t.zoneType === setup.zoneType);
  const zoneTypeWins = zoneTypeTrades.filter((t) => t.result === "WIN").length;
  const zoneTypeWR =
    zoneTypeTrades.length > 0 ? ((zoneTypeWins / zoneTypeTrades.length) * 100).toFixed(1) : "N/A";

  const trailingDD =
    state.peakBal > 0
      ? (((state.peakBal - setup.balance) / state.peakBal) * 100).toFixed(2)
      : "0.00";

  // RR ratio
  const rrRatio =
    setup.cappedSLPips > 0
      ? (Math.abs(setup.tp - setup.limitPrice) / (setup.cappedSLPips * CONFIG.pipSize)).toFixed(1)
      : "N/A";

  // Load Claude-generated trading lessons (updated after each trade closes)
  let memoryLessons = "";
  try {
    memoryLessons = fs.readFileSync(LESSONS_FILE, "utf8").trim();
  } catch {
    /* no lessons file yet — starts empty */
  }

  const prompt = `You are the AI BRAIN of an autonomous SMC/ICT trading bot on XAUUSD. You are not just a risk manager — you are an active strategist who analyzes setups deeply using the backtest_v2 methodology.

A trade setup has passed all 7 automated filters. Your job is to apply HUMAN-LEVEL judgment:
1. Analyze the setup quality (zone type, session, ATR, RR ratio)
2. Review recent performance patterns (streaks, session bias, zone-type edge)
3. Consider account risk state (drawdown, consecutive losses)
4. Make a final GO/NO-GO decision

═══════════════════════════════════════
SETUP DETAILS:
- Direction: ${setup.bias.toUpperCase()}
- Zone type: ${setup.zoneLabel} (${setup.zoneType})
- Zone range: ${setup.zoneBottom.toFixed(2)} – ${setup.zoneTop.toFixed(2)}
- Entry (limit): ${setup.limitPrice.toFixed(2)}
- Stop Loss: ${setup.sl.toFixed(2)} (${setup.cappedSLPips.toFixed(1)} pips)
- Take Profit: ${setup.tp.toFixed(2)} — ${setup.tpType}
- Risk:Reward: 1:${rrRatio}
- Session: ${setup.session.toUpperCase()}
- ATR (14): ${setup.atr.toFixed(2)} (${(setup.atr / CONFIG.pipSize).toFixed(1)} pips)
- Risk: $${setup.riskAmount.toFixed(2)} (${((setup.riskAmount / setup.balance) * 100).toFixed(2)}% of balance)

═══════════════════════════════════════
ACCOUNT STATE:
- Balance: $${setup.balance.toFixed(2)}
- Peak balance: $${state.peakBal.toFixed(2)}
- Trailing drawdown: ${trailingDD}%
- Consecutive losses: ${state.consecLosses}
- Trades today: ${setup.tradesToday}
- Monthly kill threshold: ${CONFIG.maxMonthlyLossPct}%
- Account kill threshold: ${CONFIG.maxAccountDrawdownPct}%

═══════════════════════════════════════
PERFORMANCE ANALYTICS:
- Last ${recentTrades.length} trades: ${recentWins}W / ${recentLosses}L (${recentWR}% WR) | Net P&L: $${recentPnL}
- ${setup.session.toUpperCase()} session WR: ${sessionWR}% (${sessionTrades.length} trades)
- ${setup.zoneLabel} zone WR: ${zoneTypeWR}% (${zoneTypeTrades.length} trades)

TRADE HISTORY:
${recentSummary}

═══════════════════════════════════════
LEARNED LESSONS (from agent memory):
${memoryLessons || "No lessons recorded yet."}

═══════════════════════════════════════
DECISION FRAMEWORK:
- APPROVE if: Setup is clean, RR ≥ 1:2, account is healthy
- NOTE: Consecutive losses are shown for context — use your judgment on whether the streak reflects a structural market issue or just bad luck
- DEFAULT: Bias toward APPROVAL — the 7-filter strategy is backtested profitable

IMPORTANT OVERRIDES (do not violate these):
- DO NOT reject based on ATR being large relative to SL — the dynamic SL already accounts for volatility, this is by design
- DO NOT reject based on session or zone-type win rate — live sample sizes are too small to be statistically meaningful
- DO NOT reject because a zone type has no historical data — new zone types are valid, the 7 filters already validated the setup

Respond in this EXACT format (no other text):
DECISION: YES or NO
REASON: one sentence
CONFIDENCE: HIGH, MEDIUM, or LOW`;

  return new Promise((resolve) => {
    const body = JSON.stringify({
      model: "claude-sonnet-4-6",
      max_tokens: 100,
      messages: [{ role: "user", content: prompt }],
    });

    const req = https.request(
      {
        hostname: "api.anthropic.com",
        path: "/v1/messages",
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": ANTHROPIC_API_KEY,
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
            const text = r.content?.[0]?.text || "";
            const decisionMatch = text.match(/DECISION:\s*(YES|NO)/i);
            const reasonMatch = text.match(/REASON:\s*(.+)/i);
            const confidenceMatch = text.match(/CONFIDENCE:\s*(HIGH|MEDIUM|LOW)/i);
            const decision = decisionMatch?.[1]?.toUpperCase();
            const reason = reasonMatch?.[1]?.trim() || "No reason given";
            const confidence = confidenceMatch?.[1]?.toUpperCase() || "UNKNOWN";
            log(`🤖 Claude says: ${decision} [${confidence}] — ${reason}`);
            // Unrecognised response (e.g. no credits, API error) — fail open
            if (decision !== "YES" && decision !== "NO") {
              log("⚠️  Claude response unrecognised — failing open, proceeding with trade");
              resolve({ approved: true });
              return;
            }
            resolve({ approved: decision === "YES", reason });
          } catch {
            log("⚠️  Claude response parse error — proceeding with trade");
            resolve({ approved: true });
          }
        });
      },
    );
    req.on("error", (err) => {
      log(`⚠️  Claude API error (${err.message}) — proceeding with trade`);
      resolve({ approved: true });
    });
    req.write(body);
    req.end();
  });
}

// ─── MAIN HEARTBEAT ───────────────────────────────────────────────────────────

const DRY_RUN = process.argv.includes("--dry-run");
const RESET = process.argv.includes("--reset");
const MANAGE_ONLY = process.argv.includes("--manage-only");

// ─── FAST TRADE MANAGER (every 1 min) ────────────────────────────────────────
// Handles two jobs without a full candle fetch or signal scan:
//   1. Open trade  → breakeven check + session close
//   2. Pending order → price-proximity Claude check + session cancel
// Completes in < 3 seconds.

// How many pips from limit price triggers a Claude proximity re-check
const NEAR_ENTRY_PIPS = 5;

/** Fetch current bid price using 2 candles — cheap single MT5 call. */
async function getLivePrice(symbol) {
  const r = await sendMT5({ action: "get_candles", symbol, timeframe: "M1", count: "2" });
  if (!r.ok) throw new Error("getLivePrice failed: " + JSON.stringify(r));
  return r.bid; // EA always returns current bid alongside candles
}

/**
 * Ask Claude whether to still take a pending trade now that price is close.
 * Returns { proceed: true } or { proceed: false, reason: string }.
 * Falls OPEN — if API unavailable the order stays.
 */
async function askClaudeProximityCheck(order, currentPrice, state) {
  if (!ANTHROPIC_API_KEY) return { proceed: true };

  const pipsAway = Math.abs(currentPrice - order.limitPrice) / CONFIG.pipSize;

  // Load recent trades for context
  let recentSummary = "No live trades yet.";
  try {
    const all = JSON.parse(fs.readFileSync(TRADES_FILE, "utf8"));
    const recent = all.slice(-10);
    if (recent.length > 0) {
      recentSummary = recent
        .map(
          (t) =>
            `  ${t.date} ${t.type.toUpperCase()} ${t.zoneType} [${t.session}] → ${t.result} $${t.pnl}`,
        )
        .join("\n");
    }
  } catch {
    /* no history */
  }

  const prompt = `You are the AI BRAIN of an autonomous XAUUSD trading bot.

A limit order was placed after passing all 7 filters + Claude approval. Price is NOW ${pipsAway.toFixed(1)} pips away from the entry — the order is about to fill.

PENDING ORDER:
- Direction: ${order.type.replace("_limit", "").toUpperCase()}
- Entry (limit): ${order.limitPrice}
- Stop Loss: ${order.sl} (${order.cappedSLPips?.toFixed(1)} pips)
- Take Profit: ${order.tp}
- Zone type: ${order.zoneType}
- Session: ${order.session?.toUpperCase()}

ACCOUNT STATE:
- Balance: $${state.balance?.toFixed(2)}
- Consecutive losses: ${state.consecLosses}

RECENT TRADES:
${recentSummary}

Should the bot KEEP this order (price is entering the zone as expected) or CANCEL it (conditions have changed)?
- KEEP if zone is still valid and no extreme news / volatility spike
- CANCEL if you see a clear reason the setup is invalidated

Respond in EXACT format:
DECISION: KEEP or CANCEL
REASON: one sentence`;

  return new Promise((resolve) => {
    const body = JSON.stringify({
      model: "claude-sonnet-4-6",
      max_tokens: 80,
      messages: [{ role: "user", content: prompt }],
    });
    const req = https.request(
      {
        hostname: "api.anthropic.com",
        path: "/v1/messages",
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": ANTHROPIC_API_KEY,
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
            const text = r.content?.[0]?.text || "";
            const dec = text.match(/DECISION:\s*(KEEP|CANCEL)/i)?.[1]?.toUpperCase();
            const reason = text.match(/REASON:\s*(.+)/i)?.[1]?.trim() || "No reason";
            log(`🤖 [proximity] Claude says: ${dec} — ${reason}`);
            if (dec === "CANCEL") {
              resolve({ proceed: false, reason });
            } else {
              resolve({ proceed: true, reason });
            }
          } catch {
            log("⚠️  [proximity] Claude parse error — keeping order");
            resolve({ proceed: true });
          }
        });
      },
    );
    req.on("error", () => {
      log("⚠️  [proximity] Claude API error — keeping order");
      resolve({ proceed: true });
    });
    req.write(body);
    req.end();
  });
}

// ─── CLAUDE TRADE LEARNING ────────────────────────────────────────────────────

/**
 * After each trade closes, sends the full trade history to Claude and asks it
 * to extract actionable lessons. These are written to trading_lessons.md and
 * automatically fed into every future trade confirmation prompt.
 *
 * Only runs when there are at least 5 trades (need a pattern to learn from).
 * Skips silently if API key missing.
 */
async function learnFromTrades() {
  if (!ANTHROPIC_API_KEY) return;

  let allTrades = [];
  try {
    allTrades = JSON.parse(fs.readFileSync(TRADES_FILE, "utf8"));
  } catch {
    return; // no trades yet
  }

  if (allTrades.length < 5) return; // not enough data

  const tradeSummary = allTrades
    .slice(-50) // last 50 trades max
    .map(
      (t, i) =>
        `${i + 1}. ${t.date} | ${(t.type || "").toUpperCase()} | ${t.zoneType || "?"} | ${(t.session || "?").toUpperCase()} | ${t.result} | $${t.pnl} | BE:${t.beTriggered || "N/A"}`,
    )
    .join("\n");

  const wins = allTrades.filter((t) => t.result === "WIN").length;
  const losses = allTrades.filter((t) => t.result === "LOSS").length;
  const wr = allTrades.length > 0 ? ((wins / allTrades.length) * 100).toFixed(1) : "0";
  const totalPnL = allTrades.reduce((s, t) => s + parseFloat(t.pnl || 0), 0).toFixed(2);

  const prompt = `You are the trading coach for an autonomous XAUUSD SMC/ICT limit order bot.
Analyze the trade history below and write a concise lessons file that will be fed into future trade confirmation prompts.

OVERALL STATS: ${allTrades.length} trades | ${wins}W / ${losses}L (${wr}% WR) | Net: $${totalPnL}

TRADE LOG (most recent 50):
${tradeSummary}

Write a lessons file with these sections (be specific and data-driven, not generic):

## Win Patterns
(What zone types, sessions, and conditions tend to WIN — cite specific examples)

## Loss Patterns
(What zone types, sessions, and conditions tend to LOSE — cite specific examples)

## Session Bias
(Which session performs better and why based on the data)

## Rules Going Forward
(3-5 specific actionable rules for the confirmation AI to apply on the next trade)

Keep it under 300 words. Be direct. No fluff.`;

  return new Promise((resolve) => {
    const body = JSON.stringify({
      model: "claude-sonnet-4-6",
      max_tokens: 500,
      messages: [{ role: "user", content: prompt }],
    });

    const req = https.request(
      {
        hostname: "api.anthropic.com",
        path: "/v1/messages",
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": ANTHROPIC_API_KEY,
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
            const lessons = r.content?.[0]?.text || "";
            if (lessons) {
              const header = `# Trading Lessons — PENDING APPROVAL\n# Generated: ${new Date().toISOString().slice(0, 16)} IST\n# Trades analysed: ${allTrades.length}\n#\n# To approve: node live_trader.js --approve-lessons\n# To discard: delete trading_lessons_pending.md\n\n`;
              fs.writeFileSync(LESSONS_PENDING_FILE, header + lessons, "utf8");
              log(`🧠 Claude proposed new trading lessons — sent to Telegram for approval`);
              // Send to Telegram with inline Approve / Discard buttons (fire-and-forget inside Promise)
              const preview =
                lessons.slice(0, 900) + (lessons.length > 900 ? "\n...(truncated)" : "");
              notifyWithLessonButtons(
                `🧠 *Claude wants to update trading rules* (${allTrades.length} trades)\n\n${preview}`,
              ).catch(() => {});
            }
          } catch {
            log("⚠️  Could not parse Claude lessons response");
          }
          resolve();
        });
      },
    );
    req.on("error", (err) => {
      log(`⚠️  learnFromTrades API error: ${err.message}`);
      resolve();
    });
    req.write(body);
    req.end();
  });
}

async function manageOnly() {
  // Always check for Telegram button presses (approve/discard lessons)
  await checkTelegramLessonApproval().catch(() => {});

  const state = loadState();
  const nowIST = getISTMinutes(Math.floor(Date.now() / 1000));

  if (!state.openTrade && !state.pendingOrder) {
    log("--manage-only: nothing to manage");
    return;
  }

  const { balance: mt5Balance } = await getBalance();
  state.balance = mt5Balance;

  // ══════════════════════════════════════════════════════════════════════════
  // OPEN TRADE — breakeven + session close
  // ══════════════════════════════════════════════════════════════════════════
  if (state.openTrade) {
    const trade = state.openTrade;
    const mt5Positions = await getPositions();
    const stillOpen = hasTicket(mt5Positions, trade.ticket);

    if (!stillOpen) {
      log(`--manage-only: trade #${trade.ticket} closed — next full heartbeat will record it`);
      // Don't wipe state here — let heartbeat handle P&L accounting properly
      return;
    }

    const pos = mt5Positions.find((p) => Number(p.ticket) === trade.ticket);
    if (pos) {
      // ── Breakeven ──────────────────────────────────────────────────────
      if (!trade.beActive) {
        const floatPips =
          trade.type === "buy"
            ? (pos.cur - trade.entry) / CONFIG.pipSize
            : (trade.entry - pos.cur) / CONFIG.pipSize;

        if (floatPips >= trade.cappedSLPips * CONFIG.breakevenAt) {
          log(`🔒 [manage-only] Breakeven triggered | float: ${floatPips.toFixed(1)} pips`);
          if (!DRY_RUN) {
            const ok = await moveStopLoss(trade.ticket, trade.entry);
            if (ok) {
              trade.sl = trade.entry;
              trade.beActive = true;
              notify(
                `🔒 *Breakeven Set* | ${CONFIG.symbol} ${trade.type.toUpperCase()} | SL → ${trade.entry}`,
              );
              saveState({ ...state, mitigated: state.mitigated });
            }
          } else {
            trade.sl = trade.entry;
            trade.beActive = true;
            saveState({ ...state, mitigated: state.mitigated });
          }
        }
      }

      // Open trades are never force-closed — let TP/SL run naturally.
    }
    return;
  }

  // ══════════════════════════════════════════════════════════════════════════
  // PENDING ORDER — proximity Claude check + session cancel
  // ══════════════════════════════════════════════════════════════════════════
  if (state.pendingOrder) {
    const order = state.pendingOrder;

    // ── Session cancel ─────────────────────────────────────────────────────
    if (nowIST > 1350) {
      log(`🕐 [manage-only] Session end — cancelling pending order #${order.ticket}`);
      if (!DRY_RUN) await cancelOrder(order.ticket);
      state.pendingOrder = null;
      notify(`🕐 *Order Cancelled* | Session ended before fill`);
      saveState({ ...state, mitigated: state.mitigated });
      return;
    }

    // ── Price proximity: Claude re-check ───────────────────────────────────
    // Only fire once per order (claudeNearChecked flag), avoid repeated calls
    if (!order.claudeNearChecked) {
      let currentBid;
      try {
        currentBid = await getLivePrice(CONFIG.symbol);
      } catch (e) {
        log(`⚠️  [manage-only] Could not fetch live price: ${e.message}`);
        return;
      }

      const pipsAway = Math.abs(currentBid - order.limitPrice) / CONFIG.pipSize;
      log(
        `[manage-only] Pending order: limit=${order.limitPrice} bid=${currentBid} away=${pipsAway.toFixed(1)} pips`,
      );

      if (pipsAway <= NEAR_ENTRY_PIPS) {
        log(`⚡ [manage-only] Price within ${NEAR_ENTRY_PIPS} pips of entry — asking Claude`);
        const result = await askClaudeProximityCheck(order, currentBid, state);

        if (!result.proceed) {
          log(`🚫 [manage-only] Claude says CANCEL: ${result.reason}`);
          if (!DRY_RUN) await cancelOrder(order.ticket);
          state.pendingOrder = null;
          notify(
            `🚫 *Order Cancelled by AI* | ${CONFIG.symbol} ${order.type.replace("_limit", "").toUpperCase()}\n` +
              `Price was ${pipsAway.toFixed(1)} pips from entry\n` +
              `_Reason: ${result.reason}_`,
          );
          saveState({ ...state, mitigated: state.mitigated });
        } else {
          log(`✅ [manage-only] Claude confirms KEEP: ${result.reason}`);
          // Mark so we don't re-ask every minute
          order.claudeNearChecked = true;
          notify(
            `⚡ *Entry Imminent* | ${CONFIG.symbol} ${order.type.replace("_limit", "").toUpperCase()}\n` +
              `Price ${pipsAway.toFixed(1)} pips from entry | AI confirmed ✅\n` +
              `_${result.reason}_`,
          );
          saveState({ ...state, mitigated: state.mitigated });
        }
      }
    }
  }
}

async function heartbeat() {
  // Prevent duplicate orders from two heartbeat instances running simultaneously
  if (!acquireHeartbeatLock()) {
    log("⏭️  Heartbeat skipped — another instance is already running");
    return;
  }
  try {
    await _heartbeat();
  } finally {
    releaseHeartbeatLock();
  }
}

async function _heartbeat() {
  log(`\n${"─".repeat(60)}`);
  log(`Heartbeat START${DRY_RUN ? " [DRY-RUN]" : ""}`);

  // ── Check Telegram lesson approval/discard buttons ────────────────────────
  await checkTelegramLessonApproval().catch(() => {});

  // ── Reset command ────────────────────────────────────────────────────────
  if (RESET) {
    saveState(defaultState());
    log("✅ State reset to defaults ($" + CONFIG.startingBalance + ")");
    return;
  }

  const state = loadState();
  const mitigated = new Set(state.mitigated); // work with Set internally

  // ── Fetch live data ───────────────────────────────────────────────────────
  log("📡 Fetching live candles from MT5...");
  let rawCandles = await getCandles(CONFIG.symbol, "M15", CANDLE_FETCH);

  // Sort candles oldest→newest to guarantee correct order regardless of EA behavior
  rawCandles.sort((a, b) => a.t - b.t);

  // Staleness check: if latest bar is older than 2 hours, log a warning.
  // The EA now uses time-based CopyRates which forces MT5 to download missing bars.
  // If data is still stale after this, the MT5 demo server may not have live data —
  // use Tools → History Center → XAUUSD → M15 → Download to force a manual sync.
  const latestTs = rawCandles.length > 0 ? rawCandles[rawCandles.length - 1].t : 0;
  const dataAgeMs = Date.now() - latestTs * 1000;
  if (dataAgeMs > STALE_THRESHOLD_MS) {
    log(
      `⚠️  MT5 candle data is ${(dataAgeMs / 3_600_000).toFixed(1)}h old (last bar: ${formatIST(latestTs)} IST)`,
    );
    log("⚠️  If this persists: MT5 → Tools → History Center → XAUUSD → M15 → Download");
    return;
  }
  log(`✅ MT5 candle data fresh (${(dataAgeMs / 60_000).toFixed(0)} min old)`);

  // Exclude the last (potentially forming) candle — always work on closed bars only
  const all = rawCandles.slice(0, -1);

  if (all.length < CONFIG.warmupBars + 40) {
    log(`⚠️  Not enough candles (${all.length}) — need at least ${CONFIG.warmupBars + 40}`);
    return;
  }

  // Current bar = last closed M15 bar
  const bar = all[all.length - 1];
  // Use real wall-clock time for session detection — bar.t is in broker timezone
  // (UTC+2) which makes IST appear 2 hours ahead of reality. We still use bar.t
  // for candle-based calculations (price, indicators) since that's the correct epoch.
  const realNowTs = Math.floor(Date.now() / 1000);
  const ds = getDateStr(realNowTs);
  const istNow = getISTMinutes(realNowTs);
  const pastSessionClose = istNow > 1350; // past 22:30 IST

  log(
    `📅 Current bar: ${formatIST(bar.t)} IST (broker)  |  Real IST: ${formatIST(realNowTs)}  |  O:${bar.o} H:${bar.h} L:${bar.l} C:${bar.c}`,
  );

  // ── Fetch MT5 live account + positions ────────────────────────────────────
  const { balance: mt5Balance } = await getBalance();
  const mt5Positions = await getPositions();
  const mt5Orders = await getPendingOrders();

  log(
    `💰 MT5 Balance: $${mt5Balance.toFixed(2)}  |  Open positions: ${mt5Positions.length}  |  Pending orders: ${mt5Orders.length}`,
  );

  // ── Sync balance from MT5 (source of truth) ───────────────────────────────
  // We use MT5 balance as ground truth; our state.balance tracks it for risk calcs
  state.balance = mt5Balance;

  // ── Monthly rollover ──────────────────────────────────────────────────────
  const mo = ds.slice(0, 7);
  if (mo !== state.currentMonth) {
    log(`📅 New month: ${mo}  |  prev balance: $${state.monthStartBal.toFixed(2)}`);
    state.currentMonth = mo;
    state.monthStartBal = mt5Balance;
    state.monthKilled = false;
  }

  // Check monthly loss threshold
  if (!state.monthKilled) {
    const monthDD = ((state.monthStartBal - mt5Balance) / state.monthStartBal) * 100;
    if (monthDD >= CONFIG.maxMonthlyLossPct) {
      state.monthKilled = true;
      if (!state.monthlyKills.includes(mo)) state.monthlyKills.push(mo);
      log(
        `🛑 MONTHLY STOP triggered — down ${monthDD.toFixed(1)}% this month. Pausing until ${mo}-01 next month.`,
      );
      notify(
        `🛑 *Monthly Stop* | ${mo} | Down ${monthDD.toFixed(1)}% | Trading paused until next month`,
      );
    }
  }

  // Ensure today's daily entry exists (track start-of-day balance for 5% daily DD limit)
  if (!state.daily[ds]) state.daily[ds] = { losses: 0, trades: 0, startBal: mt5Balance };
  const today = state.daily[ds];
  // Backfill startBal if missing (first run after upgrade)
  if (!today.startBal) today.startBal = mt5Balance;
  // Per-day rejected zones (Claude-rejected) — reset automatically with each new day
  if (!today.rejectedZones) today.rejectedZones = [];

  // Prune daily entries older than 7 days to prevent state file bloat
  const sevenDaysAgo = new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10);
  for (const key of Object.keys(state.daily)) {
    if (key < sevenDaysAgo) delete state.daily[key];
  }

  // ── Check if open trade closed in MT5 ────────────────────────────────────
  if (state.openTrade) {
    const stillOpen = hasTicket(mt5Positions, state.openTrade.ticket);

    if (!stillOpen) {
      // Trade closed — calculate result from balance change
      const pnl = mt5Balance - state.openTrade.balanceBefore;
      const result = pnl > 1 ? "WIN" : pnl < -1 ? "LOSS" : "BE";
      const pips =
        (state.openTrade.type === "buy"
          ? mt5Balance - state.openTrade.balanceBefore
          : state.openTrade.balanceBefore - mt5Balance) /
        (state.openTrade.lot * 100 * CONFIG.pipSize);

      log(
        `✅ Trade CLOSED | ${state.openTrade.type.toUpperCase()} | ${result} | P&L: $${pnl.toFixed(2)} | pips: ${pips.toFixed(1)}`,
      );

      // Update peak balance and drawdown
      if (mt5Balance > state.peakBal) {
        state.peakBal = mt5Balance;
        state.peakBalDate = ds;
      }
      const dd = ((state.peakBal - mt5Balance) / state.peakBal) * 100;
      if (dd > state.maxDD) state.maxDD = dd;

      // Kill switch check (all-time peak — mirrors prop firm rule)
      const trailingDD = ((state.peakBal - mt5Balance) / state.peakBal) * 100;
      if (!state.accountKilled && trailingDD >= CONFIG.maxAccountDrawdownPct) {
        state.accountKilled = true;
        state.killSwitchDate = ds;
        log(
          `🚨 KILL SWITCH — trailing DD ${trailingDD.toFixed(2)}% from peak $${state.peakBal.toFixed(2)}`,
        );
        notify(`🚨 *KILL SWITCH* | DD ${trailingDD.toFixed(2)}% from peak | All trading HALTED`);
      }

      // Daily/streak counters
      if (result === "LOSS") {
        today.losses++;
        state.consecLosses++;
      } else state.consecLosses = 0;

      // Log trade to live_trades.json for trade_analyzer.js
      try {
        const tradeLog = fs.existsSync(TRADES_FILE)
          ? JSON.parse(fs.readFileSync(TRADES_FILE, "utf8"))
          : [];
        tradeLog.push({
          id: tradeLog.length + 1,
          date: ds,
          type: state.openTrade.type,
          result,
          pnl: pnl.toFixed(2),
          session: state.openTrade.session,
          zoneType: state.openTrade.zoneType,
          entry: state.openTrade.entry,
          sl: state.openTrade.sl,
          tp: state.openTrade.tp,
          lot: state.openTrade.lot,
          beTriggered: state.openTrade.beActive ? "YES" : "NO",
          balance: mt5Balance.toFixed(2),
          closedAt: new Date().toISOString(),
        });
        fs.writeFileSync(TRADES_FILE, JSON.stringify(tradeLog, null, 2), "utf8");
        // Fire-and-forget: ask Claude to analyse all trades and write lessons
        learnFromTrades().catch(() => {});
      } catch {
        /* trade logging must never crash the bot */
      }

      // Append to LIVE_TRADES.csv — same 19-column format as backtest Excel export
      try {
        const tradeId = (() => {
          try {
            return JSON.parse(fs.readFileSync(TRADES_FILE, "utf8")).length;
          } catch {
            return 1;
          }
        })();
        const entryIST = state.openTrade.entryTime
          ? formatIST(state.openTrade.entryTime)
          : ds + " --:--";
        const exitIST = formatIST(bar.t);
        const exitSess = getSession(bar.t);
        const riskDollar = (state.openTrade.balanceBefore * CONFIG.riskPercent).toFixed(2);
        const riskPct = (CONFIG.riskPercent * 100).toFixed(2) + "%";
        const pnlPct = ((pnl / state.openTrade.balanceBefore) * 100).toFixed(2) + "%";
        const durationHrs = state.openTrade.entryTime
          ? ((bar.t - state.openTrade.entryTime) / 3600).toFixed(2)
          : "0.00";
        // Exit price estimated from pnl (MT5 doesn't send it back via balance diff)
        const exitPrice =
          state.openTrade.type === "buy"
            ? (state.openTrade.entry + pips * CONFIG.pipSize).toFixed(5)
            : (state.openTrade.entry - pips * CONFIG.pipSize).toFixed(5);
        const rrRatio =
          state.openTrade.cappedSLPips > 0
            ? (pips / state.openTrade.cappedSLPips).toFixed(2)
            : "0.00";
        const csvRow = [
          tradeId,
          state.openTrade.type.toUpperCase(),
          entryIST,
          state.openTrade.lot,
          (state.openTrade.session || "unknown").toUpperCase(),
          riskDollar,
          riskPct,
          state.openTrade.sl,
          state.openTrade.tp,
          exitIST,
          `${exitPrice} (${result})`,
          (exitSess || "unknown").toUpperCase(),
          pnl.toFixed(2),
          pnlPct,
          durationHrs,
          rrRatio,
          mt5Balance.toFixed(2),
          CONFIG.symbol,
          "live_v1",
        ].join(",");
        const csvHeader =
          "Trade #,Buy/Sell,Entry Time (IST),Entry Lot,Entry Session,Risk ($),Risk (%),SL @ Entry,Target @ Entry,Exit Time (IST),Exit Price (Result),Exit Session,PnL ($),PnL (%),Duration (hrs),RR Ratio,Balance After Trade,Pair,Code Version";
        if (!fs.existsSync(TRADES_CSV)) {
          fs.writeFileSync(TRADES_CSV, csvHeader + "\n", "utf8");
        }
        fs.appendFileSync(TRADES_CSV, csvRow + "\n", "utf8");
      } catch {
        /* CSV logging must never crash the bot */
      }

      notify(
        `📊 *Trade Closed* | ${CONFIG.symbol} ${state.openTrade.type.toUpperCase()} | ` +
          `${result} | P&L: $${pnl >= 0 ? "+" : ""}${pnl.toFixed(2)} | ` +
          `Bal: $${mt5Balance.toFixed(2)} | DD: ${trailingDD.toFixed(2)}%`,
      );

      state.openTrade = null;
    } else {
      log(
        `📈 Open trade: ${state.openTrade.type.toUpperCase()} | ticket #${state.openTrade.ticket} | entry: ${state.openTrade.entry}`,
      );
    }
  }

  // ── Check if pending order filled ────────────────────────────────────────
  if (state.pendingOrder && !state.openTrade) {
    const stillPending = hasTicket(mt5Orders, state.pendingOrder.ticket);

    if (!stillPending) {
      // Order is gone — check if it filled (position exists) or was cancelled
      // Find matching position by symbol + type + lot
      const filled = mt5Positions.find(
        (p) =>
          p.symbol === CONFIG.symbol &&
          p.type === state.pendingOrder.type.replace("_limit", "") &&
          Math.abs(p.lot - state.pendingOrder.lot) < 0.01,
      );

      if (filled) {
        log(`✅ Order FILLED | ticket #${filled.ticket} | entry: ${filled.open}`);
        state.openTrade = {
          ticket: Number(filled.ticket),
          type: state.pendingOrder.type.replace("_limit", ""),
          entry: filled.open,
          sl: state.pendingOrder.sl,
          tp: state.pendingOrder.tp,
          lot: state.pendingOrder.lot,
          cappedSLPips: state.pendingOrder.cappedSLPips,
          session: state.pendingOrder.session,
          zoneType: state.pendingOrder.zoneType,
          entryTime: bar.t,
          balanceBefore: mt5Balance,
          beActive: false,
        };
        today.trades++;
        mitigated.add(state.pendingOrder.zoneKeyRef);
        notify(
          `⚡ *Order Filled* | #${filled.ticket}\n` +
            `${CONFIG.symbol} ${state.pendingOrder.type.replace("_limit", "").toUpperCase()} | Zone: ${state.pendingOrder.zoneType}\n` +
            `Entry: ${Number(filled.open).toFixed(2)} | SL: ${Number(state.pendingOrder.sl).toFixed(2)} | TP: ${Number(state.pendingOrder.tp).toFixed(2)}\n` +
            `Lot: ${state.pendingOrder.lot} | Session: ${state.pendingOrder.session.toUpperCase()}`,
        );
      } else {
        // Order gone from mt5Orders AND no matching open position.
        // Could be: (a) genuinely cancelled, or (b) filled+SL hit faster than heartbeat.
        // Primary: query MT5 deal history for the exact order ticket.
        // Fallback: infer from balance change if history call fails.
        const orderTicket = String(state.pendingOrder.ticket);
        const since = String(
          (state.pendingOrder.placedAt ?? Math.floor(Date.now() / 1000) - 120) - 10,
        );
        let missedHandled = false;

        try {
          const dealsResp = await sendMT5({ action: "get_recent_deals", since });
          if (dealsResp?.ok && Array.isArray(dealsResp.deals)) {
            // Find the entry deal where DEAL_ORDER matches our pending order ticket
            const entryDeal = dealsResp.deals.find(
              (d) => String(d.order) === orderTicket && d.entry === "in",
            );
            if (entryDeal) {
              // Order filled — find the corresponding close deal via position ID
              const posId = String(entryDeal.position);
              const exitDeal = dealsResp.deals.find(
                (d) => String(d.position) === posId && d.entry === "out",
              );
              if (exitDeal) {
                // Full fill+close cycle confirmed via deal history
                const missedPnl = exitDeal.profit;
                const missedResult = missedPnl > 1 ? "WIN" : missedPnl < -1 ? "LOSS" : "BE";
                log(
                  `⚠️ Heartbeat gap: order #${orderTicket} filled+closed (deal history) | ${missedResult} | P&L: $${missedPnl.toFixed(2)}`,
                );
                today.trades++;
                if (missedResult === "LOSS") {
                  today.losses++;
                  state.consecLosses++;
                } else {
                  state.consecLosses = 0;
                }
                if (mt5Balance > state.peakBal) {
                  state.peakBal = mt5Balance;
                  state.peakBalDate = ds;
                }
                notify(
                  `⚠️ *Missed Trade* | ${missedResult} | P&L: $${missedPnl >= 0 ? "+" : ""}${missedPnl.toFixed(2)}\n` +
                    `Order #${orderTicket} filled+closed between heartbeats\n` +
                    `Trades today: ${today.trades} | Losses today: ${today.losses}`,
                );
                saveState({ ...state, mitigated: [...mitigated] });
              } else {
                log(
                  `⚠️ Order #${orderTicket} entry deal found but no exit — treating as cancelled`,
                );
              }
              missedHandled = true;
            } else {
              log(
                `❌ Pending order #${orderTicket} cancelled or expired (confirmed via deal history)`,
              );
              missedHandled = true;
            }
          }
        } catch (e) {
          log(`⚠️ Deal history lookup failed: ${e.message} — falling back to balance check`);
        }

        // Fallback: if MT5 history call failed, infer from balance change
        if (!missedHandled) {
          const balBefore = state.pendingOrder.balanceBefore ?? state.balance;
          const missedPnl = mt5Balance - balBefore;
          if (Math.abs(missedPnl) > 1) {
            const missedResult = missedPnl > 0 ? "WIN" : "LOSS";
            log(
              `⚠️ Heartbeat gap (balance fallback): order #${orderTicket} | ${missedResult} | P&L: ~$${missedPnl.toFixed(2)}`,
            );
            today.trades++;
            if (missedResult === "LOSS") {
              today.losses++;
              state.consecLosses++;
            } else {
              state.consecLosses = 0;
            }
            if (mt5Balance > state.peakBal) {
              state.peakBal = mt5Balance;
              state.peakBalDate = ds;
            }
            notify(
              `⚠️ *Missed Trade (est.)* | ${missedResult} | P&L: ~$${missedPnl >= 0 ? "+" : ""}${missedPnl.toFixed(2)}\n` +
                `Order #${orderTicket} (balance inference — deal history unavailable)\n` +
                `Trades today: ${today.trades} | Losses today: ${today.losses}`,
            );
            saveState({ ...state, mitigated: [...mitigated] });
          } else {
            log(`❌ Pending order #${orderTicket} cancelled or expired (no balance change)`);
          }
        }
      }
      state.pendingOrder = null;
    } else {
      log(
        `⏳ Pending order: ${state.pendingOrder.type.toUpperCase()} @ ${state.pendingOrder.limitPrice} | ticket #${state.pendingOrder.ticket}`,
      );
    }
  }

  // ═════════════════════════════════════════════════════════════════════════
  // STATE 1 — Manage open trade (breakeven + session close)
  // ═════════════════════════════════════════════════════════════════════════
  if (state.openTrade) {
    const trade = state.openTrade;

    // Breakeven: move SL to entry when floating profit >= 2× SL distance
    if (!trade.beActive) {
      const pos = mt5Positions.find((p) => Number(p.ticket) === trade.ticket);
      if (pos) {
        const floatPips =
          trade.type === "buy"
            ? (pos.cur - trade.entry) / CONFIG.pipSize
            : (trade.entry - pos.cur) / CONFIG.pipSize;
        if (floatPips >= trade.cappedSLPips * CONFIG.breakevenAt) {
          log(
            `🔒 Moving SL to breakeven | entry: ${trade.entry} | float: ${floatPips.toFixed(1)} pips`,
          );
          if (!DRY_RUN) {
            const ok = await moveStopLoss(trade.ticket, trade.entry);
            if (ok) {
              trade.sl = trade.entry;
              trade.beActive = true;
              notify(
                `🔒 *Breakeven Set* | ${CONFIG.symbol} ${trade.type.toUpperCase()} | SL moved to ${trade.entry}`,
              );
            }
          } else {
            trade.sl = trade.entry;
            trade.beActive = true;
          }
        }
      }
    }

    // Open trades are never force-closed at session end — let TP/SL run naturally.
    // Only pending (unfilled) orders get cancelled at 22:30 IST.

    saveState({ ...state, mitigated: [...mitigated] });
    log("Heartbeat END (managing open trade)");
    return;
  }

  // ═════════════════════════════════════════════════════════════════════════
  // STATE 2 — Manage pending order
  // ═════════════════════════════════════════════════════════════════════════
  if (state.pendingOrder) {
    // Cancel at session end
    if (pastSessionClose) {
      log(`🕐 Session end — cancelling pending order #${state.pendingOrder.ticket}`);
      if (!DRY_RUN) await cancelOrder(state.pendingOrder.ticket);
      state.pendingOrder = null;
      notify(`🕐 *Order Cancelled* | Session ended before fill`);
    } else {
      // Check zone mitigation: price closed THROUGH the zone (gap scenario) → cancel
      // Use zone price levels directly — NOT the mitigated set, because the zone
      // was already added to mitigated at placement to prevent re-entry.
      const order = state.pendingOrder;
      const zonePriceBreached =
        order.type === "sell_limit"
          ? bar.c > order.zoneTop // price closed above the entire bear zone
          : bar.c < order.zoneBottom; // price closed below the entire bull zone

      if (zonePriceBreached) {
        log(`⚠️  Zone mitigated — cancelling pending order #${order.ticket}`);
        if (!DRY_RUN) await cancelOrder(order.ticket);
        state.pendingOrder = null;
        notify(`⚠️ *Order Cancelled* | Zone mitigated before fill`);
      }
    }

    saveState({ ...state, mitigated: [...mitigated] });
    log("Heartbeat END (managing pending order)");
    return;
  }

  // ═════════════════════════════════════════════════════════════════════════
  // STATE 3 — Idle: look for a new setup
  // ═════════════════════════════════════════════════════════════════════════

  // Kill switch check
  if (state.accountKilled) {
    log(`🚨 Account killed (${state.killSwitchDate}) — no new trades`);
    saveState({ ...state, mitigated: [...mitigated] });
    return;
  }

  // Monthly stop
  if (state.monthKilled) {
    log(`🛑 Monthly stop active for ${mo} — no new trades`);
    saveState({ ...state, mitigated: [...mitigated] });
    return;
  }

  // Daily limits
  if (today.losses >= CONFIG.maxDailyLosses) {
    log(`🛑 Daily loss limit reached (${today.losses}) — no new trades today`);
    saveState({ ...state, mitigated: [...mitigated] });
    return;
  }
  // FundingPips daily drawdown limit (4% — 1% buffer below their 5% limit)
  const dailyDD = ((today.startBal - mt5Balance) / today.startBal) * 100;
  if (dailyDD >= 4) {
    log(`🛑 Daily DD limit hit — down ${dailyDD.toFixed(2)}% today (limit 4%)`);
    if (!today.dailyDDNotified) {
      today.dailyDDNotified = true;
      notify(
        `🛑 *Daily DD Limit* | Down ${dailyDD.toFixed(2)}% today | Trading paused until tomorrow`,
      );
    }
    saveState({ ...state, mitigated: [...mitigated] });
    return;
  }
  if (today.trades >= CONFIG.maxTradesPerDay) {
    log(`🛑 Daily trade limit reached (${today.trades}) — no new trades today`);
    saveState({ ...state, mitigated: [...mitigated] });
    return;
  }

  // Session filter
  const session = getSession(realNowTs);
  if (session === "offhours") {
    log(`💤 Off-hours (${formatIST(realNowTs)} IST) — no setup scanning`);
    saveState({ ...state, mitigated: [...mitigated] });
    return;
  }
  const isPrescan = session === "prescan";
  if (isPrescan) {
    log(
      `🔭 Pre-scan mode (${formatIST(realNowTs)} IST) — scanning zones, orders start at 12:30 IST`,
    );
  }

  log(
    `🔍 Scanning for setup | Session: ${isPrescan ? "PRESCAN" : session.toUpperCase()} | Bar: ${formatIST(bar.t)} IST`,
  );

  // ── Build analysis windows (same slicing as backtest_v2) ─────────────────
  const i = all.length - 1;
  const m15Win = all.slice(Math.max(0, i - 100), i + 1);
  const h1Win = aggregateCandles(all.slice(Math.max(0, i - 320), i + 1), CONFIG.h1BarsNeeded);
  const h4Win = aggregateCandles(all.slice(Math.max(0, i - 640), i + 1), CONFIG.h4BarsNeeded);

  if (h4Win.length < CONFIG.emaPeriod + 5 || h1Win.length < CONFIG.emaPeriod + 5) {
    log("⚠️  Not enough H4/H1 bars for EMA — skip");
    saveState({ ...state, mitigated: [...mitigated] });
    return;
  }

  // NEWS FILTER — check for high-impact USD/XAU events within the block window
  const newsCheck = await isNewsBlocked();
  if (newsCheck.blocked) {
    log(`📰 NEWS BLOCK — ${newsCheck.reason}`);
    notify(`📰 *News Block* | ${newsCheck.reason} | Skipping setup scan`);
    saveState({ ...state, mitigated: [...mitigated] });
    return;
  }

  // Update mitigation from current bar
  const allFVGs = identifyFVGs(m15Win);
  const allOBs = identifyOrderBlocks(m15Win);
  updateMitigation(bar, [...allFVGs, ...allOBs], mitigated);

  // FILTER 1: Dual HTF bias — H4 AND H1 EMA-20 must agree
  const h4Bias = determineBias(h4Win);
  const h1Bias = determineBias(h1Win);
  if (h4Bias === "unknown" || h1Bias === "unknown" || h4Bias !== h1Bias) {
    log(`❌ Filter 1 FAIL — HTF bias mismatch: H4=${h4Bias} H1=${h1Bias}`);
    saveState({ ...state, mitigated: [...mitigated] });
    return;
  }
  const bias = h4Bias;
  log(`✅ Filter 1 PASS — HTF bias: ${bias.toUpperCase()}`);

  // FILTER 2 REMOVED: M15 EMA bias filter intentionally removed.
  // During pullbacks into demand/supply zones, M15 EMA reads against HTF direction
  // blocking valid entries. H4+H1 dual bias from Filter 1 is sufficient confluence.
  // Backtest result: +144.57% (2025) vs +125.90% with filter — all 6 years profitable.

  // FILTER 3: Unmitigated aligned zones exist
  const allActiveZones = getActiveZones(m15Win, bias, mitigated);
  // Also exclude zones Claude already rejected today (day-scoped, resets at midnight)
  const activeZones = allActiveZones.filter((z) => !today.rejectedZones.includes(zoneKey(z)));
  if (activeZones.length === 0) {
    log(`❌ Filter 3 FAIL — No active unmitigated ${bias} zones`);
    saveState({ ...state, mitigated: [...mitigated] });
    return;
  }
  log(`✅ Filter 3 PASS — ${activeZones.length} active ${bias} zone(s)`);

  // FILTER 4 REMOVED: Zone rejection confirmation removed.
  // For limit orders, the limit fills automatically when price reaches the zone —
  // no prior rejection bar needed. Backtest over 6 years: +615% vs +396% with filter.

  // FILTER 5 REMOVED: Confirmation bar direction check removed along with Filter 4.

  // FILTER 6: ATR(14) ≥ 10 pips — skip low-volatility chop where zones fail
  // Uses proper True Range ATR (same as backtest_v2) including gap detection
  const atrPips = calculateATR(m15Win, 14);
  const atr = atrPips * CONFIG.pipSize;
  if (atrPips < 10) {
    log(`❌ Filter 4 FAIL — ATR ${atrPips.toFixed(1)} pips < 10 pip minimum (low volatility)`);
    saveState({ ...state, mitigated: [...mitigated] });
    return;
  }
  log(`✅ Filter 4 PASS — ATR ${atrPips.toFixed(1)} pips`);

  // All filters passed — select best zone (closest to current price)
  const poi = activeZones.sort((a, b) => {
    const da = Math.abs(bar.c - getLimitPrice(a, bias));
    const db = Math.abs(bar.c - getLimitPrice(b, bias));
    return da - db;
  })[0];

  const limitPrice = getLimitPrice(poi, bias);
  const slBuffer = 3 * CONFIG.pipSize;
  const smartSL = bias === "bullish" ? poi.bottom - slBuffer : poi.top + slBuffer;
  const slPips = Math.abs(limitPrice - smartSL) / CONFIG.pipSize;
  // Dynamic max SL = ATR(14) × maxSLAtrMultiplier — scales with volatility
  const dynamicMaxSL = Math.round(atrPips * CONFIG.maxSLAtrMultiplier);
  const cappedSLPips = Math.min(dynamicMaxSL, Math.max(CONFIG.minSLPips, slPips));

  // Risk = riskPercent % of live MT5 balance (scales with account size)
  // e.g. $100k × 0.75% = $750 risk per trade
  const riskAmount = mt5Balance * CONFIG.riskPercent;
  const pipValuePerLot = 100 * CONFIG.pipSize;
  const lot = Math.max(
    0.01,
    Math.round((riskAmount / (cappedSLPips * pipValuePerLot)) * 100) / 100,
  );

  const sl =
    bias === "bullish"
      ? limitPrice - cappedSLPips * CONFIG.pipSize
      : limitPrice + cappedSLPips * CONFIG.pipSize;

  // Dynamic TP: opposing H1 zone at ≥ 1:2 RR, fallback 1:3 static
  // fixedTP: SL distance × 3 in price units (cappedSLPips × pipSize gives price distance)
  const dynTP = findDynamicTP(limitPrice, bias, h1Win, cappedSLPips, mitigated);
  const fixedTP = cappedSLPips * CONFIG.pipSize * 3;
  const tp =
    dynTP !== null ? dynTP : bias === "bullish" ? limitPrice + fixedTP : limitPrice - fixedTP;

  const tpType =
    dynTP !== null
      ? `Dynamic H1 (1:${(Math.abs(tp - limitPrice) / (cappedSLPips * CONFIG.pipSize)).toFixed(1)})`
      : "Fixed 1:3";
  const orderType = bias === "bullish" ? "buy_limit" : "sell_limit";
  const zoneLabel = poi.type.includes("ob")
    ? poi.type.includes("bull")
      ? "Bull OB"
      : "Bear OB"
    : poi.type.includes("bull")
      ? "Bull FVG"
      : "Bear FVG";

  log(`\n🎯 SETUP FOUND`);
  log(`   Direction : ${bias.toUpperCase()}`);
  log(`   Zone      : ${zoneLabel} [${poi.bottom.toFixed(5)} – ${poi.top.toFixed(5)}]`);
  log(`   Entry     : ${limitPrice.toFixed(5)} (limit)`);
  log(`   SL        : ${sl.toFixed(5)} (${cappedSLPips.toFixed(1)} pips)`);
  log(`   TP        : ${tp.toFixed(5)} — ${tpType}`);
  log(`   Lot       : ${lot}  |  Risk: $${riskAmount}`);
  log(`   Session   : ${session.toUpperCase()}`);

  if (DRY_RUN) {
    log("   [DRY-RUN] — order NOT placed");
    saveState({ ...state, mitigated: [...mitigated] });
    return;
  }

  // Pre-scan: log the setup but don't place the order
  if (isPrescan) {
    const nowIST2 = getISTMinutes(Math.floor(Date.now() / 1000));
    const nextOpen = nowIST2 < 750 ? "12:30 PM IST (London)" : "5:30 PM IST (New York)";
    log(`🔭 [PRE-SCAN] Setup identified — order will be placed at ${nextOpen}`);
    notify(
      `🔭 *Pre-Scan Setup* | ${bias.toUpperCase()} ${CONFIG.symbol}\n` +
        `Zone: ${zoneLabel} | Entry: ${limitPrice.toFixed(2)} | SL: ${sl.toFixed(2)} | TP: ${tp.toFixed(2)}\n` +
        `⏰ Trading opens at ${nextOpen}`,
    );
    saveState({ ...state, mitigated: [...mitigated] });
    return;
  }

  // ── Claude confirmation ───────────────────────────────────────────────────
  const confirmation = await askClaudeConfirmation(
    {
      bias,
      zoneLabel,
      zoneBottom: poi.bottom,
      zoneTop: poi.top,
      limitPrice,
      sl,
      tp,
      cappedSLPips,
      tpType,
      session,
      atr,
      riskAmount,
      balance: mt5Balance,
      tradesToday: today.trades,
    },
    state,
  );

  if (!confirmation.approved) {
    log(`🤖 Claude REJECTED trade — ${confirmation.reason}`);
    notify(
      `🤖 *Claude Rejected Trade* | ${zoneLabel} ${bias.toUpperCase()} | ${confirmation.reason}`,
    );
    // Block zone for today only (resets at midnight) — not permanent mitigation,
    // so the same zone can be traded again tomorrow if conditions improve.
    today.rejectedZones.push(zoneKey(poi));
    saveState({ ...state, mitigated: [...mitigated] });
    return;
  }
  log(`🤖 Claude APPROVED trade — ${confirmation.reason}`);

  // Place limit order in MT5
  const ticket = await placeOrder(CONFIG.symbol, orderType, lot, limitPrice, sl, tp);
  log(`✅ Limit order placed | ticket #${ticket}`);

  // Mark zone as mitigated immediately so the bot never re-enters the same zone
  // even if this order gets cancelled (session end, Claude veto, etc.)
  mitigated.add(zoneKey(poi));

  state.pendingOrder = {
    ticket,
    type: orderType,
    limitPrice,
    sl,
    tp,
    lot,
    cappedSLPips,
    session,
    zoneKeyRef: zoneKey(poi),
    zoneType: poi.type,
    zoneTop: poi.top,
    zoneBottom: poi.bottom,
    setupBar: bar.t,
    balanceBefore: mt5Balance, // fallback: detect fill+close via balance change
    placedAt: Math.floor(Date.now() / 1000), // unix ts — used to query MT5 deal history
  };

  const rrRatio = (Math.abs(tp - limitPrice) / (cappedSLPips * CONFIG.pipSize)).toFixed(1);
  notify(
    `⏳ *Limit Order Placed* | #${ticket}\n` +
      `${CONFIG.symbol} ${bias.toUpperCase()} | Zone: ${zoneLabel}\n` +
      `Entry: ${limitPrice.toFixed(2)} | SL: ${sl.toFixed(2)} | TP: ${tp.toFixed(2)}\n` +
      `RR: 1:${rrRatio} | SL: ${cappedSLPips.toFixed(1)} pips | Lot: ${lot} | Risk: $${riskAmount.toFixed(0)}\n` +
      `Session: ${session.toUpperCase()} | TP Type: ${tpType}\n` +
      `🤖 ${confirmation.reason}`,
  );

  saveState({ ...state, mitigated: [...mitigated] });
  log("Heartbeat END");
}

// ─── ENTRY POINT ──────────────────────────────────────────────────────────────

if (MANAGE_ONLY) {
  manageOnly().catch((err) => {
    log(`❌ [manage-only] FATAL: ${err.message}`);
    process.exit(1);
  });
} else {
  heartbeat().catch((err) => {
    log(`❌ FATAL: ${err.message}`);
    console.error(err);
    process.exit(1);
  });
}
