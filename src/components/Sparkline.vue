<script setup lang="ts">
import { computed } from 'vue'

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
 */
const props = withDefaults(defineProps<{
    values: number[]
    inRange?: boolean[]       // per-point in-range flag (optional; same length as values)
    width?: number
    height?: number
    ariaLabel?: string
}>(), {
    width: 110,
    height: 26,
    ariaLabel: 'Value history',
})

const PAD = 3 // keep the stroke + dots off the edges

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
    // flat series (span 0) sits on the mid-line rather than the floor
    const y = (v: number) => (span <= 0 ? PAD + plotH / 2 : PAD + plotH - ((v - min) / span) * plotH)
    const points = vals.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ')
    const dots = vals.map((v, i) => ({
        cx: x(i), cy: y(v),
        inRange: props.inRange?.[i] ?? false,
        last: i === n - 1,
    }))
    return { points, dots }
})
</script>

<template>
    <svg v-if="geom" :width="width" :height="height" :viewBox="`0 0 ${width} ${height}`" class="spark-svg" role="img"
        :aria-label="ariaLabel">
        <polyline :points="geom.points" class="spark-line" />
        <circle v-for="(d, i) in geom.dots" :key="i" :cx="d.cx" :cy="d.cy" :r="d.last ? 2.6 : 2.2"
            :class="d.inRange ? 'spark-dot-in' : 'spark-dot-out'" />
    </svg>
</template>

<style scoped>
.spark-svg {
    display: block;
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
</style>