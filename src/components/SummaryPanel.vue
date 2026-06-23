<script setup lang="ts">
import { computed } from 'vue'
import { usePositionsStore } from '../stores/positionsStore'

const positions = usePositionsStore()
const t = computed(() => positions.grandTotals)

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
        </div>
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
            </div>
        </div>
    </section>
</template>

<style scoped>
.summary-panel {
    padding: 18px 20px;
    margin-bottom: 16px;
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