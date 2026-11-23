import axios from 'axios'
import { SUBGRAPH_IDS, subgraphUrl, type ChainKey } from '../config/contracts'
import type { Dex } from '../types/positions'
import { dexPaprikaSupports, searchPoolsDexPaprika, dexPaprikaChains } from './dexPaprikaService'

/**
 * poolSearchService — discover pools from a dex's subgraph (shared by the
 * Discovery tool AND the Entry Planner's pool search; they're separate tools
 * on this one service).
 *
 * Schema divergence (mapped Nov 2026):
 *  - Uniswap V3 (Eth, and Avax deployment): rich — totalValueLockedUSD,
 *    volumeUSD, feeTier, tokens. Full discovery metrics.
 *  - Pharaoh CL (Ramses fork, Avax): lean — id, feeTier, liquidity, tokens.
 *    NO USD aggregates. Rank/search on liquidity.
 * The normalized PoolResult carries USD metrics as OPTIONAL; lean dexes leave
 * them null and the UI shows liquidity instead.
 *
 * Results are CACHED (memory + localStorage, short TTL) per (dex, chain, query)
 * so repeat searches are instant and cheap — the resource-sparing design.
 */

export interface PoolResult {
    address: string
    chain: ChainKey
    dex: Dex
    token0: { address: string; symbol: string }
    token1: { address: string; symbol: string }
    feeTier: number           // hundredths of a bip (3000 = 0.30%)
    tvlUsd: number | null     // null when the dex's schema lacks it (Pharaoh)
    volumeUsd: number | null  // CUMULATIVE all-time volume; null when lacking
    // trailing-window volume (summed from daily data); null when the schema has
    // no poolDayData or the dex is lean. These are the decision-relevant numbers.
    vol24hUsd: number | null
    vol7dUsd: number | null
    vol30dUsd: number | null
    liquidity: string         // raw liquidity (always present)
    // REALIZED trailing-7d fees in USD (actual fees collected, dynamic fees
    // included). Only populated where a realized-fee source exists — Pharaoh via
    // the kingdom indexer. null → fee yield falls back to the base-tier estimate.
    feesUsd7d: number | null
}

// anchor tokens for lean-dex (Pharaoh) default view — symbol families so
// spelling variants (WETH/WETH.e, BTC/BTC.b/WBTC) still match.
const ANCHOR_SYMBOL_FAMILIES: string[][] = [
    ['wavax', 'avax'],
    ['usdc', 'usdc.e'],
    ['usdt', 'usdt.e'],
    ['weth', 'weth.e', 'eth'],
    ['btc', 'btc.b', 'wbtc', 'wbtc.e'],
]
const ANCHOR_SET = new Set(ANCHOR_SYMBOL_FAMILIES.flat())
function isAnchorSymbol(sym: string): boolean {
    return ANCHOR_SET.has(sym.toLowerCase().trim())
}

// which (dex, chain) pairs are searchable, and which subgraph serves each
interface SearchTarget {
    dex: Dex
    chain: ChainKey
    subgraphId: string
    rich: boolean // does the schema expose USD aggregates (TVL/volume)?
}

// once a target's schema richness is actually observed (via a failed rich
// query that fell back to lean), remember it so we don't re-probe every search.
const richnessOverride = new Map<string, boolean>()

export function searchTargets(): SearchTarget[] {
    const t: SearchTarget[] = []
    const eth = SUBGRAPH_IDS.uniswapV3Ethereum
    const avaxUni = SUBGRAPH_IDS.uniswapV3Avalanche
    const phar = SUBGRAPH_IDS.pharaohV3Avalanche
    const isReal = (id: string) => id && !id.startsWith('TODO')

    const withOverride = (st: SearchTarget): SearchTarget => {
        const o = richnessOverride.get(st.subgraphId)
        return o == null ? st : { ...st, rich: o }
    }

    if (isReal(eth)) t.push(withOverride({ dex: 'uniswap-v3', chain: 'ethereum', subgraphId: eth, rich: true }))
    if (isReal(avaxUni)) t.push(withOverride({ dex: 'uniswap-v3', chain: 'avalanche', subgraphId: avaxUni, rich: true }))
    if (isReal(phar)) t.push(withOverride({ dex: 'pharaoh-cl', chain: 'avalanche', subgraphId: phar, rich: false }))
    return t
}

/** dex+chain combos available, for the UI selectors. Union of subgraph targets
 * and DexPaprika-served dexes (deduped), so a DexPaprika-only dex still appears. */
export function availableDexChains(): { dex: Dex; chain: ChainKey }[] {
    const seen = new Set<string>()
    const out: { dex: Dex; chain: ChainKey }[] = []
    const add = (dex: Dex, chain: ChainKey) => {
        const k = `${dex}|${chain}`
        if (!seen.has(k)) { seen.add(k); out.push({ dex, chain }) }
    }
    for (const t of searchTargets()) add(t.dex, t.chain)
    for (const c of dexPaprikaChains()) add(c.dex, c.chain)
    return out
}

function targetFor(dex: Dex, chain: ChainKey): SearchTarget | null {
    return searchTargets().find((t) => t.dex === dex && t.chain === chain) ?? null
}

/** Distinct chains that have at least one searchable dex (for the chain dropdown). */
export function availableChains(): ChainKey[] {
    const seen = new Set<ChainKey>()
    for (const c of availableDexChains()) seen.add(c.chain)
    return [...seen]
}

/** All dexes searchable on a given chain. */
export function dexesOnChain(chain: ChainKey): Dex[] {
    return availableDexChains().filter((c) => c.chain === chain).map((c) => c.dex)
}

/**
 * Fetch top pools across EVERY dex on a chain, merged into one list. Powers the
 * chain-first Discovery flow: one pull per chain spans its dexes (Pharaoh +
 * Uniswap on Avalanche), so the token dropdowns can populate from real pools and
 * cross-dex compare is free. Per-dex failures are tolerated — a dead dex just
 * contributes nothing rather than failing the whole fetch.
 *
 * `perDex` caps each dex's contribution (keeps the merged set manageable). The
 * merged list is sorted by 7d volume desc so the most active pools lead.
 */
export async function searchPoolsAllDexes(
    chain: ChainKey,
    perDex = 50, // 50 per dex is ample for browse + dropdowns, and keeps the
    // Uniswap day-data enrichment small/fast (fewer pools → fewer
    // chunked queries). 100 mostly adds latency, not usefulness.
): Promise<PoolResult[]> {
    const dexes = dexesOnChain(chain)
    const settled = await Promise.allSettled(
        dexes.map((dex) => searchPools(dex, chain, '', perDex)),
    )
    const merged: PoolResult[] = []
    for (const s of settled) {
        if (s.status === 'fulfilled') merged.push(...s.value)
    }
    merged.sort((a, b) => (b.vol7dUsd ?? 0) - (a.vol7dUsd ?? 0))
    return merged
}

// ── cache ──
const CACHE_TTL_MS = 10 * 60_000 // 10 min — pool rankings barely move
const LS_KEY = 'lp:poolSearch:v1'
interface CacheEntry { ts: number; results: PoolResult[] }
const mem = new Map<string, CacheEntry>()
try {
    const stored = JSON.parse(localStorage.getItem(LS_KEY) ?? '{}') as Record<string, CacheEntry>
    for (const [k, v] of Object.entries(stored)) mem.set(k, v)
} catch { /* ignore */ }
function cacheKey(dex: Dex, chain: ChainKey, query: string) {
    return `${dex}:${chain}:${query.toLowerCase().trim()}`
}
function getCached(key: string): PoolResult[] | null {
    const hit = mem.get(key)
    if (hit && Date.now() - hit.ts < CACHE_TTL_MS) return hit.results
    return null
}
function setCached(key: string, results: PoolResult[]) {
    mem.set(key, { ts: Date.now(), results })
    try {
        const obj: Record<string, CacheEntry> = {}
        for (const [k, v] of mem) obj[k] = v
        localStorage.setItem(LS_KEY, JSON.stringify(obj))
    } catch { /* quota — memory still works */ }
}

async function gql<T>(subgraphId: string, query: string, variables: Record<string, unknown>): Promise<T> {
    const res = await axios.post(
        subgraphUrl(subgraphId),
        { query, variables },
        { headers: { 'Content-Type': 'application/json' }, timeout: 30_000 }, // slow gateway tolerance
    )
    if (res.data.errors?.length) throw new Error(res.data.errors[0].message)
    return res.data.data as T
}

type RawPool = {
    id: string
    feeTier: string
    liquidity: string
    totalValueLockedUSD?: string
    volumeUSD?: string
    token0: { id: string; symbol: string }
    token1: { id: string; symbol: string }
}

function normalize(p: RawPool, t: SearchTarget): PoolResult {
    return {
        address: p.id,
        chain: t.chain,
        dex: t.dex,
        token0: { address: p.token0.id, symbol: p.token0.symbol },
        token1: { address: p.token1.id, symbol: p.token1.symbol },
        feeTier: Number(p.feeTier),
        tvlUsd: p.totalValueLockedUSD != null ? Number(p.totalValueLockedUSD) : null,
        volumeUsd: p.volumeUSD != null ? Number(p.volumeUSD) : null,
        vol24hUsd: null, // filled by enrichTrailingVolume for rich dexes
        vol7dUsd: null,
        vol30dUsd: null,
        liquidity: p.liquidity,
        feesUsd7d: null, // Uniswap subgraph: could add poolDayData.feesUSD later
    }
}

/**
 * For rich dexes, cumulative volumeUSD is all-time and near-useless for
 * ranking. The decision-relevant number is RECENT volume, so we pull the last
 * 30 days of poolDayData for the listed pools (one batched query) and sum into
 * 24h / 7d / 30d windows. poolDayData.date is a unix day-start (seconds).
 *
 * Best-effort: if the subgraph lacks poolDayData, we swallow the error and
 * leave the windows null (the UI falls back to all-time volume).
 */
async function enrichTrailingVolume(
    subgraphId: string,
    results: PoolResult[],
): Promise<void> {
    if (results.length === 0) return
    const ids = results.map((r) => r.address.toLowerCase())
    // Only the last 30 days matter. Bound the window by date (not just row count)
    // so one ultra-active pool can't eat the whole budget and starve the rest.
    const since = Math.floor(Date.now() / 1000) - 31 * 86_400
    // pool_in on The Graph filters by the Pool entity's ID type (ID!), so the
    // variable must be [ID!]!, not [String!]! — the earlier [String!] typing is
    // what made this query throw and silently fall back to all-time volume.
    const q = /* GraphQL */ `
    query DayData($ids: [ID!]!, $since: Int!, $first: Int!) {
      poolDayDatas(
        first: $first
        orderBy: date
        orderDirection: desc
        where: { pool_in: $ids, date_gte: $since }
      ) {
        date
        volumeUSD
        pool { id }
      }
    }
  `
    type DayRow = { date: number; volumeUSD: string; pool: { id: string } }
    // CHUNK the pools: ~31 day-rows per pool means a single 1000-row query only
    // covers ~32 pools before it truncates (and a 150-pool query is also slow
    // enough that the gateway can cancel it — which left Uniswap with TVL but no
    // volume). So we split into batches that each fit well under the row cap and
    // run them in parallel. 25 pools × ~31 days ≈ 775 rows — safely under 1000.
    const CHUNK = 25
    const chunks: string[][] = []
    for (let i = 0; i < ids.length; i += CHUNK) chunks.push(ids.slice(i, i + CHUNK))
    const rows: DayRow[] = []
    const batches = await Promise.all(
        chunks.map((chunkIds) =>
            gql<{ poolDayDatas: DayRow[] }>(subgraphId, q, { ids: chunkIds, since, first: 1000 })
                .then((d) => d.poolDayDatas ?? [])
                .catch(() => [] as DayRow[]), // one slow batch shouldn't null out the rest
        ),
    )
    for (const b of batches) rows.push(...b)

    const nowSec = Math.floor(Date.now() / 1000)
    const d1 = nowSec - 1 * 86_400
    const d7 = nowSec - 7 * 86_400
    const d30 = nowSec - 30 * 86_400
    const acc = new Map<string, { v1: number; v7: number; v30: number }>()
    for (const row of rows) {
        const id = row.pool.id.toLowerCase()
        const v = Number(row.volumeUSD) || 0
        const a = acc.get(id) ?? { v1: 0, v7: 0, v30: 0 }
        if (row.date >= d30) a.v30 += v
        if (row.date >= d7) a.v7 += v
        if (row.date >= d1) a.v1 += v
        acc.set(id, a)
    }
    // Every pool gets a concrete number: a pool with no recent day-data rows has
    // genuinely zero recent volume (0), never a masked all-time fallback.
    for (const r of results) {
        const a = acc.get(r.address.toLowerCase()) ?? { v1: 0, v7: 0, v30: 0 }
        r.vol24hUsd = a.v1
        r.vol7dUsd = a.v7
        r.vol30dUsd = a.v30
    }
}

/**
 * Search/browse pools for a dex+chain.
 *  - query empty → top pools (by TVL if rich, else by liquidity)
 *  - query set → pools whose token0 OR token1 symbol contains the query
 *    (case-insensitive), ranked the same way.
 */
export async function searchPools(
    dex: Dex,
    chain: ChainKey,
    query = '',
    limit = 25,
): Promise<PoolResult[]> {
    const key = cacheKey(dex, chain, query)
    const cached = getCached(key)
    if (cached) return cached

    // DexPaprika-served dexes (Pharaoh now, future lean dexes) bypass the subgraph
    // entirely — DexPaprika gives real TVL + native 24h/7d/30d volume, pre-sorted
    // by volume, so the result is already "rich" and needs no client re-rank or
    // junk-filter. Cache it the same way.
    if (dexPaprikaSupports(dex, chain)) {
        const dp = await searchPoolsDexPaprika(dex, chain, query, limit)
        setCached(key, dp)
        return dp
    }

    const t = targetFor(dex, chain)
    if (!t) return []

    // How many pools to pull from the subgraph before client-side ranking/filter:
    //  - query: wide set to substring-filter client-side
    //  - rich browse: modest over-fetch (3× the shown limit) so volume re-ranking
    //    has candidates, WITHOUT a 150-pool query that a slow subgraph (the
    //    Avalanche Uniswap deployment) may cancel. Capped so it stays fast.
    //  - lean browse: wide set — anchor-token pairs aren't necessarily in the
    //    top-liquidity slice, so we must scan deep to find them client-side
    const fetchFirst = query ? 1000 : t.rich ? Math.min(90, limit * 3) : 1000

    // Build the query for a given richness. We try `rich` first (USD fields,
    // ranked by TVL); if the subgraph's schema lacks those fields it errors, and
    // we retry lean (ranked by liquidity, no USD). This makes a new/unverified
    // deployment (e.g. Uniswap on Avalanche) safe whether or not it exposes USD
    // aggregates — rich stays cheap, lean degrades gracefully.
    const buildQuery = (rich: boolean) => {
        const orderBy = rich ? 'totalValueLockedUSD' : 'liquidity'
        const usdFields = rich ? 'totalValueLockedUSD\n        volumeUSD' : ''
        return /* GraphQL */ `
      query Pools($first: Int!) {
        pools(first: $first, orderBy: ${orderBy}, orderDirection: desc) {
          id
          feeTier
          liquidity
          ${usdFields}
          token0 { id symbol }
          token1 { id symbol }
        }
      }
    `
    }

    // a schema mismatch surfaces as "does not exist in …_orderBy" / "Cannot query field …"
    const isSchemaError = (msg: string) =>
        /does not exist|Cannot query field|Unknown argument|No value provided for/i.test(msg)

    let data: { pools: RawPool[] }
    try {
        data = await gql<{ pools: RawPool[] }>(t.subgraphId, buildQuery(t.rich), { first: fetchFirst })
    } catch (e) {
        const msg = (e as Error).message || ''
        if (t.rich && isSchemaError(msg)) {
            // thought it was rich; it isn't — fall back to lean, and remember that
            // verdict so future searches of this subgraph skip the failed probe.
            t.rich = false
            richnessOverride.set(t.subgraphId, false)
            data = await gql<{ pools: RawPool[] }>(t.subgraphId, buildQuery(false), { first: fetchFirst })
        } else {
            throw e
        }
    }
    let results = (data.pools ?? []).map((p) => normalize(p, t))

    if (query) {
        const ql = query.toLowerCase()
        results = results.filter(
            (r) =>
                r.token0.symbol.toLowerCase().includes(ql) ||
                r.token1.symbol.toLowerCase().includes(ql) ||
                r.token0.address.toLowerCase() === ql ||
                r.token1.address.toLowerCase() === ql,
        )
    } else if (!t.rich) {
        // Lean dex (Pharaoh), no query: ranking by raw liquidity surfaces junk meme
        // pools whose units aren't comparable. Only keep pools that pair with an
        // anchor token so the default view is a real starting set rather than noise.
        // Token search still reaches everything.
        results = results.filter(
            (r) => isAnchorSymbol(r.token0.symbol) || isAnchorSymbol(r.token1.symbol),
        )
    }

    // Rich dexes: enrich with trailing-window volume, then RANK BY RECENT VOLUME.
    // TVL alone is a bad sort key — some pools report garbage TVL (e.g. ~$1e12),
    // and lacking real activity should be disqualifying. Recent volume is the
    // honest signal: real pools float up, dead/fake pools sink.
    if (t.rich) {
        // for a token search, trim to the top matches by TVL BEFORE enriching, so
        // we don't fire a huge day-data query for hundreds of matches.
        if (query) results = results.slice(0, Math.max(limit, 40))

        let volumeOk = true
        try {
            await enrichTrailingVolume(t.subgraphId, results)
        } catch {
            // day-data query failed (subgraph lacks poolDayData, etc). Don't mask it
            // as all-time volume — leave windows null and let the UI say so.
            volumeOk = false
            for (const r of results) { r.vol24hUsd = null; r.vol7dUsd = null; r.vol30dUsd = null }
        }

        if (volumeOk) {
            results.sort((a, b) => (b.vol7dUsd ?? 0) - (a.vol7dUsd ?? 0))
            // Browse view: zero recent volume is disqualifying (drops fake-TVL junk).
            // Token search: keep every match — the user asked for that token.
            if (!query) results = results.filter((r) => (r.vol7dUsd ?? 0) > 0)
        } else {
            // no volume signal — fall back to TVL order but drop obviously-garbage TVL
            // (> $100B is not a real Uniswap pool) so junk doesn't top the list.
            results = results.filter((r) => r.tvlUsd == null || r.tvlUsd < 100e9)
            results.sort((a, b) => (b.tvlUsd ?? 0) - (a.tvlUsd ?? 0))
        }
    }

    results = results.slice(0, limit)
    setCached(key, results)
    return results
}

/** fee tier → display %, adaptive decimals (never "0.00%"). */
export function fmtFeeTier(ft: number): string {
    const pct = ft / 10000
    if (pct === 0) return '0%'
    const d = pct >= 1 ? 2 : pct >= 0.1 ? 2 : pct >= 0.01 ? 3 : 4
    return pct.toFixed(d).replace(/\.?0+$/, '') + '%'
}

/**
 * Fetch ONE pool's rich metrics (TVL + windowed volume + realized 7d fees) by
 * address, for the Planner's days-to-recover projection. The Planner knows a
 * pool address but not its dex, so we scan the chain's dexes and return the
 * first PoolResult whose address matches (case-insensitive). Reuses searchPools,
 * so Pharaoh comes back with realized feesUsd7d (kingdom indexer) and Uniswap
 * with windowed volume — exactly what feeYieldAprOf needs.
 *
 * The browse fetch drops zero-recent-volume pools, which could hide a quiet pool
 * the user actually holds; so if the address isn't in the browse set, we do a
 * targeted token-query by one of the position's token symbols (search keeps
 * every match) and look again. Best-effort: returns null if nothing matches.
 */
export async function fetchPoolMetrics(
    chain: ChainKey,
    address: string,
    tokenSymbolHint?: string,
): Promise<PoolResult | null> {
    const want = address.toLowerCase()
    const dexes = dexesOnChain(chain)

    // pass 1: the normal browse set per dex (cached, cheap)
    const browse = await Promise.allSettled(dexes.map((dex) => searchPools(dex, chain, '', 50)))
    for (const s of browse) {
        if (s.status !== 'fulfilled') continue
        const hit = s.value.find((r) => r.address.toLowerCase() === want)
        if (hit) return hit
    }

    // pass 2: targeted token search (keeps every match, incl. quiet pools)
    if (tokenSymbolHint) {
        const q = await Promise.allSettled(dexes.map((dex) => searchPools(dex, chain, tokenSymbolHint, 100)))
        for (const s of q) {
            if (s.status !== 'fulfilled') continue
            const hit = s.value.find((r) => r.address.toLowerCase() === want)
            if (hit) return hit
        }
    }
    return null
}