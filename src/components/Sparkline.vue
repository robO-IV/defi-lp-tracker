<script setup lang="ts">
import { computed, ref } from 'vue'

/**
 * Sparkline — a tiny, dependency-free inline-SVG value line for in-context
 * history (position row, pair group, portfolio headline). House style: same
 * hand-rolled SVG approach as PlannerRangeBar, CSS-variable theming, aria-label
 * (never SVG <title>) for the accessible description.
 *
 * Fed a plain number series (the caller maps Snapshot[] → values). Dots mark
 * points flagged `inRange` so a glance shows where the position was working.
 * Renders nothing meaningful for <2 points — callers gate on heatState().unlocked
 * before showing it, so this just needs to degrade gracefully.
 *
 * HOVER: pass `dates` (unix SECONDS, same length as values) to enable per-point
 * hover — a wide invisible hit target over each point reveals a small tooltip with
 * that point's date + value. Without `dates`, hover is inert (static sparkline).
 */
const props = withDefaults(defineProps<{
    values: number[]
    inRange?: boolean[]       // per-point in-range flag (optional; same length as values)
    dates?: number[]          // per-point unix SECONDS (optional; enables date labels/hover)
    width?: number
    height?: number
    ariaLabel?: string
    valuePrefix?: string      // e.g. '$' for the value labels
    // breakeven level (principal / summed principal). When set, the deviation fill is
    // COLOR-CODED: green where the value is above breakeven (in profit), red where below
    // (underwater). Omit → a single neutral dark fill (no P&L meaning available).
    baseline?: number | null
}>(), {
    width: 132,
    height: 30,
    ariaLabel: 'Value history',
    valuePrefix: '$',
    baseline: null,
})

const PAD = 3 // keep the stroke + dots off the edges
const TIP_H = 16 // reserved top strip for the hover tooltip so it never clips
const LABEL_M = 11 // reserved strip top & bottom for the always-on peak/trough labels

// formatters used both inside geom() (for the always-on marker labels) and below.
function fmtDateLocal(ts: number): string {
    return new Date(ts * 1000).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })
}
function fmtCompactLocal(v: number): string {
    const a = Math.abs(v)
    if (a >= 1000) return props.valuePrefix + (v / 1000).toFixed(a >= 10000 ? 0 : 1) + 'k'
    if (a >= 1) return props.valuePrefix + v.toLocaleString('en-US', { maximumFractionDigits: 0 })
    return props.valuePrefix + v.toFixed(2)
}

const geom = computed(() => {
    const vals = props.values
    const n = vals.length
    if (n === 0) return null
    const w = props.width, h = props.height
    const min = Math.min(...vals)
    const max = Math.max(...vals)
    const span = max - min
    const plotW = w - 2 * PAD
    const plotH = h - 2 * PAD
    const x = (i: number) => PAD + (n === 1 ? plotW / 2 : (i / (n - 1)) * plotW)
    const y = (v: number) => (span <= 0 ? PAD + plotH / 2 : PAD + plotH - ((v - min) / span) * plotH)
    const points = vals.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ')
    const dots = vals.map((v, i) => ({
        cx: x(i), cy: y(v),
        inRange: props.inRange?.[i] ?? false,
        last: i === n - 1,
    }))

    // ── trend line (straight, first point → last point) = net direction over the window ──
    const trendLine = n >= 2 ? `${x(0).toFixed(1)},${y(vals[0]).toFixed(1)} ${x(n - 1).toFixed(1)},${y(vals[n - 1]).toFixed(1)}` : ''
    // deviation FILL = the gap between the actual curve and the straight trend. Built as
    // per-segment quads (one per adjacent point-pair) so each can be COLORED independently:
    // when a baseline is given, a segment is green if its values sit above breakeven (in
    // profit), red if below. Without a baseline every quad is neutral dark. The quad's two
    // long edges are the curve (top) and the trend line (bottom) — so the filled slivers
    // trace how far the real path strayed from its net trend, carrying P&L context too.
    const trendYAt = (i: number) => {
        const t = n > 1 ? i / (n - 1) : 0
        return y(vals[0]) + (y(vals[n - 1]) - y(vals[0])) * t
    }
    const base = props.baseline
    const devQuads: { points: string; tone: 'profit' | 'loss' | 'neutral' }[] = []
    if (n >= 2) {
        for (let i = 0; i < n - 1; i++) {
            const x0 = x(i), x1 = x(i + 1)
            const cy0 = y(vals[i]), cy1 = y(vals[i + 1])
            const ty0 = trendYAt(i), ty1 = trendYAt(i + 1)
            // quad: curve[i] → curve[i+1] → trend[i+1] → trend[i]
            const points = `${x0.toFixed(1)},${cy0.toFixed(1)} ${x1.toFixed(1)},${cy1.toFixed(1)} ${x1.toFixed(1)},${ty1.toFixed(1)} ${x0.toFixed(1)},${ty0.toFixed(1)}`
            let tone: 'profit' | 'loss' | 'neutral' = 'neutral'
            if (base != null) {
                const segMid = (vals[i] + vals[i + 1]) / 2
                tone = segMid >= base ? 'profit' : 'loss'
            }
            devQuads.push({ points, tone })
        }
    }
    // breakeven reference line (only when a baseline is given AND it's within the data band)
    const baselineY = (base != null && base >= min && base <= max) ? y(base) : null

    // ── peak + trough markers (value always, date on hover) ──
    let peakIdx = 0, troughIdx = 0
    for (let i = 1; i < n; i++) {
        if (vals[i] > vals[peakIdx]) peakIdx = i
        if (vals[i] < vals[troughIdx]) troughIdx = i
    }
    const hasDates = Array.isArray(props.dates) && props.dates.length === n
    const marker = (i: number, kind: 'peak' | 'trough') => {
        const cx = x(i), cy = y(vals[i])
        // place the value label above a peak, below a trough; nudge x so it stays in the box
        const labelY = kind === 'peak' ? cy - 4 : cy + 9
        const anchor = cx < w * 0.2 ? 'start' : cx > w * 0.8 ? 'end' : 'middle'
        const tx = anchor === 'start' ? PAD : anchor === 'end' ? w - PAD : cx
        // label: "Mon D · $val" when dates are present (touch-free, no hover needed on
        // mobile), else just the value. Built here so the template stays a bare {{ }}.
        const valStr = fmtCompactLocal(vals[i])
        const label = hasDates ? `${fmtDateLocal(props.dates![i])} · ${valStr}` : valStr
        return { i, cx, cy, labelY, tx, anchor, label }
    }
    // only show both when they're distinct points and the series actually varies
    const showMarkers = n >= 3 && span > 0 && peakIdx !== troughIdx
    const peak = showMarkers ? marker(peakIdx, 'peak') : null
    const trough = showMarkers ? marker(troughIdx, 'trough') : null

    return { points, dots, x, y, trendLine, devQuads, baselineY, peak, trough }
})

const hasHover = computed(() => Array.isArray(props.dates) && props.dates.length === props.values.length)
const hovered = ref<number | null>(null)
// top strip reserved above the plot: room for the hover tooltip (when enabled) OR the
// always-on peak value label, whichever is taller.
const topStrip = computed(() => Math.max(hasHover.value ? TIP_H : 0, LABEL_M))

const fmtVal = (v: number) =>
    props.valuePrefix + v.toLocaleString('en-US', { maximumFractionDigits: v >= 100 ? 0 : 2 })

// per-point hover tooltip (desktop nicety; the peak/trough labels already carry the key
// dates/values touch-free, so this is supplementary, not required).
const tip = computed(() => {
    const g = geom.value
    if (!g || hovered.value == null || !hasHover.value) return null
    const i = hovered.value
    const label = `${fmtDateLocal(props.dates![i])} · ${fmtVal(props.values[i])}`
    const cx = g.x(i)
    const anchor = cx < props.width * 0.25 ? 'start' : cx > props.width * 0.75 ? 'end' : 'middle'
    const tx = anchor === 'start' ? PAD : anchor === 'end' ? props.width - PAD : cx
    return { label, cx, cy: g.y(props.values[i]), tx, anchor }
})
</script>

<template>
    <!-- viewBox reserves a top strip (max of the hover-tooltip height and the peak-label
       margin) and a bottom strip (for the trough label), so always-on markers + the
       hover tooltip never clip. -->
    <svg v-if="geom" :width="width" :height="height + topStrip + LABEL_M"
        :viewBox="`0 ${-topStrip} ${width} ${height + topStrip + LABEL_M}`" class="spark-svg" role="img"
        :aria-label="ariaLabel" @mouseleave="hovered = null">
        <!-- deviation fill (between curve and straight trend), drawn FIRST so the data line
         stays on top. Per-segment quads, color-coded by breakeven when a baseline is set
         (green = in profit, red = underwater), else a single dark neutral. The fill's own
         straight lower edge IS the trend line — so no separate dashed trend stroke. -->
        <polygon v-for="(q, i) in geom.devQuads" :key="`q${i}`" :points="q.points"
            :class="`spark-dev spark-dev-${q.tone}`" />
        <!-- breakeven reference (only when baseline is within the data band) -->
        <line v-if="geom.baselineY != null" :x1="PAD" :y1="geom.baselineY" :x2="width - PAD" :y2="geom.baselineY"
            class="spark-base" />
        <polyline :points="geom.points" class="spark-line" />
        <circle v-for="(d, i) in geom.dots" :key="`d${i}`" :cx="d.cx" :cy="d.cy" :r="d.last ? 2.6 : 2.2"
            :class="d.inRange ? 'spark-dot-in' : 'spark-dot-out'" />

        <!-- peak + trough markers: value (and date, when provided) always visible — no hover
         needed, so it reads on mobile/history. -->
        <template v-if="geom.peak">
            <circle :cx="geom.peak.cx" :cy="geom.peak.cy" r="2.4" class="spark-peak-dot" />
            <text :x="geom.peak.tx" :y="geom.peak.labelY" :text-anchor="geom.peak.anchor" class="spark-mk-label">{{
                geom.peak.label }}</text>
        </template>
        <template v-if="geom.trough">
            <circle :cx="geom.trough.cx" :cy="geom.trough.cy" r="2.4" class="spark-trough-dot" />
            <text :x="geom.trough.tx" :y="geom.trough.labelY" :text-anchor="geom.trough.anchor"
                class="spark-mk-label">{{ geom.trough.label }}</text>
        </template>

        <!-- hover layer (only when dates are provided) -->
        <template v-if="hasHover">
            <!-- the hovered point gets a ring -->
            <circle v-if="tip" :cx="tip.cx" :cy="tip.cy" r="3.4" class="spark-dot-hover" />
            <!-- tooltip above the line -->
            <text v-if="tip" :x="tip.tx" :y="-topStrip + 11" :text-anchor="tip.anchor" class="spark-tip">{{ tip.label
                }}</text>
            <!-- wide invisible hit targets, one per point -->
            <rect v-for="(d, i) in geom.dots" :key="`h${i}`" :x="d.cx - (width / geom.dots.length) / 2" :y="-topStrip"
                :width="width / geom.dots.length" :height="height + topStrip + LABEL_M" class="spark-hit"
                @mouseenter="hovered = i" />
        </template>
    </svg>
</template>

<style scoped>
/* clip to the SVG's own box (the viewBox already reserves the TIP_H top strip for
   the tooltip). overflow:visible let the hit rects + tooltip bleed over the labels
   above/beside it on the tight mobile card — hidden keeps everything contained.
   max-width:100% lets a fixed-width spark scale DOWN to a narrow column (mobile)
   instead of overflowing it; the viewBox keeps the geometry correct at any size. */
.spark-svg {
    display: block;
    overflow: hidden;
    max-width: 100%;
    height: auto;
}

.spark-line {
    fill: none;
    stroke: var(--gold);
    stroke-width: 1.8;
    stroke-linejoin: round;
    stroke-linecap: round;
}

.spark-dot-in {
    fill: var(--green);
}

.spark-dot-out {
    fill: var(--muted);
    opacity: 0.55;
}

.spark-dot-hover {
    fill: none;
    stroke: var(--gold);
    stroke-width: 1.4;
}

.spark-tip {
    font-size: 9px;
    fill: var(--text);
    font-variant-numeric: tabular-nums;
}

.spark-hit {
    fill: transparent;
    cursor: crosshair;
}

/* deviation fill (gap between curve and straight trend). Dark, so the slivers read as
   solid shapes; the fill's straight lower edge IS the trend (no separate trend stroke).
   Color-coded by breakeven when a baseline is given: dark green in profit, dark red
   underwater; neutral near-black otherwise. stroke matches fill to close hairline gaps
   between adjacent quads. */
.spark-dev {
    stroke-width: 0.5;
}

.spark-dev-neutral {
    fill: #0c0f14;
    stroke: #0c0f14;
    opacity: 0.78;
}

.spark-dev-profit {
    fill: #0e3b24;
    stroke: #0e3b24;
    opacity: 0.82;
}

/* dark green */
.spark-dev-loss {
    fill: #3f1316;
    stroke: #3f1316;
    opacity: 0.82;
}

/* dark red */
/* breakeven reference line (shown only when the baseline falls within the data band) */
.spark-base {
    stroke: var(--muted);
    stroke-width: 1;
    stroke-dasharray: 2 2;
    opacity: 0.45;
}

/* peak / trough markers — soft green high, soft red low; labels muted + compact */
.spark-peak-dot {
    fill: var(--green);
    opacity: 0.9;
}

.spark-trough-dot {
    fill: var(--red);
    opacity: 0.9;
}

.spark-mk-label {
    font-size: 8px;
    fill: var(--muted);
    font-variant-numeric: tabular-nums;
}
</style>