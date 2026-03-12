/**
 * telegram_notify.js — ClawdBot Telegram Trade Alerts
 * Sends a message to the owner's Telegram using the Bot API (free, no SDK needed).
 *
 * Usage: node telegram_notify.js "Your message here"
 */
import https from "https";

const BOT_TOKEN =
  process.env.TELEGRAM_BOT_TOKEN || "8061191257:AAE32UIlpj_R76WjvQVpIZgPzTDN1NiNCZI";
const CHAT_ID = process.env.TELEGRAM_CHAT_ID || "1098155402";

const message = process.argv.slice(2).join(" ");
if (!message) {
  console.error('Usage: node telegram_notify.js "Your message"');
  process.exit(1);
}

const body = JSON.stringify({ chat_id: CHAT_ID, text: message, parse_mode: "Markdown" });
const options = {
  hostname: "api.telegram.org",
  path: `/bot${BOT_TOKEN}/sendMessage`,
  method: "POST",
  headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
};

const req = https.request(options, (res) => {
  let data = "";
  res.on("data", (chunk) => (data += chunk));
  res.on("end", () => {
    const result = JSON.parse(data);
    if (result.ok) {
      console.log("Message sent successfully.");
    } else {
      console.error("Telegram error:", result.description);
      process.exit(1);
    }
  });
});

req.on("error", (err) => {
  console.error("Network error:", err.message);
  process.exit(1);
});
req.write(body);
req.end();
