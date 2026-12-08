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
    dates?: number[]          // per-point unix SECONDS (optional; enables hover tooltip)
    width?: number
    height?: number
    ariaLabel?: string
    valuePrefix?: string      // e.g. '$' for the tooltip value
}>(), {
    width: 110,
    height: 26,
    ariaLabel: 'Value history',
    valuePrefix: '$',
})

const PAD = 3 // keep the stroke + dots off the edges
const TIP_H = 16 // reserved top strip for the hover tooltip so it never clips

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
    return { points, dots, x, y }
})

const hasHover = computed(() => Array.isArray(props.dates) && props.dates.length === props.values.length)
const hovered = ref<number | null>(null)

const fmtDate = (ts: number) =>
    new Date(ts * 1000).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })
const fmtVal = (v: number) =>
    props.valuePrefix + v.toLocaleString('en-US', { maximumFractionDigits: v >= 100 ? 0 : 2 })

// tooltip text + x-anchor for the hovered point (clamped so it stays in the box)
const tip = computed(() => {
    const g = geom.value
    if (!g || hovered.value == null || !hasHover.value) return null
    const i = hovered.value
    const label = `${fmtDate(props.dates![i])} · ${fmtVal(props.values[i])}`
    const cx = g.x(i)
    const anchor = cx < props.width * 0.25 ? 'start' : cx > props.width * 0.75 ? 'end' : 'middle'
    const tx = anchor === 'start' ? PAD : anchor === 'end' ? props.width - PAD : cx
    return { label, cx, cy: g.y(props.values[i]), tx, anchor }
})
</script>

<template>
    <svg v-if="geom" :width="width" :height="height + (hasHover ? TIP_H : 0)"
        :viewBox="`0 ${hasHover ? -TIP_H : 0} ${width} ${height + (hasHover ? TIP_H : 0)}`" class="spark-svg" role="img"
        :aria-label="ariaLabel" @mouseleave="hovered = null">
        <polyline :points="geom.points" class="spark-line" />
        <circle v-for="(d, i) in geom.dots" :key="`d${i}`" :cx="d.cx" :cy="d.cy" :r="d.last ? 2.6 : 2.2"
            :class="d.inRange ? 'spark-dot-in' : 'spark-dot-out'" />

        <!-- hover layer (only when dates are provided) -->
        <template v-if="hasHover">
            <!-- the hovered point gets a ring -->
            <circle v-if="tip" :cx="tip.cx" :cy="tip.cy" r="3.4" class="spark-dot-hover" />
            <!-- tooltip above the line -->
            <text v-if="tip" :x="tip.tx" :y="-TIP_H + 11" :text-anchor="tip.anchor" class="spark-tip">{{ tip.label
                }}</text>
            <!-- wide invisible hit targets, one per point -->
            <rect v-for="(d, i) in geom.dots" :key="`h${i}`" :x="d.cx - (width / geom.dots.length) / 2" :y="-TIP_H"
                :width="width / geom.dots.length" :height="height + TIP_H" class="spark-hit"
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
</style>