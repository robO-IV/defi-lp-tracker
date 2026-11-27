/**
 * snapshot — the headless daily fetcher. Run by cron at 00:00 UTC on the Pi:
 *   tsx pi-fetcher/snapshot.ts
 *
 * It reuses the app's EXACT pipeline (buildEnrichedPositions) so the data is
 * identical to a browser refresh, then maps each position to an ObserveItem (the
 * positionHistoryStore contract) and appends a dated JSON file to the history
 * dir. The app later reads these files and feeds them through observeBatch, so
 * browser history and Pi history merge on `chain:positionId`.
 *
 * Read-only: it reads chain + API data and writes ONE local JSON file. It never
 * pushes, mutates positions, or touches the app's state.
 */

import './shim' // MUST be first — polyfills localStorage, loads .env, sets bases

import { writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { homedir } from 'node:os'
import { buildEnrichedPositions, type PriceLookup } from '../src/services/buildEnrichedPositions'
import { getCurrentPrice, getHistoricalPrice } from '../src/services/priceService'
import { tickToPrice } from '../src/services/positionCalculator'
import type { ChainKey } from '../src/config/contracts'
import type { LPPosition } from '../src/types/positions'
import type { ObserveItem } from '../src/stores/positionHistoryStore'
import { loadWallets, type WalletConfig } from './wallets'

// ── prices: a plain in-flight-dedup wrapper over priceService (mirrors the app's
// priceStore, minus Pinia). priceService owns the real cache. ──
const inflight = new Map<string, Promise<number | null>>()
const prices: PriceLookup = {
  current(chain, token) {
    const k = `cur:${chain}:${token.toLowerCase()}`
    if (!inflight.has(k)) inflight.set(k, getCurrentPrice(chain, token))
    return inflight.get(k)!
  },
  historical(chain, token, ts, symbol) {
    const k = `hist:${chain}:${token.toLowerCase()}:${Math.floor(ts / 3600)}`
    if (!inflight.has(k)) inflight.set(k, getHistoricalPrice(chain, token, ts, symbol))
    return inflight.get(k)!
  },
}

/** Map an enriched LPPosition → ObserveItem, exactly as positionsStore does. */
function toObserveItem(p: LPPosition): ObserveItem {
  return {
    chain: p.chain,
    id: p.id,
    inRange: p.status === 'in-range',
    createdAtTs: p.createdAtTimestamp,
    valueUsd: p.currentValueUsd ?? 0,
    unclaimedFeesUsd: p.fees.totalUsd ?? 0,
    unclaimedEmissionsUsd: p.rewards.reduce((s, r) => s + (r.usd ?? 0), 0),
    // v5 rich fields (same as the app's observeBatch caller)
    currentValue0Usd: p.currentValue0Usd,
    currentValue1Usd: p.currentValue1Usd,
    pairPrice: tickToPrice(p.pool.currentTick, p.pool.token0.decimals, p.pool.token1.decimals),
    currentTick: p.pool.currentTick,
    entryValue0Usd: p.entryValue0Usd,
    entryValue1Usd: p.entryValue1Usd,
    depositedToken0: p.depositedToken0,
    depositedToken1: p.depositedToken1,
    principalUsd: p.principalUsd,
    // feeYieldAprFrac left undefined here too — pool-metrics enrichment is a
    // later add; the app's live refresh also leaves it null.
  }
}

async function run() {
  const startedAt = new Date().toISOString()
  const wallets = loadWallets()
  if (wallets.length === 0) {
    console.error('[snapshot] no wallets configured (pi-fetcher/wallets.json). Nothing to do.')
    process.exit(1)
  }

  const allItems: ObserveItem[] = []
  const allErrors: string[] = []

  for (const w of wallets) {
    const errors: string[] = []
    // `wants` from the wallet config; defaults to pharaoh on avalanche when a
    // chain lists no protocols (today's single-protocol reality, scale-ready).
    const wants = (chain: ChainKey, protocol: 'pharaoh' | 'uniswap') => {
      const entry = w.chains.find((c) => c.chain === chain)
      if (!entry) return false
      if (!entry.protocols || entry.protocols.length === 0) {
        return chain === 'avalanche' && protocol === 'pharaoh'
      }
      return entry.protocols.includes(protocol)
    }
    const chains = w.chains.map((c) => c.chain)

    try {
      const { positions } = await buildEnrichedPositions({
        address: w.address,
        chains,
        wants,
        prices,
        onError: (m) => errors.push(m),
      })
      // match the app: drop closed positions from the snapshot
      const open = positions.filter((p) => p.status !== 'closed')
      allItems.push(...open.map(toObserveItem))
      console.info(`[snapshot] ${w.address.slice(0, 8)}… → ${open.length} open position(s)`)
    } catch (e) {
      errors.push(`${w.address.slice(0, 8)}…: fatal — ${(e as Error).message}`)
    }
    allErrors.push(...errors)
  }

  // ── write the dated file ──
  const dir = process.env.DEFI_HISTORY_DIR || resolve(homedir(), 'defi-history')
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  const day = new Date().toISOString().slice(0, 10) // YYYY-MM-DD (UTC)
  const file = resolve(dir, `${day}.json`)
  const payload = {
    day,
    fetchedAt: startedAt,
    finishedAt: new Date().toISOString(),
    count: allItems.length,
    items: allItems,
    errors: allErrors,
  }
  writeFileSync(file, JSON.stringify(payload, null, 2))
  console.info(`[snapshot] wrote ${allItems.length} item(s) → ${file}`)
  if (allErrors.length) {
    console.warn(`[snapshot] ${allErrors.length} non-fatal error(s):`)
    for (const e of allErrors) console.warn(`  - ${e}`)
  }
}

run().catch((e) => {
  console.error('[snapshot] unhandled failure:', e)
  process.exit(1)
})
