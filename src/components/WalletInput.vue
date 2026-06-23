<script setup lang="ts">
import { ref, computed, onMounted, watch } from 'vue'
import { CHAINS, type ChainKey } from '../config/contracts'
import { isValidAddress } from '../services/blockchainService'
import { useWalletStore } from '../stores/walletStore'
import { usePositionsStore } from '../stores/positionsStore'

const wallet = useWalletStore()
const positions = usePositionsStore()

const address = ref('')           // the editable input (starts empty)
const chain = ref<ChainKey>(wallet.chain)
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

const canRefresh = computed(() => isValidAddress(address.value.trim()) && !positions.loading)

async function refresh() {
  touched.value = true
  if (!canRefresh.value) return
  wallet.setWallet(address.value, chain.value) // persists to localStorage
  await positions.refresh()
  // Option A: only move to the saved chip + clear input once a refresh actually ran.
  // (positions.refresh sets errors but still "succeeds" as a run; the wallet is saved either way.)
  address.value = ''
  touched.value = false
}

function clearWallet() {
  wallet.clear()          // wipes saved address + localStorage
  positions.$reset?.()    // clear loaded positions if the store supports it
  positions.positions = []
  positions.errors = []
  positions.lastRefresh = null
  address.value = ''
  touched.value = false
}

// Auto-refresh on page load if a valid wallet was restored from storage.
onMounted(() => {
  if (hasSaved.value) {
    chain.value = wallet.chain
    positions.refresh()
  }
})
</script>

<template>
  <div class="panel wallet">
    <select v-model="chain" aria-label="Blockchain">
      <option v-for="(c, key) in CHAINS" :key="key" :value="key">{{ c.label }}</option>
    </select>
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