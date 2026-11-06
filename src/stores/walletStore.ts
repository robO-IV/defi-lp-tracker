import { defineStore } from 'pinia'
import type { ChainKey } from '../config/contracts'
import {
  CHAIN_PROTOCOLS,
  selKey,
  type ProtocolKey,
  type SelectionKey,
} from '../config/protocols'
import { isValidAddress } from '../services/blockchainService'

const STORAGE_KEY = 'lp:wallet:v2' // v2: adds per-chain protocol selection

interface PersistedWallet {
  address: string
  chains: ChainKey[]
  // selected protocols as `${chain}:${protocol}` keys (Option B — per chain)
  protocols: SelectionKey[]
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
    // NO assumed defaults — user must choose a chain, then a protocol.
    chains: (persisted?.chains ?? []) as ChainKey[],
    protocols: (persisted?.protocols ?? []) as SelectionKey[],
  }),
  getters: {
    isValid: (s) => isValidAddress(s.address),
    hasPersisted: () => persisted != null && !!persisted.address,
    hasChains: (s) => s.chains.length > 0,
    hasAnyProtocol: (s) => s.protocols.length > 0,

    // is a chain selected?
    wantsChain: (s) => (chain: ChainKey) => s.chains.includes(chain),

    // is this exact chain:protocol pair selected AND its chain still selected?
    wants: (s) => (chain: ChainKey, protocol: ProtocolKey) =>
      s.chains.includes(chain) && s.protocols.includes(selKey(chain, protocol)),

    // selected protocols for one chain (for UI + per-chain gating)
    protocolsForChain: (s) => (chain: ChainKey) =>
      s.protocols.filter((k) => k.startsWith(`${chain}:`)),
  },
  actions: {
    setAddress(address: string) {
      this.address = address.trim()
      this.persist()
    },

    toggleChain(chain: ChainKey) {
      const i = this.chains.indexOf(chain)
      if (i === -1) {
        this.chains.push(chain)
      } else {
        this.chains.splice(i, 1)
        // prune any protocol selections that belonged to the removed chain,
        // so we never carry an orphaned 'ethereum:aave' after unchecking it
        this.protocols = this.protocols.filter((k) => !k.startsWith(`${chain}:`))
      }
      this.persist()
    },

    toggleProtocol(chain: ChainKey, protocol: ProtocolKey) {
      // guard: only allow selecting a protocol the chain actually supports
      const cap = CHAIN_PROTOCOLS[chain]
      const supported =
        (cap.dexes as string[]).includes(protocol) ||
        (cap.lending as string[]).includes(protocol)
      if (!supported) return

      const key = selKey(chain, protocol)
      const i = this.protocols.indexOf(key)
      if (i === -1) this.protocols.push(key)
      else this.protocols.splice(i, 1)
      this.persist()
    },

    setWallet(address: string, chains: ChainKey[], protocols: SelectionKey[]) {
      this.address = address.trim()
      this.chains = [...chains]
      this.protocols = [...protocols]
      this.persist()
    },

    persist() {
      try {
        localStorage.setItem(
          STORAGE_KEY,
          JSON.stringify({
            address: this.address,
            chains: this.chains,
            protocols: this.protocols,
          }),
        )
      } catch {
        /* storage unavailable */
      }
    },

    clear() {
      this.address = ''
      this.chains = []
      this.protocols = []
      try {
        localStorage.removeItem(STORAGE_KEY)
      } catch {
        /* storage unavailable */
      }
    },
  },
})