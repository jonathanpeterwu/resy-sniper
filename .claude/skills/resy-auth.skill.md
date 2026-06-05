---
name: resy-auth
description: Open Resy in a browser window, capture API credentials via CDP, and save them locally — no manual .env editing needed.
activates_on:
  - /resy-auth
  - resy login
  - resy credentials
  - grab resy token
  - resy setup
---

# Resy Auth Capture

Opens Chrome, navigates to resy.com, waits for the user to log in, and automatically captures the API key + auth token from network traffic via Chrome DevTools Protocol.

## Steps

1. Run the credential grabber script:
   ```bash
   node scripts/grab-creds.mjs
   ```

2. The script will:
   - Launch Chrome (or connect to existing CDP instance on port 9223)
   - Navigate to resy.com
   - Print instructions for the user to log in
   - Automatically intercept `api.resy.com` requests
   - Extract `Authorization: ResyAPI api_key="..."` and `X-Resy-Auth-Token`
   - Save to `auth.json` (persistent auth store)
   - Save/update `.env` with both values

3. After capture, verify the credentials work:
   ```bash
   node --env-file=.env dist/cli.js auth show
   ```

4. Optionally do a dry-run to confirm API connectivity:
   ```bash
   node --env-file=.env dist/cli.js run --dry-run
   ```
   Use Ctrl+C to stop after a few polls.

## Troubleshooting

- **Port conflict**: If port 9223 is in use, set `CDP_PORT=9224 node scripts/grab-creds.mjs`
- **Chrome not found**: Install Google Chrome, or set the path manually in the script
- **Token expired**: Re-run `/resy-auth` — tokens expire periodically
- **No API calls captured**: After logging in, click on any restaurant page to trigger API requests

## Environment

The script requires no dependencies beyond Node 22+. It uses:
- Node's built-in `fetch` for CDP HTTP API
- Node's built-in `WebSocket` for CDP protocol
- Chrome's remote debugging protocol (CDP)

## Files Modified

- `auth.json` — persistent auth token store
- `.env` — RESY_API_KEY and RESY_AUTH_TOKEN values
