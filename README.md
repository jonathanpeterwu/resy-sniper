# resy-sniper

A small TypeScript CLI for keeping a **watchlist** of restaurant tables and
auto-booking them on Resy the moment a matching slot appears. Zero runtime
dependencies — just Node 22+ (uses the built-in `fetch`, `WebSocket`, and `--env-file`).

## Disclaimer

**This software is provided for educational and personal use only.**

- This tool interacts with Resy's **internal, unofficial API**. It is not
  endorsed, sponsored, or sanctioned by Resy or American Express.
- Using automated tools to interact with Resy **may violate their Terms of
  Service**. Your account could be rate-limited, suspended, or banned.
- The authors assume **no liability** for any consequences arising from the use
  of this software, including but not limited to account restrictions, failed
  reservations, financial loss, or legal action.
- Endpoints change without notice. This tool may break at any time.
- **You are solely responsible** for how you use this tool. Keep polling
  intervals reasonable (`POLL_MS >= 5000`) and do not use it for mass-booking
  or commercial resale of reservations.
- This project is not affiliated with Resy, American Express, or any restaurant.

By using this software you acknowledge these risks and accept full
responsibility.

## What it does

- Maintains a JSON watchlist of `{ venue, date, party size, preferred times }`.
- Polls Resy's availability endpoint and books the best matching slot.
- Three modes: steady `run` polling, `drop` (sleep until a release time, then
  burst-poll), and `fastdrop` (low-latency racer for sub-second drops).
- Estimates your booking odds based on historical observation data.

## Quick start

```bash
git clone https://github.com/YOUR_USER/resy-sniper.git
cd resy-sniper
npm install
npm run build
```

### Get your credentials (browser login)

```bash
node scripts/grab-creds.mjs
```

This opens Chrome, you log in to resy.com, and the script auto-captures your
API key + auth token via Chrome DevTools Protocol. Credentials are saved to
`auth.json` and `.env` automatically.

### Add a target and start watching

```bash
# Find a venue ID
node scripts/grab-venues.mjs le-bernardin via-carota torrisi

# Add to watchlist (party size prompts interactively, default 2)
npm run add -- 1387 2026-06-23 2 19:00,19:30 --window 17:30-20:30 --name "Le Bernardin"

# Verify (no booking)
node --env-file=.env dist/cli.js run --dry-run

# Go live
npm run watch
```

## Usage

```bash
# Watchlist management
npm run add -- <venueId> <date> [partySize] [times CSV] [--window HH:MM-HH:MM] [--name "X"]
npm run list
node dist/cli.js remove <id>

# Auth management
npm run auth -- set <token>      # manually save a token
npm run auth -- show             # check stored token
npm run auth -- clear            # remove stored token

# Run modes
npm run watch                    # steady polling until everything books
npm run drop -- <ISO datetime>   # wait for release time, then burst-poll

# Fast-fire for sub-second drops
node --env-file=.env dist/cli.js fastdrop <venueId> <date> <partySize> \
  <dropISO> [times] --concurrency 4 --name "X"

# Estimate booking odds
node dist/cli.js odds <venueId> <date> <partySize> [times] [--window] [--poll SEC]
```

## Fast-fire (`fastdrop`)

For tables that vanish in a fraction of a second at a fixed release time,
poll-and-react is too slow. `fastdrop` instead:

1. **Warms the keep-alive socket** ~20s before the drop (no TLS handshake at fire time).
2. **Measures server clock skew** from the API's `Date` header and fires relative
   to the *server's* clock.
3. **Races a few find workers** at the drop; the first to spot an acceptable slot
   pipelines straight into details→book under a lock (no double-book).

**Biggest lever is where you run it:** the find→details→book chain is three
round trips, so a us-east host near Resy's origin lands it in ~150–250ms.

## Deploy to us-east-1

Terraform config in `infra/` provisions:
- **EC2 t4g.nano** (~$3/month) — always-on, low-latency to Resy
- **S3** — persistent watchlist + odds log
- **SSM Parameter Store** — encrypted credential storage
- **SES** — email notification on booking

```bash
cd infra
cp terraform.tfvars.example terraform.tfvars   # fill in your values
terraform init && terraform apply
```

Set `STORAGE_BACKEND=s3` and `S3_BUCKET=<bucket>` in the EC2 environment.

## Docker

```bash
npm run docker:build
npm run docker:run          # uses docker-compose.yml with volume mount
npm run docker:logs
npm run docker:stop
```

## Using with Claude Code

This project includes a `CLAUDE.md` with full context. Claude Code can:

```
/resy-auth                   # capture credentials via browser
npm run watch                # start polling
npm run add -- ...           # add targets
```

## Using with Codex

See `AGENTS.md` for setup instructions. Key points:
- `npm install && npm run build` to set up
- Credentials require interactive browser login (`node scripts/grab-creds.mjs`)
- Verify with `node --env-file=.env dist/cli.js run --dry-run`

## Layout

```
src/
  cli.ts          entry point
  resy-client.ts  Resy API (find/details/book)
  sniper.ts       slot matching + polling engine
  fast-fire.ts    low-latency drop racer
  watchlist.ts    JSON-persisted targets
  odds.ts         observation log + estimator
  auth-store.ts   persistent token storage
  health.ts       container health check
  http.ts         fetch with timeout + retry
  storage.ts      file / S3 storage adapter
  notify.ts       SES email notification
  types.ts        shared interfaces
scripts/
  grab-creds.mjs  browser credential capture (CDP)
  grab-venues.mjs venue slug → ID resolver (CDP)
infra/
  main.tf         Terraform (EC2 + S3 + SSM + SES)
```

## License

MIT
