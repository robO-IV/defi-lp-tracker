import axios, { AxiosError } from 'axios'
import { COINGECKO_ID_FALLBACK, CHAINS, type ChainKey } from '../config/contracts'
import { readEnv } from '../config/env'

/**
 * priceService — CoinGecko current + historical prices.
 *
 * Strategy (see research doc §5 in config/contracts.ts):
 *   1. Current prices:    /simple/token_price/{platform}?contract_addresses=…
 *   2. Historical prices: /coins/{platform}/contract/{addr}/market_chart/range
 *      (timestamp-based; avoids the symbol→id mapping problem)
 *   3. Fallback historical: /coins/{id}/history?date=DD-MM-YYYY via the
 *      symbol→id map for majors.
 *
 * Cache: in-memory Map + localStorage (historical prices never change, so we
 * persist them). Backoff: retries on HTTP 429 with exponential delay.
 */

// Base URL: defaults to the Vite dev proxy path '/cg-api' (unchanged for the app).
// A headless/non-browser context (the Pi fetcher) sets VITE_CG_BASE to the direct
// CoinGecko URL so the same code runs without the proxy. import.meta.env is read
// defensively so this file also loads under plain Node.
const CG = readEnv('VITE_CG_BASE') ?? '/cg-api'
const LS_KEY = 'lp-tracker:price-cache:v1'

const mem = new Map<string, number>()
// daily-series cache for correlation (keyed token+window+day; in-memory, refetched once
// per UTC day). Declared here with the forward type; DailyPrice is defined below.
const seriesMem = new Map<string, { ts: number; price: number }[]>()
// hydrate persisted historical prices
try {
  const stored = JSON.parse(localStorage.getItem(LS_KEY) ?? '{}') as Record<string, number>
  Object.entries(stored).forEach(([k, v]) => mem.set(k, v))
} catch {
  /* corrupt cache — ignore */
}
// current prices get a short TTL (they change); historical stays permanent in `mem`
const CUR_TTL_MS = 90_000
const memCur = new Map<string, { value: number; ts: number }>()

function getCachedCurrent(key: string): number | null {
  const hit = memCur.get(key)
  if (hit && Date.now() - hit.ts < CUR_TTL_MS) return hit.value
  return null
}
function setCachedCurrent(key: string, value: number) {
  memCur.set(key, { value, ts: Date.now() })
}

function persist(key: string, value: number) {
  mem.set(key, value)
  if (!key.startsWith('hist:')) return // only persist immutable historical points
  try {
    const stored = JSON.parse(localStorage.getItem(LS_KEY) ?? '{}')
    stored[key] = value
    localStorage.setItem(LS_KEY, JSON.stringify(stored))
  } catch {
    /* quota — fine, memory cache still works */
  }
}

async function cgGet<T>(path: string, params: Record<string, string>, attempt = 0): Promise<T> {
  try {
    const res = await axios.get(`${CG}${path}`, {
      params,
      timeout: 15_000,
    })
    return res.data as T
  } catch (e) {
    const err = e as AxiosError
    if (err.response?.status === 429 && attempt < 4) {
      const wait = 2 ** attempt * 1500 // 1.5s, 3s, 6s, 12s
      await new Promise((r) => setTimeout(r, wait))
      return cgGet<T>(path, params, attempt + 1)
    }
    throw e
  }
}

/**
 * Fetch many tokens' current prices in ONE call per platform and populate the
 * TTL cache. Subsequent getCurrentPrice() calls for these tokens become cache
 * hits — collapsing a per-token burst into a single request (avoids 429s).
 */
export async function primeCurrentPrices(chain: ChainKey, addresses: string[]): Promise<void> {
  const platform = CHAINS[chain].coingeckoPlatform
  const uncached = [...new Set(addresses.map((a) => a.toLowerCase()))].filter(
    (a) => getCachedCurrent(`cur:${platform}:${a}`) == null,
  )
  if (uncached.length === 0) return
  try {
    const data = await cgGet<Record<string, { usd?: number }>>(`/simple/token_price/${platform}`, {
      contract_addresses: uncached.join(','),
      vs_currencies: 'usd',
    })
    for (const addr of uncached) {
      const price = data[addr]?.usd
      if (price != null) setCachedCurrent(`cur:${platform}:${addr}`, price)
    }
  } catch {
    /* on failure, per-token getCurrentPrice calls still try individually */
  }
}

/** Current USD price for a token by contract address. Returns null if unknown to CG. */
export async function getCurrentPrice(
  chain: ChainKey,
  tokenAddress: string,
  forceFresh = false,   // ← new: skip the TTL cache, fetch live
): Promise<number | null> {
  const platform = CHAINS[chain].coingeckoPlatform
  const addr = tokenAddress.toLowerCase()
  const cacheKey = `cur:${platform}:${addr}`
  if (!forceFresh) {
    const cached = getCachedCurrent(cacheKey)
    if (cached != null) return cached
  }

  try {
    const data = await cgGet<Record<string, { usd?: number }>>(`/simple/token_price/${platform}`, {
      contract_addresses: addr,
      vs_currencies: 'usd',
    })
    const price = data[addr]?.usd ?? null
    if (price != null) setCachedCurrent(cacheKey, price)
    return price
  } catch {
    return null
  }
}
export function getCurrentPriceAge(chain: ChainKey, tokenAddress: string): number | null {
  const platform = CHAINS[chain].coingeckoPlatform
  const hit = memCur.get(`cur:${platform}:${tokenAddress.toLowerCase()}`)
  return hit ? Date.now() - hit.ts : null
}

/**
 * Historical USD price at a unix timestamp (seconds), by contract address.
 * Uses market_chart/range with a ±2h window and takes the nearest point.
 */
export async function getHistoricalPrice(
  chain: ChainKey,
  tokenAddress: string,
  timestamp: number,
  symbolForFallback?: string,
): Promise<number | null> {
  const platform = CHAINS[chain].coingeckoPlatform
  const addr = tokenAddress.toLowerCase()
  const cacheKey = `hist:${platform}:${addr}:${Math.floor(timestamp / 3600)}` // hour bucket
  if (mem.has(cacheKey)) return mem.get(cacheKey)!

  try {
    const data = await cgGet<{ prices: [number, number][] }>(
      `/coins/${platform}/contract/${addr}/market_chart/range`,
      { vs_currency: 'usd', from: String(timestamp - 7200), to: String(timestamp + 7200) },
    )
    if (data.prices?.length) {
      const targetMs = timestamp * 1000
      const nearest = data.prices.reduce((a, b) => (Math.abs(b[0] - targetMs) < Math.abs(a[0] - targetMs) ? b : a))
      persist(cacheKey, nearest[1])
      return nearest[1]
    }
  } catch {
    /* fall through to symbol-id fallback */
  }

  // Fallback: /coins/{id}/history?date=DD-MM-YYYY (00:00 UTC snapshot)
  const id = symbolForFallback ? COINGECKO_ID_FALLBACK[symbolForFallback.toUpperCase()] : undefined
  if (!id) return null
  try {
    const d = new Date(timestamp * 1000)
    const date = `${String(d.getUTCDate()).padStart(2, '0')}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${d.getUTCFullYear()}`
    const data = await cgGet<{ market_data?: { current_price?: { usd?: number } } }>(`/coins/${id}/history`, { date })
    const price = data.market_data?.current_price?.usd ?? null
    if (price != null) persist(cacheKey, price)
    return price
  } catch {
    return null
  }
}

/** One daily close: unix-seconds day-start + USD price. */
export interface DailyPrice { ts: number; price: number }

/**
 * getHistoricalPriceSeries — N days of daily USD closes for a token, for correlation.
 * One market_chart/range call over the window (CoinGecko returns hourly for ≤90d; we
 * downsample to ONE point per UTC day = the last point of each day). Cached per
 * token+window-day so repeated correlation computes don't re-fetch. Returns [] on
 * failure (caller treats as "no data" → correlation null). No symbol-id fallback here
 * (the range endpoint is the reliable path; a token without it simply won't score).
 */
export async function getHistoricalPriceSeries(
  chain: ChainKey,
  tokenAddress: string,
  days: number,
): Promise<DailyPrice[]> {
  const platform = CHAINS[chain].coingeckoPlatform
  const addr = tokenAddress.toLowerCase()
  const now = Math.floor(Date.now() / 1000)
  const from = now - days * 86400
  // cache key bucketed to the current UTC day so a day's series is fetched once
  const dayBucket = Math.floor(now / 86400)
  const cacheKey = `histseries:${platform}:${addr}:${days}:${dayBucket}`
  const cached = seriesMem.get(cacheKey)
  if (cached) return cached

  try {
    const data = await cgGet<{ prices: [number, number][] }>(
      `/coins/${platform}/contract/${addr}/market_chart/range`,
      { vs_currency: 'usd', from: String(from), to: String(now) },
    )
    if (!data.prices?.length) return []
    // downsample to one point per UTC day — keep the LAST price seen each day (close)
    const byDay = new Map<number, number>()
    for (const [ms, price] of data.prices) {
      const day = Math.floor(ms / 1000 / 86400)
      byDay.set(day, price) // later points overwrite → last = close
    }
    const series: DailyPrice[] = [...byDay.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([day, price]) => ({ ts: day * 86400, price }))
    seriesMem.set(cacheKey, series)
    return series
  } catch {
    return []
  }
}