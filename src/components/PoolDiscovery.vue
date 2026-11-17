<script setup lang="ts">
import { ref, computed, onMounted } from 'vue'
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

// results carry USD/volume metrics (rich dex) vs. lean (Pharaoh — token search only)
const hasMetrics = computed(() => results.value.some((r) => r.tvlUsd != null))
const isLean = computed(() => selDex.value === 'pharaoh-cl')
// rich results present but volume windows are null → day-data unavailable,
// so the list is TVL-ordered and volume shows "—"
const volumeUnavailable = computed(() =>
    hasMetrics.value && results.value.length > 0 && results.value.every((r) => r.vol7dUsd == null),
)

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
onMounted(() => { if (combos.length) run() }) // load top pools for the default dex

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
            per dex keeps it light. Results are cached ~10 min. Uniswap shows TVL and trailing volume
            (24h / 7d / 30d). Pharaoh's subgraph has no USD metrics, so there search a token.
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

        <div v-if="searched && !loading && results.length === 0 && !error" class="subtle d-empty">
            <template v-if="query">No pools found matching “{{ query }}”.</template>
            <template v-else-if="isLean">
                No major-token pairs surfaced for a default view here. Pharaoh's subgraph has no USD metrics —
                <strong>search a token symbol</strong> above to find a specific pool.
            </template>
            <template v-else>No pools found.</template>
        </div>

        <table v-if="results.length" class="d-table num">
            <thead>
                <tr>
                    <th class="l">Pair</th>
                    <th>Fee</th>
                    <template v-if="hasMetrics">
                        <th class="r">TVL</th>
                        <th class="r">Vol 24h</th>
                        <th class="r">Vol 7d</th>
                        <th class="r">Vol 30d</th>
                    </template>
                    <th></th>
                </tr>
            </thead>
            <tbody>
                <tr v-for="p in results" :key="p.address">
                    <td class="l">
                        <strong>{{ p.token0.symbol }} / {{ p.token1.symbol }}</strong>
                        <span class="subtle d-addr">{{ truncate(p.address) }}</span>
                    </td>
                    <td>{{ fmtFeeTier(p.feeTier) }}</td>
                    <template v-if="hasMetrics">
                        <td class="r">{{ fmtUsd(p.tvlUsd) }}</td>
                        <td class="r">{{ fmtUsd(p.vol24hUsd) }}</td>
                        <td class="r">{{ fmtUsd(p.vol7dUsd) }}</td>
                        <td class="r">{{ fmtUsd(p.vol30dUsd) }}</td>
                    </template>
                    <td class="r">
                        <button class="d-open" @click="openInPlanner(p)"
                            title="Load this pool into the Entry Planner">Plan
                            →</button>
                    </td>
                </tr>
            </tbody>
        </table>
        <p v-if="isLean" class="subtle d-note">
            Pharaoh's subgraph exposes no USD metrics (TVL or volume can't be surfaced), so the browse list
            is limited to pairs with a major token (WAVAX, USDC, USDT, WETH.e, BTC.b) as a starting point —
            <strong>search a token symbol</strong> above to reach any Pharaoh pool.
        </p>
        <p v-if="hasMetrics && !volumeUnavailable && !query" class="subtle d-note">
            Ranked by 7-day volume (real activity) — pools with no recent volume are hidden, which also
            filters out pools reporting bad TVL. Volume columns are trailing sums from daily data.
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