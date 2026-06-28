<script setup lang="ts">
import { computed } from 'vue'
import { useLendingStore } from '../stores/lendingStore'

const lending = useLendingStore()
const benqiSuppliedUsd = computed(() => lending.benqi.reduce((sum, m) => sum + (m.suppliedUsd ?? 0), 0))
const benqiBorrowedUsd = computed(() => lending.benqi.reduce((sum, m) => sum + (m.borrowedUsd ?? 0), 0))
const benqiNetUsd = computed(() => benqiSuppliedUsd.value - benqiBorrowedUsd.value)
const fmtUsd = (n: number | null) =>
    n == null ? '—' : n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 2 })
const fmtPct = (n: number | null) => (n == null ? '—' : n.toFixed(2) + '%')
// ≥100 → 2 decimals (precision is just noise at that size); smaller → up to 6
const fmtAmt = (n: number) =>
    n.toLocaleString('en-US', { maximumFractionDigits: Math.abs(n) >= 100 ? 2 : 6 })

// Protocol LTV = total borrowed ÷ total supplied (collateral). Your custom metric.
const ltvPct = computed(() => {
  const supplied = benqiSuppliedUsd.value
  return supplied > 0 ? (benqiBorrowedUsd.value / supplied) * 100 : null
})

// Green <45, yellow 45–65, red >65
const ltvClass = computed(() => {
    const v = ltvPct.value
    if (v == null) return ''
    if (v < 45) return 'ltv-green'
    if (v <= 65) return 'ltv-yellow'
    return 'ltv-red'
})

// utilization flag: green <80, yellow 80–89, red >90
const utilClass = (u: number) => (u >= 90 ? 'ltv-red' : u >= 80 ? 'ltv-yellow' : 'ltv-green')

</script>

<template>
    <section class="panel benqi">
        <header class="benqi-head">
            <div>
                <strong>Benqi</strong>
                <span class="subtle">Avalanche · Core Markets</span>
            </div>
            <span v-if="lending.lastRefresh" class="subtle num">refreshed {{ lending.lastRefresh.toLocaleTimeString()
                }}</span>
        </header>

        <div v-if="!lending.hasPositions" class="subtle empty">
            No Benqi positions found{{ lending.lastRefresh ? '' : ' — refresh with Avalanche selected' }}.
        </div>

        <template v-else>
            <!-- Protocol totals -->
            <div class="benqi-totals num">
                <div>
                    <span class="label">Supplied</span>
                    <span class="value">{{ fmtUsd(benqiSuppliedUsd) }}</span>
                </div>
                <div>
                    <span class="label">Borrowed</span>
                    <span class="value">{{ fmtUsd(benqiBorrowedUsd) }}</span>
                </div>
                <div>
                    <span class="label">Net</span>
                    <span class="value">{{ fmtUsd(benqiNetUsd) }}</span>
                </div>
                <div>
                    <span class="label">LTV</span>
                    <span class="value" :class="ltvClass">{{ fmtPct(ltvPct) }}</span>
                </div>
            </div>
            <p class="subtle ltv-note">LTV = borrowed ÷ supplied. Your own conservative metric — not Benqi's exact
                liquidation threshold (which is per-asset collateral-factor weighted).</p>

            <!-- Per-market rows -->
            <div class="market-list">
                <div v-for="m in lending.benqi" :key="m.qiToken" class="market-row num">
                    <div class="market-sym">
                        <strong>{{ m.symbol }}</strong>
                        <span class="util" :class="utilClass(m.utilizationPct)">{{ fmtPct(m.utilizationPct) }}
                            util</span>
                    </div>
                    <div class="market-cell">
                        <span class="label">Supplied</span>
                        {{ fmtAmt(m.suppliedUnderlying) }} {{ m.symbol }}
                        <span class="sub">{{ fmtUsd(m.suppliedUsd) }} · {{ fmtPct(m.supplyApyPct) }} APY</span>
                    </div>
                    <div v-if="m.borrowedUnderlying > 0" class="market-cell">
                        <span class="label">Borrowed</span>
                        {{ fmtAmt(m.borrowedUnderlying) }} {{ m.symbol }}
                        <span class="sub">{{ fmtUsd(m.borrowedUsd) }} · {{ fmtPct(m.borrowAprPct) }} APR</span>
                    </div>
                </div>
            </div>
        </template>
    </section>
</template>

<style scoped>
.benqi {
    padding: 18px 20px;
}

.benqi-head {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    margin-bottom: 16px;
}

.benqi-head strong {
    font-size: 15px;
    margin-right: 8px;
}

.util {
    display: block;
    font-size: 10.5px;
    margin-top: 2px;
}

.empty {
    padding: 12px 0;
}

.benqi-totals {
    display: flex;
    gap: 32px;
    flex-wrap: wrap;
    padding-bottom: 12px;
    border-bottom: 1px solid var(--line);
}

.benqi-totals .label {
    display: block;
    font-size: 11px;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: var(--muted);
}

.benqi-totals .value {
    font-size: 18px;
}

.ltv-green {
    color: var(--green);
}

.ltv-yellow {
    color: var(--amber);
}

.ltv-red {
    color: var(--red);
}

.ltv-note {
    font-size: 11px;
    margin: 8px 0 0;
}

.market-list {
    display: flex;
    flex-direction: column;
    gap: 2px;
    margin-top: 14px;
}

.market-row {
    display: grid;
    grid-template-columns: 80px 1fr 1fr;
    gap: 16px;
    align-items: start;
    padding: 10px 0;
    border-top: 1px solid var(--line);
}

.market-sym strong {
    font-size: 14px;
}

.market-cell {
    font-size: 13px;
}

.market-cell.muted {
    color: var(--muted);
}

.market-cell .label {
    display: block;
    font-size: 10.5px;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--muted);
}

.market-cell .sub {
    display: block;
    font-size: 11.5px;
    color: var(--muted);
    margin-top: 1px;
}
</style>