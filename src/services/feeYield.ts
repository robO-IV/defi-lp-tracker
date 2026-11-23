import type { PoolResult } from './poolSearchService'

/**
 * feeYield — shared fee-yield helpers, extracted from PoolDiscovery so the
 * Planner's days-to-recover uses the EXACT same math (and the same real-vs-
 * estimate semantics) as the Discovery table. Pure; operates on a PoolResult.
 *
 * Fee yield (APR-like): trailing-7d fees ÷ TVL, annualized. REAL when we have
 * realized fees (feesUsd7d — Pharaoh via the kingdom indexer, dynamic fees
 * included); otherwise an ESTIMATE from 7d volume × base fee-tier. feeTier is
 * hundredths-of-a-bip, so the fee FRACTION is feeTier / 1e6.
 *
 * Caveat (state it wherever this is shown as a projection): even the REAL figure
 * ignores YOUR range and the pool's liquidity depth — your actual $/tick share
 * depends on competing TVL. It's a comparative signal, not a promised APR.
 */

/** 7d fees in USD: realized if we have them, else a base-tier volume estimate. */
export function fees7dOf(r: PoolResult): { usd: number; real: boolean } | null {
    if (r.feesUsd7d != null) return { usd: r.feesUsd7d, real: true }
    if (r.vol7dUsd != null && r.feeTier) return { usd: r.vol7dUsd * (r.feeTier / 1_000_000), real: false }
    return null
}

/** Annualized fee-yield APR as a PERCENT (e.g. 42.3), or null if not computable. */
export function feeYieldAprOf(r: PoolResult): number | null {
    const f = fees7dOf(r)
    if (!f || r.tvlUsd == null || r.tvlUsd <= 0) return null
    return (f.usd / r.tvlUsd) * (365 / 7) * 100
}

/** Whether a row's fee yield is REAL (realized) vs an estimate. */
export function feeYieldIsReal(r: PoolResult): boolean {
    return r.feesUsd7d != null
}