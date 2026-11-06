<script setup lang="ts">
import { ref, computed, onMounted } from 'vue'
import { CHAINS, type ChainKey } from '../config/contracts'
import {
  CHAIN_PROTOCOLS,
  PROTOCOL_LABELS,
  type ProtocolKey,
} from '../config/protocols'
import { isValidAddress } from '../services/blockchainService'
import { useWalletStore } from '../stores/walletStore'
import { usePositionsStore } from '../stores/positionsStore'
import { useMarketStore } from '../stores/marketStore'
import { useManualHoldingsStore } from '../stores/manualHoldingsStore'

const manualHoldings = useManualHoldingsStore()
const wallet = useWalletStore()
const positions = usePositionsStore()
const market = useMarketStore()

// editable input — starts empty; falls back to the saved wallet for refresh
const address = ref('')
const touched = ref(false)

// the effective address to refresh: typed input if present, else saved wallet
const effectiveAddress = computed(() =>
  address.value.trim() ? address.value.trim() : wallet.address,
)

const savedAddress = computed(() => wallet.address)
const hasSaved = computed(() => !!wallet.address && wallet.isValid)

const truncated = computed(() => {
  const a = wallet.address
  return a ? `${a.slice(0, 6)}…${a.slice(-4)}` : ''
})

const addressError = computed(() => {
  if (!touched.value || !address.value) return ''
  return isValidAddress(address.value.trim())
    ? ''
    : 'Not a valid 0x address — check for typos or missing characters.'
})

// ── selection (reads/writes the store directly, which persists) ──────────
function toggleChain(key: ChainKey) {
  wallet.toggleChain(key)
}
function toggleProtocol(chain: ChainKey, protocol: ProtocolKey) {
  wallet.toggleProtocol(chain, protocol)
}
const chainSelected = (key: ChainKey) => wallet.chains.includes(key)
const protocolSelected = (chain: ChainKey, p: ProtocolKey) => wallet.wants(chain, p)

// supported protocols for a chain, split into dexes + lending for display
const dexesFor = (chain: ChainKey) => CHAIN_PROTOCOLS[chain].dexes
const lendingFor = (chain: ChainKey) => CHAIN_PROTOCOLS[chain].lending

// refresh enabled: valid address + ≥1 chain + ≥1 protocol (dex OR lending) + not loading
const canRefresh = computed(
  () =>
    isValidAddress(effectiveAddress.value) &&
    wallet.hasChains &&
    wallet.hasAnyProtocol &&
    !positions.loading,
)

async function refresh() {
  touched.value = true
  if (!canRefresh.value) return
  // commit the (possibly new) address; chains + protocols are already persisted
  wallet.setAddress(effectiveAddress.value)
  // positions.refresh() now drives BOTH LP and lending, gated by selection
  await positions.refresh()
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
  address.value = ''
  touched.value = false
}

// Do NOT auto-refresh on load — blank until the user clicks (clear snapshot).
// Price hydration for manual holdings is cheap and left active.
onMounted(() => {
  if (hasSaved.value) {
    manualHoldings.refreshPrices()
  }
})
</script>

<template>
  <div class="panel wallet">
    <!-- chain picker -->
    <div class="chain-picker">
      <label v-for="(c, key) in CHAINS" :key="key" class="chain-opt">
        <input
          type="checkbox"
          :checked="chainSelected(key as ChainKey)"
          @change="toggleChain(key as ChainKey)"
        />
        {{ c.label }}
      </label>
    </div>

    <input
      v-model="address"
      class="num addr"
      type="text"
      spellcheck="false"
      :placeholder="hasSaved ? `saved: ${truncated} — type to change` : '0x… wallet address'"
      aria-label="Wallet address"
      @blur="touched = true"
      @keydown.enter="refresh"
    />
    <button class="primary" :disabled="!canRefresh" @click="refresh">
      {{ positions.loading ? 'Refreshing…' : 'Refresh positions' }}
    </button>
  </div>

  <p v-if="addressError" class="error">{{ addressError }}</p>

  <!-- protocol pickers: surface per selected chain -->
  <div v-if="wallet.hasChains" class="protocol-scope">
    <div v-for="chain in wallet.chains" :key="chain" class="scope-chain">
      <span class="scope-chain-name">{{ CHAINS[chain]?.label ?? chain }}</span>
      <div class="scope-groups">
        <div class="scope-group">
          <span class="scope-label">DEX</span>
          <label v-for="d in dexesFor(chain)" :key="d" class="scope-opt">
            <input
              type="checkbox"
              :checked="protocolSelected(chain, d)"
              @change="toggleProtocol(chain, d)"
            />
            {{ PROTOCOL_LABELS[d] }}
          </label>
        </div>
        <div v-if="lendingFor(chain).length" class="scope-group">
          <span class="scope-label">Lending</span>
          <label v-for="l in lendingFor(chain)" :key="l" class="scope-opt">
            <input
              type="checkbox"
              :checked="protocolSelected(chain, l)"
              @change="toggleProtocol(chain, l)"
            />
            {{ PROTOCOL_LABELS[l] }}
          </label>
        </div>
      </div>
    </div>
    <p v-if="!wallet.hasAnyProtocol" class="scope-hint">
      Select at least one protocol to enable refresh.
    </p>
  </div>

  <!-- saved/active wallet chip -->
  <div v-if="hasSaved" class="saved-wallet">
    <span class="subtle">Active wallet</span>
    <span class="chip num">
      {{ truncated }}
      <button
        class="chip-x"
        @click="clearWallet"
        title="Clear wallet and positions"
        aria-label="Clear wallet"
      >×</button>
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

/* protocol scope selector */
.protocol-scope {
  margin: 10px 2px 0;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.scope-chain {
  display: flex;
  align-items: baseline;
  gap: 14px;
  flex-wrap: wrap;
  padding: 8px 12px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--panel-2);
}
.scope-chain-name {
  font-size: 12px;
  font-weight: 600;
  color: var(--gold);
  min-width: 80px;
}
.scope-groups {
  display: flex;
  gap: 22px;
  flex-wrap: wrap;
}
.scope-group {
  display: inline-flex;
  align-items: center;
  gap: 10px;
}
.scope-label {
  font-size: 10px;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--muted);
}
.scope-opt {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  cursor: pointer;
  color: var(--text);
}
.scope-opt input {
  cursor: pointer;
}
.scope-hint {
  font-size: 12px;
  color: var(--amber);
  margin: 2px 2px 0;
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