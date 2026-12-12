<script setup lang="ts">
import { computed, ref } from 'vue'
import type { TrendPoint } from '../services/correlationService'

/**
 * CorrelationSparkline — a rolling-correlation trend as a compact inline SVG.
 *
 * Deliberately AUTO-SCALED to its own data's min/max (Rob's stable-sensitivity point):
 * a stable/stable pair hovering 0.98–1.00 would be a flat line at the top on a fixed
 * −1..1 axis — a depeg wobble invisible — so instead we zoom into the data's range and
 * a small drop becomes visible. A faint ZERO line is drawn only when the data range
 * actually crosses 0 (so you can still see sign for a vol/vol pair that flips). An
 * optional position-open marker shades the region before the user's position existed,
 * so the market relationship and the holding window are both legible.
 *
 * House style: dependency-free inline SVG, styled hover tooltip (never a native <title>).
 */
const props = defineProps<{
    series: TrendPoint[]
    width?: number
    height?: number
    openTs?: number | null        // position-open unix seconds (optional marker)
    ariaLabel?: string
}>()

const W = computed(() => props.width ?? 120)
const H = computed(() => props.height ?? 28)
const PAD = 2
// the tooltip band is reserved INSIDE the top of the box (not above it) so it never
// bleeds into the row below; the plot sits beneath the band.
const TIP_H = 12

const pts = computed(() => props.series ?? [])
const hasData = computed(() => pts.value.length >= 2)

// auto-scaled y-range with a small margin; clamped to [-1, 1]
const range = computed(() => {
    const vals = pts.value.map((p) => p.corr)
    if (!vals.length) return { min: -1, max: 1 }
    let lo = Math.min(...vals), hi = Math.max(...vals)
    if (hi - lo < 0.02) { lo -= 0.05; hi += 0.05 } // flat series → give it a sliver of height
    const pad = (hi - lo) * 0.12
    return { min: Math.max(-1, lo - pad), max: Math.min(1, hi + pad) }
})
const crossesZero = computed(() => range.value.min < 0 && range.value.max > 0)

const tMin = computed(() => (pts.value.length ? pts.value[0].ts : 0))
const tMax = computed(() => (pts.value.length ? pts.value[pts.value.length - 1].ts : 1))
function xAt(ts: number): number {
    const span = tMax.value - tMin.value
    const plot = W.value - PAD * 2
    return PAD + (span > 0 ? ((ts - tMin.value) / span) * plot : plot / 2)
}
function yAt(v: number): number {
    const r = range.value
    const top = TIP_H + PAD          // plot starts below the reserved tooltip band
    const plot = H.value - top - PAD
    return top + plot - (r.max > r.min ? ((v - r.min) / (r.max - r.min)) * plot : plot / 2)
}
const plotTop = computed(() => TIP_H + PAD)

const line = computed(() =>
    pts.value.map((p) => `${xAt(p.ts).toFixed(1)},${yAt(p.corr).toFixed(1)}`).join(' '),
)
const zeroY = computed(() => yAt(0))
// shaded region x for "before the position opened"
const openX = computed(() => (props.openTs != null ? xAt(props.openTs) : null))

// last value colors the line by sign/strength
const lastCorr = computed(() => (pts.value.length ? pts.value[pts.value.length - 1].corr : 0))
const strokeColor = computed(() => {
    const c = lastCorr.value
    if (c >= 0.7) return 'var(--green)'
    if (c >= 0.3) return '#85B7EB'
    if (c >= -0.1) return 'var(--amber)'
    return 'var(--red)'
})

// hover
const hover = ref<number | null>(null)
const fmtDate = (ts: number) => new Date(ts * 1000).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' })
// finished tip label built in script (keeps the template interpolation a bare call)
const tipLabel = computed(() => {
    const h = hoveredPt.value
    if (!h) return ''
    return `${fmtDate(h.ts)} · ${(h.corr >= 0 ? '+' : '') + h.corr.toFixed(2)}`
})
function onMove(e: MouseEvent) {
    if (!hasData.value) return
    const svg = e.currentTarget as SVGSVGElement
    const rect = svg.getBoundingClientRect()
    if (!rect.width) return
    const mx = ((e.clientX - rect.left) / rect.width) * W.value
    let best = 0, bd = Infinity
    for (let i = 0; i < pts.value.length; i++) {
        const d = Math.abs(xAt(pts.value[i].ts) - mx)
        if (d < bd) { bd = d; best = i }
    }
    hover.value = best
}
const hoveredPt = computed(() => (hover.value == null ? null : pts.value[hover.value] ?? null))
const tipX = computed(() => {
    const h = hoveredPt.value
    if (!h) return 0
    const x = xAt(h.ts)
    return x + 46 > W.value ? x - 46 : x + 2
})
</script>

<template>
    <svg v-if="hasData" :viewBox="`0 0 ${W} ${H}`" :width="W" :height="H" class="cs-svg"
        :aria-label="ariaLabel ?? 'correlation over time'" role="img" @mousemove="onMove" @mouseleave="hover = null">
        <!-- position-open shaded region (before the holding) — within the plot band -->
        <rect v-if="openX != null" :x="PAD" :y="plotTop" :width="Math.max(0, openX - PAD)" :height="H - plotTop - PAD"
            class="cs-pre" />
        <line v-if="openX != null" :x1="openX" :y1="plotTop" :x2="openX" :y2="H - PAD" class="cs-open" />
        <!-- faint zero reference only when the data range crosses 0 -->
        <line v-if="crossesZero" :x1="PAD" :y1="zeroY" :x2="W - PAD" :y2="zeroY" class="cs-zero" />
        <polyline :points="line" class="cs-line" :style="{ stroke: strokeColor }" />
        <!-- hover: guide + dot in the plot band; tooltip text in the reserved top band -->
        <template v-if="hoveredPt">
            <line :x1="xAt(hoveredPt.ts)" :y1="plotTop" :x2="xAt(hoveredPt.ts)" :y2="H - PAD" class="cs-guide" />
            <circle :cx="xAt(hoveredPt.ts)" :cy="yAt(hoveredPt.corr)" r="2.5" class="cs-dot"
                :style="{ fill: strokeColor }" />
            <text :x="tipX" :y="TIP_H - 3" class="cs-tip">{{ tipLabel }}</text>
        </template>
    </svg>
    <span v-else class="cs-empty">—</span>
</template>

<style scoped>
.cs-svg {
    display: block;
    overflow: hidden;
}

.cs-line {
    fill: none;
    stroke-width: 1.4;
}

.cs-zero {
    stroke: var(--muted);
    stroke-width: 1;
    stroke-dasharray: 2 2;
    opacity: 0.4;
}

.cs-pre {
    fill: var(--muted);
    opacity: 0.08;
}

.cs-open {
    stroke: var(--muted);
    stroke-width: 1;
    stroke-dasharray: 2 2;
    opacity: 0.5;
}

.cs-guide {
    stroke: var(--muted);
    stroke-width: 1;
    stroke-dasharray: 3 3;
    opacity: 0.6;
}

.cs-dot {
    stroke: var(--panel-2);
    stroke-width: 1;
}

.cs-tip {
    font-size: 9px;
    fill: var(--text);
    font-variant-numeric: tabular-nums;
}

.cs-empty {
    font-size: 11px;
    color: var(--muted);
}
</style>