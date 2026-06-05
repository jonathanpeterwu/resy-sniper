/**
 * Persistent file-based auth token storage.
 * Survives process restarts — backed by a simple JSON file on disk
 * (or a Docker volume / EBS mount).
 */

import { promises as fs } from "fs";
import { dirname } from "path";

export interface StoredAuth {
  authToken: string;
  capturedAt: number; // epoch ms
  paymentMethodId?: number;
}

export class AuthStore {
  private cached: StoredAuth | undefined;

  constructor(private path: string) {}

  async load(): Promise<StoredAuth | undefined> {
    if (this.cached) return this.cached;
    try {
      const raw = await fs.readFile(this.path, "utf8");
      this.cached = JSON.parse(raw) as StoredAuth;
      return this.cached;
    } catch {
      return undefined;
    }
  }

  async save(auth: StoredAuth): Promise<void> {
    await fs.mkdir(dirname(this.path), { recursive: true });
    await fs.writeFile(this.path, JSON.stringify(auth, null, 2));
    this.cached = auth;
  }

  async clear(): Promise<void> {
    try {
      await fs.unlink(this.path);
    } catch {
      /* already gone */
    }
    this.cached = undefined;
  }

  /** Best available token: stored file → env var fallback. */
  async resolve(
    envToken?: string,
  ): Promise<{ token: string; paymentMethodId?: number } | undefined> {
    const stored = await this.load();
    if (stored?.authToken) {
      return { token: stored.authToken, paymentMethodId: stored.paymentMethodId };
    }
    if (envToken) return { token: envToken };
    return undefined;
  }

  /** Age of the stored token in ms, or null if nothing stored. */
  async tokenAgeMs(): Promise<number | null> {
    const stored = await this.load();
    return stored ? Date.now() - stored.capturedAt : null;
  }
}
