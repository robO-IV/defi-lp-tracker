<script setup lang="ts">
import { ref, computed, onMounted, watch } from 'vue'
import { CHAINS, type ChainKey } from '../config/contracts'
import { isValidAddress } from '../services/blockchainService'
import { useWalletStore } from '../stores/walletStore'
import { usePositionsStore } from '../stores/positionsStore'
import { useLendingStore } from '../stores/lendingStore'
import { useMarketStore } from '../stores/marketStore'
import { useManualHoldingsStore } from '../stores/manualHoldingsStore'


const manualHoldings = useManualHoldingsStore()
const wallet = useWalletStore()
const positions = usePositionsStore()
const lending = useLendingStore()
const market = useMarketStore()
const address = ref('')           // the editable input (starts empty)
const selectedChains = ref<ChainKey[]>([...wallet.chains])

function toggleChain(key: ChainKey) {
  const i = selectedChains.value.indexOf(key)
  if (i === -1) selectedChains.value.push(key)
  else if (selectedChains.value.length > 1) selectedChains.value.splice(i, 1) // keep ≥1
}
const touched = ref(false)

// The "active" saved wallet (shown as a chip below). Empty string = none saved.
const savedAddress = computed(() => wallet.address)
const hasSaved = computed(() => !!wallet.address && wallet.isValid)

const truncated = computed(() => {
  const a = wallet.address
  return a ? `${a.slice(0, 6)}…${a.slice(-4)}` : ''
})

const addressError = computed(() => {
  if (!touched.value || !address.value) return ''
  return isValidAddress(address.value.trim()) ? '' : 'Not a valid 0x address — check for typos or missing characters.'
})

const canRefresh = computed(() => isValidAddress(address.value.trim()) && selectedChains.value.length > 0 && !positions.loading,)

async function refresh() {
  touched.value = true
  if (!canRefresh.value) return
  wallet.setWallet(address.value, selectedChains.value) // persists to localStorage
  await positions.refresh()
  // Benqi lending is Avalanche-only — refresh it when Avalanche is selected
  if (selectedChains.value.includes('avalanche')) {
    await lending.refresh(address.value)
  } else {
    lending.clear()
  }
  // Option A: only move to the saved chip + clear input once a refresh actually ran.
  // (positions.refresh sets errors but still "succeeds" as a run; the wallet is saved either way.)
  market.refresh()
  await manualHoldings.refreshPrices()
  address.value = ''
  touched.value = false
}

function clearWallet() {
  wallet.clear()
  positions.$reset?.()
  positions.positions = []
  positions.errors = []
  positions.lastRefresh = null
  lending.clear()
  address.value = ''
  touched.value = false
}

// Auto-refresh on page load if a valid wallet was restored from storage.
onMounted(() => {
  if (hasSaved.value) {
    selectedChains.value = [...wallet.chains]
    positions.refresh()
    if (wallet.chains.includes('avalanche')) lending.refresh(wallet.address)
    market.refresh()
    manualHoldings.refreshPrices()
  }
})
</script>

<template>
  <div class="panel wallet">
    <div class="chain-picker">
      <label v-for="(c, key) in CHAINS" :key="key" class="chain-opt">
        <input type="checkbox" :checked="selectedChains.includes(key as any)" @change="toggleChain(key as any)" />
        {{ c.label }}
      </label>
    </div>
    <input v-model="address" class="num addr" type="text" spellcheck="false" placeholder="0x… wallet address"
      aria-label="Wallet address" @blur="touched = true" @keydown.enter="refresh" />
    <button class="primary" :disabled="!canRefresh" @click="refresh">
      {{ positions.loading ? 'Refreshing…' : 'Refresh positions' }}
    </button>
  </div>

  <p v-if="addressError" class="error">{{ addressError }}</p>

  <!-- Saved/active wallet chip -->
  <div v-if="hasSaved" class="saved-wallet">
    <span class="subtle">Active wallet</span>
    <span class="chip num">
      {{ truncated }}
      <button class="chip-x" @click="clearWallet" title="Clear wallet and positions"
        aria-label="Clear wallet">×</button>
    </span>
    <span v-if="positions.lastRefresh" class="subtle stamp num">
      refreshed {{ positions.lastRefresh.toLocaleString() }}
    </span>
  </div>
</template>

<style scoped>
.chain-picker {
  display: flex;
  gap: 14px;
  align-items: center;
  flex-wrap: wrap;
}

.chain-opt {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  cursor: pointer;
  color: var(--text);
}

.chain-opt input {
  cursor: pointer;
}

.wallet {
  display: flex;
  gap: 10px;
  padding: 14px;
  flex-wrap: wrap;
}

.addr {
  flex: 1;
  min-width: 280px;
}

.error {
  color: var(--red);
  font-size: 13px;
  margin: 8px 2px 0;
}

.saved-wallet {
  display: flex;
  align-items: center;
  gap: 12px;
  margin: 10px 2px 0;
  flex-wrap: wrap;
}

.chip {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 4px 6px 4px 12px;
  border: 1px solid var(--line);
  border-radius: 99px;
  background: var(--panel-2);
  font-size: 13px;
}

.chip-x {
  border: none;
  background: none;
  color: var(--muted);
  cursor: pointer;
  font-size: 16px;
  line-height: 1;
  padding: 0 6px;
  border-radius: 50%;
}

.chip-x:hover {
  color: var(--red);
}

.stamp {
  font-size: 12px;
}
</style>