import axios from 'axios'
import { Contract } from 'ethers'
import { getProvider } from './blockchainService'
import type { ChainKey } from '../config/contracts'
import type { Dex } from '../types/positions'
import type { PoolResult } from './poolSearchService'
import { fetchPharaohFees7d } from './pharaohFeesService'

/**
 * dexPaprikaService — pool discovery metrics from DexPaprika (by CoinPaprika),
 * used for dexes whose own subgraph lacks USD aggregates. Primary use: Pharaoh
 * CL on Avalanche, whose The Graph subgraph has no TVL/volume (lean Ramses
 * schema). DexPaprika independently indexes the on-chain events and adds a USD
 * price layer, so it gives real liquidity_usd + native 24h/7d/30d volume.
 *
 * Decision (Shape B, see project doc pharaoh-metrics-dexpaprika-research.md):
 * Uniswap stays on its authoritative subgraph; DexPaprika serves Pharaoh now and
 * is the DEFAULT for future dexes that lack a good rich subgraph. This service
 * is written (network, dexName)-parametric so adding a dex is a config line.
 *
 * Auth: key goes in the Authorization header as the RAW value (no "Bearer").
 * Keyless also works at lower limits. We call through a `/dexpaprika` dev proxy
 * (same pattern as `/cg-api`) so the key stays server-side and CORS is avoided —
 * see the Vite proxy note at the bottom.
 *
 * Verified schema (live response 2026-11-18): results[].{ id, dex_id, dex_name,
 * fee (literal %, nullable), volume_usd_24h/7d/30d, liquidity_usd, tokens[].id }.
 * tokens[] carries the token ADDRESS only — no symbol — so we resolve symbols
 * ourselves (majors map + on-chain symbol(), cached).
 */

// Base URL: a dev proxy path keeps the key out of the client bundle. If an env
// override is set (e.g. for a direct call in a trusted/local context), use it.
const DEXPAPRIKA_BASE =
    (import.meta.env.VITE_DEXPAPRIKA_BASE as string | undefined) ?? '/dexpaprika'
const DEXPAPRIKA_KEY = import.meta.env.VITE_DEXPAPRIKA_KEY as string | undefined

// ── DexPaprika → our dex identity mapping ──
// dexName is the API filter value; dex is our internal Dex union; chain is the
// DexPaprika network string. Parametric so future dexes slot in here.
interface DexPaprikaTarget {
    dex: Dex
    chain: ChainKey
    network: string // DexPaprika network id, e.g. 'avalanche'
    dexName: string // DexPaprika dex_name filter, e.g. 'pharaoh_v3'
}

const DEXPAPRIKA_TARGETS: DexPaprikaTarget[] = [
    { dex: 'pharaoh-cl', chain: 'avalanche', network: 'avalanche', dexName: 'pharaoh_v3' },
    // future: { dex: '…', chain: '…', network: '…', dexName: '…' },
]

export function dexPaprikaTargetFor(dex: Dex, chain: ChainKey): DexPaprikaTarget | null {
    return DEXPAPRIKA_TARGETS.find((t) => t.dex === dex && t.chain === chain) ?? null
}

/** Does DexPaprika serve this (dex, chain)? */
export function dexPaprikaSupports(dex: Dex, chain: ChainKey): boolean {
    return dexPaprikaTargetFor(dex, chain) != null
}

/** All (dex, chain) combos DexPaprika serves — for the UI selector union. */
export function dexPaprikaChains(): { dex: Dex; chain: ChainKey }[] {
    return DEXPAPRIKA_TARGETS.map((t) => ({ dex: t.dex, chain: t.chain }))
}

// ── raw response shape (only the fields we use) ──
interface RawToken {
    id: string // token ADDRESS
}
interface RawPool {
    id: string // POOL ADDRESS
    dex_id?: string
    dex_name?: string
    chain?: string
    fee?: number | null // LITERAL PERCENT (0.05 = 0.05%); nullable
    volume_usd_24h?: number | null
    volume_usd_7d?: number | null
    volume_usd_30d?: number | null
    liquidity_usd?: number | null
    tokens?: RawToken[]
}
interface SearchResponse {
    results?: RawPool[]
}

async function dpGet(network: string, params: Record<string, string | number>): Promise<RawPool[]> {
    const headers: Record<string, string> = {}
    if (DEXPAPRIKA_KEY) headers['Authorization'] = DEXPAPRIKA_KEY // RAW value, no scheme word
    const res = await axios.get<SearchResponse>(
        `${DEXPAPRIKA_BASE}/networks/${network}/pools/search`,
        { params, headers, timeout: 20_000 },
    )
    return res.data.results ?? []
}

// ── token symbol resolution ──────────────────────────────────────────────────
// DexPaprika gives token addresses only. Seed the majors so the common pairs are
// instant and offline; fall back to an on-chain symbol() read (cached) for the
// long tail. Addresses are lowercased canonical Avalanche addresses.
const MAJORS: Record<string, string> = {
    '0xb31f66aa3c1e785363f0875a1b74e27b85fd66c7': 'WAVAX',
    '0xb97ef9ef8734c71904d8002f8b6bc66dd9c48a6e': 'USDC',
    '0x9702230a8ea53601f5cd2dc00fdbc13d4df4a8c7': 'USDT',
    '0x49d5c2bdffac6ce2bfdb6640f4f80f226bc10bab': 'WETH.e',
    '0x152b9d0fdc40c096757f570a51e494bd4b943e50': 'BTC.b',
    '0xd586e7f844cea2f87f50152665bcbc2c279d8d70': 'DAI.e',
    '0xaaab9d12a30504559b0c5a9a5977fee4a6081c6b': 'PHAR',
}

const ERC20_SYMBOL_ABI = ['function symbol() view returns (string)']
const symbolCache = new Map<string, string>() // addrLower → symbol (seeded from MAJORS)
for (const [addr, sym] of Object.entries(MAJORS)) symbolCache.set(addr, sym)

async function resolveSymbol(chain: ChainKey, address: string): Promise<string> {
    const key = address.toLowerCase()
    const hit = symbolCache.get(key)
    if (hit) return hit
    try {
        const c = new Contract(address, ERC20_SYMBOL_ABI, getProvider(chain))
        const sym = String(await c.symbol())
        symbolCache.set(key, sym)
        return sym
    } catch {
        // last resort: short address so the row still renders
        const short = `${address.slice(0, 6)}…`
        symbolCache.set(key, short)
        return short
    }
}

// resolve a batch of addresses, deduped, in parallel (cached hits are free)
async function resolveSymbols(chain: ChainKey, addresses: string[]): Promise<Map<string, string>> {
    const unique = [...new Set(addresses.map((a) => a.toLowerCase()))]
    const out = new Map<string, string>()
    await Promise.all(
        unique.map(async (a) => out.set(a, await resolveSymbol(chain, a))),
    )
    return out
}

// ── mapping ──────────────────────────────────────────────────────────────────
// fee is a literal percent (0.05 = 0.05%). Our feeTier is hundredths-of-a-bip
// (3000 = 0.30%), so feeTier = round(fee * 10000). null fee → 0 (renders "0%").
function feeToTier(fee: number | null | undefined): number {
    if (fee == null) return 0
    return Math.round(fee * 10000)
}

/**
 * Search/browse Pharaoh (or any DexPaprika-served dex) pools for a dex+chain.
 *
 * IMPORTANT: the `/networks/{network}/pools/search` endpoint is a LISTING/SORTING
 * route — it does NOT honor a token `query` param (that silently returned top
 * pools regardless of search). The global `/search` endpoint filters by token but
 * its pool objects lack liquidity_usd + windowed volume. So we fetch the top ~100
 * pools (already volume-sorted, full metrics) and filter by token CLIENT-SIDE —
 * the same pattern the Uniswap subgraph path uses. Keeps full TVL + 24h/7d/30d
 * volume on every row, consistent with the browse view.
 *  - query empty → top pools by volume
 *  - query set → those top pools whose token0/token1 symbol or address matches
 * Limitation: only finds tokens within the top ~100 pools by volume (fine for a
 * discovery tool; the long tail is reachable by pasting a pool address/plan).
 */
export async function searchPoolsDexPaprika(
    dex: Dex,
    chain: ChainKey,
    query = '',
    limit = 25,
): Promise<PoolResult[]> {
    const t = dexPaprikaTargetFor(dex, chain)
    if (!t) return []

    // Always fetch the top set (no query param — the endpoint ignores it). When a
    // query is present we over-fetch the full 100 so client-side filtering has the
    // widest pool to match against; otherwise just what we'll show.
    const raws = await dpGet(t.network, {
        dex_name: t.dexName,
        limit: query ? 100 : Math.min(100, Math.max(1, limit)),
    })
    if (raws.length === 0) return []

    // collect all token addresses, resolve symbols once (needed before filtering)
    const addrs: string[] = []
    for (const r of raws) {
        const toks = r.tokens ?? []
        if (toks[0]?.id) addrs.push(toks[0].id)
        if (toks[1]?.id) addrs.push(toks[1].id)
    }
    const symbols = await resolveSymbols(t.chain, addrs)
    const sym = (addr: string | undefined) =>
        addr ? (symbols.get(addr.toLowerCase()) ?? `${addr.slice(0, 6)}…`) : '—'

    let results: PoolResult[] = raws
        .filter((r) => (r.tokens?.length ?? 0) >= 2) // need both tokens to label a pair
        .map((r) => {
            const t0 = r.tokens![0]
            const t1 = r.tokens![1]
            return {
                address: r.id,
                chain: t.chain,
                dex: t.dex,
                token0: { address: t0.id, symbol: sym(t0.id) },
                token1: { address: t1.id, symbol: sym(t1.id) },
                feeTier: feeToTier(r.fee),
                tvlUsd: r.liquidity_usd ?? null,
                volumeUsd: null, // DexPaprika has no single "cumulative" figure; windows below
                vol24hUsd: r.volume_usd_24h ?? null,
                vol7dUsd: r.volume_usd_7d ?? null,
                vol30dUsd: r.volume_usd_30d ?? null,
                liquidity: '', // raw L1 liquidity not provided; not needed (we have TVL)
                feesUsd7d: null, // enriched separately via pharaohFeesService (realized fees)
            }
        })

    // CLIENT-SIDE token filter (symbol substring OR exact address) — the endpoint
    // can't do it, so we do it here against the resolved symbols.
    if (query) {
        const ql = query.toLowerCase()
        results = results.filter(
            (r) =>
                r.token0.symbol.toLowerCase().includes(ql) ||
                r.token1.symbol.toLowerCase().includes(ql) ||
                r.token0.address.toLowerCase() === ql ||
                r.token1.address.toLowerCase() === ql,
        )
    }

    results = results.slice(0, limit)

    // Enrich Pharaoh pools with REALIZED trailing-7d fees from the kingdom indexer,
    // so fee-yield reflects dynamic fees instead of the base tier. Best-effort: on
    // failure the fees stay null and the UI falls back to the estimate.
    if (t.dex === 'pharaoh-cl' && results.length) {
        try {
            const fees = await fetchPharaohFees7d(results.map((r) => r.address))
            for (const r of results) {
                const f = fees.get(r.address.toLowerCase())
                if (f != null) r.feesUsd7d = f
            }
        } catch { /* leave feesUsd7d null → estimate */ }
    }

    return results
}

/*
 * ── Vite proxy to add (vite.config.ts), mirroring the CoinGecko `/cg-api` proxy:
 *
 *   server: {
 *     proxy: {
 *       '/dexpaprika': {
 *         target: 'https://api.dexpaprika.com',
 *         changeOrigin: true,
 *         rewrite: (p) => p.replace(/^\/dexpaprika/, ''),
 *       },
 *     },
 *   }
 *
 * Then set in .env:  VITE_DEXPAPRIKA_KEY=api_yourkey   (optional; keyless works)
 * The key is sent only from the dev server to DexPaprika, never in the bundle.
 * (For a deployed public build, proxy server-side instead — see project doc.)
 */