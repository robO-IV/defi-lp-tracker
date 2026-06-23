<script setup lang="ts">
import { computed } from 'vue'
import { usePositionsStore } from '../stores/positionsStore'

const positions = usePositionsStore()
const t = computed(() => positions.grandTotals)

const fmtUsd = (n: number | null) =>
    n == null ? '—' : n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 2 })
const fmtPct = (n: number | null) =>
    n == null ? '—' : (n >= 0 ? '+' : '') + n.toFixed(2) + '%'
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