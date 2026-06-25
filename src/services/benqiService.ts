import { Contract } from 'ethers'
import { getProvider } from './blockchainService'

/**
 * benqiService — reads Benqi Core Market lending positions from Avalanche.
 *
 * Benqi is a Compound V2 fork (qiTokens). For each market we call
 * getAccountSnapshot(account) → (error, qiTokenBalance, borrowBalance, exchangeRate)
 * in one call, then derive supplied/borrowed underlying. Rates come from
 * supplyRatePerTimestamp / borrowRatePerTimestamp (per-second, annualized).
 *
 * Verified June 2026 against real positions:
 *  - qiUSDCn: supplied ≈ 500.83 USDC, borrowed ≈ 621.91 USDC (exchange-rate math confirmed)
 *  - qisAVAX: supplied ≈ 17.11 sAVAX, borrowed 0 (18-decimal scaling confirmed)
 *
 * Scope: CORE MARKETS ONLY. Benqi is sunsetting Isolated/Ecosystem markets, and
 * the user only uses Core — so the Isolated Comptroller is intentionally ignored.
 *
 * KNOWN NOTES:
 *  - sAVAX is yield-bearing and NOT 1:1 with AVAX — it must be priced as sAVAX
 *    (its own contract address) so collateral isn't undercounted.
 *  - We read ALL Core markets (not just held ones) so debt-only positions
 *    (borrowed without supplying) are caught — important for the coverage KPI.
 */

const SECONDS_PER_YEAR = 31_536_000

// Verified Core Market qiTokens (docs.benqi.fi + on-chain), with underlying token
// address + decimals for USD valuation. underlyingAddress null = native AVAX.
export interface BenqiMarket {
    symbol: string // display, e.g. "USDC", "sAVAX"
    qiToken: string
    underlyingAddress: string | null // null = native AVAX (use WAVAX for pricing)
    underlyingDecimals: number
}

// WAVAX address used to price native AVAX market
const WAVAX = '0xB31f66AA3C1e785363F0875A1B74E27b85FD66c7'

export const BENQI_CORE_MARKETS: BenqiMarket[] = [
    { symbol: 'AVAX', qiToken: '0x5C0401e81Bc07Ca70fAD469b451682c0d747Ef1c', underlyingAddress: null, underlyingDecimals: 18 },
    { symbol: 'sAVAX', qiToken: '0xF362feA9659cf036792c9cb02f8ff8198E21B4cB', underlyingAddress: '0x2b2C81e08f1Af8835a78Bb2A90AE924ACE0eA4bE', underlyingDecimals: 18 },
    { symbol: 'BTC.b', qiToken: '0x89a415b3D20098E6A6C8f7a59001C67BD3129821', underlyingAddress: '0x152b9d0FdC40C096757F570A51E494bd4b943E50', underlyingDecimals: 8 },
    { symbol: 'WBTC.e', qiToken: '0xe194c4c5aC32a3C9ffDb358d9Bfd523a0B6d1568', underlyingAddress: '0x50b7545627a5162F82A992c33b87aDc75187B218', underlyingDecimals: 8 },
    { symbol: 'ETH', qiToken: '0x334AD834Cd4481BB02d09615E7c11a00579A7909', underlyingAddress: '0x49D5c2BdFfac6CE2BFdB6640F4F80f226bc10bAB', underlyingDecimals: 18 },
    { symbol: 'LINK', qiToken: '0x4e9f683A27a6BdAD3FC2764003759277e93696e6', underlyingAddress: '0x5947BB275c521040051D82396192181b413227A3', underlyingDecimals: 18 },
    //.e? { symbol: 'USDT', qiToken: '0xc9e5999b8e75C3fEB117F6f73E664b9f3C8ca65C', underlyingAddress: '0x9702230A8Ea53601f5cD2dc00fDBc13d4dF4A8c7', underlyingDecimals: 6 },
    //.e? { symbol: 'USDC', qiToken: '0xBEb5d47A3f720Ec0a390d04b4d41ED7d9688bC7F', underlyingAddress: '0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E', underlyingDecimals: 6 },
    { symbol: 'USDT', qiToken: '0xd8fcDa6ec4Bdc547C0827B8804e89aCd817d56EF', underlyingAddress: '0x9702230A8Ea53601f5cD2dc00fDBc13d4dF4A8c7', underlyingDecimals: 6 },
    { symbol: 'USDC', qiToken: '0xB715808a78F6041E46d61Cb123C9B4A27056AE9C', underlyingAddress: '0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E', underlyingDecimals: 6 },
    { symbol: 'DAI', qiToken: '0x835866d37AFB8CB8F8334dCCdaf66cf01832Ff5D', underlyingAddress: '0xd586E7F844cEa2F87f50152665BCbc2C279D8d70', underlyingDecimals: 18 },
    { symbol: 'QI', qiToken: '0x35Bd6aedA81a7E5FC7A7832490e71F757b0cD9Ce', underlyingAddress: '0x8729438EB15E2C8B576fCc6AECdA6A148776C0F5', underlyingDecimals: 18 },
]

const QITOKEN_ABI = [
    'function getAccountSnapshot(address) view returns (uint256, uint256, uint256, uint256)',
    'function supplyRatePerTimestamp() view returns (uint256)',
    'function borrowRatePerTimestamp() view returns (uint256)',
    'function getCash() view returns (uint256)',
    'function totalBorrows() view returns (uint256)',
    'function totalReserves() view returns (uint256)',
]

export interface BenqiPosition {
    symbol: string
    qiToken: string
    underlyingAddress: string // resolved (WAVAX for native AVAX) — for pricing
    underlyingDecimals: number
    suppliedUnderlying: number // human units
    borrowedUnderlying: number // human units
    supplyApyPct: number       // compounded
    borrowAprPct: number       // simple
    utilizationPct: number  // market-wide: borrows / (cash + borrows − reserves)
}

/**
 * Read all Core markets for a wallet; return only those with non-zero supply or borrow.
 */
export async function fetchBenqiPositions(
    wallet: string,
): Promise<{ positions: BenqiPosition[]; errors: string[] }> {
    const provider = getProvider('avalanche')
    const errors: string[] = []

    const results = await Promise.all(
        BENQI_CORE_MARKETS.map(async (m): Promise<BenqiPosition | null> => {
            try {
                const c = new Contract(m.qiToken, QITOKEN_ABI, provider)
                const [snap, supplyRate, borrowRate, cash, totalBorrows, totalReserves] = await Promise.all([
                    c.getAccountSnapshot(wallet),
                    c.supplyRatePerTimestamp(),
                    c.borrowRatePerTimestamp(),
                    c.getCash(),
                    c.totalBorrows(),
                    c.totalReserves(),
                ])

                const qiBalance = BigInt(snap[1])
                const borrowBalance = BigInt(snap[2])
                const exchangeRate = BigInt(snap[3])

                if (qiBalance === 0n && borrowBalance === 0n) return null // not in this market

                // supplied underlying (base units) = qiBalance × exchangeRate / 1e18
                const suppliedBase = (qiBalance * exchangeRate) / 10n ** 18n
                const suppliedUnderlying = Number(suppliedBase) / 10 ** m.underlyingDecimals
                const borrowedUnderlying = Number(borrowBalance) / 10 ** m.underlyingDecimals

                // rates: per-second → annualized. Supply APY compounds; borrow APR simple.
                const supplyPerSec = Number(supplyRate) / 1e18
                const borrowPerSec = Number(borrowRate) / 1e18
                const supplyApyPct = ((1 + supplyPerSec) ** SECONDS_PER_YEAR - 1) * 100
                const borrowAprPct = borrowPerSec * SECONDS_PER_YEAR * 100
                // market utilization = borrows / (cash + borrows − reserves). Same inputs
                // Benqi uses, so this equals the protocol's own utilization figure.
                const denom = BigInt(cash) + BigInt(totalBorrows) - BigInt(totalReserves)
                const utilizationPct = denom > 0n ? (Number(BigInt(totalBorrows)) / Number(denom)) * 100 : 0

                return {
                    symbol: m.symbol,
                    qiToken: m.qiToken,
                    underlyingAddress: m.underlyingAddress ?? WAVAX,
                    underlyingDecimals: m.underlyingDecimals,
                    suppliedUnderlying,
                    borrowedUnderlying,
                    supplyApyPct,
                    borrowAprPct,
                    utilizationPct,
                }
            } catch (e) {
                errors.push(`Benqi ${m.symbol} read failed: ${(e as Error).message}`)
                return null
            }
        }),
    )

    return { positions: results.filter((p): p is BenqiPosition => p !== null), errors }
}