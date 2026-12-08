<script setup lang="ts">
import { computed } from 'vue'
import type { LPPosition } from '../types/positions'
import { tickToPrice } from '../services/positionCalculator'
import { useClaimsStore } from '../stores/claimsStore'
import { usePositionHistoryStore } from '../stores/positionHistoryStore'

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
    // OPTIONAL (Entry Planner use) — additive; when absent the bar is unchanged.
    // A prospective (not-yet-opened) entry to overlay as a distinct dashed row,
    // so a planned range sits in context of existing positions. Ticks expand the
    // axis like a real position. No heat/claims/value — it's hypothetical.
    // currentTick/decimals let the axis render even with ZERO existing positions
    // (planning a pair you don't hold yet); ignored when real positions exist.
    prospective?: {
        tickLower: number; tickUpper: number; feeTier: number; label?: string
        currentTick?: number; decimals0?: number; decimals1?: number
    } | null
    // OPTIONAL — flag real rows that belong to this exact pool (the one being
    // planned), to distinguish them from other pools/dexes of the same pair.
    highlightPool?: string | null
}>()
const emit = defineEmits<{ (e: 'toggle', id: string): void }>()
const claims = useClaimsStore()
const history = usePositionHistoryStore()

const isOpen = (id: string) => !!props.openIds?.has(id)

// "live" = an open position with value. Keys off currentValueUsd, NOT raw
// liquidity: a position RESTORED from history has value but liquidity 0n (the
// snapshot doesn't carry raw liquidity), and gating on liquidity hid the whole
// ladder on restore — so pairs wouldn't expand. Value > 0 is the real intent
// (a closed position has none; a live or restored-open one does).
const live = computed(() =>
    props.positions.filter((p) => (p.currentValueUsd ?? 0) > 0 || p.liquidity > 0n),
)
// With a prospective overlay, show even a single existing position (the point is
// to see the planned range against whatever you already hold — or against none).
const show = computed(() => live.value.length >= 2 || (!!props.prospective && live.value.length >= 0))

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
    const prosp = props.prospective
    // need either ≥2 real positions, or a prospective overlay to anchor the axis
    if (ps.length < 2 && !prosp) return null

    // collect the tick extents from real positions AND the prospective entry
    const lowers = ps.map((p) => p.tickLower)
    const uppers = ps.map((p) => p.tickUpper)
    if (prosp) { lowers.push(prosp.tickLower); uppers.push(prosp.tickUpper) }
    const minTick = Math.min(...lowers)
    const maxTick = Math.max(...uppers)

    // currentTick + decimals come from a real position when present, else from
    // the prospective (the Planner supplies the pool's live values).
    const currentTick = ps.length ? ps[0].pool.currentTick : (prosp?.currentTick ?? Math.round((minTick + maxTick) / 2))
    const d0 = ps.length ? ps[0].pool.token0.decimals : (prosp?.decimals0 ?? 18)
    const d1 = ps.length ? ps[0].pool.token1.decimals : (prosp?.decimals1 ?? 18)

    const lo = Math.min(minTick, currentTick)
    const hi = Math.max(maxTick, currentTick)
    const pad = Math.round((hi - lo) * 0.04) || 1
    return { lo: lo - pad, hi: hi + pad, currentTick, d0, d1, span: (hi - lo) + 2 * pad || 1 }
})

// ── layout: date | since-in-range | caret+id | track | width | value | return ──
const DATE_W = 62
const SINCE_W = 46   // "since in range" (now / Nd out)
const ID_W = 76
const WIDTH_W = 60
const VAL_W = 86
const RET_W = 64
const GAP = 8
const WIDTH = 880
const SINCE_X = DATE_W + GAP                      // since col start
const ID_X = SINCE_X + SINCE_W + GAP              // caret + #id start
const TRACK_X = ID_X + ID_W + GAP
const RIGHT_COLS = WIDTH_W + GAP + VAL_W + GAP + RET_W
const TRACK_W = WIDTH - TRACK_X - GAP - RIGHT_COLS
const WIDTH_X = TRACK_X + TRACK_W + GAP          // width col (right-anchored at WIDTH_X + WIDTH_W)
const VAL_X = WIDTH_X + WIDTH_W + GAP            // value col
const RET_X = WIDTH                               // return col (right edge)
const HEAD_H = 26       // room for the two-line "Since In / Range" header
const ROW_H = 30        // taller rows give the density-thickness spread more room
const ROW_GAP = 7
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

// "since in range" — how long out of range (from position memory). In range → "now".
const sinceInRange = (p: LPPosition): string => {
    if (p.status === 'in-range') return 'now'
    const d = history.daysSinceInRange(p.chain, p.id)
    if (d == null) return '' // never proven in range → blank (don't report days-since-mint)
    if (d < 1) return '<1d'
    return `${Math.round(d)}d`
}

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

// ── yield APR per position (annualized) — heat v2: gated by position memory ──
// Despite the legacy name, this is TOTAL yield (fees + claimed + emissions), so
// an all-emissions pool (e.g. WETH.e/WAVAX on PHAR) still reads as earning.
const nowSec = Date.now() / 1000
const daysHeldFor = (p: LPPosition) => (nowSec - p.createdAtTimestamp) / 86400

// Heat state per position, carrying BOTH the APR and whether it's alive, so the
// color layer can give an alive floor (minimum glow = "it's live") independent
// of how high the yield ramps. Returns null when there's nothing to color
// (unproven or no principal).
interface PosHeat { apr: number; alive: boolean }
const heatFor = (p: LPPosition): PosHeat | null => {
    if (p.principalUsd == null || p.principalUsd <= 0) return null

    // HEAT v2 gates (position memory, independent of claiming):
    //  - UNLOCK: proven activity (≥2 in-range days in a 7d window). Until proven,
    //    no heat at all — avoids coloring a position that's never earned.
    //  - ALIVE: an in-range day in the last 7 days. Absence of a recent in-range
    //    sighting (out of range OR just not refreshed) → dead/matte.
    const { unlocked, alive } = history.heatState(p.chain, p.id)
    if (!unlocked) return null // unproven → neutral (no tint)
    if (!alive) return { apr: 0, alive: false } // proven but quiet ≥7d → dead/matte

    // APR = LIFETIME total yield (fees + claimed + emissions) ÷ principal ÷ age.
    // Deteriorates as a position idles (age grows, earnings flat).
    const days = Math.max(1 / 24, daysHeldFor(p))
    const emissionsUsd = p.rewards.reduce((sum, r) => sum + (r.usd ?? 0), 0)
    const lifetimeYield = (p.fees.totalUsd ?? 0) + claims.totalFor(p.chain, p.id) + emissionsUsd
    const apr = (lifetimeYield / p.principalUsd) * (365 / days) * 100
    return { apr, alive: true }
}

/**
 * Heat color from total-yield APR (same APR → same color across time, for
 * forecasting). Two layers:
 *   1. ALIVE FLOOR — any unlocked + alive position gets at least a dim ember,
 *      even at low APR. Proof-of-life: a healthy correlated/emissions pair (e.g.
 *      WETH.e/WAVAX earning ~16% emissions) should never read as dead just
 *      because it's below the fee-farming band. Brightens from the floor up to
 *      the ramp entry as APR climbs 0 → 30%.
 *   2. YIELD RAMP — above 30% the warm band takes over: amber → gold → orange,
 *      brightness tracking how hot the yield is (30% → 240%).
 * Returns null (matte, no tint) only when apr is null (unproven) or the position
 * is DEAD (proven but no in-range day in 7d).
 */
// alive floor ember (dim, cool amber) → ramp entry. Everything below HEAT_STOPS[0].
const ALIVE_FLOOR_RGB: [number, number, number] = [150, 110, 52] // dim ember
// amber → gold → orange (no red — red reads as "bad" and collides with P&L)
const HEAT_STOPS: { at: number; rgb: [number, number, number] }[] = [
    { at: 30, rgb: [200, 146, 58] },   // amber (entry of the warm band)
    { at: 90, rgb: [240, 198, 78] },   // gold (peak brightness)
    { at: 160, rgb: [242, 160, 52] },  // warm orange
    { at: 240, rgb: [236, 124, 36] },  // deep orange (hot ceiling)
]
const lerp = (a: number, b: number, t: number) => a + (b - a) * t
const lerpRgb = (a: [number, number, number], b: [number, number, number], t: number): [number, number, number] =>
    [Math.round(lerp(a[0], b[0], t)), Math.round(lerp(a[1], b[1], t)), Math.round(lerp(a[2], b[2], t))]

// APR → color WITHIN the warm ramp (apr ≥ 30). Below 30 is handled by the floor.
const rampRgb = (apr: number): [number, number, number] => {
    const stops = HEAT_STOPS
    const last = stops[stops.length - 1]
    if (apr >= last.at) return last.rgb
    for (let i = 0; i < stops.length - 1; i++) {
        const s0 = stops[i], s1 = stops[i + 1]
        if (apr >= s0.at && apr <= s1.at) {
            return lerpRgb(s0.rgb, s1.rgb, (apr - s0.at) / (s1.at - s0.at || 1))
        }
    }
    return last.rgb
}

// Full heat resolution, honoring the alive floor. null = matte.
const heatRgb = (h: PosHeat | null): [number, number, number] | null => {
    if (h == null) return null
    if (!h.alive) return null // dead → matte
    const entry = HEAT_STOPS[0]
    if (h.apr >= entry.at) return rampRgb(h.apr)
    // alive but below the ramp: ember floor brightening toward the ramp entry
    const t = Math.max(0, Math.min(1, h.apr / entry.at))
    return lerpRgb(ALIVE_FLOOR_RGB, entry.rgb, t)
}
// row wash (subtle, always visible) + track accent (vivid where empty space shows)
const rowHeat = (h: PosHeat | null) => {
    const c = heatRgb(h)
    return c ? `rgba(${c[0]},${c[1]},${c[2]},0.14)` : 'transparent'
}
const trackHeat = (h: PosHeat | null) => {
    const c = heatRgb(h)
    return c ? `rgba(${c[0]},${c[1]},${c[2]},0.48)` : 'var(--panel)'
}

// ── capital density → bar thickness: currentValue per tick, pair-relative ──
const densityFor = (p: LPPosition): number => {
    const span = p.tickUpper - p.tickLower
    if (span <= 0 || p.currentValueUsd == null) return 0
    return p.currentValueUsd / span
}
const maxDensity = computed(() => Math.max(1e-9, ...live.value.map(densityFor)))
// thickness as a fraction of ROW_H: thin floor 0.28 so the LEAST dense bars are
// clearly slender, full height at max density — a wide pronounced spread so
// concentration reads at a glance. sqrt eases the low end up a touch so mid
// positions still have presence.
const thicknessFor = (p: LPPosition) => {
    const raw = Math.min(1, densityFor(p) / maxDensity.value)
    // dramatic spread: thin floor 0.16 so low-density bars are clearly slender,
    // full height at max density. pow(0.85) keeps the curve closer to linear so
    // the densest genuinely dominate (less low-end lift than before).
    const frac = Math.pow(raw, 0.85)
    return (0.16 + 0.84 * frac) * ROW_H
}

// hover tooltip text for a bar
const barTitle = (p: LPPosition) => {
    const lo = priceLo(p), hi = priceHi(p), now = priceNow(p)
    const loPct = now > 0 ? ((lo - now) / now) * 100 : 0
    const hiPct = now > 0 ? ((hi - now) / now) * 100 : 0
    return `Range: ${fmtPrice(lo)} – ${fmtPrice(hi)}\nLower ${loPct.toFixed(1)}% · Upper +${hiPct.toFixed(1)}% from current`
}

const highlightLower = computed(() => props.highlightPool?.toLowerCase() ?? null)
const inHighlightedPool = (p: LPPosition) =>
    !!highlightLower.value && p.pool.address.toLowerCase() === highlightLower.value

const rows = computed(() => {
    const a = axis.value
    if (!a) return []
    // sort by PRICE descending → higher price on top (chart-like)
    const sorted = [...live.value].sort((p, q) => priceLo(q) - priceLo(p))
    const realRows = sorted.map((p, i) => {
        const inRange = a.currentTick >= p.tickLower && a.currentTick < p.tickUpper
        const x0 = tickToX(p.tickLower)
        const x1 = tickToX(p.tickUpper)
        const rowY = TOP + i * (ROW_H + ROW_GAP)
        const heat = heatFor(p)
        const apr = heat?.apr ?? null
        const thick = thicknessFor(p)         // bar height (≤ ROW_H) by capital density
        const barY = rowY + (ROW_H - thick) / 2 // vertically centered in the row
        const glossH = Math.max(1, thick * 0.4) // top-highlight height for 3D feel
        const bevelH = Math.max(1, thick * 0.35) // dark bottom bevel height
        return {
            id: p.id,
            prospective: false,
            inPool: inHighlightedPool(p),
            date: openedShort(p),
            since: sinceInRange(p),
            sinceNow: p.status === 'in-range',
            x: x0,
            w: Math.max(2, x1 - x0),
            y: rowY,
            barY,
            thick,
            glossH,
            bevelH,
            inRange,
            color: colorFor(p),
            width: widthPct(p),
            value: p.currentValueUsd,
            ret: totalReturn(p),
            apr,
            rowHeat: rowHeat(heat),
            trackHeat: trackHeat(heat),
            title: barTitle(p),
            open: isOpen(p.id),
            prospLo: priceLo(p), // sort key for merging the prospective row
        }
    })

    // append the prospective (planned) entry as a distinct row, if provided
    const prosp = props.prospective
    if (prosp) {
        const prLo = tickToPrice(prosp.tickLower, a.d0, a.d1)
        const prHi = tickToPrice(prosp.tickUpper, a.d0, a.d1)
        const now = tickToPrice(a.currentTick, a.d0, a.d1)
        const inRange = a.currentTick >= prosp.tickLower && a.currentTick < prosp.tickUpper
        const x0 = tickToX(prosp.tickLower)
        const x1 = tickToX(prosp.tickUpper)
        const width = prLo > 0 ? (prHi / prLo - 1) * 100 : null
        const loPct = now > 0 ? ((prLo - now) / now) * 100 : 0
        const hiPct = now > 0 ? ((prHi - now) / now) * 100 : 0
        const prospRow = {
            id: '__prospective__',
            prospective: true,
            inPool: false,
            date: 'planned',
            since: '',
            sinceNow: false,
            x: x0,
            w: Math.max(2, x1 - x0),
            y: 0,          // y is reassigned after the price-sort below
            barY: 0,
            thick: ROW_H * 0.74, // fixed medium thickness — it has no density
            glossH: 1,
            bevelH: 1,
            inRange,
            color: 'var(--gold)',
            width,
            value: null as number | null,
            ret: null as number | null,
            apr: null as number | null,
            rowHeat: 'transparent',
            trackHeat: 'var(--panel)',
            title: `Planned range: ${fmtPrice(prLo)} – ${fmtPrice(prHi)}\nLower ${loPct.toFixed(1)}% · Upper +${hiPct.toFixed(1)}% from current`,
            open: false,
            prospLo: prLo,
        }
        realRows.push(prospRow)
    }

    // re-sort by price desc (so the prospective row lands in price order), then
    // reassign row Y positions and bar vertical centering.
    realRows.sort((p, q) => q.prospLo - p.prospLo)
    realRows.forEach((r, i) => {
        r.y = TOP + i * (ROW_H + ROW_GAP)
        r.barY = r.y + (ROW_H - r.thick) / 2
    })
    return realRows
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

// ── heat legend (vertical, left of the ladder) — answers "why this color?" ──
// Ordered hot → cool (top to bottom) to mirror the ramp. Each entry is a
// swatch color + a short meaning. Built from the same stops/floor as the glow.
const rgbCss = (c: [number, number, number], a = 0.9) => `rgba(${c[0]},${c[1]},${c[2]},${a})`
const heatLegend = computed(() => [
    { color: rgbCss(HEAT_STOPS[3].rgb), label: 'Hot', detail: '≥240% APR' },
    { color: rgbCss(HEAT_STOPS[2].rgb), label: 'Warm', detail: '~160%' },
    { color: rgbCss(HEAT_STOPS[1].rgb), label: 'Gold', detail: '~90%' },
    { color: rgbCss(HEAT_STOPS[0].rgb), label: 'Amber', detail: '30%' },
    { color: rgbCss(ALIVE_FLOOR_RGB), label: 'Alive', detail: 'in range, low yield' },
    { color: 'transparent', label: 'Matte', detail: 'dead or unproven', matte: true },
])
// only worth showing the legend once at least one row carries heat
const anyHeat = computed(() => rows.value.some((b) => b.rowHeat !== 'transparent'))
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
        <!-- heat scale — compact inline row (why a bar glows). Replaces the old tall
             side panel, which left an L-shaped gap next to a short 2-row ladder. -->
        <div v-if="anyHeat" class="rb-heatrow" aria-label="Heat scale">
            <span class="rb-hr-title">Heat</span>
            <span v-for="h in heatLegend" :key="h.label" class="rb-hr-item" :title="`${h.label} — ${h.detail}`">
                <span class="rb-hr-swatch" :class="{ matte: h.matte }"
                    :style="h.matte ? {} : { background: h.color }"></span>
                <b>{{ h.label }}</b><i>{{ h.detail }}</i>
            </span>
            <span class="rb-hr-note">yield = fees + emissions, annualized ÷ age</span>
        </div>
        <div class="rb-body">
            <svg :viewBox="`0 0 ${WIDTH} ${svgHeight}`" width="100%" :height="svgHeight" class="rb-svg">
                <defs>
                    <!-- top gloss for the 3D bar feel -->
                    <linearGradient id="rb-gloss" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="0%" stop-color="#ffffff" stop-opacity="0.7" />
                        <stop offset="100%" stop-color="#ffffff" stop-opacity="0" />
                    </linearGradient>
                    <!-- bottom bevel (dark) for depth -->
                    <linearGradient id="rb-bevel" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="0%" stop-color="#000000" stop-opacity="0" />
                        <stop offset="100%" stop-color="#000000" stop-opacity="0.55" />
                    </linearGradient>
                </defs>
                <!-- column headers (single-line labels align to the 2nd line of "Since In / Range") -->
                <g class="rb-headrow">
                    <text :x="0" :y="HEAD_H - 4" class="rb-colhead">Opened</text>
                    <text :x="SINCE_X" :y="HEAD_H - 14" class="rb-colhead">
                        <tspan :x="SINCE_X" dy="0">Since In</tspan>
                        <tspan :x="SINCE_X" dy="1.1em">Range</tspan>
                    </text>
                    <text :x="ID_X + 12" :y="HEAD_H - 4" class="rb-colhead">NFP#</text>
                    <text :x="WIDTH_X + WIDTH_W" :y="HEAD_H - 4" text-anchor="end" class="rb-colhead">Width</text>
                    <text :x="VAL_X + VAL_W" :y="HEAD_H - 4" text-anchor="end" class="rb-colhead">Value</text>
                    <text :x="RET_X" :y="HEAD_H - 4" text-anchor="end" class="rb-colhead">Return</text>
                </g>

                <g v-for="b in rows" :key="b.id" class="rb-row"
                    :class="{ open: b.open, prospective: b.prospective, inpool: b.inPool }"
                    :role="b.prospective ? undefined : 'button'" :tabindex="b.prospective ? undefined : 0"
                    @click="!b.prospective && emit('toggle', b.id)"
                    @keydown.enter="!b.prospective && emit('toggle', b.id)">
                    <!-- subtle row-level heat wash (always visible, never washed out) -->
                    <rect :x="0" :y="b.y - 2" :width="WIDTH" :height="ROW_H + 4" rx="5" :fill="b.rowHeat" />
                    <rect :x="0" :y="b.y - 2" :width="WIDTH" :height="ROW_H + 4" rx="5" class="rb-hit"
                        :class="{ open: b.open }" />
                    <!-- in-pool marker: a gold dot before the id, flagging the planned pool -->
                    <circle v-if="b.inPool" :cx="4" :cy="b.y + ROW_H / 2" r="3" class="rb-inpool-dot" />
                    <text :x="0" :y="b.y + ROW_H / 2" dominant-baseline="central" class="rb-date"
                        :class="{ prosp: b.prospective }">{{ b.date }}</text>
                    <text :x="SINCE_X" :y="b.y + ROW_H / 2" dominant-baseline="central" class="rb-since"
                        :class="{ live: b.sinceNow }">{{ b.since }}</text>
                    <template v-if="!b.prospective">
                        <text :x="ID_X" :y="b.y + ROW_H / 2" dominant-baseline="central" class="rb-caret">{{ b.open ?
                            '▾' : '▸'
                        }}</text>
                        <text :x="ID_X + 12" :y="b.y + ROW_H / 2" dominant-baseline="central" class="rb-id"
                            :class="{ open: b.open }">#{{ b.id }}</text>
                    </template>
                    <text v-else :x="ID_X" :y="b.y + ROW_H / 2" dominant-baseline="central"
                        class="rb-plan-tag">PLAN</text>
                    <!-- track: carries the MORE VIVID heat accent where the bar doesn't cover -->
                    <rect :x="TRACK_X" :y="b.y" :width="TRACK_W" :height="ROW_H" rx="3" :fill="b.trackHeat"
                        class="rb-track-base" />
                    <!-- PROSPECTIVE: a dashed outlined band (hypothetical, no 3D fill) -->
                    <rect v-if="b.prospective" :x="b.x" :y="b.barY" :width="b.w" :height="b.thick" rx="3"
                        class="rb-prosp-bar" :class="{ inrange: b.inRange }">
                        <title>{{ b.title }}</title>
                    </rect>
                    <!-- REAL: range bar with density thickness + full 3D -->
                    <template v-else>
                        <rect :x="b.x + 1" :y="b.barY + 3" :width="b.w" :height="b.thick" rx="3"
                            class="rb-bar-shadow" />
                        <rect :x="b.x" :y="b.barY" :width="b.w" :height="b.thick" rx="3" :fill="b.color"
                            :opacity="b.open ? 1 : (b.inRange ? 0.92 : 0.4)">
                            <title>{{ b.title }}</title>
                        </rect>
                        <rect :x="b.x" :y="b.barY" :width="b.w" :height="b.glossH" rx="3" fill="url(#rb-gloss)"
                            :opacity="b.open ? 0.6 : (b.inRange ? 0.5 : 0.2)" pointer-events="none" />
                        <rect :x="b.x" :y="b.barY + b.thick - b.bevelH" :width="b.w" :height="b.bevelH" rx="3"
                            fill="url(#rb-bevel)" :opacity="b.open ? 0.55 : (b.inRange ? 0.45 : 0.2)"
                            pointer-events="none" />
                    </template>
                    <!-- width · value · return -->
                    <text :x="WIDTH_X + WIDTH_W" :y="b.y + ROW_H / 2" text-anchor="end" dominant-baseline="central"
                        class="rb-width">{{
                            fmtWidth(b.width) }}</text>
                    <text :x="VAL_X + VAL_W" :y="b.y + ROW_H / 2" text-anchor="end" dominant-baseline="central"
                        class="rb-val">{{
                            b.prospective ? '—' : fmtUsd(b.value) }}</text>
                    <text :x="RET_X" :y="b.y + ROW_H / 2" text-anchor="end" dominant-baseline="central" class="rb-ret"
                        :class="{ pos: (b.ret ?? 0) > 0, neg: (b.ret ?? 0) < 0 }">{{ b.prospective ? '' : fmtPct(b.ret)
                        }}</text>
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
    </div>
</template>

<style scoped>
/* prospective (planned) entry — dashed gold outline, no fill, not clickable */
.rb-prosp-bar {
    fill: color-mix(in srgb, var(--gold) 12%, transparent);
    stroke: var(--gold);
    stroke-width: 1.4;
    stroke-dasharray: 5 3;
}

.rb-prosp-bar.inrange {
    fill: color-mix(in srgb, var(--gold) 22%, transparent);
}

.rb-row.prospective {
    cursor: default;
}

.rb-plan-tag {
    font-size: 9.5px;
    fill: var(--gold);
    font-weight: 700;
    letter-spacing: 0.05em;
    font-family: var(--mono, monospace);
}

.rb-date.prosp {
    fill: var(--gold);
    font-weight: 600;
}

/* in-pool marker — gold dot flagging a position in the pool being planned */
.rb-inpool-dot {
    fill: var(--gold);
}

.range-bar {
    margin: 12px 0;
}

/* ladder is now full-width; the heat scale sits in a compact row above it */
.rb-body {
    display: block;
}

.rb-body .rb-svg {
    width: 100%;
    min-width: 0;
}

/* compact inline heat scale (replaces the old tall side panel) */
.rb-heatrow {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 4px 12px;
    margin: 2px 0 8px;
    padding: 5px 8px;
    border: 1px solid var(--line);
    border-radius: 8px;
    background: color-mix(in srgb, var(--gold) 3%, transparent);
}

.rb-hr-title {
    font-size: 9.5px;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--muted);
    font-weight: 600;
}

.rb-hr-item {
    display: inline-flex;
    align-items: baseline;
    gap: 5px;
}

.rb-hr-swatch {
    flex: 0 0 auto;
    width: 11px;
    height: 11px;
    border-radius: 3px;
    border: 1px solid color-mix(in srgb, var(--line) 70%, transparent);
    align-self: center;
}

.rb-hr-swatch.matte {
    background: var(--panel);
    border-style: dashed;
}

.rb-hr-item b {
    font-size: 10.5px;
    font-weight: 600;
    color: var(--text);
}

.rb-hr-item i {
    font-style: normal;
    font-size: 9px;
    color: var(--muted);
}

/* the note trails to the right, dropping to its own line when space is tight */
.rb-hr-note {
    font-size: 8.5px;
    color: var(--muted);
    margin-left: auto;
}

@media (max-width: 620px) {
    .rb-hr-note {
        margin-left: 0;
        flex-basis: 100%;
    }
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

.rb-since {
    font-size: 10.5px;
    fill: var(--muted);
    font-family: var(--mono, monospace);
}

.rb-since.live {
    fill: var(--green);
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

/* track fill is set inline (heat accent or --panel); keep a faint border for depth */
.rb-track-base {
    stroke: color-mix(in srgb, var(--line) 60%, transparent);
    stroke-width: 0.5;
}

.rb-bar-shadow {
    fill: rgba(0, 0, 0, 0.45);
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