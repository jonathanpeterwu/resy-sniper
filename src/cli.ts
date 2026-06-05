import { ResyClient } from "./resy-client.js";
import { Watchlist } from "./watchlist.js";
import { Sniper } from "./sniper.js";
import { ObservationLog, estimateOdds, formatOdds } from "./odds.js";
import { fastFireDrop } from "./fast-fire.js";
import { AuthStore } from "./auth-store.js";
import { startHealthServer } from "./health.js";
import { createStore } from "./storage.js";
import { createBookingNotifier } from "./notify.js";
import { randomUUID } from "crypto";
import { createInterface } from "readline";
import { execSync } from "child_process";

// ---------------------------------------------------------------------------
// Open venue in browser for review
// ---------------------------------------------------------------------------

function openResyUrl(venueSlug: string | number, date: string, partySize: number): void {
  const url = `https://resy.com/cities/new-york-ny/venues/${venueSlug}?date=${date}&seats=${partySize}`;
  try {
    execSync(`open "${url}"`, { stdio: "ignore" });
  } catch {
    console.log(`  → ${url}`);
  }
}

// ---------------------------------------------------------------------------
// Interactive prompt
// ---------------------------------------------------------------------------

function prompt(question: string, fallback?: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const suffix = fallback ? ` [${fallback}]` : "";
  return new Promise((resolve) => {
    rl.question(`${question}${suffix}: `, (answer) => {
      rl.close();
      resolve(answer.trim() || fallback || "");
    });
  });
}

// ---------------------------------------------------------------------------
// Config helpers
// ---------------------------------------------------------------------------

function env(key: string, required = false): string | undefined {
  const v = process.env[key];
  if (required && !v) throw new Error(`Missing required env var: ${key}`);
  return v;
}

function getFlag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

// ---------------------------------------------------------------------------
// Graceful shutdown
// ---------------------------------------------------------------------------

function createShutdownController(): AbortController {
  const ac = new AbortController();
  const handler = () => {
    console.log("\nshutting down gracefully...");
    ac.abort();
  };
  process.on("SIGTERM", handler);
  process.on("SIGINT", handler);
  return ac;
}

// ---------------------------------------------------------------------------
// Client factory — resolves auth from store → env → password fallback
// ---------------------------------------------------------------------------

async function makeClient(authStore: AuthStore): Promise<ResyClient> {
  const apiKey = env("RESY_API_KEY", true)!;
  const stored = await authStore.resolve(env("RESY_AUTH_TOKEN"));

  const client = new ResyClient({
    apiKey,
    authToken: stored?.token,
  });

  if (stored?.paymentMethodId) {
    client.paymentMethodId = stored.paymentMethodId;
  }

  // Fallback: password login if no token at all
  if (!stored?.token && env("RESY_EMAIL") && env("RESY_PASSWORD")) {
    await client.login(env("RESY_EMAIL")!, env("RESY_PASSWORD")!);
  }

  return client;
}

// ---------------------------------------------------------------------------
// Usage
// ---------------------------------------------------------------------------

const USAGE = `resy-sniper

  add <venueId> <date YYYY-MM-DD> <partySize> [times CSV HH:MM] [--window HH:MM-HH:MM] [--name "Restaurant"]
  list
  remove <id>
  run [--dry-run]                steady polling loop
  drop <ISO datetime> [--dry-run]  wait for a fixed release time, then burst-poll
  fastdrop <venueId> <date> <partySize> <dropISO> [times CSV] [--window HH:MM-HH:MM]
           [--concurrency N] [--dry-run] [--name "X"]
                                 low-latency racer for a known release time
  odds <venueId> <date> <partySize> [times CSV] [--window HH:MM-HH:MM] [--poll SEC]
                                 estimate likelihood of landing a target

  auth set <token>               save auth token to persistent store
  auth show                      show stored token info
  auth clear                     remove stored token

Env: RESY_API_KEY, RESY_AUTH_TOKEN, POLL_MS, WATCHLIST_PATH, AUTH_STORE_PATH,
     HEALTH_PORT, STORAGE_BACKEND (local|s3), S3_BUCKET, S3_PREFIX,
     NOTIFY_EMAIL, AWS_REGION`;

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const [cmd, ...args] = process.argv.slice(2);

  const authStore = new AuthStore(env("AUTH_STORE_PATH") ?? "./auth.json");

  const store = createStore(
    env("STORAGE_BACKEND") ?? "local",
    env("S3_BUCKET"),
    env("S3_PREFIX"),
  );

  const list = new Watchlist(
    env("STORAGE_BACKEND") === "s3"
      ? store
      : env("WATCHLIST_PATH") ?? "./watchlist.json",
  );
  await list.load();

  const obsLog = new ObservationLog(
    env("STORAGE_BACKEND") === "s3"
      ? store
      : env("ODDS_LOG") ?? "./odds-log.jsonl",
  );

  const notifier = createBookingNotifier({
    email: env("NOTIFY_EMAIL"),
    region: env("AWS_REGION"),
  });

  switch (cmd) {
    // ----- Auth management ---------------------------------------------------
    case "auth": {
      const sub = args[0];
      if (sub === "set") {
        const token = args[1];
        if (!token) {
          console.error("usage: auth set <token>");
          process.exit(1);
        }
        await authStore.save({ authToken: token, capturedAt: Date.now() });
        console.log("token saved");
      } else if (sub === "show") {
        const stored = await authStore.load();
        if (!stored) {
          console.log("no stored token (using RESY_AUTH_TOKEN env var if set)");
        } else {
          const age = Date.now() - stored.capturedAt;
          const masked =
            stored.authToken.slice(0, 8) + "..." + stored.authToken.slice(-4);
          console.log(`token:    ${masked}`);
          console.log(
            `captured: ${new Date(stored.capturedAt).toISOString()} (${Math.round(age / 60_000)}m ago)`,
          );
          if (stored.paymentMethodId)
            console.log(`payment:  ${stored.paymentMethodId}`);
        }
      } else if (sub === "clear") {
        await authStore.clear();
        console.log("token cleared");
      } else {
        console.error("usage: auth [set|show|clear]");
        process.exit(1);
      }
      break;
    }

    // ----- Watchlist ----------------------------------------------------------
    case "add": {
      const [venueId, date, partySize, times] = args;
      if (!venueId || !date) {
        console.error("add requires: <venueId> <date> [partySize] [times]");
        process.exit(1);
      }
      // Party size: use arg, or prompt (default 2, accepts 2/4/6)
      let party = partySize ? Number(partySize) : 0;
      if (!party) {
        const ans = await prompt("Party size (2, 4, 6)", "2");
        party = Number(ans);
        if (![2, 4, 6].includes(party)) {
          console.error("party size must be 2, 4, or 6");
          process.exit(1);
        }
      }
      const window = getFlag(args, "--window");
      const [earliest, latest] = window ? window.split("-") : [];
      const t = list.add({
        venueId: Number(venueId),
        venueName: getFlag(args, "--name"),
        date,
        partySize: party,
        preferredTimes:
          times && !times.startsWith("--") ? times.split(",") : [],
        earliest,
        latest,
      });
      await list.save();
      console.log(
        `added ${t.id} → venue ${t.venueId} ${t.date} p${t.partySize}`,
      );
      break;
    }
    case "list":
      console.table(
        list.all().map((t) => ({
          id: t.id.slice(0, 8),
          venue: t.venueName ?? t.venueId,
          date: t.date,
          party: t.partySize,
          times: t.preferredTimes.join(",") || "(any)",
          window: t.earliest ? `${t.earliest}-${t.latest ?? ""}` : "",
          booked: t.bookedReservationId ?? "",
        })),
      );
      break;
    case "remove":
      if (!args[0]) {
        console.error("remove requires an <id>");
        process.exit(1);
      }
      list.remove(args[0]);
      await list.save();
      console.log("removed");
      break;

    // ----- Run modes ---------------------------------------------------------
    case "run": {
      const ac = createShutdownController();
      const client = await makeClient(authStore);
      let lastPollAt: number | undefined;

      const healthPort = Number(env("HEALTH_PORT") ?? "8080");
      const healthServer = startHealthServer(healthPort, {
        authStore,
        getActiveTargets: () => list.active().length,
        getLastPollAt: () => lastPollAt,
      });

      const sniper = new Sniper(client, list, {
        intervalMs: Number(env("POLL_MS") ?? 5000),
        dryRun: args.includes("--dry-run"),
        signal: ac.signal,
        onPoll: () => {
          lastPollAt = Date.now();
        },
        onMatch: (target, slot) => {
          openResyUrl(
            target.venueName?.toLowerCase().replace(/\s+/g, "-") ?? target.venueId,
            target.date,
            target.partySize,
          );
        },
        onBook: async (target, resId) => {
          openResyUrl(
            target.venueName?.toLowerCase().replace(/\s+/g, "-") ?? target.venueId,
            target.date,
            target.partySize,
          );
          await notifier?.(target, resId);
        },
        recordObservation: (o) => obsLog.append(o),
      });
      await sniper.run();
      healthServer.close();
      break;
    }
    case "drop": {
      if (!args[0]) {
        console.error(
          "drop requires an ISO datetime, e.g. 2026-06-15T00:00:00-04:00",
        );
        process.exit(1);
      }
      const ac = createShutdownController();
      const client = await makeClient(authStore);
      const sniper = new Sniper(client, list, {
        dryRun: args.includes("--dry-run"),
        signal: ac.signal,
        recordObservation: (o) => obsLog.append(o),
        onBook: notifier,
      });
      await sniper.runAtDrop(args[0]);
      break;
    }
    case "fastdrop": {
      const [venueId, date, partySize, dropIso, times] = args;
      if (!venueId || !date || !partySize || !dropIso) {
        console.error(
          "fastdrop requires: <venueId> <date> <partySize> <dropISO>",
        );
        process.exit(1);
      }
      const window = getFlag(args, "--window");
      const [earliest, latest] = window ? window.split("-") : [];
      const target = {
        id: randomUUID(),
        venueId: Number(venueId),
        venueName: getFlag(args, "--name"),
        date,
        partySize: Number(partySize),
        preferredTimes:
          times && !times.startsWith("--") ? times.split(",") : [],
        earliest,
        latest,
        enabled: true,
      };
      const client = await makeClient(authStore);
      const concurrency = getFlag(args, "--concurrency");
      const id = await fastFireDrop(client, target, dropIso, {
        concurrency: concurrency ? Number(concurrency) : undefined,
        dryRun: args.includes("--dry-run"),
        recordObservation: (o) => obsLog.append(o),
      });
      if (id && id !== "dry-run") await notifier?.(target, id);
      console.log(id ? `result: ${id}` : "result: no table");
      break;
    }
    case "odds": {
      const [venueId, date, partySize, times] = args;
      if (!venueId || !date || !partySize) {
        console.error("odds requires: <venueId> <date> <partySize>");
        process.exit(1);
      }
      const window = getFlag(args, "--window");
      const [earliest, latest] = window ? window.split("-") : [];
      const pollFlag = getFlag(args, "--poll");
      const observations = await obsLog.load();
      const est = estimateOdds(observations, {
        venueId: Number(venueId),
        date,
        partySize: Number(partySize),
        preferredTimes:
          times && !times.startsWith("--") ? times.split(",") : [],
        earliest,
        latest,
        pollIntervalSec: pollFlag
          ? Number(pollFlag)
          : Number(env("POLL_MS") ?? 5000) / 1000,
      });
      console.log(formatOdds(est, `venue ${venueId} ${date} p${partySize}`));
      break;
    }
    default:
      console.log(USAGE);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
