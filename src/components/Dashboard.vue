<script setup lang="ts">
import { ref } from 'vue'
import WalletInput from './WalletInput.vue'
import LPPositions from './LPPositions.vue'
import LendingBorrowing from './LendingBorrowing.vue'
import { usePositionsStore } from '../stores/positionsStore'
import { useMarketStore } from '../stores/marketStore'

const market = useMarketStore()
const tab = ref<'lp' | 'lending'>('lp')
const positions = usePositionsStore()
</script>

<template>
  <WalletInput />

  <!-- Error surface: partial failures listed without hiding successful data -->
  <div v-if="positions.errors.length" class="panel errors" role="alert">
    <strong>Some data couldn't load</strong>
    <ul>
      <li v-for="(e, i) in positions.errors" :key="i">{{ e }}</li>
    </ul>
  </div>

  <div class="tab-row">
    <nav class="tabs" role="tablist">
      <button role="tab" :aria-selected="tab === 'lp'" :class="{ active: tab === 'lp' }" @click="tab = 'lp'">
        LP positions
      </button>
      <button role="tab" :aria-selected="tab === 'lending'" :class="{ active: tab === 'lending' }"
        @click="tab = 'lending'">
        Lending &amp; borrowing
      </button>
    </nav>

    <div class="market-indicators num" v-if="market.btcPriceUsd != null || market.fearGreed != null">
      <span v-if="market.btcPriceUsd != null" class="mi">
        <span class="mi-label">BTC</span>
        {{ market.btcPriceUsd.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 })
        }}
      </span>
      <span v-if="market.fearGreed != null" class="mi">
        <span class="mi-label">F&amp;G</span>
        {{ market.fearGreed.value }} <span class="mi-sub">{{ market.fearGreed.label }}</span>
      </span>
    </div>
  </div>

  <LPPositions v-if="tab === 'lp'" />
  <LendingBorrowing v-else />
</template>

<style scoped>
.tab-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
}

.market-indicators {
  display: flex;
  gap: 18px;
  align-items: center;
}

.mi {
  font-size: 13px;
  color: var(--text);
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.mi-label {
  font-size: 10.5px;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--muted);
}

.mi-sub {
  color: var(--muted);
  font-size: 11.5px;
}

.errors {
  margin-top: 16px;
  padding: 12px 16px;
  border-color: color-mix(in srgb, var(--red) 45%, var(--line));
  font-size: 13px;
}

.errors ul {
  margin: 6px 0 0;
  padding-left: 18px;
  color: var(--muted);
}

.tabs {
  display: flex;
  gap: 8px;
  margin: 22px 0 16px;
}

.tabs button {
  border: none;
  background: none;
  color: var(--muted);
  padding: 6px 2px;
  border-bottom: 2px solid transparent;
  border-radius: 0;
}

.tabs button.active {
  color: var(--text);
  border-bottom-color: var(--gold);
}
</style>
