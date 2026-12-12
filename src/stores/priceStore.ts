import { defineStore } from 'pinia'
import type { ChainKey } from '../config/contracts'
import {
  getCurrentPrice, getHistoricalPrice, getHistoricalPriceSeries,
  type DailyPrice,
} from '../services/priceService'

function seriesKey(chain: ChainKey, token: string, days: number): string {
  return `${chain}:${token.toLowerCase()}:${days}`
}

/**
 * Thin reactive wrapper over priceService. The service owns the real cache
 * (memory + localStorage); the store dedupes in-flight requests per refresh.
 *
 * `series` adds a REACTIVE daily-close cache (sync getter + background fetch, the same
 * pattern as the correlation store) so a chart can read a token's price history
 * synchronously while the fetch populates it → the view updates when it lands. This is
 * what the expanded chart draws its pre-entry price context from.
 */
export const usePriceStore = defineStore('prices', {
  state: () => ({
    inflight: new Map<string, Promise<number | null>>(),
    // resolved daily-close series by chain:token:days
    series: {} as Record<string, DailyPrice[]>,
    seriesInflight: {} as Record<string, boolean>,
    seriesError: {} as Record<string, boolean>,
  }),
  getters: {
    /** Cached daily-close series for a token+window, or null if not yet resolved. */
    seriesFor: (s) => (chain: ChainKey, token: string, days: number): DailyPrice[] | null => {
      return s.series[seriesKey(chain, token, days)] ?? null
    },
    /** Resolution state of a series, for chart labelling (pending / error / ready / idle). */
    seriesStateFor: (s) => (chain: ChainKey, token: string, days: number): 'pending' | 'error' | 'ready' | 'idle' => {
      const key = seriesKey(chain, token, days)
      if (s.seriesInflight[key]) return 'pending'
      if (s.seriesError[key]) return 'error'
      if (s.series[key]) return 'ready'
      return 'idle'
    },
  },
  actions: {
    current(chain: ChainKey, token: string): Promise<number | null> {
      const key = `cur:${chain}:${token.toLowerCase()}`
      if (!this.inflight.has(key)) this.inflight.set(key, getCurrentPrice(chain, token))
      return this.inflight.get(key)!
    },
    historical(chain: ChainKey, token: string, ts: number, symbol?: string): Promise<number | null> {
      const key = `hist:${chain}:${token.toLowerCase()}:${Math.floor(ts / 3600)}`
      if (!this.inflight.has(key)) this.inflight.set(key, getHistoricalPrice(chain, token, ts, symbol))
      return this.inflight.get(key)!
    },
    /** Ensure a token's daily-close series is fetched (dedup-guarded). Populates `series`. */
    async ensureSeries(chain: ChainKey, token: string, days: number): Promise<void> {
      const key = seriesKey(chain, token, days)
      if (this.series[key] || this.seriesInflight[key]) return
      this.seriesInflight[key] = true
      this.seriesError[key] = false
      try {
        this.series[key] = await getHistoricalPriceSeries(chain, token, days)
      } catch {
        this.series[key] = []
        this.seriesError[key] = true
      } finally {
        this.seriesInflight[key] = false
      }
    },
  },
})