<script setup lang="ts">
/**
 * Lending/Borrowing scaffold (brief §3 — lower priority).
 *
 * TODO(aave): Aave V3 has subgraphs per chain on The Graph decentralized
 *   network (search "aave v3" in the explorer); alternatively call
 *   Pool.getUserAccountData(user) + UiPoolDataProvider for per-reserve detail.
 *   Aave V3 Pool — Ethereum: 0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2
 *   Aave V3 Pool — Avalanche: 0x794a61358D6845594F94dc1DB02A252b5b4814aD
 *
 * TODO(benqi): Benqi is a Compound V2 fork (qiTokens) on Avalanche.
 *   Comptroller: 0x486Af39519B4Dc9a7fCcd318217352830E8AD9b4
 *   Per-market data via qiToken.balanceOfUnderlying / borrowBalanceStored.
 *
 * Planned metrics per protocol: supplied assets + APY, borrowed assets + APR,
 * health factor / borrow limit usage, net APY.
 */
import BenqiPanel from './BenqiPanel.vue'
import { useLendingStore } from '../stores/lendingStore'
import { computed } from 'vue'
const lending = useLendingStore()
const fmtUsd = (n: number | null) =>
  n == null ? '—' : n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 2 })
const aaveLtv = computed(() => {
  const a = lending.aave
  return a && a.suppliedUsd > 0 ? (a.borrowedUsd / a.suppliedUsd) * 100 : null
})
const aaveLtvClass = computed(() => {
  const v = aaveLtv.value
  if (v == null) return ''
  return v < 45 ? 'ltv-green' : v <= 65 ? 'ltv-yellow' : 'ltv-red'
})
const aaveUtilClass = (u: number) => (u >= 90 ? 'ltv-red' : u >= 80 ? 'ltv-yellow' : 'ltv-green')
</script>

<template>
  <div class="grid">
    <BenqiPanel />
    <!-- Aave -->
    <section class="panel proto" v-if="lending.aave">
      <header class="proto-head">
        <strong>Aave V3</strong>
        <span class="subtle">Avalanche</span>
      </header>
      <div class="aave-totals num">
        <div><span class="label">Supplied</span><span class="value">{{ fmtUsd(lending.aave.suppliedUsd) }}</span></div>
        <div><span class="label">Borrowed</span><span class="value">{{ fmtUsd(lending.aave.borrowedUsd) }}</span></div>
        <div><span class="label">Net</span><span class="value">{{ fmtUsd(lending.aave.suppliedUsd -
          lending.aave.borrowedUsd) }}</span></div>
        <div><span class="label">LTV</span><span class="value" :class="aaveLtvClass">{{ aaveLtv == null ? '—' :
          aaveLtv.toFixed(2) + '%' }}</span></div>
      </div>
      <!-- per-reserve detail -->
      <div class="market-list" v-if="lending.aaveReserves.length">
        <div v-for="r in lending.aaveReserves" :key="r.asset" class="market-row num">
          <div class="market-sym">
            <strong>{{ r.symbol }}</strong>
            <span v-if="r.isCollateral" class="collat-tag">collateral</span>
            <span class="util" :class="aaveUtilClass(r.utilizationPct)">{{ r.utilizationPct.toFixed(0) }}% util</span>
          </div>
          <div v-if="r.suppliedUnderlying > 0" class="market-cell">
            <span class="label">Supplied</span>
            {{ r.suppliedUnderlying.toLocaleString('en-US', {
              maximumFractionDigits: r.suppliedUnderlying >= 100 ? 2 : 6
            }) }} {{ r.symbol }}
                        <span class="sub">{{ fmtUsd(r.suppliedUsd ?? null) }} · {{ r.supplyApyPct.toFixed(2) }}% APY</span>
          </div>
          <div v-if="r.borrowedUnderlying > 0" class="market-cell">
            <span class="label">Borrowed</span>
            {{ r.borrowedUnderlying.toLocaleString('en-US', {
              maximumFractionDigits: r.borrowedUnderlying >= 100 ? 2 : 6
            }) }} {{ r.symbol }}
                        <span class="sub">{{ fmtUsd(r.borrowedUsd ?? null) }} · {{ r.borrowAprPct.toFixed(2) }}% APR</span>
          </div>
        </div>
      </div>
    </section>
    <section class="panel proto" v-else>
      <header><strong>Aave V3</strong><span class="subtle">Avalanche</span></header>
      <p class="subtle">No Aave position found.</p>
    </section>
  </div>
</template>

<style scoped>
.market-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin-top: 14px;
}

.market-row {
  display: grid;
  grid-template-columns: 140px 1fr 1fr;
  gap: 16px;
  align-items: start;
  padding: 10px 0;
  border-top: 1px solid var(--line);
}

.market-sym {
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.market-sym strong {
  font-size: 14px;
}

.collat-tag {
  font-size: 10px;
  color: var(--gold);
  text-transform: uppercase;
  letter-spacing: 0.05em;
}

.util {
  font-size: 10.5px;
}

.market-cell {
  font-size: 13px;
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

.ltv-green {
  color: var(--green);
}

.ltv-yellow {
  color: var(--amber);
}

.ltv-red {
  color: var(--red);
}

.grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(300px, 1fr));
  gap: 12px;
}

.proto {
  padding: 16px 18px;
}

.proto header {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
}

.aave-totals {
  display: flex;
  gap: 28px;
  flex-wrap: wrap;
  margin-top: 12px;
}

.aave-totals .label {
  display: block;
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--muted);
}

.aave-totals .value {
  font-size: 17px;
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

.placeholder {
  display: grid;
  grid-template-columns: repeat(2, 1fr);
  gap: 10px;
  margin: 8px 0 0;
}

.placeholder dt {
  font-size: 11.5px;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--muted);
}

.placeholder dd {
  margin: 2px 0 0;
  color: var(--muted);
}
</style>
