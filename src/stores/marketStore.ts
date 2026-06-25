import { defineStore } from 'pinia'
import axios from 'axios'

/**
 * marketStore — market-wide context indicators (not portfolio data).
 *  - BTC price via CoinGecko
 *  - Fear & Greed Index via alternative.me (free, no key)
 */
export const useMarketStore = defineStore('market', {
    state: () => ({
        btcPriceUsd: null as number | null,
        fearGreed: null as { value: number; label: string } | null,
        lastRefresh: null as Date | null,
    }),
    actions: {
        async refresh() {
            // run both independently; one failing shouldn't sink the other
            await Promise.allSettled([this.fetchBtc(), this.fetchFearGreed()])
            this.lastRefresh = new Date()
        },
        async fetchBtc() {
            try {
                const res = await axios.get('https://api.coingecko.com/api/v3/simple/price', {
                    params: { ids: 'bitcoin', vs_currencies: 'usd' },
                    timeout: 10_000,
                })
                this.btcPriceUsd = res.data?.bitcoin?.usd ?? null
            } catch {
                /* leave previous value */
            }
        },
        async fetchFearGreed() {
            try {
                const res = await axios.get('https://api.alternative.me/fng/', { timeout: 10_000 })
                const d = res.data?.data?.[0]
                if (d) this.fearGreed = { value: Number(d.value), label: d.value_classification }
            } catch {
                /* leave previous value */
            }
        },
    },
})