<script setup lang="ts">
import LPPositionCard from './LPPositionCard.vue'
import { usePositionsStore } from '../stores/positionsStore'
import { useWalletStore } from '../stores/walletStore'
import SummaryPanel from './SummaryPanel.vue'

const positions = usePositionsStore()
const wallet = useWalletStore()
const chainLabel = (chain: string) =>
  chain === 'avalanche' ? 'Avalanche' : chain === 'ethereum' ? 'Ethereum' : chain
const fmtUsd = (n: number) =>
  n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 2 })
</script>

<template>
  <!-- Summary strip -->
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
    <LPPositionCard v-for="p in positions.positions" :key="p.dex + p.id" :position="p" />
  </template>
</template>

<style scoped>
.accuracy-note {
  margin: 4px 2px 16px;
  font-size: 12px;
  line-height: 1.45;
  color: var(--amber);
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
