import type { ChainKey } from '../config/contracts'
import type { GaugeReward } from '../services/pharaohGaugeService'

export interface GaugeRewardUsd extends GaugeReward {
  usd: number | null // valued at current price; null if price unresolved
}

export type Dex = 'uniswap-v3' | 'pharaoh-cl'

export interface TokenInfo {
  address: string
  symbol: string
  decimals: number
}

export interface PoolData {
  address: string
  token0: TokenInfo
  token1: TokenInfo
  /** Fee tier in hundredths of a bip (e.g. 3000 = 0.30%). For Pharaoh this may be dynamic. */
  feeTier: number
  currentTick: number
  sqrtPriceX96: bigint
  feeGrowthGlobal0X128: bigint
  feeGrowthGlobal1X128: bigint
}

export interface FeeData {
  /** Fees already collected over the position's lifetime (token units, decimal-adjusted). */
  collectedToken0: number
  collectedToken1: number
  /** Uncollected fees computed from feeGrowthInside deltas. */
  uncollectedToken0: number
  uncollectedToken1: number
  /** collected + uncollected, valued in USD at current prices. */
  totalUsd: number | null
  /** User-entered USD value of fees they've manually claimed. Persisted in localStorage. */
  manualClaimedUsd: number | null
}

export type PositionStatus = 'in-range' | 'out-of-range' | 'closed'

export interface LPPosition {
  /** NFT token id */
  id: string
  dex: Dex
  chain: ChainKey
  owner: string
  pool: PoolData
  tickLower: number
  tickUpper: number
  liquidity: bigint
  feeGrowthInside0LastX128: bigint
  feeGrowthInside1LastX128: bigint

  /** Lifetime token amounts deposited (decimal-adjusted, from subgraph). */
  depositedToken0: number
  depositedToken1: number

  /** Per-token USD value at entry (depositedTokenN × priceNEntry). Null until prices resolve. */
  entryValue0Usd: number | null
  entryValue1Usd: number | null
  /** Per-token USD value of current liquidity (current amountN × priceNNow). */
  currentValue0Usd: number | null
  currentValue1Usd: number | null

  /** Position creation */
  createdAtTimestamp: number // unix seconds
  createdAtBlock: number

  // ── Derived / priced fields (filled in by positionCalculator + priceService)
  /** USD value of deposits priced at entry timestamp. Null until prices resolve. */
  /** Pending gauge emission rewards (e.g. PHAR). Empty if not gauged. */
  rewards: GaugeRewardUsd[]
  principalUsd: number | null
  /** USD value of current liquidity at last refresh. */
  currentValueUsd: number | null
  fees: FeeData
  /** fees.totalUsd / principalUsd, as a percentage. */
  roiPct: number | null
  status: PositionStatus
}

/** Raw shape returned by the (Uniswap-style) subgraph before enrichment. */
export interface SubgraphPosition {
  id: string
  owner: string
  liquidity: string
  tickLower: { tickIdx: string }
  tickUpper: { tickIdx: string }
  depositedToken0: string
  depositedToken1: string
  collectedFeesToken0: string
  collectedFeesToken1: string
  feeGrowthInside0LastX128: string
  feeGrowthInside1LastX128: string
  transaction: { timestamp: string; blockNumber: string }
  pool: {
    id: string
    feeTier: string
    tick: string | null
    sqrtPrice: string
    feeGrowthGlobal0X128: string
    feeGrowthGlobal1X128: string
    token0: { id: string; symbol: string; decimals: string }
    token1: { id: string; symbol: string; decimals: string }
  }
}
