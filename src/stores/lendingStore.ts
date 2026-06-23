import { defineStore } from 'pinia'
import { fetchBenqiPositions, type BenqiPosition } from '../services/benqiService'
import { getCurrentPrice } from '../services/priceService'

/**
 * lendingStore — Benqi (Avalanche) supplied/borrowed positions, valued in USD.
 *
 * Kept separate from the LP positions store: lending is a different data shape
 * (account-level supplied/borrowed per asset, not NFT positions). The coverage
 * KPI later reads from BOTH this store and the positions store.
 *
 * USD valuation uses priceService by the underlying token's address — so sAVAX
 * is priced as sAVAX (its own contract), not AVAX, since it's yield-bearing and
 * worth more than 1:1. That keeps collateral from being undercounted.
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
    }),
    getters: {
        totalSuppliedUsd: (s) => s.benqi.reduce((sum, p) => sum + (p.suppliedUsd ?? 0), 0),
        totalBorrowedUsd: (s) => s.benqi.reduce((sum, p) => sum + (p.borrowedUsd ?? 0), 0),
        // net = supplied − borrowed (your equity in the lending protocol)
        netUsd(): number {
            return this.totalSuppliedUsd - this.totalBorrowedUsd
        },
        hasPositions: (s) => s.benqi.length > 0,
    },
    actions: {
        async refresh(wallet: string) {
            this.loading = true
            this.errors = []
            try {
                const { positions, errors } = await fetchBenqiPositions(wallet)
                this.errors.push(...errors)

                // value each position in USD (current prices, Avalanche)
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
        clear() {
            this.benqi = []
            this.errors = []
            this.lastRefresh = null
        },
    },
})