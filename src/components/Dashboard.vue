<script setup lang="ts">
import { ref, computed, watch, nextTick } from 'vue'
import WalletInput from './WalletInput.vue'
import LPPositions from './LPPositions.vue'
import LendingBorrowing from './LendingBorrowing.vue'
import Docs from './Docs.vue'
import ToolBox from './ToolBox.vue'
import PoolDiscovery from './PoolDiscovery.vue'
import HistoryLightView from './HistoryLightView.vue'
import { usePositionsStore } from '../stores/positionsStore'
import { useMarketStore } from '../stores/marketStore'
import { useHistoryRestore } from '../composables/useHistoryRestore'
import DefiBand from './DefiBand.vue'
import FearGreedGauge from './FearGreedGauge.vue'
import ManualHoldingsPanel from './ManualHoldingsPanel.vue'

const market = useMarketStore()
const tab = ref<'lp' | 'lending' | 'discovery' | 'toolbox' | 'docs'>('lp')
const positions = usePositionsStore()
const toolboxRef = ref<InstanceType<typeof ToolBox> | null>(null)

// Discovery now lives in its own tab. When it hands a pool to the Planner, switch
// to the Toolbox tab and trigger the planner load (the pool is also persisted via
// localStorage by PoolDiscovery, so the load survives the tab switch).
async function onDiscoveryOpenPlanner() {
  tab.value = 'toolbox'
  await nextTick()
  toolboxRef.value?.loadPendingPool?.()
}

// AUTO-FALLBACK / RESTORE. When there's no live LP data and we're not mid-refresh
// (initial load before a refresh, a failed/empty refresh, or no wallet), restore
// the FULL app read-only from history.json: the real LPPositionCard / pair
// strategies / SummaryPanel, fed by the Pi snapshot — a desktop-first restore,
// not a stripped light view. The moment a live refresh populates positions, the
// normal dashboard takes over and the restore banner disappears.
const { restore, loading: restoreLoading, error: restoreError, restored, asOf } = useHistoryRestore()

// true while we have no live data and aren't mid-live-refresh
const noLiveData = computed(() => positions.positions.length === 0 && !positions.loading)

// attempt a restore once whenever we drop into the no-data state and haven't
// already restored. restore() populates positions.positions on success, which
// flips noLiveData false → the real tabbed dashboard renders (with the banner).
let restoreTried = false
watch(
  noLiveData,
  async (noData) => {
    if (noData && !restoreTried && !restored.value) {
      restoreTried = true
      await restore()
    }
  },
  { immediate: true },
)

// show the compact light view ONLY as a last resort: restore finished and either
// failed or produced nothing (so positions are still empty and we're not loading).
const showLightFallback = computed(
  () => noLiveData.value && restoreTried && !restoreLoading.value && !restored.value,
)
// the "restored from history" banner shows whenever the dashboard is populated
// from a restore (and no live refresh has superseded it).
const showRestoreBanner = computed(() => restored.value && !positions.lastRefresh)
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

  <!-- RESTORING: no live data yet, fetching + reconstructing from history.json. -->
  <div v-if="noLiveData && restoreLoading" class="history-fallback-note subtle">
    Restoring your last-synced portfolio from history…
  </div>

  <!-- LAST RESORT: restore failed / produced nothing → the compact light view. -->
  <template v-else-if="showLightFallback">
    <div class="history-fallback-note subtle">
      <template v-if="restoreError">Couldn't reach live data or history. </template>
      Showing a read-only snapshot — enter a wallet and refresh above for live data.
    </div>
    <HistoryLightView />
  </template>

  <!-- NORMAL DASHBOARD — also the RESTORE surface: when a restore populated
       positions, the real cards/strategies/summary render here, with a banner
       marking the data as historical until a live refresh supersedes it. -->
  <template v-else>
    <div v-if="showRestoreBanner" class="restore-banner" role="status">
      <span class="restore-dot" aria-hidden="true"></span>
      <span>
        <strong>Restored from history</strong> — showing your last-synced portfolio{{ asOf ? ` (as of ${asOf} UTC)` : ''
        }}.
        Enter a wallet and refresh above for live data.
      </span>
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
        <button role="tab" :aria-selected="tab === 'discovery'" :class="{ active: tab === 'discovery' }"
          @click="tab = 'discovery'">
          Discovery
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
    <PoolDiscovery v-else-if="tab === 'discovery'" @open-planner="onDiscoveryOpenPlanner" />
    <ToolBox v-else-if="tab === 'toolbox'" ref="toolboxRef" />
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

.restore-banner {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  margin: 18px 0 8px;
  padding: 10px 14px;
  font-size: 12.5px;
  line-height: 1.45;
  color: var(--text);
  border: 1px solid color-mix(in srgb, var(--gold) 40%, var(--line));
  border-radius: 8px;
  background: color-mix(in srgb, var(--gold) 8%, var(--panel-2));
}

.restore-banner strong {
  color: var(--gold);
}

.restore-dot {
  flex: none;
  width: 8px;
  height: 8px;
  margin-top: 5px;
  border-radius: 50%;
  background: var(--gold);
}
</style>