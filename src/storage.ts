/**
 * Pluggable blob storage for watchlist + odds log.
 *
 * FileStore  — local filesystem (default, Docker volume)
 * S3Store    — AWS S3 (for EC2 / cloud deployment)
 *
 * Selected via STORAGE_BACKEND=local|s3
 */

import { promises as fs } from "fs";
import { dirname } from "path";

export interface BlobStore {
  get(key: string): Promise<string | undefined>;
  put(key: string, data: string): Promise<void>;
  append(key: string, line: string): Promise<void>;
}

// ---------------------------------------------------------------------------
// Local filesystem
// ---------------------------------------------------------------------------

export class FileStore implements BlobStore {
  constructor(private basePath: string = ".") {}

  private resolve(key: string): string {
    return key.startsWith("/") ? key : `${this.basePath}/${key}`;
  }

  async get(key: string): Promise<string | undefined> {
    try {
      return await fs.readFile(this.resolve(key), "utf8");
    } catch {
      return undefined;
    }
  }

  async put(key: string, data: string): Promise<void> {
    const p = this.resolve(key);
    await fs.mkdir(dirname(p), { recursive: true });
    await fs.writeFile(p, data);
  }

  async append(key: string, line: string): Promise<void> {
    const p = this.resolve(key);
    await fs.mkdir(dirname(p), { recursive: true });
    await fs.appendFile(p, line + "\n");
  }
}

// ---------------------------------------------------------------------------
// AWS S3  (uses the AWS SDK v3 — only loaded when STORAGE_BACKEND=s3)
// ---------------------------------------------------------------------------

export class S3Store implements BlobStore {
  private bucket: string;
  private prefix: string;
  private client: S3Client | undefined;

  constructor(bucket: string, prefix = "resy-sniper/") {
    this.bucket = bucket;
    this.prefix = prefix;
  }

  private async s3(): Promise<S3Client> {
    if (this.client) return this.client;
    // Dynamic import so the SDK isn't required for local-only usage.
    const { S3Client: Ctor } = await import("@aws-sdk/client-s3");
    this.client = new Ctor({});
    return this.client;
  }

  private key(k: string): string {
    return `${this.prefix}${k}`;
  }

  async get(key: string): Promise<string | undefined> {
    const { GetObjectCommand } = await import("@aws-sdk/client-s3");
    try {
      const res = await (await this.s3()).send(
        new GetObjectCommand({ Bucket: this.bucket, Key: this.key(key) }),
      );
      return await res.Body?.transformToString("utf-8");
    } catch (err: unknown) {
      if ((err as { name?: string }).name === "NoSuchKey") return undefined;
      throw err;
    }
  }

  async put(key: string, data: string): Promise<void> {
    const { PutObjectCommand } = await import("@aws-sdk/client-s3");
    await (await this.s3()).send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: this.key(key),
        Body: data,
        ContentType: "application/json",
      }),
    );
  }

  async append(key: string, line: string): Promise<void> {
    // S3 doesn't support append — read-modify-write.
    // Acceptable for odds-log at poll cadence; not for high-throughput.
    const existing = (await this.get(key)) ?? "";
    await this.put(key, existing + line + "\n");
  }
}

// Satisfy TypeScript — the real type comes from the dynamic import.
type S3Client = { send(cmd: unknown): Promise<{ Body?: { transformToString(enc: string): Promise<string> } }> };

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export function createStore(backend: string, s3Bucket?: string, s3Prefix?: string): BlobStore {
  if (backend === "s3") {
    if (!s3Bucket) throw new Error("S3_BUCKET is required when STORAGE_BACKEND=s3");
    return new S3Store(s3Bucket, s3Prefix);
  }
  return new FileStore();
}
