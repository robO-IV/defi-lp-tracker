<script setup lang="ts">
import { ref, computed } from 'vue'
import WalletInput from './WalletInput.vue'
import LPPositions from './LPPositions.vue'
import LendingBorrowing from './LendingBorrowing.vue'
import Docs from './Docs.vue'
import ToolBox from './ToolBox.vue'
import HistoryLightView from './HistoryLightView.vue'
import { usePositionsStore } from '../stores/positionsStore'
import { useMarketStore } from '../stores/marketStore'
import DefiBand from './DefiBand.vue'
import FearGreedGauge from './FearGreedGauge.vue'
import ManualHoldingsPanel from './ManualHoldingsPanel.vue'

const market = useMarketStore()
const tab = ref<'lp' | 'lending' | 'toolbox' | 'docs'>('lp')
const positions = usePositionsStore()

// AUTO-FALLBACK: when there's no live LP data and we're not mid-refresh — initial
// load before a refresh, a failed/empty refresh, or no wallet — render the
// read-only history snapshot (from history.json) instead of an empty dashboard.
// Once live positions load, the normal dashboard takes over.
const showHistoryFallback = computed(
  () => positions.positions.length === 0 && !positions.loading,
)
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
  <div class="market-strip" v-if="market.btcPriceUsd != null || market.fearGreed != null">
    <span v-if="market.btcPriceUsd != null" class="mi">
      <svg class="btc-icon" viewBox="0 0 24 24" width="28" height="28">
        <circle cx="12" cy="12" r="12" fill="#f7931a" />
        <path
          d="M15.5 10.5c.2-1.4-.86-2.16-2.32-2.66l.47-1.9-1.15-.29-.46 1.85c-.3-.08-.62-.15-.93-.22l.46-1.86-1.15-.29-.47 1.9c-.25-.06-.5-.11-.73-.18l-1.59-.4-.31 1.23s.86.2.84.21c.47.12.55.43.54.67l-.54 2.16c.03.01.07.02.12.04l-.12-.03-.75 3.02c-.06.14-.2.35-.53.27.01.02-.84-.21-.84-.21l-.57 1.32 1.5.37c.28.07.55.14.82.21l-.48 1.92 1.15.29.47-1.9c.31.09.62.16.92.24l-.47 1.89 1.15.29.48-1.92c1.96.37 3.44.22 4.06-1.56.5-1.43-.02-2.26-1.06-2.8.76-.17 1.33-.67 1.48-1.7zm-2.65 3.7c-.36 1.43-2.77.66-3.55.46l.63-2.54c.78.2 3.29.58 2.92 2.08zm.36-3.72c-.32 1.3-2.33.64-2.98.48l.57-2.3c.65.16 2.75.46 2.41 1.82z"
          fill="#fff" />
      </svg>
      {{ market.btcPriceUsd.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 }) }}
    </span>
    <FearGreedGauge v-if="market.fearGreed != null" :value="market.fearGreed.value" :label="market.fearGreed.label" />
  </div>

  <div class="summary-row">
    <DefiBand />
    <ManualHoldingsPanel />
  </div>

  <!-- AUTO-FALLBACK: no live data → show the last-synced history snapshot (light,
       read-only) instead of an empty dashboard. Refresh/enter a wallet to go live. -->
  <template v-if="showHistoryFallback">
    <div class="history-fallback-note subtle">
      Showing your last-synced snapshot — enter a wallet and refresh above for live data.
    </div>
    <HistoryLightView />
  </template>

  <template v-else>
    <div class="tab-row">
      <nav class="tabs" role="tablist">
        <button role="tab" :aria-selected="tab === 'lp'" :class="{ active: tab === 'lp' }" @click="tab = 'lp'">
          LP positions
        </button>
        <button role="tab" :aria-selected="tab === 'lending'" :class="{ active: tab === 'lending' }"
          @click="tab = 'lending'">
          Lending &amp; borrowing
        </button>
        <button role="tab" :aria-selected="tab === 'toolbox'" :class="{ active: tab === 'toolbox' }"
          @click="tab = 'toolbox'">
          Toolbox
        </button>
        <button role="tab" :aria-selected="tab === 'docs'" :class="{ active: tab === 'docs' }" @click="tab = 'docs'">
          Docs
        </button>
      </nav>
    </div>

    <!-- LP tab: live positions. History is now AMBIENT — in-context inside each
         position/pair card (sparklines, collapse) — so no separate History view. -->
    <LPPositions v-if="tab === 'lp'" />
    <LendingBorrowing v-else-if="tab === 'lending'" />
    <ToolBox v-else-if="tab === 'toolbox'" />
    <Docs v-else-if="tab === 'docs'" />
  </template>
</template>

<style scoped>
.summary-row {
  display: flex;
  gap: 16px;
  align-items: flex-start;
}

.summary-row> :first-child {
  flex: 1;
  min-width: 0;
}

.market-strip {
  display: flex;
  justify-content: flex-end;
  align-items: center;
  gap: 18px;
  margin-bottom: 12px;
}

.btc-icon {
  vertical-align: middle;
  margin-right: 2px;
}

.mi {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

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

.history-fallback-note {
  margin: 22px 0 14px;
  font-size: 12.5px;
  color: var(--muted);
}
</style>