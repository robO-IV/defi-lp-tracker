<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { LPPosition } from '../types/positions'
import { usePositionHistoryStore } from '../stores/positionHistoryStore'
import { useClaimsStore } from '../stores/claimsStore'
import { useRebalanceStore } from '../stores/rebalanceStore'
import { useCorrelationStore } from '../stores/correlationStore'
import type { TrendWindow } from '../services/correlationService'
import { divergenceLossFromPrices, totalPnl, classifyPair } from '../services/rebalanceMath'
import { tickToPrice } from '../services/positionCalculator'
import ExpandedChart, { type ExpandedPoint } from './ExpandedChart.vue'
import { fmtBreakevenLabel } from '../utils/forecast'

/**
 * PositionHistoryModal — the sparkline's "expand". A focused overlay for ONE
 * position: value + unclaimed-fees over time (two lines, shared UTC-daily axis,
 * in-range day markers) plus the reported history facts. Plots chartSeriesFor()
 * — one objective point per UTC day, Pi-preferred, manual filling gaps — so the
 * line is regular, not the lumpy every-refresh set.
 *
 * All REPORTED history (what happened), never projected. Dates are UTC (the
 * series is UTC-bucketed to match the Pi), so labels agree with the buckets.
 * Dependency-free inline SVG (house style), aria-label not SVG <title>.
 */
const props = withDefaults(defineProps<{ position: LPPosition; showCorrelation?: boolean }>(), {
    showCorrelation: true,
})
const emit = defineEmits<{ (e: 'close'): void }>()

const history = usePositionHistoryStore()
const claims = useClaimsStore()
const rebalance = useRebalanceStore()
const p = computed(() => props.position)

const series = computed(() => history.chartSeriesFor(p.value.chain, p.value.id))

// Manual claim entries for this position (browser-only ledger). ts is in MILLIS
// (claimsStore convention) — convert to seconds to compare against snapshot ts.
// A claim is just realized income — it carries no fee/emission kind, so it folds
// into the COMBINED unclaimed-income total below, never specifically into fees.
// (Nudging a claim into the fee bucket made an emissions-only pool look like it
// earned fee APR — which it doesn't.)
const claimEntries = computed(() =>
    (claims.entriesFor(p.value.chain, p.value.id) ?? []).map((e) => ({ tsSec: e.ts / 1000, usd: e.usd })),
)
// CUMULATIVE income earned as of a day's timestamp = everything still unclaimed
// that day (fees + emissions, valued equally in USD) + everything harvested by
// then. A harvest moves value unclaimed→claimed, so the sum doesn't dip — no
// post-harvest cliff. Best-effort (ledger is browser-only; the Pi can't know your
// harvests, so this folding happens here at display time). We read the unclaimed
// total as fees+emissions so an emissions-only pool charts honestly and a claim
// is never mis-attributed to fees.
function cumulativeIncomeAt(snapTs: number, unclaimedTotal: number): number {
    let claimedByThen = 0
    for (const c of claimEntries.value) if (c.tsSec <= snapTs) claimedByThen += c.usd
    return unclaimedTotal + claimedByThen
}
const pairLabel = computed(() => `${p.value.pool.token0.symbol} / ${p.value.pool.token1.symbol}`)

// ── formatters (UTC dates — the series is UTC-bucketed) ──
const fmtUsd = (n: number | null | undefined) =>
    n == null ? '—' : n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: n >= 1000 ? 0 : 2 })
const fmtDay = (ts: number) => new Date(ts * 1000).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })
const fmtPct = (f: number | null) => (f == null ? '—' : (f >= 0 ? '+' : '') + (f * 100).toFixed(1) + '%')

// ── chart geometry: TWO stacked panels sharing one UTC x-axis ──
// PRIMARY (top): the capital story in dollars — value (liquidity) and total
//   return (value + cumulative income), with a dotted breakeven line at principal.
//   Profitable when total-return rides above breakeven.
// SECONDARY (bottom): the income engine on its own small scale — cumulative income
//   plus a dotted forward projection at the current run-rate. This accrual is what
//   lifts total-return above value up top.
// Both y-axes ZOOM to their data (so trend fills the height) but the zoom is
// SOFTENED: a padding floor + a minimum visible dollar range keep a few-dollar
// wiggle on a ~$1,200 position reading as small, not stretched into a cliff.
const W = 640
// PAD_R leaves room for the correlation overlay's secondary right axis (−1..1
// labels drawn at plotRight+4, text-anchor start). The overlay is default-on, so
// the gutter is always reserved — this keeps the axis labels from clipping off the
// right edge regardless of toggle state.
const PAD_L = 52, PAD_R = 34
const plotW = W - PAD_L - PAD_R
// top panel
const TOP_T = 14, TOP_H = 150
// bottom panel (gap between)
const BOT_T = TOP_T + TOP_H + 30, BOT_H = 70
const H = BOT_T + BOT_H + 24 // room for the x-axis labels under the bottom panel

const PAD_FRAC = 0.28      // 28% headroom/footroom — generous, so noise isn't a cliff
const MIN_SPAN_FRAC = 0.04 // min visible range = 4% of the band's magnitude…
const MIN_SPAN_ABS = 5     // …but never tighter than $5, so tiny moves stay small

// Padded [min,max] for a series, with a softened floor. A nearly-flat series is
// given a band sized to its own magnitude (not a hairline) so it reads as "barely
// moved," and every range gets at least PAD_FRAC headroom.
function rangeFor(vals: number[], extra: number[] = []): { min: number; max: number } {
    const all = [...vals, ...extra]
    if (all.length === 0) return { min: 0, max: 1 }
    let lo = Math.min(...all), hi = Math.max(...all)
    const magnitude = Math.max(Math.abs(hi), Math.abs(lo), 1)
    const minSpan = Math.max(magnitude * MIN_SPAN_FRAC, MIN_SPAN_ABS)
    let span = hi - lo
    if (span < minSpan) {               // too tight → widen symmetrically to the floor
        const mid = (hi + lo) / 2
        lo = mid - minSpan / 2
        hi = mid + minSpan / 2
        span = minSpan
    }
    const pad = span * PAD_FRAC
    return { min: lo - pad, max: hi + pad }
}
// x maps over the FULL timeline incl. projected days (projDays extends the axis).
function xAt(i: number, n: number, projDays = 0): number {
    const total = (n - 1) + projDays
    if (total <= 0) return PAD_L + plotW / 2
    return PAD_L + (i / total) * plotW
}
// y within a given panel (top/bottom) for value v in range r.
function yInPanel(v: number, r: { min: number; max: number }, top: number, h: number): number {
    const span = r.max - r.min || 1
    return top + h - ((v - r.min) / span) * h
}
function polyline(pts: { i: number; v: number }[], n: number, r: { min: number; max: number }, top: number, h: number, projDays = 0): string {
    return pts.map((p) => `${xAt(p.i, n, projDays).toFixed(1)},${yInPanel(p.v, r, top, h).toFixed(1)}`).join(' ')
}

const chart = computed(() => {
    const s = series.value
    if (s.length === 0) return null
    const n = s.length
    const values = s.map((x) => x.valueUsd)
    // CUMULATIVE income (unclaimed fees + emissions that day + harvested by then) so
    // a harvest doesn't read as a crash. Rises monotonically. Fees and emissions are
    // summed (valued equally) so an emissions-only pool charts honestly.
    const income = s.map((x) => cumulativeIncomeAt(x.ts, x.unclaimedFeesUsd + (x.unclaimedEmissionsUsd ?? 0)))
    // PER-DAY ACCRUAL (the stacked bars under the cumulative line) — how much income
    // CAME IN each day, split by engine so a big fee day reads apart from a big
    // emissions day. Each segment is max(0, Δunclaimed) for its source: a harvest drops
    // unclaimed→locked value, so the clamp reads that as "no new accrual," never a
    // negative cliff — claims cross into realized value, they're not punished. Height
    // encodes magnitude; width is one constant day-slot. Day 0 seeds from its own
    // standing unclaimed (best-effort; no prior day to diff against).
    const feeAccrual = s.map((x, i) =>
        i === 0 ? Math.max(0, x.unclaimedFeesUsd) : Math.max(0, x.unclaimedFeesUsd - s[i - 1].unclaimedFeesUsd))
    const emAccrual = s.map((x, i) =>
        i === 0 ? Math.max(0, x.unclaimedEmissionsUsd ?? 0) : Math.max(0, (x.unclaimedEmissionsUsd ?? 0) - (s[i - 1].unclaimedEmissionsUsd ?? 0)))
    // TOTAL RETURN = liquidity value + everything earned. Rides above value; the gap
    // between the two lines IS your cumulative earnings.
    const totalRet = s.map((x, i) => x.valueUsd + income[i])
    // BREAKEVEN = principal (entry capital). Profitable when total-return > this.
    const principal = s[s.length - 1].principalUsd ?? null

    // ── PRIMARY panel range: value + total-return + the breakeven line all share it,
    // so breakeven is always visible even if both lines sit above or below it. The
    // lineage target (principal + carried loss) sits above principal, so fold it in too
    // or the target line + recovery rays would clip off the top of the panel.
    const topExtra = principal != null ? [principal] : []
    if (principal != null) {
        const evs = rebalance.lineageInto(p.value.chain, p.value.id)
        if (evs.length > 0) {
            const rec = rebalance.recoveryFor(p.value.chain, p.value.id, ownTotalReturnUsd.value)
            if (rec && !rec.recovered) topExtra.push(principal + rec.targetUsd)
        }
    }
    const topR = rangeFor([...values, ...totalRet], topExtra)

    // ── SECONDARY panel: cumulative income + a forward projection at run-rate.
    const rr = history.runRateFor(p.value.chain, p.value.id, principal, 0)
    const lastIncome = income[income.length - 1]
    const lastTs = s[s.length - 1].ts
    // project ~ the span of history forward (min 3d, max 14d) so the dotted line has
    // visible reach without dominating. Daily rate from the "since active" run-rate.
    let projDays = 0
    let projLine = ''
    let projEndLabel = ''
    if (rr && rr.annualUsd > 0) {
        const histDays = Math.max(1, (lastTs - s[0].ts) / 86400)
        projDays = Math.min(14, Math.max(3, Math.round(histDays)))
        const dailyRate = rr.annualUsd / 365
        const projEnd = lastIncome + dailyRate * projDays
        // two points: last actual income → projected end (placed projDays beyond last)
        const incRproj = rangeFor([...income, projEnd]) // widen bottom range to fit forecast
        projLine = polyline(
            [{ i: n - 1, v: lastIncome }, { i: (n - 1) + projDays, v: projEnd }],
            n, incRproj, BOT_T, BOT_H, projDays,
        )
        projEndLabel = fmtUsd(projEnd)
        // income line must share the SAME range as the projection so they align
        return buildReturn(s, n, values, income, totalRet, feeAccrual, emAccrual, topR, incRproj, principal, projDays, projLine, projEndLabel, rr)
    }
    // no projection (not unlocked / no run-rate): income on its own padded range
    const incR = rangeFor(income)
    return buildReturn(s, n, values, income, totalRet, feeAccrual, emAccrual, topR, incR, principal, 0, '', '', null)
})

// Assembles the chart payload. Split out so the projection/no-projection branches
// share one return shape (keeps the template's bindings identical either way).
function buildReturn(
    s: typeof series.value, n: number,
    values: number[], income: number[], totalRet: number[],
    feeAccrual: number[], emAccrual: number[],
    topR: { min: number; max: number }, incR: { min: number; max: number },
    principal: number | null, projDays: number, projLine: string, projEndLabel: string,
    rr: ReturnType<typeof history.runRateFor>,
) {
    const breakevenY = principal != null ? yInPanel(principal, topR, TOP_T, TOP_H) : null

    // ── per-day accrual bars (fees + emissions stacked), own scale ──────────────
    // Bars = daily inflow (a flow); the income line = cumulative earned (a stock). They
    // share the x-axis but NOT the y-scale: bars are anchored at the panel floor and
    // scaled to the tallest earning day, so the smallest days still read. One clamped
    // outlier day won't flatten the rest — we scale to a robust peak (the 95th-pct day,
    // but never below the 2nd-largest) so a single spike is clipped, not dominant.
    const dayTotals = feeAccrual.map((f, i) => f + emAccrual[i])
    const sorted = [...dayTotals].filter((v) => v > 0).sort((a, b) => a - b)
    let barPeak = 0
    if (sorted.length) {
        const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))]
        const second = sorted.length >= 2 ? sorted[sorted.length - 2] : sorted[sorted.length - 1]
        barPeak = Math.max(p95, second, sorted[0]) // never 0 when any day earned
    }
    const BOT_BOTTOM = BOT_T + BOT_H
    // bar width = 70% of a day-slot (the real-history slots only, projection excluded)
    const slot = n > 1 ? (xAt(1, n, projDays) - xAt(0, n, projDays)) : plotW
    const barW = Math.max(1.5, Math.min(slot * 0.7, 10))
    const barH = (usd: number) => (barPeak > 0 ? Math.min(BOT_H, (usd / barPeak) * BOT_H) : 0)
    const incomeBars = s.map((_x, i) => {
        const fee = feeAccrual[i], em = emAccrual[i]
        const feeH = barH(fee), emH = barH(em)
        // stack emissions on top of fees, both growing UP from the panel floor; clip the
        // combined height to the panel so a clamped total never overflows.
        const totalH = Math.min(BOT_H, feeH + emH)
        const fH = Math.min(feeH, totalH)
        const eH = totalH - fH
        const cx = xAt(i, n, projDays)
        return {
            x: cx - barW / 2, w: barW,
            feeY: BOT_BOTTOM - fH, feeH: fH,
            emY: BOT_BOTTOM - fH - eH, emH: eH,
            hasBar: (fee + em) > 0,
        }
    })

    return {
        incomeBars,
        // per-day accrual + timestamps, exposed so the crosshair can compute a trailing
        // running-average income rate over a selectable window without rebuilding the chart.
        dayTotals,
        tsArr: s.map((x) => x.ts),
        cumIncome: income,
        // top panel
        valueLine: polyline(values.map((v, i) => ({ i, v })), n, topR, TOP_T, TOP_H, projDays),
        returnLine: polyline(totalRet.map((v, i) => ({ i, v })), n, topR, TOP_T, TOP_H, projDays),
        breakevenY,
        breakevenLabel: principal != null ? fmtUsd(principal) : '',
        topMaxLabel: fmtUsd(topR.max), topMinLabel: fmtUsd(topR.min),
        topMaxY: TOP_T + 3, topMinY: TOP_T + TOP_H,
        // bottom panel
        incomeLine: polyline(income.map((v, i) => ({ i, v })), n, incR, BOT_T, BOT_H, projDays),
        projLine, projEndLabel, hasProj: projLine !== '',
        projRateLabel: rr ? `${fmtUsd(rr.monthlyUsd)}/mo at current rate` : '',
        botMaxLabel: fmtUsd(incR.max), botMinLabel: fmtUsd(Math.max(0, incR.min)),
        botTop: BOT_T, botBottom: BOT_T + BOT_H,
        incomePeakLabel: fmtUsd(Math.max(...income)),
        // shared x-axis geometry
        plotLeft: PAD_L, plotRight: W - PAD_R,
        // exposed so the recovery-projection computed can draw top-panel SMAs/rays in the
        // exact same range + x-extent as the return line (otherwise they'd misalign)
        topRange: topR, projDays,
        // in-range day dots ride the VALUE line in the top panel
        dots: s.map((x, i) => ({
            x: xAt(i, n, projDays),
            y: yInPanel(x.valueUsd, topR, TOP_T, TOP_H),
            inRange: x.inRange,
            pi: x.source === 'pi',
            label: `${fmtDay(x.ts)}: ${fmtUsd(x.valueUsd)}${x.inRange ? ' · in range' : ' · out'}${x.source === 'pi' ? '' : ' · manual'}`,
        })),
        // HOVER points — one per real history day (projection days excluded). Each
        // carries the x and the y of all three lines in their own panels, plus
        // pre-formatted labels so the crosshair tooltip does no arithmetic.
        hoverPts: s.map((x, i) => ({
            x: xAt(i, n, projDays),
            ts: x.ts,
            dateLabel: fmtDay(x.ts),
            srcLabel: x.source === 'pi' ? 'daily' : 'manual',
            inRange: x.inRange,
            valueY: yInPanel(values[i], topR, TOP_T, TOP_H),
            returnY: yInPanel(totalRet[i], topR, TOP_T, TOP_H),
            incomeY: yInPanel(income[i], incR, BOT_T, BOT_H),
            valueLabel: fmtUsd(values[i]),
            returnLabel: fmtUsd(totalRet[i]),
            incomeLabel: fmtUsd(income[i]),
            // the day's inflow (what the bars show), split when both engines earned, so the
            // crosshair explains a tall bar. Built here as a finished string (never in the
            // template — a multiline interpolation with literals trips the SFC parser).
            earnedLabel: earnedDayLabel(feeAccrual[i], emAccrual[i]),
        })),
        first: s[0], last: s[s.length - 1],
    }
}

// day-accrual label for the crosshair: "$X" when one source, "$X fee · $Y rwd" when
// both, "—" when nothing accrued that day (a flat/harvest day reads honestly).
function earnedDayLabel(fee: number, em: number): string {
    const f = fee > 0, e = em > 0
    if (f && e) return `${fmtUsd(fee)} fee · ${fmtUsd(em)} rwd`
    if (f) return `${fmtUsd(fee)} fee`
    if (e) return `${fmtUsd(em)} rwd`
    return '—'
}

// ════════════════════════════════════════════════════════════════════════════════
// RECOVERY / BREAKEVEN PROJECTION (top panel) — trailing SMAs of total-return drawn
// over history, each continued forward as a dashed ray toward the breakeven target(s),
// with forecast dates in a caption. Reported history + explicitly-projected forward,
// per the projection-vs-reporting rule.
//
// Targets, both in the SAME absolute-dollar scale as the total-return line:
//   • principal breakeven — total return reaches principal (position whole on its own).
//   • lineage target = principal + carriedLoss — total return has climbed the carried
//     loss above principal (the lineage is paid back). Sits above principal breakeven
//     by exactly the carried amount; only present when the position has lineage.
//
// Adaptive window set by history age (Rob's rule):
//   <7d  → ONE line: cumulative "so far" (no SMA window yet, just the trajectory).
//   7–30d → TWO lines: 7d + 14d.
//   >30d → THREE lines: 7d + 30d + cumulative (14d retires; cumulative earns the 3rd).
// Each line: trailing SMA over history (reactive to slow/speed) + forward ray at that
// window's run-rate daily income (value held flat — we don't model price).
const MAX_PROJ_DAYS = 3650 // cap the forecast horizon (flat slope → no absurd date)

const recoveryProjection = computed(() => {
    const c = chart.value
    const s = series.value
    if (!c || s.length < 2) return null
    const principal = s[s.length - 1].principalUsd ?? null
    if (principal == null) return null

    const n = s.length
    const tsSec = s.map((x) => x.ts)
    // same total-return basis as the chart's returnLine (value + cumulative income)
    const totalRet = s.map((x) => x.valueUsd + cumulativeIncomeAt(x.ts, x.unclaimedFeesUsd + (x.unclaimedEmissionsUsd ?? 0)))
    const histDays = Math.max(0.1, (tsSec[n - 1] - tsSec[0]) / 86400)
    const lastRet = totalRet[n - 1]
    const lastTs = tsSec[n - 1]

    // targets in top-panel dollars
    const principalTarget = principal
    const lineageTargetUsd = lineage.value && !lineage.value.recovered
        ? principal + (rebalance.recoveryFor(p.value.chain, p.value.id, ownTotalReturnUsd.value)?.targetUsd ?? 0)
        : null

    // ONE ray on the chart: cumulative — lifetime income ÷ age, the position's sustained
    // pace and the confident "where I'm headed" anchor (matches the "since active"
    // run-rate). A second 7d window is kept for the FORECAST CAPTION only (numbers, no
    // line): on a lineage position both rays are shallow and far-out, so a second line
    // overlaps the first — but the 7d date is still useful as a recent-pace read. `drawn`
    // gates whether a window renders a ray; both appear in the caption.
    type Win = { days: number; key: '7d' | 'cumulative'; label: string; drawn: boolean }
    const windows: Win[] = histDays < 7
        ? [{ days: 0, key: 'cumulative', label: 'so far', drawn: true }]
        : [
            { days: 0, key: 'cumulative', label: 'cumulative', drawn: true },
            { days: 7, key: '7d', label: '7d', drawn: false },
        ]

    // The ray's target is the FARTHEST relevant line (lineage if present, else
    // principal) — that's the one the recovery journey actually aims at.
    const rayTarget = lineageTargetUsd ?? principalTarget
    const projDays = c.projDays // forward x-extent shared with the chart (capped horizon)

    const lines = windows.map((w) => {
        // forward ray from TODAY's actual total return, sloped at this window's run-rate
        // daily income (return grows by income; value held flat — we don't model price).
        const rr = history.runRateFor(p.value.chain, p.value.id, principal, w.days)
        const dailyIncome = rr && rr.annualUsd > 0 ? rr.annualUsd / 365 : 0

        // days to reach the target at this slope (null if flat/unreachable, 0 if already there)
        const daysToTarget = dailyIncome <= 0
            ? null
            : rayTarget - lastRet <= 0 ? 0 : (rayTarget - lastRet) / dailyIncome
        // uniform "~Mon 'YY · ~Nd" label (date + duration), shared across all surfaces.
        const etaLabel = daysToTarget == null ? ''
            : daysToTarget > MAX_PROJ_DAYS ? ''
                : fmtBreakevenLabel(daysToTarget, lastTs)

        // The ray is drawn over the CAPPED horizon (projDays). If the target is within the
        // horizon, stop the ray AT the crossing (lands on the target line with a dot). If
        // it's beyond, draw the full horizon and carry a "→ <date>" marker at the ray end
        // pointing onward. This fixes the "running off to nowhere" read: the ray either
        // lands on the target or is explicitly labeled with where it's heading.
        let rayEndDays = projDays
        let landsOnTarget = false
        if (daysToTarget != null && daysToTarget > 0 && daysToTarget <= projDays) {
            rayEndDays = daysToTarget
            landsOnTarget = true
        }
        const rayEndV = dailyIncome > 0 ? lastRet + dailyIncome * rayEndDays : lastRet
        const hasRay = dailyIncome > 0 && projDays > 0
        const rayLine = hasRay
            ? polyline([{ i: n - 1, v: lastRet }, { i: (n - 1) + rayEndDays, v: rayEndV }], n, c.topRange, TOP_T, TOP_H, projDays)
            : ''
        // end-point pixel coords for the label / crossing dot
        const endX = xAt((n - 1) + rayEndDays, n, projDays)
        const endY = yInPanel(rayEndV, c.topRange, TOP_T, TOP_H)

        return {
            key: w.key, label: w.label,
            // only a `drawn` window with a real ray renders on the chart; the other rides in
            // the caption only (its ETA still computed above).
            hasRay: hasRay && w.drawn,
            rayLine, endX, endY, landsOnTarget,
            etaLabel,
            endLabel: w.label, // on-chart tag is just the name; the date is in the caption
        }
    })

    // anti-overlap: when two ray labels would sit within LBL_MIN_GAP px vertically (far
    // targets → rays end at the same right-edge spot), nudge the lower ones down so the
    // "7d"/"14d" tags stack cleanly instead of printing on top of each other.
    const LBL_MIN_GAP = 11
    const drawn = [...lines].filter((l) => l.hasRay).sort((a, b) => a.endY - b.endY)
    const labelYs = new Map<string, number>()
    let prevY = -Infinity
    for (const l of drawn) {
        let y = l.endY - 5
        if (y - prevY < LBL_MIN_GAP) y = prevY + LBL_MIN_GAP
        labelYs.set(l.key, y)
        prevY = y
    }
    const linesWithLabel = lines.map((l) => ({ ...l, labelY: labelYs.get(l.key) ?? l.endY - 5 }))

    return {
        lines: linesWithLabel,
        hasLineage: lineageTargetUsd != null,
        targetLabelText: lineageTargetUsd != null ? 'lineage' : 'breakeven',
        principalY: yInPanel(principalTarget, c.topRange, TOP_T, TOP_H),
        lineageY: lineageTargetUsd != null ? yInPanel(lineageTargetUsd, c.topRange, TOP_T, TOP_H) : null,
        lineageTargetLabel: lineageTargetUsd != null ? fmtUsd(lineageTargetUsd) : '',
    }
})

// Forecast caption — per-window projected breakeven date(s), built as finished
// strings so the template stays free of multiline interpolation. Shows the lineage
// date when the position has lineage, else the own-principal date. Lines whose ray
// can't reach a target (flat/negative yield) are shown as "—".
const forecastCaption = computed(() => {
    const rp = recoveryProjection.value
    if (!rp) return null
    const items = rp.lines.map((ln) => ({ key: ln.key, label: ln.label, eta: ln.etaLabel || '—' }))
    return { toTarget: rp.targetLabelText, items }
})

// ── correlation OVERLAY ── the pair's rolling correlation on a secondary −1..1 right
// axis (auto-scaled), toggled. Same as the pair modal; a position uses its own pair's
// two tokens. Gated by the showCorrelation prop (hidden when this position is shown as
// part of a multi-position pair, where correlation belongs at the pair level).
// ── expanded (zoom-out) view ── default stays the tuned lifetime chart; expand opts
// into the wider today-centered market window (90d back / 45d forward, scrollable).
const expanded = ref(false)
const expandLabel = computed(() => (expanded.value ? 'Lifetime view' : 'Expand ↔'))
const expandedSeries = computed<ExpandedPoint[]>(() =>
    series.value.map((x) => ({
        ts: x.ts, valueUsd: x.valueUsd,
        unclaimedFeesUsd: x.unclaimedFeesUsd, unclaimedEmissionsUsd: x.unclaimedEmissionsUsd ?? 0,
        inRange: x.inRange,
    })))
const expandedPrincipal = computed(() => series.value.length ? (series.value[series.value.length - 1].principalUsd ?? null) : null)
const expandedRunRate = computed(() => {
    const rr = history.runRateFor(p.value.chain, p.value.id, expandedPrincipal.value, 0)
    return rr && rr.annualUsd > 0 ? { annualUsd: rr.annualUsd, monthlyUsd: rr.monthlyUsd } : null
})

// PRICE / NET mode band: the position's [tickLower, tickUpper] expressed as ratio price
// (token1 per token0, same orientation as the derived ratio stream), plus the current
// price from currentTick. Null when ticks are placeholders (restored pre-tick snapshot,
// lower===upper) or addresses are missing — price mode is then unavailable (toggle hidden).
const expandedRangeBand = computed(() => {
    const pos = p.value
    const d0 = pos.pool.token0.decimals, d1 = pos.pool.token1.decimals
    const tl = pos.tickLower, tu = pos.tickUpper, tc = pos.pool.currentTick
    if (tl === tu) return null // placeholder ticks → no meaningful band
    if (!pos.pool.token0.address || !pos.pool.token1.address) return null
    return {
        loP: tickToPrice(tl, d0, d1),
        hiP: tickToPrice(tu, d0, d1),
        currentP: tickToPrice(tc, d0, d1),
    }
})

const correlation = useCorrelationStore()
// correlation is shown only when the PARENT allows it (prop: hidden for a multi-position pair
// child) AND the pair isn't CASHFLOW (stable/volatile) — correlation is meaningless there, same
// rule as SummaryPanel's showCorr. This single flag drives every correlation surface + the
// ExpandedChart prop, so cashflow positions get price/net only.
const showCorr = computed(() =>
    props.showCorrelation && classifyPair(p.value.pool.token0.symbol, p.value.pool.token1.symbol) !== 'cashflow')
const corrOn = ref(false) // default OFF — correlation adds visual noise; opt in via the toggle
const corrWindow = ref<TrendWindow>(30)
const corrAddrs = computed(() => ({
    chain: p.value.chain, a: p.value.pool.token0.address, b: p.value.pool.token1.address,
}))
watch([corrOn, corrWindow, corrAddrs, showCorr], ([on, win, addrs, show]) => {
    if (on && show) correlation.ensureTrend(addrs.chain, addrs.a, addrs.b, win as TrendWindow)
}, { immediate: true })
const corrSeries = computed(() =>
    correlation.trendFor(corrAddrs.value.chain, corrAddrs.value.a, corrAddrs.value.b, corrWindow.value))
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
const corrLine = computed(() => {
    const c = chart.value, cs = corrSeries.value, sData = series.value
    if (!c || !cs || !cs.length || sData.length < 2) return ''
    const t0 = sData[0].ts, t1 = sData[sData.length - 1].ts, span = t1 - t0
    if (span <= 0) return ''
    const n = sData.length
    const pts: string[] = []
    for (const pt of cs) {
        const frac = (pt.ts - t0) / span
        if (frac < 0 || frac > 1) continue
        pts.push(`${xAt(frac * (n - 1), n, c.projDays).toFixed(1)},${corrY(pt.corr).toFixed(1)}`)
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

// ── crosshair hover ── a styled guide + per-line dots + a themed tooltip (NOT a
// native SVG <title>). On pointer move we map the mouse x (in viewBox units) to
// the nearest REAL history day, then read that day's pre-computed hoverPt. The
// guide spans both panels so one hover reports value, return AND income at once.
const hoverIdx = ref<number | null>(null)
const hovered = computed(() => {
    const c = chart.value
    if (!c || hoverIdx.value == null) return null
    return c.hoverPts[hoverIdx.value] ?? null
})

// ── current income RATE — ONE static figure, not a per-day crosshair value ──
// The trailing-window average daily accrual AS OF NOW (the window matures with age:
// <7d → since active, 7–14d → 7d, 14–30d → 14d, ≥30d → 30d). A 1–2 part read shown by
// the chart controls, e.g. "30d avg: $38/d · $1,140/mo". The crosshair shows the DAY's
// own earnings instead; cumulative keeps its line + an on-line hover label.
const historyDays = computed(() => {
    const c = chart.value
    if (!c || c.tsArr.length < 2) return 0
    return (c.tsArr[c.tsArr.length - 1] - c.tsArr[0]) / 86400
})
const currentIncomeRate = computed<{ windowLabel: string; rateLabel: string } | null>(() => {
    const c = chart.value
    if (!c) return null
    const totals = c.dayTotals
    const n = totals.length
    if (n === 0) return null
    const d = historyDays.value
    const w = d >= 30 ? 30 : d >= 14 ? 14 : d >= 7 ? 7 : 0  // maturing window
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
// cumulative total at the hovered day — the income line's own hover label (not a
// crosshair row). Rides the income curve.
const cumIncomeHover = computed(() => {
    const c = chart.value
    if (!c || hoverIdx.value == null) return null
    return fmtUsd(c.cumIncome[hoverIdx.value] ?? 0)
})
// correlation reading for the hovered day, grouped INTO the crosshair with the
// position's own value/return/income. Four honest states, never conflated:
//   • a number      — the rolling correlation at (nearest to) this day
//   • "building"     — pair resolved but no rolling point yet for this day (<10
//                      aligned return-days up to here; only on data-starved tokens)
//   • "pending"      — the trend fetch is still in flight
//   • "couldn't fetch" — the price fetch threw (a real failure, not a gate)
//   • "—"            — resolved but no value (flat/undefined series)
// Returns null when the overlay is toggled off → the row is omitted entirely.
const corrHover = computed<{ label: string; cls: string } | null>(() => {
    if (!(showCorr.value && corrOn.value)) return null
    const h = hovered.value
    if (!h) return null
    const a = corrAddrs.value
    const st = correlation.trendStateFor(a.chain, a.a, a.b, corrWindow.value)
    if (st === 'pending') return { label: 'pending', cls: 'hm-tip-corr-muted' }
    if (st === 'error') return { label: "couldn't fetch", cls: 'hm-tip-corr-muted' }
    const cs = corrSeries.value
    if (!cs || !cs.length) return { label: '—', cls: 'hm-tip-corr-muted' }
    // this day sits before the rolling series begins → not enough history yet here
    if (h.ts < cs[0].ts) return { label: 'building', cls: 'hm-tip-corr-muted' }
    // nearest trend point to the hovered day
    let best = cs[0], bestD = Math.abs(cs[0].ts - h.ts)
    for (const pt of cs) {
        const d = Math.abs(pt.ts - h.ts)
        if (d < bestD) { bestD = d; best = pt }
    }
    if (best.corr == null || Number.isNaN(best.corr)) return { label: '—', cls: 'hm-tip-corr-muted' }
    const v = best.corr
    return { label: (v >= 0 ? '+' : '') + v.toFixed(2), cls: 'hm-tip-corr-val' }
})
// tooltip x sits beside the guide but flips to the left near the right edge so it
// never spills past the plot. Width is a fixed estimate (the box is min-width-ish).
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
    const mx = ((e.clientX - rect.left) / rect.width) * W // client px → viewBox units
    // nearest real-history day by x (ignore projected tail)
    let best = 0, bestD = Infinity
    for (let i = 0; i < c.hoverPts.length; i++) {
        const d = Math.abs(c.hoverPts[i].x - mx)
        if (d < bestD) { bestD = d; best = i }
    }
    hoverIdx.value = best
}
function onChartLeave() { hoverIdx.value = null }

// ── reported facts (from the latest charted point) ──
const facts = computed(() => {
    const s = series.value
    if (s.length === 0) return null
    const last = s[s.length - 1]
    const inRangeDays = s.filter((x) => x.inRange).length
    const totalDays = s.length
    const piCount = s.filter((x) => x.source === 'pi').length
    let entryPairPrice: number | null = null
    if (last.entryValue0Usd != null && last.entryValue1Usd != null &&
        last.depositedToken0 != null && last.depositedToken0 > 0 &&
        last.depositedToken1 != null && last.depositedToken1 > 0) {
        const p0 = last.entryValue0Usd / last.depositedToken0
        const p1 = last.entryValue1Usd / last.depositedToken1
        if (p1 > 0) entryPairPrice = p0 / p1
    }
    const driftPct = entryPairPrice != null && last.pairPrice != null && entryPairPrice > 0
        ? last.pairPrice / entryPairPrice - 1 : null
    const ilFrac = entryPairPrice != null && last.pairPrice != null
        ? divergenceLossFromPrices(entryPairPrice, last.pairPrice) : null
    const pnl = last.principalUsd != null && last.valueUsd != null
        ? totalPnl(last.principalUsd, last.valueUsd) : null
    const inRangePct = totalDays > 0 ? inRangeDays / totalDays : null
    // pre-format display strings here so the template does NO nullable arithmetic
    // (strict Volar won't carry v-if narrowing into nested interpolations reliably).
    return {
        inRangeDays, totalDays, piCount, manualCount: totalDays - piCount,
        inRangeLabel: `${inRangeDays}/${totalDays} days`,
        inRangePctLabel: inRangePct != null ? `${(inRangePct * 100).toFixed(0)}% of logged days` : '',
        driftLabel: driftPct != null ? fmtPct(driftPct) : null,
        ilLabel: ilFrac != null ? `${(ilFrac * 100).toFixed(2)}%` : null,
        ilNeg: ilFrac != null && ilFrac < 0,
        pnlLabel: pnl && pnl.pct != null ? fmtPct(pnl.pct) : null,
        pnlNeg: pnl != null && pnl.abs < 0,
        pnlPos: pnl != null && pnl.abs >= 0,
        sourceLabel: `${piCount} daily · ${totalDays - piCount} manual`,
        lastValueLabel: fmtUsd(last.valueUsd),
        // unclaimed income breakdown — name only the streams that are actually
        // nonzero so an emissions-only pool reads "emissions", not "$0 fees".
        lastIncomeLabel: unclaimedIncomeLabel(last.unclaimedFeesUsd, last.unclaimedEmissionsUsd ?? 0),
    }
})

// Builds the "unclaimed …" subline for the Value-now fact. Shows whichever of
// fees / emissions is nonzero; both if both; falls back to "$0" when neither.
function unclaimedIncomeLabel(feesUsd: number, emisUsd: number): string {
    const parts: string[] = []
    if (feesUsd > 0.005) parts.push(`fees ${fmtUsd(feesUsd)}`)
    if (emisUsd > 0.005) parts.push(`emissions ${fmtUsd(emisUsd)}`)
    return parts.length ? parts.join(' · ') : 'none'
}

// ── LINEAGE ── the holistic breakeven across this position's funding rebalances.
// This position's OWN total return = unclaimed fees + rewards + logged claims +
// capital P&L (same formula as the card). The lineage's holistic debt is the sum
// of carried returns into this position (one hop back — each source's exit total
// return already absorbs its own ancestry). Holistic recovery = this total return
// vs that debt. Distinct from the position's own breakeven: this asks whether the
// whole rebalance journey has returned to even.
const ownTotalReturnUsd = computed(() => {
    const unclaimedFees = p.value.fees?.totalUsd ?? 0
    const rewards = (p.value.rewards ?? []).reduce((sum, r) => sum + (r.usd ?? 0), 0)
    const claimed = claims.totalFor(p.value.chain, p.value.id)
    const pnl = (p.value.currentValueUsd != null && p.value.principalUsd != null)
        ? p.value.currentValueUsd - p.value.principalUsd : 0
    return unclaimedFees + rewards + claimed + pnl
})
const lineageEvents = computed(() => rebalance.lineageInto(p.value.chain, p.value.id))
const lineage = computed(() => {
    const evs = lineageEvents.value
    if (evs.length === 0) return null
    const rec = rebalance.recoveryFor(p.value.chain, p.value.id, ownTotalReturnUsd.value)
    // the bricks (1 gen back): each funding source with pair · category · #id · exited
    // date · THIS position's carried slice of it. From the store getter so the slice
    // respects the target's share% (a source split across targets shows only our slice).
    const srcRows = rebalance.lineageSourcesInto(p.value.chain, p.value.id)
    const bricks = srcRows.map((src) => ({
        pairLabel: src.pairLabel,
        categoryLabel: src.categoryLabel,
        tokenId: src.tokenId,
        date: fmtDay(src.exitTs / 1000),
        sliceLabel: `${src.carriedSliceUsd >= 0 ? '+' : '−'}${fmtUsd(Math.abs(src.carriedSliceUsd))}`,
        sliceNeg: src.carriedSliceUsd < 0,
    }))
    // carried = THIS position's summed slices (not the events' totals) — the real debt
    // this position inherited. rec.carriedReturnUsd already computes it per-slice.
    const carried = rec ? rec.carriedReturnUsd : rebalance.carriedReturnInto(p.value.chain, p.value.id)
    const pct = rec && rec.targetUsd > 0 ? Math.min(100, (rec.recoveredUsd / rec.targetUsd) * 100) : 100
    return {
        bricks,
        deployedUsd: evs.reduce((sum, e) => sum + e.deployedUsd, 0),
        carriedLabel: `${carried >= 0 ? '+' : '−'}${fmtUsd(Math.abs(carried))}`,
        carriedNeg: carried < 0,
        ownReturnLabel: `${ownTotalReturnUsd.value >= 0 ? '+' : '−'}${fmtUsd(Math.abs(ownTotalReturnUsd.value))}`,
        // recovery (only when underwater)
        hasDebt: rec != null,
        recoveredLabel: rec ? fmtUsd(rec.recoveredUsd) : '',
        targetLabel: rec ? fmtUsd(rec.targetUsd) : '',
        remainingLabel: rec ? fmtUsd(rec.remainingUsd) : '',
        recovered: rec ? rec.recovered : true,
        pct,
        pctLabel: `${pct.toFixed(0)}%`,
    }
})
</script>

<template>
    <div class="hm-backdrop" @click.self="emit('close')">
        <div class="hm-panel" role="dialog" aria-modal="true" :aria-label="`${pairLabel} history`">
            <header class="hm-head">
                <div>
                    <strong>{{ pairLabel }}</strong>
                    <span class="subtle num"> #{{ p.id }}</span>
                </div>
                <div class="hm-head-actions">
                    <button class="hm-expand" :class="{ on: expanded }" @click="expanded = !expanded">{{ expandLabel
                        }}</button>
                    <button class="hm-close" @click="emit('close')" aria-label="Close">✕</button>
                </div>
            </header>

            <!-- expanded zoom-out view: wider today-centered market window (scrollable) -->
            <ExpandedChart v-if="expanded && expandedSeries.length" :series="expandedSeries"
                :principal="expandedPrincipal" :tokens="corrAddrs" :claim-ts-usd="claimEntries"
                :run-rate="expandedRunRate" :show-correlation="showCorr" :range-band="expandedRangeBand" />

            <template v-else-if="chart && facts">
                <svg :viewBox="`0 0 ${W} ${H}`" width="100%" :height="H" class="hm-svg" role="img"
                    :aria-label="`${pairLabel} total return and income over ${facts.totalDays} days`"
                    @mousemove="onChartMove" @mouseleave="onChartLeave">
                    <!-- ── PRIMARY panel: value, total return, breakeven ── -->
                    <!-- panel frame (faint top & bottom rules) -->
                    <line :x1="chart.plotLeft" :y1="chart.topMaxY" :x2="chart.plotRight" :y2="chart.topMaxY"
                        class="hm-grid" />
                    <line :x1="chart.plotLeft" :y1="chart.topMinY" :x2="chart.plotRight" :y2="chart.topMinY"
                        class="hm-grid" />
                    <text :x="chart.plotLeft - 6" :y="chart.topMaxY + 3" text-anchor="end" class="hm-axis-y">{{
                        chart.topMaxLabel }}</text>
                    <text :x="chart.plotLeft - 6" :y="chart.topMinY" text-anchor="end" class="hm-axis-y">{{
                        chart.topMinLabel }}</text>
                    <!-- breakeven (principal): profitable when total-return rides above this -->
                    <template v-if="chart.breakevenY != null">
                        <line :x1="chart.plotLeft" :y1="chart.breakevenY" :x2="chart.plotRight" :y2="chart.breakevenY"
                            class="hm-breakeven" />
                        <text :x="chart.plotLeft + 4" :y="chart.breakevenY - 4" text-anchor="start"
                            class="hm-breakeven-label">breakeven {{ chart.breakevenLabel }}</text>
                    </template>
                    <!-- ── recovery / breakeven projection ── lineage target line (principal +
               carried loss) + one forward ray per window toward the target. Each ray
               either LANDS on the target (dot + date near it) or, if the target is
               beyond the capped horizon, ends with a "window → date" marker pointing
               onward. Drawn under the actual return line so it stays on top. Target
               labels sit on the LEFT to avoid colliding with the lines on the right. -->
                    <template v-if="recoveryProjection">
                        <template v-if="recoveryProjection.lineageY != null">
                            <line :x1="chart.plotLeft" :y1="recoveryProjection.lineageY" :x2="chart.plotRight"
                                :y2="recoveryProjection.lineageY" class="hm-lineage-target" />
                            <text :x="chart.plotLeft + 4" :y="recoveryProjection.lineageY - 4" text-anchor="start"
                                class="hm-lineage-label">lineage {{ recoveryProjection.lineageTargetLabel }}</text>
                        </template>
                        <template v-for="ln in recoveryProjection.lines" :key="ln.key">
                            <polyline v-if="ln.hasRay" :points="ln.rayLine" class="hm-ray"
                                :class="`hm-ray-${ln.key}`" />
                            <circle v-if="ln.hasRay && ln.landsOnTarget" :cx="ln.endX" :cy="ln.endY" r="3"
                                class="hm-ray-dot" :class="`hm-ray-${ln.key}`" />
                            <text v-if="ln.hasRay" :x="ln.endX - 3" :y="ln.labelY" text-anchor="end"
                                class="hm-ray-label" :class="`hm-ray-lbl-${ln.key}`">{{ ln.endLabel }}</text>
                        </template>
                    </template>
                    <polyline :points="chart.valueLine" class="hm-line-value" />
                    <polyline :points="chart.returnLine" class="hm-line-return" />
                    <circle v-for="(d, i) in chart.dots" :key="i" :cx="d.x" :cy="d.y" :r="d.pi ? 3 : 2.4"
                        :class="d.inRange ? 'hm-dot-in' : 'hm-dot-out'" :aria-label="d.label" />

                    <!-- correlation overlay + secondary right axis (−1..1, auto-scaled) -->
                    <template v-if="showCorr && corrOn && corrLine">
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
               height = that day's accrual. Drawn UNDER the cumulative line so the
               line stays legible on top. A flat/harvest day draws no bar. -->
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

                    <!-- ── crosshair (styled, not a native <title>): a dashed guide across
               both panels, a dot on each line, and a themed tooltip ── -->
                    <g v-if="hovered" class="hm-cross" aria-hidden="true">
                        <line :x1="hovered.x" :y1="chart.topMaxY" :x2="hovered.x" :y2="chart.botBottom"
                            class="hm-cross-guide" />
                        <circle :cx="hovered.x" :cy="hovered.returnY" r="3.5" class="hm-cross-dot hm-dot-return" />
                        <circle :cx="hovered.x" :cy="hovered.valueY" r="3.5" class="hm-cross-dot hm-dot-value" />
                        <circle :cx="hovered.x" :cy="hovered.incomeY" r="3.5" class="hm-cross-dot hm-dot-income" />
                        <!-- cumulative total on the income line itself (demoted from the crosshair
                 rows, which now show the income RATE). Small label riding the line. -->
                        <text v-if="cumIncomeHover" :x="hovered.x" :y="hovered.incomeY - 6"
                            :text-anchor="hovered.x > chart.plotRight - 60 ? 'end' : 'start'" class="hm-cum-label">{{
                            cumIncomeHover
                            }}</text>
                        <foreignObject :x="tipX" :y="TOP_T" :width="TIP_W" height="120" style="overflow: visible">
                            <div xmlns="http://www.w3.org/1999/xhtml" class="hm-tip">
                                <div class="hm-tip-date">{{ hovered.dateLabel }} <span class="hm-tip-src">{{
                                        hovered.srcLabel }}</span>
                                </div>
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
                    <span v-if="showCorr && corrOn" class="hm-key hm-key-corr">Correlation</span>
                    <span class="hm-basis">{{ facts.sourceLabel }}</span>
                </div>

                <!-- correlation overlay toggle + window selector -->
                <div v-if="showCorr" class="hm-corr-ctrl">
                    <button class="hm-corr-toggle" :class="{ on: corrOn }" @click="corrOn = !corrOn">{{ corrToggleLabel
                        }}</button>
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

                <!-- forecast caption: projected date each window reaches the target, at its
             current run-rate (income only — price moves can beat it) -->
                <div v-if="forecastCaption" class="hm-forecast subtle">
                    <span class="hm-forecast-label">Projected {{ forecastCaption.toTarget }}</span>
                    <span v-for="it in forecastCaption.items" :key="it.label" class="hm-forecast-item">
                        <b :class="`hm-ray-lbl-${it.key}`">{{ it.label }}</b> {{ it.eta }}
                    </span>
                    <span class="hm-forecast-note">at current rate</span>
                </div>

                <div class="hm-facts">
                    <div class="hm-fact">
                        <span class="hm-fact-label">In range</span>
                        <strong>{{ facts.inRangeLabel }}</strong>
                        <span class="sub">{{ facts.inRangePctLabel }}</span>
                    </div>
                    <div class="hm-fact" v-if="facts.driftLabel != null">
                        <span class="hm-fact-label">Drift from entry</span>
                        <strong>{{ facts.driftLabel }}</strong>
                        <span class="sub">pair price vs open</span>
                    </div>
                    <div class="hm-fact" v-if="facts.ilLabel != null">
                        <span class="hm-fact-label">Divergence (IL)</span>
                        <strong :class="{ neg: facts.ilNeg }">{{ facts.ilLabel }}</strong>
                        <span class="sub">vs holding</span>
                    </div>
                    <div class="hm-fact" v-if="facts.pnlLabel != null">
                        <span class="hm-fact-label">P&amp;L</span>
                        <strong :class="{ neg: facts.pnlNeg, pos: facts.pnlPos }">{{ facts.pnlLabel }}</strong>
                        <span class="sub">all-in vs entry</span>
                    </div>
                    <div class="hm-fact">
                        <span class="hm-fact-label">Value now</span>
                        <strong>{{ facts.lastValueLabel }}</strong>
                        <span class="sub">unclaimed {{ facts.lastIncomeLabel }}</span>
                    </div>
                </div>

                <!-- ── LINEAGE ── the holistic breakeven across this position's funding
             rebalances — a bigger question than the position's own breakeven above. -->
                <div v-if="lineage" class="hm-lineage" :class="{ done: lineage.recovered }">
                    <div class="hm-lin-head">
                        <span class="hm-lin-title">Lineage</span>
                        <span class="subtle">this position was funded by a rebalance — holistic breakeven across the
                            whole
                            journey</span>
                    </div>
                    <!-- the sources (1 gen back): where the loss is carried from -->
                    <ul class="hm-lin-bricks num">
                        <li v-for="(b, i) in lineage.bricks" :key="i" class="hm-brick">
                            <span class="hm-brick-label">{{ b.pairLabel }}<span v-if="b.categoryLabel"
                                    class="hm-brick-cat"> ({{
                                    b.categoryLabel }})</span> #{{ b.tokenId }}</span>
                            <span class="subtle">· exited {{ b.date }}</span>
                            <span class="hm-brick-ret" :class="{ neg: b.sliceNeg }">{{ b.sliceLabel }}</span>
                        </li>
                    </ul>
                    <!-- holistic breakeven -->
                    <div v-if="lineage.hasDebt" class="hm-lin-recovery">
                        <div class="hm-lin-figs num">
                            <span>Holistic: this position's <strong>{{ lineage.ownReturnLabel }}</strong> return vs
                                lineage debt <strong :class="{ neg: lineage.carriedNeg }">{{ lineage.carriedLabel
                                    }}</strong></span>
                            <span v-if="!lineage.recovered" class="subtle">· {{ lineage.remainingLabel }} to
                                whole</span>
                            <span v-else class="hm-lin-done-tag">✓ whole</span>
                        </div>
                        <div class="hm-lin-bar" role="img"
                            :aria-label="`${lineage.pctLabel} of lineage debt recovered`">
                            <div class="hm-lin-fill" :style="{ width: lineage.pct + '%' }"></div>
                        </div>
                    </div>
                    <p v-else class="subtle hm-lin-note">
                        The lineage entered in profit ({{ lineage.carriedLabel }} carried) — nothing to recover.
                    </p>
                </div>

                <p class="subtle hm-note">
                    Top: total return (liquidity value + all income) vs. value alone — the gap between them is
                    what you've earned, and the position is net profitable once total return rises above the
                    dotted breakeven (your principal). Bottom: cumulative income (unclaimed fees + emissions,
                    valued equally, plus logged harvests), with a dotted forward projection at the current
                    run-rate — the only forward-looking element here; everything else is reported history. One
                    objective point per UTC day (a manual refresh fills a day the daily snapshot missed). A claim
                    counts as income, never specifically as a fee, and the projection only knows harvests you've
                    logged. In-range days are reported history, not a prediction of how a new range would behave.
                </p>
            </template>

            <p v-else class="subtle hm-empty">
                No history yet for this position. It fills in as daily snapshots accumulate.
            </p>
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

/* top panel: total return is the headline (solid gold); value is the reference
   (thinner, muted). The vertical gap between them is cumulative earnings. */
.hm-line-return {
    fill: none;
    stroke: var(--gold);
    stroke-width: 2;
}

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

/* cumulative-total label riding the income line in the crosshair */
.hm-cum-label {
    font-size: 9px;
    fill: var(--green);
    opacity: 0.9;
    font-variant-numeric: tabular-nums;
}

.hm-line-value {
    fill: none;
    stroke: var(--muted);
    stroke-width: 1.4;
    opacity: 0.8;
}

/* breakeven at principal — faint neutral dashed reference */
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

/* lineage target (principal + carried loss) — gold, distinct from the grey principal
   breakeven, since this is the lineage-recovery finish line */
.hm-lineage-target {
    stroke: var(--gold);
    stroke-width: 1;
    stroke-dasharray: 4 3;
    opacity: 0.6;
}

.hm-lineage-label {
    font-size: 9px;
    fill: var(--gold);
    opacity: 0.9;
}

/* forward projection rays — TWO lines that say different things. Dashed (projected,
   not observed). Cumulative is the CONFIDENT anchor (solid blue, heavier); 7d is the
   recent-pace read (amber, lighter) — its divergence from cumulative shows accel/decel.
   A small end-label names each. */
.hm-ray {
    fill: none;
    stroke-dasharray: 4 3;
}

.hm-ray-cumulative {
    stroke: #85B7EB;
    stroke-width: 1.5;
    opacity: 0.9;
}

/* anchor */
.hm-ray-7d {
    stroke: #BA7517;
    stroke-width: 1.25;
    opacity: 0.8;
}

/* recent */
.hm-ray-dot {
    stroke: none;
}

.hm-ray-dot.hm-ray-cumulative {
    fill: #85B7EB;
}

.hm-ray-dot.hm-ray-7d {
    fill: #BA7517;
}

.hm-ray-label {
    font-size: 8.5px;
    font-weight: 600;
}

.hm-ray-lbl-cumulative {
    fill: #85B7EB;
}

.hm-ray-lbl-7d {
    fill: #BA7517;
}

.hm-forecast {
    display: flex;
    gap: 12px;
    margin-top: 4px;
    font-size: 10.5px;
    flex-wrap: wrap;
    align-items: center;
}

.hm-forecast-label {
    color: var(--gold);
    opacity: 0.9;
}

.hm-forecast-item {
    color: var(--muted);
}

.hm-forecast-item b {
    font-weight: 600;
}

/* caption window labels, colored to match their ray (HTML context → color, since the
   .hm-ray-lbl-* rules above set SVG fill) */
.hm-forecast-item b.hm-ray-lbl-cumulative {
    color: #85B7EB;
}

.hm-forecast-item b.hm-ray-lbl-7d {
    color: #BA7517;
}

.hm-forecast-note {
    color: var(--muted);
    opacity: 0.6;
    font-style: italic;
}

/* bottom panel: income solid green; projection the same green, dotted, forward */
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

/* per-day earnings bars — a muted base layer under the cumulative line. Fees take a
   green that ties to the income line; emissions take a distinct amber, so a reward-day
   reads apart from a fee-day. Kept low-opacity so the line stays the headline. */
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

/* crosshair: the guide follows the pointer; dots mark each line; the tooltip is a
   themed box (foreignObject HTML), matching the sparkline hover — not SVG <title>. */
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

.hm-tip-src {
    opacity: 0.7;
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

.hm-tip-v {
    color: var(--text);
    font-variant-numeric: tabular-nums;
    font-weight: 600;
}

.hm-tip-corr-val {
    color: #85B7EB;
}

.hm-tip-corr-muted {
    color: var(--muted);
    font-weight: 500;
    font-variant-numeric: normal;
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

.hm-basis {
    margin-left: auto;
    color: var(--muted);
}

.hm-facts {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(120px, 1fr));
    gap: 10px 16px;
    margin-top: 14px;
    font-size: 13px;
}

.hm-fact-label {
    display: block;
    font-size: 10px;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--muted);
}

.hm-fact strong {
    font-size: 14px;
}

.hm-fact strong.neg {
    color: var(--amber);
}

.hm-fact strong.pos {
    color: var(--green);
}

.hm-fact .sub {
    display: block;
    font-size: 10px;
    color: var(--muted);
}

/* lineage / holistic breakeven */
.hm-lineage {
    margin-top: 14px;
    padding: 10px 12px;
    border-radius: 8px;
    border: 1px solid color-mix(in srgb, var(--amber, var(--gold)) 30%, var(--line));
    background: color-mix(in srgb, var(--amber, var(--gold)) 5%, transparent);
}

.hm-lineage.done {
    border-color: color-mix(in srgb, var(--green) 35%, var(--line));
    background: color-mix(in srgb, var(--green) 6%, transparent);
}

.hm-lin-head {
    display: flex;
    align-items: baseline;
    gap: 8px;
    flex-wrap: wrap;
    margin-bottom: 8px;
}

.hm-lin-title {
    font-size: 11px;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--muted);
    font-weight: 600;
}

.hm-lin-bricks {
    list-style: none;
    margin: 0 0 8px;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 3px;
    font-size: 12px;
}

.hm-brick {
    display: flex;
    align-items: baseline;
    gap: 6px;
    flex-wrap: wrap;
}

.hm-brick-label {
    font-weight: 600;
    color: var(--gold);
}

.hm-brick-cat {
    font-weight: 400;
    color: var(--muted);
}

.hm-brick-ret {
    margin-left: auto;
    font-weight: 600;
    color: var(--green);
}

.hm-brick-ret.neg {
    color: var(--red);
}

.hm-lin-figs {
    font-size: 12px;
    display: flex;
    gap: 8px;
    flex-wrap: wrap;
    align-items: baseline;
    margin-bottom: 5px;
}

.hm-lin-figs strong.neg {
    color: var(--red);
}

.hm-lin-done-tag {
    color: var(--green);
    font-weight: 600;
}

.hm-lin-bar {
    height: 6px;
    border-radius: 3px;
    background: color-mix(in srgb, var(--muted) 20%, transparent);
    overflow: hidden;
}

.hm-lin-fill {
    height: 100%;
    background: var(--amber, var(--gold));
    border-radius: 3px;
    transition: width 0.3s ease;
}

.hm-lineage.done .hm-lin-fill {
    background: var(--green);
}

.hm-lin-note {
    font-size: 11px;
    margin: 0;
}

.hm-note {
    font-size: 10.5px;
    margin: 12px 0 0;
    line-height: 1.5;
}

.hm-empty {
    padding: 24px;
    text-align: center;
    font-size: 13px;
}
</style>