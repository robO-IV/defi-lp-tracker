<script setup lang="ts">
import { computed } from 'vue'
import type { LPPosition } from '../types/positions'
import { tickToPrice } from '../services/positionCalculator'
import { useClaimsStore } from '../stores/claimsStore'

/**
 * PairRangeBar — interactive range ladder for a whole PAIR, across all variants,
 * on ONE shared price axis with a single current-price marker. The SVG stays
 * WHOLE; clicking a row emits `toggle(id)` so the parent opens the detail card
 * BELOW the ladder. Open rows are highlighted (gold outline + full-opacity bar).
 *
 * Columns: date · caret · #id · [bar] · width · value · total-return
 * Rows sort by PRICE DESCENDING (higher price on top) — reads like a chart,
 * in whatever orientation the pool denominates the pair.
 * Hover a bar for its lower/upper price and % distance from current each way.
 */

const props = defineProps<{
    positions: LPPosition[]
    openIds?: Set<string>
}>()
const emit = defineEmits<{ (e: 'toggle', id: string): void }>()
const claims = useClaimsStore()

const isOpen = (id: string) => !!props.openIds?.has(id)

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

// ── layout: date | caret+id | track | width | value | return ──
const DATE_W = 72
const ID_W = 76
const WIDTH_W = 60
const VAL_W = 86
const RET_W = 64
const GAP = 8
const WIDTH = 820
const TRACK_X = DATE_W + GAP + ID_W + GAP
const RIGHT_COLS = WIDTH_W + GAP + VAL_W + GAP + RET_W
const TRACK_W = WIDTH - TRACK_X - GAP - RIGHT_COLS
const WIDTH_X = TRACK_X + TRACK_W + GAP          // width col (right-anchored at WIDTH_X + WIDTH_W)
const VAL_X = WIDTH_X + WIDTH_W + GAP            // value col
const RET_X = WIDTH                               // return col (right edge)
const HEAD_H = 16
const ROW_H = 20
const ROW_GAP = 5
const TOP = HEAD_H + 8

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

// per-position price helpers
const priceLo = (p: LPPosition) => tickToPrice(p.tickLower, p.pool.token0.decimals, p.pool.token1.decimals)
const priceHi = (p: LPPosition) => tickToPrice(p.tickUpper, p.pool.token0.decimals, p.pool.token1.decimals)
const priceNow = (p: LPPosition) => tickToPrice(p.pool.currentTick, p.pool.token0.decimals, p.pool.token1.decimals)
// INTRINSIC concentration width: upper/lower − 1. Describes the position's OWN
// size, independent of where current price sits — so it stays meaningful whether
// the position is in range, above, or below it (an out-of-range band isn't
// "wide" just because price moved away). This is the right basis for a column
// that compares positions' concentration. The hover carries the distance-from-
// current context (−X% / +Y%) for the "how far out" view.
const widthPct = (p: LPPosition) => {
    const lo = priceLo(p)
    return lo > 0 ? (priceHi(p) / lo - 1) * 100 : null
}
const fmtWidth = (n: number | null) => (n == null ? '—' : n.toFixed(1) + '%')
const fmtPrice = (pr: number) => (pr >= 1000 ? pr.toLocaleString('en-US', { maximumFractionDigits: 0 }) : pr.toPrecision(4))

// total return per position = (unclaimed + claimed + emissions + capital P&L) ÷ principal
const totalReturn = (p: LPPosition): number | null => {
    if (p.principalUsd == null || p.principalUsd === 0 || p.currentValueUsd == null) return null
    const unclaimed = p.fees.totalUsd ?? 0
    const claimed = claims.totalFor(p.chain, p.id)
    const rewards = p.rewards.reduce((s, r) => s + (r.usd ?? 0), 0)
    const pnl = p.currentValueUsd - p.principalUsd
    return ((unclaimed + claimed + rewards + pnl) / p.principalUsd) * 100
}

// hover tooltip text for a bar
const barTitle = (p: LPPosition) => {
    const lo = priceLo(p), hi = priceHi(p), now = priceNow(p)
    const loPct = now > 0 ? ((lo - now) / now) * 100 : 0
    const hiPct = now > 0 ? ((hi - now) / now) * 100 : 0
    return `Range: ${fmtPrice(lo)} – ${fmtPrice(hi)}\nLower ${loPct.toFixed(1)}% · Upper +${hiPct.toFixed(1)}% from current`
}

const rows = computed(() => {
    const a = axis.value
    if (!a) return []
    // sort by PRICE descending → higher price on top (chart-like)
    const sorted = [...live.value].sort((p, q) => priceLo(q) - priceLo(p))
    return sorted.map((p, i) => {
        const inRange = a.currentTick >= p.tickLower && a.currentTick < p.tickUpper
        const x0 = tickToX(p.tickLower)
        const x1 = tickToX(p.tickUpper)
        return {
            id: p.id,
            date: openedShort(p),
            x: x0,
            w: Math.max(2, x1 - x0),
            y: TOP + i * (ROW_H + ROW_GAP),
            inRange,
            color: colorFor(p),
            width: widthPct(p),
            value: p.currentValueUsd,
            ret: totalReturn(p),
            title: barTitle(p),
            open: isOpen(p.id),
        }
    })
})

const priceCovered = computed(() => rows.value.some((b) => b.inRange))
const svgHeight = computed(() => TOP + rows.value.length * (ROW_H + ROW_GAP) + 22)
const currentX = computed(() => (axis.value ? tickToX(axis.value.currentTick) : 0))
const nowLineBottom = computed(() => TOP + rows.value.length * (ROW_H + ROW_GAP) - ROW_GAP)

// axis label overlap fix: hide an edge label when the current-price marker is
// within ~12% of the track of that edge (the current label carries the value).
const EDGE_HIDE_FRAC = 0.12
const loFrac = computed(() => (axis.value ? (axis.value.currentTick - axis.value.lo) / axis.value.span : 0.5))
const showLoLabel = computed(() => loFrac.value > EDGE_HIDE_FRAC)
const showHiLabel = computed(() => loFrac.value < 1 - EDGE_HIDE_FRAC)
const axisLo = computed(() => (axis.value ? fmtPrice(tickToPrice(axis.value.lo, axis.value.d0, axis.value.d1)) : ''))
const axisHi = computed(() => (axis.value ? fmtPrice(tickToPrice(axis.value.hi, axis.value.d0, axis.value.d1)) : ''))
const axisNow = computed(() => (axis.value ? fmtPrice(tickToPrice(axis.value.currentTick, axis.value.d0, axis.value.d1)) : ''))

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
            <!-- column headers -->
            <g class="rb-headrow">
                <text :x="0" :y="HEAD_H - 4" class="rb-colhead">Opened</text>
                <text :x="DATE_W + GAP + 12" :y="HEAD_H - 4" class="rb-colhead">#</text>
                <text :x="WIDTH_X + WIDTH_W" :y="HEAD_H - 4" text-anchor="end" class="rb-colhead">Width</text>
                <text :x="VAL_X + VAL_W" :y="HEAD_H - 4" text-anchor="end" class="rb-colhead">Value</text>
                <text :x="RET_X" :y="HEAD_H - 4" text-anchor="end" class="rb-colhead">Return</text>
            </g>

            <g v-for="b in rows" :key="b.id" class="rb-row" :class="{ open: b.open }" role="button" tabindex="0"
                @click="emit('toggle', b.id)" @keydown.enter="emit('toggle', b.id)">
                <rect :x="0" :y="b.y - 2" :width="WIDTH" :height="ROW_H + 4" rx="5" class="rb-hit"
                    :class="{ open: b.open }" />
                <text :x="0" :y="b.y + ROW_H / 2" dominant-baseline="central" class="rb-date">{{ b.date }}</text>
                <text :x="DATE_W + GAP" :y="b.y + ROW_H / 2" dominant-baseline="central" class="rb-caret">{{ b.open ?
                    '▾' : '▸' }}</text>
                <text :x="DATE_W + GAP + 12" :y="b.y + ROW_H / 2" dominant-baseline="central" class="rb-id"
                    :class="{ open: b.open }">#{{ b.id }}</text>
                <!-- track + range bar (hover for prices) -->
                <rect :x="TRACK_X" :y="b.y" :width="TRACK_W" :height="ROW_H" rx="3" class="rb-track" />
                <rect :x="b.x" :y="b.y" :width="b.w" :height="ROW_H" rx="3" :fill="b.color"
                    :opacity="b.open ? 1 : (b.inRange ? 0.85 : 0.35)">
                    <title>{{ b.title }}</title>
                </rect>
                <!-- width · value · return -->
                <text :x="WIDTH_X + WIDTH_W" :y="b.y + ROW_H / 2" text-anchor="end" dominant-baseline="central"
                    class="rb-width">{{ fmtWidth(b.width) }}</text>
                <text :x="VAL_X + VAL_W" :y="b.y + ROW_H / 2" text-anchor="end" dominant-baseline="central"
                    class="rb-val">{{ fmtUsd(b.value) }}</text>
                <text :x="RET_X" :y="b.y + ROW_H / 2" text-anchor="end" dominant-baseline="central" class="rb-ret"
                    :class="{ pos: (b.ret ?? 0) > 0, neg: (b.ret ?? 0) < 0 }">{{ fmtPct(b.ret) }}</text>
            </g>

            <!-- current price line — through the WHOLE ladder -->
            <line :x1="currentX" :y1="TOP - 2" :x2="currentX" :y2="nowLineBottom"
                :class="priceCovered ? 'rb-now-in' : 'rb-now-out'" />
            <!-- axis labels (edge labels suppressed when the current marker is near them) -->
            <text v-if="showLoLabel" :x="TRACK_X" :y="svgHeight - 4" text-anchor="start" class="rb-axis">{{ axisLo
                }}</text>
            <text :x="currentX" :y="svgHeight - 4" text-anchor="middle"
                :class="priceCovered ? 'rb-axis-now-in' : 'rb-axis-now-out'">{{ axisNow }}</text>
            <text v-if="showHiLabel" :x="TRACK_X + TRACK_W" :y="svgHeight - 4" text-anchor="end" class="rb-axis">{{
                axisHi }}</text>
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

.rb-colhead {
    font-size: 9.5px;
    fill: var(--muted);
    text-transform: uppercase;
    letter-spacing: 0.05em;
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

.rb-width {
    font-size: 10.5px;
    fill: var(--muted);
    font-family: var(--mono, monospace);
}

.rb-val {
    font-size: 11px;
    fill: var(--text);
    font-family: var(--mono, monospace);
}

.rb-ret {
    font-size: 11px;
    fill: var(--muted);
    font-family: var(--mono, monospace);
}

.rb-ret.pos {
    fill: var(--green);
}

.rb-ret.neg {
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