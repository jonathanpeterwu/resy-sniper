import { Observation } from "./types.js";
import { BlobStore, FileStore } from "./storage.js";

/** Append-only JSONL log of poll observations. */
export class ObservationLog {
  private store: BlobStore;
  private key: string;

  constructor(pathOrStore: string | BlobStore = "./odds-log.jsonl") {
    if (typeof pathOrStore === "string") {
      this.store = new FileStore();
      this.key = pathOrStore;
    } else {
      this.store = pathOrStore;
      this.key = "odds-log.jsonl";
    }
  }

  async append(o: Observation): Promise<void> {
    await this.store.append(this.key, JSON.stringify(o));
  }

  async load(): Promise<Observation[]> {
    const raw = await this.store.get(this.key);
    if (!raw) return [];
    const out: Observation[] = [];
    for (const line of raw.split("\n")) {
      const t = line.trim();
      if (!t) continue;
      try {
        out.push(JSON.parse(t));
      } catch {
        /* skip malformed line */
      }
    }
    return out;
  }
}

export interface OddsQuery {
  venueId: number;
  date: string; // target reservation date, YYYY-MM-DD
  partySize: number;
  preferredTimes?: string[];
  earliest?: string;
  latest?: string;
  /** Our reaction cadence in seconds (poll interval). Default 5. */
  pollIntervalSec?: number;
  /** Beta prior on "an acceptable slot appears at all". Default Beta(1,3): cold start ≈ 25%. */
  priorAppearsA?: number;
  priorAppearsB?: number;
  /** Assumed seconds to complete details+book once a slot is spotted. */
  bookLatencySec?: number;
}

export interface OddsEstimate {
  pLand: number; // headline probability 0..1
  pAppearsEver: number; // P(acceptable slot appears during a day's watch)
  pAppearsRange: [number, number]; // ~90% range on pAppearsEver
  grabProbability: number; // P(we book it | it appeared)
  medianLifetimeSec: number | null; // how long acceptable availability persists
  regime: "fast (drop-style)" | "slow (cancellation-friendly)" | "unknown";
  episodes: number; // distinct dates observed for this venue+dow+party
  appeared: number; // of those, how many showed an acceptable slot
  totalPolls: number;
  confidence: "low" | "medium" | "high";
}

function timeToMin(t: string): number {
  const [h, m] = t.split(":").map(Number);
  return h * 60 + m;
}

function dow(date: string): number {
  return new Date(`${date}T00:00:00`).getDay();
}

function median(xs: number[]): number {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function clamp(x: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, x));
}

/** Does this slot time satisfy the target's preference/window? Mirrors pickSlot. */
function acceptable(time: string, q: OddsQuery): boolean {
  const hasWindow = !!(q.earliest || q.latest);
  if (q.preferredTimes?.length) {
    if (q.preferredTimes.includes(time)) return true;
    if (!hasWindow) return false;
  }
  const m = timeToMin(time);
  if (q.earliest && m < timeToMin(q.earliest)) return false;
  if (q.latest && m > timeToMin(q.latest)) return false;
  return true;
}

export function estimateOdds(
  obs: Observation[],
  q: OddsQuery,
): OddsEstimate {
  const pollSec = q.pollIntervalSec ?? 5;
  const bookLatencySec = q.bookLatencySec ?? 2;
  const targetDow = dow(q.date);

  const byDate = new Map<string, Observation[]>();
  for (const o of obs) {
    if (o.venueId !== q.venueId || o.partySize !== q.partySize) continue;
    if (dow(o.date) !== targetDow) continue;
    (byDate.get(o.date) ?? byDate.set(o.date, []).get(o.date)!).push(o);
  }

  let episodes = 0;
  let appeared = 0;
  let totalPolls = 0;
  const runDurations: number[] = [];
  const gaps: number[] = [];

  for (const polls of byDate.values()) {
    episodes++;
    polls.sort((a, b) => a.ts - b.ts);
    totalPolls += polls.length;
    let inRun = false;
    let runStart = 0;
    let lastTs = 0;
    let episodeAppeared = false;
    for (let i = 0; i < polls.length; i++) {
      if (i > 0) gaps.push((polls[i].ts - polls[i - 1].ts) / 1000);
      const hit = polls[i].times.some((t) => acceptable(t, q));
      if (hit) {
        episodeAppeared = true;
        if (!inRun) {
          inRun = true;
          runStart = polls[i].ts;
        }
        lastTs = polls[i].ts;
      } else if (inRun) {
        runDurations.push((lastTs - runStart) / 1000);
        inRun = false;
      }
    }
    if (inRun) runDurations.push((lastTs - runStart) / 1000);
    if (episodeAppeared) appeared++;
  }

  const a = (q.priorAppearsA ?? 1) + appeared;
  const b = (q.priorAppearsB ?? 3) + (episodes - appeared);
  const pAppearsEver = a / (a + b);
  const sd = Math.sqrt((a * b) / ((a + b) ** 2 * (a + b + 1)));
  const pAppearsRange: [number, number] = [
    clamp(pAppearsEver - 1.64 * sd, 0, 1),
    clamp(pAppearsEver + 1.64 * sd, 0, 1),
  ];

  const resolution = gaps.length ? median(gaps) : pollSec;
  const lifetimes = runDurations.map((d) => (d === 0 ? resolution : d));
  const medianLifetimeSec = lifetimes.length ? median(lifetimes) : null;

  let grabProbability: number;
  if (medianLifetimeSec == null || appeared < 2) {
    grabProbability = 0.5;
  } else {
    grabProbability = clamp(
      medianLifetimeSec / (pollSec + bookLatencySec),
      0.05,
      1,
    );
  }

  const regime: OddsEstimate["regime"] =
    medianLifetimeSec == null
      ? "unknown"
      : medianLifetimeSec < 10
        ? "fast (drop-style)"
        : "slow (cancellation-friendly)";

  const confidence: OddsEstimate["confidence"] =
    episodes >= 10 ? "high" : episodes >= 4 ? "medium" : "low";

  return {
    pLand: pAppearsEver * grabProbability,
    pAppearsEver,
    pAppearsRange,
    grabProbability,
    medianLifetimeSec,
    regime,
    episodes,
    appeared,
    totalPolls,
    confidence,
  };
}

const pct = (x: number) => `${(x * 100).toFixed(0)}%`;

export function formatOdds(e: OddsEstimate, label: string): string {
  const lifetime =
    e.medianLifetimeSec == null
      ? "n/a"
      : e.medianLifetimeSec < 10
        ? `~${e.medianLifetimeSec.toFixed(1)}s`
        : `~${Math.round(e.medianLifetimeSec / 60)}m`;
  const lines = [
    `${label}: ≈ ${pct(e.pLand)} to land  [confidence: ${e.confidence}]`,
    `  appears during watch: ${pct(e.pAppearsEver)} ` +
      `(range ${pct(e.pAppearsRange[0])}–${pct(e.pAppearsRange[1])})`,
    `  grab if it appears:   ${pct(e.grabProbability)} ` +
      `(slot persists ${lifetime}, ${e.regime})`,
    `  based on ${e.appeared}/${e.episodes} matching days, ${e.totalPolls} polls`,
  ];
  if (e.confidence === "low") {
    lines.push(
      `  ⚠ thin data — run dry-run watches on similar days to sharpen this`,
    );
  }
  return lines.join("\n");
}
