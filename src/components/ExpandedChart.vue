<script setup lang="ts">
/**
 * ExpandedChart — the zoom-OUT view of a position/pair: the trade seen inside a wider
 * market window. Where the lifetime chart maps x over history indices (entry → now),
 * this maps x over CALENDAR TIME across a fixed window:
 *
 *     today − BACK_DAYS  ───────────── today ───────────── today + FWD_DAYS
 *       (pre-entry, shaded)         (now, centered)        (projection)
 *
 * The position's value/return/income lines exist only from ENTRY forward (it didn't
 * exist before) — so the pre-entry region carries CONTEXT, not the position: it's shaded
 * to mark "before this trade," and correlation is drawn across the full back-window
 * (correlation is a property of the token pair's price history, not the position's age).
 *
 * The plot is a wide SVG inside a horizontal scroll container, scrolled to center on
 * TODAY on open. The y-axis labels live in a pinned left gutter OUTSIDE the scroll, so
 * they stay put as you pan. px-per-day is fixed, so a day is the same width everywhere.
 */
import { computed, ref, watch, onMounted, nextTick } from 'vue'
import type { ChainKey } from '../config/contracts'
import { useCorrelationStore } from '../stores/correlationStore'
import type { TrendWindow } from '../services/correlationService'
import { usePriceStore } from '../stores/priceStore'
import { readEnv } from '../config/env'

export interface ExpandedPoint {
    ts: number            // UTC day start (seconds)
    valueUsd: number
    unclaimedFeesUsd: number
    unclaimedEmissionsUsd: number
    inRange: boolean
}

const props = withDefaults(defineProps<{
    series: ExpandedPoint[]
    principal: number | null
    tokens: { chain: ChainKey; a: string; b: string }
    claimTsUsd: { tsSec: number; usd: number }[]   // realized claims (for cumulative income)
    runRate: { annualUsd: number; monthlyUsd: number } | null
    showCorrelation?: boolean
    // PRICE/NET MODE — the pool's ratio price (token1 per token0) with the position's range
    // drawn as a band the price weaves in/out of. loP/hiP are the band edges in ratio price;
    // currentP is "now"; positions[] carries extra ranges for multi-position net (same pool).
    // Omitted → price mode unavailable (toggle hidden). dec0/dec1 size the ratio from USD.
    rangeBand?: {
        loP: number; hiP: number; currentP: number
        positions?: { id: string; loP: number; hiP: number }[]
    } | null
}>(), { showCorrelation: true, rangeBand: null })

// ── window geometry (calendar days) ──────────────────────────────────────────
const BACK_DAYS = 90     // full lookback behind today (matches the price/corr window)
const FWD_DAYS = 45      // projection space ahead of today
const PX_PER_DAY = 9     // fixed day width → a day is the same size everywhere
const TOP_T = 14, TOP_H = 170
const BOT_T = TOP_T + TOP_H + 30, BOT_H = 84
const H = BOT_T + BOT_H + 26
const PAD_R = 36         // right gutter for the correlation −1..1 axis (scrolls with plot)

const DAY = 86400
const todayTs = Math.floor(Date.now() / 1000 / DAY) * DAY
const t0 = todayTs - BACK_DAYS * DAY          // left edge of the window
const spanDays = BACK_DAYS + FWD_DAYS
const plotW = spanDays * PX_PER_DAY
const W = plotW + PAD_R                        // inner SVG width (scrolls)

// calendar ts → x in the wide plot
function xOf(ts: number): number {
    return ((ts - t0) / DAY) * PX_PER_DAY
}
const todayX = xOf(todayTs)

// ── padded y-range (same softened-floor approach as the lifetime chart) ──
const PAD_FRAC = 0.22, MIN_SPAN_FRAC = 0.04, MIN_SPAN_ABS = 5
function rangeFor(vals: number[], extra: number[] = []): { min: number; max: number } {
    const all = [...vals, ...extra].filter((v) => Number.isFinite(v))
    if (!all.length) return { min: 0, max: 1 }
    let lo = Math.min(...all), hi = Math.max(...all)
    const magnitude = Math.max(Math.abs(hi), Math.abs(lo), 1)
    const minSpan = Math.max(magnitude * MIN_SPAN_FRAC, MIN_SPAN_ABS)
    let span = hi - lo
    if (span < minSpan) { const mid = (hi + lo) / 2; lo = mid - minSpan / 2; hi = mid + minSpan / 2; span = minSpan }
    const pad = span * PAD_FRAC
    return { min: lo - pad, max: hi + pad }
}
function yInPanel(v: number, r: { min: number; max: number }, top: number, h: number): number {
    const span = r.max - r.min || 1
    return top + h - ((v - r.min) / span) * h
}

const fmtUsd = (n: number | null | undefined) =>
    n == null ? '—' : (n < 0 ? '-$' : '$') + Math.abs(n).toLocaleString('en-US', { maximumFractionDigits: 0 })
const fmtDay = (ts: number) => new Date(ts * 1000).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })

// cumulative income at a day = unclaimed that day + everything claimed by then (so a
// harvest doesn't read as a crash) — same convention as the lifetime chart.
function cumulativeIncomeAt(snapTs: number, unclaimedTotal: number): number {
    let claimed = 0
    for (const c of props.claimTsUsd) if (c.tsSec <= snapTs) claimed += c.usd
    return unclaimedTotal + claimed
}

// ── chart assembly (calendar-mapped) ─────────────────────────────────────────
const chart = computed(() => {
    const s = props.series
    if (!s.length) return null
    const entryTs = s[0].ts
    const lastTs = s[s.length - 1].ts
    const entryX = xOf(entryTs)

    const values = s.map((x) => x.valueUsd)
    const income = s.map((x) => cumulativeIncomeAt(x.ts, x.unclaimedFeesUsd + (x.unclaimedEmissionsUsd ?? 0)))
    const totalRet = s.map((x, i) => x.valueUsd + income[i])
    const feeAccrual = s.map((x, i) => i === 0 ? Math.max(0, x.unclaimedFeesUsd) : Math.max(0, x.unclaimedFeesUsd - s[i - 1].unclaimedFeesUsd))
    const emAccrual = s.map((x, i) => i === 0 ? Math.max(0, x.unclaimedEmissionsUsd ?? 0) : Math.max(0, (x.unclaimedEmissionsUsd ?? 0) - (s[i - 1].unclaimedEmissionsUsd ?? 0)))

    const principal = props.principal

    // ── forward projection (today → today+FWD) at the income run-rate ──
    // Compute the projected endpoints FIRST, then fold them into both panel ranges, so a
    // rising projection ray never clips off the top. Value is held flat (we don't model
    // price); total-return rises by the projected income only — an income forecast, not a
    // price forecast.
    const rr = props.runRate
    const lastIncome = income[income.length - 1]
    const lastReturn = totalRet[totalRet.length - 1]
    const lastVal = values[values.length - 1]
    const projEndTs = todayTs + FWD_DAYS * DAY
    let projEndIncome = lastIncome, projEndReturn = lastReturn
    const hasRR = !!(rr && rr.annualUsd > 0)
    if (hasRR) {
        const projDaysFromLast = Math.max(0, (projEndTs - lastTs) / DAY)
        projEndIncome = lastIncome + (rr!.annualUsd / 365) * projDaysFromLast
        projEndReturn = lastVal + projEndIncome
    }

    const topExtra = principal != null ? [principal] : []
    if (hasRR) topExtra.push(projEndReturn)
    const topR = rangeFor([...values, ...totalRet], topExtra)
    const incR = rangeFor(hasRR ? [...income, projEndIncome] : income)

    let projLine = '', projValLine = ''
    if (hasRR) {
        projValLine = `${xOf(lastTs).toFixed(1)},${yInPanel(lastReturn, topR, TOP_T, TOP_H).toFixed(1)} ${xOf(projEndTs).toFixed(1)},${yInPanel(projEndReturn, topR, TOP_T, TOP_H).toFixed(1)}`
        projLine = `${xOf(lastTs).toFixed(1)},${yInPanel(lastIncome, incR, BOT_T, BOT_H).toFixed(1)} ${xOf(projEndTs).toFixed(1)},${yInPanel(projEndIncome, incR, BOT_T, BOT_H).toFixed(1)}`
    }

    // per-day accrual bars (robust peak so one spike doesn't flatten the rest)
    const dayTotals = feeAccrual.map((f, i) => f + emAccrual[i])
    const sorted = [...dayTotals].filter((v) => v > 0).sort((a, b) => a - b)
    let barPeak = 0
    if (sorted.length) {
        const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))]
        const second = sorted.length >= 2 ? sorted[sorted.length - 2] : sorted[sorted.length - 1]
        barPeak = Math.max(p95, second, sorted[0])
    }
    const BOT_BOTTOM = BOT_T + BOT_H
    const barW = Math.max(2, Math.min(PX_PER_DAY * 0.7, 10))
    const barH = (usd: number) => (barPeak > 0 ? Math.min(BOT_H, (usd / barPeak) * BOT_H) : 0)
    const incomeBars = s.map((x, i) => {
        const feeH = barH(feeAccrual[i]), emH = barH(emAccrual[i])
        const totalH = Math.min(BOT_H, feeH + emH)
        const fH = Math.min(feeH, totalH), eH = totalH - fH
        const cx = xOf(x.ts)
        return { x: cx - barW / 2, w: barW, feeY: BOT_BOTTOM - fH, feeH: fH, emY: BOT_BOTTOM - fH - eH, emH: eH }
    })

    const toLine = (arr: number[], r: { min: number; max: number }, top: number, h: number) =>
        s.map((x, i) => `${xOf(x.ts).toFixed(1)},${yInPanel(arr[i], r, top, h).toFixed(1)}`).join(' ')

    return {
        entryTs, entryX, lastTs,
        dayTotals, cumIncome: income, tsArr: s.map((x) => x.ts),
        valueLine: toLine(values, topR, TOP_T, TOP_H),
        returnLine: toLine(totalRet, topR, TOP_T, TOP_H),
        incomeLine: toLine(income, incR, BOT_T, BOT_H),
        projValLine, projLine,
        hasProjVal: projValLine !== '', hasProj: projLine !== '',
        incomeBars,
        breakevenY: principal != null ? yInPanel(principal, topR, TOP_T, TOP_H) : null,
        breakevenLabel: principal != null ? fmtUsd(principal) : '',
        topMaxLabel: fmtUsd(topR.max), topMinLabel: fmtUsd(topR.min),
        botMaxLabel: fmtUsd(incR.max), botMinLabel: fmtUsd(Math.max(0, incR.min)),
        topMaxY: TOP_T + 3, topMinY: TOP_T + TOP_H,
        botTop: BOT_T, botBottom: BOT_T + BOT_H,
        topR, incR,
        dots: s.map((x) => ({
            x: xOf(x.ts), y: yInPanel(x.valueUsd, topR, TOP_T, TOP_H), inRange: x.inRange,
        })),
        hoverPts: s.map((x, i) => ({
            x: xOf(x.ts), ts: x.ts, dateLabel: fmtDay(x.ts),
            valueY: yInPanel(values[i], topR, TOP_T, TOP_H),
            returnY: yInPanel(totalRet[i], topR, TOP_T, TOP_H),
            incomeY: yInPanel(income[i], incR, BOT_T, BOT_H),
            valueLabel: fmtUsd(values[i]), returnLabel: fmtUsd(totalRet[i]), incomeLabel: fmtUsd(income[i]),
            earnedLabel: earnedDayLabel(feeAccrual[i], emAccrual[i]),
        })),
    }
})

function earnedDayLabel(fee: number, em: number): string {
    const f = fee > 0, e = em > 0
    if (f && e) return `${fmtUsd(fee)} fee · ${fmtUsd(em)} rwd`
    if (f) return `${fmtUsd(fee)} fee`
    if (e) return `${fmtUsd(em)} rwd`
    return '—'
}

// x-axis week ticks across the window (every 7 days), labeled
const axisTicks = computed(() => {
    const ticks: { x: number; label: string; today: boolean }[] = []
    for (let d = 0; d <= spanDays; d += 7) {
        const ts = t0 + d * DAY
        ticks.push({ x: xOf(ts), label: fmtDay(ts), today: false })
    }
    return ticks
})

// ── correlation overlay across the FULL back-window ──────────────────────────
const correlation = useCorrelationStore()
const corrOn = ref(true)
const corrWindow = ref<TrendWindow>(30)
watch([corrOn, corrWindow], ([on, win]) => {
    if (on) correlation.ensureTrend(props.tokens.chain, props.tokens.a, props.tokens.b, win)
}, { immediate: true })
const corrSeries = computed(() =>
    correlation.trendFor(props.tokens.chain, props.tokens.a, props.tokens.b, corrWindow.value))
const corrRange = computed(() => {
    const cs = corrSeries.value
    if (!cs || !cs.length) return { min: -1, max: 1 }
    let lo = Math.min(...cs.map((pt) => pt.corr)), hi = Math.max(...cs.map((pt) => pt.corr))
    if (hi - lo < 0.04) { lo -= 0.05; hi += 0.05 }
    const pad = (hi - lo) * 0.1
    return { min: Math.max(-1, lo - pad), max: Math.min(1, hi + pad) }
})
function corrY(v: number): number {
    const r = corrRange.value
    return TOP_T + TOP_H - (r.max > r.min ? ((v - r.min) / (r.max - r.min)) * TOP_H : TOP_H / 2)
}
// correlation is drawn across the full window by its OWN timestamps (not clipped to the
// position) — this is the pre-entry context that the lifetime chart can't show.
const corrLine = computed(() => {
    const cs = corrSeries.value
    if (!cs || !cs.length) return ''
    const pts: string[] = []
    for (const pt of cs) {
        if (pt.ts < t0 || pt.ts > todayTs) continue // within the back-window (not the future)
        pts.push(`${xOf(pt.ts).toFixed(1)},${corrY(pt.corr).toFixed(1)}`)
    }
    return pts.join(' ')
})
const corrAxis = computed(() => {
    const r = corrRange.value, mid = (r.min + r.max) / 2
    const fmt = (v: number) => (v >= 0 ? '+' : '') + v.toFixed(2)
    return [
        { y: corrY(r.max), label: fmt(r.max) },
        { y: corrY(mid), label: fmt(mid) },
        { y: corrY(r.min), label: fmt(r.min) },
    ]
})
const corrWindowLabel = (w: TrendWindow) => (w === 'cumulative' ? 'Cumul' : `${w}d`)
const corrToggleLabel = computed(() => (corrOn.value ? '✓ Correlation overlay' : 'Correlation overlay'))

// ── PRICE / NET MODE: pool ratio price (token1 per token0) + range band ───────
// Reuses the price series the correlation path already fetches. The ratio is derived,
// not a new source. Orientation is pinned: tickToPrice gives token1-per-token0, so the
// USD ratio is price0 / price1 (one token0 buys this many token1). We sanity-check
// ratio_today ≈ currentP (the band's current price from the same tickToPrice path).
const priceStore = usePriceStore()
const priceMode = ref(false)
const priceAvailable = computed(() => props.rangeBand != null)
// fetch both tokens' daily series over the back-window when price mode turns on
watch([priceMode, () => props.tokens], ([on, tk]) => {
    if (on && tk) {
        void priceStore.ensureSeries(tk.chain, tk.a, BACK_DAYS)
        void priceStore.ensureSeries(tk.chain, tk.b, BACK_DAYS)
    }
}, { immediate: true })

// aligned ratio stream: for each day present in BOTH series, ratio = price0 / price1.
const ratioSeries = computed<{ ts: number; ratio: number }[]>(() => {
    const tk = props.tokens
    const s0 = priceStore.seriesFor(tk.chain, tk.a, BACK_DAYS)
    const s1 = priceStore.seriesFor(tk.chain, tk.b, BACK_DAYS)
    if (!s0 || !s1 || !s0.length || !s1.length) return []
    const m1 = new Map<number, number>()
    for (const p of s1) m1.set(Math.floor(p.ts / DAY) * DAY, p.price)
    const out: { ts: number; ratio: number }[] = []
    for (const p of s0) {
        const dayTs = Math.floor(p.ts / DAY) * DAY
        const q = m1.get(dayTs)
        if (q == null || q === 0 || p.price === 0) continue
        out.push({ ts: dayTs, ratio: p.price / q }) // token1 per token0
    }
    out.sort((a, b) => a.ts - b.ts)
    return out
})
const priceState = computed<'idle' | 'pending' | 'ready' | 'empty'>(() => {
    const tk = props.tokens
    const s0 = priceStore.seriesStateFor(tk.chain, tk.a, BACK_DAYS)
    const s1 = priceStore.seriesStateFor(tk.chain, tk.b, BACK_DAYS)
    if (s0 === 'pending' || s1 === 'pending') return 'pending'
    if (ratioSeries.value.length) return 'ready'
    if (s0 === 'ready' && s1 === 'ready') return 'empty'
    return 'idle'
})

// ratio y-range spans the price series AND the band edges, so the band is always visible.
const RATIO_PAD = 0.1
const ratioRange = computed(() => {
    const rs = ratioSeries.value
    const band = props.rangeBand
    const vals: number[] = rs.map((p) => p.ratio)
    if (band) { vals.push(band.loP, band.hiP, band.currentP) }
    if (!vals.length) return { min: 0, max: 1 }
    let lo = Math.min(...vals), hi = Math.max(...vals)
    if (hi - lo < 1e-12) { const m = (hi + lo) / 2 || 1; lo = m * 0.98; hi = m * 1.02 }
    const pad = (hi - lo) * RATIO_PAD
    return { min: lo - pad, max: hi + pad }
})
function ratioY(v: number): number {
    const r = ratioRange.value
    return yInPanel(v, r, TOP_T, TOP_H)
}
// orientation sanity pin (dev only): the ratio today should match the band's current price.
if (readEnv('MODE') === 'development') {
    watch([ratioSeries, () => props.rangeBand], ([rs, band]) => {
        if (!rs.length || !band) return
        const today = rs[rs.length - 1].ratio
        const ratio = today / band.currentP
        if (ratio > 1.5 || ratio < 0.667) {
            // off by >50% or reciprocal-ish → orientation or decimals are wrong
            console.warn('[ExpandedChart] ratio/band orientation mismatch:',
                { ratioToday: today, bandCurrentP: band.currentP, factor: ratio })
        }
    }, { immediate: true })
}

const priceLine = computed(() => {
    const rs = ratioSeries.value
    if (!rs.length) return ''
    return rs
        .filter((p) => p.ts >= t0 && p.ts <= todayTs)
        .map((p) => `${xOf(p.ts).toFixed(1)},${ratioY(p.ratio).toFixed(1)}`)
        .join(' ')
})
// band rect(s): each range is a horizontal strip from loP..hiP across the full plot width.
const bands = computed(() => {
    const band = props.rangeBand
    if (!band) return []
    const ranges = band.positions && band.positions.length
        ? band.positions.map((p) => ({ id: p.id, loP: Math.min(p.loP, p.hiP), hiP: Math.max(p.loP, p.hiP) }))
        : [{ id: 'self', loP: Math.min(band.loP, band.hiP), hiP: Math.max(band.loP, band.hiP) }]
    return ranges.map((r) => {
        const yTop = ratioY(r.hiP), yBot = ratioY(r.loP)
        return { id: r.id, y: Math.min(yTop, yBot), h: Math.abs(yBot - yTop), yTop, yBot }
    })
})
// current price marker + in/out state (against the primary/self band).
const priceNow = computed(() => {
    const band = props.rangeBand
    if (!band) return null
    const lo = Math.min(band.loP, band.hiP), hi = Math.max(band.loP, band.hiP)
    const inRange = band.currentP >= lo && band.currentP <= hi
    return { y: ratioY(band.currentP), inRange, value: band.currentP }
})
// right-edge vertical NET gauge: a compact min→max mouth per range with the current marker.
const NET_W = 16 // px width of the net gauge, drawn in the right gutter
const netGauge = computed(() => {
    const band = props.rangeBand
    if (!band) return null
    const gx = W - PAD_R + 2
    const mouths = bands.value.map((b) => ({ id: b.id, yTop: b.yTop, yBot: b.yBot, h: b.h }))
    const now = priceNow.value
    return { gx, w: NET_W, mouths, nowY: now?.y ?? null, inRange: now?.inRange ?? false }
})

// GHOST P&L scale: in price mode the value/return lines stay as faint context on their
// OWN hidden scale (they don't share units with ratio price). Reuse chart.topR so the
// ghost matches the normal-mode placement exactly — just faded.
const fmtRatio = (v: number) => {
    if (!Number.isFinite(v)) return '—'
    const abs = Math.abs(v)
    const dp = abs >= 100 ? 2 : abs >= 1 ? 4 : abs >= 0.01 ? 6 : 8
    return v.toFixed(dp)
}
const ratioAxis = computed(() => {
    const r = ratioRange.value, mid = (r.min + r.max) / 2
    return [
        { y: ratioY(r.max), label: fmtRatio(r.max) },
        { y: ratioY(mid), label: fmtRatio(mid) },
        { y: ratioY(r.min), label: fmtRatio(r.min) },
    ]
})
const priceToggleLabel = computed(() => (priceMode.value ? '✓ Price / net' : 'Price / net'))
// ratio at the hovered day + whether price was inside the band that day (crosshair).
const priceHover = computed<{ label: string; inBand: boolean | null } | null>(() => {
    if (!priceMode.value) return null
    const h = hovered.value
    const rs = ratioSeries.value
    if (!h || !rs.length) return null
    let best = rs[0], bestD = Math.abs(rs[0].ts - h.ts)
    for (const pt of rs) { const d = Math.abs(pt.ts - h.ts); if (d < bestD) { bestD = d; best = pt } }
    if (bestD > DAY * 1.5) return { label: '—', inBand: null }
    const band = props.rangeBand
    let inBand: boolean | null = null
    if (band) {
        const lo = Math.min(band.loP, band.hiP), hi = Math.max(band.loP, band.hiP)
        inBand = best.ratio >= lo && best.ratio <= hi
    }
    return { label: fmtRatio(best.ratio), inBand }
})

// ── crosshair hover (maps mouse x in viewBox units to nearest real-history day) ──
const hoverIdx = ref<number | null>(null)
const hovered = computed(() => {
    const c = chart.value
    if (!c || hoverIdx.value == null) return null
    return c.hoverPts[hoverIdx.value] ?? null
})
// current income rate — one static figure (window matures with age); crosshair shows
// the day's earnings; cumulative keeps its line + on-line hover.
const historyDays = computed(() => {
    const c = chart.value
    if (!c || c.tsArr.length < 2) return 0
    return (c.tsArr[c.tsArr.length - 1] - c.tsArr[0]) / 86400
})
const currentIncomeRate = computed<{ windowLabel: string; rateLabel: string } | null>(() => {
    const c = chart.value
    if (!c) return null
    const totals = c.dayTotals, n = totals.length
    if (n === 0) return null
    const dd = historyDays.value
    const w = dd >= 30 ? 30 : dd >= 14 ? 14 : dd >= 7 ? 7 : 0
    const start = w === 0 ? 0 : Math.max(0, n - w)
    let sum = 0, days = 0
    for (let i = start; i < n; i++) { sum += totals[i]; days++ }
    if (days === 0) return null
    const perDay = sum / days
    return { windowLabel: w === 0 ? 'since active' : `${w}d avg`, rateLabel: `${fmtUsd(perDay)}/d · ${fmtUsd(perDay * 30)}/mo` }
})
const cumIncomeHover = computed(() => {
    const c = chart.value
    if (!c || hoverIdx.value == null) return null
    return fmtUsd(c.cumIncome[hoverIdx.value] ?? 0)
})
const corrHover = computed<{ label: string; cls: string } | null>(() => {
    if (!(props.showCorrelation && corrOn.value)) return null
    const h = hovered.value
    if (!h) return null
    const tk = props.tokens
    const st = correlation.trendStateFor(tk.chain, tk.a, tk.b, corrWindow.value)
    if (st === 'pending') return { label: 'pending', cls: 'ex-tip-corr-muted' }
    if (st === 'error') return { label: "couldn't fetch", cls: 'ex-tip-corr-muted' }
    const cs = corrSeries.value
    if (!cs || !cs.length) return { label: '—', cls: 'ex-tip-corr-muted' }
    if (h.ts < cs[0].ts) return { label: 'building', cls: 'ex-tip-corr-muted' }
    let best = cs[0], bestD = Math.abs(cs[0].ts - h.ts)
    for (const pt of cs) { const d = Math.abs(pt.ts - h.ts); if (d < bestD) { bestD = d; best = pt } }
    if (best.corr == null || Number.isNaN(best.corr)) return { label: '—', cls: 'ex-tip-corr-muted' }
    const v = best.corr
    return { label: (v >= 0 ? '+' : '') + v.toFixed(2), cls: 'ex-tip-corr-val' }
})
const TIP_W = 150
const tipX = computed(() => {
    const h = hovered.value
    if (!h) return 0
    return h.x + 10 + TIP_W > W ? h.x - 10 - TIP_W : h.x + 10
})
function onChartMove(e: MouseEvent) {
    const c = chart.value
    if (!c) return
    const svg = e.currentTarget as SVGSVGElement
    const rect = svg.getBoundingClientRect()
    if (rect.width === 0) return
    const mx = ((e.clientX - rect.left) / rect.width) * W
    let best = -1, bestD = Infinity
    for (let i = 0; i < c.hoverPts.length; i++) {
        const d = Math.abs(c.hoverPts[i].x - mx)
        if (d < bestD) { bestD = d; best = i }
    }
    // only latch when the pointer is reasonably near a real day (post-entry region)
    hoverIdx.value = bestD <= PX_PER_DAY * 1.5 ? best : null
}
function onChartLeave() { hoverIdx.value = null }

// ── scroll: center on today on open ──────────────────────────────────────────
const scroller = ref<HTMLElement | null>(null)
function centerOnToday() {
    const el = scroller.value
    if (!el) return
    // put today ~center of the visible viewport
    el.scrollLeft = Math.max(0, todayX - el.clientWidth / 2)
}
onMounted(() => { nextTick(centerOnToday) })
</script>

<template>
    <div class="ex-wrap">
        <!-- pinned y-axis gutter (stays put while the plot scrolls) -->
        <svg class="ex-gutter" :viewBox="`0 0 48 ${H}`" :height="H" width="48" aria-hidden="true">
            <template v-if="chart">
                <text x="44" :y="chart.topMaxY + 3" text-anchor="end" class="ex-axis-y">{{ chart.topMaxLabel }}</text>
                <text x="44" :y="chart.topMinY" text-anchor="end" class="ex-axis-y">{{ chart.topMinLabel }}</text>
                <text x="44" :y="chart.botTop + 3" text-anchor="end" class="ex-axis-y">{{ chart.botMaxLabel }}</text>
                <text x="44" :y="chart.botBottom" text-anchor="end" class="ex-axis-y">{{ chart.botMinLabel }}</text>
            </template>
        </svg>

        <div ref="scroller" class="ex-scroll">
            <svg v-if="chart" :viewBox="`0 0 ${W} ${H}`" :width="W" :height="H" class="ex-svg" role="img"
                aria-label="Expanded position history across the market window" @mousemove="onChartMove"
                @mouseleave="onChartLeave">

                <!-- pre-entry region shading (today−90 → entry): context before this trade -->
                <rect x="0" :y="TOP_T" :width="Math.max(0, chart.entryX)" :height="TOP_H" class="ex-preentry" />
                <!-- projection region shading (today → today+45) -->
                <rect :x="todayX" :y="TOP_T" :width="Math.max(0, W - PAD_R - todayX)" :height="TOP_H"
                    class="ex-proj-region" />

                <!-- top panel frame -->
                <line x1="0" :y1="chart.topMaxY" :x2="W - PAD_R" :y2="chart.topMaxY" class="ex-grid" />
                <line x1="0" :y1="chart.topMinY" :x2="W - PAD_R" :y2="chart.topMinY" class="ex-grid" />

                <!-- week ticks -->
                <template v-for="(t, i) in axisTicks" :key="i">
                    <line :x1="t.x" :y1="chart.topMaxY" :x2="t.x" :y2="chart.botBottom" class="ex-tick" />
                    <text :x="t.x" :y="H - 7" text-anchor="middle" class="ex-axis-x">{{ t.label }}</text>
                </template>

                <!-- entry marker + today marker -->
                <line :x1="chart.entryX" :y1="TOP_T" :x2="chart.entryX" :y2="chart.botBottom" class="ex-entry-line" />
                <text :x="chart.entryX + 4" :y="TOP_T + 10" text-anchor="start" class="ex-entry-label">entry</text>
                <line :x1="todayX" :y1="TOP_T" :x2="todayX" :y2="chart.botBottom" class="ex-today-line" />
                <text :x="todayX + 4" :y="TOP_T + 10" text-anchor="start" class="ex-today-label">today</text>

                <!-- breakeven -->
                <template v-if="chart.breakevenY != null">
                    <line x1="0" :y1="chart.breakevenY" :x2="W - PAD_R" :y2="chart.breakevenY" class="ex-breakeven" />
                    <text :x="4" :y="chart.breakevenY - 4" text-anchor="start" class="ex-breakeven-label">breakeven {{
                        chart.breakevenLabel }}</text>
                </template>

                <!-- correlation overlay (hidden in price mode — the right axis is the ratio axis) -->
                <template v-if="!priceMode && showCorrelation && corrOn && corrLine">
                    <line :x1="W - PAD_R" :y1="chart.topMaxY" :x2="W - PAD_R" :y2="chart.topMinY"
                        class="ex-corr-axis" />
                    <text v-for="(a, ai) in corrAxis" :key="ai" :x="W - PAD_R + 4" :y="a.y + 3" text-anchor="start"
                        class="ex-corr-axislabel">{{ a.label }}</text>
                    <polyline :points="corrLine" class="ex-line-corr" />
                </template>

                <!-- PRICE / NET MODE: range band(s), ratio price line, ratio axis, right net gauge -->
                <template v-if="priceMode && priceState === 'ready'">
                    <!-- horizontal range band(s) across the full plot width -->
                    <rect v-for="b in bands" :key="b.id" x="0" :y="b.y" :width="W - PAD_R" :height="b.h"
                        class="ex-band" />
                    <line v-for="b in bands" :key="b.id + '-hi'" x1="0" :y1="b.yTop" :x2="W - PAD_R" :y2="b.yTop"
                        class="ex-band-edge" />
                    <line v-for="b in bands" :key="b.id + '-lo'" x1="0" :y1="b.yBot" :x2="W - PAD_R" :y2="b.yBot"
                        class="ex-band-edge" />
                    <!-- the ratio price line (token1 per token0) across the back-window -->
                    <polyline :points="priceLine" class="ex-line-price" />
                    <!-- current-price marker -->
                    <line v-if="priceNow" x1="0" :y1="priceNow.y" :x2="W - PAD_R" :y2="priceNow.y"
                        :class="priceNow.inRange ? 'ex-price-now in' : 'ex-price-now out'" />
                    <!-- ratio right axis -->
                    <line :x1="W - PAD_R" :y1="chart.topMaxY" :x2="W - PAD_R" :y2="chart.topMinY"
                        class="ex-corr-axis" />
                    <text v-for="(a, ai) in ratioAxis" :key="'rx' + ai" :x="W - PAD_R + 4" :y="a.y + 3"
                        text-anchor="start" class="ex-ratio-axislabel">{{ a.label }}</text>
                    <!-- right-edge vertical NET gauge: min→max mouth(s) + current marker -->
                    <g v-if="netGauge" class="ex-net">
                        <rect v-for="m in netGauge.mouths" :key="'net' + m.id" :x="netGauge.gx" :y="m.yTop"
                            :width="netGauge.w" :height="m.h" class="ex-net-mouth" />
                        <line v-if="netGauge.nowY != null" :x1="netGauge.gx - 2" :y1="netGauge.nowY"
                            :x2="netGauge.gx + netGauge.w + 2" :y2="netGauge.nowY"
                            :class="netGauge.inRange ? 'ex-net-now in' : 'ex-net-now out'" />
                    </g>
                </template>
                <!-- price-mode loading / empty note -->
                <text v-else-if="priceMode" x="8" :y="TOP_T + TOP_H / 2" class="ex-price-note">
                    {{ priceState === 'pending' ? 'loading price…' : 'no price data' }}
                </text>

                <!-- position lines (post-entry only; they start at entry). Ghosted in price mode. -->
                <g :class="{ 'ex-ghost': priceMode }">
                    <polyline v-if="chart.hasProjVal" :points="chart.projValLine" class="ex-line-proj-val" />
                    <polyline :points="chart.valueLine" class="ex-line-value" />
                    <polyline :points="chart.returnLine" class="ex-line-return" />
                    <circle v-for="(d, i) in chart.dots" :key="i" :cx="d.x" :cy="d.y" r="2.4"
                        :class="d.inRange ? 'ex-dot-in' : 'ex-dot-out'" />
                </g>

                <!-- bottom panel: income bars + cumulative line + projection -->
                <text x="0" :y="chart.botTop - 8" text-anchor="start" class="ex-panel-label">Income earned (fees +
                    emissions)</text>
                <line x1="0" :y1="chart.botTop" :x2="W - PAD_R" :y2="chart.botTop" class="ex-grid" />
                <line x1="0" :y1="chart.botBottom" :x2="W - PAD_R" :y2="chart.botBottom" class="ex-grid" />
                <g class="ex-bars">
                    <template v-for="(b, i) in chart.incomeBars" :key="i">
                        <rect v-if="b.feeH > 0" :x="b.x" :y="b.feeY" :width="b.w" :height="b.feeH" class="ex-bar-fee" />
                        <rect v-if="b.emH > 0" :x="b.x" :y="b.emY" :width="b.w" :height="b.emH" class="ex-bar-em" />
                    </template>
                </g>
                <polyline v-if="chart.hasProj" :points="chart.projLine" class="ex-line-proj" />
                <polyline :points="chart.incomeLine" class="ex-line-fee" />

                <!-- crosshair -->
                <g v-if="hovered" class="ex-cross" aria-hidden="true">
                    <line :x1="hovered.x" :y1="chart.topMaxY" :x2="hovered.x" :y2="chart.botBottom"
                        class="ex-cross-guide" />
                    <circle :cx="hovered.x" :cy="hovered.returnY" r="3.2" class="ex-cross-dot ex-dot-return" />
                    <circle :cx="hovered.x" :cy="hovered.valueY" r="3.2" class="ex-cross-dot ex-dot-value" />
                    <circle :cx="hovered.x" :cy="hovered.incomeY" r="3.2" class="ex-cross-dot ex-dot-income" />
                    <text v-if="cumIncomeHover" :x="hovered.x" :y="hovered.incomeY - 6"
                        :text-anchor="hovered.x > (W - PAD_R - 60) ? 'end' : 'start'" class="ex-cum-label">{{
                        cumIncomeHover
                        }}</text>
                    <foreignObject :x="tipX" :y="TOP_T" :width="TIP_W" height="128" style="overflow: visible">
                        <div xmlns="http://www.w3.org/1999/xhtml" class="ex-tip">
                            <div class="ex-tip-date">{{ hovered.dateLabel }}</div>
                            <div class="ex-tip-row"><span class="ex-tip-k ex-tip-k-return">Return</span><span
                                    class="ex-tip-v">{{ hovered.returnLabel }}</span></div>
                            <div class="ex-tip-row"><span class="ex-tip-k ex-tip-k-value">Value</span><span
                                    class="ex-tip-v">{{
                                    hovered.valueLabel }}</span></div>
                            <div class="ex-tip-row"><span class="ex-tip-k ex-tip-k-earned">Earned</span><span
                                    class="ex-tip-v ex-tip-earned-v">{{ hovered.earnedLabel }}</span></div>
                            <div v-if="corrHover" class="ex-tip-row"><span
                                    class="ex-tip-k ex-tip-k-corr">Corr</span><span class="ex-tip-v"
                                    :class="corrHover.cls">{{ corrHover.label }}</span></div>
                            <div v-if="priceHover" class="ex-tip-row"><span
                                    class="ex-tip-k ex-tip-k-price">Price</span><span class="ex-tip-v"
                                    :class="priceHover.inBand === false ? 'ex-tip-price-out' : 'ex-tip-price-in'">{{
                                    priceHover.label }}<em v-if="priceHover.inBand != null"> · {{ priceHover.inBand ?
                                        'in' :
                                        'out' }}</em></span></div>
                        </div>
                    </foreignObject>
                </g>
            </svg>
        </div>

        <!-- correlation controls (outside the scroll, pinned under the chart) -->
        <div class="ex-corr-ctrl">
            <button v-if="priceAvailable" class="ex-corr-toggle ex-price-toggle" :class="{ on: priceMode }"
                @click="priceMode = !priceMode">{{ priceToggleLabel }}</button>
            <button class="ex-corr-toggle" :class="{ on: corrOn && !priceMode }" :disabled="priceMode"
                @click="corrOn = !corrOn">{{ corrToggleLabel }}</button>
            <div v-if="corrOn && !priceMode" class="ex-corr-wins">
                <button v-for="w in ([14, 30] as const)" :key="String(w)" class="ex-corr-win"
                    :class="{ on: corrWindow === w }" @click="corrWindow = w">{{ corrWindowLabel(w) }}</button>
            </div>
            <span v-if="currentIncomeRate" class="ex-inc-read">Income rate <em>({{ currentIncomeRate.windowLabel
                    }})</em> {{
                        currentIncomeRate.rateLabel }}</span>
            <span class="ex-hint">scroll ← → · today centered · {{ BACK_DAYS }}d back / {{ FWD_DAYS }}d forward</span>
        </div>
    </div>
</template>

<style scoped>
.ex-wrap {
    position: relative;
}

.ex-gutter {
    position: absolute;
    left: 0;
    top: 0;
    z-index: 2;
    pointer-events: none;
    background: var(--panel);
}

.ex-scroll {
    overflow-x: auto;
    overflow-y: hidden;
    margin-left: 48px;
}

.ex-svg {
    display: block;
}

.ex-preentry {
    fill: var(--muted);
    opacity: 0.05;
}

.ex-proj-region {
    fill: var(--muted);
    opacity: 0.025;
}

.ex-grid {
    stroke: var(--line);
    stroke-width: 1;
    opacity: 0.5;
}

.ex-tick {
    stroke: var(--line);
    stroke-width: 1;
    opacity: 0.18;
}

.ex-axis-y {
    font-size: 9px;
    fill: var(--muted);
}

.ex-axis-x {
    font-size: 8.5px;
    fill: var(--muted);
    opacity: 0.8;
}

.ex-panel-label {
    font-size: 10px;
    fill: var(--muted);
}

.ex-entry-line {
    stroke: var(--gold);
    stroke-width: 1;
    opacity: 0.5;
    stroke-dasharray: 2 2;
}

.ex-entry-label {
    font-size: 8.5px;
    fill: var(--gold);
    opacity: 0.9;
}

.ex-today-line {
    stroke: var(--text);
    stroke-width: 1;
    opacity: 0.3;
}

.ex-today-label {
    font-size: 8.5px;
    fill: var(--muted);
}

.ex-breakeven {
    stroke: var(--muted);
    stroke-width: 1;
    stroke-dasharray: 3 3;
    opacity: 0.5;
}

.ex-breakeven-label {
    font-size: 8.5px;
    fill: var(--muted);
}

.ex-line-value {
    fill: none;
    stroke: var(--muted);
    stroke-width: 1.4;
    opacity: 0.8;
}

.ex-line-return {
    fill: none;
    stroke: var(--gold);
    stroke-width: 2;
}

.ex-line-proj-val {
    fill: none;
    stroke: var(--gold);
    stroke-width: 1.4;
    stroke-dasharray: 2 3;
    opacity: 0.6;
}

.ex-line-fee {
    fill: none;
    stroke: var(--green);
    stroke-width: 1.6;
}

.ex-line-proj {
    fill: none;
    stroke: var(--green);
    stroke-width: 1.4;
    stroke-dasharray: 2 3;
    opacity: 0.6;
}

.ex-bar-fee {
    fill: var(--green);
    opacity: 0.32;
}

.ex-bar-em {
    fill: #D9A441;
    opacity: 0.34;
}

.ex-line-corr {
    fill: none;
    stroke: #85B7EB;
    stroke-width: 1.6;
}

.ex-corr-axis {
    stroke: #85B7EB;
    stroke-width: 1;
    opacity: 0.35;
}

.ex-corr-axislabel {
    font-size: 8px;
    fill: #85B7EB;
    opacity: 0.9;
}

.ex-dot-in {
    fill: var(--green);
}

.ex-dot-out {
    fill: var(--muted);
    opacity: 0.6;
}

.ex-cross-guide {
    stroke: var(--text);
    stroke-width: 1;
    opacity: 0.25;
    stroke-dasharray: 2 2;
}

.ex-cross-dot {
    stroke: var(--panel);
    stroke-width: 1;
}

.ex-dot-return {
    fill: var(--gold);
}

.ex-dot-value {
    fill: var(--muted);
}

.ex-dot-income {
    fill: var(--green);
}

.ex-tip {
    background: var(--panel-2);
    border: 1px solid var(--line);
    border-radius: 7px;
    padding: 6px 8px;
    min-width: 128px;
    box-shadow: 0 4px 14px rgba(0, 0, 0, 0.3);
}

.ex-tip-date {
    color: var(--muted);
    font-size: 10.5px;
    margin-bottom: 4px;
}

.ex-tip-row {
    display: flex;
    justify-content: space-between;
    gap: 10px;
}

.ex-tip-k {
    font-size: 10.5px;
}

.ex-tip-k-return {
    color: var(--gold);
}

.ex-tip-k-value {
    color: var(--muted);
}

.ex-tip-k-income {
    color: var(--green);
}

.ex-tip-k-earned {
    color: #D9A441;
}

.ex-tip-k-corr {
    color: #85B7EB;
}

.ex-tip-v {
    color: var(--text);
    font-variant-numeric: tabular-nums;
    font-weight: 600;
    font-size: 10.5px;
}

.ex-tip-earned-v {
    font-size: 10px;
}

.ex-tip-corr-val {
    color: #85B7EB;
}

.ex-tip-corr-muted {
    color: var(--muted);
    font-weight: 500;
    font-variant-numeric: normal;
}

.ex-tip-k-price {
    color: #E0A062;
}

.ex-tip-price-in {
    color: var(--green);
}

.ex-tip-price-out {
    color: var(--red);
}

.ex-tip-v em {
    font-style: normal;
    font-size: 9px;
    opacity: 0.85;
    font-weight: 500;
}

/* ── price / net mode ─────────────────────────────────────────────── */
.ex-line-price {
    fill: none;
    stroke: #E0A062;
    stroke-width: 1.7;
}

.ex-band {
    fill: var(--green);
    opacity: 0.08;
}

.ex-band-edge {
    stroke: var(--green);
    stroke-width: 1;
    opacity: 0.4;
    stroke-dasharray: 3 3;
}

.ex-price-now {
    stroke-width: 1;
    opacity: 0.55;
    stroke-dasharray: 2 3;
}

.ex-price-now.in {
    stroke: var(--green);
}

.ex-price-now.out {
    stroke: var(--red);
}

.ex-ratio-axislabel {
    font-size: 8px;
    fill: #E0A062;
    opacity: 0.9;
}

.ex-price-note {
    font-size: 11px;
    fill: var(--muted);
}

/* right-edge net gauge */
.ex-net-mouth {
    fill: var(--green);
    opacity: 0.16;
    stroke: var(--green);
    stroke-width: 0.75;
    stroke-opacity: 0.5;
}

.ex-net-now {
    stroke-width: 2;
}

.ex-net-now.in {
    stroke: var(--green);
}

.ex-net-now.out {
    stroke: var(--red);
}

/* ghosted P&L lines when price mode is active */
.ex-ghost {
    opacity: 0.22;
}

.ex-price-toggle.on {
    color: #E0A062;
    border-color: #E0A062;
}

.ex-corr-toggle:disabled {
    opacity: 0.4;
    cursor: default;
}

.ex-corr-ctrl {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-top: 8px;
    flex-wrap: wrap;
}

.ex-corr-toggle {
    font-size: 11px;
    padding: 2px 10px;
    border-radius: 6px;
    cursor: pointer;
    background: none;
    border: 1px solid var(--line);
    color: var(--muted);
}

.ex-corr-toggle.on {
    color: var(--text);
    border-color: var(--muted);
}

.ex-corr-wins {
    display: flex;
    gap: 4px;
}

.ex-corr-win {
    font-size: 10px;
    padding: 1px 7px;
    border-radius: 6px;
    cursor: pointer;
    background: none;
    border: 1px solid var(--line);
    color: var(--muted);
}

.ex-corr-win.on {
    color: var(--text);
    border-color: var(--muted);
}

.ex-inc-read {
    font-size: 10.5px;
    color: var(--green);
    font-variant-numeric: tabular-nums;
}

.ex-inc-read em {
    font-style: normal;
    opacity: 0.7;
    font-size: 9.5px;
}

.ex-cum-label {
    font-size: 9px;
    fill: var(--green);
    opacity: 0.9;
    font-variant-numeric: tabular-nums;
}

.ex-hint {
    font-size: 9.5px;
    color: var(--muted);
    opacity: 0.7;
    margin-left: auto;
}
</style>