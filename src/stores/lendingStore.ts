import { defineStore } from 'pinia'
import { fetchBenqiPositions, type BenqiPosition } from '../services/benqiService'
import { getCurrentPrice } from '../services/priceService'
import { primeCurrentPrices } from '../services/priceService'
import { fetchAaveAccount, fetchAaveReserves, type AaveAccount, type AaveReserve } from '../services/aaveService'
import type { ChainKey } from '../config/contracts'

/**
 * lendingStore — Benqi (Avalanche) + Aave V3 supplied/borrowed, valued in USD.
 *
 * Benqi and Aave now refresh INDEPENDENTLY so the scope selector can enable
 * each on its own (avalanche:benqi, avalanche:aave, ethereum:aave). The LP
 * positions store triggers whichever the user selected; an unselected protocol
 * is left untouched (its last data stays), and clearBenqi()/clearAave() wipe
 * only that slice.
 *
 * USD valuation uses priceService by the underlying token's address — so sAVAX
 * is priced as sAVAX, not AVAX (yield-bearing, worth more than 1:1). That keeps
 * collateral from being undercounted.
 */

export interface BenqiPositionUsd extends BenqiPosition {
  suppliedUsd: number | null
  borrowedUsd: number | null
}

export const useLendingStore = defineStore('lending', {
  state: () => ({
    benqi: [] as BenqiPositionUsd[],
    loading: false,
    errors: [] as string[],
    lastRefresh: null as Date | null,
    aave: null as AaveAccount | null,
    aaveReserves: [] as AaveReserve[],
  }),
  getters: {
    totalSuppliedUsd: (s) =>
      s.benqi.reduce((sum, p) => sum + (p.suppliedUsd ?? 0), 0) + (s.aave?.suppliedUsd ?? 0),
    totalBorrowedUsd: (s) =>
      s.benqi.reduce((sum, p) => sum + (p.borrowedUsd ?? 0), 0) + (s.aave?.borrowedUsd ?? 0),
    netUsd(): number {
      return this.totalSuppliedUsd - this.totalBorrowedUsd
    },
    hasPositions: (s) => s.benqi.length > 0 || s.aave != null,
  },
  actions: {
    /** Benqi (Avalanche only). Gated by avalanche:benqi. */
    async refreshBenqi(wallet: string) {
      this.loading = true
      try {
        const { positions, errors } = await fetchBenqiPositions(wallet)
        this.errors.push(...errors)
        await primeCurrentPrices('avalanche', positions.map((p) => p.underlyingAddress))
        const valued = await Promise.all(
          positions.map(async (p): Promise<BenqiPositionUsd> => {
            const price = await getCurrentPrice('avalanche', p.underlyingAddress)
            return {
              ...p,
              suppliedUsd: price != null ? p.suppliedUnderlying * price : null,
              borrowedUsd: price != null ? p.borrowedUnderlying * price : null,
            }
          }),
        )
        this.benqi = valued
        this.lastRefresh = new Date()
        console.info('[lending] benqi valued', valued)
      } catch (e) {
        this.errors.push(`Benqi refresh failed: ${(e as Error).message}`)
      } finally {
        this.loading = false
      }
    },

    /**
     * Aave V3 for one chain. Gated by <chain>:aave.
     * NOTE: fetchAaveAccount / fetchAaveReserves are currently Avalanche-wired.
     * Ethereum Aave needs the Ethereum provider + mainnet Aave addresses in
     * aaveService — see TODO below. Until then, ethereum:aave reads Avalanche
     * data, so leave ethereum:aave UNCHECKED until the service is chain-aware.
     */
    async refreshAave(wallet: string, chain: ChainKey = 'avalanche') {
      this.loading = true
      try {
        // TODO(aave-multichain): pass `chain` into fetchAaveAccount/Reserves and
        // price with getCurrentPrice(chain, ...) once Ethereum Aave addresses
        // are added to aaveService. For now this is Avalanche-only.
        const priceChain: ChainKey = 'avalanche'

        const { account: aaveAccount, errors: aaveErrors } = await fetchAaveAccount(wallet)
        const { reserves, errors: reserveErrors } = await fetchAaveReserves(wallet)
        this.errors.push(...reserveErrors, ...aaveErrors)
        this.aaveReserves = reserves
        this.aave = aaveAccount
        await Promise.all(
          this.aaveReserves.map(async (r) => {
            const price = await getCurrentPrice(priceChain, r.asset)
            r.suppliedUsd = price != null ? r.suppliedUnderlying * price : null
            r.borrowedUsd = price != null ? r.borrowedUnderlying * price : null
          }),
        )
        this.lastRefresh = new Date()
        console.info('[lending] aave valued', { account: aaveAccount, reserves })
      } catch (e) {
        this.errors.push(`Aave refresh failed: ${(e as Error).message}`)
      } finally {
        this.loading = false
      }
    },

    /** Reset the per-refresh error list (call once before a batch of refreshes). */
    resetErrors() {
      this.errors = []
    },

    clearBenqi() {
      this.benqi = []
    },
    clearAave() {
      this.aave = null
      this.aaveReserves = []
    },
    clear() {
      this.benqi = []
      this.aave = null
      this.aaveReserves = []
      this.errors = []
      this.lastRefresh = null
    },
  },
})