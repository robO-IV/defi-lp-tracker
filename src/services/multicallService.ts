import { Contract, Interface, type InterfaceAbi } from 'ethers'
import { getProvider } from './blockchainService'
import type { ChainKey } from '../config/contracts'

/**
 * multicallService — batch many view calls into ONE RPC via Multicall3.
 *
 * Multicall3 is deployed at the SAME address on Avalanche and Ethereum
 * (and ~every EVM chain): 0xcA11bde05977b3631167028862bE2a173976CA11.
 * We use aggregate3, which supports per-call allowFailure so one reverting
 * sub-call doesn't sink the batch — each result carries {success, returnData}.
 *
 * This collapses the DLMM per-bin reads (getBin + totalSupply × N bins) from
 * 2N RPC calls into 1. Same pattern will later batch CL tick/gauge reads.
 *
 * Usage:
 *   const iface = new Interface(PAIR_ABI)
 *   const calls = bins.flatMap((b) => [
 *     { target: pool, iface, fn: 'getBin',      args: [b.binId] },
 *     { target: pool, iface, fn: 'totalSupply', args: [b.binId] },
 *   ])
 *   const results = await multicall3('avalanche', calls)
 *   // results[i] = { success, value } where value is the decoded return (or null)
 */

export const MULTICALL3_ADDRESS = '0xcA11bde05977b3631167028862bE2a173976CA11'

const MULTICALL3_ABI = [
  'function aggregate3((address target, bool allowFailure, bytes callData)[] calls) view returns ((bool success, bytes returnData)[] returnData)',
]

export interface Call {
  target: string
  iface: Interface
  fn: string
  args?: unknown[]
  /** default true: a reverting call returns {success:false} instead of throwing the batch */
  allowFailure?: boolean
}

export interface CallResult {
  success: boolean
  /** decoded result: the single return value, or an array/Result for multi-return fns; null on failure */
  value: any
}

/** Build an Interface once from an ABI (convenience for callers). */
export function iface(abi: InterfaceAbi): Interface {
  return new Interface(abi)
}

const MAX_BATCH = 500 // keep each aggregate3 payload sane; chunk beyond this

/**
 * Execute view calls in one (or a few chunked) Multicall3 round-trips.
 * Returns results positionally aligned with `calls`.
 */
export async function multicall3(chain: ChainKey, calls: Call[]): Promise<CallResult[]> {
  if (calls.length === 0) return []
  const provider = getProvider(chain)
  const mc = new Contract(MULTICALL3_ADDRESS, MULTICALL3_ABI, provider)

  const out: CallResult[] = []
  for (let i = 0; i < calls.length; i += MAX_BATCH) {
    const slice = calls.slice(i, i + MAX_BATCH)
    const encoded = slice.map((c) => ({
      target: c.target,
      allowFailure: c.allowFailure ?? true,
      callData: c.iface.encodeFunctionData(c.fn, c.args ?? []),
    }))

    // one RPC for the whole slice
    const raw = (await mc.aggregate3(encoded)) as { success: boolean; returnData: string }[]

    for (let j = 0; j < slice.length; j++) {
      const c = slice[j]
      const r = raw[j]
      if (!r?.success) {
        out.push({ success: false, value: null })
        continue
      }
      try {
        const decoded = c.iface.decodeFunctionResult(c.fn, r.returnData)
        // unwrap single-return fns to the bare value; keep multi-return as the Result
        out.push({ success: true, value: decoded.length === 1 ? decoded[0] : decoded })
      } catch {
        out.push({ success: false, value: null })
      }
    }
  }
  return out
}