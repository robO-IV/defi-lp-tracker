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
