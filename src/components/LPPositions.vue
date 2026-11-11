<script setup lang="ts">
import LPPositionCard from './LPPositionCard.vue'
import { usePositionsStore } from '../stores/positionsStore'
import { useWalletStore } from '../stores/walletStore'
import SummaryPanel from './SummaryPanel.vue'
import { ref, computed } from 'vue'  // ensure ref + computed imported
import DlmmPositionCard from './DLMMPositionCard.vue'

type SortKey = 'value' | 'fees'
const sortKey = ref<SortKey>('value')
const sortDesc = ref(true)

// which dexes are checked (empty set = show all). Built from whatever dexes are present.
const dexFilter = ref<Set<string>>(new Set())

// the distinct dexes among the STANDALONE (unpaired) positions, for checkboxes
const availableDexes = computed(() => {
  const set = new Set(positions.unpairedPositions.map((p) => p.dex))
  return [...set]
})

const dexLabel = (dex: string) =>
  dex === 'pharaoh-cl' ? 'Pharaoh CL' : dex === 'uniswap-v3' ? 'Uniswap V3' : dex

function toggleDex(dex: string) {
  const s = new Set(dexFilter.value)
  if (s.has(dex)) s.delete(dex)
  else s.add(dex)
  dexFilter.value = s
}

// the cards to render: only positions NOT consolidated into a tier-3 pair
// strategy (multi-position pairs live in the pair-strategy view), then filtered
// by dex and sorted.
const visiblePositions = computed(() => {
  let list = positions.unpairedPositions
  // dex filter — empty set means "show all"
  if (dexFilter.value.size > 0) {
    list = list.filter((p) => dexFilter.value.has(p.dex))
  }
  // sort
  const dir = sortDesc.value ? -1 : 1
  return [...list].sort((a, b) => {
    const av = sortKey.value === 'value' ? (a.currentValueUsd ?? 0) : (a.fees.totalUsd ?? 0)
    const bv = sortKey.value === 'value' ? (b.currentValueUsd ?? 0) : (b.fees.totalUsd ?? 0)
    return (av - bv) * dir
  })
})

const positions = usePositionsStore()
const wallet = useWalletStore()
const chainLabel = (chain: string) =>
  chain === 'avalanche' ? 'Avalanche' : chain === 'ethereum' ? 'Ethereum' : chain
const fmtUsd = (n: number) =>
  n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 2 })
</script>

<template>
  <SummaryPanel />
  <p v-if="positions.positions.length" class="accuracy-note">
    ⚠ Principal reflects each position's initial deposit only. For accurate P&amp;L, handle size
    changes by fully exiting and re-entering (a fresh mint) rather than adding to or partially
    removing from an existing position.
  </p>

  <!-- Loading skeleton -->
  <div v-if="positions.loading" class="panel skeleton" aria-busy="true">
    Querying subgraphs, pool contracts and price history…
  </div>

  <!-- Empty states -->
  <div v-else-if="!wallet.address" class="panel empty">
    Enter a wallet address above and refresh to load LP positions.
  </div>
  <div v-else-if="!positions.positions.length && positions.lastRefresh" class="panel empty">
    No Uniswap V3 or Pharaoh CL positions found for this wallet on {{ wallet.chains.map(chainLabel).join(', ') }}.
    <span class="subtle">Note: positions staked in Pharaoh gauges are owned by the gauge contract and aren't
      returned by an owner query yet — see the TODO in subgraphService.ts.</span>
  </div>

  <!-- Cards -->
  <template v-else>
    <div v-if="visiblePositions.length" class="sort-filter-bar">
      <div class="sf-group">
        <span class="sf-label">Sort</span>
        <button :class="{ active: sortKey === 'value' }" @click="sortKey = 'value'">Value</button>
        <button :class="{ active: sortKey === 'fees' }" @click="sortKey = 'fees'">Unclaimed fees</button>
        <button class="sf-dir" @click="sortDesc = !sortDesc" :title="sortDesc ? 'Descending' : 'Ascending'">
          {{ sortDesc ? '↓' : '↑' }}
        </button>
      </div>
      <div class="sf-group" v-if="availableDexes.length > 1">
        <span class="sf-label">Dex</span>
        <label v-for="dex in availableDexes" :key="dex" class="sf-check">
          <input type="checkbox" :checked="dexFilter.has(dex)" @change="toggleDex(dex)" />
          {{ dexLabel(dex) }}
        </label>
      </div>
    </div>

    <!-- standalone single-position pairs (multi-position pairs are in the strategy view) -->
    <p v-if="!visiblePositions.length && positions.strategiesByPair.length" class="subtle all-paired">
      All positions are grouped into pair strategies above.
    </p>

    <LPPositionCard v-for="p in visiblePositions" :key="`${p.chain}:${p.id}`" :position="p" />
    <DlmmPositionCard v-for="d in positions.dlmmPositions" :key="d.pool" :position="d" />
  </template>
</template>

<style scoped>
.sort-filter-bar {
  display: flex;
  gap: 24px;
  align-items: center;
  flex-wrap: wrap;
  margin: 4px 2px 14px;
}

.sf-group {
  display: flex;
  align-items: center;
  gap: 8px;
}

.sf-label {
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--muted);
}

.sf-group button {
  border: 1px solid var(--line);
  background: var(--panel-2);
  color: var(--muted);
  border-radius: 6px;
  padding: 4px 10px;
  font-size: 12.5px;
  cursor: pointer;
}

.sf-group button:hover {
  color: var(--text);
  border-color: var(--gold);
}

.sf-group button.active {
  color: var(--text);
  border-color: var(--gold);
  background: var(--panel);
}

.sf-dir {
  font-size: 14px;
  min-width: 30px;
}

.sf-check {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12.5px;
  cursor: pointer;
  color: var(--text);
}

.sf-check input {
  cursor: pointer;
}

.accuracy-note {
  margin: 4px 2px 16px;
  font-size: 12px;
  line-height: 1.45;
  color: var(--amber);
}

.all-paired {
  margin: 4px 2px 14px;
  font-size: 12.5px;
}

.skeleton,
.empty {
  padding: 28px 20px;
  color: var(--muted);
  font-size: 14px;
}

.empty .subtle {
  display: block;
  margin-top: 8px;
  font-size: 12.5px;
}
</style>