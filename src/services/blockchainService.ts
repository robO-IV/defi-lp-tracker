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

/**
 * Batched tick fee-growth reads. Multicall3 is per-chain, so we group requests
 * by chain and fire one batch per chain. (2×N calls → 1 per chain.)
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

/** One pool to read live state for, in a batch. */
export interface PoolStateRequest {
  chain: ChainKey
  poolAddress: string
}
export async function getLivePoolStateBatch(
  requests: PoolStateRequest[],
): Promise<Map<string, LivePoolState>> {
  const out = new Map<string, LivePoolState>()
  if (requests.length === 0) return out

  const poolIface = new Interface(POOL_ABI)

  // group by chain (Multicall3 is per-chain)
  const byChain = new Map<ChainKey, PoolStateRequest[]>()
  for (const r of requests) {
    if (!byChain.has(r.chain)) byChain.set(r.chain, [])
    byChain.get(r.chain)!.push(r)
  }

  for (const [chain, pools] of byChain) {
    // 3 calls per pool, in a fixed order: slot0, g0, g1
    const calls: Call[] = []
    for (const p of pools) {
      calls.push({ target: p.poolAddress, iface: poolIface, fn: 'slot0' })
      calls.push({ target: p.poolAddress, iface: poolIface, fn: 'feeGrowthGlobal0X128' })
      calls.push({ target: p.poolAddress, iface: poolIface, fn: 'feeGrowthGlobal1X128' })
    }
    const results = await multicall3(chain, calls)

    for (let i = 0; i < pools.length; i++) {
      const slot0Res = results[i * 3]
      const g0Res = results[i * 3 + 1]
      const g1Res = results[i * 3 + 2]
      if (!slot0Res.success || !g0Res.success || !g1Res.success) continue // incomplete → skip (fallback)
      const slot0 = slot0Res.value as any // tuple: sqrtPriceX96[0], tick[1], ...
      out.set(`${chain}:${pools[i].poolAddress}`, {
        tick: Number(slot0[1]),
        sqrtPriceX96: BigInt(slot0[0]),
        feeGrowthGlobal0X128: BigInt(g0Res.value),
        feeGrowthGlobal1X128: BigInt(g1Res.value),
      })
    }
  }
  return out
}

// ── Pool metadata (for the Entry Planner) ───────────────────────────────────
// Read tokens, tick spacing, fee, and current price from a pool address alone,
// so a user can add any V3-style pool by address without entering token data.

const POOL_META_ABI = [
  'function token0() view returns (address)',
  'function token1() view returns (address)',
  'function tickSpacing() view returns (int24)',
  'function fee() view returns (uint24)',
  'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)',
]

const ERC20_META_MINI = [
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
]

export interface PoolMeta {
  pool: string
  token0: string
  token1: string
  symbol0: string
  symbol1: string
  decimals0: number
  decimals1: number
  tickSpacing: number
  feeTier: number      // hundredths of a bip (3000 = 0.30%)
  currentTick: number
  sqrtPriceX96: bigint
}

/**
 * Read a pool's metadata (tokens, tick spacing, fee, current price) + each
 * token's symbol/decimals. Two multicalls: one for the pool, one for the two
 * tokens' metadata. Throws if the pool address isn't a readable V3-style pool.
 */
export async function getPoolMeta(chain: ChainKey, poolAddress: string): Promise<PoolMeta> {
  const poolIface = new Interface(POOL_META_ABI)
  const poolCalls: Call[] = [
    { target: poolAddress, iface: poolIface, fn: 'token0' },
    { target: poolAddress, iface: poolIface, fn: 'token1' },
    { target: poolAddress, iface: poolIface, fn: 'tickSpacing' },
    { target: poolAddress, iface: poolIface, fn: 'fee' },
    { target: poolAddress, iface: poolIface, fn: 'slot0' },
  ]
  const pr = await multicall3(chain, poolCalls)
  if (!pr[0].success || !pr[1].success || !pr[4].success) {
    throw new Error('Not a readable V3-style pool at that address (token0/token1/slot0 failed).')
  }
  const token0 = String(pr[0].value)
  const token1 = String(pr[1].value)
  const tickSpacing = pr[2].success ? Number(pr[2].value) : 0
  const feeTier = pr[3].success ? Number(pr[3].value) : 0
  const slot0 = pr[4].value as any

  // token symbols + decimals (one more multicall)
  const ercIface = new Interface(ERC20_META_MINI)
  const tokCalls: Call[] = [
    { target: token0, iface: ercIface, fn: 'symbol' },
    { target: token0, iface: ercIface, fn: 'decimals' },
    { target: token1, iface: ercIface, fn: 'symbol' },
    { target: token1, iface: ercIface, fn: 'decimals' },
  ]
  const tr = await multicall3(chain, tokCalls)

  return {
    pool: poolAddress,
    token0: token0.toLowerCase(),
    token1: token1.toLowerCase(),
    symbol0: tr[0].success ? String(tr[0].value) : token0.slice(0, 6),
    symbol1: tr[2].success ? String(tr[2].value) : token1.slice(0, 6),
    decimals0: tr[1].success ? Number(tr[1].value) : 18,
    decimals1: tr[3].success ? Number(tr[3].value) : 18,
    tickSpacing,
    feeTier,
    currentTick: Number(slot0[1]),
    sqrtPriceX96: BigInt(slot0[0]),
  }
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