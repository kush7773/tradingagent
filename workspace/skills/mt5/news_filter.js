/**
 * news_filter.js — High-Impact News Filter
 *
 * Fetches the ForexFactory economic calendar and checks if any
 * HIGH impact USD or Gold events are within the block window.
 *
 * Block window:
 *   - 60 minutes BEFORE a high-impact event
 *   - 30 minutes AFTER a high-impact event
 *
 * Usage:  node news_filter.js          — print today's high-impact events
 * Import: import { isNewsBlocked } from './news_filter.js'
 */

import fs from "fs";
import https from "https";
import path from "path";
import { fileURLToPath } from "url";

const CALENDAR_URL = "https://nfs.faireconomy.media/ff_calendar_thisweek.json";
const BLOCK_MINUTES_BEFORE = 15; // block 15 min before event
const BLOCK_MINUTES_AFTER = 15; // block 15 min after event
const WATCHED_CURRENCIES = ["USD", "XAU"];

// Cache calendar data for 1 hour to avoid ForexFactory 429 rate limits
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CACHE_FILE = path.join(__dirname, "../../data/news_cache.json");
const CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour

function loadCache() {
  try {
    const c = JSON.parse(fs.readFileSync(CACHE_FILE, "utf8"));
    if (Date.now() - c.fetchedAt < CACHE_TTL_MS) return c.events;
  } catch {
    /* no cache or expired */
  }
  return null;
}

function saveCache(events) {
  try {
    fs.writeFileSync(CACHE_FILE, JSON.stringify({ fetchedAt: Date.now(), events }), "utf8");
  } catch {
    /* non-critical */
  }
}

function fetchJSON(url, redirects = 3) {
  return new Promise((resolve, reject) => {
    https
      .get(url, { headers: { "User-Agent": "Mozilla/5.0 (compatible; OpenClaw/1.0)" } }, (res) => {
        // Follow redirects
        if (
          (res.statusCode === 301 || res.statusCode === 302) &&
          res.headers.location &&
          redirects > 0
        ) {
          resolve(fetchJSON(res.headers.location, redirects - 1));
          return;
        }
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => {
          try {
            resolve(JSON.parse(data));
          } catch {
            reject(
              new Error(
                `Calendar API returned non-JSON (status ${res.statusCode}) — likely rate-limited`,
              ),
            );
          }
        });
      })
      .on("error", reject);
  });
}

/**
 * Returns { blocked: false } or
 *         { blocked: true, reason: string, event: string, minutesAway: number }
 *
 * Fails OPEN — if the calendar can't be fetched, trading is NOT blocked.
 * Better to miss a news block than to halt trading due to a network error.
 */
export async function isNewsBlocked() {
  try {
    // Use cached data if fresh (avoids 429 rate-limit from calling every 7 min)
    const cached = loadCache();
    const events =
      cached ??
      (await fetchJSON(CALENDAR_URL).then((e) => {
        saveCache(e);
        return e;
      }));
    const now = Date.now();

    for (const ev of events) {
      if (ev.impact !== "High") continue;

      const watchedCurrency = WATCHED_CURRENCIES.includes(ev.currency);
      const isGoldEvent = ev.title?.toLowerCase().includes("gold");
      if (!watchedCurrency && !isGoldEvent) continue;

      const evMs = new Date(ev.date).getTime();
      const diffMin = (evMs - now) / 60000; // positive = future, negative = past

      if (diffMin >= -BLOCK_MINUTES_AFTER && diffMin <= BLOCK_MINUTES_BEFORE) {
        const label =
          diffMin > 0 ? `in ${Math.round(diffMin)} min` : `${Math.round(-diffMin)} min ago`;
        return {
          blocked: true,
          reason: `High-impact news: "${ev.title}" (${ev.currency}) ${label}`,
          event: ev.title,
          currency: ev.currency,
          minutesAway: Math.round(diffMin),
        };
      }
    }

    return { blocked: false };
  } catch (err) {
    // Log warning but don't block — calendar API is non-critical
    console.warn(`⚠️  News filter unavailable (${err.message}) — proceeding without news check`);
    return { blocked: false };
  }
}

/**
 * Standalone: print all high-impact USD/XAU events this week.
 */
async function printWeeklyEvents() {
  try {
    const events = await fetchJSON(CALENDAR_URL);
    const relevant = events.filter(
      (ev) =>
        ev.impact === "High" &&
        (WATCHED_CURRENCIES.includes(ev.currency) || ev.title?.toLowerCase().includes("gold")),
    );
    if (relevant.length === 0) {
      console.log("No high-impact USD/XAU events this week.");
      return;
    }
    console.log(`\n📅 High-impact USD/XAU events this week (${relevant.length}):\n`);
    for (const ev of relevant) {
      const d = new Date(ev.date);
      const local = d.toISOString().slice(0, 16).replace("T", " ") + " UTC";
      console.log(`  ${local}  [${ev.currency}]  ${ev.title}`);
    }
    console.log();
  } catch (err) {
    console.error("❌ Could not fetch calendar:", err.message);
  }
}

const isMain = process.argv[1]
  ? path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
  : false;

if (isMain) {
  await printWeeklyEvents();
  const check = await isNewsBlocked();
  console.log("Current block status:", check);
}
