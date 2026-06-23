import { defineStore } from 'pinia'
import type { ChainKey } from '../config/contracts'
import { isValidAddress } from '../services/blockchainService'

const STORAGE_KEY = 'lp:wallet:v1'

interface PersistedWallet {
  address: string
  chains: ChainKey[]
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
    // now a SET of chains; default to Avalanche if nothing persisted
    chains: (persisted?.chains?.length ? persisted.chains : ['avalanche']) as ChainKey[],
  }),
  getters: {
    isValid: (s) => isValidAddress(s.address),
    hasPersisted: () => persisted != null && !!persisted.address,
    hasChains: (s) => s.chains.length > 0,
  },
  actions: {
    setWallet(address: string, chains: ChainKey[]) {
      this.address = address.trim()
      this.chains = [...chains]
      this.persist()
    },
    toggleChain(chain: ChainKey) {
      const i = this.chains.indexOf(chain)
      if (i === -1) this.chains.push(chain)
      else if (this.chains.length > 1) this.chains.splice(i, 1) // keep at least one
      // (if it's the last one, refuse to remove — at-least-one rule)
    },
    persist() {
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify({ address: this.address, chains: this.chains }))
      } catch {
        /* storage unavailable */
      }
    },
    clear() {
      this.address = ''
      localStorage.removeItem(STORAGE_KEY)
    },
  },
})