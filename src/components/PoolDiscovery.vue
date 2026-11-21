<script setup lang="ts">
import { ref, computed, watch } from 'vue'
import type { ChainKey } from '../config/contracts'
import type { Dex } from '../types/positions'
import {
    searchPoolsAllDexes, availableChains, fmtFeeTier, type PoolResult,
} from '../services/poolSearchService'

/**
 * PoolDiscovery — browse/compare pools by chain to find opportunities or a pool
 * to plan an entry into. Separate tool from the Entry Planner, shares
 * poolSearchService.
 *
 * Flow: pick a CHAIN → one fetch pulls top pools across ALL its dexes (Pharaoh +
 * Uniswap on Avalanche). That fills the token dropdowns from REAL pools and makes
 * cross-dex compare free. token0 (required to narrow) + token1 (optional) filter
 * client-side: one token = broad single-token search; two tokens = a targeted
 * pair across dexes. Check rows to compare them side-by-side.
 *
 * "Plan →" hands a pool to the Entry Planner via a small localStorage handoff.
 */

const emit = defineEmits<{ (e: 'open-planner', pool: { chain: ChainKey; address: string }): void }>()

const chains = availableChains()
// No default chain: a conscious chain pick is the deliberate act that starts the
// flow and fetches that chain's pools. Defaulting to a chain would waste a fetch
// on one the user may not want (e.g. Ethereum when they're headed to Avalanche).
const chain = ref<ChainKey | ''>('')

// token filters (symbols, uppercased for match). token0 narrows; token1 optional.
const token0 = ref('')
const token1 = ref('')
const freeText = ref('') // escape hatch: symbol/address not in the dropdowns

// all pools for the selected chain, across every dex (the fetched universe)
const allPools = ref<PoolResult[]>([])
const loading = ref(false)
const error = ref('')
const fetched = ref(false)

// numeric filters (client-side, over the fetched universe — no refetch).
// TVL minimum defaults to $10k to cut the dust-pool long tail before results show.
const minTvl = ref<number>(10_000)
// Fee-yield min/max (optional, APR %) — refine after the fact. Blank = no bound.
// A number <input> coerces these to number, so the type is string | number.
const minFeeYield = ref<string | number>('')
const maxFeeYield = ref<string | number>('')

const dexLabel = (d: Dex) => (d === 'pharaoh-cl' ? 'Pharaoh CL' : d === 'uniswap-v3' ? 'Uniswap V3' : d)
const chainLabel = (c: ChainKey) => (c === 'avalanche' ? 'Avalanche' : 'Ethereum')

// token list for the dropdowns — distinct symbols present in the fetched pools,
// sorted by how many pools they appear in (most common first).
const tokenOptions = computed(() => {
    const count = new Map<string, number>()
    for (const p of allPools.value) {
        for (const sym of [p.token0.symbol, p.token1.symbol]) {
            count.set(sym, (count.get(sym) ?? 0) + 1)
        }
    }
    return [...count.entries()].sort((a, b) => b[1] - a[1]).map(([sym]) => sym)
})
// token1 options exclude whatever token0 is (can't pair a token with itself)
const token1Options = computed(() => tokenOptions.value.filter((s) => s !== token0.value))

// fetch the chain's full multi-dex universe (fills dropdowns + enables filter)
async function loadChain() {
    if (!chain.value) return
    loading.value = true
    error.value = ''
    try {
        allPools.value = await searchPoolsAllDexes(chain.value, 50)
        fetched.value = true
    } catch (e) {
        error.value = (e as Error).message
        allPools.value = []
    } finally {
        loading.value = false
    }
    // clear token + fee-yield filters & selection on a chain change (old tokens may
    // not exist here). Keep the TVL floor — it's a standing preference.
    token0.value = ''; token1.value = ''; freeText.value = ''
    minFeeYield.value = ''; maxFeeYield.value = ''
    selected.value = new Set()
}
// fetch when the user picks (or re-picks) a chain — never on mount. The initial
// empty selection means no speculative call; the flow starts on a conscious pick.
watch(chain, loadChain)

// ── filtered view ──
// Priority: free-text (address/symbol) > token0(+token1) dropdowns > all pools,
// THEN apply the TVL floor + optional fee-yield band on top.
const baseResults = computed<PoolResult[]>(() => {
    const pools = allPools.value
    const ft = freeText.value.trim().toLowerCase()
    if (ft) {
        return pools.filter(
            (p) =>
                p.token0.symbol.toLowerCase().includes(ft) ||
                p.token1.symbol.toLowerCase().includes(ft) ||
                p.token0.address.toLowerCase() === ft ||
                p.token1.address.toLowerCase() === ft ||
                p.address.toLowerCase() === ft,
        )
    }
    if (!token0.value) return pools // nothing picked → show the whole universe
    const t0 = token0.value, t1 = token1.value
    return pools.filter((p) => {
        const syms = [p.token0.symbol, p.token1.symbol]
        if (!syms.includes(t0)) return false
        if (t1 && !syms.includes(t1)) return false
        return true
    })
})
// a fee-yield bound ref can hold '' | string | number (number inputs coerce);
// return a finite number or null, never call string methods on it.
const numBound = (v: unknown): number | null => {
    if (v === '' || v == null) return null
    const n = Number(v)
    return Number.isFinite(n) ? n : null
}
const results = computed<PoolResult[]>(() => {
    const lo = numBound(minFeeYield.value)
    const hi = numBound(maxFeeYield.value)
    const tvlFloor = Number(minTvl.value) || 0
    return baseResults.value.filter((p) => {
        // TVL floor (a pool with null TVL can't clear a positive floor)
        if (tvlFloor > 0 && (p.tvlUsd == null || p.tvlUsd < tvlFloor)) return false
        // fee-yield band (only when a bound is set; null yield excluded if a min is set)
        if (lo != null || hi != null) {
            const y = feeYieldAprOf(p)
            if (y == null) return false
            if (lo != null && y < lo) return false
            if (hi != null && y > hi) return false
        }
        return true
    })
})

// results carry USD/volume metrics (every dex is "rich" now).
const hasMetrics = computed(() => results.value.some((r) => r.tvlUsd != null))
const volumeUnavailable = computed(() =>
    hasMetrics.value && results.value.length > 0 && results.value.every((r) => r.vol7dUsd == null),
)

// ── sortable columns ──
// Vol/TVL ratio = capital efficiency / turnover: how hard the liquidity works
// (high = lots of volume per $ of TVL → more fees per $ deposited). Derived, not
// stored. Uses 7d volume as the representative window.
type SortKey = 'vol24h' | 'vol7d' | 'vol30d' | 'tvl' | 'ratio' | 'feeyield'
const sortKey = ref<SortKey>('tvl') // default to TVL (stable, familiar anchor)
const ratioOf = (r: PoolResult): number | null =>
    r.vol7dUsd != null && r.tvlUsd != null && r.tvlUsd > 0 ? r.vol7dUsd / r.tvlUsd : null
// Fee yield (APR-like): 7d fees ÷ TVL, annualized. REAL when we have realized
// fees (feesUsd7d, Pharaoh via kingdom indexer — dynamic fees included); else an
// ESTIMATE from volume × base fee-tier. feeTier is hundredths-of-a-bip, so the
// fee FRACTION is feeTier / 1e6. Even "real" still ignores your range and the
// pool's liquidity depth, so it's a comparative signal, not a promised APR.
const fees7dOf = (r: PoolResult): { usd: number; real: boolean } | null => {
    if (r.feesUsd7d != null) return { usd: r.feesUsd7d, real: true }
    if (r.vol7dUsd != null && r.feeTier) return { usd: r.vol7dUsd * (r.feeTier / 1_000_000), real: false }
    return null
}
const feeYieldAprOf = (r: PoolResult): number | null => {
    const f = fees7dOf(r)
    if (!f || r.tvlUsd == null || r.tvlUsd <= 0) return null
    return (f.usd / r.tvlUsd) * (365 / 7) * 100 // annualized %
}
// whether a row's fee yield is REAL (realized) vs an estimate
const feeYieldIsReal = (r: PoolResult): boolean => r.feesUsd7d != null
const sortVal = (r: PoolResult, k: SortKey): number | null => {
    switch (k) {
        case 'vol24h': return r.vol24hUsd
        case 'vol7d': return r.vol7dUsd
        case 'vol30d': return r.vol30dUsd
        case 'tvl': return r.tvlUsd
        case 'ratio': return ratioOf(r)
        case 'feeyield': return feeYieldAprOf(r)
    }
}
// rows sorted by the active key, desc; nulls sink to the bottom
const sortedResults = computed(() =>
    [...results.value].sort((a, b) => {
        const va = sortVal(a, sortKey.value)
        const vb = sortVal(b, sortKey.value)
        if (va == null && vb == null) return 0
        if (va == null) return 1
        if (vb == null) return -1
        return vb - va
    }),
)
function setSort(k: SortKey) { sortKey.value = k }
const fmtRatio = (n: number | null) => (n == null ? '—' : n.toFixed(2) + '×')
const fmtApr = (n: number | null) => (n == null ? '—' : n >= 1000 ? Math.round(n) + '%' : n.toFixed(1) + '%')
const SORT_LABELS: Record<SortKey, string> = {
    vol24h: '24h volume', vol7d: '7-day volume', vol30d: '30-day volume',
    tvl: 'TVL', ratio: 'Vol/TVL ratio', feeyield: 'fee yield',
}
const sortLabel = computed(() => SORT_LABELS[sortKey.value])

const fmtUsd = (n: number | null) =>
    n == null ? '—' : n >= 1e6 ? '$' + (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? '$' + (n / 1e3).toFixed(0) + 'k' : '$' + n.toFixed(0)
const truncate = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`

// ── compare: checkbox-selected pools render in a side-by-side grid ──
// Keyed by `${dex}:${address}` so the same pool across dexes stays distinct.
const poolKey = (p: PoolResult) => `${p.dex}:${p.address.toLowerCase()}`
const selected = ref<Set<string>>(new Set())
function toggleSelect(p: PoolResult) {
    const k = poolKey(p)
    const next = new Set(selected.value)
    next.has(k) ? next.delete(k) : next.add(k)
    selected.value = next
}
const isSelected = (p: PoolResult) => selected.value.has(poolKey(p))
// the selected pools (from the whole fetched universe, so a selection survives
// changing the token filter), in selection-stable order
const comparePools = computed(() =>
    allPools.value.filter((p) => selected.value.has(poolKey(p))),
)
// collapse the results list once compares are picked, so the panel goes
// full-width. Only meaningful when there's a compare panel up; auto-resets when
// the compare set empties (nothing to give the space to).
const listCollapsed = ref(false)
watch(comparePools, (pools) => { if (pools.length === 0) listCollapsed.value = false })
const isCollapsed = computed(() => listCollapsed.value && comparePools.value.length > 0)
function toggleList() { listCollapsed.value = !listCollapsed.value }
function clearCompare() { selected.value = new Set() }
// rows of the compare grid: one attribute per row, pools as columns
const compareRows = computed(() => {
    const cols = comparePools.value
    return [
        { label: 'Dex', vals: cols.map((p) => dexLabel(p.dex)) },
        { label: 'Fee', vals: cols.map((p) => fmtFeeTier(p.feeTier)) },
        { label: 'TVL', vals: cols.map((p) => fmtUsd(p.tvlUsd)) },
        { label: 'Vol 7d', vals: cols.map((p) => fmtUsd(p.vol7dUsd)) },
        { label: 'Vol/TVL', vals: cols.map((p) => fmtRatio(ratioOf(p))) },
        // the decision-relevant comparative math (not in the plain list):
        { label: 'Fee yield', vals: cols.map((p) => (feeYieldIsReal(p) ? '' : '~') + fmtApr(feeYieldAprOf(p))), emphasize: true },
        { label: '$/wk per $1k', vals: cols.map((p) => fmtPerWeekPer1k(p)), emphasize: true },
    ]
})

// $ earned per week per $1,000 deployed, from est. fee yield. Concrete framing of
// the same estimate: feeYieldApr% / 100 × $1000 / 52.
function fmtPerWeekPer1k(p: PoolResult): string {
    const apr = feeYieldAprOf(p)
    if (apr == null) return '—'
    const perWeek = (apr / 100) * 1000 / 52
    return '$' + perWeek.toFixed(2)
}

// Crossover insight: when ≥2 pools are compared, which earns most per $ (by est.
// fee yield), and the volume multiple a lower-fee pool needs to beat a higher-fee
// one. Answers "when does more volume at a lower fee win?"
const compareInsight = computed<string | null>(() => {
    const cols = comparePools.value
    if (cols.length < 2) return null
    const withYield = cols
        .map((p) => ({ p, y: feeYieldAprOf(p) }))
        .filter((x): x is { p: PoolResult; y: number } => x.y != null)
    if (withYield.length < 2) return null
    withYield.sort((a, b) => b.y - a.y)
    const best = withYield[0], next = withYield[1]
    const bestName = `${best.p.token0.symbol}/${best.p.token1.symbol} @ ${fmtFeeTier(best.p.feeTier)}`
    // volume multiple the lower-fee pool would need to match the higher-fee one's yield
    const lowerFee = best.p.feeTier <= next.p.feeTier ? best.p : next.p
    const higherFee = best.p.feeTier > next.p.feeTier ? best.p : next.p
    let crossover = ''
    if (lowerFee.feeTier > 0 && higherFee.feeTier > 0 && lowerFee.feeTier !== higherFee.feeTier) {
        const mult = higherFee.feeTier / lowerFee.feeTier
        crossover = ` At its lower fee, ${lowerFee.token0.symbol}/${lowerFee.token1.symbol} (${fmtFeeTier(lowerFee.feeTier)}) needs ~${mult.toFixed(1)}× the volume of the ${fmtFeeTier(higherFee.feeTier)} pool to earn the same per $.`
    }
    return `Highest fee yield: ${bestName} at ${fmtApr(best.y)}.${crossover}`
})

// hand a pool to the Entry Planner
const PLANNER_HANDOFF_KEY = 'lp:entryPlanner:pendingPool'
function openInPlanner(p: PoolResult) {
    try {
        localStorage.setItem(PLANNER_HANDOFF_KEY, JSON.stringify({ chain: p.chain, address: p.address }))
    } catch { /* ignore */ }
    emit('open-planner', { chain: p.chain, address: p.address })
}
</script>

<template>
    <div class="discovery">
        <h3 class="d-title">Pool Discovery</h3>
        <p class="d-intro subtle">
            Pick a chain to pull its pools across every dex, then narrow by token. Choose two tokens to
            compare a pair across dexes (e.g. WAVAX/USDC on Pharaoh vs Uniswap). Check rows to compare them
            side-by-side. TVL and trailing volume (24h / 7d / 30d) for every dex; cached ~10 min.
        </p>

        <div class="d-controls">
            <label class="d-ctl">
                <span class="d-ctl-label">Chain</span>
                <select v-model="chain" class="d-field">
                    <option value="" disabled>— select —</option>
                    <option v-for="c in chains" :key="c" :value="c">{{ chainLabel(c) }}</option>
                </select>
            </label>
            <label class="d-ctl">
                <span class="d-ctl-label">Token</span>
                <select v-model="token0" class="d-field" :disabled="!fetched || !!freeText.trim()">
                    <option value="">— all —</option>
                    <option v-for="t in tokenOptions" :key="t" :value="t">{{ t }}</option>
                </select>
            </label>
            <label class="d-ctl">
                <span class="d-ctl-label">Paired with</span>
                <select v-model="token1" class="d-field" :disabled="!token0 || !!freeText.trim()">
                    <option value="">— any —</option>
                    <option v-for="t in token1Options" :key="t" :value="t">{{ t }}</option>
                </select>
            </label>
            <label class="d-ctl d-ctl-grow">
                <span class="d-ctl-label">or search</span>
                <input v-model="freeText" placeholder="symbol or address" class="d-field num" :disabled="!fetched" />
            </label>
            <span v-if="loading" class="d-loading subtle">loading…</span>
        </div>

        <!-- numeric filters (client-side, no refetch): TVL floor + optional fee-yield band -->
        <div v-if="fetched" class="d-filters">
            <label class="d-ctl">
                <span class="d-ctl-label">Min TVL</span>
                <select v-model.number="minTvl" class="d-field d-filter-sel">
                    <option :value="0">any</option>
                    <option :value="1000">$1k</option>
                    <option :value="10000">$10k</option>
                    <option :value="50000">$50k</option>
                    <option :value="100000">$100k</option>
                    <option :value="500000">$500k</option>
                    <option :value="1000000">$1M</option>
                </select>
            </label>
            <label class="d-ctl">
                <span class="d-ctl-label">Fee yield min %</span>
                <input v-model="minFeeYield" type="number" step="any" placeholder="—"
                    class="d-field num d-filter-num" />
            </label>
            <label class="d-ctl">
                <span class="d-ctl-label">Fee yield max %</span>
                <input v-model="maxFeeYield" type="number" step="any" placeholder="—"
                    class="d-field num d-filter-num" />
            </label>
            <span class="subtle d-filter-count">{{ results.length }} of {{ baseResults.length }} pools</span>
        </div>
        <p v-if="error" class="d-error">{{ error }}</p>

        <!-- Interaction model: select pools against the list (checkboxes only — the
         list stays put, nothing shifts). Then COLLAPSE the search to reveal the
         full compare view in its place. Compare renders only while collapsed. -->

        <!-- compare panel: shown only when the search is collapsed -->
        <aside v-if="isCollapsed && comparePools.length" class="d-compare">
            <div class="d-compare-head">
                <strong>Compare ({{ comparePools.length }})</strong>
                <div class="d-compare-actions">
                    <button class="d-ghost" @click="toggleList">▸ back to search</button>
                    <button class="d-clear" @click="clearCompare">clear</button>
                </div>
            </div>
            <table class="d-ctable num">
                <colgroup>
                    <col class="c-labelcol" />
                    <col v-for="p in comparePools" :key="poolKey(p)" />
                </colgroup>
                <thead>
                    <tr>
                        <th class="l"></th>
                        <th v-for="p in comparePools" :key="poolKey(p)" class="c-col">
                            {{ p.token0.symbol }}/{{ p.token1.symbol }}
                            <span class="subtle c-sub">{{ dexLabel(p.dex) }}</span>
                        </th>
                    </tr>
                </thead>
                <tbody>
                    <tr v-for="row in compareRows" :key="row.label" :class="{ 'c-emphasize': row.emphasize }">
                        <td class="l c-label">{{ row.label }}</td>
                        <td v-for="(v, i) in row.vals" :key="i" class="c-val">{{ v }}</td>
                    </tr>
                    <tr>
                        <td class="l c-label"></td>
                        <td v-for="p in comparePools" :key="poolKey(p)" class="c-val">
                            <button class="d-open" @click="openInPlanner(p)">Plan →</button>
                        </td>
                    </tr>
                </tbody>
            </table>
            <p v-if="compareInsight" class="c-insight">{{ compareInsight }}</p>
            <p class="subtle c-caveat">
                Fee yield = 7d fees ÷ TVL, annualized. Pharaoh rows use <strong>realized</strong> fees (dynamic
                fees included); a <strong>~</strong> marks an estimate from volume × base fee. Either way it
                ignores your chosen range and the pool's liquidity depth (how concentrated the competing
                liquidity is) — a comparative signal, not a promised APR. Two pools with equal TVL can differ
                sharply in real yield depending on where liquidity sits.
            </p>
        </aside>

        <!-- results list -->
        <div v-show="!isCollapsed" class="d-list">
            <!-- selection bar: appears once ≥1 pool is checked, to move into compare -->
            <div v-if="comparePools.length" class="d-select-bar">
                <span class="d-select-count">{{ comparePools.length }} selected</span>
                <div class="d-select-actions">
                    <button class="d-clear" @click="clearCompare">clear</button>
                    <button class="d-go-compare" @click="toggleList">Compare ({{ comparePools.length }}) →</button>
                </div>
            </div>

            <div>
                <div v-if="!chain && !loading" class="subtle d-empty">
                    <strong>Select a chain</strong> to load its pools across every dex, then narrow by token.
                </div>
                <div v-if="chain && !loading && fetched && results.length === 0" class="subtle d-empty">
                    No pools found for this filter.
                </div>

                <table v-if="results.length" class="d-table num">
                    <thead>
                        <tr>
                            <th class="chk"></th>
                            <th class="l">Pair</th>
                            <th>Fee</th>
                            <template v-if="hasMetrics">
                                <th class="r sortable" :class="{ active: sortKey === 'tvl' }" @click="setSort('tvl')"
                                    title="Total value locked">TVL<span v-if="sortKey === 'tvl'"
                                        class="sort-caret">▾</span></th>
                                <th class="r sortable" :class="{ active: sortKey === 'vol24h' }"
                                    @click="setSort('vol24h')" title="Trailing 24-hour volume">Vol 24h<span
                                        v-if="sortKey === 'vol24h'" class="sort-caret">▾</span></th>
                                <th class="r sortable" :class="{ active: sortKey === 'vol7d' }"
                                    @click="setSort('vol7d')" title="Trailing 7-day volume">Vol 7d<span
                                        v-if="sortKey === 'vol7d'" class="sort-caret">▾</span></th>
                                <th class="r sortable" :class="{ active: sortKey === 'vol30d' }"
                                    @click="setSort('vol30d')" title="Trailing 30-day volume">Vol 30d<span
                                        v-if="sortKey === 'vol30d'" class="sort-caret">▾</span></th>
                                <th class="r sortable" :class="{ active: sortKey === 'ratio' }"
                                    @click="setSort('ratio')"
                                    title="7-day volume ÷ TVL — how hard the liquidity works (fees per $ deposited)">
                                    Vol/TVL<span v-if="sortKey === 'ratio'" class="sort-caret">▾</span></th>
                                <th class="r sortable" :class="{ active: sortKey === 'feeyield' }"
                                    @click="setSort('feeyield')"
                                    title="Estimated fee yield: (7d volume × fee tier) ÷ TVL, annualized. Ignores your range and liquidity depth — a comparative signal, not a promised APR.">
                                    Fee&nbsp;yield<span v-if="sortKey === 'feeyield'" class="sort-caret">▾</span></th>
                            </template>
                            <th></th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr v-for="p in sortedResults" :key="poolKey(p)" :class="{ picked: isSelected(p) }">
                            <td class="chk">
                                <input type="checkbox" :checked="isSelected(p)" @change="toggleSelect(p)"
                                    title="Add to compare" />
                            </td>
                            <td class="l">
                                <strong>{{ p.token0.symbol }} / {{ p.token1.symbol }}</strong>
                                <span class="subtle d-addr">{{ dexLabel(p.dex) }} · {{ truncate(p.address) }}</span>
                            </td>
                            <td>{{ fmtFeeTier(p.feeTier) }}</td>
                            <template v-if="hasMetrics">
                                <td class="r" :class="{ 'col-active': sortKey === 'tvl' }">{{ fmtUsd(p.tvlUsd) }}</td>
                                <td class="r" :class="{ 'col-active': sortKey === 'vol24h' }">{{ fmtUsd(p.vol24hUsd) }}
                                </td>
                                <td class="r" :class="{ 'col-active': sortKey === 'vol7d' }">{{ fmtUsd(p.vol7dUsd) }}
                                </td>
                                <td class="r" :class="{ 'col-active': sortKey === 'vol30d' }">{{ fmtUsd(p.vol30dUsd) }}
                                </td>
                                <td class="r" :class="{ 'col-active': sortKey === 'ratio' }">{{ fmtRatio(ratioOf(p)) }}
                                </td>
                                <td class="r feeyield-cell"
                                    :class="{ 'col-active': sortKey === 'feeyield', real: feeYieldIsReal(p) }"
                                    :title="feeYieldIsReal(p) ? 'Realized fees (dynamic fees included)' : 'Estimated from volume × base fee tier'">
                                    {{
                                        feeYieldIsReal(p) ? '' : '~' }}{{ fmtApr(feeYieldAprOf(p)) }}</td>
                            </template>
                            <td class="r">
                                <button class="d-open" @click="openInPlanner(p)"
                                    title="Load this pool into the Entry Planner">Plan
                                    →</button>
                            </td>
                        </tr>
                    </tbody>
                </table>
                <p v-if="hasMetrics && !volumeUnavailable && results.length" class="subtle d-note">
                    Sorted by <strong>{{ sortLabel }}</strong> — click a column to re-sort.
                    <strong>Fee yield</strong> = 7d fees ÷ TVL, annualized. <strong>Gold</strong> = realized fees
                    (Pharaoh, dynamic fees included); <strong>~</strong> = estimated from volume × base fee.
                    Ignores your range &amp; liquidity depth — comparison, not a promised APR. Check rows to compare →
                </p>
                <p v-if="volumeUnavailable && results.length" class="subtle d-note">
                    No daily volume history for some rows, so volume shows “—”.
                </p>
            </div>
        </div>
    </div>
</template>

<style scoped>
.discovery {
    max-width: 960px;
}

.d-title {
    margin: 0 0 4px;
    font-size: 16px;
}

.d-intro {
    margin: 0 0 14px;
    font-size: 12.5px;
    line-height: 1.5;
}

.d-controls {
    display: flex;
    gap: 10px;
    align-items: flex-end;
    flex-wrap: wrap;
    margin-bottom: 12px;
}

.d-filters {
    display: flex;
    gap: 10px;
    align-items: flex-end;
    flex-wrap: wrap;
    margin-bottom: 12px;
    padding: 8px 10px;
    border-radius: 8px;
    background: color-mix(in srgb, var(--line) 18%, transparent);
}

.d-filter-sel {
    min-width: 80px;
}

.d-filter-num {
    max-width: 90px;
}

.d-filter-count {
    font-size: 11px;
    padding-bottom: 6px;
    margin-left: auto;
}

.d-ctl {
    display: flex;
    flex-direction: column;
    gap: 3px;
}

.d-ctl-grow {
    flex: 1;
    min-width: 160px;
}

.d-ctl-label {
    font-size: 9.5px;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--muted);
}

.d-field {
    padding: 5px 8px;
    font-size: 12.5px;
    background: var(--panel);
    border: 1px solid var(--line);
    border-radius: 5px;
    color: var(--text);
    width: 100%;
}

.d-field:disabled {
    opacity: 0.45;
}

.d-loading {
    font-size: 11.5px;
    padding-bottom: 6px;
}

.d-error {
    color: var(--red);
    font-size: 12px;
    margin: 4px 0;
}

.d-empty {
    font-size: 12.5px;
    margin: 8px 0;
}

/* Select-then-compare: the list stays put while you check pools; a selection bar
   lets you move into the full-width compare view (which replaces the list). */
.d-select-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 7px 12px;
    margin-bottom: 8px;
    border-radius: 8px;
    background: color-mix(in srgb, var(--gold) 7%, transparent);
    border: 1px solid color-mix(in srgb, var(--gold) 30%, var(--line));
    position: sticky;
    top: 4px;
    z-index: 2;
}

.d-select-count {
    font-size: 12px;
    color: var(--text);
    font-weight: 600;
}

.d-select-actions {
    display: flex;
    align-items: center;
    gap: 12px;
}

.d-go-compare {
    background: var(--gold);
    color: #1a1a1a;
    border: none;
    border-radius: 5px;
    padding: 4px 12px;
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
    white-space: nowrap;
}

.d-go-compare:hover {
    filter: brightness(1.05);
}

.d-compare-actions {
    display: flex;
    align-items: baseline;
    gap: 12px;
}

.d-table th.chk,
.d-table td.chk {
    width: 24px;
    text-align: center;
    padding-left: 4px;
    padding-right: 4px;
}

.d-table tr.picked {
    background: color-mix(in srgb, var(--gold) 7%, transparent);
}

/* compare panel — full width, sits directly under the search inputs */
.d-compare {
    width: 100%;
    border: 1px solid color-mix(in srgb, var(--gold) 35%, var(--line));
    border-radius: 8px;
    background: color-mix(in srgb, var(--gold) 4%, transparent);
    padding: 10px 14px;
    margin-bottom: 14px;
}

.d-compare-head {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 10px;
    margin-bottom: 8px;
}

.d-compare-head strong {
    font-size: 13px;
}

.d-ghost {
    background: none;
    border: 1px solid color-mix(in srgb, var(--gold) 40%, var(--line));
    color: var(--gold);
    border-radius: 5px;
    padding: 2px 9px;
    font-size: 11px;
    cursor: pointer;
    white-space: nowrap;
}

.d-ghost:hover {
    border-color: var(--gold);
    background: color-mix(in srgb, var(--gold) 8%, transparent);
}

.d-clear {
    background: none;
    border: none;
    color: var(--muted);
    font-size: 11px;
    cursor: pointer;
    text-decoration: underline;
}

.d-clear:hover {
    color: var(--text);
}

/* fixed layout: label column fixed, value columns split the rest evenly → fits
   the panel width with no horizontal scroll, whether 2 or 3+ pools. */
.d-ctable {
    border-collapse: collapse;
    font-size: 12px;
    width: 100%;
    table-layout: fixed;
}

.d-ctable col.c-labelcol {
    width: 64px;
}

.d-ctable th.c-col {
    padding: 4px 8px;
    text-align: right;
    font-weight: 600;
    font-size: 11.5px;
    border-bottom: 1px solid var(--line);
    overflow: hidden;
    text-overflow: ellipsis;
}

.c-sub {
    display: block;
    font-size: 9.5px;
    font-weight: 400;
    margin-top: 1px;
}

.d-ctable td.c-val {
    padding: 4px 8px;
    text-align: right;
    border-bottom: 1px solid color-mix(in srgb, var(--line) 40%, transparent);
    white-space: nowrap;
}

.d-ctable td.c-label,
.d-ctable th.l {
    text-align: left;
    font-size: 9.5px;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--muted);
    padding-right: 12px;
    white-space: nowrap;
}

.d-ctable tr.c-emphasize td.c-val {
    color: var(--gold);
    font-weight: 600;
}

.d-ctable tr.c-emphasize td.c-label {
    color: color-mix(in srgb, var(--gold) 70%, var(--muted));
}

.feeyield-cell {
    color: var(--muted);
}

/* estimate: muted */
.feeyield-cell.real {
    color: var(--gold);
    font-weight: 600;
}

/* realized: gold */
.c-insight {
    font-size: 12px;
    line-height: 1.5;
    margin: 10px 0 6px;
    padding: 8px 10px;
    border-radius: 6px;
    background: color-mix(in srgb, var(--gold) 6%, transparent);
    border: 1px solid color-mix(in srgb, var(--gold) 25%, var(--line));
}

.c-caveat {
    font-size: 10.5px;
    line-height: 1.5;
    margin: 0;
}

.d-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 12.5px;
    margin-top: 6px;
}

.d-table th {
    font-size: 10px;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--muted);
    font-weight: 500;
    padding: 6px 8px;
    border-bottom: 1px solid var(--line);
    text-align: center;
}

.d-table th.l,
.d-table td.l {
    text-align: left;
}

.d-table th.r,
.d-table td.r {
    text-align: right;
}

.d-table td {
    padding: 7px 8px;
    border-bottom: 1px solid color-mix(in srgb, var(--line) 50%, transparent);
    vertical-align: middle;
}

/* keep the pair symbols on one line so rows stay compact */
.d-table td.l strong {
    white-space: nowrap;
}

.d-table th.sortable {
    cursor: pointer;
    user-select: none;
    white-space: nowrap;
}

.d-table th.sortable:hover {
    color: var(--text);
}

.d-table th.sortable.active {
    color: var(--gold);
}

.sort-caret {
    margin-left: 3px;
    font-size: 8px;
}

.d-table td.col-active {
    color: var(--text);
    font-weight: 600;
}

.d-addr {
    display: block;
    font-size: 10px;
    margin-top: 1px;
    white-space: nowrap;
}

.d-open {
    background: var(--panel);
    border: 1px solid var(--line);
    color: var(--gold);
    border-radius: 5px;
    padding: 3px 10px;
    font-size: 11.5px;
    cursor: pointer;
}

.d-open:hover {
    border-color: var(--gold);
}

.d-note {
    font-size: 11px;
    margin-top: 8px;
}
</style>