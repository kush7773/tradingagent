import { execSync } from "child_process";
import path from "path";

console.log("Testing MetaTrader 5 Bridge Connection...");

const clientPath = path.join(process.cwd(), "workspace", "skills", "mt5", "mt5_client.js");

try {
  console.log("Fetching Account Balance from MT5 Terminal...");
  const result = execSync(`node ${clientPath} balance`, { stdio: "pipe" });
  console.log("Success! MT5 responded with:");
  console.log(result.toString());
} catch (error) {
  console.error("Failed to connect to MT5 Database.");
  console.error(
    "Is your MetaTrader 5 Terminal running, and is the Expert Advisor attached to a chart with WebSockets enabled?",
  );
  console.error(`Error details: ${error.message}`);
  process.exit(1);
}
