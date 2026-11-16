import { Contract, Interface, JsonRpcProvider, isAddress } from 'ethers'
import { multicall3, type Call } from './multicallService'
import { CHAINS, CONTRACTS, type ChainKey } from '../config/contracts'

/**
 * blockchainService — ethers v6 direct contract calls.
 *
 * Used for:
 *  1. Live pool state (slot0 tick, feeGrowthGlobal, tick fee-growth-outside)
 *     needed for the uncollected-fee calculation. Subgraphs lag the chain by
 *     a few blocks/minutes; for fee math we read live.
 *  2. Fallback position enumeration if a subgraph is down (documented in
 *     config/contracts.ts §3).
 */

const providers = new Map<ChainKey, JsonRpcProvider>()
export function getProvider(chain: ChainKey): JsonRpcProvider {
  let p = providers.get(chain)
  if (!p) {
    p = new JsonRpcProvider(CHAINS[chain].rpc, CHAINS[chain].id, { staticNetwork: true })
    providers.set(chain, p)
  }
  return p
}

export function isValidAddress(addr: string): boolean {
  return isAddress(addr)
}

// ── Minimal ABIs ─────────────────────────────────────────────────────────────
const POOL_ABI = [
  'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)',
  'function feeGrowthGlobal0X128() view returns (uint256)',
  'function feeGrowthGlobal1X128() view returns (uint256)',
  // ticks(): we only need feeGrowthOutside{0,1}X128 (slots 2 & 3 in both Uniswap and Ramses layouts)
  'function ticks(int24 tick) view returns (uint128 liquidityGross, int128 liquidityNet, uint256 feeGrowthOutside0X128, uint256 feeGrowthOutside1X128, int56 tickCumulativeOutside, uint160 secondsPerLiquidityOutsideX128, uint32 secondsOutside, bool initialized)',
]

// NOTE(pharaoh): Ramses V3 pools add boosted-liquidity fields to slot0 in some
// versions. If decoding fails on a Pharaoh pool, fetch the verified ABI from
// Snowtrace and add a PHARAOH_POOL_ABI variant. TODO(verify on first run).

const NFP_ABI = [
  'function balanceOf(address owner) view returns (uint256)',
  'function tokenOfOwnerByIndex(address owner, uint256 index) view returns (uint256)',
  'function factory() view returns (address)',
  // Uniswap layout. TODO(pharaoh): Ramses V3 positions() may return tickSpacing
  // instead of fee — verify tuple against the verified NFP on Snowtrace.
  'function positions(uint256 tokenId) view returns (uint96 nonce, address operator, address token0, address token1, uint24 fee, int24 tickLower, int24 tickUpper, uint128 liquidity, uint256 feeGrowthInside0LastX128, uint256 feeGrowthInside1LastX128, uint128 tokensOwed0, uint128 tokensOwed1)',
]

// ── Live pool reads (needed for fee math) ───────────────────────────────────
export interface LivePoolState {
  tick: number
  sqrtPriceX96: bigint
  feeGrowthGlobal0X128: bigint
  feeGrowthGlobal1X128: bigint
}

export async function getLivePoolState(chain: ChainKey, poolAddress: string): Promise<LivePoolState> {
  const pool = new Contract(poolAddress, POOL_ABI, getProvider(chain))
  const [slot0, g0, g1] = await Promise.all([
    pool.slot0(),
    pool.feeGrowthGlobal0X128(),
    pool.feeGrowthGlobal1X128(),
  ])
  return {
    tick: Number(slot0.tick),
    sqrtPriceX96: BigInt(slot0.sqrtPriceX96),
    feeGrowthGlobal0X128: BigInt(g0),
    feeGrowthGlobal1X128: BigInt(g1),
  }
}

export interface TickFeeGrowth {
  feeGrowthOutside0X128: bigint
  feeGrowthOutside1X128: bigint
}

export async function getTickFeeGrowth(chain: ChainKey, poolAddress: string, tick: number): Promise<TickFeeGrowth> {
  const pool = new Contract(poolAddress, POOL_ABI, getProvider(chain))
  const t = await pool.ticks(tick)
  return {
    feeGrowthOutside0X128: BigInt(t.feeGrowthOutside0X128),
    feeGrowthOutside1X128: BigInt(t.feeGrowthOutside1X128),
  }
}

/** One tick request in a batch. */
export interface TickRequest {
  chain: ChainKey
  poolAddress: string
  tick: number
}

/* NOTE: Multicall3 is per - chain, so we group requests by chain and fire one
  * batch per chain.For an Avalanche - only refresh that's a single call.
    */
export async function getTickFeeGrowthBatch(
  requests: TickRequest[],
): Promise<Map<string, TickFeeGrowth>> {
  const out = new Map<string, TickFeeGrowth>()
  if (requests.length === 0) return out

  const poolIface = new Interface(POOL_ABI)
  const keyOf = (pool: string, tick: number) => `${pool.toLowerCase()}:${tick}`

  // group by chain (Multicall3 is a per-chain contract)
  const byChain = new Map<ChainKey, TickRequest[]>()
  for (const r of requests) {
    if (!byChain.has(r.chain)) byChain.set(r.chain, [])
    byChain.get(r.chain)!.push(r)
  }

  for (const [chain, reqs] of byChain) {
    const calls: Call[] = reqs.map((r) => ({
      target: r.poolAddress,
      iface: poolIface,
      fn: 'ticks',
      args: [r.tick],
    }))
    const results = await multicall3(chain, calls)
    for (let i = 0; i < reqs.length; i++) {
      const res = results[i]
      if (!res.success) continue // failed tick read → absent (caller handles null)
      // ticks() returns a tuple; feeGrowthOutside0/1 are indices 2 & 3
      const t = res.value as any
      out.set(keyOf(reqs[i].poolAddress, reqs[i].tick), {
        feeGrowthOutside0X128: BigInt(t[2]),
        feeGrowthOutside1X128: BigInt(t[3]),
      })
    }
  }
  return out
}

/** Key helper so the refresh loop can look up a batched result. */
export function tickKey(poolAddress: string, tick: number): string {
  return `${poolAddress.toLowerCase()}:${tick}`
}


// ── Fallback: enumerate positions directly from the NFP manager ─────────────
export async function enumeratePositionIds(chain: ChainKey, nfpAddress: string, owner: string): Promise<bigint[]> {
  const nfp = new Contract(nfpAddress, NFP_ABI, getProvider(chain))
  const n: bigint = await nfp.balanceOf(owner)
  const ids: bigint[] = []
  for (let i = 0n; i < n; i++) {
    ids.push(await nfp.tokenOfOwnerByIndex(owner, i))
  }
  return ids
}

/** Resolve Pharaoh's CL factory at runtime (address not pinned in config yet). */
export async function getPharaohCLFactory(): Promise<string> {
  const nfp = new Contract(CONTRACTS.avalanche.pharaohCLPositionManager, NFP_ABI, getProvider('avalanche'))
  return await nfp.factory()
}
