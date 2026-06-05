# AGENTS.md — resy-sniper

Instructions for AI coding agents (Codex, Claude Code, Cursor, etc.)

## Setup

```bash
npm install
npm run build
```

Credentials are captured interactively via browser — run `node scripts/grab-creds.mjs` which opens Chrome, user logs in to resy.com, and the script auto-captures API key + auth token via CDP. This writes `auth.json` and `.env`.

## Architecture

Zero-dependency Node 22+ TypeScript CLI. No frameworks, no ORM, no bundler.

- `src/resy-client.ts` — HTTP client for Resy's unofficial API (POST /4/find, /3/details, /3/book)
- `src/sniper.ts` — poll engine with slot matching, graceful shutdown via AbortSignal
- `src/fast-fire.ts` — low-latency racer for timed drops (warm socket, clock skew correction)
- `src/watchlist.ts` — target persistence via BlobStore (file or S3)
- `src/cli.ts` — entry point, wires auth/health/storage/notifications

## Conventions

- ESM (`"type": "module"`) — all relative imports use `.js` extension
- Strict TypeScript, compiled to `dist/` via `tsc`
- No `any` — API responses use minimal typed interfaces in `resy-client.ts`
- Immutable patterns where practical
- `rfetch()` wrapper for all HTTP — timeout + retry on 429/5xx

## Verify changes

```bash
npx tsc --noEmit                                  # type-check
npm run build                                     # compile
node --env-file=.env dist/cli.js run --dry-run    # live API test (no booking)
```

## Gotchas

- **POST /4/find**: Resy migrated from GET to POST — body is JSON, not query params
- **Auth tokens expire**: re-run `node scripts/grab-creds.mjs` when 401/403 appear
- **Never retry /3/book**: not idempotent — could double-book
- **POLL_MS < 3000**: will trigger Resy rate limiting / account ban
- **Storage**: set `STORAGE_BACKEND=s3` + `S3_BUCKET` for cloud; default is local filesystem
