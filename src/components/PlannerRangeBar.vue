<script setup lang="ts">
import { computed } from 'vue'
import type { LPPosition } from '../types/positions'
import { tickToPrice } from '../services/positionCalculator'

/**
 * PlannerRangeBar — a LIGHT, standalone range ladder for the Entry Planner. It
 * deliberately mimics the Tier-3 PairRangeBar's visual language (same axis math,
 * same 3D bars, current-price line) but is its OWN component so it never touches
 * the real Tier-3 bar. Purpose-built for entry planning, so it strips everything
 * that doesn't serve that: no heat colouring/legend, no caret, no days-since-in-
 * range, no interactivity. Columns: Opened · #id · [bar] · Width · $/tick.
 *
 * It overlays a PROSPECTIVE (planned) range as a dashed row among the user's
 * existing same-pair positions, and flags positions in the exact pool being
 * planned. A summary compares in-range $/tick now vs. the planned $/tick.
 */

const props = defineProps<{
    positions: LPPosition[] // existing same-pair positions (any dex/fee)
    prospective: {
        tickLower: number; tickUpper: number
        currentTick: number; decimals0: number; decimals1: number
        perTickUsd: number | null // the planned position's $/tick (from the Planner)
    }
    highlightPool?: string | null // pool address being planned (flag its rows)
    exitIds?: Set<string>         // position ids checked to EXIT (fund the new position)
}>()
const emit = defineEmits<{ (e: 'toggle-exit', id: string): void }>()

const live = computed(() => props.positions.filter((p) => p.liquidity > 0n))
const isExiting = (id: string) => !!props.exitIds?.has(id)

// ── axis (same formula as the Tier-3 bar) — spans real + prospective ticks ──
const axis = computed(() => {
    const ps = live.value
    const pr = props.prospective
    const lowers = ps.map((p) => p.tickLower); lowers.push(pr.tickLower)
    const uppers = ps.map((p) => p.tickUpper); uppers.push(pr.tickUpper)
    const minTick = Math.min(...lowers)
    const maxTick = Math.max(...uppers)
    const currentTick = ps.length ? ps[0].pool.currentTick : pr.currentTick
    const d0 = ps.length ? ps[0].pool.token0.decimals : pr.decimals0
    const d1 = ps.length ? ps[0].pool.token1.decimals : pr.decimals1
    const lo = Math.min(minTick, currentTick)
    const hi = Math.max(maxTick, currentTick)
    const pad = Math.round((hi - lo) * 0.04) || 1
    return { lo: lo - pad, hi: hi + pad, currentTick, d0, d1, span: (hi - lo) + 2 * pad || 1 }
})

// ── layout (trimmed: no SINCE, no Value, no Return) ──
const EXIT_W = 20       // exit checkbox column (existing-position rows only)
const DATE_W = 58
const ID_W = 76
const WIDTH_W = 56
const PERTICK_W = 88
const GAP = 8
const WIDTH = 820
const DATE_X = EXIT_W + GAP
const ID_X = DATE_X + DATE_W + GAP
const TRACK_X = ID_X + ID_W + GAP
const RIGHT_COLS = WIDTH_W + GAP + PERTICK_W
const TRACK_W = WIDTH - TRACK_X - GAP - RIGHT_COLS
const WIDTH_X = TRACK_X + TRACK_W + GAP
const PERTICK_X = WIDTH // right edge
const HEAD_H = 18
const ROW_H = 30
const ROW_GAP = 7
const TOP = HEAD_H + 8

const tickToX = (tick: number) => {
    const a = axis.value
    const frac = Math.min(1, Math.max(0, (tick - a.lo) / a.span))
    return TRACK_X + frac * TRACK_W
}

// variant colour (same palette idea as Tier-3), so multiple existing positions stay distinct
const variantOf = (p: LPPosition) => `${p.dex}:${p.pool.feeTier}`
const variantList = computed(() => {
    const seen: string[] = []
    for (const p of live.value) { const v = variantOf(p); if (!seen.includes(v)) seen.push(v) }
    return seen
})
const PALETTE = ['var(--green)', 'var(--uni, #ff007a)', 'var(--blue, #4a9eff)', 'var(--amber)']
const colorFor = (p: LPPosition) => PALETTE[variantList.value.indexOf(variantOf(p)) % PALETTE.length]

// ── per-position helpers ──
const priceLo = (p: LPPosition) => tickToPrice(p.tickLower, p.pool.token0.decimals, p.pool.token1.decimals)
const priceHi = (p: LPPosition) => tickToPrice(p.tickUpper, p.pool.token0.decimals, p.pool.token1.decimals)
const widthPctOf = (lo: number, hi: number) => (lo > 0 ? (hi / lo - 1) * 100 : null)
const perTickOf = (p: LPPosition): number | null => {
    const span = p.tickUpper - p.tickLower
    return span > 0 && p.currentValueUsd != null ? p.currentValueUsd / span : null
}
const openedShort = (p: LPPosition) =>
    new Date(p.createdAtTimestamp * 1000).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
const fmtPrice = (pr: number) => (pr >= 1000 ? pr.toLocaleString('en-US', { maximumFractionDigits: 0 }) : pr.toPrecision(4))
const fmtWidth = (n: number | null) => (n == null ? '—' : n.toFixed(1) + '%')
const fmtPerTick = (n: number | null) =>
    n == null ? '—' : '$' + (n >= 1000 ? (n / 1000).toFixed(1) + 'k' : n.toFixed(2))

// capital density → bar thickness (same sqrt-ish spread as Tier-3)
const densityFor = (p: LPPosition) => perTickOf(p) ?? 0
const maxDensity = computed(() => Math.max(1e-9, ...live.value.map(densityFor), props.prospective.perTickUsd ?? 0))
const thicknessFor = (d: number) => {
    const raw = Math.min(1, d / maxDensity.value)
    return (0.16 + 0.84 * Math.pow(raw, 0.85)) * ROW_H
}

const highlightLower = computed(() => props.highlightPool?.toLowerCase() ?? null)
const inHighlightedPool = (p: LPPosition) =>
    !!highlightLower.value && p.pool.address.toLowerCase() === highlightLower.value

// ── rows (existing + prospective), sorted by price desc ──
const rows = computed(() => {
    const a = axis.value
    const out = live.value.map((p) => {
        const lo = priceLo(p), hi = priceHi(p)
        const thick = thicknessFor(densityFor(p))
        return {
            id: p.id,
            prospective: false,
            exiting: isExiting(p.id),
            inPool: inHighlightedPool(p),
            date: openedShort(p),
            x: tickToX(p.tickLower),
            w: Math.max(2, tickToX(p.tickUpper) - tickToX(p.tickLower)),
            thick,
            inRange: a.currentTick >= p.tickLower && a.currentTick < p.tickUpper,
            color: colorFor(p),
            width: widthPctOf(lo, hi),
            perTick: perTickOf(p),
            sortLo: lo,
            title: `Range ${fmtPrice(lo)} – ${fmtPrice(hi)} · ${fmtWidth(widthPctOf(lo, hi))} wide`,
        }
    })

    // prospective (planned) row
    const pr = props.prospective
    const prLo = tickToPrice(pr.tickLower, a.d0, a.d1)
    const prHi = tickToPrice(pr.tickUpper, a.d0, a.d1)
    out.push({
        id: '__plan__',
        prospective: true,
        exiting: false,
        inPool: false,
        date: 'planned',
        x: tickToX(pr.tickLower),
        w: Math.max(2, tickToX(pr.tickUpper) - tickToX(pr.tickLower)),
        thick: thicknessFor(pr.perTickUsd ?? 0),
        inRange: a.currentTick >= pr.tickLower && a.currentTick < pr.tickUpper,
        color: 'var(--gold)',
        width: widthPctOf(prLo, prHi),
        perTick: pr.perTickUsd,
        sortLo: prLo,
        title: `Planned range ${fmtPrice(prLo)} – ${fmtPrice(prHi)}`,
    })

    out.sort((p, q) => q.sortLo - p.sortLo)
    return out.map((r, i) => {
        const y = TOP + i * (ROW_H + ROW_GAP)
        return { ...r, y, barY: y + (ROW_H - r.thick) / 2, glossH: Math.max(1, r.thick * 0.4), bevelH: Math.max(1, r.thick * 0.35) }
    })
})

// ── $/tick summary: total in-range density NOW vs. AFTER this entry ──
// "Now" = sum of $/tick across existing in-range positions. "After" adds the
// planned entry's $/tick ONLY if the planned range is in range (straddles the
// current price) — an intentionally out-of-range entry adds nothing to working
// density, so after == now in that case (and we flag it).
const inRangePerTickNow = computed(() => {
    let sum = 0, any = false
    for (const p of live.value) {
        if (p.status !== 'in-range') continue
        const pt = perTickOf(p)
        if (pt != null) { sum += pt; any = true }
    }
    return any ? sum : (live.value.some((p) => p.status === 'in-range') ? 0 : null)
})
const plannedInRange = computed(() => {
    const a = axis.value, pr = props.prospective
    return a.currentTick >= pr.tickLower && a.currentTick < pr.tickUpper
})
const inRangePerTickAfter = computed(() => {
    const now = inRangePerTickNow.value ?? 0
    const add = plannedInRange.value ? (props.prospective.perTickUsd ?? 0) : 0
    // null only when there's genuinely nothing to show (no existing in-range AND
    // the planned entry is out of range → the metric is unchanged/empty)
    if (inRangePerTickNow.value == null && !plannedInRange.value) return null
    return now + add
})

const svgHeight = computed(() => TOP + rows.value.length * (ROW_H + ROW_GAP) + 20)
const currentX = computed(() => tickToX(axis.value.currentTick))
const nowLineBottom = computed(() => TOP + rows.value.length * (ROW_H + ROW_GAP) - ROW_GAP)
const priceCovered = computed(() => rows.value.some((b) => b.inRange))

const EDGE_HIDE_FRAC = 0.12
const loFrac = computed(() => (axis.value.currentTick - axis.value.lo) / axis.value.span)
const showLoLabel = computed(() => loFrac.value > EDGE_HIDE_FRAC)
const showHiLabel = computed(() => loFrac.value < 1 - EDGE_HIDE_FRAC)
const axisLo = computed(() => fmtPrice(tickToPrice(axis.value.lo, axis.value.d0, axis.value.d1)))
const axisHi = computed(() => fmtPrice(tickToPrice(axis.value.hi, axis.value.d0, axis.value.d1)))
const axisNow = computed(() => fmtPrice(tickToPrice(axis.value.currentTick, axis.value.d0, axis.value.d1)))
</script>

<template>
    <div class="prb">
        <!-- $/tick summary: working in-range density now → after this entry -->
        <div class="prb-summary">
            <span class="prb-sum-label">In-range $/tick</span>
            <span class="prb-sum-flow">
                <strong class="now">{{ fmtPerTick(inRangePerTickNow) }}</strong>
                <span class="prb-arrow">→</span>
                <strong class="after">{{ fmtPerTick(inRangePerTickAfter) }}</strong>
            </span>
            <span class="subtle prb-sum-note">
                <template v-if="plannedInRange">after this entry</template>
                <template v-else>unchanged — planned range is out of range</template>
            </span>
        </div>

        <svg :viewBox="`0 0 ${WIDTH} ${svgHeight}`" width="100%" :height="svgHeight" class="prb-svg">
            <defs>
                <linearGradient id="prb-gloss" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stop-color="#ffffff" stop-opacity="0.6" />
                    <stop offset="100%" stop-color="#ffffff" stop-opacity="0" />
                </linearGradient>
                <linearGradient id="prb-bevel" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stop-color="#000000" stop-opacity="0" />
                    <stop offset="100%" stop-color="#000000" stop-opacity="0.5" />
                </linearGradient>
            </defs>

            <!-- column headers -->
            <g>
                <text :x="0" :y="HEAD_H - 2" class="prb-colhead">Exit</text>
                <text :x="DATE_X" :y="HEAD_H - 2" class="prb-colhead">Opened</text>
                <text :x="ID_X + 12" :y="HEAD_H - 2" class="prb-colhead">NFP#</text>
                <text :x="WIDTH_X + WIDTH_W" :y="HEAD_H - 2" text-anchor="end" class="prb-colhead">Width</text>
                <text :x="PERTICK_X" :y="HEAD_H - 2" text-anchor="end" class="prb-colhead">$/tick</text>
            </g>

            <g v-for="b in rows" :key="b.id" :class="{ prospective: b.prospective, exiting: b.exiting }">
                <!-- EXIT checkbox (existing rows only): click to fund the new position from this one -->
                <g v-if="!b.prospective" class="prb-exit" role="button" tabindex="0" @click="emit('toggle-exit', b.id)"
                    @keydown.enter="emit('toggle-exit', b.id)">
                    <rect :x="0" :y="b.y + ROW_H / 2 - 7" width="14" height="14" rx="3" class="prb-exit-box"
                        :class="{ on: b.exiting }" />
                    <text v-if="b.exiting" :x="7" :y="b.y + ROW_H / 2 + 0.5" text-anchor="middle"
                        dominant-baseline="central" class="prb-exit-check">✕</text>
                </g>
                <!-- in-pool marker -->
                <circle v-if="b.inPool" :cx="DATE_X - 4" :cy="b.y + ROW_H / 2" r="3" class="prb-inpool-dot" />
                <!-- existing rows show the opened date; the prospect row shows only PLAN -->
                <text v-if="!b.prospective" :x="DATE_X" :y="b.y + ROW_H / 2" dominant-baseline="central"
                    class="prb-date">{{
                    b.date }}</text>
                <text v-if="!b.prospective" :x="ID_X + 12" :y="b.y + ROW_H / 2" dominant-baseline="central"
                    class="prb-id">#{{
                    b.id }}</text>
                <text v-else :x="DATE_X" :y="b.y + ROW_H / 2" dominant-baseline="central"
                    class="prb-plan-tag">PLAN</text>

                <!-- track -->
                <rect :x="TRACK_X" :y="b.y" :width="TRACK_W" :height="ROW_H" rx="3" class="prb-track" />

                <!-- prospective: dashed outline; real: 3D fill -->
                <rect v-if="b.prospective" :x="b.x" :y="b.barY" :width="b.w" :height="b.thick" rx="3"
                    class="prb-prosp-bar" :class="{ inrange: b.inRange }" :aria-label="b.title" />
                <template v-else>
                    <rect :x="b.x + 1" :y="b.barY + 3" :width="b.w" :height="b.thick" rx="3" class="prb-shadow" />
                    <rect :x="b.x" :y="b.barY" :width="b.w" :height="b.thick" rx="3" :fill="b.color"
                        :opacity="b.inRange ? 0.92 : 0.4" :aria-label="b.title" />
                    <rect :x="b.x" :y="b.barY" :width="b.w" :height="b.glossH" rx="3" fill="url(#prb-gloss)"
                        :opacity="b.inRange ? 0.5 : 0.2" pointer-events="none" />
                    <rect :x="b.x" :y="b.barY + b.thick - b.bevelH" :width="b.w" :height="b.bevelH" rx="3"
                        fill="url(#prb-bevel)" :opacity="b.inRange ? 0.45 : 0.2" pointer-events="none" />
                </template>

                <text :x="WIDTH_X + WIDTH_W" :y="b.y + ROW_H / 2" text-anchor="end" dominant-baseline="central"
                    class="prb-num">{{ fmtWidth(b.width) }}</text>
                <text :x="PERTICK_X" :y="b.y + ROW_H / 2" text-anchor="end" dominant-baseline="central" class="prb-num"
                    :class="{ plan: b.prospective }">{{ fmtPerTick(b.perTick) }}</text>
            </g>

            <!-- current price line -->
            <line :x1="currentX" :y1="TOP - 2" :x2="currentX" :y2="nowLineBottom"
                :class="priceCovered ? 'prb-now-in' : 'prb-now-out'" />
            <text v-if="showLoLabel" :x="TRACK_X" :y="svgHeight - 3" text-anchor="start" class="prb-axis">{{ axisLo
                }}</text>
            <text :x="currentX" :y="svgHeight - 3" text-anchor="middle"
                :class="priceCovered ? 'prb-axis-now-in' : 'prb-axis-now-out'">{{ axisNow }}</text>
            <text v-if="showHiLabel" :x="TRACK_X + TRACK_W" :y="svgHeight - 3" text-anchor="end" class="prb-axis">{{
                axisHi
                }}</text>
        </svg>
    </div>
</template>

<style scoped>
.prb {
    margin: 4px 0;
}

.prb-summary {
    display: flex;
    align-items: baseline;
    gap: 10px;
    margin-bottom: 10px;
    flex-wrap: wrap;
}

.prb-sum-label {
    font-size: 10px;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--muted);
}

.prb-sum-flow {
    display: inline-flex;
    align-items: baseline;
    gap: 8px;
}

.prb-sum-flow strong {
    font-size: 15px;
}

.prb-sum-flow .now {
    color: var(--muted);
}

.prb-sum-flow .after {
    color: var(--gold);
}

.prb-arrow {
    color: var(--muted);
    font-size: 13px;
}

.prb-sum-note {
    font-size: 10.5px;
}

.prb-svg {
    display: block;
}

.prb-colhead {
    font-size: 9.5px;
    fill: var(--muted);
    text-transform: uppercase;
    letter-spacing: 0.05em;
}

.prb-date {
    font-size: 10.5px;
    fill: var(--muted);
}

.prb-date.prosp {
    fill: var(--gold);
    font-weight: 600;
}

.prb-id {
    font-size: 11px;
    fill: var(--muted);
    font-family: var(--mono, monospace);
}

.prb-plan-tag {
    font-size: 9.5px;
    fill: var(--gold);
    font-weight: 700;
    letter-spacing: 0.05em;
    font-family: var(--mono, monospace);
}

.prb-track {
    fill: var(--panel);
    stroke: color-mix(in srgb, var(--line) 60%, transparent);
    stroke-width: 0.5;
}

.prb-shadow {
    fill: rgba(0, 0, 0, 0.45);
}

.prb-prosp-bar {
    fill: color-mix(in srgb, var(--gold) 12%, transparent);
    stroke: var(--gold);
    stroke-width: 1.4;
    stroke-dasharray: 5 3;
}

.prb-prosp-bar.inrange {
    fill: color-mix(in srgb, var(--gold) 22%, transparent);
}

.prb-inpool-dot {
    fill: var(--gold);
}

/* exit checkbox */
.prb-exit {
    cursor: pointer;
}

.prb-exit-box {
    fill: var(--panel);
    stroke: var(--line);
    stroke-width: 1;
}

.prb-exit:hover .prb-exit-box {
    stroke: var(--red);
}

.prb-exit-box.on {
    fill: color-mix(in srgb, var(--red) 20%, transparent);
    stroke: var(--red);
}

.prb-exit-check {
    fill: var(--red);
    font-size: 11px;
    font-weight: 700;
}

/* a row marked for exit dims (its capital is leaving) */
.exiting .prb-date,
.exiting .prb-id,
.exiting .prb-num {
    opacity: 0.5;
}

.prb-num {
    font-size: 11px;
    fill: var(--text);
    font-family: var(--mono, monospace);
}

.prb-num.plan {
    fill: var(--gold);
    font-weight: 600;
}

.prb-axis {
    font-size: 10px;
    fill: var(--muted);
}

.prb-now-in {
    stroke: var(--green);
    stroke-width: 1.5;
    stroke-dasharray: 3 3;
}

.prb-now-out {
    stroke: var(--red);
    stroke-width: 1.5;
    stroke-dasharray: 3 3;
}

.prb-axis-now-in {
    font-size: 10px;
    fill: var(--green);
}

.prb-axis-now-out {
    font-size: 10px;
    fill: var(--red);
}
</style>