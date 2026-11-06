import type { ChainKey } from './contracts'

/**
 * protocols — the capability map: which protocols each chain supports.
 *
 * Selecting a chain surfaces its supported dexes + lending protocols as
 * checkboxes (WalletInput). The refresh pipeline fetches ONLY the
 * chain:protocol pairs the user has checked — this is the resource-sparing
 * core: nothing runs unless explicitly selected.
 *
 * Selection is modeled per-chain (Option B): a protocol shared by two chains
 * (Uniswap, Aave) is two independent selections, e.g. 'avalanche:uniswap' vs
 * 'ethereum:uniswap'. The user is chain-aware; we never scrape "all chains"
 * for a protocol.
 *
 * To add a chain or protocol later: add it here and to PROTOCOL_LABELS. The UI
 * and the refresh gating both read from this map, so no other file changes.
 */

export type DexKey = 'pharaoh' | 'uniswap'
export type LendingKey = 'benqi' | 'aave'
export type ProtocolKey = DexKey | LendingKey

export interface ChainCapability {
  dexes: DexKey[]
  lending: LendingKey[]
}

export const CHAIN_PROTOCOLS: Record<ChainKey, ChainCapability> = {
  avalanche: {
    dexes: ['pharaoh', 'uniswap'],
    lending: ['benqi', 'aave'],
  },
  ethereum: {
    dexes: ['uniswap'],
    lending: ['aave'],
  },
}

export const PROTOCOL_LABELS: Record<ProtocolKey, string> = {
  pharaoh: 'Pharaoh',
  uniswap: 'Uniswap',
  benqi: 'Benqi',
  aave: 'Aave',
}

// which protocols are dexes vs lending (for grouping + gating)
export const DEX_KEYS: DexKey[] = ['pharaoh', 'uniswap']
export const LENDING_KEYS: LendingKey[] = ['benqi', 'aave']

/** A selection key: `${chain}:${protocol}`, e.g. 'avalanche:pharaoh'. */
export type SelectionKey = `${ChainKey}:${ProtocolKey}`

export const selKey = (chain: ChainKey, protocol: ProtocolKey): SelectionKey =>
  `${chain}:${protocol}` as SelectionKey

export const isDex = (p: ProtocolKey): p is DexKey => (DEX_KEYS as string[]).includes(p)
export const isLending = (p: ProtocolKey): p is LendingKey => (LENDING_KEYS as string[]).includes(p)