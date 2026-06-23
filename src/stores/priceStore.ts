import { defineStore } from 'pinia'
import type { ChainKey } from '../config/contracts'
import { getCurrentPrice, getHistoricalPrice } from '../services/priceService'

/**
 * Thin reactive wrapper over priceService. The service owns the real cache
 * (memory + localStorage); the store dedupes in-flight requests per refresh.
 */
export const usePriceStore = defineStore('prices', {
  state: () => ({
    inflight: new Map<string, Promise<number | null>>(),
  }),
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
  },
})
