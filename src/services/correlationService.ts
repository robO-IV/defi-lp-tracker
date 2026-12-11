import { getHistoricalPriceSeries, type DailyPrice } from './priceService'
import type { ChainKey } from '../config/contracts'

/**
 * correlationService — Pearson correlation of two tokens' daily RETURNS over a window.
 * This is the number the "correlation matrix" shows: +1 = move together, 0 = unrelated
 * (high IL risk), −1 = move opposite. Computed from CoinGecko daily closes (via
 * priceService.getHistoricalPriceSeries), so it backfills immediately — no waiting to
 * accumulate history.
 *
 * Returns per PAIR OF TOKENS (by address), window-scoped. A pair with too few aligned
 * days returns a "building" result (score null) rather than a statistically meaningless
 * number. Results are cached per token-pair+window+day.
 */

export const MIN_CORR_DAYS = 10 // below this, correlation is noise → "building"

export interface CorrelationResult {
    score: number | null       // Pearson r, or null while building / on no data
    days: number               // aligned return-days actually used
    building: boolean          // true when days < MIN_CORR_DAYS (score suppressed)
    window: number             // requested window (days)
}

const cache = new Map<string, Promise<CorrelationResult>>()

/** daily log-returns from a daily price series (length n → n−1 returns). */
function logReturns(series: DailyPrice[]): Map<number, number> {
    const out = new Map<number, number>()
    for (let i = 1; i < series.length; i++) {
        const prev = series[i - 1].price
        const cur = series[i].price
        if (prev > 0 && cur > 0) out.set(series[i].ts, Math.log(cur / prev))
    }
    return out
}

/** Pearson correlation of two equal-length arrays. null if degenerate (no variance). */
function pearson(xs: number[], ys: number[]): number | null {
    const n = xs.length
    if (n < 2) return null
    let sx = 0, sy = 0
    for (let i = 0; i < n; i++) { sx += xs[i]; sy += ys[i] }
    const mx = sx / n, my = sy / n
    let cov = 0, vx = 0, vy = 0
    for (let i = 0; i < n; i++) {
        const dx = xs[i] - mx, dy = ys[i] - my
        cov += dx * dy; vx += dx * dx; vy += dy * dy
    }
    if (vx <= 0 || vy <= 0) return null // a flat series (e.g. a hard-pegged stable) has no variance
    const r = cov / Math.sqrt(vx * vy)
    // clamp tiny float overshoot
    return Math.max(-1, Math.min(1, r))
}

/**
 * Correlation of two tokens over `windowDays`. Fetches both daily series, aligns returns
 * by UTC day (only days BOTH have a return count), computes Pearson. Cached.
 */
export function correlationFor(
    chain: ChainKey,
    addrA: string,
    addrB: string,
    windowDays = 30,
): Promise<CorrelationResult> {
    // order-insensitive cache key (A/B == B/A), bucketed to the day
    const [lo, hi] = [addrA.toLowerCase(), addrB.toLowerCase()].sort()
    const dayBucket = Math.floor(Date.now() / 1000 / 86400)
    const key = `${chain}:${lo}:${hi}:${windowDays}:${dayBucket}`
    const existing = cache.get(key)
    if (existing) return existing

    const p = (async (): Promise<CorrelationResult> => {
        // fetch a little extra so we have `windowDays` of RETURNS (needs windowDays+1 prices)
        const [sa, sb] = await Promise.all([
            getHistoricalPriceSeries(chain, lo, windowDays + 2),
            getHistoricalPriceSeries(chain, hi, windowDays + 2),
        ])
        if (sa.length < 2 || sb.length < 2) {
            return { score: null, days: 0, building: true, window: windowDays }
        }
        const ra = logReturns(sa)
        const rb = logReturns(sb)
        // align on shared days
        const xs: number[] = [], ys: number[] = []
        for (const [day, va] of ra) {
            const vb = rb.get(day)
            if (vb !== undefined) { xs.push(va); ys.push(vb) }
        }
        const days = xs.length
        if (days < MIN_CORR_DAYS) {
            return { score: null, days, building: true, window: windowDays }
        }
        return { score: pearson(xs, ys), days, building: false, window: windowDays }
    })()

    cache.set(key, p)
    return p
}

/** Same-token shortcut (diagonal of a matrix is always 1). */
export function selfCorrelation(windowDays = 30): CorrelationResult {
    return { score: 1, days: windowDays, building: false, window: windowDays }
}