import { randomUUID } from "crypto";
import { WatchTarget } from "./types.js";
import { BlobStore, FileStore } from "./storage.js";

export class Watchlist {
  private targets: WatchTarget[] = [];
  private store: BlobStore;
  private key: string;

  constructor(pathOrStore: string | BlobStore = "./watchlist.json") {
    if (typeof pathOrStore === "string") {
      this.store = new FileStore();
      this.key = pathOrStore;
    } else {
      this.store = pathOrStore;
      this.key = "watchlist.json";
    }
  }

  async load(): Promise<void> {
    const raw = await this.store.get(this.key);
    this.targets = raw ? JSON.parse(raw) : [];
  }

  async save(): Promise<void> {
    await this.store.put(this.key, JSON.stringify(this.targets, null, 2));
  }

  all(): WatchTarget[] {
    return this.targets;
  }

  /** Targets still worth polling: enabled and not yet booked. */
  active(): WatchTarget[] {
    return this.targets.filter((t) => t.enabled && !t.bookedReservationId);
  }

  add(t: Omit<WatchTarget, "id" | "enabled">): WatchTarget {
    const target: WatchTarget = { ...t, id: randomUUID(), enabled: true };
    this.targets.push(target);
    return target;
  }

  remove(id: string): void {
    this.targets = this.targets.filter((t) => t.id !== id);
  }

  markBooked(id: string, reservationId: string): void {
    const t = this.targets.find((x) => x.id === id);
    if (t) {
      t.bookedReservationId = reservationId;
      t.enabled = false;
    }
  }
}
