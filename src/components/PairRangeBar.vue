<script setup lang="ts">
import { computed } from 'vue'
import type { LPPosition } from '../types/positions'
import { tickToPrice } from '../services/positionCalculator'
import { watchEffect } from 'vue'

/**
 * PairRangeBar — stacked price ranges for every position in a PAIR, across all
 * variants (dex / fee tier), on ONE shared price axis with a single current-price
 * marker. Evolved from PoolCoverageBar: same tick→price→bar geometry, but takes a
 * position array (a whole pair) rather than one pool address.
 *
 * Why one axis is valid across variants: it's the SAME pair, so the underlying
 * price is the same everywhere — all variant ranges are directly comparable, and
 * the current price is one line through all of them. Bars are colored by variant
 * so you can see which venue/tier's ranges sit where, with in/out-of-range shown
 * by opacity.
 *
 * NOTE: assumes all positions share token0/token1 decimals (true for one pair).
 * If a variant quotes the inverse orientation, tick→price still maps on the first
 * position's decimals; pools of the same pair on the same chain share orientation.
 */

const props = defineProps<{ positions: LPPosition[] }>()

// active positions only (zero-liquidity has no range to show)
const live = computed(() => props.positions.filter((p) => p.liquidity > 0n))
const show = computed(() => live.value.length >= 2)
// TEMP diagnostic

watchEffect(() => {
    console.log('PAIRRANGEBAR', {
        received: props.positions.length,
        live: live.value.length,
        liquidities: props.positions.map(p => ({ id: p.id, liq: p.liquidity, type: typeof p.liquidity })),
        show: show.value,
    })
})
// stable variant identity → color index
const variantOf = (p: LPPosition) => `${p.dex}:${p.pool.feeTier}`
const variantList = computed(() => {
    const seen: string[] = []
    for (const p of live.value) {
        const v = variantOf(p)
        if (!seen.includes(v)) seen.push(v)
    }
    return seen
})
const PALETTE = ['var(--green)', 'var(--gold)', 'var(--uni, #ff007a)', 'var(--amber)', 'var(--blue, #4a9eff)']
const colorFor = (p: LPPosition) => {
    const i = variantList.value.indexOf(variantOf(p))
    return PALETTE[i % PALETTE.length]
}
const variantLabel = (v: string) => {
    const [dex, ft] = v.split(':')
    const dexShort = dex === 'pharaoh-cl' ? 'Pharaoh' : dex === 'uniswap-v3' ? 'Uniswap' : dex
    const ftNum = Number(ft)
    const ftLabel = `${(ftNum / 10000).toFixed(ftNum % 10000 === 0 ? 0 : 2)}%`
    return `${dexShort} · ${ftLabel}`
}

// axis span: min lower tick → max upper tick across all positions; pad slightly
const axis = computed(() => {
    const ps = live.value
    if (ps.length < 2) return null
    const minTick = Math.min(...ps.map((p) => p.tickLower))
    const maxTick = Math.max(...ps.map((p) => p.tickUpper))
    const currentTick = ps[0].pool.currentTick
    // include current price in the span so the marker is always visible
    const lo = Math.min(minTick, currentTick)
    const hi = Math.max(maxTick, currentTick)
    const d0 = ps[0].pool.token0.decimals
    const d1 = ps[0].pool.token1.decimals
    const pad = Math.round((hi - lo) * 0.04) || 1
    return { lo: lo - pad, hi: hi + pad, currentTick, d0, d1, span: (hi - lo) + 2 * pad || 1 }
})

// SVG layout
const LABEL_W = 92
const TRACK_X = LABEL_W + 8
const WIDTH = 600
const TRACK_W = WIDTH - TRACK_X - 8
const ROW_H = 16
const ROW_GAP = 5
const TOP = 8

const tickToX = (tick: number) => {
    const a = axis.value!
    const frac = Math.min(1, Math.max(0, (tick - a.lo) / a.span))
    return TRACK_X + frac * TRACK_W
}

const bars = computed(() => {
    const a = axis.value
    if (!a) return []
    // sort by lower tick so the ladder reads left→right, bottom→top
    const sorted = [...live.value].sort((p, q) => p.tickLower - q.tickLower)
    return sorted.map((p, i) => {
        const inRange = a.currentTick >= p.tickLower && a.currentTick < p.tickUpper
        const x0 = tickToX(p.tickLower)
        const x1 = tickToX(p.tickUpper)
        return {
            id: p.id,
            x: x0,
            w: Math.max(2, x1 - x0),
            y: TOP + i * (ROW_H + ROW_GAP),
            inRange,
            color: colorFor(p),
            variant: variantLabel(variantOf(p)),
        }
    })
})

const priceCovered = computed(() => bars.value.some((b) => b.inRange))
const svgHeight = computed(() => TOP + bars.value.length * (ROW_H + ROW_GAP) + 22)
const currentX = computed(() => (axis.value ? tickToX(axis.value.currentTick) : 0))
const nowLineBottom = computed(() => TOP + bars.value.length * (ROW_H + ROW_GAP) - ROW_GAP)

const fmtPrice = (tick: number) => {
    const a = axis.value!
    const pr = tickToPrice(tick, a.d0, a.d1)
    return pr >= 1000 ? pr.toLocaleString('en-US', { maximumFractionDigits: 0 }) : pr.toPrecision(4)
}

// legend entries only when >1 variant (single-variant pair needs no color key)
const legend = computed(() =>
    variantList.value.length > 1
        ? variantList.value.map((v, i) => ({ label: variantLabel(v), color: PALETTE[i % PALETTE.length] }))
        : [],
)
</script>

<template>
    <div v-if="show" class="range-bar">
        <div class="rb-head">
            <span class="rb-title subtle">Range coverage ({{ bars.length }})</span>
            <span v-if="legend.length" class="rb-legend">
                <span v-for="l in legend" :key="l.label" class="rb-leg-item">
                    <span class="rb-swatch" :style="{ background: l.color }"></span>{{ l.label }}
                </span>
            </span>
        </div>
        <svg :viewBox="`0 0 ${WIDTH} ${svgHeight}`" width="100%" :height="svgHeight" class="rb-svg">
            <g v-for="b in bars" :key="b.id">
                <text :x="LABEL_W" :y="b.y + ROW_H / 2" text-anchor="end" dominant-baseline="central" class="rb-id">
                    #{{ b.id }}
                </text>
                <rect :x="TRACK_X" :y="b.y" :width="TRACK_W" :height="ROW_H" rx="3" class="rb-track" />
                <rect :x="b.x" :y="b.y" :width="b.w" :height="ROW_H" rx="3" :fill="b.color"
                    :opacity="b.inRange ? 0.85 : 0.35" />
            </g>
            <!-- current price line through all rows -->
            <line :x1="currentX" :y1="TOP - 2" :x2="currentX" :y2="nowLineBottom"
                :class="priceCovered ? 'rb-now-in' : 'rb-now-out'" />
            <!-- axis labels -->
            <text :x="TRACK_X" :y="svgHeight - 4" text-anchor="start" class="rb-axis">{{ fmtPrice(axis!.lo) }}</text>
            <text :x="currentX" :y="svgHeight - 4" text-anchor="middle"
                :class="priceCovered ? 'rb-axis-now-in' : 'rb-axis-now-out'">{{ fmtPrice(axis!.currentTick) }}</text>
            <text :x="TRACK_X + TRACK_W" :y="svgHeight - 4" text-anchor="end" class="rb-axis">{{ fmtPrice(axis!.hi)
            }}</text>
        </svg>
    </div>
</template>

<style scoped>
.range-bar {
    margin: 12px 0;
}

.rb-head {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 12px;
    margin-bottom: 4px;
    flex-wrap: wrap;
}

.rb-title {
    font-size: 11px;
}

.rb-legend {
    display: flex;
    gap: 12px;
    flex-wrap: wrap;
}

.rb-leg-item {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-size: 10.5px;
    color: var(--muted);
}

.rb-swatch {
    width: 10px;
    height: 10px;
    border-radius: 2px;
    display: inline-block;
}

.rb-svg {
    display: block;
}

.rb-id {
    font-size: 10.5px;
    fill: var(--muted);
    font-family: var(--mono, monospace);
}

.rb-track {
    fill: var(--panel);
}

.rb-axis {
    font-size: 10px;
    fill: var(--muted);
}

.rb-now-in {
    stroke: var(--green);
    stroke-width: 1.5;
    stroke-dasharray: 3 3;
}

.rb-now-out {
    stroke: var(--red);
    stroke-width: 1.5;
    stroke-dasharray: 3 3;
}

.rb-axis-now-in {
    font-size: 10px;
    fill: var(--green);
}

.rb-axis-now-out {
    font-size: 10px;
    fill: var(--red);
}
</style>