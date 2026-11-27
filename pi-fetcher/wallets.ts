/**
 * wallets — load the Pi's wallet list from pi-fetcher/wallets.json.
 *
 * A LIST, not a hardcode: one Avalanche/Pharaoh wallet today, but the shape
 * scales to many wallets and chains without code changes. The app and the Pi
 * don't share the wallet — they produce the same ObserveItem keyed by
 * chain:positionId, so records merge on position identity, not wallet.
 *
 * Shape (wallets.json):
 *   [
 *     { "address": "0x…", "chains": [ { "chain": "avalanche", "protocols": ["pharaoh"] } ] }
 *   ]
 * `protocols` is optional; omit it and the fetcher defaults to pharaoh on
 * avalanche (today's single-protocol reality).
 */

import { readFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import type { ChainKey } from '../src/config/contracts'

export interface WalletChainConfig {
  chain: ChainKey
  protocols?: ('pharaoh' | 'uniswap')[]
}
export interface WalletConfig {
  address: string
  chains: WalletChainConfig[]
}

export function loadWallets(): WalletConfig[] {
  const here = dirname(fileURLToPath(import.meta.url))
  const path = resolve(here, 'wallets.json')
  if (!existsSync(path)) {
    console.error(`[wallets] ${path} not found. Copy wallets.example.json → wallets.json and set your address.`)
    return []
  }
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8'))
    if (!Array.isArray(raw)) {
      console.error('[wallets] wallets.json must be a JSON array.')
      return []
    }
    // minimal validation: each entry needs an address and ≥1 chain
    return raw.filter((w: unknown): w is WalletConfig => {
      const ok = !!w && typeof (w as WalletConfig).address === 'string' &&
        Array.isArray((w as WalletConfig).chains) && (w as WalletConfig).chains.length > 0
      if (!ok) console.warn('[wallets] skipping malformed entry:', w)
      return ok
    })
  } catch (e) {
    console.error(`[wallets] failed to parse wallets.json: ${(e as Error).message}`)
    return []
  }
}
