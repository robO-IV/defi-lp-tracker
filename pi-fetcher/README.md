# pi-fetcher — unattended daily position snapshots

A headless daily fetcher for the DeFi tracker. It runs the app's **exact** refresh
pipeline (`buildEnrichedPositions`) with no browser, maps each position to an
`ObserveItem` (the `positionHistoryStore` contract), and appends a dated JSON file
to a history directory. The app later reads those files so browser history and Pi
history merge on `chain:positionId`.

**Read-only.** It reads chain + API data and writes one local JSON file per day.
It never pushes, mutates positions, or touches the app's state.

## Why a repo checkout (not a copied bundle)

The fetcher imports the app's real services from `../src/…`, so it stays in sync
with the app automatically: improve a service, push, and the Pi picks it up on its
next `git pull`. A copied bundle would drift. The Pi therefore runs a checkout of
this repo.

## One-time setup on the Pi (Debian/arm64 — himbeer4-1)

Node + tsx already installed (`node -v`, `tsx -v` to confirm). Then:

```bash
cd ~
git clone <your-repo-url> defi-lp-tracker        # clone once
cd defi-lp-tracker
npm install                                       # deps once (ethers, axios, pinia, dotenv, tsx)

# config — secrets, NEVER committed (see .gitignore)
cp pi-fetcher/.env.example      pi-fetcher/.env
cp pi-fetcher/wallets.example.json pi-fetcher/wallets.json
nano pi-fetcher/.env            # paste your 4 API keys
chmod 600 pi-fetcher/.env       # lock it down
nano pi-fetcher/wallets.json    # paste your real wallet address

mkdir -p ~/defi-history         # where snapshots are written

# test run — should print "wrote N item(s) → …/defi-history/YYYY-MM-DD.json"
tsx pi-fetcher/snapshot.ts
```

Check the output file: `cat ~/defi-history/$(date -u +%F).json` — you should see
your positions as `items`, with `errors` empty (or only benign ones).

> `dotenv` and `tsx` are needed. If `npm install` didn't pull them (they may not be
> in the app's dependencies), add them: `npm install --save-dev tsx dotenv`.

## Schedule it (cron, 00:00 UTC)

```bash
crontab -e
```

Add this line (pulls latest code, runs, logs):

```cron
0 0 * * * cd $HOME/defi-lp-tracker && git pull --quiet && $(command -v tsx) pi-fetcher/snapshot.ts >> $HOME/defi-history/fetch.log 2>&1
```

`cron` runs in a minimal shell, so `tsx` is referenced by full path via
`$(command -v tsx)`. Confirm it resolves: `command -v tsx` should print a path. If
`git pull` ever prompts for credentials, use a deploy key or a read-only token so
the cron stays unattended.

## What a snapshot contains

Each day's `YYYY-MM-DD.json`:

```json
{
  "day": "2026-11-26",
  "fetchedAt": "…", "finishedAt": "…",
  "count": 17,
  "items": [ { "chain": "avalanche", "id": "648725", "inRange": true,
              "valueUsd": 869.71, "entryValue0Usd": …, "principalUsd": …, … } ],
  "errors": []
}
```

`items` are `ObserveItem`s — the same shape the app's `observeBatch` accepts.

## Config shapes

**`wallets.json`** — a list (scales to many wallets/chains; one today):

```json
[
  { "address": "0x…", "chains": [ { "chain": "avalanche", "protocols": ["pharaoh"] } ] }
]
```

`protocols` is optional; omit it and the fetcher defaults to Pharaoh on Avalanche.

**`.env`** — the same `VITE_*` keys the app uses (see `.env.example`). The shim
loads this and points the services at direct upstream URLs (the app's Vite proxy
doesn't exist headless).

## Serving to the app (later)

Snapshots accumulate in `~/defi-history/`. Wiring the app to read them — over the
Samba share you already run, or a small Tailnet HTTP endpoint — is a separate
step. The files are ready whenever that's built.

## Troubleshooting

- **"no wallets configured"** → you didn't create `wallets.json` (only the
  `.example`). Copy it and set your address.
- **Many `Missing current price …` errors** → CoinGecko rate limit. Set
  `VITE_COINGECKO_API_KEY` in `.env` to raise it.
- **`Cannot find module 'ethers'`** → run `npm install` in the repo root.
- **`localStorage is not defined`** → the shim import isn't first; snapshot.ts
  must `import './shim'` on line 1 (it does — don't reorder).

---

## Serving history to the app (Tailscale)

The daily fetcher also maintains a rolling `~/defi-history/history.json` (all days,
one entry each, deduped). A tiny server exposes it over your Tailnet so the app can
fetch it. Browsers can't read file shares, so this HTTP endpoint is how the Vue app
gets the history.

### One-time server setup (on the Pi)

```bash
# 1. find your Pi's Tailscale name / IP (you'll point the app at this)
tailscale ip -4            # e.g. 100.x.y.z
tailscale status           # shows the Pi's magicDNS name too

# 2. test the server by hand first
cd ~/defi-lp-tracker
node_modules/.bin/tsx pi-fetcher/server.ts
# prints "serving …/defi-history on http://0.0.0.0:8787". Leave it running and,
# from another device on your Tailnet, open:  http://<pi-name-or-ip>:8787/history.json
# You should get JSON back. Ctrl-C to stop the test.

# 3. install it as a service so it's always on (survives reboots)
#    EDIT the username/home paths in the unit file first if not "buttermania".
sudo cp pi-fetcher/history-server.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now history-server
systemctl status history-server          # expect "active (running)"
```

Logs: `journalctl -u history-server -f`. Restart after edits:
`sudo systemctl restart history-server`.

### Pointing the app at it

The app fetches `http://<pi-tailnet-name-or-ip>:8787/history.json`. Set that URL in
the app (an env var / config — see the app-side wiring). Both devices must be on the
same Tailnet, and the app must be served over HTTP (local `npm run dev`) — a browser
blocks an HTTPS page fetching an HTTP endpoint (mixed content). If you later host the
app over HTTPS, enable Tailscale HTTPS certs on the Pi and serve the endpoint over
https instead.

### What history.json looks like

```json
{
  "updatedAt": "2026-11-27T…",
  "dayCount": 5,
  "days": [
    { "day": "2026-11-23", "fetchedAt": "…", "items": [ /* ObserveItem[] */ ] },
    { "day": "2026-11-24", "fetchedAt": "…", "items": [ … ] }
  ]
}
```

The app reads `days` oldest→newest and feeds each day's `items` through
`observeBatch`, merging the Pi's history with the browser's own.