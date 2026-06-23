import { defineStore } from 'pinia'
import type { LPPosition } from '../types/positions'
import { fetchAllPositions } from '../services/subgraphService'
import { buildPosition, enrichPosition } from '../services/positionCalculator'
import { getLivePoolState, getTickFeeGrowth, type LivePoolState, type TickFeeGrowth } from '../services/blockchainService'
import { useWalletStore } from './walletStore'
import { usePriceStore } from './priceStore'
import { fetchPharaohPositions } from '../services/pharaohService'
import { buildPharaohPosition } from '../services/positionCalculator'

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
    loading: false,
    errors: [] as string[],
    lastRefresh: null as Date | null,
  }),
  getters: {
    active: (s) => s.positions.filter((p) => p.status !== 'closed'),
    closed: (s) => s.positions.filter((p) => p.status === 'closed'),
    totalValueUsd: (s) => s.positions.reduce((sum, p) => sum + (p.currentValueUsd ?? 0), 0),
    totalFeesUsd: (s) => s.positions.reduce((sum, p) => sum + (p.fees.totalUsd ?? 0), 0),
  },
  actions: {
    async refresh() {
      const wallet = useWalletStore()
      const prices = usePriceStore()
      if (!wallet.isValid) {
        this.errors = ['Enter a valid 0x wallet address.']
        return
      }

      this.loading = true
      this.errors = []
      try {
        // 1) subgraphs
        // 1) fetch positions — Avalanche reads Pharaoh from chain; Ethereum uses the Uniswap subgraph
        let built: LPPosition[] = []
        if (wallet.chain === 'avalanche') {
          const { positions: rawPharaoh, errors: pErrors } = await fetchPharaohPositions(wallet.address)
          this.errors.push(...pErrors)
          console.info(`[refresh] Pharaoh chain-read returned ${rawPharaoh.length} position(s)`, rawPharaoh)
          built = rawPharaoh.map((r) => buildPharaohPosition(r))
        } else {
          const { positions: raws, errors } = await fetchAllPositions(wallet.chain, wallet.address)
          this.errors.push(...errors)
          console.info(`[refresh] subgraph returned ${raws.length} position(s)`, raws)
          built = raws.map(({ target, raw }) => buildPosition(target, raw))
        }
        // const { positions: raws, errors } = await fetchAllPositions(wallet.chain, wallet.address)
        // this.errors.push(...errors)
        // console.info(`[refresh] subgraph returned ${raws.length} position(s)`, raws)

        // const built = raws.map(({ target, raw }) => buildPosition(target, raw))

        // 2) live pool state for active positions (dedupe per pool)
        const activePools = [...new Set(built.filter((p) => p.liquidity > 0n).map((p) => p.pool.address))]
        const liveByPool = new Map<string, LivePoolState>()
        await Promise.all(
          activePools.map(async (addr) => {
            try {
              liveByPool.set(addr, await getLivePoolState(wallet.chain, addr))
            } catch (e) {
              this.errors.push(`RPC pool read failed (${addr.slice(0, 10)}…): ${(e as Error).message}`)
            }
          }),
        )

        // 3 + 4) per-position enrichment
        const enriched = await Promise.all(
          built.map(async (p) => {
            const live = liveByPool.get(p.pool.address) ?? null

            let lowerFG: TickFeeGrowth | null = null
            let upperFG: TickFeeGrowth | null = null
            if (live && p.liquidity > 0n) {
              try {
                ;[lowerFG, upperFG] = await Promise.all([
                  getTickFeeGrowth(wallet.chain, p.pool.address, p.tickLower),
                  getTickFeeGrowth(wallet.chain, p.pool.address, p.tickUpper),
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
            if (p0Now == null || p1Now == null) {
              this.errors.push(`Missing current price for ${p.pool.token0.symbol}/${p.pool.token1.symbol} (position #${p.id}).`)
            }

            return enrichPosition(p, live, lowerFG, upperFG, p0Now, p1Now, p0Entry, p1Entry)
          }),
        )

        // Allows closed positions
        // this.positions = enriched.sort((a, b) => (b.currentValueUsd ?? 0) - (a.currentValueUsd ?? 0))
        // 5) commit (closed positions filtered out — liquidity burned to zero)
        this.positions = enriched
          .filter((p) => p.status !== 'closed')
          .sort((a, b) => (b.currentValueUsd ?? 0) - (a.currentValueUsd ?? 0))
        this.lastRefresh = new Date()
        console.info('[refresh] done', this.positions)
      } catch (e) {
        this.errors.push((e as Error).message ?? 'Unknown error during refresh.')
      } finally {
        this.loading = false
      }
    },
  },
})
