# CLAUDE.md — resy-sniper

## What this is

CLI tool that monitors Resy for restaurant availability and auto-books matching slots. Zero runtime dependencies — Node 22+ only.

## Quick start

```bash
npm install && npm run build
node scripts/grab-creds.mjs          # opens Chrome → log in → credentials captured
node --env-file=.env dist/cli.js run --dry-run   # verify
```

## Commands

```bash
npm run build                        # compile TypeScript
npm run watch                        # poll all watchlist targets (needs .env)
npm run add -- <venueId> <date> [partySize] [times] --window HH:MM-HH:MM --name "X"
npm run list                         # show watchlist
npm run drop -- <ISO datetime>       # burst-poll at a release time
npm run auth -- show|set|clear       # manage stored auth token
node scripts/grab-creds.mjs          # capture credentials via browser CDP
node scripts/grab-venues.mjs <slug>  # resolve venue slug → venue ID
```

## Layout

```
src/
  cli.ts          entry point + arg parsing
  resy-client.ts  Resy API: find (POST /4/find), details, book
  sniper.ts       slot matching + poll/burst engine
  fast-fire.ts    low-latency drop racer
  watchlist.ts    JSON-persisted targets (FileStore or S3Store)
  odds.ts         observation log + booking likelihood estimator
  auth-store.ts   persistent token storage
  health.ts       GET /health for container liveness
  http.ts         fetch with timeout + retry (429/5xx backoff)
  storage.ts      BlobStore interface (FileStore / S3Store)
  notify.ts       SES email on booking
  types.ts        shared interfaces
scripts/
  grab-creds.mjs  browser CDP credential capture
  grab-venues.mjs browser CDP venue ID resolver
infra/
  main.tf         EC2 t4g.nano + S3 + SSM + SES (us-east-1)
```

## Key patterns

- **POST /4/find** — Resy switched from GET to POST; body is JSON `{venue_id, day, party_size, lat, long}`
- **Auth**: `Authorization: ResyAPI api_key="..."` + `X-Resy-Auth-Token` header. Tokens expire — re-run `grab-creds.mjs`
- **Slot matching**: exact preferred times first → window fallback → closest-to-anchor sort
- **Graceful shutdown**: SIGTERM/SIGINT → AbortSignal propagates through sleep + poll loop
- **Storage**: `STORAGE_BACKEND=local` (filesystem) or `s3` (AWS S3 for EC2 deployment)

## Env vars

Required: `RESY_API_KEY`, `RESY_AUTH_TOKEN` (or run `grab-creds.mjs`)
Optional: `POLL_MS` (default 5000), `WATCHLIST_PATH`, `AUTH_STORE_PATH`, `HEALTH_PORT`,
          `STORAGE_BACKEND`, `S3_BUCKET`, `NOTIFY_EMAIL`, `AWS_REGION`

## Testing changes

```bash
npx tsc --noEmit                     # type-check
npm run build                        # compile
node --env-file=.env dist/cli.js run --dry-run   # verify against live API (no booking)
```

## Don't

- Commit `.env`, `auth.json`, or `watchlist.json`
- Set `POLL_MS` below 3000 — Resy rate-limits aggressively
- Retry the `/3/book` endpoint — it's not idempotent
