<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { PairStrategy } from '../stores/positionsStore'
import { usePositionHistoryStore } from '../stores/positionHistoryStore'
import { useClaimsStore } from '../stores/claimsStore'
import { useCorrelationStore } from '../stores/correlationStore'
import type { TrendWindow } from '../services/correlationService'
import ExpandedChart, { type ExpandedPoint } from './ExpandedChart.vue'
import { tickToPrice } from '../services/positionCalculator'
import { classifyPair } from '../services/rebalanceMath'
import { fmtBreakevenLabel } from '../utils/forecast'

/**
 * PairHistoryModal — the pair sparkline's "expand". The pair analogue of
 * PositionHistoryModal: the same two-panel split chart (top = value + total return
 * + breakeven; bottom = cumulative income + run-rate projection), but SUMMED across
 * the pair's positions via pairDailyFor().
 *
 * Why a sibling rather than a shared component: a pair has no single entry price,
 * so the per-position drift/IL facts don't apply — its facts are value, total
 * return, uncollected and in-range, summed. The chart geometry is intentionally
 * identical to the single-position modal so the two read as one visual language.
 * All REPORTED history except the dotted projection. UTC-bucketed; house-style
 * inline SVG, aria-label (never SVG <title>).
 */
const props = defineProps<{ strategy: PairStrategy }>()
const emit = defineEmits<{ (e: 'close'): void }>()

const history = usePositionHistoryStore()
const claims = useClaimsStore()
const s = computed(() => props.strategy)

// all positions in the pair, flattened across variants
const allPositions = computed(() => s.value.tiers.flatMap((t) => t.positions))
const pairKeys = computed(() => allPositions.value.map((p) => ({ chain: p.chain, id: p.id })))
const pairLabel = computed(() => `${s.value.token0Symbol} / ${s.value.token1Symbol}`)

// one summed point per UTC day across the pair's positions
const series = computed(() => history.pairDailyFor(pairKeys.value))
// whether ANY position in the pair has its own history — drives a smarter empty
// state for the graduation case (a new 2nd position joined with no history yet, so
// the shared pair trail is thin even though individual positions have data).
const anyPositionHasHistory = computed(() =>
    pairKeys.value.some((k) => history.chartSeriesFor(k.chain, k.id).length > 0),
)

// ── pair claim ledger: sum every position's harvests. A claim is realized income
// (kind-agnostic), folded into the cumulative income line so a harvest doesn't read
// as a crash — same principle as the single-position modal, summed across the pair.
const claimEntries = computed(() => {
    const out: { tsSec: number; usd: number }[] = []
    for (const k of pairKeys.value) {
        for (const e of (claims.entriesFor(k.chain, k.id) ?? [])) out.push({ tsSec: e.ts / 1000, usd: e.usd })
    }
    return out
})

// ── expanded (zoom-out) view ── default stays the tuned lifetime chart; expand opts
// into the wider today-centered market window (90d back / 45d forward, scrollable).
const expanded = ref(false)
const expandLabel = computed(() => (expanded.value ? 'Lifetime view' : 'Expand ↔'))
const expandedSeries = computed<ExpandedPoint[]>(() =>
    series.value.map((x) => ({
        ts: x.ts, valueUsd: x.valueUsd,
        unclaimedFeesUsd: x.unclaimedFeesUsd, unclaimedEmissionsUsd: x.unclaimedEmissionsUsd,
        inRange: x.inRange,
    })))
const expandedPrincipal = computed(() => (s.value.principalUsd > 0 ? s.value.principalUsd : null))
const expandedRunRate = computed(() => pairRunRate())
function cumulativeIncomeAt(snapTs: number, unclaimedTotal: number): number {
    let claimedByThen = 0
    for (const c of claimEntries.value) if (c.tsSec <= snapTs) claimedByThen += c.usd
    return unclaimedTotal + claimedByThen
}

// ── formatters (UTC dates — the series is UTC-bucketed) ──
const fmtUsd = (n: number | null | undefined) =>
    n == null ? '—' : n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: n >= 1000 ? 0 : 2 })
const fmtDay = (ts: number) => new Date(ts * 1000).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })
const fmtPct = (f: number | null) => (f == null ? '—' : (f >= 0 ? '+' : '') + f.toFixed(1) + '%')

// ── chart geometry: TWO stacked panels sharing one UTC x-axis (identical to the
// single-position modal so they read as one language). Softened zoom: a padding
// floor + a minimum visible dollar range keep small moves reading as small. ──
const W = 640
// PAD_R reserves the gutter for the correlation overlay's −1..1 right-axis labels
// (drawn at plotRight+4, anchored start). The overlay is default-on, so the gutter is
// always reserved and the labels never clip off the right edge.
const PAD_L = 52, PAD_R = 34
const plotW = W - PAD_L - PAD_R
const TOP_T = 14, TOP_H = 150
const BOT_T = TOP_T + TOP_H + 30, BOT_H = 70
const H = BOT_T + BOT_H + 24

const PAD_FRAC = 0.28
const MIN_SPAN_FRAC = 0.04
const MIN_SPAN_ABS = 5

function rangeFor(vals: number[], extra: number[] = []): { min: number; max: number } {
    const all = [...vals, ...extra]
    if (all.length === 0) return { min: 0, max: 1 }
    let lo = Math.min(...all), hi = Math.max(...all)
    const magnitude = Math.max(Math.abs(hi), Math.abs(lo), 1)
    const minSpan = Math.max(magnitude * MIN_SPAN_FRAC, MIN_SPAN_ABS)
    let span = hi - lo
    if (span < minSpan) {
        const mid = (hi + lo) / 2
        lo = mid - minSpan / 2
        hi = mid + minSpan / 2
        span = minSpan
    }
    const pad = span * PAD_FRAC
    return { min: lo - pad, max: hi + pad }
}
function xAt(i: number, n: number, projDays = 0): number {
    const total = (n - 1) + projDays
    if (total <= 0) return PAD_L + plotW / 2
    return PAD_L + (i / total) * plotW
}
function yInPanel(v: number, r: { min: number; max: number }, top: number, h: number): number {
    const span = r.max - r.min || 1
    return top + h - ((v - r.min) / span) * h
}
function polyline(pts: { i: number; v: number }[], n: number, r: { min: number; max: number }, top: number, h: number, projDays = 0): string {
    return pts.map((p) => `${xAt(p.i, n, projDays).toFixed(1)},${yInPanel(p.v, r, top, h).toFixed(1)}`).join(' ')
}

// summed run-rate across the pair's active positions (the pair projection). Only
// the COMBINED annualUsd is used here — it includes fees, emissions and realized
// harvests, which is the right total for projecting the income line forward.
function pairRunRate(): { annualUsd: number; monthlyUsd: number } | null {
    let annual = 0, contributing = 0
    for (const k of pairKeys.value) {
        const pos = allPositions.value.find((p) => p.chain === k.chain && p.id === k.id)
        const rr = history.runRateFor(k.chain, k.id, pos?.principalUsd ?? null, 0)
        if (rr) { annual += rr.annualUsd; contributing++ }
    }
    if (contributing === 0) return null
    return { annualUsd: annual, monthlyUsd: annual / 12 }
}

const chart = computed(() => {
    const d = series.value
    if (d.length === 0) return null
    const n = d.length
    const values = d.map((x) => x.valueUsd)
    // cumulative income summed across the pair (unclaimed fees + emissions + claims)
    const income = d.map((x) => cumulativeIncomeAt(x.ts, x.unclaimedFeesUsd + x.unclaimedEmissionsUsd))
    // PER-DAY ACCRUAL (stacked bars under the cumulative line), summed across the pair.
    // Each segment is max(0, Δunclaimed) for its source — a harvest reads as no new
    // accrual (claims cross into realized value, never a cliff). Height encodes the
    // day's earnings; width is one constant day-slot.
    const feeAccrual = d.map((x, i) =>
        i === 0 ? Math.max(0, x.unclaimedFeesUsd) : Math.max(0, x.unclaimedFeesUsd - d[i - 1].unclaimedFeesUsd))
    const emAccrual = d.map((x, i) =>
        i === 0 ? Math.max(0, x.unclaimedEmissionsUsd) : Math.max(0, x.unclaimedEmissionsUsd - d[i - 1].unclaimedEmissionsUsd))
    const totalRet = d.map((x, i) => x.valueUsd + income[i])
    // pair breakeven = summed principal across the pair's positions
    const principal = s.value.principalUsd > 0 ? s.value.principalUsd : null

    const topExtra = principal != null ? [principal] : []
    const topR = rangeFor([...values, ...totalRet], topExtra)

    const rr = pairRunRate()
    const lastIncome = income[income.length - 1]
    const lastTs = d[d.length - 1].ts
    let projDays = 0, projLine = '', projEndLabel = ''
    if (rr && rr.annualUsd > 0) {
        const histDays = Math.max(1, (lastTs - d[0].ts) / 86400)
        projDays = Math.min(14, Math.max(3, Math.round(histDays)))
        const projEnd = lastIncome + (rr.annualUsd / 365) * projDays
        const incRproj = rangeFor([...income, projEnd])
        projLine = polyline([{ i: n - 1, v: lastIncome }, { i: (n - 1) + projDays, v: projEnd }], n, incRproj, BOT_T, BOT_H, projDays)
        projEndLabel = fmtUsd(projEnd)
        return buildReturn(d, n, values, income, totalRet, feeAccrual, emAccrual, topR, incRproj, principal, projDays, projLine, projEndLabel, rr)
    }
    const incR = rangeFor(income)
    return buildReturn(d, n, values, income, totalRet, feeAccrual, emAccrual, topR, incR, principal, 0, '', '', null)
})

function buildReturn(
    d: typeof series.value, n: number,
    values: number[], income: number[], totalRet: number[],
    feeAccrual: number[], emAccrual: number[],
    topR: { min: number; max: number }, incR: { min: number; max: number },
    principal: number | null, projDays: number, projLine: string, projEndLabel: string,
    rr: { annualUsd: number; monthlyUsd: number } | null,
) {
    const breakevenY = principal != null ? yInPanel(principal, topR, TOP_T, TOP_H) : null

    // ── per-day accrual bars (fees + emissions stacked), own scale ──────────────
    // Bars = daily inflow (flow); the income line = cumulative earned (stock). Shared
    // x-axis, separate y: bars anchored at the panel floor, scaled to a robust peak so
    // one spike doesn't flatten the rest.
    const dayTotals = feeAccrual.map((f, i) => f + emAccrual[i])
    const sorted = [...dayTotals].filter((v) => v > 0).sort((a, b) => a - b)
    let barPeak = 0
    if (sorted.length) {
        const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))]
        const second = sorted.length >= 2 ? sorted[sorted.length - 2] : sorted[sorted.length - 1]
        barPeak = Math.max(p95, second, sorted[0])
    }
    const BOT_BOTTOM = BOT_T + BOT_H
    const slot = n > 1 ? (xAt(1, n, projDays) - xAt(0, n, projDays)) : plotW
    const barW = Math.max(1.5, Math.min(slot * 0.7, 10))
    const barH = (usd: number) => (barPeak > 0 ? Math.min(BOT_H, (usd / barPeak) * BOT_H) : 0)
    const incomeBars = d.map((x, i) => {
        const fee = feeAccrual[i], em = emAccrual[i]
        const feeH = barH(fee), emH = barH(em)
        const totalH = Math.min(BOT_H, feeH + emH)
        const fH = Math.min(feeH, totalH)
        const eH = totalH - fH
        const cx = xAt(i, n, projDays)
        return { x: cx - barW / 2, w: barW, feeY: BOT_BOTTOM - fH, feeH: fH, emY: BOT_BOTTOM - fH - eH, emH: eH }
    })

    return {
        incomeBars,
        dayTotals,
        tsArr: d.map((x) => x.ts),
        cumIncome: income,
        valueLine: polyline(values.map((v, i) => ({ i, v })), n, topR, TOP_T, TOP_H, projDays),
        returnLine: polyline(totalRet.map((v, i) => ({ i, v })), n, topR, TOP_T, TOP_H, projDays),
        breakevenY,
        breakevenLabel: principal != null ? fmtUsd(principal) : '',
        topMaxLabel: fmtUsd(topR.max), topMinLabel: fmtUsd(topR.min),
        topMaxY: TOP_T + 3, topMinY: TOP_T + TOP_H,
        incomeLine: polyline(income.map((v, i) => ({ i, v })), n, incR, BOT_T, BOT_H, projDays),
        projLine, projEndLabel, hasProj: projLine !== '',
        projRateLabel: rr ? `${fmtUsd(rr.monthlyUsd)}/mo at current rate` : '',
        botMaxLabel: fmtUsd(incR.max), botMinLabel: fmtUsd(Math.max(0, incR.min)),
        botTop: BOT_T, botBottom: BOT_T + BOT_H,
        incomePeakLabel: fmtUsd(Math.max(...income)),
        plotLeft: PAD_L, plotRight: W - PAD_R,
        projDays, // exposed for the correlation overlay x-alignment
        // in-range dots ride the value line; dot size scales with how many positions
        // were in range that day (a fuller day reads as a bigger mark).
        dots: d.map((x, i) => ({
            x: xAt(i, n, projDays),
            y: yInPanel(x.valueUsd, topR, TOP_T, TOP_H),
            inRange: x.inRange,
            r: x.inRange ? Math.min(3.4, 2 + x.inRangeCount * 0.4) : 2.2,
            label: `${fmtDay(x.ts)}: ${fmtUsd(x.valueUsd)} · ${x.inRangeCount}/${x.positions} in range`,
        })),
        // HOVER points — one per real history day (projection excluded). Carries the x
        // and the y of all three lines, plus pre-formatted labels (incl. the in-range
        // count, which the pair chart tracks per day) so the tooltip does no arithmetic.
        hoverPts: d.map((x, i) => ({
            x: xAt(i, n, projDays),
            ts: x.ts,
            dateLabel: fmtDay(x.ts),
            rangeLabel: `${x.inRangeCount}/${x.positions} in range`,
            valueY: yInPanel(values[i], topR, TOP_T, TOP_H),
            returnY: yInPanel(totalRet[i], topR, TOP_T, TOP_H),
            incomeY: yInPanel(income[i], incR, BOT_T, BOT_H),
            valueLabel: fmtUsd(values[i]),
            returnLabel: fmtUsd(totalRet[i]),
            incomeLabel: fmtUsd(income[i]),
            earnedLabel: earnedDayLabel(feeAccrual[i], emAccrual[i]),
        })),
        first: d[0], last: d[d.length - 1],
    }
}

// day-accrual label for the crosshair: split when both engines earned, "—" on a flat
// or harvest day. Built here (not in the template) to avoid the SFC interpolation hazard.
function earnedDayLabel(fee: number, em: number): string {
    const f = fee > 0, e = em > 0
    if (f && e) return `${fmtUsd(fee)} fee · ${fmtUsd(em)} rwd`
    if (f) return `${fmtUsd(fee)} fee`
    if (e) return `${fmtUsd(em)} rwd`
    return '—'
}

// ── correlation OVERLAY ── toggled line on the top panel, on a secondary −1..1 right
// axis (auto-scaled to its data). Shows the pair's rolling correlation against the
// value/return story. x is aligned to the chart by timestamp; the right axis is scaled
// to the correlation data's own min/max (stable-sensitivity rule).
const correlation = useCorrelationStore()
// Correlation only makes sense for a vol/vol ('correlation') or stable/stable ('safe-yield')
// pair. For CASHFLOW (stable/volatile) it's meaningless — the legs don't co-move by design — so
// the whole overlay is suppressed here, matching SummaryPanel's showCorr = type !== 'cashflow'.
const showCorrelation = computed(() => classifyPair(s.value.token0Symbol, s.value.token1Symbol) !== 'cashflow')
const corrOn = ref(true) // default-on (where applicable); still toggleable off
const corrWindow = ref<TrendWindow>(30)
const corrAddrs = computed(() => {
    const p = allPositions.value[0]
    return p ? { chain: p.chain, a: p.pool.token0.address, b: p.pool.token1.address } : null
})
// fetch the chosen window's trend when the overlay is on — skip entirely for cashflow pairs
watch([corrOn, corrWindow, corrAddrs, showCorrelation], ([on, win, addrs, show]) => {
    if (on && show && addrs) correlation.ensureTrend(addrs.chain, addrs.a, addrs.b, win as TrendWindow)
}, { immediate: true })

// PRICE/NET band for the pair: one band per position in the pair (all same-pool today, so
// one shared ratio axis). Each carries tokenId, edges, opened date, and $/tick depth inputs.
// currentP/loP/hiP (the primary) come from the newest position so the net gauge has a focus.
const pairRangeBand = computed(() => {
    const list = allPositions.value
    if (!list.length) return null
    const base = list[0]
    const d0 = base.pool.token0.decimals, d1 = base.pool.token1.decimals
    if (!base.pool.token0.address || !base.pool.token1.address) return null
    const positions = list
        .filter((p) => p.tickLower !== p.tickUpper)
        .map((p) => {
            const loP = tickToPrice(p.tickLower, d0, d1)
            const hiP = tickToPrice(p.tickUpper, d0, d1)
            return {
                id: p.id,
                loP, hiP,
                liquidityUsd: p.principalUsd ?? 0,
                tickWidth: Math.abs(p.tickUpper - p.tickLower),
                openedTs: p.createdAtTimestamp,
            }
        })
    if (!positions.length) return null
    // primary edges + current price from the base position's ticks
    return {
        loP: tickToPrice(base.tickLower, d0, d1),
        hiP: tickToPrice(base.tickUpper, d0, d1),
        currentP: tickToPrice(base.pool.currentTick, d0, d1),
        positions,
    }
})
const corrSeries = computed(() =>
    corrAddrs.value ? correlation.trendFor(corrAddrs.value.chain, corrAddrs.value.a, corrAddrs.value.b, corrWindow.value) : null)

// right-axis range (auto-scaled, clamped −1..1, small margin)
const corrRange = computed(() => {
    const s = corrSeries.value
    if (!s || !s.length) return { min: -1, max: 1 }
    let lo = Math.min(...s.map((p) => p.corr)), hi = Math.max(...s.map((p) => p.corr))
    if (hi - lo < 0.04) { lo -= 0.05; hi += 0.05 }
    const pad = (hi - lo) * 0.1
    return { min: Math.max(-1, lo - pad), max: Math.min(1, hi + pad) }
})
// map a correlation value to top-panel y, and a ts to the chart's x (by matching the
// chart series' timestamps → fractional index → xAt)
function corrY(v: number): number {
    const r = corrRange.value
    return TOP_T + TOP_H - (r.max > r.min ? ((v - r.min) / (r.max - r.min)) * TOP_H : TOP_H / 2)
}
const corrLine = computed(() => {
    const c = chart.value, cs = corrSeries.value
    if (!c || !cs || !cs.length) return ''
    const sData = series.value
    if (sData.length < 2) return ''
    const t0 = sData[0].ts, t1 = sData[sData.length - 1].ts
    const span = t1 - t0
    const n = sData.length
    const projDays = c.projDays
    const pts: string[] = []
    for (const pt of cs) {
        if (span <= 0) continue
        const frac = (pt.ts - t0) / span           // 0..1 across the real-history days
        if (frac < 0 || frac > 1) continue          // only within the charted history window
        const fi = frac * (n - 1)                   // fractional index into the chart series
        const x = xAt(fi, n, projDays)
        pts.push(`${x.toFixed(1)},${corrY(pt.corr).toFixed(1)}`)
    }
    return pts.join(' ')
})
// right-axis tick labels (min / mid / max of the scaled range)
const corrAxis = computed(() => {
    const r = corrRange.value
    const mid = (r.min + r.max) / 2
    const fmt = (v: number) => (v >= 0 ? '+' : '') + v.toFixed(2)
    return [
        { y: corrY(r.max), label: fmt(r.max) },
        { y: corrY(mid), label: fmt(mid) },
        { y: corrY(r.min), label: fmt(r.min) },
    ]
})
const corrWindowLabel = (w: TrendWindow) => (w === 'cumulative' ? 'Cumul' : `${w}d`)
const corrToggleLabel = computed(() => (corrOn.value ? '✓ Correlation overlay' : 'Correlation overlay'))

// ── crosshair hover ── styled guide + per-line dots + themed tooltip (NOT a native
// SVG <title>), identical in behaviour to the single-position modal. Maps mouse x
// to the nearest REAL history day; the guide spans both panels.
const hoverIdx = ref<number | null>(null)
const hovered = computed(() => {
    const c = chart.value
    if (!c || hoverIdx.value == null) return null
    return c.hoverPts[hoverIdx.value] ?? null
})

// ── current income RATE — one static figure (summed across the pair), not per-day ──
// Trailing-window average daily accrual AS OF NOW; window matures with age. A 1–2 part
// read by the chart controls. Crosshair shows the DAY's earnings; cumulative keeps its
// line + an on-line hover label.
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
    return {
        windowLabel: w === 0 ? 'since active' : `${w}d avg`,
        rateLabel: `${fmtUsd(perDay)}/d · ${fmtUsd(perDay * 30)}/mo`,
    }
})
const cumIncomeHover = computed(() => {
    const c = chart.value
    if (!c || hoverIdx.value == null) return null
    return fmtUsd(c.cumIncome[hoverIdx.value] ?? 0)
})

// correlation reading for the hovered day, grouped into the crosshair with the
// pair's value/return/income. Four honest states (number / building / pending /
// couldn't fetch / —), never conflated. Null when toggled off → row omitted.
const corrHover = computed<{ label: string; cls: string } | null>(() => {
    if (!showCorrelation.value || !corrOn.value) return null
    const h = hovered.value, a = corrAddrs.value
    if (!h || !a) return null
    const st = correlation.trendStateFor(a.chain, a.a, a.b, corrWindow.value)
    if (st === 'pending') return { label: 'pending', cls: 'hm-tip-corr-muted' }
    if (st === 'error') return { label: "couldn't fetch", cls: 'hm-tip-corr-muted' }
    const cs = corrSeries.value
    if (!cs || !cs.length) return { label: '—', cls: 'hm-tip-corr-muted' }
    if (h.ts < cs[0].ts) return { label: 'building', cls: 'hm-tip-corr-muted' }
    let best = cs[0], bestD = Math.abs(cs[0].ts - h.ts)
    for (const pt of cs) {
        const d = Math.abs(pt.ts - h.ts)
        if (d < bestD) { bestD = d; best = pt }
    }
    if (best.corr == null || Number.isNaN(best.corr)) return { label: '—', cls: 'hm-tip-corr-muted' }
    const v = best.corr
    return { label: (v >= 0 ? '+' : '') + v.toFixed(2), cls: 'hm-tip-corr-val' }
})
const TIP_W = 132
const tipX = computed(() => {
    const h = hovered.value
    if (!h) return 0
    return h.x + 10 + TIP_W > W - PAD_R ? h.x - 10 - TIP_W : h.x + 10
})
function onChartMove(e: MouseEvent) {
    const c = chart.value
    if (!c) return
    const svg = e.currentTarget as SVGSVGElement
    const rect = svg.getBoundingClientRect()
    if (rect.width === 0) return
    const mx = ((e.clientX - rect.left) / rect.width) * W
    let best = 0, bestD = Infinity
    for (let i = 0; i < c.hoverPts.length; i++) {
        const dist = Math.abs(c.hoverPts[i].x - mx)
        if (dist < bestD) { bestD = dist; best = i }
    }
    hoverIdx.value = best
}
function onChartLeave() { hoverIdx.value = null }

// ── pair-level reported facts (from the latest summed day) ──
const facts = computed(() => {
    const d = series.value
    if (d.length === 0) return null
    const totalDays = d.length
    const inRangeDays = d.filter((x) => x.inRange).length
    const inRangePct = totalDays > 0 ? inRangeDays / totalDays : null
    return {
        totalDays,
        inRangeLabel: `${inRangeDays}/${totalDays} days`,
        inRangePctLabel: inRangePct != null ? `${(inRangePct * 100).toFixed(0)}% of logged days` : '',
        valueLabel: fmtUsd(s.value.currentValueUsd),
        returnLabel: fmtPct(s.value.totalReturnPct),
        returnNeg: (s.value.totalReturnPct ?? 0) < 0,
        returnPos: (s.value.totalReturnPct ?? 0) >= 0,
        uncollectedLabel: fmtUsd(s.value.unclaimedPlusRewardsUsd),
        nowInRangeLabel: fmtPct(s.value.pctInRange),
        positionsLabel: `${s.value.positionCount} position${s.value.positionCount === 1 ? '' : 's'}`,
    }
})

// ── pair breakeven projection (sum-then-project) ── the readout the pair chart was
// missing: the chart already draws the summed-principal breakeven LINE, but no ETA. Here
// is the gap + days, consistent with the expanded chart's ray and the summary card.
const pairBreakeven = computed(() => {
    // pair total-return USD, derived from the exposed pct × principal.
    const pct = s.value.totalReturnPct, prin = s.value.principalUsd
    if (pct == null || prin == null || prin <= 0) return null
    const tr = (pct / 100) * prin
    const gap = -tr
    if (gap <= 0) return null
    const rr = pairRunRate()
    if (!rr || rr.annualUsd <= 0) return null
    const days = gap / (rr.annualUsd / 365)
    const anchor = series.value.length ? series.value[series.value.length - 1].ts : Math.floor(Date.now() / 1000)
    const label = fmtBreakevenLabel(days, anchor)
    if (!label) return null
    return { remainingLabel: fmtUsd(gap), etaLabel: `${label} at current yield`, onChartLabel: label }
})
</script>

<template>
    <div class="hm-backdrop" @click.self="emit('close')">
        <div class="hm-panel" role="dialog" aria-modal="true" :aria-label="`${pairLabel} pair history`">
            <header class="hm-head">
                <div>
                    <strong>{{ pairLabel }}</strong>
                    <span class="subtle"> · {{ facts?.positionsLabel }}</span>
                </div>
                <div class="hm-head-actions">
                    <button v-if="corrAddrs" class="hm-expand" :class="{ on: expanded }"
                        @click="expanded = !expanded">{{ expandLabel }}</button>
                    <button class="hm-close" @click="emit('close')" aria-label="Close">✕</button>
                </div>
            </header>

            <!-- expanded zoom-out view: wider today-centered market window (scrollable) -->
            <ExpandedChart v-if="expanded && corrAddrs && expandedSeries.length" :series="expandedSeries"
                :principal="expandedPrincipal" :tokens="corrAddrs" :claim-ts-usd="claimEntries"
                :run-rate="expandedRunRate" :range-band="pairRangeBand" :show-correlation="showCorrelation" />

            <template v-else-if="chart && facts">
                <svg :viewBox="`0 0 ${W} ${H}`" width="100%" :height="H" class="hm-svg" role="img"
                    :aria-label="`${pairLabel} total return and income over ${facts.totalDays} days`"
                    @mousemove="onChartMove" @mouseleave="onChartLeave">
                    <!-- ── PRIMARY panel: value, total return, breakeven ── -->
                    <line :x1="chart.plotLeft" :y1="chart.topMaxY" :x2="chart.plotRight" :y2="chart.topMaxY"
                        class="hm-grid" />
                    <line :x1="chart.plotLeft" :y1="chart.topMinY" :x2="chart.plotRight" :y2="chart.topMinY"
                        class="hm-grid" />
                    <text :x="chart.plotLeft - 6" :y="chart.topMaxY + 3" text-anchor="end" class="hm-axis-y">{{
                        chart.topMaxLabel }}</text>
                    <text :x="chart.plotLeft - 6" :y="chart.topMinY" text-anchor="end" class="hm-axis-y">{{
                        chart.topMinLabel }}</text>
                    <template v-if="chart.breakevenY != null">
                        <line :x1="chart.plotLeft" :y1="chart.breakevenY" :x2="chart.plotRight" :y2="chart.breakevenY"
                            class="hm-breakeven" />
                        <text :x="chart.plotRight" :y="chart.breakevenY - 4" text-anchor="end"
                            class="hm-breakeven-label">breakeven {{ chart.breakevenLabel }}</text>
                        <!-- projected breakeven date on-chart (when the pair is underwater), matching
                 the single-position chart's forecast feel. Left-anchored under the line. -->
                        <text v-if="pairBreakeven?.onChartLabel" :x="chart.plotLeft" :y="chart.breakevenY + 12"
                            text-anchor="start" class="hm-breakeven-eta">→ breakeven {{ pairBreakeven.onChartLabel
                            }}</text>
                    </template>
                    <polyline :points="chart.valueLine" class="hm-line-value" />
                    <polyline :points="chart.returnLine" class="hm-line-return" />
                    <circle v-for="(dot, i) in chart.dots" :key="i" :cx="dot.x" :cy="dot.y" :r="dot.r"
                        :class="dot.inRange ? 'hm-dot-in' : 'hm-dot-out'" :aria-label="dot.label" />

                    <!-- correlation overlay + secondary right axis (−1..1, auto-scaled) -->
                    <template v-if="showCorrelation && corrOn && corrLine">
                        <line :x1="chart.plotRight" :y1="chart.topMaxY" :x2="chart.plotRight" :y2="chart.topMinY"
                            class="hm-corr-axis" />
                        <text v-for="(a, ai) in corrAxis" :key="ai" :x="chart.plotRight + 4" :y="a.y + 3"
                            text-anchor="start" class="hm-corr-axislabel">{{ a.label }}</text>
                        <polyline :points="corrLine" class="hm-line-corr" />
                    </template>

                    <!-- ── SECONDARY panel: cumulative income + run-rate projection ── -->
                    <text :x="chart.plotLeft" :y="chart.botTop - 8" text-anchor="start" class="hm-panel-label">Income
                        earned (fees +
                        emissions)</text>
                    <line :x1="chart.plotLeft" :y1="chart.botTop" :x2="chart.plotRight" :y2="chart.botTop"
                        class="hm-grid" />
                    <line :x1="chart.plotLeft" :y1="chart.botBottom" :x2="chart.plotRight" :y2="chart.botBottom"
                        class="hm-grid" />
                    <text :x="chart.plotLeft - 6" :y="chart.botTop + 3" text-anchor="end" class="hm-axis-y">{{
                        chart.botMaxLabel }}</text>
                    <text :x="chart.plotLeft - 6" :y="chart.botBottom" text-anchor="end" class="hm-axis-y">{{
                        chart.botMinLabel }}</text>
                    <!-- per-day earnings volume: stacked bars (fees base, emissions on top),
               drawn under the cumulative line. A flat/harvest day draws no bar. -->
                    <g class="hm-bars">
                        <template v-for="(b, i) in chart.incomeBars" :key="i">
                            <rect v-if="b.feeH > 0" :x="b.x" :y="b.feeY" :width="b.w" :height="b.feeH"
                                class="hm-bar-fee" />
                            <rect v-if="b.emH > 0" :x="b.x" :y="b.emY" :width="b.w" :height="b.emH" class="hm-bar-em" />
                        </template>
                    </g>
                    <polyline v-if="chart.hasProj" :points="chart.projLine" class="hm-line-proj" />
                    <polyline :points="chart.incomeLine" class="hm-line-fee" />

                    <!-- shared UTC x-axis -->
                    <text :x="chart.plotLeft" :y="H - 6" text-anchor="start" class="hm-axis">{{ fmtDay(chart.first.ts)
                        }}</text>
                    <text :x="W - PAD_R" :y="H - 6" text-anchor="end" class="hm-axis">{{ fmtDay(chart.last.ts) }}
                        (UTC)</text>

                    <!-- ── crosshair (styled, not a native <title>): dashed guide across both
               panels, a dot on each line, a themed tooltip incl. the in-range count ── -->
                    <g v-if="hovered" class="hm-cross" aria-hidden="true">
                        <line :x1="hovered.x" :y1="chart.topMaxY" :x2="hovered.x" :y2="chart.botBottom"
                            class="hm-cross-guide" />
                        <circle :cx="hovered.x" :cy="hovered.returnY" r="3.5" class="hm-cross-dot hm-dot-return" />
                        <circle :cx="hovered.x" :cy="hovered.valueY" r="3.5" class="hm-cross-dot hm-dot-value" />
                        <circle :cx="hovered.x" :cy="hovered.incomeY" r="3.5" class="hm-cross-dot hm-dot-income" />
                        <!-- cumulative total rides the income line (its own hover, not a crosshair row) -->
                        <text v-if="cumIncomeHover" :x="hovered.x" :y="hovered.incomeY - 6"
                            :text-anchor="hovered.x > chart.plotRight - 60 ? 'end' : 'start'" class="hm-cum-label">{{
                            cumIncomeHover
                            }}</text>
                        <foreignObject :x="tipX" :y="TOP_T" :width="TIP_W" height="120" style="overflow: visible">
                            <div xmlns="http://www.w3.org/1999/xhtml" class="hm-tip">
                                <div class="hm-tip-date">{{ hovered.dateLabel }}</div>
                                <div class="hm-tip-row"><span class="hm-tip-k hm-tip-k-return">Return</span><span
                                        class="hm-tip-v">{{
                                        hovered.returnLabel }}</span></div>
                                <div class="hm-tip-row"><span class="hm-tip-k hm-tip-k-value">Value</span><span
                                        class="hm-tip-v">{{
                                        hovered.valueLabel }}</span></div>
                                <div class="hm-tip-row"><span class="hm-tip-k hm-tip-k-earned">Earned</span><span
                                        class="hm-tip-v hm-tip-earned-v">{{ hovered.earnedLabel }}</span></div>
                                <div v-if="corrHover" class="hm-tip-row"><span
                                        class="hm-tip-k hm-tip-k-corr">Corr</span><span class="hm-tip-v"
                                        :class="corrHover.cls">{{ corrHover.label }}</span></div>
                                <div class="hm-tip-range">{{ hovered.rangeLabel }}</div>
                            </div>
                        </foreignObject>
                    </g>
                </svg>

                <div class="hm-legend subtle">
                    <span class="hm-key hm-key-return">Total return</span>
                    <span class="hm-key hm-key-value">Value</span>
                    <span class="hm-key hm-key-fee">Income <em>(cumulative, to {{ chart.incomePeakLabel }})</em></span>
                    <span v-if="chart.hasProj" class="hm-key hm-key-proj">{{ chart.projRateLabel }}</span>
                    <span class="hm-key hm-key-in">● in-range day</span>
                    <span v-if="showCorrelation && corrOn" class="hm-key hm-key-corr">Correlation</span>
                </div>

                <!-- correlation overlay toggle + window selector (hidden for cashflow pairs) -->
                <div v-if="showCorrelation" class="hm-corr-ctrl">
                    <button class="hm-corr-toggle" :class="{ on: corrOn }" @click="corrOn = !corrOn">
                        {{ corrToggleLabel }}
                    </button>
                    <span v-if="corrOn" class="hm-corr-wins">
                        <button v-for="w in ([14, 30] as const)" :key="String(w)" class="hm-corr-win"
                            :class="{ on: corrWindow === w }" @click="corrWindow = w">{{ corrWindowLabel(w) }}</button>
                    </span>
                </div>

                <!-- current income rate — one static read (window matures with age) -->
                <div v-if="currentIncomeRate" class="hm-inc-ctrl">
                    <span class="hm-inc-label">Income rate <em class="hm-inc-win-tag">({{ currentIncomeRate.windowLabel
                            }})</em></span>
                    <span class="hm-inc-rate">{{ currentIncomeRate.rateLabel }}</span>
                </div>

                <div class="hm-facts">
                    <div class="hm-fact">
                        <span class="hm-fact-label">Value now</span>
                        <strong>{{ facts.valueLabel }}</strong>
                        <span class="sub">uncollected {{ facts.uncollectedLabel }}</span>
                    </div>
                    <div class="hm-fact">
                        <span class="hm-fact-label">Total return</span>
                        <strong :class="{ neg: facts.returnNeg, pos: facts.returnPos }">{{ facts.returnLabel }}</strong>
                        <span class="sub">incl. fees + emissions</span>
                    </div>
                    <div class="hm-fact">
                        <span class="hm-fact-label">In range (now)</span>
                        <strong>{{ facts.nowInRangeLabel }}</strong>
                        <span class="sub">of pair value</span>
                    </div>
                    <div class="hm-fact">
                        <span class="hm-fact-label">In range (history)</span>
                        <strong>{{ facts.inRangeLabel }}</strong>
                        <span class="sub">{{ facts.inRangePctLabel }}</span>
                    </div>
                    <div v-if="pairBreakeven" class="hm-fact">
                        <span class="hm-fact-label">To break even</span>
                        <strong>{{ pairBreakeven.remainingLabel }}</strong>
                        <span class="sub">{{ pairBreakeven.etaLabel }}</span>
                    </div>
                </div>
                <p class="subtle hm-note">
                    Summed across the pair's positions: top is total return (value + all income) vs. value alone,
                    with the dotted breakeven at summed principal — the pair is net profitable once total return
                    rises above it. Bottom is cumulative income (unclaimed fees + emissions + logged harvests)
                    with a dotted projection at the pair's current run-rate — the only forward-looking element.
                    One summed point per UTC day; early days may sum fewer positions as they mint in. In-range
                    marks scale with how many of the pair's positions were in range that day.
                </p>
            </template>

            <div v-else class="hm-empty subtle">
                <p v-if="anyPositionHasHistory">
                    Not enough shared pair history yet — a position joined recently. Each position's own
                    history is on its card below (click its sparkline). The pair view fills in once the
                    positions share at least two daily snapshots.
                </p>
                <p v-else>
                    No pair history yet. It fills in as daily snapshots accumulate across the pair's positions.
                </p>
            </div>
        </div>
    </div>
</template>

<style scoped>
.hm-backdrop {
    position: fixed;
    inset: 0;
    z-index: 1000;
    background: color-mix(in srgb, #000 55%, transparent);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 20px;
}

.hm-panel {
    background: var(--panel);
    border: 1px solid var(--line);
    border-radius: 12px;
    padding: 18px 20px;
    width: 100%;
    max-width: 700px;
    max-height: 90vh;
    overflow: auto;
    box-shadow: 0 10px 40px color-mix(in srgb, #000 40%, transparent);
}

.hm-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-bottom: 12px;
}

.hm-head strong {
    font-size: 15px;
}

.hm-head-actions {
    display: flex;
    align-items: center;
    gap: 8px;
}

.hm-expand {
    border: 1px solid var(--line);
    background: var(--panel-2);
    color: var(--muted);
    border-radius: 6px;
    cursor: pointer;
    font-size: 11px;
    padding: 2px 10px;
    line-height: 1.4;
}

.hm-expand:hover {
    color: var(--text);
    border-color: var(--muted);
}

.hm-expand.on {
    color: var(--text);
    border-color: color-mix(in srgb, var(--gold) 40%, var(--line));
}

.hm-close {
    border: 1px solid var(--line);
    background: var(--panel-2);
    color: var(--muted);
    border-radius: 6px;
    cursor: pointer;
    font-size: 13px;
    padding: 2px 9px;
    line-height: 1.4;
}

.hm-close:hover {
    color: var(--text);
    border-color: color-mix(in srgb, var(--gold) 40%, var(--line));
}

.hm-svg {
    display: block;
    background: var(--panel-2);
    border: 1px solid var(--line);
    border-radius: 8px;
}

.hm-line-return {
    fill: none;
    stroke: var(--gold);
    stroke-width: 2;
}

/* correlation overlay: distinct blue, on its own right axis */
.hm-line-corr {
    fill: none;
    stroke: #85B7EB;
    stroke-width: 1.6;
}

.hm-corr-axis {
    stroke: #85B7EB;
    stroke-width: 1;
    opacity: 0.35;
}

.hm-corr-axislabel {
    font-size: 8.5px;
    fill: #85B7EB;
    opacity: 0.9;
}

.hm-key-corr::before {
    background: #85B7EB;
}

.hm-corr-ctrl {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-top: 8px;
    flex-wrap: wrap;
}

/* current income rate — one static read beside the controls */
.hm-inc-ctrl {
    display: flex;
    align-items: baseline;
    gap: 8px;
    margin-top: 6px;
    flex-wrap: wrap;
}

.hm-inc-label {
    font-size: 10.5px;
    color: var(--green);
    text-transform: uppercase;
    letter-spacing: 0.04em;
}

.hm-inc-win-tag {
    font-style: normal;
    text-transform: none;
    letter-spacing: 0;
    opacity: 0.7;
    font-size: 9.5px;
}

.hm-inc-rate {
    font-size: 11.5px;
    color: var(--text);
    font-variant-numeric: tabular-nums;
    font-weight: 600;
}

.hm-cum-label {
    font-size: 9px;
    fill: var(--green);
    opacity: 0.9;
    font-variant-numeric: tabular-nums;
}

.hm-corr-toggle {
    font-size: 11px;
    padding: 2px 10px;
    border-radius: 6px;
    cursor: pointer;
    background: none;
    border: 1px solid var(--line);
    color: var(--muted);
}

.hm-corr-toggle.on {
    color: #85B7EB;
    border-color: color-mix(in srgb, #85B7EB 50%, var(--line));
}

.hm-corr-wins {
    display: inline-flex;
    gap: 4px;
}

.hm-corr-win {
    font-size: 10px;
    padding: 1px 7px;
    border-radius: 6px;
    cursor: pointer;
    background: none;
    border: 1px solid var(--line);
    color: var(--muted);
}

.hm-corr-win.on {
    color: var(--text);
    border-color: var(--muted);
}

.hm-line-value {
    fill: none;
    stroke: var(--muted);
    stroke-width: 1.4;
    opacity: 0.8;
}

.hm-breakeven {
    stroke: var(--muted);
    stroke-width: 1;
    stroke-dasharray: 2 3;
    opacity: 0.5;
}

.hm-breakeven-label {
    font-size: 9px;
    fill: var(--muted);
    opacity: 0.8;
}

.hm-breakeven-eta {
    font-size: 9px;
    fill: var(--gold);
    opacity: 0.85;
}

.hm-line-fee {
    fill: none;
    stroke: var(--green);
    stroke-width: 1.6;
}

.hm-line-proj {
    fill: none;
    stroke: var(--green);
    stroke-width: 1.4;
    stroke-dasharray: 2 3;
    opacity: 0.6;
}

/* per-day earnings bars: fees green (ties to income line), emissions amber (distinct),
   both muted so the cumulative line stays the headline. */
.hm-bar-fee {
    fill: var(--green);
    opacity: 0.32;
}

.hm-bar-em {
    fill: #D9A441;
    opacity: 0.34;
}

.hm-panel-label {
    font-size: 9.5px;
    fill: var(--muted);
    opacity: 0.85;
    letter-spacing: 0.02em;
}

.hm-dot-in {
    fill: var(--green);
}

.hm-dot-out {
    fill: var(--muted);
    opacity: 0.6;
}

.hm-axis {
    font-size: 10px;
    fill: var(--muted);
}

.hm-axis-y {
    font-size: 9.5px;
    fill: var(--muted);
    opacity: 0.75;
}

.hm-grid {
    stroke: var(--line);
    stroke-width: 1;
    opacity: 0.35;
}

/* crosshair: styled guide + per-line dots + themed tooltip (foreignObject HTML),
   matching the single-position modal and the sparkline hover — not SVG <title>. */
.hm-cross-guide {
    stroke: var(--muted);
    stroke-width: 1;
    stroke-dasharray: 3 3;
    opacity: 0.7;
}

.hm-cross-dot {
    stroke: var(--panel-2);
    stroke-width: 1.5;
}

.hm-dot-return {
    fill: var(--gold);
}

.hm-dot-value {
    fill: var(--muted);
}

.hm-dot-income {
    fill: var(--green);
}

.hm-tip {
    font: 11px/1.4 inherit;
    background: var(--panel);
    border: 1px solid var(--line);
    border-radius: 7px;
    padding: 6px 8px;
    box-shadow: 0 4px 14px color-mix(in srgb, #000 35%, transparent);
}

.hm-tip-date {
    color: var(--muted);
    font-size: 10.5px;
    margin-bottom: 4px;
}

.hm-tip-row {
    display: flex;
    justify-content: space-between;
    gap: 10px;
}

.hm-tip-k {
    font-size: 10.5px;
}

.hm-tip-k-return {
    color: var(--gold);
}

.hm-tip-k-value {
    color: var(--muted);
}

.hm-tip-k-income {
    color: var(--green);
}

.hm-tip-k-earned {
    color: #D9A441;
}

.hm-tip-earned-v {
    font-size: 10.5px;
}

.hm-tip-k-corr {
    color: #85B7EB;
}

.hm-tip-corr-val {
    color: #85B7EB;
}

.hm-tip-corr-muted {
    color: var(--muted);
    font-weight: 500;
    font-variant-numeric: normal;
}

.hm-tip-v {
    color: var(--text);
    font-variant-numeric: tabular-nums;
    font-weight: 600;
}

.hm-tip-range {
    color: var(--muted);
    font-size: 10px;
    margin-top: 4px;
    opacity: 0.85;
}

.hm-legend {
    display: flex;
    gap: 14px;
    margin-top: 6px;
    font-size: 10.5px;
    flex-wrap: wrap;
    align-items: center;
}

.hm-key {
    display: inline-flex;
    align-items: center;
    gap: 5px;
}

.hm-key::before {
    content: '';
    width: 12px;
    height: 2px;
    display: inline-block;
}

.hm-key-return::before {
    background: var(--gold);
}

.hm-key-value::before {
    background: var(--muted);
}

.hm-key-fee::before {
    background: var(--green);
}

.hm-key-proj::before {
    background: var(--green);
    opacity: 0.6;
    height: 0;
    border-top: 1.5px dotted var(--green);
}

.hm-key-proj {
    opacity: 0.8;
}

.hm-key-in::before {
    content: none;
}

.hm-key-in {
    color: var(--green);
}

.hm-key em {
    font-style: normal;
    opacity: 0.7;
}

.hm-facts {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(130px, 1fr));
    gap: 10px 16px;
    margin-top: 14px;
}

.hm-fact {
    display: flex;
    flex-direction: column;
    gap: 1px;
}

.hm-fact-label {
    font-size: 10px;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--muted);
}

.hm-fact strong {
    font-size: 15px;
}

.hm-fact strong.pos {
    color: var(--green);
}

.hm-fact strong.neg {
    color: var(--red);
}

.hm-fact .sub {
    font-size: 10.5px;
    color: var(--muted);
}

.hm-note {
    margin-top: 14px;
    font-size: 10.5px;
    line-height: 1.5;
}

.hm-empty {
    padding: 30px 0;
    text-align: center;
}
</style>