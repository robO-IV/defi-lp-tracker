import { Contract, JsonRpcProvider, Interface } from 'ethers'
import { getProvider } from './blockchainService'
import { CONTRACTS, CHAINS, alchemyBases } from '../config/contracts'

// Standard IncreaseLiquidity(uint256 indexed tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)
const INCREASE_LIQUIDITY_TOPIC = '0x3067048beee31b25b2f1681f88dac838c8bba36af25bfb2b7cf7473a5847e35f'
// Collect(uint256 indexed tokenId, address recipient, uint256 amount0, uint256 amount1)
const COLLECT_TOPIC = '0x40d0efd1a53d60ecbf40971b9daf7dc90178c3aadc7aab1765632738fa8b8f01'
const ZERO_ADDR = '0x0000000000000000000000000000000000000000'
const { jsonRpc: ALCHEMY_RPC, nftV3: ALCHEMY_NFT } = alchemyBases(CHAINS.avalanche.rpc)
// Minimal interface to decode the IncreaseLiquidity data field.
const INCREASE_IFACE = new Interface([
    'event IncreaseLiquidity(uint256 indexed tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)',
])
const COLLECT_IFACE = new Interface([
    'event Collect(uint256 indexed tokenId, address recipient, uint256 amount0, uint256 amount1)',
])

/**
 * KNOWN LIMITATIONS (Pharaoh CL tracking) — June 2026
 * 1. Cross-wallet transfers: entry date/principal come from the MINT (from=zero).
 *    A position received by transfer from another wallet has no mint-to-you record,
 *    so its entry data is omitted. (Accepted: single-wallet usage assumed.)
 * 2. DLMM positions: different contract/model — not covered here at all.
 * 3. Gauge-staked positions: gauge owns the NFT, so getNFTsForOwner won't list it.
 * 4. Principal = FIRST mint deposit only. Later increaseLiquidity adds are not
 *    summed into principal (would need all IncreaseLiquidity logs). Entry date is
 *    the first mint, which is correct.
 * 5. "Lifetime fees" = uncollected only; already-collected (claimed) fees need
 *    Collect-event history and are not yet counted.
 * 6. Avalanche: Alchemy doesn't populate transfer/NFT timestamps, so we resolve
 *    entry date via getBlock(mintBlock).
 */

/**
 * pharaohService — reads Pharaoh CL positions directly from the Avalanche chain.
 *
 * Why chain-read instead of a subgraph: no public Pharaoh subgraph indexes the
 * CL position-manager deployment our NFTs live on (verified June 2026 — every
 * candidate either lacked a positions entity or indexed a different contract).
 * The chain is authoritative and every call below was verified against a live
 * position (tokenId 274906) before this was written.
 *
 * Ramses-fork specifics that bit us during research, now baked in:
 *  - positions() returns a 10-field tuple with `tickSpacing` (int24) and NO
 *    nonce/operator — NOT Uniswap's 12-field shape.
 *  - factory.getPool takes (tokenA, tokenB, tickSpacing:int24), selector 0x28af8d0b.
 */

const NFP = CONTRACTS.avalanche.pharaohCLPositionManager
const FACTORY = CONTRACTS.avalanche.pharaohCLFactory

// Verified ABIs (only the functions we call)
const NFP_ABI = [
    'function balanceOf(address) view returns (uint256)',
    'function tokenOfOwnerByIndex(address, uint256) view returns (uint256)',
    'function positions(uint256 tokenId) view returns (address token0, address token1, int24 tickSpacing, int24 tickLower, int24 tickUpper, uint128 liquidity, uint256 feeGrowthInside0LastX128, uint256 feeGrowthInside1LastX128, uint128 tokensOwed0, uint128 tokensOwed1)',
    // IncreaseLiquidity: emitted on open + every add. Gives deposited amounts; the
    // log's block timestamp is the entry date for the first one.
    'event IncreaseLiquidity(uint256 indexed tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)',
]

const FACTORY_ABI = [
    'function getPool(address tokenA, address tokenB, int24 tickSpacing) view returns (address)',
]

const POOL_ABI = [
    'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16, uint16, uint16, uint8, bool)',
    'function feeGrowthGlobal0X128() view returns (uint256)',
    'function feeGrowthGlobal1X128() view returns (uint256)',
    'function ticks(int24) view returns (uint128, int128, uint256 feeGrowthOutside0X128, uint256 feeGrowthOutside1X128, int56, uint160, uint32, bool)',
]

const ERC20_ABI = [
    'function symbol() view returns (string)',
    'function decimals() view returns (uint8)',
]

/** Raw position + the context needed to enrich it (prices, fees) downstream. */
export interface PharaohRawPosition {
    tokenId: string
    token0: { address: string; symbol: string; decimals: number }
    token1: { address: string; symbol: string; decimals: number }
    tickSpacing: number
    tickLower: number
    tickUpper: number
    liquidity: bigint
    feeGrowthInside0LastX128: bigint
    feeGrowthInside1LastX128: bigint
    tokensOwed0: bigint
    tokensOwed1: bigint
    poolAddress: string
    live: {
        tick: number
        sqrtPriceX96: bigint
        feeGrowthGlobal0X128: bigint
        feeGrowthGlobal1X128: bigint
        lowerOutside0X128: bigint
        lowerOutside1X128: bigint
        upperOutside0X128: bigint
        upperOutside1X128: bigint
    } | null
    // From IncreaseLiquidity logs:
    depositedToken0: number
    depositedToken1: number
    collectedToken0: number
    collectedToken1: number
    createdAtTimestamp: number
    createdAtBlock: number
}

// Cache token metadata so we don't re-read symbol/decimals every refresh.
const tokenMetaCache = new Map<string, { symbol: string; decimals: number }>()
async function getTokenMeta(provider: JsonRpcProvider, address: string) {
    const key = address.toLowerCase()
    if (tokenMetaCache.has(key)) return tokenMetaCache.get(key)!
    const c = new Contract(address, ERC20_ABI, provider)
    const [symbol, decimals] = await Promise.all([c.symbol(), c.decimals()])
    const meta = { symbol, decimals: Number(decimals) }
    tokenMetaCache.set(key, meta)
    return meta
}

/** 1) Current tokenIds the wallet holds for the Pharaoh NFP (one NFT-API call). */
async function getOwnedTokenIds(wallet: string): Promise<string[]> {
    const url = `${ALCHEMY_NFT}/getNFTsForOwner?owner=${wallet}&contractAddresses[]=${NFP}&withMetadata=false&pageSize=100`
    const res = await fetch(url)
    if (!res.ok) throw new Error(`getNFTsForOwner HTTP ${res.status}`)
    const json = await res.json()
    return (json.ownedNfts ?? []).map((n: any) => BigInt(n.tokenId).toString())
}

/**
 * 2) Mint block + mint txHash per tokenId (one getAssetTransfers call).
 * Returns a map: tokenId -> { blockNum, txHash }. Filters to mints (from = zero).
 */
async function getMintInfo(wallet: string): Promise<Map<string, { blockNum: number; txHash: string }>> {
    const body = {
        jsonrpc: '2.0', id: 1, method: 'alchemy_getAssetTransfers',
        params: [{
            fromBlock: '0x0', toBlock: 'latest',
            toAddress: wallet, contractAddresses: [NFP],
            category: ['erc721'], excludeZeroValue: false,
        }],
    }
    const res = await fetch(ALCHEMY_RPC, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    })
    if (!res.ok) throw new Error(`getAssetTransfers HTTP ${res.status}`)
    const json = await res.json()
    const map = new Map<string, { blockNum: number; txHash: string }>()
    for (const t of json.result?.transfers ?? []) {
        if ((t.from ?? '').toLowerCase() !== ZERO_ADDR) continue // mints only
        const tokenId = BigInt(t.tokenId ?? t.erc721TokenId).toString()
        // keep the earliest mint if somehow duplicated
        if (!map.has(tokenId)) map.set(tokenId, { blockNum: parseInt(t.blockNum, 16), txHash: t.hash })
    }
    return map
}

/**
 * 3) Parse the mint tx receipt for the IncreaseLiquidity of this tokenId →
 * raw deposited amounts (still in token base units, caller divides by decimals).
 */
async function getEntryDeposits(txHash: string, tokenId: string): Promise<{ amount0: bigint; amount1: bigint } | null> {
    const body = { jsonrpc: '2.0', id: 1, method: 'eth_getTransactionReceipt', params: [txHash] }
    const res = await fetch(ALCHEMY_RPC, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    })
    if (!res.ok) throw new Error(`getTransactionReceipt HTTP ${res.status}`)
    const json = await res.json()
    const logs = json.result?.logs ?? []
    const wantTopic1 = '0x' + BigInt(tokenId).toString(16).padStart(64, '0')
    for (const log of logs) {
        if ((log.address ?? '').toLowerCase() !== NFP.toLowerCase()) continue
        if (log.topics?.[0]?.toLowerCase() !== INCREASE_LIQUIDITY_TOPIC) continue
        if (log.topics?.[1]?.toLowerCase() !== wantTopic1.toLowerCase()) continue
        const parsed = INCREASE_IFACE.parseLog({ topics: log.topics, data: log.data })
        return { amount0: parsed!.args.amount0, amount1: parsed!.args.amount1 }
    }
    return null // mint log not found (e.g. position received by transfer, not minted — see limitations)
}

/**
 * Gather lifetime COLLECTED fees for every position, bucketed by tokenId.
 * One getAssetTransfers call finds candidate collect txs (token movements
 * NFP→wallet); we then read each receipt and sum Collect events by tokenId.
 * Returns raw bigint amounts keyed by tokenId; caller divides by decimals.
 *
 * Accuracy note: we read the Collect event's amounts (the fee portion only),
 * NOT the raw transfer value, so combined collect+withdraw txs are handled
 * correctly — DecreaseLiquidity amounts are never counted as fees.
 */
async function getCollectedFeesByToken(
    wallet: string,
    tokenAddresses: string[],
): Promise<Map<string, { amount0: bigint; amount1: bigint }>> {
    const result = new Map<string, { amount0: bigint; amount1: bigint }>()
    if (tokenAddresses.length === 0) return result

    // 1) candidate txs: any of our tokens moving from the NFP to the wallet
    const body = {
        jsonrpc: '2.0', id: 1, method: 'alchemy_getAssetTransfers',
        params: [{
            fromBlock: '0x0', toBlock: 'latest',
            fromAddress: NFP, toAddress: wallet,
            contractAddresses: tokenAddresses,
            category: ['erc20'], excludeZeroValue: false,
        }],
    }
    const res = await fetch(ALCHEMY_RPC, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    })
    if (!res.ok) throw new Error(`collect getAssetTransfers HTTP ${res.status}`)
    const json = await res.json()
    const txHashes = [...new Set((json.result?.transfers ?? []).map((t: any) => t.hash))] as string[]

    // 2) read each candidate receipt, sum Collect events by tokenId
    await Promise.all(
        txHashes.map(async (hash) => {
            try {
                const rbody = { jsonrpc: '2.0', id: 1, method: 'eth_getTransactionReceipt', params: [hash] }
                const rres = await fetch(ALCHEMY_RPC, {
                    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(rbody),
                })
                const rjson = await rres.json()
                for (const log of rjson.result?.logs ?? []) {
                    if ((log.address ?? '').toLowerCase() !== NFP.toLowerCase()) continue
                    if (log.topics?.[0]?.toLowerCase() !== COLLECT_TOPIC) continue
                    const parsed = COLLECT_IFACE.parseLog({ topics: log.topics, data: log.data })
                    const tid = parsed!.args.tokenId.toString()
                    const prev = result.get(tid) ?? { amount0: 0n, amount1: 0n }
                    result.set(tid, {
                        amount0: prev.amount0 + parsed!.args.amount0,
                        amount1: prev.amount1 + parsed!.args.amount1,
                    })
                }
            } catch {
                /* skip a receipt that fails; collected fees for affected tokens may be understated */
            }
        }),
    )

    return result
}
/**
 * Main entry point. Returns one raw position per NFT the wallet holds,
 * including live pool state and entry data from event logs. Closed positions
 * (liquidity 0) are included here; the store filters them out as before.
 */
export async function fetchPharaohPositions(wallet: string): Promise<{ positions: PharaohRawPosition[]; errors: string[] }> {
    const provider = getProvider('avalanche')
    const nfp = new Contract(NFP, NFP_ABI, provider)
    const factory = new Contract(FACTORY, FACTORY_ABI, provider)
    const errors: string[] = []

    // 1) current tokenIds + 2) mint info, in parallel (two indexed Alchemy calls)
    let tokenIdStrings: string[] = []
    let mintInfo = new Map<string, { blockNum: number; txHash: string }>()
    try {
        [tokenIdStrings, mintInfo] = await Promise.all([getOwnedTokenIds(wallet), getMintInfo(wallet)])
    } catch (e) {
        errors.push(`Alchemy ownership/transfer lookup failed: ${(e as Error).message}`)
        return { positions: [], errors }
    }
    if (tokenIdStrings.length === 0) return { positions: [], errors }

    // 2) build each position
    const positions = await Promise.all(
        tokenIdStrings.map(async (tokenIdStr): Promise<PharaohRawPosition | null> => {
            const tokenId = BigInt(tokenIdStr)
            try {
                const p = await nfp.positions(tokenId)
                const [meta0, meta1] = await Promise.all([
                    getTokenMeta(provider, p.token0),
                    getTokenMeta(provider, p.token1),
                ])
                const poolAddress: string = await factory.getPool(p.token0, p.token1, p.tickSpacing)

                // live pool state — UNCHANGED from your working version
                let live: PharaohRawPosition['live'] = null
                if (p.liquidity > 0n && poolAddress && poolAddress !== ZERO_ADDR) {
                    const pool = new Contract(poolAddress, POOL_ABI, provider)
                    const [slot0, g0, g1, lower, upper] = await Promise.all([
                        pool.slot0(), pool.feeGrowthGlobal0X128(), pool.feeGrowthGlobal1X128(),
                        pool.ticks(p.tickLower), pool.ticks(p.tickUpper),
                    ])
                    live = {
                        tick: Number(slot0[1]), sqrtPriceX96: BigInt(slot0[0]),
                        feeGrowthGlobal0X128: BigInt(g0), feeGrowthGlobal1X128: BigInt(g1),
                        lowerOutside0X128: BigInt(lower[2]), lowerOutside1X128: BigInt(lower[3]),
                        upperOutside0X128: BigInt(upper[2]), upperOutside1X128: BigInt(upper[3]),
                    }
                }

                // ── NEW entry data: mint block → timestamp, mint receipt → deposits ──
                let depositedToken0 = 0
                let depositedToken1 = 0
                let createdAtTimestamp = 0
                let createdAtBlock = 0
                const mint = mintInfo.get(tokenIdStr)
                if (mint) {
                    createdAtBlock = mint.blockNum
                    try {
                        const block = await provider.getBlock(mint.blockNum)
                        createdAtTimestamp = block ? Number(block.timestamp) : 0
                        const deposits = await getEntryDeposits(mint.txHash, tokenIdStr)
                        if (deposits) {
                            depositedToken0 = Number(deposits.amount0) / 10 ** meta0.decimals
                            depositedToken1 = Number(deposits.amount1) / 10 ** meta1.decimals
                        } else {
                            errors.push(`#${tokenIdStr}: mint event not found in tx (principal omitted).`)
                        }
                    } catch (e) {
                        errors.push(`#${tokenIdStr}: entry lookup failed (${(e as Error).message}).`)
                    }
                } else {
                    errors.push(`#${tokenIdStr}: no mint transfer found — likely received by transfer, not minted (entry date/principal omitted).`)
                }

                return {
                    tokenId: tokenIdStr,
                    token0: { address: p.token0, symbol: meta0.symbol, decimals: meta0.decimals },
                    token1: { address: p.token1, symbol: meta1.symbol, decimals: meta1.decimals },
                    tickSpacing: Number(p.tickSpacing),
                    tickLower: Number(p.tickLower), tickUpper: Number(p.tickUpper),
                    liquidity: BigInt(p.liquidity),
                    feeGrowthInside0LastX128: BigInt(p.feeGrowthInside0LastX128),
                    feeGrowthInside1LastX128: BigInt(p.feeGrowthInside1LastX128),
                    tokensOwed0: BigInt(p.tokensOwed0), tokensOwed1: BigInt(p.tokensOwed1),
                    poolAddress, live,
                    depositedToken0, depositedToken1, createdAtTimestamp, createdAtBlock,
                    collectedToken0: 0,
                    collectedToken1: 0,
                }
            } catch (e) {
                errors.push(`Failed to read position #${tokenIdStr}: ${(e as Error).message}`)
                return null
            }
        }),
    )

    const built = positions.filter((p): p is PharaohRawPosition => p !== null)

    // NOTE: collected-fee enrichment is disabled — accurate Collect history needs
    // wide eth_getLogs access (paid RPC) or a dedicated indexer, neither available
    // on free tier. The getCollectedFeesByToken helper is kept below, dormant,
    // ready to re-enable when RPC is upgraded. Until then, collectedToken0/1 stay 0
    // and "fees" = unclaimed only. See ROADMAP.
    return { positions: built, errors }
}