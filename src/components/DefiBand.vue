<script setup lang="ts">
import { computed } from 'vue'
import { usePositionsStore } from '../stores/positionsStore'

const positions = usePositionsStore()
const d = computed(() => positions.defiTotals)

const fmtUsd = (n: number | null) =>
    n == null ? '—' : n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 2 })
const fmtPct = (n: number | null) => (n == null ? '—' : (n >= 0 ? '+' : '') + n.toFixed(2) + '%')
const fmtCoverage = (r: number | null) => (r == null ? '—' : r.toFixed(1) + '×')
const ltvBandClass = (v: number | null) =>
    v == null ? '' : v < 45 ? 'pos' : v <= 65 ? 'warn' : 'neg'
</script>

<template>
    <section v-if="positions.positions.length || d.lendingSuppliedUsd > 0" class="panel defi-summary">
        <header>
            <strong>Portfolio summary</strong>
        </header>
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
                <span class="db-label">Avg LTV</span>
                <span class="db-value" :class="ltvBandClass(d.weightedLtvPct)">{{ fmtPct(d.weightedLtvPct) }}</span>
                <span v-if="d.borrowHeadroomUsd != null && d.borrowHeadroomUsd > 0" class="db-sub hint">
                    ~{{ fmtUsd(d.borrowHeadroomUsd) }} more borrowable to 45% LTV 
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
    </section>
</template>

<style scoped>
.defi-summary {
    padding: 16px 20px;
    margin-bottom: 16px;
}

.defi-band {
    display: flex;
    gap: 36px;
    flex-wrap: wrap;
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
</style>