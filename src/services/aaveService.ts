import { Contract } from 'ethers'
import { getProvider } from './blockchainService'

/**
 * aaveService — Aave V3 (Avalanche) account totals via Pool.getUserAccountData.
 *
 * One call returns everything pre-valued in USD by Aave's own oracle (8-decimal
 * base currency), so no CoinGecko needed for totals. Health factor and LTV come
 * free in the same call.
 *
 * Verified June 2026 against real position:
 *   collateral $1,232.23, debt $202.02, liq threshold 75%, max LTV 70%, HF 4.58
 *
 * Phase 1 = TOTALS ONLY. Per-asset reserve detail (which assets, per-asset rates,
 * per-reserve utilization) needs UiPoolDataProviderV3 — deferred to phase 2.
 */

// Verified Aave V3 Avalanche (chain 43114)
const AAVE_POOL_AVALANCHE = '0x794a61358D6845594F94dc1DB02A252b5b4814aD'

const POOL_ABI = [
    'function getUserAccountData(address) view returns (uint256 totalCollateralBase, uint256 totalDebtBase, uint256 availableBorrowsBase, uint256 currentLiquidationThreshold, uint256 ltv, uint256 healthFactor)',
]

export interface AaveAccount {
    suppliedUsd: number
    borrowedUsd: number
    availableBorrowsUsd: number
    liquidationThresholdPct: number // e.g. 75
    maxLtvPct: number               // e.g. 70
    healthFactor: number | null     // >1 safe; null if no debt (Aave returns max uint)
}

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