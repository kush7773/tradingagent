/**
 * whatsapp_notify.js — WhatsApp backup notifier using Baileys (WhatsApp Web)
 *
 * First run : QR code appears in terminal — scan with your phone to link
 * Later runs: reuses saved auth session, sends message and exits automatically
 *
 * Usage: node whatsapp_notify.js "+919876543210" "Your message here"
 * Auth  : workspace/data/wa_auth/  (VPS-only, never committed)
 */

import path from "path";
import { fileURLToPath } from "url";
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
} from "@whiskeysockets/baileys";
import pino from "pino";
import qrcode from "qrcode-terminal";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const AUTH_DIR = path.join(__dirname, "../../data/wa_auth");

const phone = process.argv[2];
const message = process.argv.slice(3).join(" ");

if (!phone || !message) {
  console.error('Usage: node whatsapp_notify.js "+91XXXXXXXXXX" "message"');
  process.exit(1);
}

// Convert +91XXXXXXXXXX → 91XXXXXXXXXX@s.whatsapp.net
const jid = phone.replace(/\D/g, "") + "@s.whatsapp.net";

async function main() {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    auth: state,
    logger: pino({ level: "silent" }),
    connectTimeoutMs: 30000,
    defaultQueryTimeoutMs: 20000,
    markOnlineOnConnect: false,
  });

  sock.ev.on("creds.update", saveCreds);

  let sent = false;

  sock.ev.on("connection.update", async ({ connection, lastDisconnect, qr }) => {
    if (qr) {
      console.log("\n📱 Scan this QR code with WhatsApp (Linked Devices → Link a Device):\n");
      qrcode.generate(qr, { small: true });
    }
    if (connection === "open" && !sent) {
      sent = true;
      try {
        await sock.sendMessage(jid, { text: message });
        console.log("✅ WhatsApp sent");
      } catch (e) {
        console.error("❌ Send failed:", e.message);
      }
      setTimeout(() => process.exit(0), 2000);
    }

    if (connection === "close") {
      const code = lastDisconnect?.error?.output?.statusCode;
      if (code === DisconnectReason.loggedOut) {
        console.error("❌ WhatsApp session expired — delete wa_auth/ and re-scan QR");
        process.exit(1);
      }
      if (sent) process.exit(0);
    }
  });

  // Safety exit after 60s (covers QR scan + send time)
  setTimeout(() => {
    if (!sent) console.error("⏱ WhatsApp timeout — no connection");
    process.exit(sent ? 0 : 1);
  }, 60000);
}

main().catch((e) => {
  console.error("WhatsApp error:", e.message);
  process.exit(1);
});
