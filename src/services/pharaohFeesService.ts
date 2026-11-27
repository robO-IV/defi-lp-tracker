import axios from 'axios'
import { readEnv } from '../config/env'

/**
 * pharaohFeesService — REALIZED trailing-7d swap fees per Pharaoh pool, from the
 * "kingdom" indexer that powers phar.gg (and DefiLlama's Pharaoh fee numbers).
 *
 * Why: Pharaoh (Ramses fork) uses DYNAMIC fees, so `volume × base fee tier` badly
 * understates gauged pools (measured ~2.7× on WETH.e/WAVAX). This reads ACTUAL
 * fees collected, so Discovery's fee-yield can be real, not estimated.
 *
 * Endpoint (keyless, Hasura-style GraphQL):
 *   https://gateway.kingdomsubgraph.com/avalanche/subgraph/v1/graphql
 * Entity ClPoolHourData — one row per pool per hour. Verified field facts:
 *   - `pool` is CHAIN-PREFIXED, lowercase: "43114:0x…" (a bare address → 0 rows).
 *   - `startOfHour` is unix SECONDS; `feesUSD`/`volumeUSD` are strings.
 *   - `pool: { _in: [...] }` batches all pools in one query (confirmed).
 * We sum `feesUSD` over the trailing 7 days (168 hourly rows/pool) per pool.
 *
 * Called through a `/kingdom` dev proxy (CORS / keep the call same-origin), same
 * pattern as `/dexpaprika` and `/cg-api`.
 *
 * DEFENSIVE: best-effort. Any failure/throttle → returns an empty map, and the
 * caller falls back to the base-tier fee ESTIMATE. The feature never breaks.
 */

const KINGDOM_BASE = readEnv('VITE_KINGDOM_BASE') ?? '/kingdom'
const AVAX_CHAIN_ID = 43114
const SEVEN_DAYS_SEC = 7 * 86_400

// ── cache (memory + localStorage), keyed by the set of pools, short TTL ──
const CACHE_TTL_MS = 10 * 60_000
const LS_KEY = 'lp:pharaohFees:v1'
interface CacheEntry { ts: number; fees: Record<string, number> }
const mem = new Map<string, CacheEntry>()
try {
    const stored = JSON.parse(localStorage.getItem(LS_KEY) ?? '{}') as Record<string, CacheEntry>
    for (const [k, v] of Object.entries(stored)) mem.set(k, v)
} catch { /* ignore */ }
function saveCache() {
    try {
        const obj: Record<string, CacheEntry> = {}
        for (const [k, v] of mem) obj[k] = v
        localStorage.setItem(LS_KEY, JSON.stringify(obj))
    } catch { /* quota — memory still works */ }
}

// pool address → kingdom id ("43114:0x…", lowercase)
const toKingdomId = (addr: string) => `${AVAX_CHAIN_ID}:${addr.toLowerCase()}`

interface HourRow { pool: string; feesUSD: string }

/**
 * Realized trailing-7d fees (USD) for the given Pharaoh pool addresses.
 * Returns a map: lowercased pool ADDRESS → fees7dUsd. Missing/zero pools simply
 * aren't in the map (caller treats absent as "no realized data" → estimate).
 */
export async function fetchPharaohFees7d(addresses: string[]): Promise<Map<string, number>> {
    const out = new Map<string, number>()
    const addrsLower = [...new Set(addresses.map((a) => a.toLowerCase()))]
    if (addrsLower.length === 0) return out

    // cache key = sorted address set (the 7d window moves slowly; TTL handles it)
    const key = addrsLower.slice().sort().join(',')
    const hit = mem.get(key)
    if (hit && Date.now() - hit.ts < CACHE_TTL_MS) {
        for (const [a, f] of Object.entries(hit.fees)) out.set(a, f)
        return out
    }

    const now = Math.floor(Date.now() / 1000)
    const from = now - SEVEN_DAYS_SEC
    const ids = addrsLower.map(toKingdomId)
    // one batched query: all pools, trailing 7d. limit 1000 ≥ 168×(pools) up to ~5
    // pools; for larger sets we page with offset below.
    const query = /* GraphQL */ `
    query Fees7d($ids: [String!], $from: Int!, $to: Int!, $first: Int!, $skip: Int!) {
      items: ClPoolHourData(
        limit: $first
        offset: $skip
        where: { pool: { _in: $ids }, startOfHour: { _gt: $from, _lt: $to } }
      ) {
        pool
        feesUSD
      }
    }
  `

    try {
        // page through in case pools × 168 hrs exceeds one page (1000 rows)
        const PAGE = 1000
        const sums = new Map<string, number>() // kingdom id → fees
        let skip = 0
        for (let guard = 0; guard < 50; guard++) {
            const res = await axios.post(
                `${KINGDOM_BASE}/avalanche/subgraph/v1/graphql`,
                { query, variables: { ids, from, to: now, first: PAGE, skip } },
                { headers: { 'Content-Type': 'application/json' }, timeout: 20_000 },
            )
            if (res.data.errors?.length) throw new Error(res.data.errors[0].message)
            const rows: HourRow[] = res.data.data?.items ?? []
            for (const r of rows) {
                sums.set(r.pool, (sums.get(r.pool) ?? 0) + (Number(r.feesUSD) || 0))
            }
            if (rows.length < PAGE) break // last page
            skip += PAGE
        }

        // map kingdom ids back to plain addresses
        const feesByAddr: Record<string, number> = {}
        for (const [kid, fees] of sums) {
            const addr = kid.includes(':') ? kid.split(':')[1].toLowerCase() : kid.toLowerCase()
            feesByAddr[addr] = fees
            out.set(addr, fees)
        }
        mem.set(key, { ts: Date.now(), fees: feesByAddr })
        saveCache()
    } catch {
        // best-effort: on any failure, return whatever we have (likely empty) so the
        // caller degrades to the base-tier estimate. Do NOT cache a failure.
        return out
    }
    return out
}

/*
 * ── Vite proxy to add (vite.config.ts), beside /dexpaprika and /cg-api:
 *
 *   '/kingdom': {
 *     target: 'https://gateway.kingdomsubgraph.com',
 *     changeOrigin: true,
 *     rewrite: (p) => p.replace(/^\/kingdom/, ''),
 *   }
 */