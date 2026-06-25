<script setup lang="ts">
import { computed, ref } from 'vue'
import { usePositionsStore } from '../stores/positionsStore'

const positions = usePositionsStore()
const t = computed(() => positions.grandTotals)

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
const d = computed(() => positions.defiTotals)
const fmtCoverage = (r: number | null) => (r == null ? '—' : r.toFixed(1) + '×')
const ltvBandClass = (v: number | null) =>
    v == null ? '' : v < 45 ? 'pos' : v <= 65 ? 'warn' : 'neg'

const dexLabel = (dex: string) => (dex === 'pharaoh-cl' ? 'Pharaoh CL' : dex === 'uniswap-v3' ? 'Uniswap V3' : dex)
const chainLabel = (chain: string) => (chain === 'avalanche' ? 'Avalanche' : chain === 'ethereum' ? 'Ethereum' : chain)
</script>

<template>
    <section v-if="positions.positions.length" class="summary-panel panel">
        <header>
            <strong>Portfolio summary</strong>
        </header>
        <!-- DeFi-wide band (LP + lending) — floats above the LP-only metrics -->
        <div class="defi-band num">
            <div class="db-metric">
                <span class="db-label">Gross value</span>
                <span class="db-value">{{ fmtUsd(d.grossValueUsd) }}</span>
                <span class="db-sub">LP {{ fmtPct(d.lpAllocationPct) }} · Lending {{ fmtPct(d.lendingAllocationPct)
                    }}</span>
            </div>
            <div class="db-metric">
                <span class="db-label">Total debt</span>
                <span class="db-value">{{ fmtUsd(d.totalDebtUsd) }}</span>
            </div>
            <div class="db-metric">
                <span class="db-label">Net value</span>
                <span class="db-value">{{ fmtUsd(d.netValueUsd) }}</span>
            </div>
            <div class="db-metric">
                <span class="db-label">Wt Avg LTV</span>
                <span class="db-value" :class="ltvBandClass(d.weightedLtvPct)">{{ fmtPct(d.weightedLtvPct) }}</span>
                <span v-if="d.borrowHeadroomUsd != null && d.borrowHeadroomUsd > 0" class="db-sub hint">
                    ~{{ fmtUsd(d.borrowHeadroomUsd) }} more borrowable safely
                </span>
            </div>
            <div class="db-metric">
                <span class="db-label">Coverage</span>
                <span class="db-value">{{ fmtCoverage(d.coverageRatio) }}</span>
                <span v-if="d.excludedSuppliedUsd > 0" class="db-sub hint">
                    {{ fmtUsd(d.excludedSuppliedUsd) }} excluded:
                    {{d.excludedMarkets.map((m) => `${m.label} (${m.util.toFixed(0)}% util)`).join(', ')}}
                </span>
            </div>
        </div>
        <!-- Tier 1: holistic totals -->
        <div class="tier1">
            <div class="metric">
                <span class="label">Active Positions</span>
                <span class="value num">{{ t.positionCount }}</span>
                <span v-if="t.principalCount < t.positionCount" class="note num">
                    {{ t.principalCount }} with principal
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
                <span class="label">Fees (unclaimed + claimed)</span>
                <span class="value num">{{ fmtUsd(t.totalFeesUsd) }}</span>
                <span class="note num">{{ fmtUsd(t.unclaimedUsd) }} unclaimed · {{ fmtUsd(t.claimedUsd) }}
                    claimed</span>
            </div>
            <div class="metric">
                <span class="label">In range</span>
                <span class="value num">{{ fmtPct(t.pctInRange) }}</span>
                <span class="note num">{{ fmtUsd(t.inRangeUsd) }} in · {{ fmtUsd(t.outRangeUsd) }} out</span>
            </div>
        </div><!-- /tier1 -->
        <!-- Tier 2: by dex (chain noted) -->
        <div class="tier2">
            <div v-for="g in positions.totalsByDex" :key="g.dex + g.chain" class="dex-group">
                <div class="dex-head">
                    <strong>{{ dexLabel(g.dex) }}</strong>
                    <span class="dex-chain">{{ chainLabel(g.chain) }}</span>
                    <span class="dex-count num">{{ g.positionCount }} pos</span>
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
                        <span class="label">Fees</span> {{ fmtUsd(g.totalFeesUsd) }}
                        <span class="sub">{{ fmtUsd(g.unclaimedUsd) }} uncl · {{ fmtUsd(g.claimedUsd) }} cl</span>
                    </div>
                    <div>
                        <span class="label">In range</span> {{ fmtPct(g.pctInRange) }}
                        <span class="sub">{{ fmtUsd(g.inRangeUsd) }} in · {{ fmtUsd(g.outRangeUsd) }} out</span>
                    </div>
                </div>
            </div><!---->
        </div><!-- /tier2 -->
        <!-- Tier 3: by pool (collapsible) -->
        <div class="tier3">
            <button class="tier3-toggle" @click="poolsExpanded = !poolsExpanded">
                <span>{{ poolsExpanded ? '▾' : '▸' }}</span>
                By pool ({{ positions.totalsByPool.length }})
            </button>

            <div v-if="poolsExpanded" class="pool-list">
                <div v-for="g in positions.totalsByPool" :key="g.chain + g.poolAddress" class="pool-row">
                    <div class="pool-head">
                        <strong>{{ g.token0Symbol }} / {{ g.token1Symbol }}</strong>
                        <span class="pool-dex">{{ dexLabel(g.dex) }} · {{ chainLabel(g.chain) }}</span>
                        <span class="pool-count num">{{ g.positionCount }} pos</span>
                    </div>
                    <div class="pool-addr">
                        <button class="addr-copy num" @click="copyAddr(g.poolAddress)" :title="g.poolAddress">
                            {{ truncateAddr(g.poolAddress) }}
                            <span class="copy-hint">{{ copiedAddr === g.poolAddress ? 'copied' : 'copy' }}</span>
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
                        <div><span class="label">Fees</span> {{ fmtUsd(g.totalFeesUsd) }}</div>
                        <div>
                            <span class="label">In range</span> {{ fmtPct(g.pctInRange) }}
                            <span class="sub">{{ fmtUsd(g.inRangeUsd) }} in · {{ fmtUsd(g.outRangeUsd) }} out</span>
                        </div>
                    </div>
                </div>
            </div>
        </div>
    </section>
</template>

<style scoped>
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
</style>