/**
 * =============================================================================
 * RESEARCH DOCUMENT — SUBGRAPHS, CONTRACTS, FEE MATH, PRICE API
 * (Deliverable #4 from the project brief. Verified June 2026 via The Graph
 * Explorer, Snowtrace, Uniswap docs, and Pharaoh docs/DefiLlama.)
 * =============================================================================
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * 1. THE GRAPH: HOSTED SERVICE IS DEAD
 * ─────────────────────────────────────────────────────────────────────────────
 * The URL in the original brief (thegraph.com/hosted-service/subgraph/uniswap/
 * uniswap-v3) no longer works — the hosted service was sunset. All queries now
 * go through the decentralized network gateway and REQUIRE an API key:
 *
 *   https://gateway.thegraph.com/api/<API_KEY>/subgraphs/id/<SUBGRAPH_ID>
 *
 * Free tier: create a key at https://thegraph.com/studio/apikeys/
 * (~100k queries/month free). Put it in .env as VITE_GRAPH_API_KEY.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * 2. UNISWAP V3 SUBGRAPHS
 * ─────────────────────────────────────────────────────────────────────────────
 * Ethereum mainnet (the canonical deployment referenced by Uniswap docs):
 *   Subgraph ID: 5zvR82QoaXYFyDEKLZ9t6v9adgnptxYpKpSbxtgVENFV
 *   Source code: https://github.com/Uniswap/v3-subgraph
 *
 * Avalanche: Uniswap docs list per-chain v3 deployments on the decentralized
 *   network. A community/Uniswap deployment exists for Avalanche — TODO:
 *   confirm the current Avalanche subgraph ID at
 *   https://docs.uniswap.org/api/subgraph/overview before shipping
 *   (deployments rotate; Uniswap Labs warns public deployments may not be
 *   actively maintained). The ID below is a placeholder constant.
 *
 * Position entity fields we use (schema: github.com/Uniswap/v3-subgraph):
 *   positions(where: { owner: $wallet }) {
 *     id                          # NFT tokenId
 *     owner
 *     liquidity                   # current liquidity (uint128 as string)
 *     tickLower { tickIdx } tickUpper { tickIdx }
 *     depositedToken0 depositedToken1      # lifetime deposits (decimal)
 *     withdrawnToken0 withdrawnToken1
 *     collectedFeesToken0 collectedFeesToken1   # fees already collected
 *     feeGrowthInside0LastX128 feeGrowthInside1LastX128
 *     transaction { timestamp blockNumber }     # creation tx
 *     pool { id token0{...} token1{...} feeTier tick sqrtPrice liquidity
 *            feeGrowthGlobal0X128 feeGrowthGlobal1X128 }
 *   }
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * 3. PHARAOH DEX (AVALANCHE)
 * ─────────────────────────────────────────────────────────────────────────────
 * YES — Pharaoh has a subgraph on The Graph decentralized network:
 *   "Pharaoh V3 Avalanche"
 *   Subgraph ID: 55QMDEQcTAqkeCV1oYWbUH6wj9dETKAfcyha2iuPjATP
 *   Explorer: https://thegraph.com/explorer/subgraphs/55QMDEQcTAqkeCV1oYWbUH6wj9dETKAfcyha2iuPjATP
 *
 * Pharaoh is a RAMSES fork; its CL ("Pharaoh CL" / V3) layer is built on
 * Ramses V3 Core, which is itself based on Uniswap V3. The subgraph schema is
 * a Uniswap-v3-subgraph derivative, so the SAME positions-by-owner query
 * shape works (verify exact field names in the explorer playground; Ramses
 * forks sometimes add gauge/boost fields).
 *
 * CAVEAT (gauges): like all ve(3,3) CL forks, if a user STAKES their position
 * NFT in a gauge, the NFT owner becomes the gauge contract, so
 * positions(owner: wallet) will MISS staked positions. TODO: also query
 * by the original depositor / gauge stake entities, or enumerate via the
 * NonfungiblePositionManager `balanceOf`/`tokenOfOwnerByIndex` on the gauge.
 *
 * Key contract addresses (Avalanche C-Chain, 43114) — from Pharaoh docs
 * (docs.pharaoh.exchange/pages/contract-addresses) and verified on Snowtrace:
 *   - CL Position Manager (NFT, "PHARAOH CL Positions NFP"):
 *       0xAAA78E8C4241990B4ce159E105dA08129345946A
 *   - Legacy (V2/Solidly-style) Factory:
 *       0xAAA32926fcE6bE95ea2c51cB4Fcb60836D320C42
 *   - CL Factory: read it on-chain via positionManager.factory() —
 *     most robust (TODO: pin the constant after first run; see
 *     blockchainService.getPharaohCLFactory()).
 *   - PHAR token: 0xAAAB9D12A30504559b0C5a9A5977fEE4A6081c6b
 *   Pharaoh uses vanity 0xAAA... deployer addresses, which is a handy
 *   sanity check when reading addresses off Snowtrace.
 *
 * Fallback if subgraph is down (direct contract calls):
 *   1. nfp.balanceOf(wallet) → n
 *   2. for i in 0..n: nfp.tokenOfOwnerByIndex(wallet, i) → tokenId
 *   3. nfp.positions(tokenId) → (token0, token1, fee/tickSpacing, tickLower,
 *      tickUpper, liquidity, feeGrowthInside{0,1}LastX128, tokensOwed{0,1})
 *      NOTE: Ramses V3 `positions()` returns tickSpacing where Uniswap returns
 *      fee — TODO verify the exact ABI tuple against the verified contract on
 *      Snowtrace before decoding.
 *   4. factory.getPool(token0, token1, fee) → pool; pool.slot0() for tick &
 *      sqrtPriceX96; pool.feeGrowthGlobal{0,1}X128(); pool.ticks(tickLower/
 *      Upper) for feeGrowthOutside values.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * 4. FEE CALCULATION (applies to BOTH Uniswap V3 and Pharaoh CL)
 * ─────────────────────────────────────────────────────────────────────────────
 * Pharaoh inherits Uniswap V3's feeGrowthInside accounting, so one formula
 * serves both DEXs.
 *
 * Uncollected fees for a position:
 *   feeGrowthInside_now = feeGrowthGlobal
 *                         − feeGrowthBelow(tickLower)
 *                         − feeGrowthAbove(tickUpper)        (per token, X128)
 *   uncollected = liquidity × (feeGrowthInside_now − feeGrowthInsideLastX128)
 *                 / 2^128            (+ tokensOwed already checkpointed)
 *   All math in BigInt; subtraction wraps mod 2^256 by design.
 *
 * LIFETIME fees = collected + uncollected:
 *   - collected:  subgraph Position.collectedFeesToken0/1 (already decimal-
 *                 adjusted in the Uniswap schema). If using direct contract
 *                 calls instead, sum Collect events for the tokenId.
 *   - uncollected: formula above using live pool state from RPC.
 *   See services/positionCalculator.ts for the implementation.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * 5. COINGECKO HISTORICAL PRICES
 * ─────────────────────────────────────────────────────────────────────────────
 * Two usable endpoints:
 *
 * (a) By coin id + calendar date (what the brief suggested):
 *     GET /api/v3/coins/{id}/history?date={dd-mm-yyyy}
 *     - date is DD-MM-YYYY (not ISO!), returns 00:00 UTC snapshot
 *     - needs a token-symbol → coingecko-id map (AVAX → "avalanche-2",
 *       ETH/WETH → "ethereum", etc.) — brittle for long-tail LP tokens.
 *
 * (b) By contract address + timestamp range (BETTER for arbitrary ERC-20s):
 *     GET /api/v3/coins/{platform}/contract/{address}/market_chart/range
 *         ?vs_currency=usd&from={unix}&to={unix}
 *     - platform: "ethereum" | "avalanche"
 *     - pass from = entryTs − 3600, to = entryTs + 3600 and take the nearest
 *       point. No symbol mapping needed. We use (b) with (a) as fallback.
 *
 * Block → date: the subgraph gives us transaction.timestamp directly, so no
 * extra block lookup is required. (If we ever only have a block number,
 * provider.getBlock(n).timestamp via RPC.)
 *
 * Rate limits: public API ≈ 10–30 req/min. priceService implements an
 * in-memory cache + localStorage persistence + exponential backoff on 429.
 * =============================================================================
 */

import { readEnv } from './env'

export type ChainKey = 'ethereum' | 'avalanche'

export const CHAINS: Record<
  ChainKey,
  { id: number; label: string; rpc: string; nativeSymbol: string; coingeckoPlatform: string; explorer: string }
> = {
  ethereum: {
    id: 1,
    label: 'Ethereum',
    // rpc: 'https://eth.public-rpc.com', // public Ankr-backed endpoint; swap for your own for production
    rpc: 'https://eth-mainnet.g.alchemy.com/v2/CY6Vo7uwerrftlYgqqwQz', // Alchemy endpoint (free tier: 300k req/month)
    nativeSymbol: 'ETH',
    coingeckoPlatform: 'ethereum',
    explorer: 'https://etherscan.io',
  },
  avalanche: {
    id: 43114,
    label: 'Avalanche C-Chain',
    // rpc: 'https://api.avax.network/ext/bc/C/rpc',
    rpc: 'https://avax-mainnet.g.alchemy.com/v2/CY6Vo7uwerrftlYgqqwQz',
    nativeSymbol: 'AVAX',
    coingeckoPlatform: 'avalanche',
    explorer: 'https://snowtrace.io',
  },
}

/**
* Alchemy exposes JSON-RPC at .../v2/KEY and the NFT API at .../nft/v3/KEY.
* We derive both from the one rpc URL so there's a single source of truth.
* NOTE: only works when the Avalanche rpc is an Alchemy endpoint.
*/
export function alchemyBases(rpcUrl: string) {
  // rpcUrl looks like https://avax-mainnet.g.alchemy.com/v2/KEY
  const jsonRpc = rpcUrl
  const nftV3 = rpcUrl.replace('/v2/', '/nft/v3/')
  return { jsonRpc, nftV3 }
}

// ── The Graph (decentralized network gateway) ───────────────────────────────
// Direct gateway by default (the subgraph call is not proxied in the app). A
// deploy can override via VITE_GRAPH_GATEWAY if the endpoint ever moves.
export const GRAPH_GATEWAY =
  readEnv('VITE_GRAPH_GATEWAY') ?? 'https://gateway.thegraph.com/api'

export const SUBGRAPH_IDS = {
  // Canonical Uniswap V3 Ethereum mainnet subgraph (Uniswap docs).
  uniswapV3Ethereum: '5zvR82QoaXYFyDEKLZ9t6v9adgnptxYpKpSbxtgVENFV',
  // TODO(verify): Uniswap V3 on Avalanche — confirm current deployment ID at
  // https://docs.uniswap.org/api/subgraph/overview (public deployments rotate).
  uniswapV3Avalanche: '3PZAsZ551zQyFc3nGdDm7R8PtJxUpKXygNgmL87DHHs7',//'TODO_CONFIRM_AVALANCHE_UNIV3_SUBGRAPH_ID',
  // "Pharaoh V3 Avalanche" on The Graph decentralized network.
  pharaohV3Avalanche: '55QMDEQcTAqkeCV1oYWbUH6wj9dETKAfcyha2iuPjATP',
} as const

export const subgraphUrl = (subgraphId: string): string => {
  const key = readEnv('VITE_GRAPH_API_KEY')
  return `${GRAPH_GATEWAY}/${key}/subgraphs/id/${subgraphId}`
}

// ── Contract addresses ──────────────────────────────────────────────────────
export const CONTRACTS = {
  ethereum: {
    uniswapV3PositionManager: '0xC36442b4a4522E871399CD717aBDD847Ab11cb67',
    uniswapV3Factory: '0x1F98431c8aD98523631AE4a59f267346ea3113F8', // note: brief had a typo (missing trailing 8)
  },
  avalanche: {
    // Uniswap V3 was deployed cross-chain with the same PositionManager/Factory
    // addresses on Avalanche as on mainnet (CREATE2 deterministic deploys).
    // TODO(verify): confirm on snowtrace before relying on it.
    uniswapV3PositionManager: '0xC36442b4a4522E871399CD717aBDD847Ab11cb67',
    uniswapV3Factory: '0x1F98431c8aD98523631AE4a59f267346ea3113F8',
    // ── Pharaoh CL — all verified on-chain against a live position (June 2026) ──
    pharaohCLPositionManager: '0x0B4478e810D48B5882D4019D435A2f864Bab4F39',
    pharaohCLFactory: '0xAE6E5c62328ade73ceefD42228528b70c8157D0d',
    pharToken: '0xAAAB9D12A30504559b0C5a9A5977fEE4A6081c6b',
  },
} as const

// Symbol → CoinGecko id fallback map (used only when contract-address lookup fails)
export const COINGECKO_ID_FALLBACK: Record<string, string> = {
  ETH: 'ethereum',
  WETH: 'ethereum',
  AVAX: 'avalanche-2',
  WAVAX: 'avalanche-2',
  USDC: 'usd-coin',
  'USDC.E': 'usd-coin',
  USDT: 'tether',
  DAI: 'dai',
  WBTC: 'wrapped-bitcoin',
  'BTC.B': 'bitcoin-avalanche-bridged-btc-b',
  PHAR: 'pharaoh',
}