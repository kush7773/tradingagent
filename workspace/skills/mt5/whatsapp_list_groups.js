/**
 * whatsapp_list_groups.js — Lists all WhatsApp groups with their JIDs
 * Run this once to find your trading alerts group JID, then save it in secrets.json
 *
 * Usage: node whatsapp_list_groups.js
 */

import path from "path";
import { fileURLToPath } from "url";
import makeWASocket, {
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
} from "@whiskeysockets/baileys";
import pino from "pino";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const AUTH_DIR = path.join(__dirname, "../../data/wa_auth");

async function main() {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    auth: state,
    logger: pino({ level: "silent" }),
    markOnlineOnConnect: false,
  });

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", async ({ connection }) => {
    if (connection === "open") {
      console.log("🔗 Connected — fetching groups...\n");
      try {
        const groups = await sock.groupFetchAllParticipating();
        const list = Object.values(groups);
        if (!list.length) {
          console.log("No groups found.");
        } else {
          console.log("Your WhatsApp groups:\n");
          for (const g of list) {
            console.log(`  Name : ${g.subject}`);
            console.log(`  JID  : ${g.id}`);
            console.log();
          }
          console.log(
            'Copy the JID of your trading alerts group and add it to secrets.json as "WA_GROUP_JID"',
          );
        }
      } catch (e) {
        console.error("Failed to fetch groups:", e.message);
      }
      setTimeout(() => process.exit(0), 1000);
    }
  });

  setTimeout(() => {
    console.error("Timeout");
    process.exit(1);
  }, 30000);
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
