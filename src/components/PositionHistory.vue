<script setup lang="ts">
import { ref, computed } from 'vue'
import { usePositionHistoryStore, type Snapshot } from '../stores/positionHistoryStore'
import { usePositionsStore } from '../stores/positionsStore'
import {
    divergenceLossFromPrices, totalPnl, fmtRecoverTime,
} from '../services/rebalanceMath'

/**
 * PositionHistory — reads the v5 snapshot log (positionHistoryStore) and
 * shows (1) a portfolio headline chart: total value + unclaimed-fee value across
 * the logged days, with in-range days marked; and (2) a per-position drilldown
 * (pick a position → its value, fee accrual, in-range days, and drift replayed
 * from the stored entry anchor).
 *
 * Observation-limited by design: the log only holds days a refresh happened. It's
 * thin until days accumulate, and every stat states its basis (days covered) so
 * sparse manual refresh visibly shows as gaps rather than silently misleading.
 * Charts are hand-rolled inline SVG (house style — same as PlannerRangeBar), no
 * chart library, and use aria-label (never SVG <title>) for tooltips.
 *
 * PROJECTION vs REPORTING rule: everything here is REPORTED history — what did
 * happen. Nothing is extrapolated into a forward number. In-range time is shown
 * as a fact, never multiplied into a projection.
 */

const history = usePositionHistoryStore()
const positions = usePositionsStore()

// ── formatters (house style) ──
const fmtUsd = (n: number | null | undefined) =>
    n == null ? '—' : n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: n >= 1000 ? 0 : 2 })
// History is a UTC-daily series (bucketed at 00:00 UTC to match the Pi), so its
// axis labels are UTC too — otherwise a 00:00-UTC point would show as the viewer's
// "yesterday evening" and disagree with the bucket it belongs to.
const fmtDay = (ts: number) => new Date(ts * 1000).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })
const fmtPct = (f: number | null) => (f == null ? '—' : (f >= 0 ? '+' : '') + (f * 100).toFixed(1) + '%')

// ── portfolio series ──
const daily = computed(() => history.portfolioDaily)
const hasHistory = computed(() => daily.value.length > 0)
const daysCovered = computed(() => daily.value.length)

// ── chart geometry (shared) ──
const W = 820
const H = 220
const PAD_L = 8
const PAD_R = 8
const PAD_T = 14
const PAD_B = 22
const plotW = W - PAD_L - PAD_R
const plotH = H - PAD_T - PAD_B

// map a series of {x:number(0..n-1), y} to SVG points, given a y-domain
function pointsFor(vals: number[], yMax: number): string {
    if (vals.length === 0 || yMax <= 0) return ''
    const n = vals.length
    return vals
        .map((v, i) => {
            const x = PAD_L + (n === 1 ? plotW / 2 : (i / (n - 1)) * plotW)
            const y = PAD_T + plotH - (v / yMax) * plotH
            return `${x.toFixed(1)},${y.toFixed(1)}`
        })
        .join(' ')
}

const portfolioChart = computed(() => {
    const d = daily.value
    if (d.length === 0) return null
    const values = d.map((x) => x.valueUsd)
    const fees = d.map((x) => x.feesUsd)
    const valMax = Math.max(1, ...values)
    const feeMax = Math.max(1e-9, ...fees)
    // fees are scaled to their OWN axis (usually far smaller than value) so the
    // line is readable; the fee axis max is labeled so the scale is honest.
    return {
        valueLine: pointsFor(values, valMax),
        feeLine: pointsFor(fees, feeMax),
        valMax, feeMax,
        dots: d.map((x, i) => ({
            x: PAD_L + (d.length === 1 ? plotW / 2 : (i / (d.length - 1)) * plotW),
            y: PAD_T + plotH - (x.valueUsd / valMax) * plotH,
            inRange: x.inRangeCount > 0,
            label: `${fmtDay(x.dayTs)}: ${fmtUsd(x.valueUsd)} · ${x.inRangeCount}/${x.positions} in range`,
        })),
        first: d[0], last: d[d.length - 1],
    }
})

// ── position picker + drilldown ──
const selectedKey = ref<string>('')
const records = computed(() => history.allRecords)
// label each pickable position with its live pair symbols when known
const pickList = computed(() =>
    records.value.map((r) => {
        const live = positions.positions.find((p) => p.chain === r.chain && p.id === r.id)
        const label = live
            ? `${live.pool.token0.symbol}/${live.pool.token1.symbol} #${r.id}`
            : `#${r.id} (${r.chain})`
        return { key: r.key, label, days: (r.record.snapshots ?? []).length }
    }).sort((a, b) => b.days - a.days),
)

const selectedSnaps = computed<Snapshot[]>(() => {
    const r = records.value.find((x) => x.key === selectedKey.value)
    return r ? [...(r.record.snapshots ?? [])].sort((a, b) => a.ts - b.ts) : []
})

// drilldown chart: position value + its in-range day markers
const posChart = computed(() => {
    const s = selectedSnaps.value
    if (s.length === 0) return null
    const values = s.map((x) => x.valueUsd)
    const valMax = Math.max(1, ...values)
    return {
        valueLine: pointsFor(values, valMax),
        valMax,
        dots: s.map((x, i) => ({
            x: PAD_L + (s.length === 1 ? plotW / 2 : (i / (s.length - 1)) * plotW),
            y: PAD_T + plotH - (x.valueUsd / valMax) * plotH,
            inRange: x.inRange,
            label: `${fmtDay(x.ts)}: ${fmtUsd(x.valueUsd)}${x.inRange ? ' · in range' : ' · out'}`,
        })),
        first: s[0], last: s[s.length - 1],
    }
})

// reported facts for the selected position (history, not projection)
const posFacts = computed(() => {
    const s = selectedSnaps.value
    if (s.length === 0) return null
    const last = s[s.length - 1]
    const inRangeDays = s.filter((x) => x.inRange).length
    const totalDays = s.length
    // drift + IL replayed from the stored entry anchor (self-contained, Option 2)
    let entryPairPrice: number | null = null
    if (last.entryValue0Usd != null && last.entryValue1Usd != null &&
        last.depositedToken0 != null && last.depositedToken0 > 0 &&
        last.depositedToken1 != null && last.depositedToken1 > 0) {
        const p0 = last.entryValue0Usd / last.depositedToken0
        const p1 = last.entryValue1Usd / last.depositedToken1
        if (p1 > 0) entryPairPrice = p0 / p1
    }
    const driftPct = entryPairPrice != null && last.pairPrice != null && entryPairPrice > 0
        ? last.pairPrice / entryPairPrice - 1 : null
    const ilFrac = entryPairPrice != null && last.pairPrice != null
        ? divergenceLossFromPrices(entryPairPrice, last.pairPrice) : null
    const pnl = last.principalUsd != null && last.valueUsd != null
        ? totalPnl(last.principalUsd, last.valueUsd) : null
    return {
        inRangeDays, totalDays,
        inRangePct: totalDays > 0 ? inRangeDays / totalDays : null,
        driftPct, ilFrac, pnl,
        lastValue: last.valueUsd,
        lastFees: last.unclaimedFeesUsd,
    }
})
</script>

<template>
    <section class="hist">
        <header class="hist-head">
            <h3>Position History</h3>
            <p class="subtle">
                A record of your positions over time, built from each refresh. It's a reported history —
                nothing here is projected forward. Thin until days accumulate; sparse refreshes show as gaps.
            </p>
        </header>

        <div v-if="!hasHistory" class="hist-empty subtle">
            No history yet. Refresh your positions and a daily snapshot starts accumulating — the charts
            fill in over the following days.
        </div>

        <template v-else>
            <!-- ── portfolio headline chart ── -->
            <div class="hist-block">
                <div class="hist-block-head">
                    <span class="hist-label">Portfolio</span>
                    <span class="subtle">
                        {{ fmtUsd(portfolioChart?.last.valueUsd) }} now · {{ daysCovered }} day{{ daysCovered === 1 ? ''
                        : 's' }} logged
                    </span>
                </div>
                <svg v-if="portfolioChart" :viewBox="`0 0 ${W} ${H}`" width="100%" :height="H" class="hist-svg">
                    <!-- value area + line -->
                    <polyline :points="portfolioChart.valueLine" class="hist-line-value" />
                    <!-- day dots: green = any in-range that day, muted = none -->
                    <circle v-for="(d, i) in portfolioChart.dots" :key="'v' + i" :cx="d.x" :cy="d.y" r="3"
                        :class="d.inRange ? 'hist-dot-in' : 'hist-dot-out'" :aria-label="d.label" />
                    <!-- fee line (own scale) -->
                    <polyline :points="portfolioChart.feeLine" class="hist-line-fee" />
                    <!-- axis end labels -->
                    <text :x="PAD_L" :y="H - 6" text-anchor="start" class="hist-axis">{{
                        fmtDay(portfolioChart.first.dayTs) }}</text>
                    <text :x="W - PAD_R" :y="H - 6" text-anchor="end" class="hist-axis">{{
                        fmtDay(portfolioChart.last.dayTs) }}</text>
                </svg>
                <div class="hist-legend subtle">
                    <span class="hist-key hist-key-value">Value</span>
                    <span class="hist-key hist-key-fee">Unclaimed fees <em>(peak {{ fmtUsd(portfolioChart?.feeMax)
                            }})</em></span>
                    <span class="hist-key hist-key-in">● in-range day</span>
                </div>
            </div>

            <!-- ── per-position drilldown ── -->
            <div class="hist-block">
                <div class="hist-block-head">
                    <span class="hist-label">By position</span>
                    <select v-model="selectedKey" class="hist-sel">
                        <option value="">— pick a position —</option>
                        <option v-for="it in pickList" :key="it.key" :value="it.key">
                            {{ it.label }} · {{ it.days }}d
                        </option>
                    </select>
                </div>

                <template v-if="posChart && posFacts">
                    <svg :viewBox="`0 0 ${W} ${H}`" width="100%" :height="H" class="hist-svg">
                        <polyline :points="posChart.valueLine" class="hist-line-value" />
                        <circle v-for="(d, i) in posChart.dots" :key="'p' + i" :cx="d.x" :cy="d.y" r="3"
                            :class="d.inRange ? 'hist-dot-in' : 'hist-dot-out'" :aria-label="d.label" />
                        <text :x="PAD_L" :y="H - 6" text-anchor="start" class="hist-axis">{{ fmtDay(posChart.first.ts)
                            }}</text>
                        <text :x="W - PAD_R" :y="H - 6" text-anchor="end" class="hist-axis">{{ fmtDay(posChart.last.ts)
                            }}</text>
                    </svg>

                    <!-- reported facts (history, not projection) -->
                    <div class="hist-facts">
                        <div class="hist-fact">
                            <span class="hist-fact-label">In range</span>
                            <strong>{{ posFacts.inRangeDays }}/{{ posFacts.totalDays }} days</strong>
                            <span class="sub">{{ posFacts.inRangePct != null ? (posFacts.inRangePct * 100).toFixed(0) +
                                '% of logged days' : '' }}</span>
                        </div>
                        <div class="hist-fact" v-if="posFacts.driftPct != null">
                            <span class="hist-fact-label">Drift from entry</span>
                            <strong>{{ fmtPct(posFacts.driftPct) }}</strong>
                            <span class="sub">pair price vs open</span>
                        </div>
                        <div class="hist-fact" v-if="posFacts.ilFrac != null">
                            <span class="hist-fact-label">Divergence (IL)</span>
                            <strong :class="{ neg: posFacts.ilFrac < 0 }">{{ (posFacts.ilFrac * 100).toFixed(2)
                                }}%</strong>
                            <span class="sub">vs holding</span>
                        </div>
                        <div class="hist-fact" v-if="posFacts.pnl && posFacts.pnl.pct != null">
                            <span class="hist-fact-label">P&amp;L</span>
                            <strong :class="{ neg: posFacts.pnl.abs < 0, pos: posFacts.pnl.abs >= 0 }">{{
                                fmtPct(posFacts.pnl.pct) }}</strong>
                            <span class="sub">all-in vs entry</span>
                        </div>
                        <div class="hist-fact">
                            <span class="hist-fact-label">Value now</span>
                            <strong>{{ fmtUsd(posFacts.lastValue) }}</strong>
                            <span class="sub">unclaimed fees {{ fmtUsd(posFacts.lastFees) }}</span>
                        </div>
                    </div>
                    <p class="subtle hist-note">
                        In-range days are a reported fact about what happened — not a prediction of how a new
                        range would behave.
                    </p>
                </template>
                <div v-else class="hist-empty subtle">Pick a position to see its history.</div>
            </div>
        </template>
    </section>
</template>

<style scoped>
.hist {
    max-width: 860px;
}

.hist-head h3 {
    margin: 0 0 4px;
    font-size: 16px;
}

.hist-head p {
    margin: 0 0 16px;
    font-size: 12.5px;
    line-height: 1.5;
}

.hist-empty {
    padding: 16px;
    border: 1px dashed var(--line);
    border-radius: 8px;
    font-size: 12.5px;
    line-height: 1.5;
}

.hist-block {
    margin-bottom: 22px;
}

.hist-block-head {
    display: flex;
    align-items: baseline;
    gap: 12px;
    margin-bottom: 8px;
    flex-wrap: wrap;
}

.hist-label {
    font-size: 10.5px;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--muted);
}

.hist-sel {
    padding: 4px 8px;
    font-size: 12px;
    background: var(--panel);
    border: 1px solid var(--line);
    border-radius: 5px;
    color: var(--text);
}

.hist-svg {
    display: block;
    background: var(--panel);
    border: 1px solid var(--line);
    border-radius: 8px;
}

.hist-line-value {
    fill: none;
    stroke: var(--gold);
    stroke-width: 1.8;
}

.hist-line-fee {
    fill: none;
    stroke: var(--green);
    stroke-width: 1.4;
    stroke-dasharray: 4 3;
    opacity: 0.85;
}

.hist-dot-in {
    fill: var(--green);
}

.hist-dot-out {
    fill: var(--muted);
    opacity: 0.6;
}

.hist-axis {
    font-size: 10px;
    fill: var(--muted);
}

.hist-legend {
    display: flex;
    gap: 14px;
    margin-top: 6px;
    font-size: 10.5px;
    flex-wrap: wrap;
}

.hist-key {
    display: inline-flex;
    align-items: center;
    gap: 5px;
}

.hist-key::before {
    content: '';
    width: 12px;
    height: 2px;
    display: inline-block;
}

.hist-key-value::before {
    background: var(--gold);
}

.hist-key-fee::before {
    background: var(--green);
}

.hist-key-in::before {
    content: none;
}

.hist-key-in {
    color: var(--green);
}

.hist-key em {
    font-style: normal;
    opacity: 0.7;
}

.hist-facts {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(130px, 1fr));
    gap: 10px 16px;
    margin-top: 12px;
    font-size: 13px;
}

.hist-fact-label {
    display: block;
    font-size: 10px;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--muted);
}

.hist-fact strong {
    font-size: 14px;
}

.hist-fact strong.neg {
    color: var(--amber);
}

.hist-fact strong.pos {
    color: var(--green);
}

.hist-fact .sub {
    display: block;
    font-size: 10px;
    color: var(--muted);
}

.hist-note {
    font-size: 10.5px;
    margin: 10px 0 0;
    line-height: 1.5;
}
</style>