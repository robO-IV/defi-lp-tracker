import type { LPPosition, PositionStatus, SubgraphPosition } from '../types/positions'
import type { SubgraphTarget } from './subgraphService'
import type { LivePoolState, TickFeeGrowth } from './blockchainService'
import type { PharaohRawPosition } from './pharaohService'

/**
 * positionCalculator — pure math. No I/O.
 *
 * Implements (for BOTH Uniswap V3 and Pharaoh CL, which share the math):
 *   - tick → sqrtPriceX96
 *   - token amounts from liquidity (current value)
 *   - uncollected fees from feeGrowthInside deltas (research doc §4)
 *   - principal, ROI, status
 */

const Q96 = 2n ** 96n
const Q128 = 2n ** 128n
const U256 = 2n ** 256n

// ── Tick math ────────────────────────────────────────────────────────────────
/** sqrt(1.0001^tick) * 2^96, float approximation — fine for display math. */
export function tickToSqrtPriceX96(tick: number): bigint {
  const sqrtPrice = Math.sqrt(1.0001 ** tick)
  return BigInt(Math.floor(sqrtPrice * 2 ** 96))
}

/** Human price of token1 per token0 at a tick, adjusted for decimals. */
export function tickToPrice(tick: number, decimals0: number, decimals1: number): number {
  return 1.0001 ** tick * 10 ** (decimals0 - decimals1)
}

// ── Amounts from liquidity ───────────────────────────────────────────────────
/**
 * Token amounts currently backing a position (Uniswap V3 whitepaper eq. 6.29/6.30).
 * Returns raw (un-decimal-adjusted) amounts as floats.
 */
export function amountsFromLiquidity(
  liquidity: bigint,
  currentTick: number,
  tickLower: number,
  tickUpper: number,
  sqrtPriceX96: bigint,
): { amount0Raw: number; amount1Raw: number } {
  if (liquidity === 0n) return { amount0Raw: 0, amount1Raw: 0 }
  const L = Number(liquidity)
  const sp = Number(sqrtPriceX96) / 2 ** 96
  const sa = Math.sqrt(1.0001 ** tickLower)
  const sb = Math.sqrt(1.0001 ** tickUpper)

  if (currentTick < tickLower) {
    return { amount0Raw: L * (1 / sa - 1 / sb), amount1Raw: 0 }
  }
  if (currentTick >= tickUpper) {
    return { amount0Raw: 0, amount1Raw: L * (sb - sa) }
  }
  return {
    amount0Raw: L * (1 / sp - 1 / sb),
    amount1Raw: L * (sp - sa),
  }
}

// ── Fee math (feeGrowthInside) ───────────────────────────────────────────────
const mod256 = (x: bigint) => ((x % U256) + U256) % U256 // wrap like uint256

/**
 * feeGrowthInside for one token, per Uniswap V3 core Tick.getFeeGrowthInside.
 * All inputs X128 fixed-point; wrapping subtraction is intentional.
 */
export function feeGrowthInside(
  feeGrowthGlobalX128: bigint,
  lowerOutsideX128: bigint,
  upperOutsideX128: bigint,
  tickLower: number,
  tickUpper: number,
  tickCurrent: number,
): bigint {
  const below = tickCurrent >= tickLower ? lowerOutsideX128 : mod256(feeGrowthGlobalX128 - lowerOutsideX128)
  const above = tickCurrent < tickUpper ? upperOutsideX128 : mod256(feeGrowthGlobalX128 - upperOutsideX128)
  return mod256(feeGrowthGlobalX128 - below - above)
}

/** Uncollected fees (raw token units) = L * Δ(feeGrowthInside) / 2^128 */
export function uncollectedFeesRaw(liquidity: bigint, insideNowX128: bigint, insideLastX128: bigint): number {
  if (liquidity === 0n) return 0
  const delta = mod256(insideNowX128 - insideLastX128)
  // Guard: a wrapped "negative" delta would be astronomically large — treat as 0.
  if (delta > U256 / 2n) return 0
  return Number((liquidity * delta) / Q128)
}

// ── Assembly: subgraph row → LPPosition ─────────────────────────────────────
export function buildPosition(target: SubgraphTarget, raw: SubgraphPosition): LPPosition {
  const tickLower = Number(raw.tickLower.tickIdx)
  const tickUpper = Number(raw.tickUpper.tickIdx)
  const liquidity = BigInt(raw.liquidity)
  const currentTick = raw.pool.tick != null ? Number(raw.pool.tick) : 0

  let status: PositionStatus = 'closed'
  if (liquidity > 0n) {
    status = currentTick >= tickLower && currentTick < tickUpper ? 'in-range' : 'out-of-range'
  }

  return {
    id: raw.id,
    dex: target.dex,
    chain: target.chain,
    owner: raw.owner,
    tickLower,
    tickUpper,
    liquidity,
    feeGrowthInside0LastX128: BigInt(raw.feeGrowthInside0LastX128),
    feeGrowthInside1LastX128: BigInt(raw.feeGrowthInside1LastX128),
    depositedToken0: Number(raw.depositedToken0),
    depositedToken1: Number(raw.depositedToken1),
    createdAtTimestamp: Number(raw.transaction.timestamp),
    createdAtBlock: Number(raw.transaction.blockNumber),
    pool: {
      address: raw.pool.id,
      feeTier: Number(raw.pool.feeTier),
      currentTick,
      sqrtPriceX96: BigInt(raw.pool.sqrtPrice),
      feeGrowthGlobal0X128: BigInt(raw.pool.feeGrowthGlobal0X128),
      feeGrowthGlobal1X128: BigInt(raw.pool.feeGrowthGlobal1X128),
      token0: { address: raw.pool.token0.id, symbol: raw.pool.token0.symbol, decimals: Number(raw.pool.token0.decimals) },
      token1: { address: raw.pool.token1.id, symbol: raw.pool.token1.symbol, decimals: Number(raw.pool.token1.decimals) },
    },
    principalUsd: null,
    currentValueUsd: null,
    entryValue0Usd: null,
    entryValue1Usd: null,
    currentValue0Usd: null,
    currentValue1Usd: null,
    rewards: [], // gauge rewards are fetched separately (Avalanche/Pharaoh only)
    fees: {
      collectedToken0: Number(raw.collectedFeesToken0),
      collectedToken1: Number(raw.collectedFeesToken1),
      uncollectedToken0: 0,
      uncollectedToken1: 0,
      totalUsd: null,
      manualClaimedUsd: null,
    },
    roiPct: null,
    status,
  }
}

/**
 * Enrich a position with live pool state + USD prices.
 * priceNow / priceEntry are USD per whole token (null when unknown).
 */
export function enrichPosition(
  p: LPPosition,
  live: LivePoolState | null,
  lowerTickFG: TickFeeGrowth | null,
  upperTickFG: TickFeeGrowth | null,
  price0Now: number | null,
  price1Now: number | null,
  price0Entry: number | null,
  price1Entry: number | null,
): LPPosition {
  const d0 = p.pool.token0.decimals
  const d1 = p.pool.token1.decimals

  // Prefer live chain state; fall back to subgraph snapshot.
  const tick = live?.tick ?? p.pool.currentTick
  const sqrtP = live?.sqrtPriceX96 ?? p.pool.sqrtPriceX96

  // Status with live tick
  if (p.liquidity > 0n) {
    p.status = tick >= p.tickLower && tick < p.tickUpper ? 'in-range' : 'out-of-range'
  }

  // Current liquidity value
  const { amount0Raw, amount1Raw } = amountsFromLiquidity(p.liquidity, tick, p.tickLower, p.tickUpper, sqrtP)
  const amt0 = amount0Raw / 10 ** d0
  const amt1 = amount1Raw / 10 ** d1
  if (price0Now != null && price1Now != null) {
    p.currentValue0Usd = amt0 * price0Now
    p.currentValue1Usd = amt1 * price1Now
    p.currentValueUsd = p.currentValue0Usd + p.currentValue1Usd
  }

  // Uncollected fees (needs live fee growth + tick outside values)
  if (live && lowerTickFG && upperTickFG) {
    const inside0 = feeGrowthInside(
      live.feeGrowthGlobal0X128, lowerTickFG.feeGrowthOutside0X128, upperTickFG.feeGrowthOutside0X128,
      p.tickLower, p.tickUpper, live.tick,
    )
    const inside1 = feeGrowthInside(
      live.feeGrowthGlobal1X128, lowerTickFG.feeGrowthOutside1X128, upperTickFG.feeGrowthOutside1X128,
      p.tickLower, p.tickUpper, live.tick,
    )
    p.fees.uncollectedToken0 = uncollectedFeesRaw(p.liquidity, inside0, p.feeGrowthInside0LastX128) / 10 ** d0
    p.fees.uncollectedToken1 = uncollectedFeesRaw(p.liquidity, inside1, p.feeGrowthInside1LastX128) / 10 ** d1
    // TODO: also add tokensOwed0/1 from nfp.positions(tokenId) — fees checkpointed
    // by past decreaseLiquidity calls but not yet collected. Small for most users.
  }

  // Lifetime fees in USD (collected valued at CURRENT prices — see TODO below)
  if (price0Now != null && price1Now != null) {
    p.fees.totalUsd =
      (p.fees.collectedToken0 + p.fees.uncollectedToken0) * price0Now +
      (p.fees.collectedToken1 + p.fees.uncollectedToken1) * price1Now
    // TODO(accuracy): collected fees should ideally be valued at the price on
    // each Collect event's date. Requires querying Collect entities + historical
    // prices per event — iterate on this once the data flow is confirmed.
  }

  // Principal at entry
  if (price0Entry != null && price1Entry != null) {
    p.entryValue0Usd = p.depositedToken0 * price0Entry
    p.entryValue1Usd = p.depositedToken1 * price1Entry
    p.principalUsd = p.entryValue0Usd + p.entryValue1Usd
    // TODO(accuracy): depositedToken0/1 are LIFETIME deposits; if the user added
    // liquidity multiple times, each tranche should be priced at its own date
    // (query Mint/IncreaseLiquidity entities). MVP prices everything at creation.
  }

  // ROI = fees / principal
  if (p.principalUsd != null && p.principalUsd > 0 && p.fees.totalUsd != null) {
    p.roiPct = (p.fees.totalUsd / p.principalUsd) * 100
  }

  return p
}

/** Convert a chain-read Pharaoh position into the app's LPPosition shape. */
export function buildPharaohPosition(raw: PharaohRawPosition): LPPosition {
  const d0 = raw.token0.decimals
  const d1 = raw.token1.decimals

  let status: PositionStatus = 'closed'
  if (raw.liquidity > 0n && raw.live) {
    status = raw.live.tick >= raw.tickLower && raw.live.tick < raw.tickUpper ? 'in-range' : 'out-of-range'
  }

  // Uncollected fees from live fee growth (same math as Uniswap; verified shared)
  let uncollected0 = 0
  let uncollected1 = 0
  if (raw.live && raw.liquidity > 0n) {
    const inside0 = feeGrowthInside(
      raw.live.feeGrowthGlobal0X128, raw.live.lowerOutside0X128, raw.live.upperOutside0X128,
      raw.tickLower, raw.tickUpper, raw.live.tick,
    )
    const inside1 = feeGrowthInside(
      raw.live.feeGrowthGlobal1X128, raw.live.lowerOutside1X128, raw.live.upperOutside1X128,
      raw.tickLower, raw.tickUpper, raw.live.tick,
    )
    uncollected0 = uncollectedFeesRaw(raw.liquidity, inside0, raw.feeGrowthInside0LastX128) / 10 ** d0
    uncollected1 = uncollectedFeesRaw(raw.liquidity, inside1, raw.feeGrowthInside1LastX128) / 10 ** d1
  }
  // tokensOwed = fees already checkpointed but not collected
  uncollected0 += Number(raw.tokensOwed0) / 10 ** d0
  uncollected1 += Number(raw.tokensOwed1) / 10 ** d1

  return {
    id: raw.tokenId,
    dex: 'pharaoh-cl',
    chain: 'avalanche',
    owner: '', // not needed; ownership already proven by enumeration
    tickLower: raw.tickLower,
    tickUpper: raw.tickUpper,
    liquidity: raw.liquidity,
    feeGrowthInside0LastX128: raw.feeGrowthInside0LastX128,
    feeGrowthInside1LastX128: raw.feeGrowthInside1LastX128,
    depositedToken0: raw.depositedToken0,
    depositedToken1: raw.depositedToken1,
    createdAtTimestamp: raw.createdAtTimestamp,
    createdAtBlock: raw.createdAtBlock,
    pool: {
      address: raw.poolAddress,
      feeTier: raw.tickSpacing, // NOTE: Pharaoh pools are keyed by tickSpacing, stored here for display
      currentTick: raw.live?.tick ?? 0,
      sqrtPriceX96: raw.live?.sqrtPriceX96 ?? 0n,
      feeGrowthGlobal0X128: raw.live?.feeGrowthGlobal0X128 ?? 0n,
      feeGrowthGlobal1X128: raw.live?.feeGrowthGlobal1X128 ?? 0n,
      token0: raw.token0,
      token1: raw.token1,
    },
    principalUsd: null,
    currentValueUsd: null,
    entryValue0Usd: null,
    entryValue1Usd: null,
    currentValue0Usd: null,
    currentValue1Usd: null,
    rewards: [], // gauge rewards are fetched separately (Avalanche/Pharaoh only)
    fees: {
      // collected fees disabled (free-tier RPC can't index Collect history) — always 0 for now
      collectedToken0: 0,
      collectedToken1: 0,
      uncollectedToken0: uncollected0,
      uncollectedToken1: uncollected1,
      totalUsd: null,
      manualClaimedUsd: null,
    },
    roiPct: null,
    status,
  }
}