import { ResyClient } from "./resy-client.js";
import { Watchlist } from "./watchlist.js";
import { Slot, WatchTarget, Observation } from "./types.js";

function timeToMin(t: string): number {
  const [h, m] = t.split(":").map(Number);
  return h * 60 + m;
}

/**
 * Choose the best slot for a target:
 *   1. exact preferred-time match, in priority order
 *   2. otherwise the slot inside [earliest, latest] closest to the anchor time
 */
export function pickSlot(
  target: WatchTarget,
  slots: Slot[],
): Slot | undefined {
  if (slots.length === 0) return undefined;

  for (const pref of target.preferredTimes) {
    const hit = slots.find((s) => s.time === pref);
    if (hit) return hit;
  }

  // If the user named specific times but none are available and gave no
  // fallback window, book nothing rather than a time they didn't ask for.
  const hasWindow = !!(target.earliest || target.latest);
  if (target.preferredTimes.length && !hasWindow) return undefined;

  const inWindow = slots.filter((s) => {
    const m = timeToMin(s.time);
    if (target.earliest && m < timeToMin(target.earliest)) return false;
    if (target.latest && m > timeToMin(target.latest)) return false;
    return true;
  });
  if (!inWindow.length) return undefined;

  const anchor = target.preferredTimes[0]
    ? timeToMin(target.preferredTimes[0])
    : timeToMin(target.earliest ?? inWindow[0].time);

  return [...inWindow].sort(
    (a, b) =>
      Math.abs(timeToMin(a.time) - anchor) -
      Math.abs(timeToMin(b.time) - anchor),
  )[0];
}

export interface SniperOptions {
  intervalMs?: number;
  jitterMs?: number;
  dryRun?: boolean;
  /** AbortSignal for graceful shutdown on SIGTERM/SIGINT. */
  signal?: AbortSignal;
  onLog?: (msg: string) => void;
  onBook?: (
    target: WatchTarget,
    reservationId: string,
  ) => void | Promise<void>;
  /** Fires when a matching slot is found (before booking or dry-run skip). */
  onMatch?: (target: WatchTarget, slot: Slot) => void | Promise<void>;
  /** Fires after each poll so callers can track liveness. */
  onPoll?: () => void;
  recordObservation?: (o: Observation) => void | Promise<void>;
}

export class Sniper {
  constructor(
    private client: ResyClient,
    private list: Watchlist,
    private opts: SniperOptions = {},
  ) {}

  private log(m: string): void {
    (this.opts.onLog ?? console.log)(`[${new Date().toISOString()}] ${m}`);
  }

  private get aborted(): boolean {
    return this.opts.signal?.aborted ?? false;
  }

  /** One pass over all active targets. */
  async tickOnce(): Promise<void> {
    for (const target of this.list.active()) {
      if (this.aborted) return;
      const label = target.venueName ?? String(target.venueId);
      try {
        const slots = await this.client.findSlots(
          target.venueId,
          target.date,
          target.partySize,
        );
        this.log(
          `${label} ${target.date} p${target.partySize}: ${slots.length} slot(s)`,
        );
        this.opts.onPoll?.();

        if (this.opts.recordObservation) {
          const times = [...new Set(slots.map((s) => s.time))].sort();
          await this.opts.recordObservation({
            ts: Date.now(),
            venueId: target.venueId,
            date: target.date,
            partySize: target.partySize,
            times,
          });
        }

        const slot = pickSlot(target, slots);
        if (!slot) continue;

        this.log(`match → ${slot.time} (${slot.type}); attempting`);
        await this.opts.onMatch?.(target, slot);
        if (this.opts.dryRun) {
          this.log("dry-run: not booking");
          continue;
        }

        const bookToken = await this.client.getBookToken(
          slot.configId,
          target.date,
          target.partySize,
        );
        const reservationId = await this.client.book(bookToken);
        this.list.markBooked(target.id, reservationId);
        await this.list.save();
        this.log(`BOOKED ${label} ${slot.time} → ${reservationId}`);
        await this.opts.onBook?.(target, reservationId);
      } catch (e) {
        this.log(`error on ${label}: ${(e as Error).message}`);
      }
    }
  }

  /** Steady polling loop until everything is booked or disabled. */
  async run(): Promise<void> {
    const base = this.opts.intervalMs ?? 5000;
    const jit = this.opts.jitterMs ?? 2000;
    while (this.list.active().length > 0 && !this.aborted) {
      await this.tickOnce();
      if (this.list.active().length === 0 || this.aborted) break;
      await sleep(base + Math.floor(Math.random() * jit), this.opts.signal);
    }
    this.log(
      this.aborted ? "shutting down" : "no active targets remaining — done",
    );
  }

  /**
   * Drop mode: sleep until `dropTimeIso`, then poll fast for a window.
   * Use this when a restaurant releases tables at a fixed time (e.g. midnight).
   */
  async runAtDrop(
    dropTimeIso: string,
    burstMs = 300,
    burstWindowMs = 120_000,
  ): Promise<void> {
    const dropAt = new Date(dropTimeIso).getTime();
    if (Number.isNaN(dropAt))
      throw new Error(`Invalid drop time: ${dropTimeIso}`);
    const wait = dropAt - Date.now();
    if (wait > 0) {
      this.log(`waiting ${Math.round(wait / 1000)}s until drop ${dropTimeIso}`);
      await sleep(wait, this.opts.signal);
    }
    if (this.aborted) return;
    const end = Date.now() + burstWindowMs;
    while (Date.now() < end && this.list.active().length > 0 && !this.aborted) {
      await this.tickOnce();
      await sleep(burstMs, this.opts.signal);
    }
    this.log("drop window closed");
  }
}

/** Sleep that wakes early on abort signal. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}
