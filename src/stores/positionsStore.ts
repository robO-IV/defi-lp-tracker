import { defineStore } from 'pinia'
import type { LPPosition } from '../types/positions'
import { fetchAllPositions } from '../services/subgraphService'
import { buildPosition, enrichPosition } from '../services/positionCalculator'
import { getLivePoolState, getTickFeeGrowth, type LivePoolState, type TickFeeGrowth } from '../services/blockchainService'
import { useWalletStore } from './walletStore'
import { usePriceStore } from './priceStore'
import { fetchPharaohPositions } from '../services/pharaohService'
import { buildPharaohPosition } from '../services/positionCalculator'
import { useClaimsStore } from './claimsStore'
import { useLendingStore } from './lendingStore'
import { primeCurrentPrices } from '../services/priceService'
import { type ChainKey } from '../config/contracts'
import { useManualHoldingsStore } from './manualHoldingsStore'
import { fetchGaugeRewards, resetGaugeCache } from '../services/pharaohGaugeService'
import { fetchDlmmPositions, type DlmmPosition } from '../services/dlmmService'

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

  // ─────────────────────────────────────────────────────────────────────────
  // REPLACE the entire `async refresh() { ... }` action in positionsStore.ts
  // with this version. The getters above it are UNCHANGED.
  //
  // Requires at top of positionsStore.ts:
  //   import { useLendingStore } from './lendingStore'   // (already imported)
  //   // ChainKey already imported
  // The lending trigger moves OUT of WalletInput.vue and INTO here, so the whole
  // refresh — LP + lending — is one gated pass driven by wallet selection.
  // ─────────────────────────────────────────────────────────────────────────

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

        // NOTE: DLMM intentionally omitted — too resource-heavy; no checkbox yet.
        // (dlmmPositions left untouched; if previously loaded it stays as-is.)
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
        const liveByPool = new Map<string, LivePoolState>()
        await Promise.all(
          activePools.map(async ({ chain, address }) => {
            try {
              liveByPool.set(`${chain}:${address}`, await getLivePoolState(chain, address))
            } catch (e) {
              this.errors.push(`RPC pool read failed (${chain} ${address.slice(0, 10)}…): ${(e as Error).message}`)
            }
          }),
        )

        // ── 3 + 4) per-position enrichment ─────────────────────────────────
        const enriched = await Promise.all(
          built.map(async (p) => {
            const live = liveByPool.get(`${p.chain}:${p.pool.address}`) ?? null

            let lowerFG: TickFeeGrowth | null = null
            let upperFG: TickFeeGrowth | null = null
            if (live && p.liquidity > 0n) {
              try {
                ;[lowerFG, upperFG] = await Promise.all([
                  getTickFeeGrowth(p.chain, p.pool.address, p.tickLower),
                  getTickFeeGrowth(p.chain, p.pool.address, p.tickUpper),
                ])
              } catch {
                this.errors.push(`Tick read failed for position #${p.id}; uncollected fees omitted.`)
              }
            }

            const [p0Now, p1Now, p0Entry, p1Entry] = await Promise.all([
              prices.current(p.chain, p.pool.token0.address),
              prices.current(p.chain, p.pool.token1.address),
              prices.historical(p.chain, p.pool.token0.address, p.createdAtTimestamp, p.pool.token0.symbol),
              prices.historical(p.chain, p.pool.token1.address, p.createdAtTimestamp, p.pool.token1.symbol),
            ])

            // gauge rewards (Pharaoh on Avalanche only). Only meaningful for
            // Pharaoh pools; ungauged pools return []. Kept per-position so a
            // single failure degrades only that position's rewards.
            if (p.chain === 'avalanche' && wallet.wants('avalanche', 'pharaoh')) {
              const rawRewards = await fetchGaugeRewards(p.pool.address, p.id)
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
