<script setup lang="ts">
import { computed, ref } from 'vue'
import { usePositionsStore } from '../stores/positionsStore'
import { useClaimsStore } from '../stores/claimsStore'
import PoolCoverageBar from './PoolCoverageBar.vue'

const claims = useClaimsStore()
const orphansOpen = ref(false)

// set of live position keys, to detect which claims are orphaned
const livePositionKeys = computed(
    () => new Set(positions.positions.map((p) => `${p.chain}:${p.id}`)),
)

// orphaned entries grouped by month, newest month first
const orphansByMonth = computed(() => {
    const entries = claims.orphanedEntries(livePositionKeys.value)
    const groups = new Map<string, { monthLabel: string; total: number; items: typeof entries }>()
    for (const e of entries) {
        const d = new Date(e.ts)
        const monthKey = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
        const monthLabel = d.toLocaleDateString('en-US', { year: 'numeric', month: 'long' })
        if (!groups.has(monthKey)) groups.set(monthKey, { monthLabel, total: 0, items: [] })
        const g = groups.get(monthKey)!
        g.total += e.usd
        g.items.push(e)
    }
    // sort months descending, entries within month descending by date
    return [...groups.entries()]
        .sort((a, b) => (a[0] < b[0] ? 1 : -1))
        .map(([, g]) => ({ ...g, items: [...g.items].sort((a, b) => b.ts - a.ts) }))
})

const orphanCount = computed(() => orphansByMonth.value.reduce((n, m) => n + m.items.length, 0))

const fmtClaimDate = (ts: number) =>
    new Date(ts).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })

function removeOrphan(key: string, ts: number) {
    // find the entry's current index by timestamp (indexes shift as we delete)
    const ledger = claims.claims[key]
    if (!ledger) return
    const idx = ledger.entries.findIndex((e) => e.ts === ts)
    if (idx !== -1) {
        const [chain, tokenId] = key.split(':')
        claims.deleteEntry(chain as any, tokenId, idx)
    }
}

const positions = usePositionsStore()
const t = computed(() => positions.grandTotals)

const dexTierOpen = ref(true)  // tier 2 starts expanded (it's a primary view)

// collapsible state for the per-pool tier
const poolsExpanded = ref(false)

// truncated pool address for display
const truncateAddr = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`

// explorer link per (chain, dex)
function poolExplorerUrl(chain: string, dex: string, address: string): string {
    if (dex === 'pharaoh-cl') return `https://phar.gg/liquidity/${address}` // Pharaoh pool page
    if (chain === 'ethereum') return `https://info.uniswap.org/#/pools/${address}` // Uniswap info
    return `https://snowtrace.io/address/${address}`
}

// copy-to-clipboard with brief "copied" feedback
const copiedAddr = ref<string | null>(null)
async function copyAddr(address: string) {
    try {
        await navigator.clipboard.writeText(address)
        copiedAddr.value = address
        setTimeout(() => { if (copiedAddr.value === address) copiedAddr.value = null }, 1500)
    } catch {
        /* clipboard blocked — no-op */
    }
}

const fmtUsd = (n: number | null) =>
    n == null ? '—' : n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 2 })
const fmtPct = (n: number | null) =>
    n == null ? '—' : (n >= 0 ? '+' : '') + n.toFixed(2) + '%'


const dexLabel = (dex: string) => (dex === 'pharaoh-cl' ? 'Pharaoh CL' : dex === 'uniswap-v3' ? 'Uniswap V3' : dex)
const chainLabel = (chain: string) => (chain === 'avalanche' ? 'Avalanche' : chain === 'ethereum' ? 'Ethereum' : chain)
</script>

<template>
    <section v-if="positions.positions.length" class="summary-panel panel">

        <!-- Tier 1: holistic totals -->
        <div class="tier1">
            <div class="metric">
                <span class="label">Active Positions</span>
                <span class="value num">{{ positions.totalActiveCount }}</span>
                <span v-if="positions.dlmmPositions.length" class="note num">
                    {{ positions.positions.length }} CL · {{ positions.dlmmPositions.length }} DLMM
                </span>
            </div>
            <div class="metric big">
                <span class="label">Portfolio value</span>
                <span class="value num">{{ fmtUsd(t.currentValueUsd) }}</span>
            </div>
            <div class="metric">
                <span class="label">Principal</span>
                <span class="value num">{{ fmtUsd(t.principalUsd) }}</span>
                <span v-if="t.principalCount < t.positionCount" class="note num">
                    {{ t.principalCount }} of {{ t.positionCount }} positions
                </span>
            </div>
            <div class="metric">
                <span class="label">P&amp;L</span>
                <span class="value num" :class="{ pos: t.pnlUsd > 0, neg: t.pnlUsd < 0 }">
                    {{ fmtUsd(t.pnlUsd) }} <small>{{ fmtPct(t.pnlPct) }}</small>
                </span>
            </div>
            <div class="metric">
                <span class="label">Unclaimed (fees + rewards)</span>
                <span class="value num">{{ fmtUsd(t.unclaimedPlusRewardsUsd) }}</span>
                <span class="note num">{{ fmtUsd(t.unclaimedUsd) }} fees · {{ fmtUsd(t.rewardsUsd) }} rewards · {{
                    fmtUsd(t.claimedUsd) }} claimed</span>
            </div>
            <div class="metric">
                <span class="label">In range</span>
                <span class="value num">{{ fmtPct(t.pctInRange) }}</span>
                <span class="note num">{{ fmtUsd(t.inRangeUsd) }} in · {{ fmtUsd(t.outRangeUsd) }} out</span>
            </div>
        </div><!-- /tier1 -->
        <!-- Tier 2: by dex (chain noted) -->
        <div class="tier3-wrap">
            <button class="tier3-toggle" @click="dexTierOpen = !dexTierOpen">
                <span>{{ dexTierOpen ? '▾' : '▸' }}</span>
                By dex ({{ positions.totalsByDex.length }})
            </button>

            <div v-if="dexTierOpen" class="tier2">
                <div v-if="positions.dlmmPositions.length" class="lp-split num">
                    <span class="label">LP value</span>
                    {{ fmtUsd(positions.lpSplit.total) }}
                    <span class="sub">
                        CL {{ fmtUsd(positions.lpSplit.clUsd) }} ({{ positions.lpSplit.clPct?.toFixed(0) }}%) ·
                        DLMM {{ fmtUsd(positions.lpSplit.dlmmUsd) }} ({{ positions.lpSplit.dlmmPct?.toFixed(0)
                        }}%)
                    </span>
                </div>
                <div v-for="g in positions.totalsByDex" :key="g.dex + g.chain" class="dex-group">
                    <div class="dex-head">
                        <strong>{{ dexLabel(g.dex) }}</strong>
                        <span class="dex-chain">{{ chainLabel(g.chain) }}</span>
                        <span class="dex-count num">{{ g.positionCount }} positions</span>
                    </div>
                    <div class="dex-metrics num">
                        <div>
                            <span class="label">Value</span> {{ fmtUsd(g.currentValueUsd) }}
                            <span class="sub">{{ fmtPct(g.allocationPct) }} of portfolio</span>
                        </div>

                        <div><span class="label">Principal</span> {{ fmtUsd(g.principalUsd) }}</div>
                        <div>
                            <span class="label">P&amp;L</span>
                            <span :class="{ pos: g.pnlUsd > 0, neg: g.pnlUsd < 0 }">{{ fmtUsd(g.pnlUsd) }} {{
                                fmtPct(g.pnlPct) }}</span>
                        </div>
                        <div>
                            <span class="label">Total return</span>
                            <span :class="{ pos: (g.totalReturnPct ?? 0) > 0, neg: (g.totalReturnPct ?? 0) < 0 }">{{
                                fmtPct(g.totalReturnPct) }}</span>
                        </div>
                        <div>
                            <span class="label">Fees</span>
                            <span class="label">Unclaimed (fees + rewards)</span> {{
                                fmtUsd(g.unclaimedPlusRewardsUsd)
                            }}
                            <span class="sub">
                                {{g.unclaimedByAsset.map((a) => `${a.amount.toLocaleString('en-US', {
                                    maximumFractionDigits: a.amount >= 100 ? 2 : 4
                                })} ${a.symbol}`).join(' · ')}}
                            </span>
                            <span class="sub">{{ fmtUsd(g.claimedUsd) }}
                                claimed</span>
                        </div>
                        <div>
                            <span class="label">In range</span> {{ fmtPct(g.pctInRange) }}
                            <span class="sub">{{ fmtUsd(g.inRangeUsd) }} in · {{ fmtUsd(g.outRangeUsd) }} out</span>
                        </div>
                    </div>
                </div><!---->
            </div><!-- /tier2 -->
        </div><!-- /tier2-wrap -->
        <!-- Tier 3: by pool (collapsible) -->
        <div class="tier3">
            <template v-if="positions.totalsByPool.length">
                <button class="tier3-toggle" @click="poolsExpanded = !poolsExpanded">
                    <span>{{ poolsExpanded ? '▾' : '▸' }}</span>
                    By pool ({{ positions.totalsByPool.length }})
                </button>
                <div v-if="poolsExpanded" class="pool-list">
                    <div v-for="g in positions.totalsByPool" :key="g.chain + g.poolAddress" class="pool-row">
                        <div class="pool-head">
                            <strong>{{ g.token0Symbol }} / {{ g.token1Symbol }}</strong>
                            <span class="pool-dex">{{ dexLabel(g.dex) }} · {{ chainLabel(g.chain) }}</span>
                            <span class="pool-count num">{{ g.positionCount }} positions</span>
                        </div>
                        <div class="pool-addr">
                            <button class="addr-copy num" @click="copyAddr(g.poolAddress)" :title="g.poolAddress">
                                {{ truncateAddr(g.poolAddress) }}
                                <span class="copy-hint">{{ copiedAddr === g.poolAddress ? 'copied' : 'copy'
                                    }}</span>
                            </button>
                            <a class="addr-link" :href="poolExplorerUrl(g.chain, g.dex, g.poolAddress)" target="_blank"
                                rel="noopener">↗</a>
                        </div>
                        <div class="pool-metrics num">
                            <div><span class="label">Value</span> {{ fmtUsd(g.currentValueUsd) }}</div>
                            <div><span class="label">Principal</span> {{ fmtUsd(g.principalUsd) }}</div>
                            <div>
                                <span class="label">Total return</span>
                                <span :class="{ pos: (g.totalReturnPct ?? 0) > 0, neg: (g.totalReturnPct ?? 0) < 0 }">{{
                                    fmtPct(g.totalReturnPct) }}</span>
                            </div>
                            <div v-if="(g.feesUsd ?? 0) > 0">
                                <span class="label">Fee yield</span>
                                <span :class="{ pos: (g.feeYieldPct ?? 0) > 0 }">{{ fmtPct(g.feeYieldPct) }}</span>
                            </div>
                            <div v-if="(g.rewardsUsd ?? 0) > 0">
                                <span class="label">Emissions yield</span>
                                <span :class="{ pos: (g.emissionsYieldPct ?? 0) > 0 }">{{
                                    fmtPct(g.emissionsYieldPct)
                                    }}</span>
                            </div>
                            <div>
                                <span class="label">Unclaimed</span> {{ fmtUsd(g.unclaimedPlusRewardsUsd) }}
                                <span class="sub">{{g.unclaimedByAsset.map((a) =>
                                    `${a.amount.toLocaleString('en-US', {
                                        maximumFractionDigits: a.amount >= 100 ? 2 : 4
                                    })} ${a.symbol}`).join(' · ')
                                }}</span>
                            </div>
                            <div>
                                <span class="label">In range</span> {{ fmtPct(g.pctInRange) }}
                                <span class="sub">{{ fmtUsd(g.inRangeUsd) }} in · {{ fmtUsd(g.outRangeUsd) }}
                                    out</span>
                            </div>
                        </div>
                        <PoolCoverageBar :chain="g.chain" :pool-address="g.poolAddress" />
                    </div>
                </div><!-- /tier3 -->
            </template>

            <div v-else class="tier3-placeholder subtle">
                <span class="t3p-label">By pool</span>
                <span class="t3p-hint">
                    When you hold more than one position in the same pool, they're grouped here with a
                    coverage chart showing how your ranges overlap. You currently have one position per pool.
                </span>
            </div>
        </div>
        <!-- Orphaned claims (cleanup) — only shows if any exist -->
        <div v-if="orphanCount > 0" class="orphans">
            <button class="orphan-toggle" @click="orphansOpen = !orphansOpen">
                <span>{{ orphansOpen ? '▾' : '▸' }}</span>
                Orphaned claims ({{ orphanCount }})
                <span class="orphan-hint">— from exited positions; clean up when ready</span>
            </button>

            <div v-if="orphansOpen" class="orphan-list">
                <div v-for="m in orphansByMonth" :key="m.monthLabel" class="orphan-month">
                    <div class="orphan-month-head num">
                        <strong>{{ m.monthLabel }}</strong>
                        <span class="subtle">{{ fmtUsd(m.total) }} claimed</span>
                    </div>
                    <ul class="num">
                        <li v-for="e in m.items" :key="e.key + e.ts">
                            <span class="subtle">{{ fmtClaimDate(e.ts) }}</span>
                            <span class="orphan-label">{{ e.label }}</span>
                            <span class="orphan-amt">{{ fmtUsd(e.usd) }}</span>
                            <button class="orphan-del" @click="removeOrphan(e.key, e.ts)"
                                title="Remove this claim">×</button>
                        </li>
                    </ul>
                </div>
            </div>
        </div>
    </section>
</template>


<style scoped>
/*.lp-split {
  flex: 0 0 100%;        /* take the whole row */
/*  width: 100%;
  margin: 4px 0 12px;
}*/

.lp-split {
  flex-basis: 100%;
  width: 100%;
  margin: 0;              /* was 4px 0 12px — close the gap to the card */
  padding: 0 0 0 20px;    /* match the card's inner left padding */
  font-size: 13px;
}

.lp-split .label {
    font-size: 11px;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: var(--muted);
    margin-right: 6px;
}

.lp-split .sub {
    display: block;
    font-size: 11.5px;
    color: var(--muted);
    margin-top: 2px;
}

.summary-panel {
    padding: 18px 20px;
    margin-bottom: 16px;
}

.defi-band {
    display: flex;
    gap: 36px;
    flex-wrap: wrap;
    padding-bottom: 16px;
    margin-bottom: 16px;
    border-bottom: 1px solid var(--line);
}

.db-metric {
    display: flex;
    flex-direction: column;
    gap: 2px;
}

.db-label {
    font-size: 11px;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: var(--muted);
}

.db-value {
    font-size: 19px;
}

.db-value.pos {
    color: var(--green);
}

.db-value.warn {
    color: var(--amber);
}

.db-value.neg {
    color: var(--red);
}

.db-sub {
    font-size: 11px;
    color: var(--muted);
}

.db-sub.hint {
    color: var(--gold);
}

.tier1 {
    display: flex;
    gap: 32px;
    flex-wrap: wrap;
    align-items: flex-start;
}

.tier2 {
    display: flex;
    gap: 14px;
    flex-wrap: wrap;
    margin-top: 18px;
    padding-top: 16px;
    border-top: 1px solid var(--line);
}

.tier3 {
    margin-top: 18px;
    padding-top: 16px;
    border-top: 1px solid var(--line);
}

.tier3-toggle {
    border: none;
    background: none;
    color: var(--text);
    cursor: pointer;
    font-size: 13px;
    padding: 2px 0;
    display: inline-flex;
    align-items: center;
    gap: 8px;
}

.tier3-toggle span {
    color: var(--muted);
}

.pool-list {
    display: flex;
    flex-direction: column;
    gap: 10px;
    margin-top: 12px;
}

.pool-row {
    background: var(--panel-2);
    border: 1px solid var(--line);
    border-radius: var(--radius);
    padding: 12px 14px;
}

.pool-head {
    display: flex;
    align-items: baseline;
    gap: 8px;
}

.pool-head strong {
    font-size: 14px;
}

.pool-dex {
    font-size: 11px;
    color: var(--gold);
}

.pool-count {
    font-size: 11px;
    color: var(--muted);
    margin-left: auto;
}

.pool-addr {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 6px 0 10px;
}

.addr-copy {
    border: 1px solid var(--line);
    background: var(--panel);
    color: var(--muted);
    border-radius: 6px;
    padding: 2px 8px;
    cursor: pointer;
    font-size: 11.5px;
    display: inline-flex;
    align-items: center;
    gap: 8px;
}

.addr-copy:hover {
    border-color: var(--gold);
    color: var(--text);
}

.copy-hint {
    font-size: 10px;
    color: var(--gold);
}

.addr-link {
    color: var(--muted);
    text-decoration: none;
    font-size: 13px;
}

.addr-link:hover {
    color: var(--gold);
}

.pool-metrics {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(120px, 1fr));
    gap: 8px 16px;
    font-size: 13px;
}

.pool-metrics .label {
    display: block;
    font-size: 10.5px;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--muted);
}

.pool-metrics .sub {
    display: block;
    font-size: 10.5px;
    color: var(--muted);
}

.pool-metrics .pos {
    color: var(--green);
}

.pool-metrics .neg {
    color: var(--red);
}

.dex-group {
    flex: 1;
    min-width: 260px;
    background: var(--panel-2);
    border: 1px solid var(--line);
    border-radius: var(--radius);
    padding: 12px 14px;
}

.dex-head {
    display: flex;
    align-items: baseline;
    gap: 8px;
    margin-bottom: 10px;
}

.dex-head strong {
    font-size: 14px;
}

.dex-chain {
    font-size: 11px;
    color: var(--gold);
}

.dex-count {
    font-size: 11px;
    color: var(--muted);
    margin-left: auto;
}

.dex-metrics {
    display: grid;
    grid-template-columns: repeat(2, 1fr);
    gap: 8px 16px;
    font-size: 13px;
}

.dex-metrics .label {
    display: block;
    font-size: 10.5px;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--muted);
}

.dex-metrics .sub {
    display: block;
    font-size: 10.5px;
    color: var(--muted);
    margin-top: 1px;
}

.dex-metrics .pos {
    color: var(--green);
}

.dex-metrics .neg {
    color: var(--red);
}

.metric {
    display: flex;
    flex-direction: column;
    gap: 3px;
}

.metric .label {
    font-size: 11px;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: var(--muted);
}

.metric .value {
    font-size: 17px;
}

.metric.big .value {
    font-size: 22px;
}

.metric .value small {
    font-size: 12px;
    color: var(--muted);
    margin-left: 4px;
}

.metric .note {
    font-size: 11.5px;
    color: var(--muted);
}

.metric .value.pos {
    color: var(--green);
}

.metric .value.neg {
    color: var(--red);
}

.orphans {
    margin-top: 18px;
    padding-top: 16px;
    border-top: 1px solid var(--line);
}

.orphan-toggle {
    border: none;
    background: none;
    color: var(--text);
    cursor: pointer;
    font-size: 13px;
    display: inline-flex;
    align-items: center;
    gap: 8px;
    padding: 2px 0;
}

.orphan-toggle span {
    color: var(--muted);
}

.orphan-hint {
    color: var(--muted);
    font-size: 11.5px;
    font-weight: normal;
}

.orphan-list {
    margin-top: 12px;
    display: flex;
    flex-direction: column;
    gap: 14px;
}

.orphan-month-head {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    margin-bottom: 6px;
}

.orphan-month-head strong {
    font-size: 13px;
}

.orphan-list ul {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 4px;
}

.orphan-list li {
    display: flex;
    align-items: center;
    gap: 12px;
    font-size: 12.5px;
}

.orphan-label {
    color: var(--muted);
}

.orphan-amt {
    margin-left: auto;
}

.orphan-del {
    border: none;
    background: none;
    color: var(--muted);
    cursor: pointer;
    font-size: 15px;
    line-height: 1;
    padding: 0 4px;
    border-radius: 4px;
}

.orphan-del:hover {
    color: var(--red);
}
</style>