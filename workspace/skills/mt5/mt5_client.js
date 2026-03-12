/**
 * mt5_client.js — OpenClaw MT5 Bridge (File-based v5)
 *
 * Writes a JSON command file to the MT5 Common folder.
 * The MT5 EA reads it, processes it, and writes a response file.
 * This approach is 100% reliable — no TCP port conflicts or timing issues.
 *
 * MT5 Common Folder (Windows): C:\Users\<user>\AppData\Roaming\MetaQuotes\Terminal\Common\Files\
 *
 * Usage: node mt5_client.js <command> [options]
 */
import fs from "fs";
import os from "os";
import path from "path";

// MT5 common files folder — shared across all MT5 terminals
const MT5_COMMON =
  process.env.MT5_COMMON_PATH ||
  path.join(os.homedir(), "AppData", "Roaming", "MetaQuotes", "Terminal", "Common", "Files");

const CMD_FILE = path.join(MT5_COMMON, "openclaw_cmd.json");
const RSP_FILE = path.join(MT5_COMMON, "openclaw_rsp.json");
const POLL_MS = 200; // check for response every 200ms
const TIMEOUT_MS = 15000; // give up after 15s

function parseArgs(args) {
  const result = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith("--")) {
      const key = args[i].slice(2);
      result[key] = args[i + 1] || true;
      i++;
    }
  }
  return result;
}

async function sendCommand(payload) {
  // Clean up any stale response file
  try {
    fs.unlinkSync(RSP_FILE);
  } catch {
    /* no old file, that's fine */
  }

  // Write the command file
  fs.writeFileSync(CMD_FILE, JSON.stringify(payload), "utf8");

  // Poll for the response file
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const interval = setInterval(() => {
      if (Date.now() - start > TIMEOUT_MS) {
        clearInterval(interval);
        try {
          fs.unlinkSync(CMD_FILE);
        } catch {}
        reject(
          new Error("MT5 did not respond in time. Is the EA attached with AutoTrading enabled?"),
        );
        return;
      }
      if (fs.existsSync(RSP_FILE)) {
        clearInterval(interval);
        try {
          const raw = fs.readFileSync(RSP_FILE, "utf8");
          fs.unlinkSync(RSP_FILE);
          resolve(JSON.parse(raw));
        } catch (e) {
          reject(new Error("Failed to parse MT5 response: " + e.message));
        }
      }
    }, POLL_MS);
  });
}

async function main() {
  const [, , command, ...rest] = process.argv;
  const args = parseArgs(rest);

  let payload = { action: command || "balance" };

  if (command === "get_candles") {
    payload.symbol = args.symbol || "XAUUSD";
    payload.timeframe = args.timeframe || "M15";
    payload.count = args.count || "30";
  } else if (command === "place_trade") {
    payload.symbol = args.symbol || "XAUUSD";
    payload.type = args.type || "buy";
    payload.lot = args.lot || "0.01";
    payload.price = args.price || "";
    payload.sl = args.sl || "0";
    payload.tp = args.tp || "0";
  } else if (command === "move_sl") {
    payload.ticket = args.ticket;
    payload.sl = args.sl;
  } else if (command === "close_trade") {
    payload.ticket = args.ticket;
  } else if (command === "get_orders") {
    // payload is just { action: 'get_orders' }
  } else if (command === "cancel_order") {
    payload.ticket = args.ticket;
  }

  try {
    const result = await sendCommand(payload);
    console.log(JSON.stringify(result, null, 2));
  } catch (err) {
    console.error(JSON.stringify({ error: err.message }));
    process.exit(1);
  }
}

main();
