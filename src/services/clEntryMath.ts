/**
 * clEntryMath — concentrated-liquidity entry math (Uniswap V3 / Pharaoh CL).
 *
 * Pure functions, no network. Given a price range and the current price, works
 * out the token ratio a CL position requires, and from the user's current
 * holdings, the trade needed to reach it.
 *
 * Prices here are "token1 per token0" in HUMAN units (i.e. how the pool quotes
 * price × decimal adjustment). All amounts in human units. The caller handles
 * decimals and the denomination toggle; this module works in one orientation.
 */

/**
 * Required VALUE split for a CL position at the given range + current price.
 * Returns the fraction of total position value that sits in token0 vs token1.
 *
 *   price P = token1 per token0 (human). Range [pa, pb], current p.
 *   Using the standard V3 amounts for a unit of liquidity L=1:
 *     if p <= pa:  all token0            (0% token1)
 *     if p >= pb:  all token1            (100% token1)
 *     else:        amount0 = (1/√p − 1/√pb),  amount1 = (√p − √pa)
 *   Value each in token1 terms: value0 = amount0 × p, value1 = amount1.
 */
export function requiredSplit(
    p: number,  // current price (token1 per token0, human)
    pa: number, // lower price
    pb: number, // upper price
): { frac0: number; frac1: number } {
    const lo = Math.min(pa, pb)
    const hi = Math.max(pa, pb)
    if (p <= lo) return { frac0: 1, frac1: 0 }
    if (p >= hi) return { frac0: 0, frac1: 1 }
    const sp = Math.sqrt(p)
    const spa = Math.sqrt(lo)
    const spb = Math.sqrt(hi)
    const amount0 = 1 / sp - 1 / spb // per unit liquidity
    const amount1 = sp - spa
    const value0 = amount0 * p // in token1 terms
    const value1 = amount1
    const total = value0 + value1
    if (total <= 0) return { frac0: 0.5, frac1: 0.5 }
    return { frac0: value0 / total, frac1: value1 / total }
}

/**
 * Given current holdings of each token and a TARGET value split, compute the
 * trade needed to reach it. Positive `swap0to1` = sell token0 for token1;
 * negative = the reverse. Returns resulting token amounts after the trade.
 *
 *   price p = token1 per token0 (human). Ignores slippage/fees (planning tool).
 */
export function tradeToReachSplit(
    have0: number,
    have1: number,
    p: number,
    frac0: number, // target value fraction in token0
): {
    totalValueT1: number      // total deployable value, in token1 units
    targetValue0T1: number    // target token0 value (in token1 units)
    targetValue1T1: number
    target0: number           // target token0 amount
    target1: number           // target token1 amount
    swap0to1: number          // token0 to sell (>0) or buy (<0)
    swap1to0: number          // token1 to sell (>0) or buy (<0); mirror of above
    resulting0: number
    resulting1: number
} {
    const value0 = have0 * p // token0 value in token1 units
    const value1 = have1
    const totalValueT1 = value0 + value1
    const frac1 = 1 - frac0
    const targetValue0T1 = totalValueT1 * frac0
    const targetValue1T1 = totalValueT1 * frac1
    const target0 = p > 0 ? targetValue0T1 / p : 0 // token0 amount
    const target1 = targetValue1T1                 // token1 amount

    // how much token0 we must shed (or acquire) to reach target0
    const delta0 = have0 - target0 // >0 means we have excess token0 → sell it
    const swap0to1 = delta0        // token0 sold
    const swap1to0 = -delta0 * p   // token1 received (if selling token0) — mirror

    const resulting0 = target0
    const resulting1 = target1
    return {
        totalValueT1, targetValue0T1, targetValue1T1,
        target0, target1, swap0to1, swap1to0, resulting0, resulting1,
    }
}

/** tick → price (token1 per token0, human), given decimals. */
export function tickToHumanPrice(tick: number, decimals0: number, decimals1: number): number {
    return Math.pow(1.0001, tick) * Math.pow(10, decimals0 - decimals1)
}

/** price (token1 per token0, human) → nearest tick. */
export function humanPriceToTick(price: number, decimals0: number, decimals1: number): number {
    const raw = price / Math.pow(10, decimals0 - decimals1)
    return Math.round(Math.log(raw) / Math.log(1.0001))
}

/**
 * $/tick for a planned position: total USD value ÷ number of ticks in the range.
 * Needs the range in ticks (from prices) and the position's total USD value.
 */
export function dollarsPerTick(totalUsd: number, tickLower: number, tickUpper: number): number | null {
    const span = Math.abs(tickUpper - tickLower)
    if (span <= 0) return null
    return totalUsd / span
}