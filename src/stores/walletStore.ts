import { defineStore } from 'pinia'
import type { ChainKey } from '../config/contracts'
import { isValidAddress } from '../services/blockchainService'

const STORAGE_KEY = 'lp:wallet:v1'

interface PersistedWallet {
  address: string
  chains: ChainKey[] // array now, for future multichain; UI is still single-select in step 1
}

function loadPersisted(): PersistedWallet | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    return raw ? (JSON.parse(raw) as PersistedWallet) : null
  } catch {
    return null
  }
}

const persisted = loadPersisted()

export const useWalletStore = defineStore('wallet', {
  state: () => ({
    address: persisted?.address ?? '',
    // keep a single `chain` for now (UI is single-select); seed from persisted array
    chain: (persisted?.chains?.[0] ?? 'avalanche') as ChainKey,
  }),
  getters: {
    isValid: (s) => isValidAddress(s.address),
    // true if we loaded a usable wallet from storage on startup
    hasPersisted: () => persisted != null && !!persisted.address,
  },
  actions: {
    setWallet(address: string, chain: ChainKey) {
      this.address = address.trim()
      this.chain = chain
      this.persist()
    },
    persist() {
      try {
        const data: PersistedWallet = { address: this.address, chains: [this.chain] }
        localStorage.setItem(STORAGE_KEY, JSON.stringify(data))
      } catch {
        /* storage unavailable — in-memory state still works for this session */
      }
    },
    clear() {
      this.address = ''
      localStorage.removeItem(STORAGE_KEY)
    },
  },
})