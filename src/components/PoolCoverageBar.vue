<script setup lang="ts">
import { computed } from 'vue'
import { usePositionsStore } from '../stores/positionsStore'
import { tickToPrice } from '../services/positionCalculator'

const props = defineProps<{ chain: string; poolAddress: string }>()
const positions = usePositionsStore()

// this pool's active positions (zero-liquidity has no range to show)
const poolPositions = computed(() =>
    positions.positions.filter(
        (p) =>
            p.chain === props.chain &&
            p.pool.address.toLowerCase() === props.poolAddress.toLowerCase() &&
            p.liquidity > 0n,
    ),
)

const show = computed(() => poolPositions.value.length >= 2)

// axis span: min lower tick → max upper tick across positions
const axis = computed(() => {
    const ps = poolPositions.value
    if (ps.length < 2) return null
    const lo = Math.min(...ps.map((p) => p.tickLower))
    const hi = Math.max(...ps.map((p) => p.tickUpper))
    const currentTick = ps[0].pool.currentTick
    const d0 = ps[0].pool.token0.decimals
    const d1 = ps[0].pool.token1.decimals
    return { lo, hi, currentTick, d0, d1, span: hi - lo || 1 }
})

// SVG layout constants
const LABEL_W = 76 // left column for #id labels
const TRACK_X = LABEL_W + 8 // track starts here
const WIDTH = 600 // total svg user-units (scales to 100% width)
const TRACK_W = WIDTH - TRACK_X - 8
const ROW_H = 18
const ROW_GAP = 4
const TOP = 8

const tickToX = (tick: number) => {
    const a = axis.value!
    const frac = Math.min(1, Math.max(0, (tick - a.lo) / a.span))
    return TRACK_X + frac * TRACK_W
}

const bars = computed(() => {
    const a = axis.value
    if (!a) return []
    return poolPositions.value.map((p, i) => {
        const inRange = a.currentTick >= p.tickLower && a.currentTick < p.tickUpper
        const x0 = tickToX(p.tickLower)
        const x1 = tickToX(p.tickUpper)
        return {
            id: p.id,
            x: x0,
            w: Math.max(2, x1 - x0),
            y: TOP + i * (ROW_H + ROW_GAP),
            inRange,
        }
    })
})
// is the current price inside at least one position's range?
const priceCovered = computed(() => bars.value.some((b) => b.inRange))
const svgHeight = computed(() => TOP + bars.value.length * (ROW_H + ROW_GAP) + 22)
const currentX = computed(() => (axis.value ? tickToX(axis.value.currentTick) : 0))
const nowLineBottom = computed(() => TOP + bars.value.length * (ROW_H + ROW_GAP) - ROW_GAP)

const fmtPrice = (tick: number) => {
    const a = axis.value!
    const pr = tickToPrice(tick, a.d0, a.d1)
    return pr >= 1000 ? pr.toLocaleString('en-US', { maximumFractionDigits: 0 }) : pr.toPrecision(4)
}
</script>

<template>
    <div v-if="show" class="coverage-bar">
        <div class="cb-title subtle">Position coverage ({{ bars.length }})</div>
        <svg :viewBox="`0 0 ${WIDTH} ${svgHeight}`" width="100%" :height="svgHeight" class="cb-svg">
            <!-- per-position rows -->
            <g v-for="b in bars" :key="b.id">
                <text :x="LABEL_W" :y="b.y + ROW_H / 2" text-anchor="end" dominant-baseline="central" class="cb-id">
                    #{{ b.id }}
                </text>
                <rect :x="TRACK_X" :y="b.y" :width="TRACK_W" :height="ROW_H" rx="3" class="cb-track" />
                <rect :x="b.x" :y="b.y" :width="b.w" :height="ROW_H" rx="3" :class="b.inRange ? 'cb-in' : 'cb-out'" />
            </g>
            <!-- current price line -->
            <line :x1="currentX" :y1="TOP - 2" :x2="currentX" :y2="nowLineBottom"
                :class="priceCovered ? 'cb-now-in' : 'cb-now-out'" />
            <!-- axis labels -->
            <text :x="TRACK_X" :y="svgHeight - 4" text-anchor="start" class="cb-axis">{{ fmtPrice(axis!.lo) }}</text>
            <text :x="currentX" :y="svgHeight - 4" text-anchor="middle"
                :class="priceCovered ? 'cb-axis-now-in' : 'cb-axis-now-out'">{{ fmtPrice(axis!.currentTick) }}</text>
            <text :x="TRACK_X + TRACK_W" :y="svgHeight - 4" text-anchor="end" class="cb-axis">{{ fmtPrice(axis!.hi)
                }}</text>
        </svg>
    </div>
</template>

<style scoped>
.coverage-bar {
    margin-top: 14px;
}

.cb-title {
    font-size: 11px;
    margin-bottom: 4px;
}

.cb-svg {
    display: block;
}

.cb-id {
    font-size: 11px;
    fill: var(--muted);
    font-family: var(--mono, monospace);
}

.cb-track {
    fill: var(--panel);
}

.cb-in {
    fill: var(--green);
    opacity: 0.7;
}

.cb-out {
    fill: var(--muted);
    opacity: 0.4;
}

.cb-axis {
    font-size: 10px;
    fill: var(--muted);
}

.cb-now-in {
    stroke: var(--green);
    stroke-width: 1.5;
    stroke-dasharray: 3 3;
}

.cb-now-out {
    stroke: var(--red);
    stroke-width: 1.5;
    stroke-dasharray: 3 3;
}

.cb-axis-now-in {
    font-size: 10px;
    fill: var(--green);
}

.cb-axis-now-out {
    font-size: 10px;
    fill: var(--red);
}
</style>