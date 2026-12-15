<script setup lang="ts">
import { ref, computed, watch } from 'vue'
import type { PairStrategy, PairTier } from '../stores/positionsStore'
import type { LPPosition } from '../types/positions'
import LPPositionCard from './LPPositionCard.vue'
import PairRangeBar from './PairRangeBar.vue'
import Sparkline from './Sparkline.vue'
import PairHistoryModal from './PairHistoryModal.vue'
import { usePositionHistoryStore } from '../stores/positionHistoryStore'
import { fmtBreakevenLabel } from '../utils/forecast'
import { useCategoryStore } from '../stores/categoryStore'
import { useCorrelationStore } from '../stores/correlationStore'
import CorrelationSparkline from './CorrelationSparkline.vue'
import { pairTypeInfo, type PairType } from '../services/rebalanceMath'

const props = defineProps<{ strategy: PairStrategy }>()
const s = computed(() => props.strategy)
const history = usePositionHistoryStore()
const categories = useCategoryStore()

// pair-type category for the whole strategy — one token pair, so one category. Use a
// representative member position (they share the pair); its effective type (override
// else auto-classify) labels the pair summary, consistent with the position chips.
const CAT_SHORT: Record<PairType, string> = {
    'safe-yield': 'Safe yield', cashflow: 'Cashflow', correlation: 'Correlation',
}
const catType = computed<PairType>(() => {
    const repId = s.value.tiers?.[0]?.positions?.[0]?.id ?? ''
    return categories.categoryFor(s.value.chain, repId, s.value.token0Symbol, s.value.token1Symbol)
})
const catShort = computed(() => CAT_SHORT[catType.value])
const catNote = computed(() => pairTypeInfo(catType.value).note)
// correlation is noise for cashflow (stable/volatile ≈ 0 by nature) — hide it there
const showCorr = computed(() => catType.value !== 'cashflow')

// all positions in the pair, flattened across variants (for the range bar)
const allPositions = computed(() => s.value.tiers.flatMap((t) => t.positions))

// pair correlation (Pearson of the two tokens' returns, 30d). One pair → one score.
// NOTE: declared AFTER allPositions — the immediate watch below reads it during setup,
// so allPositions must already exist (else a temporal-dead-zone ReferenceError).
const correlation = useCorrelationStore()
const corrTokens = computed(() => {
    const rep = allPositions.value[0]
    return rep ? { chain: rep.chain, a: rep.pool.token0.address, b: rep.pool.token1.address } : null
})
watch(corrTokens, (t) => { if (t) correlation.ensure(t.chain, t.a, t.b) }, { immediate: true })
const corrResult = computed(() =>
    corrTokens.value ? correlation.scoreFor(corrTokens.value.chain, corrTokens.value.a, corrTokens.value.b) : null)
const corrLabel = computed(() => {
    const r = corrResult.value
    if (!r) return '…'
    if (r.building) return 'building'
    // suppress a 0.00 display — a rounded-to-zero score is noise, not a real reading
    if (r.score == null || Math.abs(r.score) < 0.005) return '—'
    return (r.score >= 0 ? '+' : '') + r.score.toFixed(2)
})
// correlation TREND sparkline (rolling 30d). Fetch the series + the position-open ts
// (earliest createdAt across the pair's positions) for the holding marker.
watch(corrTokens, (t) => { if (t) correlation.ensureTrend(t.chain, t.a, t.b, 30) }, { immediate: true })
const corrTrend = computed(() =>
    corrTokens.value ? correlation.trendFor(corrTokens.value.chain, corrTokens.value.a, corrTokens.value.b, 30) : null)
const positionOpenTs = computed(() => {
    const ts = allPositions.value.map((p) => p.createdAtTimestamp ?? 0).filter((x) => x > 0)
    return ts.length ? Math.min(...ts) : null
})

// ── detail collapse: the headline scan row is always visible; the deep metrics /
// history / projection / variants live behind the caret. The pair card is the
// primary unit now, so it stays mounted — only its DETAIL collapses.
const expandedPair = ref(true)

// ── pair history sparkline (value trail, summed across the pair's positions) ──
// Uses the new pairDailyFor getter: one Pi-preferred point per UTC day, summed.
const pairDaily = computed(() => history.pairDailyFor(pairKeys.value))
// RESILIENCE for the graduation case (1 position → 2, joining a pair strategy): a
// freshly-minted 2nd position has NO history yet, which must not break the pair
// chart. The aggregate already skips position-days with no snapshot, so the pair
// trail lives off whichever positions DO have history. We gate the spark on the
// AGGREGATE having ≥2 points, and separately track whether ANY position in the pair
// has history at all — so the fallback message can tell the right story instead of
// showing a broken/non-opening sparkline.
const pairPositionsWithHistory = computed(() =>
    pairKeys.value.filter((k) => history.chartSeriesFor(k.chain, k.id).length > 0).length,
)
const sparkShown = computed(() => pairDaily.value.length >= 2)
// why the spark isn't shown — drives a helpful fallback instead of a dead gate.
const sparkLockReason = computed(() => {
    if (sparkShown.value) return ''
    if (pairPositionsWithHistory.value === 0) return 'History builds as daily snapshots accumulate.'
    // some positions have history but the aggregate is still <2 days (e.g. a brand-new
    // 2nd position joined today) — the individual position cards show their own charts.
    return 'New position joined — open an individual position below for its history.'
})
const sparkValues = computed(() => pairDaily.value.map((d) => d.valueUsd))
const sparkInRange = computed(() => pairDaily.value.map((d) => d.inRange))
const sparkFact = computed(() => {
    const d = pairDaily.value
    if (d.length < 2) return ''
    const first = d[0].valueUsd, last = d[d.length - 1].valueUsd
    const chg = first > 0 ? (last / first - 1) * 100 : 0
    const inRangeDays = d.filter((x) => x.inRange).length
    return `${d.length}d · ${chg >= 0 ? '+' : ''}${chg.toFixed(1)}% value · in range ${inRangeDays}/${d.length}`
})
// opens the pair history modal (built next); self-contained like the LP card
const showPairHistory = ref(false)

// Conditionally surface each income source so sourcing is accurate. The store's
// hasFeeSource / hasEmissionSource are the single definition (claims-INDEPENDENT:
// a claim is kind-agnostic, so it never makes a $0-fee / emissions-only pool look
// like it has a fee source). "Fee APR 0.0%" on an emissions-only pair is noise —
// suppress fees and let emissions lead; and vice versa for a fee-only pool.
const showFeeApr = computed(() => s.value.hasFeeSource)
const showEmissions = computed(() => s.value.hasEmissionSource)

// Source-accurate basis line for Total return — names only the income sources this
// pair actually has (never "incl. fees" for an emissions-only pool), and notes
// claims since they consolidate into this total. Built here as a finished string so
// the template interpolation stays a bare identifier (avoids the multiline-in-{{}}
// SFC parse hazard).
const totalReturnBasisLabel = computed(() => {
    const parts: string[] = []
    if (showFeeApr.value) parts.push('fees')
    if (showEmissions.value) parts.push('emissions')
    if (s.value.claimedUsd > 0.005) parts.push('claims')
    parts.push('capital P&L')
    return 'incl. ' + parts.join(' + ')
})

// Unclaimed amounts BY TOKEN (qty), summed across the pair's positions — same
// by-asset pattern the store uses for the pool view. Separated into fee tokens
// (the pair's token0/token1) and emission/reward tokens.
const AMT_EPS = 1e-9
function sortedAssets(m: Map<string, number>) {
    return [...m.entries()]
        .filter(([, amt]) => amt > AMT_EPS)
        .map(([symbol, amount]) => ({ symbol, amount }))
        .sort((a, b) => b.amount - a.amount)
}
const unclaimedFeeAssets = computed(() => {
    const m = new Map<string, number>()
    for (const p of allPositions.value) {
        m.set(p.pool.token0.symbol, (m.get(p.pool.token0.symbol) ?? 0) + (p.fees.uncollectedToken0 ?? 0))
        m.set(p.pool.token1.symbol, (m.get(p.pool.token1.symbol) ?? 0) + (p.fees.uncollectedToken1 ?? 0))
    }
    return sortedAssets(m)
})
const unclaimedEmissionAssets = computed(() => {
    const m = new Map<string, number>()
    for (const p of allPositions.value) {
        for (const r of p.rewards) m.set(r.symbol, (m.get(r.symbol) ?? 0) + (r.amount ?? 0))
    }
    return sortedAssets(m)
})
// compact token-qty label, e.g. "1.23 PHAR · 0.004 WETH.e"
function fmtQty(n: number): string {
    if (n >= 1000) return n.toLocaleString('en-US', { maximumFractionDigits: 0 })
    if (n >= 1) return n.toLocaleString('en-US', { maximumFractionDigits: 2 })
    return n.toPrecision(2)
}
function qtyLabel(assets: { symbol: string; amount: number }[]): string {
    return assets.map((a) => `${fmtQty(a.amount)} ${a.symbol}`).join(' · ')
}

// position keys for the pair-level memory stats
const pairKeys = computed(() => allPositions.value.map((p) => ({ chain: p.chain, id: p.id })))
const inRange7 = computed(() => history.pairInRangeStats(pairKeys.value, 7))
const inRange14 = computed(() => history.pairInRangeStats(pairKeys.value, 14))
const SPARSE = 3 // fewer check-ins than this in the window → warn the average is thin
const fmtDaysAgo = (d: number | null) =>
    d == null ? '' : d < 1 ? 'today' : `${Math.round(d)}d ago`

// ── projected revenue (aggregated across the pair's ACTIVE positions) ──
// Sums each position's run-rate projection for a window (0 = since active).
// Only unlocked positions contribute (runRateFor returns null otherwise).
function pairProjection(windowDays: number): {
    monthlyUsd: number
    feeMonthlyUsd: number; emissionsMonthlyUsd: number; claimedMonthlyUsd: number; contributing: number
} | null {
    let annual = 0, feeAnnual = 0, emisAnnual = 0, claimedAnnual = 0, contributing = 0
    for (const p of allPositions.value) {
        const rr = history.runRateFor(p.chain, p.id, p.principalUsd ?? null, windowDays)
        if (rr) {
            annual += rr.annualUsd
            feeAnnual += rr.feeAnnualUsd
            emisAnnual += rr.emissionsAnnualUsd
            claimedAnnual += rr.claimedAnnualUsd
            contributing++
        }
    }
    if (contributing === 0) return null
    // Monthly only — annual estimates dropped as noise on thin data. (Run-rates are
    // computed annually upstream; we divide to the month here for display.)
    return {
        monthlyUsd: annual / 12,
        feeMonthlyUsd: feeAnnual / 12, emissionsMonthlyUsd: emisAnnual / 12,
        claimedMonthlyUsd: claimedAnnual / 12,
        contributing,
    }
}
const projSinceActive = computed(() => pairProjection(0))
const proj7 = computed(() => pairProjection(7))
const proj14 = computed(() => pairProjection(14))

// ── PAIR breakeven projection ── sum-then-project: how far the pair's COMBINED total
// return is below its COMBINED principal, and how long the pair's combined income
// run-rate would take to close that gap. One pair-level number, consistent with the
// expanded pair chart's breakeven ray (summed-principal target, pair run-rate). Claim-
// neutral: the run-rate already treats a harvest as realized, not lost. null when the
// pair is at/above breakeven, or when there's no run-rate to carry it.
const pairBreakeven = computed(() => {
    // pair total-return in USD, derived from the exposed pct × principal (the getter
    // exposes totalReturnPct, not the USD figure).
    const pct = s.value.totalReturnPct, prin = s.value.principalUsd
    if (pct == null || prin == null || prin <= 0) return null
    const tr = (pct / 100) * prin
    const gap = -tr // amount of positive total return still needed to reach principal
    if (gap <= 0) return null // pair already whole
    // combined annual run-rate (since-active), summed across contributing positions
    let annual = 0
    for (const p of allPositions.value) {
        const rr = history.runRateFor(p.chain, p.id, p.principalUsd ?? null, 0)
        if (rr) annual += rr.annualUsd
    }
    if (annual <= 0) return null
    const days = gap / (annual / 365)
    const label = fmtBreakevenLabel(days, Math.floor(Date.now() / 1000))
    if (!label) return null
    return { remainingLabel: fmtUsd(gap), etaLabel: `${label} at current yield` }
})
// active-position count for the compact header note (folded inline so it no longer
// floats to its own line)
const projContributing = computed(() =>
    (projSinceActive.value ?? proj7.value ?? proj14.value)?.contributing ?? 0,
)
const fmtUsd0 = (n: number | null) =>
    n == null ? '—' : n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 })

// aggregate $/tick capital density across IN-RANGE positions (working concentration)
const inRangeDensityUsd = computed(() => {
    let sum = 0
    for (const p of allPositions.value) {
        if (p.status !== 'in-range') continue
        const span = p.tickUpper - p.tickLower
        if (span > 0 && p.currentValueUsd != null) sum += p.currentValueUsd / span
    }
    return sum
})

// which per-NFT rows are expanded (by position id)
const expanded = ref<Set<string>>(new Set())
function toggle(id: string) {
    const next = new Set(expanded.value)
    next.has(id) ? next.delete(id) : next.add(id)
    expanded.value = next
}

// open positions, in ladder order (lower tick), for the stacked detail cards
const openPositions = computed(() =>
    allPositions.value
        .filter((p) => expanded.value.has(p.id))
        .sort((a, b) => a.tickLower - b.tickLower),
)

// the pair shows the variant-comparison row only when there's >1 variant to compare
const hasComparison = computed(() => s.value.tierCount > 1)

const variantKey = (t: PairTier) => `${t.dex}:${t.feeTier}:${t.poolAddress.toLowerCase()}`
const isBest = (t: PairTier) => hasComparison.value && variantKey(t) === s.value.bestTierKey

// shared scale for the variant APR bars (longest = highest blended APR in this pair)
const maxBlended = computed(() =>
    Math.max(0, ...s.value.tiers.map((t) => t.blendedAprPct ?? 0)),
)
const barPct = (n: number | null) =>
    maxBlended.value > 0 ? Math.max(0, ((n ?? 0) / maxBlended.value) * 100) : 0

// ── age (used by the pair-summary realized "over ~Nd" context) ──
const nowSec = Date.now() / 1000
function daysHeld(p: LPPosition): number {
    return Math.max(0, (nowSec - p.createdAtTimestamp) / 86400)
}

// ── formatters ──
const fmtUsd = (n: number | null) =>
    n == null ? '—' : n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 2 })
const fmtPct = (n: number | null) =>
    n == null ? '—' : (n >= 0 ? '+' : '') + n.toFixed(2) + '%'
const fmtApr = (n: number | null) =>
    n == null ? '—' : n.toFixed(1) + '%'
const fmtDays = (n: number) => (n < 1 ? '<1d' : `${Math.round(n)}d`)

// pair-level realized context: fees+emissions earned as % of principal (un-annualized)
const realizedPct = computed(() => {
    if (s.value.principalUsd <= 0) return null
    return (s.value.unclaimedPlusRewardsUsd / s.value.principalUsd) * 100
})
// principal-weighted average age of the pair (for "over Nd" context)
const avgDays = computed(() => {
    let sumPrin = 0, sumPrinDays = 0
    for (const t of s.value.tiers) {
        for (const p of t.positions) {
            const prin = p.principalUsd ?? 0
            if (prin <= 0) continue
            sumPrin += prin
            sumPrinDays += prin * daysHeld(p)
        }
    }
    return sumPrin > 0 ? sumPrinDays / sumPrin : null
})
</script>

<template>
    <div class="pair-strategy">
        <!-- ── HEADLINE scan row (always visible) ── identity + the four scan
             numbers (value · total return · uncollected · in-range) + the pair
             value sparkline. Mirrors the LP position card one level up. -->
        <div class="pair-scan">
            <div class="pair-scan-left">
                <div class="pair-head">
                    <strong class="pair-name">{{ s.token0Symbol }} / {{ s.token1Symbol }}</strong>
                    <span class="cat-tag" :class="`cat-${catType}`" :title="catNote">{{ catShort }}</span>
                    <template v-if="showCorr">
                        <span class="corr-tag" title="correlation of the pair's token returns (30d)">ρ {{ corrLabel
                            }}</span>
                        <CorrelationSparkline v-if="corrTrend && corrTrend.length" :series="corrTrend"
                            :open-ts="positionOpenTs" :width="130" :height="34"
                            aria-label="correlation trend (rolling 30d)" class="corr-spark" />
                    </template>
                    <span class="pos-count num">{{ s.positionCount }} pos</span>
                    <span v-if="s.tierCount > 1" class="variant-count">{{ s.tierCount }} variants</span>
                </div>
                <div class="pair-hl num">
                    <div class="phl">
                        <span class="phl-cap">Value</span>
                        <span class="phl-val">{{ fmtUsd(s.currentValueUsd) }}</span>
                    </div>
                    <div class="phl">
                        <span class="phl-cap">Total return</span>
                        <span class="phl-pct"
                            :class="{ pos: (s.totalReturnPct ?? 0) > 0, neg: (s.totalReturnPct ?? 0) < 0 }">{{
                            fmtPct(s.totalReturnPct) }}</span>
                    </div>
                    <div v-if="s.unclaimedPlusRewardsUsd > 0" class="phl">
                        <span class="phl-cap">Uncollected</span>
                        <span class="phl-amt">{{ fmtUsd(s.unclaimedPlusRewardsUsd) }}</span>
                    </div>
                    <div v-if="s.pctInRange != null" class="phl">
                        <span class="phl-cap">In range</span>
                        <span class="phl-amt">{{ fmtPct(s.pctInRange) }}</span>
                    </div>
                </div>
            </div>
            <div class="pair-scan-right">
                <button class="pair-caret" @click="expandedPair = !expandedPair" :aria-expanded="expandedPair"
                    :aria-label="expandedPair ? 'Hide pair details' : 'Show pair details'">
                    {{ expandedPair ? '▾ details' : '▸ details' }}
                </button>
                <button v-if="sparkShown" class="pair-spark" @click="showPairHistory = true"
                    :aria-label="`Open pair history — ${sparkFact}`">
                    <Sparkline :values="sparkValues" :in-range="sparkInRange" :baseline="s.principalUsd ?? null"
                        :width="150" :height="32" :aria-label="`Pair value history, ${sparkFact}`" />
                    <span class="pair-sk-fact">{{ sparkFact }}</span>
                </button>
                <p v-else class="pair-spark-locked subtle">{{ sparkLockReason }}</p>
            </div>
        </div>

        <!-- ── DETAIL (behind the caret) ── -->
        <div v-if="expandedPair" class="pair-detail">
            <!-- pair summary metrics -->
            <div class="pair-metrics num">
                <div>
                    <span class="label">Value</span> {{ fmtUsd(s.currentValueUsd) }}
                    <span class="sub">principal {{ fmtUsd(s.principalUsd) }}</span>
                </div>
                <div>
                    <span class="label">P&amp;L</span>
                    <span :class="{ pos: s.pnlUsd > 0, neg: s.pnlUsd < 0 }">{{ fmtUsd(s.pnlUsd) }} {{ fmtPct(s.pnlPct)
                        }}</span>
                    <span class="sub">capital only</span>
                </div>
                <div>
                    <span class="label">Total return</span>
                    <span :class="{ pos: (s.totalReturnPct ?? 0) > 0, neg: (s.totalReturnPct ?? 0) < 0 }">{{
                        fmtPct(s.totalReturnPct) }}</span>
                    <span class="sub">{{ totalReturnBasisLabel }}</span>
                </div>
                <!-- Income by SOURCE — each line appears only when that source actually
                 produced income (accurate sourcing). A claim is kind-agnostic, so it
                 is NOT shown as fee or emission here; it rolls into the consolidated
                 total below. -->
                <div v-if="showFeeApr">
                    <span class="label">Fees (unclaimed)</span>
                    {{ fmtUsd(s.unclaimedFeesUsd) }}
                    <span v-if="unclaimedFeeAssets.length" class="sub qty">{{ qtyLabel(unclaimedFeeAssets) }}</span>
                </div>
                <div v-if="showEmissions">
                    <span class="label">Emissions (unclaimed)</span>
                    {{ fmtUsd(s.emissionsUsd) }}
                    <span v-if="unclaimedEmissionAssets.length" class="sub qty">{{ qtyLabel(unclaimedEmissionAssets)
                        }}</span>
                </div>
                <!-- Consolidated realized income — claims live here, source-agnostic. -->
                <div v-if="s.claimedUsd > 0.005">
                    <span class="label">Claimed (realized)</span>
                    {{ fmtUsd(s.claimedUsd) }}
                    <span class="sub">rolls into total — source-agnostic</span>
                </div>
                <!-- Fee APR: only when fees are a real source (claims-excluded). -->
                <div v-if="showFeeApr">
                    <span class="label">Fee APR</span>
                    <span class="pos">{{ fmtApr(s.feeAprPct) }}</span>
                    <span class="sub">annualized · fees only</span>
                </div>
                <div v-if="showEmissions">
                    <span class="label">Emissions APR</span>
                    <span class="pos">{{ fmtApr(s.emissionsAprPct) }}</span>
                    <span class="sub">annualized<template v-if="!showFeeApr"> · this pair's yield</template></span>
                </div>
                <div>
                    <span class="label">Earned (realized)</span>
                    {{ fmtPct(realizedPct) }}
                    <span class="sub">
                        {{ fmtUsd(s.unclaimedPlusRewardsUsd) }}<template v-if="avgDays != null"> over ~{{
                            fmtDays(avgDays)
                            }}</template>
                    </span>
                </div>
                <div>
                    <span class="label">In range (now)</span> {{ fmtPct(s.pctInRange) }}
                    <span class="sub">{{ fmtUsd(s.inRangeUsd) }} in · {{ fmtUsd(s.outRangeUsd) }} out</span>
                    <span v-if="inRangeDensityUsd > 0" class="sub">{{ fmtUsd(inRangeDensityUsd) }} / tick working</span>
                </div>
            </div>

            <!-- time-weighted in-range value from position memory (sampled by refreshes) -->
            <div v-if="inRange14 || inRange7" class="inrange-time num">
                <span class="irt-label">In-range value over time</span>
                <span v-if="inRange7" class="irt-win">
                    <b>7d</b> {{ fmtUsd(inRange7.avgInRangeValueUsd) }} · {{ fmtPct(inRange7.inRangePct) }} of pair
                    <i class="irt-basis" :class="{ thin: inRange7.checkIns < SPARSE }">
                        ({{ inRange7.checkIns }} check-in{{ inRange7.checkIns === 1 ? '' : 's' }})
                    </i>
                </span>
                <span v-if="inRange14" class="irt-win">
                    <b>14d</b> {{ fmtUsd(inRange14.avgInRangeValueUsd) }} · {{ fmtPct(inRange14.inRangePct) }} of pair
                    <i class="irt-basis" :class="{ thin: inRange14.checkIns < SPARSE }">
                        ({{ inRange14.checkIns }} check-in{{ inRange14.checkIns === 1 ? '' : 's' }})
                    </i>
                </span>
                <span class="irt-refreshed">last refresh {{ fmtDaysAgo(inRange14?.daysSinceLastRefresh ??
                    inRange7?.daysSinceLastRefresh ?? null) }}</span>
                <span v-if="(inRange14?.checkIns ?? 0) < SPARSE" class="irt-warn">⚠ thin sample — refresh more often for
                    a
                    reliable
                    average</span>
            </div>

            <!-- projected revenue run-rates (active positions only; downtime + claims
             included). MONTHLY only — the annual estimate was one more number built on
             thin data (noise); $/mo on the 7d/14d windows is the useful read. -->
            <div v-if="projSinceActive || proj7 || proj14" class="proj num">
                <span class="proj-label">Projected revenue <i class="proj-note">/mo at current rate · {{
                        projContributing }}
                        active</i></span>
                <span v-if="projSinceActive" class="proj-win">
                    <b>Since active</b> {{ fmtUsd0(projSinceActive.monthlyUsd) }}/mo
                </span>
                <span v-if="proj7" class="proj-win">
                    <b>7d</b> {{ fmtUsd0(proj7.monthlyUsd) }}/mo
                </span>
                <span v-if="proj14" class="proj-win">
                    <b>14d</b> {{ fmtUsd0(proj14.monthlyUsd) }}/mo
                </span>
                <!-- split (since-active basis, monthly): fee vs emission is pure unclaimed
                 accrual; emissions are temporary (kept visible). Claimed harvests are
                 realized income, counted separately, never folded into fees. -->
                <span v-if="projSinceActive" class="proj-split">
                    of which: {{ fmtUsd0(projSinceActive.feeMonthlyUsd) }} fees ·
                    <em>{{ fmtUsd0(projSinceActive.emissionsMonthlyUsd) }} emissions</em><template
                        v-if="projSinceActive.claimedMonthlyUsd > 0"> · {{ fmtUsd0(projSinceActive.claimedMonthlyUsd) }}
                        claimed</template>
                </span>
            </div>

            <!-- PAIR breakeven: shown only when the pair is underwater on combined total
             return. Sum-then-project — the combined gap and the days the pair's combined
             yield would take to close it, mirroring the expanded chart's breakeven ray. -->
            <div v-if="pairBreakeven" class="pair-breakeven num">
                <span class="pbe-label">To break even</span>
                <span class="pbe-val">{{ pairBreakeven.remainingLabel }}</span>
                <span class="pbe-eta">· {{ pairBreakeven.etaLabel }}</span>
            </div>
        </div><!-- /pair-detail -->

        <!-- Single-position pair: no ladder needed — render the one card directly,
             COLLAPSED (scannable). Multi-position pairs keep the ladder → click a
             token id to open that card expanded below. The range bar / ladder stays
             ALWAYS visible (not behind the caret): "where my positions fall in the
             pair strategy" is the pair card's primary job. -->
        <div v-if="s.positionCount === 1 && allPositions.length === 1" class="single-card">
            <LPPositionCard :position="allPositions[0]" :default-expanded="false" />
        </div>
        <PairRangeBar v-else :positions="allPositions" :open-ids="expanded" @toggle="toggle" />

        <!-- variant comparison row (only when >1 variant to compare) -->
        <div v-if="hasComparison" class="variants">
            <div class="variants-label subtle">Variants compared</div>
            <div v-for="t in s.tiers" :key="variantKey(t)" class="variant" :class="{ best: isBest(t) }">
                <div class="variant-id">
                    <span class="variant-name">{{ t.variantLabel }}</span>
                    <span v-if="t.gauged" class="gauged-tag">emissioned</span>
                    <span v-if="isBest(t)" class="best-tag">▲ best</span>
                    <span class="variant-n num">{{ t.positionCount }} pos · {{ fmtUsd(t.currentValueUsd) }}</span>
                </div>
                <div class="variant-bar">
                    <div class="bar-track">
                        <!-- fee portion then emissions portion, stacked, on a shared scale -->
                        <div class="bar-fill fee" :style="{ width: barPct(t.feeAprPct) + '%' }"></div>
                        <div class="bar-fill emis" :style="{ width: barPct(t.emissionsAprPct) + '%' }"></div>
                    </div>
                    <span class="bar-label num">{{ fmtApr(t.blendedAprPct) }} APR</span>
                </div>
            </div>
            <div class="variants-legend subtle">
                <span class="swatch fee"></span> fee
                <span class="swatch emis"></span> emissions
            </div>
        </div>

        <!-- open position detail cards — stacked BELOW the whole ladder, so the
         range SVG is never interrupted and several can be compared at once -->
        <div v-if="openPositions.length" class="open-cards">
            <LPPositionCard v-for="p in openPositions" :key="p.id" :position="p" :default-expanded="true"
                :in-multi-position-pair="true" />
        </div>

        <!-- pair history overlay (opened by the sparkline; pair-aggregated split
             chart). Teleported to <body> so its position:fixed backdrop escapes any
             ancestor with containment — an LP card sets container-type:inline-size,
             which otherwise traps a fixed descendant and the modal renders clipped
             / invisible (looked like "click does nothing"). -->
        <Teleport to="body">
            <PairHistoryModal v-if="showPairHistory" :strategy="s" @close="showPairHistory = false" />
        </Teleport>
    </div>
</template>

<style scoped>
.pair-strategy {
    background: var(--panel-2);
    border: 1px solid var(--line);
    border-radius: var(--radius);
    padding: 14px 16px;
    margin-bottom: 12px;
}

/* ── headline scan row ── */
.pair-scan {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 16px;
    flex-wrap: wrap;
}

.pair-scan-left {
    flex: 1 1 auto;
    min-width: 0;
}

.pair-scan-right {
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    gap: 6px;
    flex: 0 0 auto;
}

.pair-hl {
    display: flex;
    gap: 22px;
    flex-wrap: wrap;
    align-items: baseline;
}

.phl {
    display: flex;
    flex-direction: column;
    gap: 1px;
}

.phl-cap {
    font-size: 10px;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--muted);
}

.phl-val {
    font-size: 19px;
    font-weight: 600;
}

.phl-pct,
.phl-amt {
    font-size: 15px;
    font-weight: 600;
}

.phl-pct.pos,
.phl-amt {
    color: var(--green);
}

.phl-pct.neg {
    color: var(--red);
}

.phl-amt {
    color: var(--text);
}

.pair-caret {
    background: none;
    border: 1px solid var(--line);
    border-radius: 6px;
    color: var(--muted);
    cursor: pointer;
    font-size: 11px;
    padding: 2px 9px;
}

.pair-caret:hover {
    color: var(--text);
    border-color: color-mix(in srgb, var(--gold) 40%, var(--line));
}

.pair-spark {
    background: none;
    border: none;
    padding: 0;
    cursor: pointer;
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    gap: 2px;
}

.pair-sk-fact {
    font-size: 10px;
    color: var(--muted);
}

.pair-spark:hover .pair-sk-fact {
    color: var(--text);
}

.pair-spark-locked {
    font-size: 10px;
    max-width: 150px;
    text-align: right;
}

.pair-detail {
    margin-top: 12px;
}

.pair-head {
    display: flex;
    align-items: baseline;
    gap: 10px;
    margin-bottom: 10px;
}

.pair-name {
    font-size: 15px;
}

.pos-count {
    font-size: 11px;
    color: var(--muted);
}

/* pair-type category tag on the pair summary — mirrors the per-position chip */
.cat-tag {
    font-size: 11px;
    padding: 1px 8px;
    border-radius: 99px;
    border: 1px solid var(--line);
    color: var(--muted);
}

.cat-tag.cat-safe-yield {
    color: var(--green);
    border-color: color-mix(in srgb, var(--green) 45%, var(--line));
}

.cat-tag.cat-cashflow {
    color: var(--amber);
    border-color: color-mix(in srgb, var(--amber) 45%, var(--line));
}

.cat-tag.cat-correlation {
    color: #85B7EB;
    border-color: color-mix(in srgb, #85B7EB 45%, var(--line));
}

.corr-tag {
    font-size: 11px;
    padding: 1px 8px;
    border-radius: 99px;
    border: 1px solid var(--line);
    color: var(--muted);
    font-variant-numeric: tabular-nums;
}

.corr-spark {
    vertical-align: middle;
    margin-left: 2px;
}

.variant-count {
    font-size: 11px;
    color: var(--gold);
    border: 1px solid color-mix(in srgb, var(--gold) 40%, var(--line));
    border-radius: 99px;
    padding: 1px 8px;
    margin-left: auto;
}

.pair-metrics {
    display: grid;
    /* wider min so cells fill the row on a broad card instead of leaving ragged
       empty trailing columns; wraps to fewer-but-fuller columns on narrow views */
    grid-template-columns: repeat(auto-fit, minmax(190px, 1fr));
    gap: 10px 16px;
    font-size: 13px;
    padding-bottom: 12px;
    border-bottom: 1px solid var(--line);
}

.pair-metrics .label {
    display: block;
    font-size: 10.5px;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--muted);
}

.pair-metrics .sub {
    display: block;
    font-size: 10.5px;
    color: var(--muted);
    margin-top: 1px;
}

.pair-metrics .sub.qty {
    color: color-mix(in srgb, var(--text) 70%, var(--muted));
    font-family: var(--mono, monospace);
}

.pair-metrics .pos {
    color: var(--green);
}

.pair-metrics .neg {
    color: var(--red);
}

/* time-weighted in-range value band */
.inrange-time {
    margin: 12px 0 0;
    padding: 8px 12px;
    border: 1px solid var(--line);
    border-radius: 8px;
    background: color-mix(in srgb, var(--green) 4%, transparent);
    display: flex;
    align-items: baseline;
    gap: 16px;
    flex-wrap: wrap;
    font-size: 12.5px;
}

.irt-label {
    font-size: 10.5px;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--muted);
}

.irt-win b {
    color: var(--green);
    font-weight: 600;
    margin-right: 4px;
}

.irt-basis {
    font-style: normal;
    font-size: 10.5px;
    color: var(--muted);
}

.irt-basis.thin {
    color: var(--amber);
}

.irt-refreshed {
    font-size: 10.5px;
    color: var(--muted);
    margin-left: auto;
}

.irt-warn {
    flex-basis: 100%;
    font-size: 11px;
    color: var(--amber);
}

/* projected revenue band */
.proj {
    margin: 8px 0 0;
    padding: 8px 12px;
    border: 1px solid var(--line);
    border-radius: 8px;
    background: color-mix(in srgb, var(--gold) 4%, transparent);
    display: flex;
    align-items: baseline;
    gap: 16px;
    flex-wrap: wrap;
    font-size: 12.5px;
}

.proj-label {
    font-size: 10.5px;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--muted);
}

.proj-note {
    font-style: normal;
    text-transform: none;
    letter-spacing: 0;
    color: var(--muted);
    font-size: 10px;
}

.proj-win b {
    color: var(--gold);
    font-weight: 600;
    margin-right: 4px;
}

.proj-split {
    flex-basis: 100%;
    font-size: 11px;
    color: var(--muted);
    margin-top: 2px;
}

.proj-split em {
    font-style: normal;
    color: var(--amber);
}

/* pair breakeven — forward-looking, shown only when the pair is underwater. Reads like
   the single-card recovery line: gap · ETA. Amber-tinted to match the projection zone. */
.pair-breakeven {
    margin: 8px 0 0;
    padding: 7px 12px;
    border: 1px solid color-mix(in srgb, var(--gold) 20%, var(--line));
    border-radius: 8px;
    display: flex;
    align-items: baseline;
    gap: 8px;
    font-size: 12.5px;
}

.pbe-label {
    font-size: 10.5px;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--muted);
}

.pbe-val {
    color: var(--text);
    font-weight: 600;
}

.pbe-eta {
    color: var(--amber);
    font-size: 11.5px;
}

/* emissions flagged — temporary dollars */

/* variant comparison */
.variants {
    margin: 12px 0;
    padding: 10px 0;
    border-bottom: 1px solid var(--line);
}

.variants-label {
    font-size: 11px;
    margin-bottom: 8px;
}

.variant {
    padding: 6px 8px;
    border-radius: 8px;
    margin-bottom: 4px;
}

.variant.best {
    background: color-mix(in srgb, var(--gold) 8%, transparent);
    border: 1px solid color-mix(in srgb, var(--gold) 30%, var(--line));
}

.variant-id {
    display: flex;
    align-items: baseline;
    gap: 8px;
    font-size: 12.5px;
    margin-bottom: 4px;
}

.variant-name {
    font-weight: 600;
}

.gauged-tag {
    font-size: 10px;
    color: var(--gold);
}

.best-tag {
    font-size: 10.5px;
    color: var(--gold);
}

.variant-n {
    font-size: 11px;
    color: var(--muted);
    margin-left: auto;
}

.variant-bar {
    display: flex;
    align-items: center;
    gap: 10px;
}

.bar-track {
    flex: 1;
    height: 8px;
    background: var(--panel);
    border: 1px solid var(--line);
    border-radius: 4px;
    overflow: hidden;
    display: flex;
}

.bar-fill {
    height: 100%;
}

.bar-fill.fee {
    background: var(--green);
}

.bar-fill.emis {
    background: var(--gold);
}

.bar-label {
    font-size: 11.5px;
    min-width: 64px;
    text-align: right;
}

.variants-legend {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 10.5px;
    margin-top: 6px;
}

.variants-legend .swatch {
    width: 10px;
    height: 10px;
    border-radius: 2px;
    display: inline-block;
}

.variants-legend .swatch.fee {
    background: var(--green);
}

.variants-legend .swatch.emis {
    background: var(--gold);
    margin-left: 8px;
}

/* per-NFT rows */
/* open position cards, below the ladder — responsive two-up so two tiers of a
   pair compare side-by-side on a wide screen, collapsing to one when narrow. */
.open-cards {
    margin-top: 12px;
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(380px, 1fr));
    gap: 12px;
}

.single-card {
    margin-top: 4px;
}

/* gold frame on open cards, matching the ladder's open-row highlight */
.open-cards :deep(.card) {
    border-color: color-mix(in srgb, var(--gold) 45%, var(--line));
}
</style>