#!/usr/bin/env node

/**
 * Grab Resy credentials via Chrome DevTools Protocol.
 *
 * Connects to existing Chrome with CDP, or launches a fresh instance.
 * Opens resy.com, you log in, script auto-captures auth headers → .env + auth store.
 *
 * Zero dependencies — uses Node 22 built-in fetch + WebSocket.
 */

import { spawn } from "child_process";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "fs";
import { join, dirname } from "path";

const CDP_PORT = parseInt(process.env.CDP_PORT ?? "9223", 10);
const RESY_HOST = "api.resy.com";
const ENV_PATH = join(process.cwd(), ".env");
const AUTH_STORE_PATH =
  process.env.AUTH_STORE_PATH ?? join(process.cwd(), "auth.json");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// CDP helpers — uses Node 22 built-in WebSocket (browser-style API)
// ---------------------------------------------------------------------------

async function cdpAvailable() {
  try {
    const res = await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`);
    return res.ok;
  } catch {
    return false;
  }
}

async function waitForCDP(maxMs = 15_000) {
  const start = Date.now();
  while (Date.now() - start < maxMs) {
    try {
      const res = await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`);
      if (res.ok) return await res.json();
    } catch {
      /* not ready */
    }
    await sleep(400);
  }
  throw new Error(`Chrome didn't respond on CDP :${CDP_PORT} in time`);
}

async function getFirstPage() {
  const res = await fetch(`http://127.0.0.1:${CDP_PORT}/json`);
  const tabs = await res.json();
  return tabs.find((t) => t.type === "page");
}

function connectWS(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    ws.addEventListener("open", () => resolve(ws), { once: true });
    ws.addEventListener("error", (e) => reject(new Error("CDP WS error")), {
      once: true,
    });
    setTimeout(() => reject(new Error("CDP WS timeout")), 5000);
  });
}

let msgId = 0;
function cdpSend(ws, method, params = {}) {
  const id = ++msgId;
  return new Promise((resolve, reject) => {
    const handler = (evt) => {
      const data = JSON.parse(evt.data);
      if (data.id === id) {
        ws.removeEventListener("message", handler);
        if (data.error) reject(new Error(data.error.message));
        else resolve(data.result);
      }
    };
    ws.addEventListener("message", handler);
    ws.send(JSON.stringify({ id, method, params }));
    setTimeout(() => {
      ws.removeEventListener("message", handler);
      reject(new Error(`CDP timeout: ${method}`));
    }, 10_000);
  });
}

// ---------------------------------------------------------------------------
// Chrome launcher
// ---------------------------------------------------------------------------

function findChrome() {
  const paths = [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  ];
  for (const p of paths) {
    if (existsSync(p)) return p;
  }
  return null;
}

function launchChrome(chromePath) {
  const tmpProfile = `/tmp/resy-sniper-chrome-${Date.now()}`;
  mkdirSync(tmpProfile, { recursive: true });
  return spawn(
    chromePath,
    [
      `--remote-debugging-port=${CDP_PORT}`,
      `--user-data-dir=${tmpProfile}`,
      "--no-first-run",
      "--no-default-browser-check",
      "about:blank",
    ],
    { stdio: "ignore", detached: false },
  );
}

// ---------------------------------------------------------------------------
// Credential persistence
// ---------------------------------------------------------------------------

function saveCredentials(apiKey, authToken) {
  const authData = { authToken, capturedAt: Date.now() };
  mkdirSync(dirname(AUTH_STORE_PATH), { recursive: true });
  writeFileSync(AUTH_STORE_PATH, JSON.stringify(authData, null, 2));
  console.log(`\n  auth store: ${AUTH_STORE_PATH}`);

  const base = existsSync(ENV_PATH)
    ? readFileSync(ENV_PATH, "utf8")
    : existsSync(join(process.cwd(), ".env.example"))
      ? readFileSync(join(process.cwd(), ".env.example"), "utf8")
      : "";
  let env = upsertEnv(base, "RESY_API_KEY", apiKey);
  env = upsertEnv(env, "RESY_AUTH_TOKEN", authToken);
  writeFileSync(ENV_PATH, env);
  console.log(`  .env:       ${ENV_PATH}`);
}

function upsertEnv(content, key, value) {
  const re = new RegExp(`^${key}=.*$`, "m");
  const line = `${key}=${value}`;
  return re.test(content)
    ? content.replace(re, line)
    : content.trimEnd() + "\n" + line + "\n";
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  let launched = null;
  const running = await cdpAvailable();

  if (running) {
    console.log(`Existing Chrome on :${CDP_PORT}`);
  } else {
    const bin = findChrome();
    if (!bin) {
      console.error("Chrome not found. Install or launch with --remote-debugging-port.");
      process.exit(1);
    }
    console.log(`Launching Chrome on :${CDP_PORT}...`);
    launched = launchChrome(bin);
  }

  const ver = await waitForCDP();
  console.log(`CDP: ${ver["Browser"]}`);

  // Get a page tab and connect
  const tab = await getFirstPage();
  if (!tab) throw new Error("No page tab found");
  const ws = await connectWS(tab.webSocketDebuggerUrl);

  // Enable network + navigate
  await cdpSend(ws, "Network.enable");
  await cdpSend(ws, "Page.enable");
  await cdpSend(ws, "Page.navigate", { url: "https://resy.com" });

  let apiKey;
  let authToken;
  let done = false;

  console.log("\n────────────────────────────────────────");
  console.log("  Log in to Resy in the browser window.");
  console.log("  Then click any restaurant / navigate.");
  console.log("  Credentials captured automatically.");
  console.log("────────────────────────────────────────\n");

  ws.addEventListener("message", (evt) => {
    if (done) return;
    const msg = JSON.parse(evt.data);
    if (msg.method !== "Network.requestWillBeSent") return;

    const { url, headers } = msg.params.request;
    if (!url.includes(RESY_HOST)) return;

    const auth = headers["Authorization"] || headers["authorization"];
    if (auth) {
      const m = auth.match(/api_key="([^"]+)"/);
      if (m) apiKey = m[1];
    }

    const tok =
      headers["X-Resy-Auth-Token"] ||
      headers["x-resy-auth-token"] ||
      headers["X-Resy-Universal-Auth"] ||
      headers["x-resy-universal-auth"];
    if (tok) authToken = tok;

    if (apiKey && authToken) {
      done = true;
      console.log("Credentials captured!");
      console.log(`  API key:    ${apiKey.slice(0, 8)}...`);
      console.log(
        `  Auth token: ${authToken.slice(0, 8)}...${authToken.slice(-4)}`,
      );
      saveCredentials(apiKey, authToken);
      console.log("\nDone — close the Resy tab when ready.");
      ws.close();
      if (launched) launched.kill();
      process.exit(0);
    }
  });

  // Timeout
  setTimeout(() => {
    if (!done) {
      console.log("\nTimed out (5 min). Try again.");
      ws.close();
      if (launched) launched.kill();
      process.exit(1);
    }
  }, 5 * 60_000);

  if (launched) {
    launched.on("close", () => {
      if (!done) {
        console.log("\nBrowser closed before capture.");
        process.exit(1);
      }
    });
  }
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
