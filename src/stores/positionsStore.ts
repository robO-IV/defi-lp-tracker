import { defineStore } from 'pinia'
import type { LPPosition, Dex } from '../types/positions'
import { tickToPrice } from '../services/positionCalculator'
import { useWalletStore } from './walletStore'
import { usePriceStore } from './priceStore'
import { useClaimsStore } from './claimsStore'
import { useLendingStore } from './lendingStore'
import { type ChainKey } from '../config/contracts'
import { useManualHoldingsStore } from './manualHoldingsStore'
import { useCategoryStore } from './categoryStore'
import type { PairType } from './categoryStore'
import { useCorrelationStore } from './correlationStore'
import { fetchDlmmPositions, type DlmmPosition } from '../services/dlmmService'
import { usePositionHistoryStore } from './positionHistoryStore'
import { buildEnrichedPositions } from '../services/buildEnrichedPositions'

// ─────────────────────────────────────────────────────────────────────────
/** One category's value + weight in a categoryWeights breakdown. */
export interface CategoryBucket {
  type: PairType
  usd: number
  pct: number
}

/** One category's aggregated yield: principal-weighted APR + $/mo per window, plus
 *  a reserved correlation score + delta (Phase 2; null until built). */
export interface CategoryYield {
  aprPct: number | null
  aprBuilding: boolean             // true when positions exist but none have cleared the
  // 2-day working-liquidity unlock yet → APR is maturing,
  // not absent (show "building", not "—")
  mo7: number
  mo14: number
  mo30: number
  positionCount: number            // positions (NFTs) in this category
  pairCount: number                // DISTINCT pairs — the correlation-scoring unit
  pairs: CategoryPair[]            // the pairs making up this category, biggest first
  pnlUsd: number | null            // Σ capital PnL (value − principal); null if no principal
  totalReturnUsd: number | null    // Σ total return (PnL + all income)
  pnlPct: number | null            // PnL ÷ measured principal
  totalReturnPct: number | null    // total return ÷ measured principal
  correlation: number | null       // reserved — Phase 2 correlation scoring
  correlationDelta: number | null  // reserved — trend vs prior
}

/** One pair's value + share within a category (the tile sub-breakdown). */
export interface CategoryPair {
  label: string  // "PHAR/WAVAX"
  usd: number
  pct: number    // % of the category's total value
  correlation: number | null       // Pearson of the pair's token returns (null while loading)
  correlationBuilding: boolean      // true when too few days of history yet
  correlationNoData: boolean        // true when the price fetch failed/empty (not maturing)
  chain: ChainKey                   // for the trend fetch
  addr0: string                     // token addresses (correlation is per token pair)
  addr1: string
  openTs: number | null             // earliest position-open ts in this pair (holding marker)
}

/**
 * A generic group of positions for the history chart — what a category (or any set of
 * positions) exposes so the chart modal can plot it exactly like a pair. Carries the
 * member keys (for pairDailyFor aggregation) plus the summed display facts.
 */
export interface PositionGroup {
  label: string
  keys: { chain: ChainKey; id: string }[]
  pairLabels: string[]   // DISTINCT pair labels in this category (e.g. ["PHAR/WAVAX", "WAVAX/WETH.e"])
  principalUsd: number
  currentValueUsd: number
  totalReturnPct: number | null
  unclaimedPlusRewardsUsd: number
  pctInRange: number | null
  positionCount: number
}

// Types for strategiesByPair (tier-3 "by pair" strategy console).
// ─────────────────────────────────────────────────────────────────────────

/** Aggregate numbers shared by a pair and each of its fee-tier variants. */
export interface StrategyAggregate {
  positionCount: number
  currentValueUsd: number
  principalUsd: number
  pnlUsd: number
  pnlPct: number | null
  feesUsd: number            // lifetime fee-sourced USD (unclaimed + claimed), display total
  unclaimedFeesUsd: number   // uncollected swap fees only
  claimedUsd: number         // manually-recorded claims (kind-agnostic realized income)
  emissionsUsd: number
  unclaimedPlusRewardsUsd: number // unclaimed fees + unclaimed emissions
  /** total return = (unclaimed + claimed + emissions + capital P&L) ÷ principal */
  totalReturnPct: number | null
  /** principal-weighted annualized APRs, per SOURCE, CLAIMS EXCLUDED (a claim is
   *  kind-agnostic and a one-time claim would distort an annualized rate — claims
   *  live only in totalReturn). null when no principal to measure. */
  feeAprPct: number | null
  emissionsAprPct: number | null
  blendedAprPct: number | null
  /** whether this aggregate actually has each income source — the single flag every
   *  surface uses to conditionally show a fee line / emissions line. Claims-independent:
   *  a $0-fee (emissions-only) pool has hasFeeSource === false. */
  hasFeeSource: boolean
  hasEmissionSource: boolean
  inRangeUsd: number
  outRangeUsd: number
  pctInRange: number | null
}

/** One fee-tier / pool-contract variant within a pair (the A/B comparison unit). */
export interface PairTier extends StrategyAggregate {
  feeTier: number
  feeTierLabel: string
  poolAddress: string
  dex: Dex
  chain: ChainKey
  /** combined variant identity across both axes, e.g. "Pharaoh · 0.5%" */
  variantLabel: string
  gauged: boolean
  /** raw positions in this variant, for click-to-expand per-NFT detail */
  positions: LPPosition[]
}

/** A pair (e.g. p33/USDC) with ≥2 positions: blended aggregate + per-tier breakout. */
export interface PairStrategy extends StrategyAggregate {
  pairKey: string
  chain: ChainKey
  token0Symbol: string
  token1Symbol: string
  tierCount: number
  /** `${feeTier}:${poolAddress}` of the highest-blended-APR variant, for UI highlight */
  bestTierKey: string | null
  tiers: PairTier[]
}

/**
 * Refresh pipeline (the "Refresh Positions" button — brief §Refresh Button Logic):
 *   1. Subgraph(s): all positions for owner            (subgraphService)
 *   2. Per ACTIVE position: live pool state + tick fee growth via RPC
 *   3. Prices: current (both tokens) + historical at creation timestamp
 *   4. Math: fees, ROI, principal, current value       (positionCalculator)
 *   5. Commit to store + stamp lastRefresh
 * Partial failures degrade gracefully: per-source errors are collected and
 * shown; positions render with nulls where data is missing.
 */
export const usePositionsStore = defineStore('positions', {
  state: () => ({
    positions: [] as LPPosition[],
    dlmmPositions: [] as DlmmPosition[],
    loading: false,
    errors: [] as string[],
    lastRefresh: null as Date | null,
  }),
  getters: {
    active: (s) => s.positions.filter((p) => p.status !== 'closed'),
    totalActiveCount: (s): number => s.positions.length + s.dlmmPositions.length,
    clValueUsd: (s): number =>
      s.positions.reduce((sum, p) => sum + (p.currentValueUsd ?? 0), 0),
    lpSplit(): { clUsd: number; dlmmUsd: number; total: number; clPct: number | null; dlmmPct: number | null } {
      const clUsd = this.clValueUsd
      const dlmmUsd = this.dlmmTotalValueUsd
      const total = clUsd + dlmmUsd
      return {
        clUsd, dlmmUsd, total,
        clPct: total > 0 ? (clUsd / total) * 100 : null,
        dlmmPct: total > 0 ? (dlmmUsd / total) * 100 : null,
      }
    },
    closed: (s) => s.positions.filter((p) => p.status === 'closed'),
    totalValueUsd: (s) => s.positions.reduce((sum, p) => sum + (p.currentValueUsd ?? 0), 0),
    totalFeesUsd: (s) => s.positions.reduce((sum, p) => sum + (p.fees.totalUsd ?? 0), 0),
    dlmmTotalValueUsd: (s): number =>
      s.dlmmPositions.reduce((sum, p) => sum + (p.valueUsd ?? 0), 0),
    grandTotals: (s) => {
      const claims = useClaimsStore()
      const ps = s.positions

      // positions WITH a known principal (others excluded from principal-based sums)
      const withPrincipal = ps.filter((p) => p.principalUsd != null)
      const principalUsd = withPrincipal.reduce((sum, p) => sum + (p.principalUsd ?? 0), 0)
      const currentValueUsd =
        ps.reduce((sum, p) => sum + (p.currentValueUsd ?? 0), 0) +
        s.dlmmPositions.reduce((sum, p) => sum + (p.valueUsd ?? 0), 0)

      // P&L only over positions where we can compare (have both principal and current value)
      const comparable = ps.filter((p) => p.principalUsd != null && p.currentValueUsd != null)
      const pnlBaseValue = comparable.reduce((sum, p) => sum + (p.currentValueUsd ?? 0), 0)
      const pnlBasePrincipal = comparable.reduce((sum, p) => sum + (p.principalUsd ?? 0), 0)
      const pnlUsd = pnlBaseValue - pnlBasePrincipal
      const pnlPct = pnlBasePrincipal > 0 ? (pnlUsd / pnlBasePrincipal) * 100 : null

      // fees
      const unclaimedUsd = ps.reduce((sum, p) => sum + (p.fees.totalUsd ?? 0), 0)
      const claimedUsd = ps.reduce(
        (sum, p) => sum + claims.totalFor(p.chain, p.id),
        0,
      )
      const rewardsUsd = ps.reduce(
        (sum, p) => sum + p.rewards.reduce((s, r) => s + (r.usd ?? 0), 0),
        0,
      )
      const unclaimedPlusRewardsUsd = unclaimedUsd + rewardsUsd
      const totalFeesUsd = unclaimedUsd + claimedUsd

      // range split (by current value)
      const inRangeUsd = ps
        .filter((p) => p.status === 'in-range')
        .reduce((sum, p) => sum + (p.currentValueUsd ?? 0), 0)
      const outRangeUsd = ps
        .filter((p) => p.status === 'out-of-range')
        .reduce((sum, p) => sum + (p.currentValueUsd ?? 0), 0)
      const rangeDenom = inRangeUsd + outRangeUsd
      const pctInRange = rangeDenom > 0 ? (inRangeUsd / rangeDenom) * 100 : null

      return {
        positionCount: ps.length,
        principalCount: withPrincipal.length, // for "N of M"
        currentValueUsd,
        principalUsd,
        pnlUsd,
        pnlPct,
        unclaimedUsd,
        claimedUsd,
        rewardsUsd,
        unclaimedPlusRewardsUsd,
        totalFeesUsd,
        inRangeUsd,
        outRangeUsd,
        pctInRange,
      }
    },
    totalsByDex: (s) => {
      const claims = useClaimsStore()

      // group positions by dex+chain (combined, per your design — chain is a label on the dex)
      const groups = new Map<string, typeof s.positions>()
      for (const p of s.positions) {
        const key = `${p.dex}:${p.chain}`
        if (!groups.has(key)) groups.set(key, [])
        groups.get(key)!.push(p)
      }

      // same aggregation as grandTotals, scoped to a group
      const aggregate = (ps: typeof s.positions) => {
        const withPrincipal = ps.filter((p) => p.principalUsd != null)
        const comparable = ps.filter((p) => p.principalUsd != null && p.currentValueUsd != null)
        const pnlBaseValue = comparable.reduce((sum, p) => sum + (p.currentValueUsd ?? 0), 0)
        const pnlBasePrincipal = comparable.reduce((sum, p) => sum + (p.principalUsd ?? 0), 0)
        const pnlUsd = pnlBaseValue - pnlBasePrincipal
        const inRangeUsd = ps.filter((p) => p.status === 'in-range').reduce((sum, p) => sum + (p.currentValueUsd ?? 0), 0)
        const outRangeUsd = ps.filter((p) => p.status === 'out-of-range').reduce((sum, p) => sum + (p.currentValueUsd ?? 0), 0)
        const rangeDenom = inRangeUsd + outRangeUsd
        const unclaimedUsd = ps.reduce((sum, p) => sum + (p.fees.totalUsd ?? 0), 0)
        const claimedUsd = ps.reduce((sum, p) => sum + claims.totalFor(p.chain, p.id), 0)
        const rewardsUsd = ps.reduce(
          (sum, p) => sum + p.rewards.reduce((s, r) => s + (r.usd ?? 0), 0),
          0,
        )
        // unclaimed fees totaled BY ASSET symbol (handles mixed pairs in a dex group)
        const feesByAsset = new Map<string, number>()
        for (const p of ps) {
          const s0 = p.pool.token0.symbol
          const s1 = p.pool.token1.symbol
          feesByAsset.set(s0, (feesByAsset.get(s0) ?? 0) + p.fees.uncollectedToken0)
          feesByAsset.set(s1, (feesByAsset.get(s1) ?? 0) + p.fees.uncollectedToken1)
          for (const r of p.rewards) {
            feesByAsset.set(r.symbol, (feesByAsset.get(r.symbol) ?? 0) + r.amount)
          }
        }
        // as a sorted array for display, dropping ~zero amounts
        const unclaimedByAsset = [...feesByAsset.entries()]
          .filter(([, amt]) => amt > 1e-9)
          .map(([symbol, amount]) => ({ symbol, amount }))
          .sort((a, b) => b.amount - a.amount)
        // total return = (fees earned + capital P&L) ÷ principal, over comparable positions
        const totalReturnPct =
          pnlBasePrincipal > 0 ? ((unclaimedUsd + claimedUsd + rewardsUsd + pnlUsd) / pnlBasePrincipal) * 100 : null

        return {
          dex: ps[0].dex,
          chain: ps[0].chain,
          positionCount: ps.length,
          principalCount: withPrincipal.length,
          currentValueUsd: ps.reduce((sum, p) => sum + (p.currentValueUsd ?? 0), 0),
          principalUsd: withPrincipal.reduce((sum, p) => sum + (p.principalUsd ?? 0), 0),
          pnlUsd,
          pnlPct: pnlBasePrincipal > 0 ? (pnlUsd / pnlBasePrincipal) * 100 : null,
          totalReturnPct,
          unclaimedUsd,
          claimedUsd,
          rewardsUsd,
          unclaimedByAsset,
          unclaimedPlusRewardsUsd: unclaimedUsd + rewardsUsd,
          totalFeesUsd: unclaimedUsd + claimedUsd,
          inRangeUsd,
          outRangeUsd,
          pctInRange: rangeDenom > 0 ? (inRangeUsd / rangeDenom) * 100 : null,
          allocationPct: null as number | null, // filled in after grouping
        }
      }

      // one row per dex-group, sorted by value desc
      const rows = [...groups.values()].map(aggregate)
      const portfolioValue = rows.reduce((sum, r) => sum + r.currentValueUsd, 0)
      rows.forEach((r) => {
        r.allocationPct = portfolioValue > 0 ? (r.currentValueUsd / portfolioValue) * 100 : null
      })
      return rows.sort((a, b) => b.currentValueUsd - a.currentValueUsd)
    },
    totalsByPool: (s) => {
      const claims = useClaimsStore()

      const groups = new Map<string, typeof s.positions>()
      for (const p of s.positions) {
        const key = `${p.chain}:${p.pool.address.toLowerCase()}`
        if (!groups.has(key)) groups.set(key, [])
        groups.get(key)!.push(p)
      }

      const aggregate = (ps: typeof s.positions) => {
        const first = ps[0]
        const withPrincipal = ps.filter((p) => p.principalUsd != null)
        const comparable = ps.filter((p) => p.principalUsd != null && p.currentValueUsd != null)
        const pnlBaseValue = comparable.reduce((sum, p) => sum + (p.currentValueUsd ?? 0), 0)
        const pnlBasePrincipal = comparable.reduce((sum, p) => sum + (p.principalUsd ?? 0), 0)
        const pnlUsd = pnlBaseValue - pnlBasePrincipal
        const unclaimedUsd = ps.reduce((sum, p) => sum + (p.fees.totalUsd ?? 0), 0)
        const claimedUsd = ps.reduce((sum, p) => sum + claims.totalFor(p.chain, p.id), 0)
        const inRangeUsd = ps.filter((p) => p.status === 'in-range').reduce((sum, p) => sum + (p.currentValueUsd ?? 0), 0)
        const outRangeUsd = ps.filter((p) => p.status === 'out-of-range').reduce((sum, p) => sum + (p.currentValueUsd ?? 0), 0)
        const rangeDenom = inRangeUsd + outRangeUsd
        const rewardsUsd = ps.reduce(
          (sum, p) => sum + p.rewards.reduce((s, r) => s + (r.usd ?? 0), 0),
          0,
        )
        // merged unclaimed breakdown BY ASSET: fee tokens + reward tokens, by symbol
        const byAsset = new Map<string, number>()
        for (const p of ps) {
          byAsset.set(p.pool.token0.symbol, (byAsset.get(p.pool.token0.symbol) ?? 0) + p.fees.uncollectedToken0)
          byAsset.set(p.pool.token1.symbol, (byAsset.get(p.pool.token1.symbol) ?? 0) + p.fees.uncollectedToken1)
          for (const r of p.rewards) {
            byAsset.set(r.symbol, (byAsset.get(r.symbol) ?? 0) + r.amount)
          }
        }
        const unclaimedByAsset = [...byAsset.entries()]
          .filter(([, amt]) => amt > 1e-9)
          .map(([symbol, amount]) => ({ symbol, amount }))
          .sort((a, b) => b.amount - a.amount)

        // combined unclaimed USD (fees + rewards) for the breakdown's total
        const unclaimedPlusRewardsUsd = unclaimedUsd + rewardsUsd

        // per-pool yields, gated for display
        const feeYieldPct = pnlBasePrincipal > 0 ? (unclaimedUsd / pnlBasePrincipal) * 100 : null
        const emissionsYieldPct = pnlBasePrincipal > 0 ? (rewardsUsd / pnlBasePrincipal) * 100 : null

        return {
          chain: first.chain,
          dex: first.dex,
          poolAddress: first.pool.address,
          token0Symbol: first.pool.token0.symbol,
          token1Symbol: first.pool.token1.symbol,
          positionCount: ps.length,
          currentValueUsd: ps.reduce((sum, p) => sum + (p.currentValueUsd ?? 0), 0),
          principalUsd: withPrincipal.reduce((sum, p) => sum + (p.principalUsd ?? 0), 0),
          pnlUsd,
          totalReturnPct:
            pnlBasePrincipal > 0 ? ((unclaimedUsd + claimedUsd + rewardsUsd + pnlUsd) / pnlBasePrincipal) * 100 : null,
          totalFeesUsd: unclaimedUsd + claimedUsd,
          unclaimedByAsset,
          unclaimedPlusRewardsUsd,
          feeYieldPct,
          emissionsYieldPct,
          feesUsd: unclaimedUsd,
          rewardsUsd,
          inRangeUsd,
          outRangeUsd,
          pctInRange: rangeDenom > 0 ? (inRangeUsd / rangeDenom) * 100 : null,
        }
      }

      return [...groups.values()]
        .map(aggregate)
        .filter((g) => g.positionCount >= 2)
        .sort((a, b) => b.currentValueUsd - a.currentValueUsd)
    },
    /**
     * strategiesByPair — tier-3 "strategy console": group by PAIR (sorted
     * symbols, chain-scoped), gate pairs with ≥2 positions, sub-group by fee
     * tier / pool contract. Each pair blends into a principal-weighted aggregate
     * (working together) AND breaks out per fee-tier for side-by-side comparison
     * (against each other). Raw positions carried through for per-NFT detail.
     */
    strategiesByPair(s): PairStrategy[] {
      const claims = useClaimsStore()
      const nowSec = Date.now() / 1000
      const SECS_PER_DAY = 86400

      const feeTierLabel = (ft: number) => `${(ft / 10000).toFixed(ft % 10000 === 0 ? 0 : 2)}%`

      // Per-SOURCE earned USD for the source-specific APRs. These must stay pure to
      // their source so an emissions-only pool never shows a fee APR (and vice
      // versa): fee APR from fee-sourced income ONLY, emissions APR from rewards
      // ONLY. A CLAIM is kind-agnostic realized income — it is NOT added to either
      // source bucket here. Claims roll only into the consolidated total return /
      // total income below, never into a per-source APR (a one-time claim would
      // also distort an annualized source rate). This was the recurring bug: claimed
      // emissions income was being annualized as "fee APR".
      const feeUsdFor = (p: LPPosition) => p.fees.totalUsd ?? 0
      const emissionsUsdFor = (p: LPPosition) =>
        p.rewards.reduce((sum, r) => sum + (r.usd ?? 0), 0)
      const daysHeld = (p: LPPosition) =>
        Math.max(1 / 24, (nowSec - p.createdAtTimestamp) / SECS_PER_DAY) // floor ~1hr, avoid /0

      /**
       * Principal-weighted annualized APR over a set of positions.
       *   apr% = ΣearnedUsd / ΣprincipalUsd × (365 / principalWeightedAvgDays) × 100
       * Returns null when there's no principal to measure against.
       */
      const weightedApr = (ps: LPPosition[], earned: (p: LPPosition) => number): number | null => {
        let sumEarned = 0
        let sumPrincipal = 0
        let sumPrincipalDays = 0
        for (const p of ps) {
          const principal = p.principalUsd ?? 0
          if (principal <= 0) continue
          sumEarned += earned(p)
          sumPrincipal += principal
          sumPrincipalDays += principal * daysHeld(p)
        }
        if (sumPrincipal <= 0 || sumPrincipalDays <= 0) return null
        const weightedAvgDays = sumPrincipalDays / sumPrincipal
        return (sumEarned / sumPrincipal) * (365 / weightedAvgDays) * 100
      }

      const aggregate = (ps: LPPosition[]) => {
        const currentValueUsd = ps.reduce((sum, p) => sum + (p.currentValueUsd ?? 0), 0)
        const principalUsd = ps.reduce((sum, p) => sum + (p.principalUsd ?? 0), 0)
        const comparable = ps.filter((p) => p.principalUsd != null && p.currentValueUsd != null)
        const cmpVal = comparable.reduce((sum, p) => sum + (p.currentValueUsd ?? 0), 0)
        const cmpPrin = comparable.reduce((sum, p) => sum + (p.principalUsd ?? 0), 0)
        const pnlUsd = cmpVal - cmpPrin
        const pnlPct = cmpPrin > 0 ? (pnlUsd / cmpPrin) * 100 : null
        // split fees into UNCLAIMED (fees.totalUsd) and CLAIMED (claims ledger)
        const unclaimedFeesUsd = ps.reduce((sum, p) => sum + (p.fees.totalUsd ?? 0), 0)
        const claimedUsd = ps.reduce((sum, p) => sum + claims.totalFor(p.chain, p.id), 0)
        const feesUsd = unclaimedFeesUsd + claimedUsd // lifetime fees (used for APR)
        const emissionsUsd = ps.reduce((sum, p) => sum + emissionsUsdFor(p), 0)
        const feeAprPct = weightedApr(ps, feeUsdFor)
        const emissionsAprPct = weightedApr(ps, emissionsUsdFor)
        const blendedAprPct =
          feeAprPct == null && emissionsAprPct == null
            ? null
            : (feeAprPct ?? 0) + (emissionsAprPct ?? 0)
        const inRangeUsd = ps.filter((p) => p.status === 'in-range').reduce((sum, p) => sum + (p.currentValueUsd ?? 0), 0)
        const outRangeUsd = ps.filter((p) => p.status === 'out-of-range').reduce((sum, p) => sum + (p.currentValueUsd ?? 0), 0)
        const denom = inRangeUsd + outRangeUsd
        // total return = (unclaimed + claimed + emissions + capital P&L) ÷ principal
        const totalReturnPct =
          cmpPrin > 0 ? ((unclaimedFeesUsd + claimedUsd + emissionsUsd + pnlUsd) / cmpPrin) * 100 : null
        // Source presence — the ONE definition every surface uses to decide
        // whether to show a fee line / an emissions line. A source is present when
        // it has actually produced income (unclaimed now, OR any was earned over the
        // position's life). Deliberately independent of CLAIMS: a claim is
        // kind-agnostic, so it can't tell us whether fees vs emissions were the
        // source, and must never make a $0-fee pool look like it has a fee source.
        const lifetimeFeesUsd = ps.reduce((sum, p) => sum + feeUsdFor(p), 0)
        const hasFeeSource = lifetimeFeesUsd > 0.005
        const hasEmissionSource = emissionsUsd > 0.005
        return {
          positionCount: ps.length,
          currentValueUsd, principalUsd, pnlUsd, pnlPct,
          feesUsd, emissionsUsd,
          unclaimedFeesUsd, claimedUsd,
          unclaimedPlusRewardsUsd: unclaimedFeesUsd + emissionsUsd,
          totalReturnPct,
          feeAprPct, emissionsAprPct, blendedAprPct,
          hasFeeSource, hasEmissionSource,
          inRangeUsd, outRangeUsd,
          pctInRange: denom > 0 ? (inRangeUsd / denom) * 100 : null,
        }
      }

      // group by pair (sorted symbols, chain-scoped)
      const pairGroups = new Map<string, LPPosition[]>()
      for (const p of s.positions) {
        const a = p.pool.token0.symbol
        const b = p.pool.token1.symbol
        const [s0, s1] = a.toLowerCase() <= b.toLowerCase() ? [a, b] : [b, a]
        const key = `${p.chain}:${s0}/${s1}`
        if (!pairGroups.has(key)) pairGroups.set(key, [])
        pairGroups.get(key)!.push(p)
      }

      const out: PairStrategy[] = []
      for (const [pairKey, ps] of pairGroups) {
        if (ps.length < 2) continue // tier-3 is multi-position strategy only

        const a = ps[0].pool.token0.symbol
        const b = ps[0].pool.token1.symbol
        const [sym0, sym1] = a.toLowerCase() <= b.toLowerCase() ? [a, b] : [b, a]

        // sub-group into VARIANTS — a variant is one way of expressing this pair
        // bet: a specific dex + fee tier + pool. Opportunity cost runs on both
        // axes (Pharaoh vs Uniswap, 0.5% vs 1%), so dex is part of the identity,
        // never redundant. Pair is the venue-agnostic lab; variants are the
        // things we compare inside it.
        const variantKey = (p: LPPosition) =>
          `${p.dex}:${p.pool.feeTier}:${p.pool.address.toLowerCase()}`
        const tierGroups = new Map<string, LPPosition[]>()
        for (const p of ps) {
          const tkey = variantKey(p)
          if (!tierGroups.has(tkey)) tierGroups.set(tkey, [])
          tierGroups.get(tkey)!.push(p)
        }

        const dexShort = (dex: Dex) => (dex === 'pharaoh-cl' ? 'Pharaoh' : dex === 'uniswap-v3' ? 'Uniswap' : dex)

        const tiers: PairTier[] = [...tierGroups.entries()].map(([, tps]) => {
          const agg = aggregate(tps)
          const ftLabel = feeTierLabel(tps[0].pool.feeTier)
          return {
            feeTier: tps[0].pool.feeTier,
            feeTierLabel: ftLabel,
            poolAddress: tps[0].pool.address,
            dex: tps[0].dex,
            chain: tps[0].chain,
            // combined variant identity: "Pharaoh · 0.5%" — both axes shown
            variantLabel: `${dexShort(tps[0].dex)} · ${ftLabel}`,
            gauged: agg.emissionsUsd > 0 || tps.some((p) => p.rewards.length > 0),
            ...agg,
            positions: [...tps].sort((x, y) => (y.currentValueUsd ?? 0) - (x.currentValueUsd ?? 0)),
          }
        })
        // best variant first by blended APR (nulls last)
        tiers.sort((x, y) => (y.blendedAprPct ?? -Infinity) - (x.blendedAprPct ?? -Infinity))

        const pairAgg = aggregate(ps)
        out.push({
          pairKey,
          chain: ps[0].chain,
          token0Symbol: sym0,
          token1Symbol: sym1,
          tierCount: tiers.length,
          ...pairAgg,
          bestTierKey: tiers.length
            ? `${tiers[0].dex}:${tiers[0].feeTier}:${tiers[0].poolAddress.toLowerCase()}`
            : null,
          tiers,
        })
      }

      return out.sort((x, y) => y.currentValueUsd - x.currentValueUsd)
    },
    /**
     * Position ids (chain:id) represented in a tier-3 pair strategy (pairs with
     * ≥2 positions). LPPositions.vue hides these from the a la carte card list —
     * they live in the pair-strategy view now, not as standalone cards.
     */
    pairedPositionIds(): Set<string> {
      const ids = new Set<string>()
      for (const strat of this.strategiesByPair) {
        for (const tier of strat.tiers) {
          for (const p of tier.positions) ids.add(`${p.chain}:${p.id}`)
        }
      }
      return ids
    },
    /** Positions NOT consolidated into a pair strategy — the standalone cards. */
    unpairedPositions(): LPPosition[] {
      const paired = this.pairedPositionIds
      return this.positions.filter((p) => !paired.has(`${p.chain}:${p.id}`))
    },
    defiTotals(): {
      lpValueUsd: number
      lendingSuppliedUsd: number
      grossValueUsd: number
      totalDebtUsd: number
      netValueUsd: number
      lpAllocationPct: number | null
      lendingAllocationPct: number | null
      weightedLtvPct: number | null
      coverageRatio: number | null
      excludedSuppliedUsd: number      // collateral excluded from coverage (>90% util)
      excludedMarkets: { label: string; util: number; usd: number }[] // for display
      borrowHeadroomUsd: number | null // suggested safe additional borrow (if LTV < 30%)
      manualCashUsd: number
      manualDebtUsd: number
    } {
      const lending = useLendingStore()
      const manual = useManualHoldingsStore()
      const g = this.grandTotals

      const lpValueUsd = g.currentValueUsd
      const unclaimedUsd = g.unclaimedUsd
      const rewardsUsd = g.rewardsUsd
      const lendingSuppliedUsd = lending.totalSuppliedUsd
      const manualCashUsd = manual.totalCashUsd
      const manualDebtUsd = manual.totalDebtUsd
      const totalDebtUsd = lending.totalBorrowedUsd + manualDebtUsd

      const grossValueUsd = lpValueUsd + lendingSuppliedUsd + manualCashUsd
      const netValueUsd = grossValueUsd - totalDebtUsd

      // allocation: LP vs lending, by gross value
      const allocDenom = lpValueUsd + lendingSuppliedUsd
      const lpAllocationPct = allocDenom > 0 ? (lpValueUsd / allocDenom) * 100 : null
      const lendingAllocationPct = allocDenom > 0 ? (lendingSuppliedUsd / allocDenom) * 100 : null

      // LTV uses on-chain lending PLUS manual entries explicitly flagged as leverage
      const ltvSuppliedUsd = lendingSuppliedUsd + manual.ltvCollateralUsd
      const ltvBorrowedUsd = lending.totalBorrowedUsd + manual.ltvDebtUsd
      const weightedLtvPct = ltvSuppliedUsd > 0 ? (ltvBorrowedUsd / ltvSuppliedUsd) * 100 : null

      // coverage: exclude collateral in markets at >90% utilization (can't reliably withdraw)
      const excludedMarkets = lending.benqi
        .filter((m) => m.utilizationPct >= 90)
        .map((m) => ({ label: `Benqi ${m.symbol}`, util: m.utilizationPct, usd: m.suppliedUsd ?? 0 }))
      const excludedSuppliedUsd = excludedMarkets.reduce((sum, m) => sum + m.usd, 0)
      const eligibleSuppliedUsd = lendingSuppliedUsd - excludedSuppliedUsd
      const coverageNumerator = lpValueUsd + unclaimedUsd + rewardsUsd + eligibleSuppliedUsd + manualCashUsd
      const coverageRatio = totalDebtUsd > 0 ? coverageNumerator / totalDebtUsd : null

      // borrow headroom: if LTV < 30%, how much more to reach a 45% safe ceiling
      const SAFE_LTV = 0.45
      let borrowHeadroomUsd: number | null = null
      if (ltvSuppliedUsd > 0 && weightedLtvPct != null && weightedLtvPct < 30) {
        borrowHeadroomUsd = Math.max(0, SAFE_LTV * ltvSuppliedUsd - ltvBorrowedUsd)
      }

      return {
        lpValueUsd, lendingSuppliedUsd, grossValueUsd, totalDebtUsd, netValueUsd,
        lpAllocationPct, lendingAllocationPct, weightedLtvPct, coverageRatio,
        excludedSuppliedUsd, borrowHeadroomUsd, excludedMarkets, manualCashUsd, manualDebtUsd,
      }
    },

    /**
     * categoryWeights — LP value + % weight distribution across the three pair-type
     * categories (safe-yield / cashflow / correlation), for risk-at-a-glance. Returns
     * TWO breakdowns, deliberately different (Rob's working-liquidity framing):
     *   • inRange — value gated to positions that have PROVEN they earn: unlocked =
     *     caught in range ≥2 days (heatState.unlocked). This drives the AT-A-GLANCE BAR
     *     so the quick view weights toward working liquidity, not stranded out-of-range
     *     capital.
     *   • total — every position's value, for the DROPDOWN TILES (full composition).
     * The effective category per position is categoryStore.categoryFor (override else
     * auto-classify), so live + history-restore agree. Zero-value categories are kept
     * so the bar/tiles always show all three segments in a stable order.
     */
    categoryWeights(s): {
      inRange: CategoryBucket[]
      total: CategoryBucket[]
      yieldByCat: Record<PairType, CategoryYield>
      inRangeUsd: number
      totalUsd: number
    } {
      const cats = useCategoryStore()
      const hist = usePositionHistoryStore()
      const corr = useCorrelationStore()
      const order: PairType[] = ['safe-yield', 'cashflow', 'correlation']

      const claims = useClaimsStore()
      const totalMap = new Map<PairType, number>(order.map((t) => [t, 0]))
      const inRangeMap = new Map<PairType, number>(order.map((t) => [t, 0]))
      let totalUsd = 0
      let inRangeUsd = 0

      // PnL + total-return accumulators per category. pnl = Σ(value − principal) (capital
      // only); totalReturn adds all income (unclaimed fees + unclaimed rewards + claimed).
      // Both only count positions with a known principal (else the delta is meaningless).
      const pnlByCat = new Map<PairType, number>(order.map((t) => [t, 0]))
      const retByCat = new Map<PairType, number>(order.map((t) => [t, 0]))
      const pnlPrincipalByCat = new Map<PairType, number>(order.map((t) => [t, 0]))

      // yield accumulators per category: principal (APR denominator) + projected
      // annual income (APR numerator, since-active rate) + monthly income per window.
      const principalByCat = new Map<PairType, number>(order.map((t) => [t, 0]))
      const annualByCat = new Map<PairType, number>(order.map((t) => [t, 0]))
      // categories that HAVE principal-bearing positions still short of the 2-day unlock
      // (so their APR is maturing, not absent) — drives the "building" label vs "—".
      const aprMaturingByCat = new Map<PairType, boolean>(order.map((t) => [t, false]))
      const mo7ByCat = new Map<PairType, number>(order.map((t) => [t, 0]))
      const mo14ByCat = new Map<PairType, number>(order.map((t) => [t, 0]))
      const mo30ByCat = new Map<PairType, number>(order.map((t) => [t, 0]))
      // counts per category: positions (every NFT) and DISTINCT pairs (by sorted-symbol
      // key). Distinct pairs matter because a correlation score is per PAIR, not per
      // position — 3 PHAR/WAVAX positions are one correlation subject. This sets up the
      // Phase-2 sub-weighting (each pair contributes a correlation × its value share).
      const posCountByCat = new Map<PairType, number>(order.map((t) => [t, 0]))
      const pairKeysByCat = new Map<PairType, Set<string>>(order.map((t) => [t, new Set()]))
      // per-pair value within each category — the sub-breakdown shown in the tile
      // (pair name + % share + correlation). Keyed by the distinct-pair key; carries the
      // two token addresses so correlation can be looked up (correlation is per token pair).
      const pairAggByCat = new Map<PairType, Map<string, { label: string; usd: number; chain: ChainKey; addr0: string; addr1: string; openTs: number | null }>>(
        order.map((t) => [t, new Map()]),
      )

      for (const p of s.positions) {
        const v = p.currentValueUsd ?? 0
        if (v <= 0) continue
        const t = cats.categoryFor(p.chain, p.id, p.pool.token0.symbol, p.pool.token1.symbol)
        totalMap.set(t, (totalMap.get(t) ?? 0) + v)
        totalUsd += v
        posCountByCat.set(t, (posCountByCat.get(t) ?? 0) + 1)
        // distinct-pair key: chain + sorted symbols (so token order doesn't split a pair)
        const [a, b] = [p.pool.token0.symbol, p.pool.token1.symbol].sort()
        const pairKey = `${p.chain}:${a}/${b}`
        pairKeysByCat.get(t)!.add(pairKey)
        // accumulate value per pair within the category (for the tile sub-breakdown)
        const pm = pairAggByCat.get(t)!
        const existing = pm.get(pairKey)
        const openTs = p.createdAtTimestamp && p.createdAtTimestamp > 0 ? p.createdAtTimestamp : null
        if (existing) {
          existing.usd += v
          if (openTs != null) existing.openTs = existing.openTs == null ? openTs : Math.min(existing.openTs, openTs)
        } else {
          pm.set(pairKey, {
            label: `${a}/${b}`, usd: v, chain: p.chain,
            addr0: p.pool.token0.address, addr1: p.pool.token1.address, openTs,
          })
        }
        // PnL + total return (only for positions with a known principal)
        if (p.principalUsd != null && p.principalUsd > 0) {
          const pnl = v - p.principalUsd
          const income = (p.fees.totalUsd ?? 0)
            + p.rewards.reduce((sum, r) => sum + (r.usd ?? 0), 0)
            + claims.totalFor(p.chain, p.id)
          pnlByCat.set(t, (pnlByCat.get(t) ?? 0) + pnl)
          retByCat.set(t, (retByCat.get(t) ?? 0) + pnl + income)
          pnlPrincipalByCat.set(t, (pnlPrincipalByCat.get(t) ?? 0) + p.principalUsd)
        }
        // working-liquidity gate: proven in-range (≥2 in-range days, heatState.unlocked)
        // AND in range right now (status). Earns its weight in the at-a-glance bar.
        const unlocked = hist.heatState(p.chain, p.id).unlocked
        if (unlocked && p.status === 'in-range') {
          inRangeMap.set(t, (inRangeMap.get(t) ?? 0) + v)
          inRangeUsd += v
        }

        // yield: use the claim-neutral run-rate engine per window. "Since active"
        // (window 0) gives the APR + annual income; 7/14/30 give the monthly windows.
        // runRateFor needs history; a position with <2 snapshots returns null → skipped
        // (so APR/$mo reflect only positions with enough history to measure).
        const principal = p.principalUsd ?? null
        const rr0 = hist.runRateFor(p.chain, p.id, principal, 0)
        if (rr0 && principal != null && principal > 0) {
          principalByCat.set(t, (principalByCat.get(t) ?? 0) + principal)
          annualByCat.set(t, (annualByCat.get(t) ?? 0) + rr0.annualUsd)
        } else if (principal != null && principal > 0) {
          // has capital to measure but no run-rate yet (unlock gate / <2 snapshots):
          // the category's APR is maturing, not missing.
          aprMaturingByCat.set(t, true)
        }
        const rr7 = hist.runRateFor(p.chain, p.id, principal, 7)
        if (rr7) mo7ByCat.set(t, (mo7ByCat.get(t) ?? 0) + rr7.monthlyUsd)
        const rr14 = hist.runRateFor(p.chain, p.id, principal, 14)
        if (rr14) mo14ByCat.set(t, (mo14ByCat.get(t) ?? 0) + rr14.monthlyUsd)
        const rr30 = hist.runRateFor(p.chain, p.id, principal, 30)
        if (rr30) mo30ByCat.set(t, (mo30ByCat.get(t) ?? 0) + rr30.monthlyUsd)
      }

      const toBuckets = (m: Map<PairType, number>, denom: number): CategoryBucket[] =>
        order.map((t) => {
          const usd = m.get(t) ?? 0
          return { type: t, usd, pct: denom > 0 ? (usd / denom) * 100 : 0 }
        })

      // APR per category is PRINCIPAL-WEIGHTED (Σ annual income ÷ Σ principal), not a
      // naive mean — a small hot position can't dominate a large steady one.
      const yieldByCat = Object.fromEntries(order.map((t): [PairType, CategoryYield] => {
        const principal = principalByCat.get(t) ?? 0
        const annual = annualByCat.get(t) ?? 0
        // per-pair sub-breakdown: name + value + % share + correlation, biggest first.
        // Correlation is read from the reactive correlation store (null until it loads).
        const catUsd = totalMap.get(t) ?? 0
        const pairs = [...(pairAggByCat.get(t) ?? new Map()).values()]
          .map((pr) => {
            const corrRes = corr.scoreFor(pr.chain, pr.addr0, pr.addr1)
            return {
              label: pr.label, usd: pr.usd, pct: catUsd > 0 ? (pr.usd / catUsd) * 100 : 0,
              correlation: corrRes?.score ?? null,
              correlationBuilding: corrRes?.building ?? false,
              correlationNoData: corrRes?.noData ?? false,
              chain: pr.chain, addr0: pr.addr0, addr1: pr.addr1, openTs: pr.openTs,
            }
          })
          .sort((x, y) => y.usd - x.usd)
        // category blended correlation = Σ(pair score × pair value-share), over pairs
        // that have a resolved score. Renormalized to the scored subset so a still-loading
        // pair doesn't drag the blend toward zero.
        let blendNum = 0, blendDen = 0
        for (const pr of pairs) {
          if (pr.correlation != null) { blendNum += pr.correlation * pr.usd; blendDen += pr.usd }
        }
        const blendedCorrelation = blendDen > 0 ? blendNum / blendDen : null
        const aprPct = principal > 0 ? (annual / principal) * 100 : null
        return [t, {
          aprPct,
          aprBuilding: aprPct == null && (aprMaturingByCat.get(t) ?? false),
          mo7: mo7ByCat.get(t) ?? 0,
          mo14: mo14ByCat.get(t) ?? 0,
          mo30: mo30ByCat.get(t) ?? 0,
          positionCount: posCountByCat.get(t) ?? 0,
          pairCount: (pairKeysByCat.get(t) ?? new Set()).size,
          pairs,
          // PnL (capital) + total return (incl. income), with % vs the category's
          // measured principal. null when no position in the category has a principal.
          pnlUsd: (pnlPrincipalByCat.get(t) ?? 0) > 0 ? (pnlByCat.get(t) ?? 0) : null,
          totalReturnUsd: (pnlPrincipalByCat.get(t) ?? 0) > 0 ? (retByCat.get(t) ?? 0) : null,
          pnlPct: (pnlPrincipalByCat.get(t) ?? 0) > 0
            ? ((pnlByCat.get(t) ?? 0) / (pnlPrincipalByCat.get(t) ?? 1)) * 100 : null,
          totalReturnPct: (pnlPrincipalByCat.get(t) ?? 0) > 0
            ? ((retByCat.get(t) ?? 0) / (pnlPrincipalByCat.get(t) ?? 1)) * 100 : null,
          // category blended correlation = Σ(pair score × value-share). null while the
          // pairs' scores load. correlationDelta stays reserved (trend pass).
          correlation: blendedCorrelation,
          correlationDelta: null,
        }]
      })) as Record<PairType, CategoryYield>

      return {
        inRange: toBuckets(inRangeMap, inRangeUsd),
        total: toBuckets(totalMap, totalUsd),
        yieldByCat,
        inRangeUsd, totalUsd,
      }
    },

    /**
     * categoryGroupFor — a PositionGroup for one category: its position keys plus the
     * summed facts the category history chart needs (label, principal, value, total
     * return %, uncollected, in-range %, count). The chart modal reads ONLY this, so it
     * works for a category exactly as the pair modal works for a pair. Returns null for
     * an empty category.
     */
    categoryGroupFor(s) {
      return (type: PairType): PositionGroup | null => {
        const cats = useCategoryStore()
        const members = s.positions.filter(
          (p) => (p.currentValueUsd ?? 0) > 0
            && cats.categoryFor(p.chain, p.id, p.pool.token0.symbol, p.pool.token1.symbol) === type,
        )
        if (members.length === 0) return null
        const claims = useClaimsStore()
        const CAT_LABEL: Record<PairType, string> = {
          'safe-yield': 'Safe yield', cashflow: 'Cashflow', correlation: 'Correlation',
        }
        let valueUsd = 0, principalUsd = 0, income = 0, inRangeUsd = 0, rangeDenom = 0
        for (const p of members) {
          const v = p.currentValueUsd ?? 0
          valueUsd += v
          if (p.principalUsd != null) principalUsd += p.principalUsd
          income += (p.fees.totalUsd ?? 0)
            + p.rewards.reduce((sum, r) => sum + (r.usd ?? 0), 0)
            + claims.totalFor(p.chain, p.id)
          if (p.status === 'in-range') inRangeUsd += v
          if (p.status === 'in-range' || p.status === 'out-of-range') rangeDenom += v
        }
        const totalReturnUsd = valueUsd - principalUsd + income
        // distinct pair labels making up this category, in first-seen order, for the chart title
        const pairLabels: string[] = []
        for (const p of members) {
          const lbl = `${p.pool.token0.symbol}/${p.pool.token1.symbol}`
          if (!pairLabels.includes(lbl)) pairLabels.push(lbl)
        }
        return {
          label: `${CAT_LABEL[type]} category`,
          keys: members.map((p) => ({ chain: p.chain, id: p.id })),
          pairLabels,
          principalUsd,
          currentValueUsd: valueUsd,
          totalReturnPct: principalUsd > 0 ? (totalReturnUsd / principalUsd) * 100 : null,
          unclaimedPlusRewardsUsd: members.reduce(
            (sum, p) => sum + (p.fees.totalUsd ?? 0) + p.rewards.reduce((a, r) => a + (r.usd ?? 0), 0), 0,
          ),
          pctInRange: rangeDenom > 0 ? (inRangeUsd / rangeDenom) * 100 : null,
          positionCount: members.length,
        }
      }
    },
  },

  actions: {
    /**
     * primeCorrelations — kick off correlation fetches for every distinct token pair in
     * the portfolio. The categoryWeights getter READS scores reactively; this is what
     * populates them. Idempotent + dedup-guarded in the correlation store, so it's safe
     * to call on mount / after a refresh.
     */
    async primeCorrelations() {
      const corr = useCorrelationStore()
      // SEED FIRST from the Pi's baked scores. The LIVE browser can't reach CoinGecko
      // off the /cg-api dev-server proxy (LAN / Tailscale / built app all miss it), so a
      // live fetch below resolves to noData → "no data". syncFromRemote() fetches the
      // Pi's history.json (env endpoints, LAN-first), seeds the baked correlations, and
      // ingests the days — awaited so the seed lands BEFORE the live fetch. The ensure()
      // overwrite guard then keeps the real baked score when the /cg-api fetch fails.
      // Best-effort: if the Pi is unreachable, this quietly no-ops and the live fetch
      // (which works ON the dev server) still runs. This is the normal live-data path;
      // the empty-state restore seeds separately via useHistoryRestore.
      try { await usePositionHistoryStore().syncFromRemote() } catch { /* Pi offline — fall through to live fetch */ }

      const seen = new Set<string>()
      const pairs: { chain: ChainKey; a: string; b: string }[] = []
      for (const p of this.positions) {
        const a = p.pool.token0.address, b = p.pool.token1.address
        const [lo, hi] = [a.toLowerCase(), b.toLowerCase()].sort()
        const key = `${p.chain}:${lo}:${hi}`
        if (seen.has(key)) continue
        seen.add(key)
        pairs.push({ chain: p.chain, a, b })
      }
      corr.ensureMany(pairs)
      // also fetch the 30d rolling TREND for each pair (for the sparklines)
      for (const pr of pairs) void corr.ensureTrend(pr.chain, pr.a, pr.b, 30)
    },
    async refresh() {
      const wallet = useWalletStore()
      const prices = usePriceStore()
      const lending = useLendingStore()

      if (!wallet.isValid) {
        this.errors = ['Enter a valid 0x wallet address.']
        return
      }
      if (!wallet.hasChains) {
        this.errors = ['Select at least one chain.']
        return
      }
      if (!wallet.hasAnyProtocol) {
        this.errors = ['Select at least one protocol (dex or lending) to refresh.']
        return
      }

      this.loading = true
      this.errors = []
      lending.resetErrors()
      try {
        // ── 1–4) LP positions: enumerate → build → prime → batch → enrich.
        // Extracted to buildEnrichedPositions so the headless Pi fetcher runs the
        // SAME pipeline. Behaviour is identical; errors flow back via onError.
        const { positions: enriched } = await buildEnrichedPositions({
          address: wallet.address,
          chains: wallet.chains,
          wants: (chain, protocol) => wallet.wants(chain, protocol),
          prices,
          onError: (msg) => this.errors.push(msg),
        })

        // TEMP: DLMM test (multicall verification) — remove or gate behind a
        // checkbox after verifying. Fetches only on Avalanche. (App-only.)
        if (wallet.chains.includes('avalanche')) {
          const { positions: dlmm, errors: dlmmErrors } = await fetchDlmmPositions(wallet.address)
          this.dlmmPositions = dlmm
          this.errors.push(...dlmmErrors)
          console.log('DLMM COMMITTED', dlmm.length, dlmm)
        }

        // ── 5) commit LP (closed positions filtered out) ───────────────────
        this.positions = enriched
          .filter((p) => p.status !== 'closed')
          .sort((a, b) => (b.currentValueUsd ?? 0) - (a.currentValueUsd ?? 0))
        this.lastRefresh = new Date()
        console.info('[refresh] LP done', this.positions)
        // kick off correlation seeding + fetches for the portfolio's token pairs
        // (reactive; categoryWeights reads the scores as they land). Fire-and-forget —
        // it seeds the Pi's baked scores first, then layers the live fetch.
        void this.primeCorrelations()

        // stamp the in-range clock for each position (position memory across
        // refreshes — powers the out-of-range heat decay, claim-independent)
        const history = usePositionHistoryStore()
        history.observeBatch(
          this.positions.map((p) => ({
            chain: p.chain,
            id: p.id,
            inRange: p.status === 'in-range',
            createdAtTs: p.createdAtTimestamp,
            valueUsd: p.currentValueUsd ?? 0,
            unclaimedFeesUsd: p.fees.totalUsd ?? 0, // for fee run-rate deltas
            unclaimedEmissionsUsd: p.rewards.reduce((s, r) => s + (r.usd ?? 0), 0), // emissions run-rate
            // token addresses → correlation parity (history fetches price by address)
            token0Address: p.pool.token0.address,
            token1Address: p.pool.token1.address,
            // ── v5 rich fields: per-token value, pool price context, and the
            // entry anchor (Option 2) so history can replay IL / P&L / drift.
            // feeYieldAprFrac is left out here (the live refresh has no pool
            // metrics); the Pi fetcher fills it. All are optional on ObserveItem.
            currentValue0Usd: p.currentValue0Usd,
            currentValue1Usd: p.currentValue1Usd,
            pairPrice: tickToPrice(p.pool.currentTick, p.pool.token0.decimals, p.pool.token1.decimals),
            currentTick: p.pool.currentTick,
            entryValue0Usd: p.entryValue0Usd,
            entryValue1Usd: p.entryValue1Usd,
            depositedToken0: p.depositedToken0,
            depositedToken1: p.depositedToken1,
            principalUsd: p.principalUsd,
          })),
        )

        // ── 6) lending — gated per chain:protocol ──────────────────────────
        // Benqi (Avalanche only)
        if (wallet.wants('avalanche', 'benqi')) {
          await lending.refreshBenqi(wallet.address)
        } else {
          lending.clearBenqi()
        }
        // Aave (per selected chain). Today only Avalanche is wired; see store TODO.
        if (wallet.wants('avalanche', 'aave')) {
          await lending.refreshAave(wallet.address, 'avalanche')
        } else {
          lending.clearAave()
        }
        // surface lending errors alongside LP errors
        this.errors.push(...lending.errors)
      } catch (e) {
        this.errors.push((e as Error).message ?? 'Unknown error during refresh.')
      } finally {
        this.loading = false
      }
    },
  },
})