import { Contract } from 'ethers'
import { getProvider } from './blockchainService'
import { getCurrentPrice } from './priceService'
import { alchemyBases, CHAINS } from '../config/contracts'
import { multicall3, iface, type Call } from './multicallService'

/**
 * dlmmService — Pharaoh DLMM (bin-based / Liquidity-Book model) on Avalanche.
 *
 * DLMM positions are ERC-1155: liquidity sits in discrete price BINS, each bin
 * a separate 1155 tokenId. A position = balances across many bins in one LBPair
 * (the pool contract). No position NFT, no custody transfer.
 *
 * Discovery (verified Oct 2026 against real USDC/p33 position, 45 bins):
 *   Alchemy NFT API getNFTsForOwner(contract = pool) → your bin tokenIds + balances.
 *   Group all owned 1155s by contractAddress, confirm each via DLMMFactory.isPool().
 *
 * Per-bin valuation:
 *   getBin(id) → (reserveX, reserveY); totalSupply(id) → total shares in bin.
 *   yourShare = yourBalance / totalSupply(id)
 *   yourX = share × reserveX (18-dec p33), yourY = share × reserveY (6-dec USDC)
 *   Sum across bins, price in USD via CoinGecko.
 *
 * Verified contracts:
 *   DLMMFactory 0xEb480050b016f6c6d45203D2346B68bDDDa23D4D  isPool(address)->bool
 *   Example pool 0x35FF620a2c44193260e7C3bd787F2e131223242E (USDC/p33)
 *   getTokenX=p33 (18dec), getTokenY=USDC (6dec), getActiveId, getBinStep (=25)
 *   active id reference = 2^23 = 8388608; price=(1+binStep/1e4)^(id-2^23)
 */

const DLMM_FACTORY = '0xEb480050b016f6c6d45203D2346B68bDDDa23D4D'
const ACTIVE_ID_REF = 8388608 // 2^23

const FACTORY_ABI = ['function isPool(address) view returns (bool)']
const PAIR_ABI = [
  'function getTokenX() view returns (address)',
  'function getTokenY() view returns (address)',
  'function getActiveId() view returns (uint24)',
  'function getBinStep() view returns (uint16)',
  'function getBin(uint24 id) view returns (uint128 binReserveX, uint128 binReserveY)',
  'function totalSupply(uint256 id) view returns (uint256)',
]
const ERC20_META_ABI = [
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
]

const ALCHEMY_NFT_BASE = alchemyBases(CHAINS.avalanche.rpc).nftV3

export interface DlmmBin {
  binId: number
  balance: bigint // the viewer's LB-token balance in this bin
}

export interface DlmmPosition {
  pool: string
  tokenX: string
  tokenY: string
  symbolX: string
  symbolY: string
  decimalsX: number
  decimalsY: number
  activeId: number
  binStep: number
  binIds: number[] // the viewer's bins
  binCount: number
  amountX: number // total token X across all bins (human units)
  amountY: number // total token Y
  valueXUsd: number | null
  valueYUsd: number | null
  valueUsd: number | null
  inRange: boolean // active bin is within the viewer's bin span
}

// token metadata cache (symbol/decimals never change)
const metaCache = new Map<string, { symbol: string; decimals: number }>()
async function tokenMeta(provider: ReturnType<typeof getProvider>, addr: string) {
  const key = addr.toLowerCase()
  if (metaCache.has(key)) return metaCache.get(key)!
  try {
    const c = new Contract(addr, ERC20_META_ABI, provider)
    const [symbol, decimals] = await Promise.all([c.symbol(), c.decimals()])
    const meta = { symbol: String(symbol), decimals: Number(decimals) }
    metaCache.set(key, meta)
    return meta
  } catch {
    const meta = { symbol: addr.slice(0, 6), decimals: 18 }
    metaCache.set(key, meta)
    return meta
  }
}

interface OwnedBinGroup {
  pool: string
  bins: DlmmBin[]
}

/**
 * Discover the viewer's DLMM positions: enumerate owned 1155s via Alchemy,
 * group by pool contract, keep contracts the DLMMFactory confirms as pools.
 */
async function discoverDlmmPools(wallet: string): Promise<OwnedBinGroup[]> {
  // Alchemy NFT API returns both 721 (CL) and 1155 (DLMM bins); we group by contract.
  const url = `${ALCHEMY_NFT_BASE}/getNFTsForOwner?owner=${wallet}&withMetadata=false&pageSize=100`
  const byPool = new Map<string, DlmmBin[]>()

  let pageKey: string | undefined
  // paginate (a wide position can exceed one page)
  do {
    const res = await fetch(pageKey ? `${url}&pageKey=${pageKey}` : url)
    if (!res.ok) break
    const data = (await res.json()) as {
      ownedNfts: { contractAddress: string; tokenId: string; balance: string }[]
      pageKey: string | null
    }
    for (const n of data.ownedNfts ?? []) {
      // DLMM bins are 1155 with huge balances; CL positions are 721 (balance "1").
      // We don't filter here — isPool() below is the authoritative DLMM check.
      const pool = n.contractAddress.toLowerCase()
      const bal = BigInt(n.balance)
      if (bal === 0n) continue
      if (!byPool.has(pool)) byPool.set(pool, [])
      byPool.get(pool)!.push({ binId: Number(n.tokenId), balance: bal })
    }
    pageKey = data.pageKey ?? undefined
  } while (pageKey)

  // confirm which contracts are real DLMM pools
  const provider = getProvider('avalanche')
  const factory = new Contract(DLMM_FACTORY, FACTORY_ABI, provider)
  const groups: OwnedBinGroup[] = []
  await Promise.all(
    [...byPool.entries()].map(async ([pool, bins]) => {
      try {
        if (await factory.isPool(pool)) groups.push({ pool, bins })
      } catch {
        /* not a DLMM pool / call failed — skip */
      }
    }),
  )
  return groups
}

/** Value one discovered DLMM position (a pool + the viewer's bins). */
async function valuePosition(group: OwnedBinGroup): Promise<DlmmPosition | null> {
  const provider = getProvider('avalanche')
  const pair = new Contract(group.pool, PAIR_ABI, provider)
  try {
    const [tokenX, tokenY, activeId, binStep] = await Promise.all([
      pair.getTokenX(),
      pair.getTokenY(),
      pair.getActiveId(),
      pair.getBinStep(),
    ])
    const [mx, my] = await Promise.all([
      tokenMeta(provider, tokenX),
      tokenMeta(provider, tokenY),
    ])

    // per-bin: your share × reserves.
    // MULTICALL (Phase 1): all getBin + totalSupply reads batched into ONE RPC
    // via Multicall3 — was 2×N calls, now 1. Math is byte-for-byte identical to
    // the prior per-call version (same per-bin Number() rounding, same sum).
    let rawX = 0
    let rawY = 0
    const pairIface = iface(PAIR_ABI)
    // interleave the two calls per bin so result[2k]=getBin, result[2k+1]=totalSupply
    const binCalls: Call[] = group.bins.flatMap((b) => [
      { target: group.pool, iface: pairIface, fn: 'getBin', args: [b.binId] },
      { target: group.pool, iface: pairIface, fn: 'totalSupply', args: [b.binId] },
    ])
    const binResults = await multicall3('avalanche', binCalls)
    for (let k = 0; k < group.bins.length; k++) {
      const b = group.bins[k]
      const binRes = binResults[2 * k]
      const supplyRes = binResults[2 * k + 1]
      if (!binRes.success || !supplyRes.success) continue // skip a bin that failed to read
      try {
        // getBin returns (binReserveX, binReserveY) — a Result tuple
        const binReserveX = BigInt(binRes.value[0])
        const binReserveY = BigInt(binRes.value[1])
        const total = BigInt(supplyRes.value)
        if (total === 0n) continue
        const shareX = (binReserveX * b.balance) / total
        const shareY = (binReserveY * b.balance) / total
        rawX += Number(shareX)
        rawY += Number(shareY)
      } catch {
        /* skip a bin that fails to decode */
      }
    }

    const amountX = rawX / 10 ** mx.decimals
    const amountY = rawY / 10 ** my.decimals

    const [priceX, priceY] = await Promise.all([
      getCurrentPrice('avalanche', tokenX),
      getCurrentPrice('avalanche', tokenY),
    ])
    const valueXUsd = priceX != null ? amountX * priceX : null
    const valueYUsd = priceY != null ? amountY * priceY : null
    const valueUsd =
      valueXUsd != null && valueYUsd != null ? valueXUsd + valueYUsd : null

    const binIds = group.bins.map((b) => b.binId).sort((a, b) => a - b)
    const activeNum = Number(activeId)
    const inRange = binIds.length > 0 && activeNum >= binIds[0] && activeNum <= binIds[binIds.length - 1]

    return {
      pool: group.pool,
      tokenX: tokenX.toLowerCase(),
      tokenY: tokenY.toLowerCase(),
      symbolX: mx.symbol,
      symbolY: my.symbol,
      decimalsX: mx.decimals,
      decimalsY: my.decimals,
      activeId: activeNum,
      binStep: Number(binStep),
      binIds,
      binCount: binIds.length,
      amountX,
      amountY,
      valueXUsd,
      valueYUsd,
      valueUsd,
      inRange,
    }
  } catch {
    return null
  }
}

/**
 * Fetch all the viewer's DLMM positions on Avalanche, valued in USD.
 * Never throws — failures degrade to fewer/no positions.
 */
export async function fetchDlmmPositions(
  wallet: string,
): Promise<{ positions: DlmmPosition[]; errors: string[] }> {
  const errors: string[] = []
  try {
    const groups = await discoverDlmmPools(wallet)
    const valued = await Promise.all(groups.map((g) => valuePosition(g)))
    return { positions: valued.filter((p): p is DlmmPosition => p !== null), errors }
  } catch (e) {
    errors.push(`DLMM read failed: ${(e as Error).message}`)
    return { positions: [], errors }
  }
}