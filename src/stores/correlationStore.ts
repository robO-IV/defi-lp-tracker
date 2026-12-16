import { defineStore } from 'pinia'
import type { ChainKey } from '../config/contracts'
import {
    correlationFor, rollingCorrelationSeries,
    type CorrelationResult, type TrendPoint, type TrendWindow,
} from '../services/correlationService'

/**
 * correlationStore — a reactive cache of pair correlation scores. Correlation is async
 * (it fetches daily prices), but the UI/getters are sync, so this store resolves scores
 * in the background and exposes them reactively: ask for a pair, get the cached result
 * (or null while it loads), and the fetch populates the map → the view updates when it
 * lands. Keyed order-insensitively by token addresses + window.
 *
 * A pair is identified by its two TOKEN ADDRESSES (not the position/pool), so the same
 * underlying pair across different pools/fee-tiers shares one score, and a token shared
 * across pairs (WAVAX in several) reuses its fetched price series.
 */

function pairKey(chain: ChainKey, a: string, b: string, window: number | string): string {
    const [lo, hi] = [a.toLowerCase(), b.toLowerCase()].sort()
    return `${chain}:${lo}:${hi}:${window}`
}

export const useCorrelationStore = defineStore('correlation', {
    state: () => ({
        // resolved results by pairKey; absent = not yet requested, null-score = building/no-data
        scores: {} as Record<string, CorrelationResult>,
        inflight: {} as Record<string, boolean>,
        // resolved rolling trend series by pairKey (window-scoped)
        trends: {} as Record<string, TrendPoint[]>,
        trendInflight: {} as Record<string, boolean>,
        // true when a trend fetch THREW (price fetch failed) — distinct from a legitimately
        // empty series (resolved, no overlap / flat). Lets the crosshair say "couldn't fetch"
        // for a real failure vs "—" for genuine no-data.
        trendError: {} as Record<string, boolean>,
    }),
    getters: {
        /**
         * The cached correlation for a token pair, or null if not yet resolved. Requesting
         * a pair that isn't cached kicks off its fetch (side-effect in a getter is fine here
         * — it's idempotent and dedup-guarded) so simply reading a score lazily loads it.
         */
        scoreFor: (s) => (chain: ChainKey, addrA: string, addrB: string, window = 30): CorrelationResult | null => {
            const key = pairKey(chain, addrA, addrB, window)
            return s.scores[key] ?? null
        },

        /** The cached rolling trend for a pair+window, or null if not yet resolved. */
        trendFor: (s) => (chain: ChainKey, addrA: string, addrB: string, window: TrendWindow = 30): TrendPoint[] | null => {
            const key = pairKey(chain, addrA, addrB, window)
            return s.trends[key] ?? null
        },

        /** Resolution state of a pair+window trend, for crosshair labelling. */
        trendStateFor: (s) => (chain: ChainKey, addrA: string, addrB: string, window: TrendWindow = 30): 'pending' | 'error' | 'ready' | 'idle' => {
            const key = pairKey(chain, addrA, addrB, window)
            if (s.trendInflight[key]) return 'pending'
            if (s.trendError[key]) return 'error'
            if (s.trends[key]) return 'ready'
            return 'idle'
        },
    },
    actions: {
        /** Ensure a pair's correlation is fetched (dedup-guarded). Populates `scores` when done. */
        async ensure(chain: ChainKey, addrA: string, addrB: string, window = 30): Promise<void> {
            const key = pairKey(chain, addrA, addrB, window)
            if (this.scores[key] || this.inflight[key]) return
            this.inflight[key] = true
            try {
                const result = await correlationFor(chain, addrA, addrB, window)
                // a failed (noData) result must NOT overwrite a real score that landed while we
                // were in flight (e.g. a baked score seeded from history.json). Only write when
                // we have something real, or there's nothing real already there. (Explicit type
                // because the early-return guard above makes TS over-narrow this indexed read.)
                const cur = (this.scores as Record<string, CorrelationResult>)[key] as CorrelationResult | undefined
                const curIsReal = cur != null && !cur.noData
                if (!result.noData || !curIsReal) this.scores[key] = result
            } catch {
                const cur = (this.scores as Record<string, CorrelationResult>)[key] as CorrelationResult | undefined
                if (cur == null || cur.noData) this.scores[key] = { score: null, days: 0, building: false, noData: true, window }
            } finally {
                this.inflight[key] = false
            }
        },
        /** Ensure many pairs at once (e.g. all pairs in the portfolio). */
        ensureMany(pairs: { chain: ChainKey; a: string; b: string; window?: number }[]): void {
            for (const p of pairs) void this.ensure(p.chain, p.a, p.b, p.window ?? 30)
        },
        /**
         * Seed scores computed elsewhere (the Pi fetcher bakes them into history.json, since
         * a non-dev-server browser can't reach CoinGecko). `baked` is keyed "chain:lo:hi"
         * (lowercased, sorted addresses — NO window). We re-key to the store's pairKey.
         *
         * Overwrite rule: a REAL baked score (has a number, or is a legit "building") wins
         * over an existing FAILED live score (noData — a failed/empty CoinGecko fetch, which
         * is exactly what the dev-hosted app gets off the /cg-api proxy). But a genuine live
         * score (real number or building) is never clobbered — a later successful live fetch
         * still wins. Without this, a failed live fetch writing noData FIRST would block the
         * good baked score from ever landing (the race that left correlation at "no data").
         */
        seedScores(baked: Record<string, { score: number | null; days: number; building: boolean; noData?: boolean; window?: number }>, window = 30): void {
            for (const [k, v] of Object.entries(baked)) {
                const parts = k.split(':')
                if (parts.length < 3) continue
                const chain = parts[0] as ChainKey
                const lo = parts[1], hi = parts[2]
                const key = pairKey(chain, lo, hi, v.window ?? window)
                const existing = this.scores[key]
                // keep an existing REAL score; replace only when there's nothing, or what's there
                // is a failed (noData) fetch and the baked one is actually real.
                const bakedIsReal = !v.noData && (v.score != null || v.building)
                if (existing && !(existing.noData && bakedIsReal)) continue
                this.scores[key] = {
                    score: v.score, days: v.days, building: v.building,
                    noData: v.noData ?? false, window: v.window ?? window,
                }
            }
        },

        /** Ensure a pair's rolling trend series (dedup-guarded). Populates `trends`. */
        async ensureTrend(chain: ChainKey, addrA: string, addrB: string, window: TrendWindow = 30): Promise<void> {
            const key = pairKey(chain, addrA, addrB, window)
            if (this.trends[key] || this.trendInflight[key]) return
            this.trendInflight[key] = true
            this.trendError[key] = false
            try {
                this.trends[key] = await rollingCorrelationSeries(chain, addrA, addrB, window)
            } catch {
                this.trends[key] = []
                this.trendError[key] = true // a true fetch failure, not legitimate no-data
            } finally {
                this.trendInflight[key] = false
            }
        },
    },
})