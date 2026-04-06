/**
 * telegram_bot.js — Interactive Telegram Bot for OpenClaw
 *
 * Polls Telegram every minute for messages from the owner and handles:
 *   - Status: "status", "how's my trade", "what's happening"
 *   - Setups:  "any setups?", "what zones are active"
 *   - Config:  "change minDisplacementPips to 25", "set risk to 1%"
 *   - Trade:   "buy 0.1 lot", "sell XAUUSD now", "close my trade"
 *   - General: anything else → Claude answers conversationally
 *
 * Schedule via Task Scheduler every 1 minute (alongside manage-only).
 * Usage: node telegram_bot.js
 */

import fs from "fs";
import https from "https";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, "../../data");

const STATE_FILE = path.join(DATA_DIR, "live_state.json");
const CONFIG_FILE = path.join(DATA_DIR, "live_config.json");
const TRADES_FILE = path.join(DATA_DIR, "live_trades.json");
const LOG_FILE = path.join(DATA_DIR, "live_trader.log");
const OFFSET_FILE = path.join(DATA_DIR, "tg_bot_offset.json");
const SECRETS_FILE = path.join(DATA_DIR, "secrets.json");
const LESSONS_FILE = path.join(DATA_DIR, "trading_lessons.md");
const LESSONS_PENDING_FILE = path.join(DATA_DIR, "trading_lessons_pending.md");

// MT5 file bridge paths
const MT5_COMMON =
  process.env.MT5_COMMON_PATH ||
  "C:\\Users\\Administrator\\AppData\\Roaming\\MetaQuotes\\Terminal\\Common\\Files";
const CMD_FILE = path.join(MT5_COMMON, "openclaw_cmd.json");
const RSP_FILE = path.join(MT5_COMMON, "openclaw_rsp.json");
const LOCK_FILE = path.join(MT5_COMMON, "openclaw_lock");
const POLL_MS = 200;
const TIMEOUT_MS = 12000;
const LOCK_WAIT_MS = 8000;

// ── Credentials ───────────────────────────────────────────────────────────────
let ANTHROPIC_API_KEY = "";
try {
  ANTHROPIC_API_KEY = JSON.parse(fs.readFileSync(SECRETS_FILE, "utf8")).ANTHROPIC_API_KEY || "";
} catch {
  /* no secrets */
}

const BOT_TOKEN =
  process.env.TELEGRAM_BOT_TOKEN || "8061191257:AAE32UIlpj_R76WjvQVpIZgPzTDN1NiNCZI";
const CHAT_ID = String(process.env.TELEGRAM_CHAT_ID || "1098155402");

// ── Helpers ───────────────────────────────────────────────────────────────────
function loadJSON(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}
function saveJSON(file, data) {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2), "utf8");
}

// ── Telegram ──────────────────────────────────────────────────────────────────
function telegramRequest(method, params = {}) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(params);
    const req = https.request(
      {
        hostname: "api.telegram.org",
        path: `/bot${BOT_TOKEN}/${method}`,
        method: "POST",
        headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
      },
      (res) => {
        let d = "";
        res.on("data", (c) => (d += c));
        res.on("end", () => {
          try {
            resolve(JSON.parse(d));
          } catch {
            reject(new Error("Bad TG response"));
          }
        });
      },
    );
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

function sendTelegram(text) {
  return telegramRequest("sendMessage", { chat_id: CHAT_ID, text, parse_mode: "Markdown" });
}

function answerCallback(callbackQueryId, text) {
  return telegramRequest("answerCallbackQuery", { callback_query_id: callbackQueryId, text });
}

// ── MT5 Bridge ────────────────────────────────────────────────────────────────
async function acquireLock() {
  const deadline = Date.now() + LOCK_WAIT_MS;
  while (Date.now() < deadline) {
    try {
      fs.writeFileSync(LOCK_FILE, String(process.pid), { flag: "wx" });
      return;
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  try {
    fs.writeFileSync(LOCK_FILE, String(process.pid), "utf8");
  } catch {}
}
function releaseLock() {
  try {
    fs.unlinkSync(LOCK_FILE);
  } catch {}
}

async function sendMT5(payload) {
  await acquireLock();
  try {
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
          reject(new Error("MT5 timeout"));
          return;
        }
        if (fs.existsSync(RSP_FILE)) {
          clearInterval(iv);
          try {
            const raw = fs.readFileSync(RSP_FILE, "utf8");
            fs.unlinkSync(RSP_FILE);
            resolve(JSON.parse(raw));
          } catch (e) {
            reject(e);
          }
        }
      }, POLL_MS);
    });
  } finally {
    releaseLock();
  }
}

async function getMT5Status() {
  try {
    const [bal, pos, orders] = await Promise.all([
      sendMT5({ action: "balance" }),
      sendMT5({ action: "get_open_trades" }),
      sendMT5({ action: "get_orders" }),
    ]);
    return { balance: bal, positions: pos.trades || [], orders: orders.orders || [] };
  } catch (e) {
    return { error: e.message };
  }
}

async function placeMT5Trade(symbol, type, lot, sl, tp) {
  return sendMT5({
    action: "place_trade",
    symbol,
    type,
    lot: String(lot),
    sl: String(sl),
    tp: String(tp),
  });
}

async function closeMT5Trade(ticket) {
  return sendMT5({ action: "close_trade", ticket: String(ticket) });
}

// ── Claude brain ──────────────────────────────────────────────────────────────
async function askClaude(userMessage, context) {
  if (!ANTHROPIC_API_KEY)
    return {
      intent: "GENERAL",
      reply: "No API key configured — I can't think right now!",
      action: null,
    };

  const recentTrades = loadJSON(TRADES_FILE, []).slice(-10);
  const recentSummary = recentTrades.length
    ? recentTrades
        .map((t) => `${t.date} ${t.type?.toUpperCase()} ${t.zoneType} → ${t.result} $${t.pnl}`)
        .join("\n")
    : "No trades yet.";

  const logTail = (() => {
    try {
      const lines = fs.readFileSync(LOG_FILE, "utf8").split("\n").filter(Boolean);
      return lines.slice(-20).join("\n");
    } catch {
      return "No log yet.";
    }
  })();

  const liveConfig = loadJSON(CONFIG_FILE, {});
  const state = loadJSON(STATE_FILE, {});

  const prompt = `You are the AI brain of an autonomous XAUUSD trading bot called OpenClaw. The owner just sent you a Telegram message. Respond conversationally AND return a structured action if needed.

OWNER MESSAGE: "${userMessage}"

CURRENT BOT STATE:
- Balance: $${context.balance?.toFixed(2) ?? "?"}
- Open trade: ${context.openTrade ? JSON.stringify(context.openTrade) : "None"}
- Pending order: ${context.pendingOrder ? JSON.stringify(context.pendingOrder) : "None"}
- Consecutive losses: ${state.consecLosses ?? 0}
- Month killed: ${state.monthKilled ?? false}
- Account killed: ${state.accountKilled ?? false}

LIVE MT5:
- Positions: ${JSON.stringify(context.mt5Positions)}
- Pending orders: ${JSON.stringify(context.mt5Orders)}

LIVE CONFIG OVERRIDES:
${JSON.stringify(liveConfig, null, 2)}

RECENT TRADES:
${recentSummary}

RECENT LOG (last 20 lines):
${logTail}

Respond in this EXACT JSON format (nothing else):
{
  "intent": "STATUS|PLACE_TRADE|CLOSE_TRADE|CONFIG_CHANGE|GENERAL",
  "reply": "Your Telegram reply message (use Markdown, be concise and friendly)",
  "action": null
}

For PLACE_TRADE, action must be: { "symbol": "XAUUSD", "type": "buy|sell", "lot": 0.1, "sl": 0.0, "tp": 0.0 }
For CLOSE_TRADE, action must be: { "ticket": 12345 } (use ticket from open positions above, or 0 to close all)
For CONFIG_CHANGE, action must be: { "param": "paramName", "value": 123 }
For STATUS and GENERAL, action is null.

Rules:
- Be direct and helpful. The owner is monitoring a live prop-firm challenge.
- For STATUS: summarise balance, open trade P&L, and last few log lines.
- For PLACE_TRADE: only proceed if the owner gave clear direction. Use current bid as approximate price.
- For CONFIG_CHANGE: confirm the change in your reply.
- For GENERAL: answer the question using the context above.`;

  return new Promise((resolve) => {
    const body = JSON.stringify({
      model: "claude-sonnet-4-6",
      max_tokens: 600,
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
            const text = JSON.parse(d).content?.[0]?.text || "{}";
            // Strip markdown code fences if Claude wrapped the JSON
            const clean = text.replace(/^```json\n?|^```\n?|\n?```$/g, "").trim();
            resolve(JSON.parse(clean));
          } catch {
            resolve({
              intent: "GENERAL",
              reply: "I had trouble thinking — try again!",
              action: null,
            });
          }
        });
      },
    );
    req.on("error", () =>
      resolve({ intent: "GENERAL", reply: "Claude API error — try again!", action: null }),
    );
    req.write(body);
    req.end();
  });
}

// ── Action executor ───────────────────────────────────────────────────────────
async function executeAction(intent, action, context) {
  if (!action) return null;

  if (intent === "PLACE_TRADE") {
    try {
      const r = await placeMT5Trade(action.symbol, action.type, action.lot, action.sl, action.tp);
      if (r.ok) return `✅ Trade placed! Ticket #${r.ticket} @ ${r.price}`;
      return `❌ Trade failed: ${r.msg || r.retcode}`;
    } catch (e) {
      return `❌ MT5 error: ${e.message}`;
    }
  }

  if (intent === "CLOSE_TRADE") {
    try {
      const tickets = action.ticket ? [action.ticket] : context.mt5Positions.map((p) => p.ticket);
      const results = [];
      for (const tk of tickets) {
        const r = await closeMT5Trade(tk);
        results.push(r.ok ? `✅ Closed #${tk}` : `❌ Failed #${tk}`);
      }
      return results.join("\n");
    } catch (e) {
      return `❌ MT5 error: ${e.message}`;
    }
  }

  if (intent === "CONFIG_CHANGE") {
    const cfg = loadJSON(CONFIG_FILE, {});
    cfg[action.param] = action.value;
    saveJSON(CONFIG_FILE, cfg);
    return `✅ Config updated: \`${action.param}\` = ${action.value}`;
  }

  return null;
}

// ── Process one batch of updates ──────────────────────────────────────────────
async function processUpdates(updates) {
  // Fetch MT5 context once if there are any regular messages
  const hasMessages = updates.some((u) => u.message);
  const mt5 = hasMessages ? await getMT5Status() : null;
  const state = hasMessages ? loadJSON(STATE_FILE, {}) : null;
  const context = hasMessages
    ? {
        balance: mt5.balance?.balance,
        openTrade: state.openTrade,
        pendingOrder: state.pendingOrder,
        mt5Positions: mt5.positions || [],
        mt5Orders: mt5.orders || [],
      }
    : null;

  for (const update of updates) {
    // ── Inline button callbacks (lesson approve / discard) ──────────────────
    const cb = update.callback_query;
    if (cb && String(cb.message?.chat?.id) === CHAT_ID) {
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
          await answerCallback(cb.id, "✅ Lessons approved!").catch(() => {});
          await sendTelegram(
            "✅ *Trading lessons approved* — Claude will apply new rules from next trade",
          );
        } catch {
          await answerCallback(cb.id, "Error — check logs").catch(() => {});
        }
      } else if (cb.data === "discard_lessons") {
        try {
          if (fs.existsSync(LESSONS_PENDING_FILE)) fs.unlinkSync(LESSONS_PENDING_FILE);
          await answerCallback(cb.id, "❌ Lessons discarded").catch(() => {});
          await sendTelegram("❌ *Trading lessons discarded* — current rules unchanged");
        } catch {
          await answerCallback(cb.id, "Already discarded").catch(() => {});
        }
      }
      continue;
    }

    // ── Regular messages ────────────────────────────────────────────────────
    const msg = update.message;
    if (!msg || String(msg.chat?.id) !== CHAT_ID) continue;

    const text = (msg.text || "").trim();
    if (!text) continue;

    console.log(`📩 "${text}"`);

    // Typing indicator
    telegramRequest("sendChatAction", { chat_id: CHAT_ID, action: "typing" }).catch(() => {});

    // Ask Claude to parse intent + generate reply
    const result = await askClaude(text, context);

    // Execute any action
    const actionResult = await executeAction(result.intent, result.action, context);

    // Build final reply
    const finalReply = actionResult ? `${result.reply}\n\n${actionResult}` : result.reply;

    await sendTelegram(finalReply);
    console.log(`💬 Replied: ${finalReply.slice(0, 80)}...`);
  }
}

// ── Main: long-poll loop for ~55 s then exit (Task Scheduler re-launches every 1 min) ──
async function main() {
  const offsetData = loadJSON(OFFSET_FILE, { offset: 0 });
  let offset = offsetData.offset;

  const deadline = Date.now() + 55_000; // exit before next scheduled instance

  while (Date.now() < deadline) {
    // Long-poll: Telegram holds the connection open until a message arrives or timeout fires
    const remaining = Math.max(1, Math.floor((deadline - Date.now()) / 1000));
    const pollTimeout = Math.min(25, remaining); // max 25 s per Telegram guidelines

    let updatesResult;
    try {
      updatesResult = await telegramRequest("getUpdates", {
        offset,
        timeout: pollTimeout,
        allowed_updates: ["message", "callback_query"],
      });
    } catch (err) {
      console.error("Telegram getUpdates failed:", err.message);
      break;
    }

    if (!updatesResult.ok) break;

    if (updatesResult.result?.length) {
      // Advance offset first so a crash doesn't re-process the same update
      offset = updatesResult.result[updatesResult.result.length - 1].update_id + 1;
      saveJSON(OFFSET_FILE, { offset });
      await processUpdates(updatesResult.result);
    }
  }

  saveJSON(OFFSET_FILE, { offset });
}

main().catch((err) => {
  console.error("❌ telegram_bot.js failed:", err.message);
  process.exit(1);
});
