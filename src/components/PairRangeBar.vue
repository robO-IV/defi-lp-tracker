<script setup lang="ts">
import { computed } from 'vue'
import type { LPPosition } from '../types/positions'
import { tickToPrice } from '../services/positionCalculator'

/**
 * PairRangeBar — the interactive range ladder for a whole PAIR, across all
 * variants (dex / fee tier), on ONE shared price axis with a single
 * current-price marker. The SVG stays WHOLE — the current-price line runs
 * uninterrupted through every row. Each row is clickable: clicking emits
 * `toggle(id)` so the parent opens/closes that position's detail card BELOW the
 * ladder (the SVG is never split). Rows whose detail is open are highlighted
 * (gold outline + full-opacity bar), matching the expanded card's frame.
 *
 * Row layout, left→right: opened-date · caret · #id · [bar] · value · P&L%
 *
 * Why one axis is valid across variants: it's the SAME pair, so price is the
 * same everywhere — all variant ranges are directly comparable under one marker.
 */

const props = defineProps<{
    positions: LPPosition[]
    openIds?: Set<string> // position ids with their detail open (for highlight)
}>()
const emit = defineEmits<{ (e: 'toggle', id: string): void }>()

const isOpen = (id: string) => !!props.openIds?.has(id)

// active positions only (zero-liquidity has no range to show)
const live = computed(() => props.positions.filter((p) => p.liquidity > 0n))
const show = computed(() => live.value.length >= 2)

// variant → color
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
const colorFor = (p: LPPosition) => PALETTE[variantList.value.indexOf(variantOf(p)) % PALETTE.length]
const variantLabel = (v: string) => {
    const [dex, ft] = v.split(':')
    const dexShort = dex === 'pharaoh-cl' ? 'Pharaoh' : dex === 'uniswap-v3' ? 'Uniswap' : dex
    const ftNum = Number(ft)
    const ftLabel = `${(ftNum / 10000).toFixed(ftNum % 10000 === 0 ? 0 : 2)}%`
    return `${dexShort} · ${ftLabel}`
}

// axis span: min lower → max upper tick, padded; include current price
const axis = computed(() => {
    const ps = live.value
    if (ps.length < 2) return null
    const minTick = Math.min(...ps.map((p) => p.tickLower))
    const maxTick = Math.max(...ps.map((p) => p.tickUpper))
    const currentTick = ps[0].pool.currentTick
    const lo = Math.min(minTick, currentTick)
    const hi = Math.max(maxTick, currentTick)
    const d0 = ps[0].pool.token0.decimals
    const d1 = ps[0].pool.token1.decimals
    const pad = Math.round((hi - lo) * 0.04) || 1
    return { lo: lo - pad, hi: hi + pad, currentTick, d0, d1, span: (hi - lo) + 2 * pad || 1 }
})

// ── SVG layout: date | caret+id | track | value | pnl ──
const DATE_W = 86   // left: opened date
const ID_W = 78     // caret + #id
const VAL_W = 150   // right: value + pnl
const GAP = 8
const WIDTH = 760
const TRACK_X = DATE_W + GAP + ID_W + GAP
const TRACK_W = WIDTH - TRACK_X - GAP - VAL_W
const VAL_X = TRACK_X + TRACK_W + GAP
const ROW_H = 20
const ROW_GAP = 5
const TOP = 8

const tickToX = (tick: number) => {
    const a = axis.value!
    const frac = Math.min(1, Math.max(0, (tick - a.lo) / a.span))
    return TRACK_X + frac * TRACK_W
}

// formatters
const fmtUsd = (n: number | null) =>
    n == null ? '—' : n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 })
const fmtPct = (n: number | null) =>
    n == null ? '—' : (n >= 0 ? '+' : '') + n.toFixed(1) + '%'
const openedShort = (p: LPPosition) =>
    new Date(p.createdAtTimestamp * 1000).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
const pnlPct = (p: LPPosition): number | null => {
    if (p.principalUsd == null || p.principalUsd === 0 || p.currentValueUsd == null) return null
    return ((p.currentValueUsd - p.principalUsd) / p.principalUsd) * 100
}

const rows = computed(() => {
    const a = axis.value
    if (!a) return []
    const sorted = [...live.value].sort((p, q) => p.tickLower - q.tickLower)
    return sorted.map((p, i) => {
        const inRange = a.currentTick >= p.tickLower && a.currentTick < p.tickUpper
        const x0 = tickToX(p.tickLower)
        const x1 = tickToX(p.tickUpper)
        const pl = pnlPct(p)
        return {
            id: p.id,
            date: openedShort(p),
            x: x0,
            w: Math.max(2, x1 - x0),
            y: TOP + i * (ROW_H + ROW_GAP),
            inRange,
            color: colorFor(p),
            value: p.currentValueUsd,
            pnl: pl,
            open: isOpen(p.id),
        }
    })
})

const priceCovered = computed(() => rows.value.some((b) => b.inRange))
const svgHeight = computed(() => TOP + rows.value.length * (ROW_H + ROW_GAP) + 22)
const currentX = computed(() => (axis.value ? tickToX(axis.value.currentTick) : 0))
const nowLineBottom = computed(() => TOP + rows.value.length * (ROW_H + ROW_GAP) - ROW_GAP)

const fmtPrice = (tick: number) => {
    const a = axis.value!
    const pr = tickToPrice(tick, a.d0, a.d1)
    return pr >= 1000 ? pr.toLocaleString('en-US', { maximumFractionDigits: 0 }) : pr.toPrecision(4)
}

const legend = computed(() =>
    variantList.value.length > 1
        ? variantList.value.map((v, i) => ({ label: variantLabel(v), color: PALETTE[i % PALETTE.length] }))
        : [],
)
</script>

<template>
    <div v-if="show" class="range-bar">
        <div class="rb-head">
            <span class="rb-title subtle">Range coverage ({{ rows.length }})</span>
            <span v-if="legend.length" class="rb-legend">
                <span v-for="l in legend" :key="l.label" class="rb-leg-item">
                    <span class="rb-swatch" :style="{ background: l.color }"></span>{{ l.label }}
                </span>
            </span>
        </div>
        <svg :viewBox="`0 0 ${WIDTH} ${svgHeight}`" width="100%" :height="svgHeight" class="rb-svg">
            <g v-for="b in rows" :key="b.id" class="rb-row" :class="{ open: b.open }" role="button" tabindex="0"
                @click="emit('toggle', b.id)" @keydown.enter="emit('toggle', b.id)">
                <!-- full-row hit target + open highlight -->
                <rect :x="0" :y="b.y - 2" :width="WIDTH" :height="ROW_H + 4" rx="5" class="rb-hit"
                    :class="{ open: b.open }" />
                <!-- opened date (far left) -->
                <text :x="0" :y="b.y + ROW_H / 2" dominant-baseline="central" class="rb-date">{{ b.date }}</text>
                <!-- caret + id -->
                <text :x="DATE_W + GAP" :y="b.y + ROW_H / 2" dominant-baseline="central" class="rb-caret">{{ b.open ?
                    '▾' : '▸' }}</text>
                <text :x="DATE_W + GAP + 12" :y="b.y + ROW_H / 2" dominant-baseline="central" class="rb-id"
                    :class="{ open: b.open }">#{{ b.id }}</text>
                <!-- track + range bar -->
                <rect :x="TRACK_X" :y="b.y" :width="TRACK_W" :height="ROW_H" rx="3" class="rb-track" />
                <rect :x="b.x" :y="b.y" :width="b.w" :height="ROW_H" rx="3" :fill="b.color"
                    :opacity="b.open ? 1 : (b.inRange ? 0.85 : 0.35)" />
                <!-- value + pnl (right) -->
                <text :x="VAL_X" :y="b.y + ROW_H / 2" dominant-baseline="central" class="rb-val">{{ fmtUsd(b.value)
                    }}</text>
                <text :x="WIDTH" :y="b.y + ROW_H / 2" text-anchor="end" dominant-baseline="central" class="rb-pnl"
                    :class="{ pos: (b.pnl ?? 0) > 0, neg: (b.pnl ?? 0) < 0 }">{{ fmtPct(b.pnl) }}</text>
            </g>
            <!-- current price line — runs through the WHOLE ladder, never interrupted -->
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

.rb-row {
    cursor: pointer;
}

.rb-hit {
    fill: transparent;
}

.rb-row:hover .rb-hit {
    fill: color-mix(in srgb, var(--text) 5%, transparent);
}

.rb-hit.open {
    fill: color-mix(in srgb, var(--gold) 8%, transparent);
    stroke: color-mix(in srgb, var(--gold) 45%, var(--line));
    stroke-width: 1;
}

.rb-date {
    font-size: 10.5px;
    fill: var(--muted);
}

.rb-caret {
    font-size: 10px;
    fill: var(--muted);
}

.rb-id {
    font-size: 11px;
    fill: var(--muted);
    font-family: var(--mono, monospace);
}

.rb-id.open {
    fill: var(--gold);
    font-weight: 700;
}

.rb-track {
    fill: var(--panel);
}

.rb-val {
    font-size: 11px;
    fill: var(--text);
    font-family: var(--mono, monospace);
}

.rb-pnl {
    font-size: 11px;
    fill: var(--muted);
    font-family: var(--mono, monospace);
}

.rb-pnl.pos {
    fill: var(--green);
}

.rb-pnl.neg {
    fill: var(--red);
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