import { Contract } from 'ethers'
import { getProvider } from './blockchainService'

/**
 * pharaohGaugeService — reads pending gauge emission rewards for a Pharaoh CL
 * position (Avalanche). Positions in an incentivized pool earn PHAR (and
 * potentially co-incentive tokens) as emissions, separate from swap fees.
 *
 * The NFT stays in the user's wallet (Ramses CL model — no custody transfer),
 * so rewards are tracked per tokenId on the pool's gauge.
 *
 * Read path (verified June/Sep 2026 against real position #538638):
 *   1. Voter.gaugeForPool(poolAddress)  → gauge address (0x0 = pool not gauged)
 *   2. gauge.getRewardTokens()          → address[] of reward tokens
 *   3. gauge.earned(token, tokenId)     → pending amount (wei) per token
 * Verified: PHAR earned for #538638 = 802.22 (matched Pharaoh UI).
 *
 * Only PHAR is nonzero for the user's positions today; the other listed reward
 * tokens return 0. We read all and keep nonzero, so co-incentives surface
 * automatically if any ever accrue — no hardcoding.
 */

const VOTER = '0x922b9Ca8e2207bfB850B6FF647c054d4b58a2Aa7'

const VOTER_ABI = ['function gaugeForPool(address pool) view returns (address)']
const GAUGE_ABI = [
    'function getRewardTokens() view returns (address[])',
    'function earned(address token, uint256 tokenId) view returns (uint256)',
]
// minimal ERC20 for reward-token metadata (symbol + decimals)
const ERC20_ABI = [
    'function symbol() view returns (string)',
    'function decimals() view returns (uint8)',
]

export interface GaugeReward {
    token: string // reward token address
    symbol: string
    amount: number // human units (decimal-adjusted)
}

// cache reward-token metadata (symbol/decimals) — these never change
const metaCache = new Map<string, { symbol: string; decimals: number }>()

async function tokenMeta(provider: ReturnType<typeof getProvider>, address: string) {
    const key = address.toLowerCase()
    if (metaCache.has(key)) return metaCache.get(key)!
    try {
        const c = new Contract(address, ERC20_ABI, provider)
        const [symbol, decimals] = await Promise.all([c.symbol(), c.decimals()])
        const meta = { symbol: String(symbol), decimals: Number(decimals) }
        metaCache.set(key, meta)
        return meta
    } catch {
        const meta = { symbol: address.slice(0, 6), decimals: 18 }
        metaCache.set(key, meta)
        return meta
    }
}

// cache pool→gauge lookups for a refresh cycle (many positions may share a pool)
const gaugeCache = new Map<string, string>()

/**
 * Pending gauge rewards for one CL position. Returns [] if the pool has no gauge
 * or nothing is pending. Never throws — failures degrade to no rewards.
 */
export async function fetchGaugeRewards(
    poolAddress: string,
    tokenId: string,
): Promise<GaugeReward[]> {
    const provider = getProvider('avalanche')
    try {
        // 1) resolve gauge for pool (cached)
        const poolKey = poolAddress.toLowerCase()
        let gaugeAddr = gaugeCache.get(poolKey)
        if (gaugeAddr === undefined) {
            const voter = new Contract(VOTER, VOTER_ABI, provider)
            gaugeAddr = (await voter.gaugeForPool(poolAddress)) as string
            gaugeCache.set(poolKey, gaugeAddr)
        }
        if (!gaugeAddr || /^0x0+$/.test(gaugeAddr)) return []
        console.log('GAUGE', poolAddress.slice(0, 8), '→', gaugeAddr)  // ←

        const gauge = new Contract(gaugeAddr, GAUGE_ABI, provider)
        const rewardTokens = (await gauge.getRewardTokens()) as string[]
        console.log('REWARD TOKENS', gaugeAddr.slice(0, 8), rewardTokens)  // ←
        if (!rewardTokens?.length) return []

        // 3) earned per token; keep nonzero
        const results = await Promise.all(
            rewardTokens.map(async (token): Promise<GaugeReward | null> => {
                try {
                    const raw = (await gauge.earned(token, tokenId)) as bigint
                    console.log('EARNED', poolAddress.slice(0, 8), token.slice(0, 8), tokenId, raw.toString())  // ←
                    if (raw === 0n) return null
                    const meta = await tokenMeta(provider, token)
                    return { token: token.toLowerCase(), symbol: meta.symbol, amount: Number(raw) / 10 ** meta.decimals }
                } catch (e) {
                    console.warn('EARNED FAIL', token.slice(0, 8), tokenId, (e as Error).message)  // ←
                    return null
                }
            }),
        )
        return results.filter((r): r is GaugeReward => r !== null)
    } catch (e) {
        console.warn('GAUGE FAIL', poolAddress.slice(0, 8), tokenId, (e as Error).message)  // ←
        return []
    }
}

/** Clear the per-refresh gauge lookup cache (call at the start of a refresh). */
export function resetGaugeCache() {
    gaugeCache.clear()
}