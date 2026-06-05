import { ResyClient } from "./resy-client.js";
import { pickSlot } from "./sniper.js";
import { WatchTarget, Observation } from "./types.js";

export interface FastFireOptions {
  /** Parallel find workers racing to spot the slot. Keep modest (3–5). */
  concurrency?: number;
  /** Delay between a worker's find attempts (ms). */
  loopDelayMs?: number;
  jitterMs?: number;
  /** How long before the drop to start warming the connection (ms). */
  warmupLeadMs?: number;
  /** Warm-up ping cadence (ms). */
  warmupIntervalMs?: number;
  /** How long after the drop to keep racing before giving up (ms). */
  raceWindowMs?: number;
  /** Spot + log the slot but never book. */
  dryRun?: boolean;
  onLog?: (msg: string) => void;
  recordObservation?: (o: Observation) => void | Promise<void>;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Attack a known release time with the lowest practical booking latency:
 *   1. warm the keep-alive socket so there's no handshake at fire time
 *   2. measure server clock skew and fire relative to the server's clock
 *   3. race a few find workers; the first to spot an acceptable slot pipelines
 *      straight into details→book under a lock so we never double-book.
 *
 * This only ever books ONE table — the caller's own target.
 */
export async function fastFireDrop(
  client: ResyClient,
  target: WatchTarget,
  dropTimeIso: string,
  opts: FastFireOptions = {},
): Promise<string | null> {
  const log = opts.onLog ?? ((m: string) => console.log(`[${new Date().toISOString()}] ${m}`));
  const concurrency = Math.max(1, opts.concurrency ?? 3);
  const loopDelayMs = opts.loopDelayMs ?? 80;
  const jitterMs = opts.jitterMs ?? 40;
  const warmupLeadMs = opts.warmupLeadMs ?? 20_000;
  const warmupIntervalMs = opts.warmupIntervalMs ?? 1_500;
  const raceWindowMs = opts.raceWindowMs ?? 20_000;

  const dropAt = new Date(dropTimeIso).getTime();
  if (Number.isNaN(dropAt)) throw new Error(`Invalid drop time: ${dropTimeIso}`);
  const label = target.venueName ?? String(target.venueId);

  const find = () => client.findRaw(target.venueId, target.date, target.partySize);

  // --- Warm-up + skew measurement -----------------------------------------
  let skewMs = 0; // serverNow - localNow
  const warmStart = dropAt - warmupLeadMs;
  if (warmStart > Date.now()) await sleep(warmStart - Date.now());

  let earlyBook: string | null = null;
  while (Date.now() < dropAt - 200 && !earlyBook) {
    try {
      const sentAt = Date.now();
      const { slots, serverDateMs } = await find();
      if (serverDateMs != null) {
        // account for ~half the round trip when comparing clocks
        const rtt = Date.now() - sentAt;
        skewMs = serverDateMs - (sentAt + rtt / 2);
      }
      await opts.recordObservation?.({
        ts: Date.now(),
        venueId: target.venueId,
        date: target.date,
        partySize: target.partySize,
        times: [...new Set(slots.map((s) => s.time))].sort(),
      });
      // Rare: the drop landed early during warm-up.
      const early = pickSlot(target, slots);
      if (early && !opts.dryRun) {
        log(`slot up early (${early.time}) — grabbing`);
        earlyBook = await bookSlot(client, early.configId, target);
      }
    } catch (e) {
      log(`warm-up ping error: ${(e as Error).message}`);
    }
    if (!earlyBook) await sleep(warmupIntervalMs);
  }
  if (earlyBook) {
    log(`BOOKED ${label} early → ${earlyBook}`);
    return earlyBook;
  }
  log(
    `warm; server clock skew ≈ ${skewMs >= 0 ? "+" : ""}${skewMs}ms (±~1s resolution)`,
  );

  // Fire when the SERVER clock hits the drop, with a small lead to be ready.
  const fireAtLocal = dropAt - skewMs - 50;
  const waitToFire = fireAtLocal - Date.now();
  if (waitToFire > 0) await sleep(waitToFire);
  log(`firing ${concurrency} workers at drop`);

  // --- Race -----------------------------------------------------------------
  const deadline = Date.now() + raceWindowMs;
  let bookingLock = false;
  let bookedId: string | null = null;
  let attempts = 0;

  const worker = async (id: number): Promise<void> => {
    while (!bookedId && Date.now() < deadline) {
      let slots;
      try {
        slots = (await find()).slots;
      } catch {
        await sleep(loopDelayMs);
        continue;
      }
      const slot = pickSlot(target, slots);
      // Synchronous claim — no await between the check and setting the lock,
      // so only one worker can win the lock per event-loop turn.
      if (slot && !bookingLock && !bookedId) {
        bookingLock = true;
        attempts++;
        log(`worker ${id} spotted ${slot.time} (${slot.type})`);
        if (opts.dryRun) {
          log(`dry-run: would book ${slot.time} — stopping`);
          bookedId = "dry-run";
          return;
        }
        try {
          bookedId = await bookSlot(client, slot.configId, target);
          log(`BOOKED ${label} ${slot.time} → ${bookedId}`);
        } catch (e) {
          log(`worker ${id} book failed: ${(e as Error).message} — releasing`);
          bookingLock = false; // let another sighting retry
        }
      }
      if (!bookedId) await sleep(loopDelayMs + Math.random() * jitterMs);
    }
  };

  await Promise.all(
    Array.from({ length: concurrency }, (_, i) => worker(i + 1)),
  );

  if (!bookedId) log(`no table landed in ${raceWindowMs / 1000}s (${attempts} attempt(s))`);
  return bookedId;
}

async function bookSlot(
  client: ResyClient,
  configId: string,
  target: WatchTarget,
): Promise<string> {
  const bookToken = await client.getBookToken(
    configId,
    target.date,
    target.partySize,
  );
  return client.book(bookToken);
}
