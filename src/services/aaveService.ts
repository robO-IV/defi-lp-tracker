import { Contract } from 'ethers'
import { getProvider } from './blockchainService'

/**
 * aaveService — Aave V3 (Avalanche).
 *
 * Phase 1: account TOTALS via Pool.getUserAccountData — one call, pre-valued in
 *   USD by Aave's oracle (8-decimal base). Health factor + LTV come free.
 *   Verified: collateral $1,232.23, debt $202.02, liq threshold 75%, HF 4.58.
 *
 * Phase 2: per-reserve detail via AaveProtocolDataProvider — which assets,
 *   per-asset supply/borrow, rates, utilization. Verified against real position
 *   (USDC borrow ~$204 @ ~7.66% APR).
 */

// ── Phase 1: Pool (verified Aave V3 Avalanche, chain 43114) ──
const AAVE_POOL_AVALANCHE = '0x794a61358D6845594F94dc1DB02A252b5b4814aD'
const POOL_ABI = [
    'function getUserAccountData(address) view returns (uint256 totalCollateralBase, uint256 totalDebtBase, uint256 availableBorrowsBase, uint256 currentLiquidationThreshold, uint256 ltv, uint256 healthFactor)',
]

// ── Phase 2: AaveProtocolDataProvider (verified Avalanche) ──
const DATA_PROVIDER = '0x243Aa95cAC2a25651eda86e80bEe66114413c43b'
const RAY = 1e27
const DATA_PROVIDER_ABI = [
    'function getAllReservesTokens() view returns (tuple(string symbol, address tokenAddress)[])',
    'function getUserReserveData(address asset, address user) view returns (uint256 currentATokenBalance, uint256 currentStableDebt, uint256 currentVariableDebt, uint256 principalStableDebt, uint256 scaledVariableDebt, uint256 stableBorrowRate, uint256 liquidityRate, uint40 stableRateLastUpdated, bool usageAsCollateralEnabled)',
    'function getReserveData(address asset) view returns (uint256 unbacked, uint256 accruedToTreasuryScaled, uint256 totalAToken, uint256 totalStableDebt, uint256 totalVariableDebt, uint256 liquidityRate, uint256 variableBorrowRate, uint256 stableBorrowRate, uint256 averageStableBorrowRate, uint256 liquidityIndex, uint256 variableBorrowIndex, uint40 lastUpdateTimestamp)',
]
const ERC20_DECIMALS_ABI = ['function decimals() view returns (uint8)']

// ── Interfaces ──
export interface AaveAccount {
    suppliedUsd: number
    borrowedUsd: number
    availableBorrowsUsd: number
    liquidationThresholdPct: number
    maxLtvPct: number
    healthFactor: number | null
}

export interface AaveReserve {
    symbol: string
    asset: string // underlying token address
    suppliedUnderlying: number
    borrowedUnderlying: number
    supplyApyPct: number
    borrowAprPct: number
    utilizationPct: number
    isCollateral: boolean
    suppliedUsd?: number | null
    borrowedUsd?: number | null
}

// ── Phase 1: account totals ──
export async function fetchAaveAccount(
    wallet: string,
): Promise<{ account: AaveAccount | null; errors: string[] }> {
    const errors: string[] = []
    try {
        const provider = getProvider('avalanche')
        const pool = new Contract(AAVE_POOL_AVALANCHE, POOL_ABI, provider)
        const d = await pool.getUserAccountData(wallet)

        const suppliedUsd = Number(d.totalCollateralBase) / 1e8
        const borrowedUsd = Number(d.totalDebtBase) / 1e8

        // no position at all → return null so the store can skip Aave cleanly
        if (suppliedUsd === 0 && borrowedUsd === 0) return { account: null, errors }

        // health factor is 1e18-scaled; when there's no debt Aave returns a huge sentinel
        const hfRaw = BigInt(d.healthFactor)
        const healthFactor = borrowedUsd > 0 ? Number(hfRaw) / 1e18 : null

        return {
            account: {
                suppliedUsd,
                borrowedUsd,
                availableBorrowsUsd: Number(d.availableBorrowsBase) / 1e8,
                liquidationThresholdPct: Number(d.currentLiquidationThreshold) / 100,
                maxLtvPct: Number(d.ltv) / 100,
                healthFactor,
            },
            errors,
        }
    } catch (e) {
        errors.push(`Aave read failed: ${(e as Error).message}`)
        return { account: null, errors }
    }
}

// cache decimals per token (immutable)
const decimalsCache = new Map<string, number>()
async function tokenDecimals(provider: ReturnType<typeof getProvider>, addr: string): Promise<number> {
    const key = addr.toLowerCase()
    if (decimalsCache.has(key)) return decimalsCache.get(key)!
    try {
        const c = new Contract(addr, ERC20_DECIMALS_ABI, provider)
        const d = Number(await c.decimals())
        decimalsCache.set(key, d)
        return d
    } catch {
        decimalsCache.set(key, 18)
        return 18
    }
}

// ── Phase 2: per-reserve detail ──
export async function fetchAaveReserves(
    wallet: string,
): Promise<{ reserves: AaveReserve[]; errors: string[] }> {
    const errors: string[] = []
    try {
        const provider = getProvider('avalanche')
        const dp = new Contract(DATA_PROVIDER, DATA_PROVIDER_ABI, provider)

        const tokens = (await dp.getAllReservesTokens()) as { symbol: string; tokenAddress: string }[]

        // user data for every reserve; keep nonzero
        const held = (
            await Promise.all(
                tokens.map(async (t) => {
                    try {
                        const u = await dp.getUserReserveData(t.tokenAddress, wallet)
                        const supplyRaw = BigInt(u.currentATokenBalance)
                        const borrowRaw = BigInt(u.currentVariableDebt)
                        if (supplyRaw === 0n && borrowRaw === 0n) return null
                        const decimals = await tokenDecimals(provider, t.tokenAddress)
                        return {
                            token: t,
                            supply: Number(supplyRaw) / 10 ** decimals,
                            borrow: Number(borrowRaw) / 10 ** decimals,
                            supplyApyPct: (Number(BigInt(u.liquidityRate)) / RAY) * 100,
                            isCollateral: Boolean(u.usageAsCollateralEnabled),
                        }
                    } catch {
                        return null
                    }
                }),
            )
        ).filter((x): x is NonNullable<typeof x> => x !== null)

        // reserve-level data (borrow rate + utilization) only for held reserves
        const reserves = await Promise.all(
            held.map(async (h): Promise<AaveReserve> => {
                let borrowAprPct = 0
                let utilizationPct = 0
                try {
                    const r = await dp.getReserveData(h.token.tokenAddress)
                    borrowAprPct = (Number(BigInt(r.variableBorrowRate)) / RAY) * 100
                    const totalAToken = Number(BigInt(r.totalAToken))
                    const totalVarDebt = Number(BigInt(r.totalVariableDebt))
                    utilizationPct = totalAToken > 0 ? (totalVarDebt / totalAToken) * 100 : 0
                } catch {
                    /* leave rate/util at 0 */
                }
                return {
                    symbol: h.token.symbol,
                    asset: h.token.tokenAddress.toLowerCase(),
                    suppliedUnderlying: h.supply,
                    borrowedUnderlying: h.borrow,
                    supplyApyPct: h.supplyApyPct,
                    borrowAprPct,
                    utilizationPct,
                    isCollateral: h.isCollateral,
                }
            }),
        )
        return { reserves, errors }
    } catch (e) {
        errors.push(`Aave reserves read failed: ${(e as Error).message}`)
        return { reserves: [], errors }
    }
}