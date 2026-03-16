/**
 * telegram_listener.js — Telegram YES/NO Approval Handler
 *
 * Polls Telegram for your reply to strategy suggestions.
 * Run every 2 minutes via Task Scheduler.
 *
 * - If you reply YES → applies the pending CONFIG change
 * - If you reply NO  → discards the pending change
 * - Sends confirmation back to Telegram either way
 *
 * Usage: node telegram_listener.js
 *
 * Files read/written:
 *   workspace/data/pending_change.json  — suggestion from trade_analyzer.js
 *   workspace/data/live_config.json     — active CONFIG overrides (updated on YES)
 *   workspace/data/change_log.json      — history of all approved/rejected changes
 *   workspace/data/tg_offset.json       — last processed Telegram update ID
 */

import fs from "fs";
import https from "https";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, "../../data");

const PENDING_FILE = path.join(DATA_DIR, "pending_change.json");
const CONFIG_FILE = path.join(DATA_DIR, "live_config.json");
const CHANGE_LOG = path.join(DATA_DIR, "change_log.json");
const OFFSET_FILE = path.join(DATA_DIR, "tg_offset.json");

const BOT_TOKEN =
  process.env.TELEGRAM_BOT_TOKEN || "8061191257:AAE32UIlpj_R76WjvQVpIZgPzTDN1NiNCZI";
const CHAT_ID = String(process.env.TELEGRAM_CHAT_ID || "1098155402");

// ─── HELPERS ──────────────────────────────────────────────────────────────────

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

function telegramRequest(method, params = {}) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(params);
    const req = https.request(
      {
        hostname: "api.telegram.org",
        path: `/bot${BOT_TOKEN}/${method}`,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
        },
      },
      (res) => {
        let d = "";
        res.on("data", (c) => (d += c));
        res.on("end", () => {
          try {
            resolve(JSON.parse(d));
          } catch {
            reject(new Error("Bad Telegram response"));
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
  return telegramRequest("sendMessage", {
    chat_id: CHAT_ID,
    text,
    parse_mode: "Markdown",
  });
}

// ─── APPLY CHANGE ─────────────────────────────────────────────────────────────

function applyChange(pending) {
  // Load current live_config.json (or empty object)
  const liveConfig = loadJSON(CONFIG_FILE, {});

  // Convert value to correct type (number if possible, else string/bool)
  let newValue = pending.suggested;
  if (!isNaN(Number(newValue))) newValue = Number(newValue);
  else if (newValue === "true") newValue = true;
  else if (newValue === "false") newValue = false;

  liveConfig[pending.param] = newValue;
  saveJSON(CONFIG_FILE, liveConfig);

  // Append to change log
  const log = loadJSON(CHANGE_LOG, []);
  log.push({
    timestamp: new Date().toISOString(),
    param: pending.param,
    oldValue: pending.current,
    newValue,
    reason: pending.reason,
    confidence: pending.confidence,
    tradeStats: pending.stats,
    status: "approved",
  });
  saveJSON(CHANGE_LOG, log);

  console.log(`✅ Applied: ${pending.param} = ${newValue}`);
}

function rejectChange(pending) {
  // Log the rejection
  const log = loadJSON(CHANGE_LOG, []);
  log.push({
    timestamp: new Date().toISOString(),
    param: pending.param,
    oldValue: pending.current,
    suggestedValue: pending.suggested,
    reason: pending.reason,
    status: "rejected",
  });
  saveJSON(CHANGE_LOG, log);

  console.log(`❌ Rejected: ${pending.param} suggestion discarded`);
}

// ─── MAIN ──────────────────────────────────────────────────────────────────────

async function main() {
  // If no pending change, nothing to do
  if (!fs.existsSync(PENDING_FILE)) {
    console.log("No pending changes — nothing to listen for.");
    return;
  }

  const pending = loadJSON(PENDING_FILE, {});
  if (!pending.param || pending.status !== "pending") {
    console.log("No active pending change.");
    return;
  }

  console.log(`⏳ Waiting for YES/NO on: ${pending.param} → ${pending.suggested}`);

  // Get last processed update ID
  const offsetData = loadJSON(OFFSET_FILE, { offset: 0 });
  let offset = offsetData.offset;

  // Fetch new Telegram updates
  let updatesResult;
  try {
    updatesResult = await telegramRequest("getUpdates", {
      offset,
      timeout: 5,
      allowed_updates: ["message"],
    });
  } catch (err) {
    console.error("❌ Telegram getUpdates failed:", err.message);
    return;
  }

  if (!updatesResult.ok || !updatesResult.result?.length) {
    console.log("No new Telegram messages.");
    return;
  }

  let applied = false;

  for (const update of updatesResult.result) {
    // Always advance offset so we don't re-process
    offset = update.update_id + 1;

    const msg = update.message;
    if (!msg) continue;

    // Only process messages from the owner's chat
    if (String(msg.chat?.id) !== CHAT_ID) continue;

    const text = (msg.text || "").trim().toUpperCase();
    console.log(`📩 Received: "${msg.text}"`);

    if (text === "YES") {
      applyChange(pending);

      // Remove pending file
      fs.unlinkSync(PENDING_FILE);
      applied = true;

      await sendTelegram(
        `✅ *Change Applied*\n\n` +
          `\`${pending.param}\` changed: ${pending.current} → *${pending.suggested}*\n\n` +
          `_Reason: ${pending.reason}_\n\n` +
          `The bot will use the new setting on its next heartbeat.`,
      );
      console.log("✅ Change applied and confirmed via Telegram.");
      break;
    } else if (text === "NO") {
      rejectChange(pending);

      // Remove pending file
      fs.unlinkSync(PENDING_FILE);
      applied = true;

      await sendTelegram(
        `❌ *Change Rejected*\n\n` +
          `Suggestion for \`${pending.param}\` discarded.\n` +
          `Current value *${pending.current}* remains unchanged.`,
      );
      console.log("❌ Change rejected.");
      break;
    } else {
      console.log(`   Ignored (not YES/NO): "${msg.text}"`);
    }
  }

  if (!applied) {
    console.log("No YES/NO reply found in new messages.");
  }

  // Save updated offset
  saveJSON(OFFSET_FILE, { offset });
}

main().catch((err) => {
  console.error("❌ Listener failed:", err.message);
  process.exit(1);
});
