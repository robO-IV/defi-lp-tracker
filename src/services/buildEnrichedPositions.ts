import type { LPPosition } from '../types/positions'
import type { ChainKey } from '../config/contracts'
import { fetchAllPositions } from './subgraphService'
import { buildPosition, buildPharaohPosition, enrichPosition } from './positionCalculator'
import {
    getLivePoolState, getLivePoolStateBatch, getTickFeeGrowth, getTickFeeGrowthBatch,
    tickKey, type LivePoolState, type TickFeeGrowth, type TickRequest,
} from './blockchainService'
import { fetchPharaohPositions } from './pharaohService'
import { primeCurrentPrices } from './priceService'
import { fetchGaugeRewards, fetchGaugeRewardsBatch, resetGaugeCache, type GaugeReward } from './pharaohGaugeService'

/**
 * buildEnrichedPositions — the LP refresh pipeline, extracted store-free so BOTH
 * the app (positionsStore.refresh) and the headless Pi fetcher call the SAME
 * logic. No Pinia, no wallet/price/lending stores; everything it needs is a
 * parameter. Covers ONLY LP positions (Pharaoh CL + Uniswap V3): enumerate →
 * build → prime prices → batch live pool state / tick fee-growth / gauge rewards
 * → enrich with current + entry prices. Lending, DLMM, market, manual holdings,
 * the commit and the history write stay in the app store (app-specific).
 *
 * Behaviour is identical to the former inline pipeline — same ordering, same
 * batching, same error strings — just relocated and parameterized.
 */

/** Price lookup the pipeline needs. The app passes usePriceStore(); the fetcher
 *  passes a plain object over priceService. Both dedupe via priceService's cache. */
export interface PriceLookup {
    current(chain: ChainKey, token: string): Promise<number | null>
    historical(chain: ChainKey, token: string, ts: number, symbol?: string): Promise<number | null>
}

export interface BuildPositionsInput {
    address: string
    chains: ChainKey[]
    /** which (chain, protocol) pairs are selected — mirrors walletStore.wants */
    wants: (chain: ChainKey, protocol: 'pharaoh' | 'uniswap') => boolean
    prices: PriceLookup
    /** collect a non-fatal error (app pushes to store.errors; fetcher logs) */
    onError: (msg: string) => void
}

export interface BuildPositionsResult {
    /** ALL enriched positions, including closed (liquidity 0). Callers filter. */
    positions: LPPosition[]
}

export async function buildEnrichedPositions(input: BuildPositionsInput): Promise<BuildPositionsResult> {
    const { address, chains, wants, prices, onError } = input
    resetGaugeCache() // clear cached gauge rewards; re-fetched below

    // ── 1) LP positions per selected chain:dex ──────────────────────────
    const built: LPPosition[] = []

    for (const chain of chains) {
        try {
            if (chain === 'avalanche') {
                if (wants('avalanche', 'pharaoh')) {
                    const { positions: rawPharaoh, errors: pErrors } = await fetchPharaohPositions(address)
                    pErrors.forEach(onError)
                    built.push(...rawPharaoh.map((r) => buildPharaohPosition(r)))
                }
                if (wants('avalanche', 'uniswap')) {
                    const { positions: raws, errors } = await fetchAllPositions('avalanche', address)
                    errors.forEach(onError)
                    built.push(...raws.map(({ target, raw }) => buildPosition(target, raw)))
                }
            } else {
                if (wants(chain, 'uniswap')) {
                    const { positions: raws, errors } = await fetchAllPositions(chain, address)
                    errors.forEach(onError)
                    built.push(...raws.map(({ target, raw }) => buildPosition(target, raw)))
                }
            }
        } catch (e) {
            onError(`${chain}: failed to load — ${(e as Error).message}`)
        }
    }

    // prime current prices in one batched call per chain
    const priceByChain = new Map<ChainKey, Set<string>>()
    for (const p of built) {
        if (!priceByChain.has(p.chain)) priceByChain.set(p.chain, new Set())
        priceByChain.get(p.chain)!.add(p.pool.token0.address)
        priceByChain.get(p.chain)!.add(p.pool.token1.address)
    }
    await Promise.all(
        [...priceByChain.entries()].map(([chain, addrs]) => primeCurrentPrices(chain, [...addrs])),
    )

    // ── 2) live pool state for active positions ────────────────────────
    const activePools = [
        ...new Map(
            built
                .filter((p) => p.liquidity > 0n)
                .map((p) => [`${p.chain}:${p.pool.address}`, { chain: p.chain, address: p.pool.address }]),
        ).values(),
    ]
    let liveByPool = new Map<string, LivePoolState>()
    try {
        liveByPool = await getLivePoolStateBatch(
            activePools.map(({ chain, address: a }) => ({ chain, poolAddress: a })),
        )
    } catch (e) {
        onError(`Batched pool read failed: ${(e as Error).message}. Falling back to per-pool.`)
    }
    await Promise.all(
        activePools
            .filter(({ chain, address: a }) => !liveByPool.has(`${chain}:${a}`))
            .map(async ({ chain, address: a }) => {
                try {
                    liveByPool.set(`${chain}:${a}`, await getLivePoolState(chain, a))
                } catch (e) {
                    onError(`RPC pool read failed (${chain} ${a.slice(0, 10)}…): ${(e as Error).message}`)
                }
            }),
    )

    // ── 2b) BATCH all tick fee-growth reads into one Multicall3 per chain ──
    const tickRequests: TickRequest[] = []
    for (const p of built) {
        if (p.liquidity > 0n && liveByPool.get(`${p.chain}:${p.pool.address}`)) {
            tickRequests.push({ chain: p.chain, poolAddress: p.pool.address, tick: p.tickLower })
            tickRequests.push({ chain: p.chain, poolAddress: p.pool.address, tick: p.tickUpper })
        }
    }
    let tickBatch = new Map<string, TickFeeGrowth>()
    try {
        tickBatch = await getTickFeeGrowthBatch(tickRequests)
    } catch (e) {
        onError(`Batched tick read failed: ${(e as Error).message}. Falling back to per-position.`)
    }

    // ── 2c) BATCH gauge rewards (Pharaoh/Avalanche) ──
    let gaugeBatch = new Map<string, GaugeReward[]>()
    if (wants('avalanche', 'pharaoh')) {
        const gaugeReqs = built
            .filter((p) => p.chain === 'avalanche')
            .map((p) => ({ poolAddress: p.pool.address, tokenId: p.id }))
        try {
            gaugeBatch = await fetchGaugeRewardsBatch(gaugeReqs)
        } catch (e) {
            onError(`Batched gauge read failed: ${(e as Error).message}. Falling back to per-position.`)
        }
    }

    // ── 3 + 4) per-position enrichment ─────────────────────────────────
    const enriched = await Promise.all(
        built.map(async (p) => {
            const live = liveByPool.get(`${p.chain}:${p.pool.address}`) ?? null

            let lowerFG: TickFeeGrowth | null = null
            let upperFG: TickFeeGrowth | null = null
            if (live && p.liquidity > 0n) {
                lowerFG = tickBatch.get(tickKey(p.pool.address, p.tickLower)) ?? null
                upperFG = tickBatch.get(tickKey(p.pool.address, p.tickUpper)) ?? null
                if (lowerFG == null || upperFG == null) {
                    try {
                        const [lo, up] = await Promise.all([
                            lowerFG ?? getTickFeeGrowth(p.chain, p.pool.address, p.tickLower),
                            upperFG ?? getTickFeeGrowth(p.chain, p.pool.address, p.tickUpper),
                        ])
                        lowerFG = lo
                        upperFG = up
                    } catch {
                        onError(`Tick read failed for position #${p.id}; uncollected fees omitted.`)
                    }
                }
            }

            const [p0Now, p1Now, p0Entry, p1Entry] = await Promise.all([
                prices.current(p.chain, p.pool.token0.address),
                prices.current(p.chain, p.pool.token1.address),
                prices.historical(p.chain, p.pool.token0.address, p.createdAtTimestamp, p.pool.token0.symbol),
                prices.historical(p.chain, p.pool.token1.address, p.createdAtTimestamp, p.pool.token1.symbol),
            ])

            if (p.chain === 'avalanche' && wants('avalanche', 'pharaoh')) {
                const gaugeKey = `${p.pool.address.toLowerCase()}:${p.id}`
                let rawRewards = gaugeBatch.get(gaugeKey)
                if (rawRewards === undefined) {
                    rawRewards = await fetchGaugeRewards(p.pool.address, p.id)
                }
                p.rewards = await Promise.all(
                    rawRewards.map(async (r) => {
                        const price = await prices.current(p.chain, r.token)
                        return { ...r, usd: price != null ? r.amount * price : null }
                    }),
                )
            }

            if (p0Now == null || p1Now == null) {
                onError(`Missing current price for ${p.pool.token0.symbol}/${p.pool.token1.symbol} (position #${p.id}).`)
            }

            return enrichPosition(p, live, lowerFG, upperFG, p0Now, p1Now, p0Entry, p1Entry)
        }),
    )

    return { positions: enriched }
}