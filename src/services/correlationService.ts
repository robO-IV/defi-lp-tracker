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
    building: boolean          // true when days < MIN_CORR_DAYS (genuine — too few days)
    // true when the PRICE FETCH came back empty or threw — a data/routing failure, NOT a
    // maturing score. Distinguished so a "can't reach CoinGecko" problem (e.g. a page
    // served off the Vite dev proxy) is visible instead of masquerading as "building".
    noData?: boolean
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
            // price series empty → a fetch/routing failure, not a maturing score.
            return { score: null, days: 0, building: false, noData: true, window: windowDays }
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

// ── rolling correlation TREND ──────────────────────────────────────────────────────

export type TrendWindow = 14 | 30 | 'cumulative'
export interface TrendPoint { ts: number; corr: number }

const LOOKBACK_DAYS = 90 // full market history pulled for the trend

const trendCache = new Map<string, Promise<TrendPoint[]>>()

/**
 * rollingCorrelationSeries — correlation OVER TIME: at each day we compute the Pearson
 * of the trailing `window` daily returns (or ALL returns up to that day, for
 * 'cumulative' = expanding). Plotted, this shows the relationship strengthening or
 * weakening — the thing neither defibuddy nor defillama charts. Built from the full
 * ~90d price lookback so there's always a line even for a young position (the UI marks
 * where the position opened separately). Points before enough data (< MIN_CORR_DAYS of
 * trailing returns) are skipped. Cached per pair+window+day.
 */
export function rollingCorrelationSeries(
    chain: ChainKey,
    addrA: string,
    addrB: string,
    window: TrendWindow = 30,
): Promise<TrendPoint[]> {
    const [lo, hi] = [addrA.toLowerCase(), addrB.toLowerCase()].sort()
    const dayBucket = Math.floor(Date.now() / 1000 / 86400)
    const key = `${chain}:${lo}:${hi}:${window}:${dayBucket}`
    const existing = trendCache.get(key)
    if (existing) return existing

    const p = (async (): Promise<TrendPoint[]> => {
        const [sa, sb] = await Promise.all([
            getHistoricalPriceSeries(chain, lo, LOOKBACK_DAYS),
            getHistoricalPriceSeries(chain, hi, LOOKBACK_DAYS),
        ])
        if (sa.length < 2 || sb.length < 2) return []
        const ra = logReturns(sa)
        const rb = logReturns(sb)
        // aligned return points (sorted by time), with both tokens' returns. NOTE: the
        // logReturns map is keyed by the point's ts in UNIX SECONDS (not a day index), so
        // tsS[i] is already seconds — it is NOT multiplied again (that was the "Invalid
        // Date" bug: seconds × 86400 overflowed into a nonsense timestamp).
        const tsList: number[] = []
        const xa: number[] = []
        const xb: number[] = []
        for (const [ts, va] of ra) {
            const vb = rb.get(ts)
            if (vb !== undefined) { tsList.push(ts); xa.push(va); xb.push(vb) }
        }
        const idx = tsList.map((_, i) => i).sort((i, j) => tsList[i] - tsList[j])
        const tsS = idx.map((i) => tsList[i])
        const aS = idx.map((i) => xa[i])
        const bS = idx.map((i) => xb[i])

        const out: TrendPoint[] = []
        const win = window === 'cumulative' ? Infinity : window
        for (let i = 0; i < tsS.length; i++) {
            // window end = point i; start = i − win + 1 (or 0 for cumulative/expanding)
            const start = win === Infinity ? 0 : Math.max(0, i - win + 1)
            const n = i - start + 1
            if (n < MIN_CORR_DAYS) continue
            const r = pearson(aS.slice(start, i + 1), bS.slice(start, i + 1))
            if (r != null) out.push({ ts: tsS[i], corr: r }) // tsS[i] already seconds
        }
        return out
    })()

    trendCache.set(key, p)
    return p
}