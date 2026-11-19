<script setup lang="ts">
import { ref, computed } from 'vue'
import type { ChainKey } from '../config/contracts'
import type { Dex } from '../types/positions'
import { searchPools, availableDexChains, fmtFeeTier, type PoolResult } from '../services/poolSearchService'

/**
 * PoolDiscovery — browse/search pools by dex + chain to find opportunities or a
 * pool to plan an entry into. Separate tool from the Entry Planner, but shares
 * poolSearchService. One chain at a time per dex (keeps subgraph load light).
 *
 * "Open in planner" hands the pool to the Entry Planner via a small localStorage
 * handoff the planner reads.
 */

const emit = defineEmits<{ (e: 'open-planner', pool: { chain: ChainKey; address: string }): void }>()

const combos = availableDexChains()
// selected dex+chain (single pair — validated by the combo list itself)
const sel = ref<string>(combos.length ? `${combos[0].dex}|${combos[0].chain}` : '')
const selDex = computed<Dex | null>(() => (sel.value ? (sel.value.split('|')[0] as Dex) : null))
const selChain = computed<ChainKey | null>(() => (sel.value ? (sel.value.split('|')[1] as ChainKey) : null))

const query = ref('')
const results = ref<PoolResult[]>([])
const loading = ref(false)
const error = ref('')
const searched = ref(false)

const dexLabel = (d: Dex) => (d === 'pharaoh-cl' ? 'Pharaoh CL' : d === 'uniswap-v3' ? 'Uniswap V3' : d)
const chainLabel = (c: ChainKey) => (c === 'avalanche' ? 'Avalanche' : 'Ethereum')

// results carry USD/volume metrics. Both sources (Uniswap subgraph + DexPaprika
// for Pharaoh) now return TVL + 24h/7d/30d volume, so every dex is "rich".
const hasMetrics = computed(() => results.value.some((r) => r.tvlUsd != null))
// rich results present but volume windows all null → volume source unavailable,
// so the list is TVL-ordered and volume shows "—"
const volumeUnavailable = computed(() =>
    hasMetrics.value && results.value.length > 0 && results.value.every((r) => r.vol7dUsd == null),
)

// ── sortable columns ──
// Vol/TVL ratio = capital efficiency / turnover: how hard the liquidity works
// (high = lots of volume per $ of TVL → more fees per $ deposited). Derived, not
// stored. Uses 7d volume as the representative window.
type SortKey = 'vol24h' | 'vol7d' | 'vol30d' | 'tvl' | 'ratio'
const sortKey = ref<SortKey>('vol7d') // 7-day volume is the default
const ratioOf = (r: PoolResult): number | null =>
    r.vol7dUsd != null && r.tvlUsd != null && r.tvlUsd > 0 ? r.vol7dUsd / r.tvlUsd : null
const sortVal = (r: PoolResult, k: SortKey): number | null => {
    switch (k) {
        case 'vol24h': return r.vol24hUsd
        case 'vol7d': return r.vol7dUsd
        case 'vol30d': return r.vol30dUsd
        case 'tvl': return r.tvlUsd
        case 'ratio': return ratioOf(r)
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
const SORT_LABELS: Record<SortKey, string> = {
    vol24h: '24h volume', vol7d: '7-day volume', vol30d: '30-day volume',
    tvl: 'TVL', ratio: 'Vol/TVL ratio',
}
const sortLabel = computed(() => SORT_LABELS[sortKey.value])

async function run() {
    if (!selDex.value || !selChain.value) return
    loading.value = true
    error.value = ''
    searched.value = true
    try {
        results.value = await searchPools(selDex.value, selChain.value, query.value.trim(), 25)
    } catch (e) {
        error.value = (e as Error).message
        results.value = []
    } finally {
        loading.value = false
    }
}
// No auto-run on mount: searching costs subgraph calls and fills screen space
// before the user has asked for anything. Wait for an explicit Search click (or
// an Enter in the box). The empty state below prompts them.

const fmtUsd = (n: number | null) =>
    n == null ? '—' : n >= 1e6 ? '$' + (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? '$' + (n / 1e3).toFixed(0) + 'k' : '$' + n.toFixed(0)
const truncate = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`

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
            Search pools by dex and chain — find opportunities, or a pool to plan an entry into. One chain
            per dex keeps it light. Results are cached ~10 min, with TVL and trailing volume
            (24h / 7d / 30d) for every dex.
        </p>

        <div class="d-controls">
            <select v-model="sel" class="d-field">
                <option v-for="c in combos" :key="c.dex + c.chain" :value="`${c.dex}|${c.chain}`">
                    {{ dexLabel(c.dex) }} · {{ chainLabel(c.chain) }}
                </option>
            </select>
            <input v-model="query" placeholder="token symbol or address (blank = top pools)"
                class="d-field d-search num" @keydown.enter="run" />
            <button class="d-go" :disabled="loading" @click="run">{{ loading ? '…' : 'Search' }}</button>
        </div>
        <p v-if="error" class="d-error">{{ error }}</p>

        <!-- idle: nothing searched yet. Prompt rather than auto-pulling on load. -->
        <div v-if="!searched && !loading" class="subtle d-empty">
            <strong>Search</strong> a token symbol, or leave it blank and search to list top pools by recent volume.
        </div>

        <div v-if="searched && !loading && results.length === 0 && !error" class="subtle d-empty">
            <template v-if="query">No pools found matching “{{ query }}”.</template>
            <template v-else>No pools found.</template>
        </div>

        <table v-if="results.length" class="d-table num">
            <thead>
                <tr>
                    <th class="l">Pair</th>
                    <th>Fee</th>
                    <template v-if="hasMetrics">
                        <th class="r sortable" :class="{ active: sortKey === 'tvl' }" @click="setSort('tvl')"
                            title="Total value locked">TVL<span v-if="sortKey === 'tvl'" class="sort-caret">▾</span>
                        </th>
                        <th class="r sortable" :class="{ active: sortKey === 'vol24h' }" @click="setSort('vol24h')"
                            title="Trailing 24-hour volume">Vol 24h<span v-if="sortKey === 'vol24h'"
                                class="sort-caret">▾</span></th>
                        <th class="r sortable" :class="{ active: sortKey === 'vol7d' }" @click="setSort('vol7d')"
                            title="Trailing 7-day volume">Vol 7d<span v-if="sortKey === 'vol7d'"
                                class="sort-caret">▾</span></th>
                        <th class="r sortable" :class="{ active: sortKey === 'vol30d' }" @click="setSort('vol30d')"
                            title="Trailing 30-day volume">Vol 30d<span v-if="sortKey === 'vol30d'"
                                class="sort-caret">▾</span></th>
                        <th class="r sortable" :class="{ active: sortKey === 'ratio' }" @click="setSort('ratio')"
                            title="7-day volume ÷ TVL — how hard the liquidity works (fees per $ deposited)">
                            Vol/TVL<span v-if="sortKey === 'ratio'" class="sort-caret">▾</span></th>
                    </template>
                    <th></th>
                </tr>
            </thead>
            <tbody>
                <tr v-for="p in sortedResults" :key="p.address">
                    <td class="l">
                        <strong>{{ p.token0.symbol }} / {{ p.token1.symbol }}</strong>
                        <span class="subtle d-addr">{{ truncate(p.address) }}</span>
                    </td>
                    <td>{{ fmtFeeTier(p.feeTier) }}</td>
                    <template v-if="hasMetrics">
                        <td class="r" :class="{ 'col-active': sortKey === 'tvl' }">{{ fmtUsd(p.tvlUsd) }}</td>
                        <td class="r" :class="{ 'col-active': sortKey === 'vol24h' }">{{ fmtUsd(p.vol24hUsd) }}</td>
                        <td class="r" :class="{ 'col-active': sortKey === 'vol7d' }">{{ fmtUsd(p.vol7dUsd) }}</td>
                        <td class="r" :class="{ 'col-active': sortKey === 'vol30d' }">{{ fmtUsd(p.vol30dUsd) }}</td>
                        <td class="r" :class="{ 'col-active': sortKey === 'ratio' }">{{ fmtRatio(ratioOf(p)) }}</td>
                    </template>
                    <td class="r">
                        <button class="d-open" @click="openInPlanner(p)"
                            title="Load this pool into the Entry Planner">Plan
                            →</button>
                    </td>
                </tr>
            </tbody>
        </table>
        <p v-if="hasMetrics && !volumeUnavailable" class="subtle d-note">
            Sorted by <strong>{{ sortLabel }}</strong> — click a column to re-sort. Volume columns are
            trailing sums; <strong>Vol/TVL</strong> is 7-day volume ÷ TVL (how hard the liquidity works).
        </p>
        <p v-if="volumeUnavailable" class="subtle d-note">
            This subgraph has no daily volume history, so the list is TVL-ordered and volume shows “—”.
        </p>
    </div>
</template>

<style scoped>
.discovery {
    max-width: 760px;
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
    gap: 8px;
    align-items: center;
    flex-wrap: wrap;
    margin-bottom: 10px;
}

.d-field {
    padding: 5px 8px;
    font-size: 12.5px;
    background: var(--panel);
    border: 1px solid var(--line);
    border-radius: 5px;
    color: var(--text);
}

.d-search {
    flex: 1;
    min-width: 220px;
}

.d-go {
    background: var(--gold);
    color: #1a1a1a;
    border: none;
    border-radius: 5px;
    padding: 5px 14px;
    font-size: 12.5px;
    cursor: pointer;
}

.d-go:disabled {
    opacity: 0.6;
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