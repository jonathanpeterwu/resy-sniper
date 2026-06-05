#!/usr/bin/env node

/**
 * Resolve Resy venue slugs → venue IDs via CDP.
 * Navigates to each restaurant page, waits for the /4/find call, captures venue_id.
 *
 * Usage: node scripts/grab-venues.mjs slug1 slug2 ...
 */

import { spawn } from "child_process";
import { existsSync, writeFileSync, mkdirSync } from "fs";
import { join } from "path";

const CDP_PORT = parseInt(process.env.CDP_PORT ?? "9223", 10);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const slugs = process.argv.slice(2);
if (!slugs.length) {
  console.error("Usage: node scripts/grab-venues.mjs <slug1> [slug2] ...");
  process.exit(1);
}

// ---------------------------------------------------------------------------
// Chrome + CDP helpers
// ---------------------------------------------------------------------------

function findChrome() {
  for (const p of [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
  ]) { if (existsSync(p)) return p; }
  return null;
}

function launchChrome() {
  const bin = findChrome();
  if (!bin) { console.error("Chrome not found"); process.exit(1); }
  const tmp = `/tmp/resy-sniper-chrome-${Date.now()}`;
  mkdirSync(tmp, { recursive: true });
  return spawn(bin, [
    `--remote-debugging-port=${CDP_PORT}`,
    `--user-data-dir=${tmp}`,
    "--no-first-run", "--no-default-browser-check",
    "about:blank",
  ], { stdio: "ignore" });
}

async function waitCDP(maxMs = 15_000) {
  const t0 = Date.now();
  while (Date.now() - t0 < maxMs) {
    try { const r = await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`); if (r.ok) return await r.json(); } catch {}
    await sleep(400);
  }
  throw new Error("CDP timeout");
}

async function getPage() {
  const r = await fetch(`http://127.0.0.1:${CDP_PORT}/json`);
  return (await r.json()).find((t) => t.type === "page");
}

function connectWS(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.addEventListener("open", () => resolve(ws), { once: true });
    ws.addEventListener("error", () => reject(new Error("ws err")), { once: true });
  });
}

let mid = 0;
function cdp(ws, method, params = {}) {
  const id = ++mid;
  return new Promise((resolve, reject) => {
    const h = (evt) => { const d = JSON.parse(evt.data); if (d.id === id) { ws.removeEventListener("message", h); resolve(d.result); } };
    ws.addEventListener("message", h);
    ws.send(JSON.stringify({ id, method, params }));
    setTimeout(() => { ws.removeEventListener("message", h); reject(new Error(`timeout: ${method}`)); }, 15000);
  });
}

/** Wait for a CDP event by method name. */
function waitForEvent(ws, eventMethod, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const h = (evt) => {
      const d = JSON.parse(evt.data);
      if (d.method === eventMethod) { ws.removeEventListener("message", h); resolve(d.params); }
    };
    ws.addEventListener("message", h);
    setTimeout(() => { ws.removeEventListener("message", h); reject(new Error(`event timeout: ${eventMethod}`)); }, timeoutMs);
  });
}

/**
 * Navigate to a venue page and capture the venue_id from the /4/find request.
 * Waits for the page's own find call (not a stale one from the previous page).
 */
async function resolveVenue(ws, slug) {
  const url = `https://resy.com/cities/new-york-ny/venues/${slug}?date=2026-06-05&seats=2`;

  // Set up listener BEFORE navigating
  const venueIdPromise = new Promise((resolve, reject) => {
    let navigated = false;

    const handler = (evt) => {
      const msg = JSON.parse(evt.data);

      // Track when the navigation actually commits
      if (msg.method === "Page.frameNavigated") navigated = true;

      if (!navigated) return; // skip stale requests from previous page

      if (msg.method === "Network.requestWillBeSent") {
        const reqUrl = msg.params.request.url;
        if (reqUrl.includes("api.resy.com") && reqUrl.includes("/4/find")) {
          const m = reqUrl.match(/venue_id=(\d+)/);
          if (m) {
            ws.removeEventListener("message", handler);
            resolve(m[1]);

            // Also refresh auth token opportunistically
            const headers = msg.params.request.headers;
            const tok = headers["X-Resy-Auth-Token"] || headers["x-resy-auth-token"];
            if (tok) {
              writeFileSync(
                join(process.cwd(), "auth.json"),
                JSON.stringify({ authToken: tok, capturedAt: Date.now() }, null, 2),
              );
            }
          }
        }
      }
    };
    ws.addEventListener("message", handler);
    setTimeout(() => { ws.removeEventListener("message", handler); reject(new Error(`No /4/find for ${slug}`)); }, 20000);
  });

  await cdp(ws, "Page.navigate", { url });
  return venueIdPromise;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  let chrome = null;
  let available = false;
  try { const r = await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`); available = r.ok; } catch {}

  if (!available) {
    console.log(`Launching Chrome on :${CDP_PORT}...`);
    chrome = launchChrome();
  }

  const ver = await waitCDP();
  console.log(`CDP: ${ver.Browser}`);

  let tab = await getPage();
  if (!tab) { await sleep(1500); tab = await getPage(); }
  if (!tab) throw new Error("No page tab");

  const ws = await connectWS(tab.webSocketDebuggerUrl);
  await cdp(ws, "Network.enable");
  await cdp(ws, "Page.enable");

  // Global network sniffer — log all api.resy.com traffic
  const apiLog = [];
  ws.addEventListener("message", (evt) => {
    const msg = JSON.parse(evt.data);
    if (msg.method === "Network.requestWillBeSent") {
      const { url, method } = msg.params.request;
      if (url.includes("api.resy.com")) {
        const short = url.replace("https://api.resy.com", "");
        const entry = { method, url: short, ts: Date.now() };
        apiLog.push(entry);
        console.log(`    [net] ${method} ${short.slice(0, 120)}`);
      }
    }
    if (msg.method === "Network.responseReceived") {
      const { url } = msg.params.response;
      if (url.includes("api.resy.com")) {
        const status = msg.params.response.status;
        const short = url.replace("https://api.resy.com", "");
        console.log(`    [net] ← ${status} ${short.slice(0, 100)}`);
      }
    }
  });

  const results = [];

  for (const slug of slugs) {
    console.log(`\n  ${slug}:`);
    try {
      const vid = await resolveVenue(ws, slug);
      results.push({ slug, venueId: vid });
      console.log(`    venue_id = ${vid}`);
    } catch (e) {
      results.push({ slug, venueId: null, error: e.message });
      console.log(`    FAILED: ${e.message}`);
    }
    await sleep(1500); // let the page fully settle
  }

  console.log("\n--- Results ---");
  for (const r of results) {
    console.log(`  ${r.slug}: ${r.venueId ?? "???"}`);
  }

  console.log("  (auth token refreshed)");
  ws.close();
  if (chrome) chrome.kill();
}

main().catch((e) => { console.error(e.message); process.exit(1); });
