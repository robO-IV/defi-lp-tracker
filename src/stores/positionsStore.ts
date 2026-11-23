import { defineStore } from 'pinia'
import type { LPPosition, Dex } from '../types/positions'
import { fetchAllPositions } from '../services/subgraphService'
import { buildPosition, enrichPosition, tickToPrice } from '../services/positionCalculator'
import { getLivePoolState, getLivePoolStateBatch, getTickFeeGrowth, getTickFeeGrowthBatch, tickKey, type LivePoolState, type TickFeeGrowth, type TickRequest } from '../services/blockchainService'
import { useWalletStore } from './walletStore'
import { usePriceStore } from './priceStore'
import { fetchPharaohPositions } from '../services/pharaohService'
import { buildPharaohPosition } from '../services/positionCalculator'
import { useClaimsStore } from './claimsStore'
import { useLendingStore } from './lendingStore'
import { primeCurrentPrices } from '../services/priceService'
import { type ChainKey } from '../config/contracts'
import { useManualHoldingsStore } from './manualHoldingsStore'
import { fetchGaugeRewards, fetchGaugeRewardsBatch, resetGaugeCache, type GaugeReward } from '../services/pharaohGaugeService'
import { fetchDlmmPositions, type DlmmPosition } from '../services/dlmmService'
import { usePositionHistoryStore } from './positionHistoryStore'

// ─────────────────────────────────────────────────────────────────────────
// Types for strategiesByPair (tier-3 "by pair" strategy console).
// ─────────────────────────────────────────────────────────────────────────

/** Aggregate numbers shared by a pair and each of its fee-tier variants. */
export interface StrategyAggregate {
  positionCount: number
  currentValueUsd: number
  principalUsd: number
  pnlUsd: number
  pnlPct: number | null
  feesUsd: number            // lifetime fees (unclaimed + claimed), used for APR
  unclaimedFeesUsd: number   // uncollected swap fees only
  claimedUsd: number         // manually-recorded claimed fees (claims ledger)
  emissionsUsd: number
  unclaimedPlusRewardsUsd: number // unclaimed fees + unclaimed emissions
  /** total return = (unclaimed + claimed + emissions + capital P&L) ÷ principal */
  totalReturnPct: number | null
  /** principal-weighted annualized APRs (null when no principal to measure) */
  feeAprPct: number | null
  emissionsAprPct: number | null
  blendedAprPct: number | null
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

      // lifetime fee USD (collected+uncollected via fees.totalUsd) + recorded claimed
      const feeUsdFor = (p: LPPosition) =>
        (p.fees.totalUsd ?? 0) + claims.totalFor(p.chain, p.id)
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
        return {
          positionCount: ps.length,
          currentValueUsd, principalUsd, pnlUsd, pnlPct,
          feesUsd, emissionsUsd,
          unclaimedFeesUsd, claimedUsd,
          unclaimedPlusRewardsUsd: unclaimedFeesUsd + emissionsUsd,
          totalReturnPct,
          feeAprPct, emissionsAprPct, blendedAprPct,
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
  },

  actions: {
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
        resetGaugeCache() // clear cached gauge rewards; re-fetched below

        // ── 1) LP positions per selected chain:dex ──────────────────────────
        let built: LPPosition[] = []

        for (const chain of wallet.chains) {
          try {
            if (chain === 'avalanche') {
              // Pharaoh CL — only if avalanche:pharaoh is checked
              if (wallet.wants('avalanche', 'pharaoh')) {
                const { positions: rawPharaoh, errors: pErrors } = await fetchPharaohPositions(wallet.address)
                this.errors.push(...pErrors)
                console.info(`[refresh] (avalanche) Pharaoh returned ${rawPharaoh.length} position(s)`, rawPharaoh)
                built.push(...rawPharaoh.map((r) => buildPharaohPosition(r)))
              }
              // Avalanche Uniswap — only if avalanche:uniswap is checked
              if (wallet.wants('avalanche', 'uniswap')) {
                const { positions: raws, errors } = await fetchAllPositions('avalanche', wallet.address)
                this.errors.push(...errors)
                console.info(`[refresh] (avalanche) Uniswap returned ${raws.length} position(s)`, raws)
                built.push(...raws.map(({ target, raw }) => buildPosition(target, raw)))
              }
            } else {
              // Non-Avalanche chains: Uniswap via subgraph — only if <chain>:uniswap checked
              if (wallet.wants(chain, 'uniswap')) {
                const { positions: raws, errors } = await fetchAllPositions(chain, wallet.address)
                this.errors.push(...errors)
                console.info(`[refresh] (${chain}) Uniswap returned ${raws.length} position(s)`, raws)
                built.push(...raws.map(({ target, raw }) => buildPosition(target, raw)))
              }
            }
          } catch (e) {
            this.errors.push(`${chain}: failed to load — ${(e as Error).message}`)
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

        // TEMP: DLMM test (multicall verification) — remove or gate behind a
        // checkbox after verifying. Fetches only on Avalanche.
        if (wallet.chains.includes('avalanche')) {
          const { positions: dlmm, errors: dlmmErrors } = await fetchDlmmPositions(wallet.address)
          this.dlmmPositions = dlmm
          this.errors.push(...dlmmErrors)
          console.log('DLMM COMMITTED', dlmm.length, dlmm)
        }

        // ── 2) live pool state for active positions ────────────────────────
        const activePools = [
          ...new Map(
            built
              .filter((p) => p.liquidity > 0n)
              .map((p) => [`${p.chain}:${p.pool.address}`, { chain: p.chain, address: p.pool.address }]),
          ).values(),
        ]
        // BATCH live pool state (slot0 + 2 globals × pools → 1 Multicall3 per chain)
        let liveByPool = new Map<string, LivePoolState>()
        try {
          liveByPool = await getLivePoolStateBatch(
            activePools.map(({ chain, address }) => ({ chain, poolAddress: address })),
          )
        } catch (e) {
          this.errors.push(`Batched pool read failed: ${(e as Error).message}. Falling back to per-pool.`)
        }
        // fallback: fetch any pool the batch didn't return
        await Promise.all(
          activePools
            .filter(({ chain, address }) => !liveByPool.has(`${chain}:${address}`))
            .map(async ({ chain, address }) => {
              try {
                liveByPool.set(`${chain}:${address}`, await getLivePoolState(chain, address))
              } catch (e) {
                this.errors.push(`RPC pool read failed (${chain} ${address.slice(0, 10)}…): ${(e as Error).message}`)
              }
            }),
        )

        // ── 2b) BATCH all tick fee-growth reads into one Multicall3 per chain ──
        // (2 ticks × N positions → 1 call). Only for active positions whose pool
        // state loaded. Falls back to per-position reads inside the loop if a
        // tick is missing from the batch.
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
          this.errors.push(`Batched tick read failed: ${(e as Error).message}. Falling back to per-position.`)
        }

        // ── 2c) BATCH gauge rewards (Pharaoh/Avalanche) — 3 staged multicalls ──
        // gaugeForPool → getRewardTokens → earned, across all positions at once,
        // instead of per-position fan-out. Keyed `${pool}:${tokenId}`. Pricing
        // stays per-token in the loop (CoinGecko, not RPC).
        let gaugeBatch = new Map<string, GaugeReward[]>()
        if (wallet.wants('avalanche', 'pharaoh')) {
          const gaugeReqs = built
            .filter((p) => p.chain === 'avalanche')
            .map((p) => ({ poolAddress: p.pool.address, tokenId: p.id }))
          try {
            gaugeBatch = await fetchGaugeRewardsBatch(gaugeReqs)
          } catch (e) {
            this.errors.push(`Batched gauge read failed: ${(e as Error).message}. Falling back to per-position.`)
          }
        }

        // ── 3 + 4) per-position enrichment ─────────────────────────────────
        const enriched = await Promise.all(
          built.map(async (p) => {
            const live = liveByPool.get(`${p.chain}:${p.pool.address}`) ?? null

            let lowerFG: TickFeeGrowth | null = null
            let upperFG: TickFeeGrowth | null = null
            if (live && p.liquidity > 0n) {
              // read from the batch; fall back to a single call only if absent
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
                  this.errors.push(`Tick read failed for position #${p.id}; uncollected fees omitted.`)
                }
              }
            }

            const [p0Now, p1Now, p0Entry, p1Entry] = await Promise.all([
              prices.current(p.chain, p.pool.token0.address),
              prices.current(p.chain, p.pool.token1.address),
              prices.historical(p.chain, p.pool.token0.address, p.createdAtTimestamp, p.pool.token0.symbol),
              prices.historical(p.chain, p.pool.token1.address, p.createdAtTimestamp, p.pool.token1.symbol),
            ])

            // gauge rewards (Pharaoh on Avalanche). Read from the batched map;
            // only if the batch returned nothing for this position (a miss, not
            // a genuine "no rewards") do we fall back to a per-position read.
            // Pricing stays here (CoinGecko, not batched RPC).
            if (p.chain === 'avalanche' && wallet.wants('avalanche', 'pharaoh')) {
              const gaugeKey = `${p.pool.address.toLowerCase()}:${p.id}`
              let rawRewards = gaugeBatch.get(gaugeKey)
              if (rawRewards === undefined) {
                // position wasn't in the batch at all → fall back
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
              this.errors.push(`Missing current price for ${p.pool.token0.symbol}/${p.pool.token1.symbol} (position #${p.id}).`)
            }

            return enrichPosition(p, live, lowerFG, upperFG, p0Now, p1Now, p0Entry, p1Entry)
          }),
        )

        // ── 5) commit LP (closed positions filtered out) ───────────────────
        this.positions = enriched
          .filter((p) => p.status !== 'closed')
          .sort((a, b) => (b.currentValueUsd ?? 0) - (a.currentValueUsd ?? 0))
        this.lastRefresh = new Date()
        console.info('[refresh] LP done', this.positions)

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