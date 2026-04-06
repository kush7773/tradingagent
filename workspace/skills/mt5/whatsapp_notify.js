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

// If second arg looks like a group JID (contains @g.us) use it directly,
// otherwise treat as phone number → 91XXXXXXXXXX@s.whatsapp.net
const jid = phone.includes("@g.us") ? phone : phone.replace(/\D/g, "") + "@s.whatsapp.net";

async function connect() {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    auth: state,
    logger: pino({ level: "silent" }),
    connectTimeoutMs: 60000,
    defaultQueryTimeoutMs: 30000,
    markOnlineOnConnect: false,
    browser: ["OpenClaw Bot", "Chrome", "1.0.0"],
  });

  sock.ev.on("creds.update", saveCreds);

  return new Promise((resolve, reject) => {
    let sent = false;
    let reconnecting = false;

    sock.ev.on("connection.update", async ({ connection, lastDisconnect, qr, isNewLogin }) => {
      if (qr) {
        console.log("\n📱 Scan this QR code with WhatsApp (Linked Devices → Link a Device):\n");
        qrcode.generate(qr, { small: true });
        console.log("\nWaiting for scan...");
      }

      if (isNewLogin) {
        console.log("✅ QR scanned — completing login...");
      }

      if (connection === "open" && !sent) {
        sent = true;
        console.log("🔗 Connected to WhatsApp");
        console.log(`📤 Sending to JID: ${jid}`);
        try {
          const result = await sock.sendMessage(jid, { text: message });
          console.log("✅ WhatsApp queued — msg id:", result?.key?.id);
        } catch (e) {
          console.error("❌ Send failed:", e.message);
        }
        // Wait 6s for server to ACK before closing connection
        setTimeout(() => {
          sock.end();
          resolve();
        }, 6000);
      }

      if (connection === "close") {
        const code = lastDisconnect?.error?.output?.statusCode;
        console.log(`🔄 Connection closed (code ${code})`);

        if (code === DisconnectReason.loggedOut) {
          reject(new Error("WhatsApp logged out — delete wa_auth/ folder and re-run to re-scan"));
          return;
        }

        // After QR scan WhatsApp often drops and reconnects once — allow one reconnect
        if (!sent && !reconnecting && code !== DisconnectReason.timedOut) {
          reconnecting = true;
          console.log("🔄 Reconnecting after scan...");
          connect().then(resolve).catch(reject);
        } else if (!sent) {
          reject(new Error("WhatsApp connection failed"));
        }
      }
    });
  });
}

// Safety exit after 120s
const safetyTimer = setTimeout(() => {
  console.error("⏱ WhatsApp timeout — took too long");
  process.exit(1);
}, 120000);

connect()
  .then(() => {
    clearTimeout(safetyTimer);
    process.exit(0);
  })
  .catch((e) => {
    console.error("❌", e.message);
    process.exit(1);
  });
