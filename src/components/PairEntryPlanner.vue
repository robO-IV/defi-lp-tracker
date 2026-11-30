<script setup lang="ts">
import { ref, computed, watch, onMounted } from 'vue'
import type { ChainKey } from '../config/contracts'
import { getPoolMeta, type PoolMeta } from '../services/blockchainService'
import { getCurrentPrice, getCurrentPriceAge } from '../services/priceService'
import { requiredSplit, humanPriceToTick, tickToHumanPrice } from '../services/clEntryMath'
import { usePositionsStore } from '../stores/positionsStore'
import { usePositionHistoryStore } from '../stores/positionHistoryStore'
import { fetchPoolMetrics, type PoolResult } from '../services/poolSearchService'
import { feeYieldAprOf } from '../services/feeYield'
import {
    classifyPair, pairTypeInfo, type PairType,
    divergenceLossFromPrices, totalPnl, pnlAttribution,
    daysToRecover, fmtRecoverTime,
} from '../services/rebalanceMath'
import PlannerRangeBar from './PlannerRangeBar.vue'

/**
 * PairEntryPlanner — plan a CL entry: set a target position (ratio + $ in
 * Beginner, or a price range in Custom), say what you hold (one/both pair tokens
 * and/or an optional 3rd token), and get the trade(s) to reach it, with $/tick
 * and range width. Pure math; reads a pool once; prices from the price service.
 * State persists across tab navigation. No position reads beyond the pool
 * dropdown convenience.
 */

const positions = usePositionsStore()
const history = usePositionHistoryStore()
const LS_KEY = 'lp:entryPlanner:v1'

// ── pool selection ──
const chain = ref<ChainKey>('avalanche')
const poolAddress = ref('')
const meta = ref<PoolMeta | null>(null)
const loading = ref(false)
const loadError = ref('')
// the loaded pool's rich metrics (TVL + windowed volume + realized 7d fees),
// for the PROJECTED fee-yield APR that feeds days-to-recover. Best-effort and
// async — null until it resolves (or if the pool isn't found in metrics).
const poolMetrics = ref<PoolResult | null>(null)

// fee tier formatter — fee() is hundredths-of-a-bip (10000 = 1%, 3000 = 0.3%,
// 500 = 0.05%, 100 = 0.01%). Adaptive decimals so small tiers never show 0.00%.
function fmtFeeTier(ft: number): string {
    const pct = ft / 10000
    if (pct === 0) return '0%'
    const decimals = pct >= 1 ? 2 : pct >= 0.1 ? 2 : pct >= 0.01 ? 3 : 4
    return pct.toFixed(decimals).replace(/\.?0+$/, '') + '%'
}

// known pools from the user's own positions (convenience dropdown)
const knownPools = computed(() => {
    const m = new Map<string, { chain: ChainKey; address: string; label: string }>()
    for (const p of positions.positions) {
        const key = `${p.chain}:${p.pool.address.toLowerCase()}`
        if (!m.has(key)) m.set(key, {
            chain: p.chain, address: p.pool.address,
            label: `${p.pool.token0.symbol}/${p.pool.token1.symbol} (${fmtFeeTier(p.pool.feeTier)})`,
        })
    }
    return [...m.values()]
})
function pickKnownPool(e: Event) {
    const v = (e.target as HTMLSelectElement).value
    if (!v) return
    const [c, addr] = v.split('|')
    chain.value = c as ChainKey
    poolAddress.value = addr
    loadPool()
}

async function loadPool() {
    loadError.value = ''
    meta.value = null
    poolMetrics.value = null
    if (!poolAddress.value.trim()) { loadError.value = 'Enter a pool address.'; return }
    loading.value = true
    try {
        meta.value = await getPoolMeta(chain.value, poolAddress.value.trim())
        await refreshPrice()
        if (currentPrice.value && !lowerPrice.value) {
            lowerPrice.value = (currentPrice.value * 0.9).toPrecision(6)
            upperPrice.value = (currentPrice.value * 1.1).toPrecision(6)
        }
        saveState()
        // fire-and-forget: fetch the pool's realized yield for days-to-recover. Don't
        // block the load or fail it — a missing projection just hides that column.
        void fetchPoolMetricsForLoaded()
    } catch (e) {
        loadError.value = (e as Error).message
    } finally {
        loading.value = false
    }
}
async function fetchPoolMetricsForLoaded() {
    const m = meta.value
    if (!m) return
    try {
        poolMetrics.value = await fetchPoolMetrics(chain.value, m.pool, m.symbol0)
    } catch {
        poolMetrics.value = null
    }
}

// ── price (token1 per token0, human) ──
const livePrice = ref<number | null>(null)
const priceOverride = ref('')
const priceWasFresh = ref(false)
const priceAgeMs = ref<number | null>(null)

async function refreshPrice(forceFresh = false) {
    if (!meta.value) return
    const [p0, p1] = await Promise.all([
        getCurrentPrice(chain.value, meta.value.token0, forceFresh),
        getCurrentPrice(chain.value, meta.value.token1, forceFresh),
    ])
    if (p0 != null && p1 != null && p1 > 0) {
        livePrice.value = p0 / p1
        priceWasFresh.value = forceFresh
        const a0 = getCurrentPriceAge(chain.value, meta.value.token0)
        const a1 = getCurrentPriceAge(chain.value, meta.value.token1)
        priceAgeMs.value = forceFresh ? 0 : Math.max(a0 ?? 0, a1 ?? 0)
    }
}
const priceFreshness = computed(() => {
    if (priceAgeMs.value == null) return ''
    if (priceWasFresh.value || priceAgeMs.value < 2000) return 'fresh just now'
    const s = Math.round(priceAgeMs.value / 1000)
    return s < 90 ? `cached ${s}s ago` : `cached ${Math.round(s / 60)}m ago`
})
const currentPrice = computed<number | null>(() => {
    const o = parseFloat(priceOverride.value)
    if (!Number.isNaN(o) && o > 0) return o
    return livePrice.value
})

// ── denomination toggle ──
const inverted = ref(false)
const dispPrice = (p: number | null) => {
    if (p == null) return '—'
    const v = inverted.value ? 1 / p : p
    return v >= 1000 ? v.toLocaleString('en-US', { maximumFractionDigits: 0 }) : v.toPrecision(6)
}
const priceUnit = computed(() =>
    meta.value
        ? (inverted.value ? `${meta.value.symbol0} per ${meta.value.symbol1}` : `${meta.value.symbol1} per ${meta.value.symbol0}`)
        : '',
)

// ── mode + inputs ──
const mode = ref<'beginner' | 'custom'>('beginner')
// holdings: pair tokens + optional 3rd token
const have0 = ref('')
const have1 = ref('')
const cashUsd = ref('')         // plain $ cash on hand (assumed stable), swappable into the pair
// beginner target
const targetPct0 = ref('50')   // target % value in token0
const targetUsd = ref('')      // total $ to deploy. blank = anchor on holdings (entry)
// true while targetUsd holds the exit-prefilled value (not a user override). Lets
// the rebalance prefill update/clear itself without clobbering a typed value.
const targetUsdAutoset = ref(false)
// custom range
const lowerPrice = ref('')
const upperPrice = ref('')

// token USD prices
const usd0 = ref<number | null>(null)
const usd1 = ref<number | null>(null)
watch(meta, async (m) => {
    if (!m) return
        ;[usd0.value, usd1.value] = await Promise.all([
            getCurrentPrice(chain.value, m.token0),
            getCurrentPrice(chain.value, m.token1),
        ])
})
const n = (s: string) => { const v = parseFloat(s); return Number.isNaN(v) ? 0 : v }

// ── total deployable $ = value of held pair tokens + plain cash ──
const heldUsd = computed(() => {
    let sum = n(cashUsd.value) // cash counts at face value
    // effective held = typed holdings + any exited-position tokens (rebalance)
    if (usd0.value != null) sum += effectiveHeld0.value * usd0.value
    if (usd1.value != null) sum += effectiveHeld1.value * usd1.value
    return sum
})

// Baseline position size when NO deploy-$ target is set. TWO modes:
//
// ENTRY (nothing being exited) — ANCHOR ON HELD TOKENS: size so your held
// token(s) stay put and you only BUY the complementary side (the "1 WAVAX → buy
// PHAR" one-buy entry, never selling what you hold). Smallest deploy that doesn't
// require a sell: max over held sides of heldUsd_i / frac_i.
//
// REBALANCE (exiting ≥1 position) — DEPLOY THE EXIT VALUE: the exited capital IS
// the capital for the new position, so the total is exactly what you pulled out
// (exitedUsd), NOT your full available value. Cash and sidelined tokens do NOT
// grow the position; they only FUND the rebalance buys (redirecting them away
// from selling the exited token) via the cash-first trade math below. This is
// why targetUsd is prefilled with exitedUsd on exit (overridable) — adding cash
// then shrinks the sell to zero without inflating the deposit. Clearing the box
// falls back here to the exit value for the same reason.
const baselineDeployUsd = computed(() => {
    if (!split.value || usd0.value == null || usd1.value == null) return heldUsd.value

    // rebalance: deploy exactly the exited value (sell the over-held exited token
    // down to the ratio, or fund the buy from cash first — never grow the total)
    if (anyExiting.value) return exitedUsd.value

    // entry: anchor on holdings, never sell
    const heldUsd0 = effectiveHeld0.value * usd0.value
    const heldUsd1 = effectiveHeld1.value * usd1.value
    const f0 = split.value.frac0, f1 = split.value.frac1
    let floor = 0
    if (heldUsd0 > 0 && f0 > 0) floor = Math.max(floor, heldUsd0 / f0)
    if (heldUsd1 > 0 && f1 > 0) floor = Math.max(floor, heldUsd1 / f1)
    if (floor <= 0) return n(cashUsd.value)
    return floor
})

// deploy total: explicit target (the "deploy this much / max-out" control, now in
// BOTH modes) if set, else the held-anchored baseline.
const deployUsd = computed(() => {
    const t = n(targetUsd.value)
    return t > 0 ? t : baselineDeployUsd.value
})

// ── the target split ──
// In CL the token ratio is PHYSICALLY a function of the range vs. current price,
// so whenever a range is set the split is DERIVED from it (requiredSplit) — in
// BOTH modes. This keeps the bar, the ratio, and the trades consistent.
// Beginner without a range yet falls back to the manual target %.
const hasRange = computed(() => {
    const pa = n(lowerPrice.value), pb = n(upperPrice.value)
    return pa > 0 && pb > 0 && pa !== pb
})
const split = computed(() => {
    const p = currentPrice.value
    if (p == null) return null
    // a range (set directly or via a width preset) always drives the split
    if (hasRange.value) {
        const pa = n(lowerPrice.value), pb = n(upperPrice.value)
        const s = requiredSplit(p, pa, pb)
        return { ...s, source: 'range' as const }
    }
    // beginner, no range yet → manual target % (so trades show before a width pick)
    if (mode.value === 'beginner') {
        const f0 = Math.min(1, Math.max(0, n(targetPct0.value) / 100))
        return { frac0: f0, frac1: 1 - f0, source: 'target' as const }
    }
    return null
})

// ── result: target amounts + cash-first trades to reach them from holdings ──
// Trade rule (agreed): CASH FIRST, then SELL as fallback, never sell a token the
// position doesn't need. Buys are funded by cash; a held token is sold only when
// cash can't cover the remaining buys. Each trade is shown in token amount + USD.
const result = computed(() => {
    if (!split.value || usd0.value == null || usd1.value == null || usd0.value <= 0 || usd1.value <= 0) return null
    const totalUsd = deployUsd.value
    if (totalUsd <= 0) return null

    const p0 = usd0.value, p1 = usd1.value
    // target USD/amount in each token
    const targetUsd0 = totalUsd * split.value.frac0
    const targetUsd1 = totalUsd * split.value.frac1
    const target0 = targetUsd0 / p0
    const target1 = targetUsd1 / p1
    // held pair-token amounts + their USD value (effective = typed + exited tokens)
    const held0 = effectiveHeld0.value
    const held1 = effectiveHeld1.value
    const heldUsd0 = held0 * p0
    const heldUsd1 = held1 * p1
    const cash = n(cashUsd.value)

    // USD delta per token: + = need to BUY this much, − = hold excess
    const dUsd0 = targetUsd0 - heldUsd0
    const dUsd1 = targetUsd1 - heldUsd1
    const buyUsdTotal = Math.max(0, dUsd0) + Math.max(0, dUsd1)
    const excessUsdTotal = Math.max(0, -dUsd0) + Math.max(0, -dUsd1) // held above target

    // cash-first: cash covers buys; only the SHORTFALL (buys cash can't cover) is
    // funded by selling the excess token. Excess beyond that shortfall is KEPT.
    const cashForBuys = Math.min(cash, buyUsdTotal)
    const buyFundedBySell = Math.max(0, buyUsdTotal - cashForBuys)
    const cashLeftover = Math.max(0, cash - buyUsdTotal)
    // the amount of excess we actually sell = only what's needed to fund buys
    const sellUsdNeeded = Math.min(excessUsdTotal, buyFundedBySell)
    const keptExcessUsd = Math.max(0, excessUsdTotal - sellUsdNeeded)
    const noSellNeeded = sellUsdNeeded <= 1e-6

    // per-token trade list (token amount + USD). Buys funded by cash first; a sell
    // appears ONLY for the portion of excess needed to cover unfunded buys.
    type Trade = { token: 0 | 1; symbol: string; side: 'buy' | 'sell'; amount: number; usd: number }
    const trades: Trade[] = []
    // buys (each short token)
    if (dUsd0 > 1e-6) trades.push({ token: 0, symbol: meta.value?.symbol0 ?? '', side: 'buy', amount: dUsd0 / p0, usd: dUsd0 })
    if (dUsd1 > 1e-6) trades.push({ token: 1, symbol: meta.value?.symbol1 ?? '', side: 'buy', amount: dUsd1 / p1, usd: dUsd1 })
    // sell only the needed slice of the excess token (if any). Pick whichever token
    // is in excess (at most one side is, given a two-token split).
    if (sellUsdNeeded > 1e-6) {
        if (-dUsd0 > 1e-6) trades.push({ token: 0, symbol: meta.value?.symbol0 ?? '', side: 'sell', amount: sellUsdNeeded / p0, usd: sellUsdNeeded })
        else if (-dUsd1 > 1e-6) trades.push({ token: 1, symbol: meta.value?.symbol1 ?? '', side: 'sell', amount: sellUsdNeeded / p1, usd: sellUsdNeeded })
    }

    // which symbol holds the kept excess (for the note)
    const excessSymbol = -dUsd0 > 1e-6 ? (meta.value?.symbol0 ?? '') : (meta.value?.symbol1 ?? '')

    return {
        totalUsd, targetUsd0, targetUsd1, target0, target1, held0, held1,
        need0: target0 - held0, need1: target1 - held1, // legacy
        trades, cash, cashForBuys, buyFundedBySell, cashLeftover,
        noSellNeeded, keptExcessUsd, excessSymbol, buyUsdTotal,
    }
})

// ── custom: $/tick + range width ──
const tickRange = computed(() => {
    if (!meta.value) return null
    const pa = n(lowerPrice.value), pb = n(upperPrice.value)
    if (pa <= 0 || pb <= 0) return null
    const tLo = humanPriceToTick(pa, meta.value.decimals0, meta.value.decimals1)
    const tHi = humanPriceToTick(pb, meta.value.decimals0, meta.value.decimals1)
    return { tLo: Math.min(tLo, tHi), tHi: Math.max(tLo, tHi) }
})
const perTick = computed(() => {
    // mode-agnostic: works whenever there's a sized result AND a range. Beginner
    // gains a range via the width presets, so $/tick (and the overlay) work there.
    if (!result.value || !tickRange.value) return null
    const span = tickRange.value.tHi - tickRange.value.tLo
    if (span <= 0) return null
    return result.value.totalUsd / span
})
const widthPct = computed(() => {
    const pa = n(lowerPrice.value), pb = n(upperPrice.value)
    const lo = Math.min(pa, pb), hi = Math.max(pa, pb)
    if (lo <= 0 || hi <= lo) return null
    return (hi / lo - 1) * 100   // intrinsic width (upper/lower−1), matches the ladder
})
// The SAME range, expressed as ± from current price (how the presets think). This
// reconciles "±25%" preset with the "66.7% width" metric — they're one range.
// Reported as the mean of the two side distances (symmetric for a centered band,
// and honest for a skewed one).
const pctFromCurrent = computed(() => {
    const p = currentPrice.value
    if (p == null) return null
    const pa = n(lowerPrice.value), pb = n(upperPrice.value)
    const lo = Math.min(pa, pb), hi = Math.max(pa, pb)
    if (lo <= 0 || hi <= lo || p <= 0) return null
    const down = (1 - lo / p) * 100 // how far below current the lower bound is
    const up = (hi / p - 1) * 100   // how far above current the upper bound is
    return { down, up, symmetric: Math.abs(down - up) < 0.6 }
})
// ── quick-width presets (±% around current price) — both modes ──
// Beginner uses these to GET a range at all (centered on current price); Custom
// uses them as a shortcut over typing. Snapped to the pool's tick spacing so the
// bounds land on valid tick boundaries.
const WIDTH_PRESETS = [1, 5, 10, 25] // ± percent
// compute the tick-snapped bounds a given ±% preset would produce (pure)
function presetBounds(pct: number): { lo: string; hi: string } | null {
    const p = currentPrice.value
    if (p == null || !meta.value) return null
    const spacing = meta.value.tickSpacing || 1
    const d0 = meta.value.decimals0, d1 = meta.value.decimals1
    const snap = (price: number, dir: 'down' | 'up') => {
        const t = humanPriceToTick(price, d0, d1)
        return dir === 'down' ? Math.floor(t / spacing) * spacing : Math.ceil(t / spacing) * spacing
    }
    const tLo = snap(p * (1 - pct / 100), 'down')
    const tHi = snap(p * (1 + pct / 100), 'up')
    return { lo: tickToHumanPrice(tLo, d0, d1).toPrecision(6), hi: tickToHumanPrice(tHi, d0, d1).toPrecision(6) }
}
function applyWidthPreset(pct: number) {
    const b = presetBounds(pct)
    if (!b) return
    lowerPrice.value = b.lo
    upperPrice.value = b.hi
}
// Active preset is DERIVED from the current bounds (not a stored flag), so it
// highlights correctly on the first click and clears itself the moment a bound
// is edited to anything that no longer matches a preset. No watcher race.
const activePreset = computed<number | null>(() => {
    const lo = n(lowerPrice.value), hi = n(upperPrice.value)
    if (lo <= 0 || hi <= 0) return null
    for (const pct of WIDTH_PRESETS) {
        const b = presetBounds(pct)
        if (b && Math.abs(n(b.lo) - lo) < 1e-9 && Math.abs(n(b.hi) - hi) < 1e-9) return pct
    }
    return null
})

const rangePos = computed(() => {
    if (currentPrice.value == null) return null
    const pa = n(lowerPrice.value), pb = n(upperPrice.value)
    const lo = Math.min(pa, pb), hi = Math.max(pa, pb)
    if (lo <= 0 || hi <= lo) return null
    const f = (Math.log(currentPrice.value) - Math.log(lo)) / (Math.log(hi) - Math.log(lo))
    return Math.min(1, Math.max(0, f))
})

// ── tick-aware step for the range inputs (click up/down moves by ~1 tick) ──
// one tick ≈ 0.01% price move; step by tickSpacing to land on valid boundaries.
const priceStep = computed(() => {
    if (!meta.value || !currentPrice.value) return 'any'
    const spacing = meta.value.tickSpacing || 1
    // Δprice for `spacing` ticks at the current price ≈ price × ((1.0001^spacing) − 1)
    const step = currentPrice.value * (Math.pow(1.0001, spacing) - 1)
    return step > 0 ? step.toPrecision(3) : 'any'
})

// ── formatters ──
const fmtUsd = (nn: number | null) =>
    nn == null ? '—' : nn.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 2 })
const fmtAmt = (nn: number) => Math.abs(nn).toLocaleString('en-US', { maximumFractionDigits: Math.abs(nn) >= 100 ? 2 : 6 })
const fmtPct = (f: number) => (f * 100).toFixed(1) + '%'
const abs = (x: number) => Math.abs(x)
const lowerNum = computed(() => n(lowerPrice.value))
const upperNum = computed(() => n(upperPrice.value))

// held-$ equivalents under the inputs
const have0Usd = computed(() => usd0.value != null ? n(have0.value) * usd0.value : null)
const have1Usd = computed(() => usd1.value != null ? n(have1.value) * usd1.value : null)
const cashNum = computed(() => n(cashUsd.value))

// ── position overlay (optional) — see the planned range against existing ──
// Toggle, OFF by default. Shows the user's existing positions of the SAME PAIR
// (any dex/fee), flagging the exact pool being planned, with the prospective
// range as a dashed row. Reuses PairRangeBar.
const showPositions = ref(false)
// same-pair positions: match on the loaded pool's token symbols (order-agnostic)
const samePairPositions = computed(() => {
    if (!meta.value) return []
    const a = meta.value.symbol0.toLowerCase()
    const b = meta.value.symbol1.toLowerCase()
    const pairKey = [a, b].sort().join('/')
    return positions.positions.filter((p) => {
        if (p.chain !== chain.value) return false
        const k = [p.pool.token0.symbol.toLowerCase(), p.pool.token1.symbol.toLowerCase()].sort().join('/')
        return k === pairKey
    })
})
// prospective entry for the bar, built from the custom-mode tick range + pool meta
const prospectiveEntry = computed(() => {
    if (!meta.value || !tickRange.value) return null
    return {
        tickLower: tickRange.value.tLo,
        tickUpper: tickRange.value.tHi,
        currentTick: meta.value.currentTick,
        decimals0: meta.value.decimals0,
        decimals1: meta.value.decimals1,
        perTickUsd: perTick.value, // the planned position's $/tick (null until sized)
    }
})
// the bar is useful when there's a prospective range (overlay's whole point)
const canOverlay = computed(() => !!prospectiveEntry.value)

// ── REBALANCE: exit selected positions to fund the new one (phase 1) ──
// Checked positions' current TOKEN amounts become funding — added to the typed
// holdings — flowing into the same cash-first trade math toward the new ratio.
const exitIds = ref<Set<string>>(new Set())
function toggleExit(id: string) {
    const next = new Set(exitIds.value)
    next.has(id) ? next.delete(id) : next.add(id)
    exitIds.value = next
}
// clear exits when the loaded pool changes (positions may differ)
watch([poolAddress, chain], () => { exitIds.value = new Set() })

// token amounts an exited position returns, mapped to the LOADED pool's
// token0/token1 orientation (a same-pair position may have them swapped).
function exitedAmountsFor(p: typeof positions.positions[number]): { amt0: number; amt1: number } {
    if (!meta.value) return { amt0: 0, amt1: 0 }
    const v0 = p.currentValue0Usd ?? 0
    const v1 = p.currentValue1Usd ?? 0
    const price0 = usd0.value ?? 0
    const price1 = usd1.value ?? 0
    // the position's token0 — does it match the loaded pool's token0?
    const sameOrient = p.pool.token0.symbol.toLowerCase() === meta.value.symbol0.toLowerCase()
    const usdForLoaded0 = sameOrient ? v0 : v1
    const usdForLoaded1 = sameOrient ? v1 : v0
    return {
        amt0: price0 > 0 ? usdForLoaded0 / price0 : 0,
        amt1: price1 > 0 ? usdForLoaded1 / price1 : 0,
    }
}
// total token amounts coming from all exited positions
const exitedTokens = computed(() => {
    let amt0 = 0, amt1 = 0
    for (const p of samePairPositions.value) {
        if (!exitIds.value.has(p.id)) continue
        const e = exitedAmountsFor(p)
        amt0 += e.amt0; amt1 += e.amt1
    }
    return { amt0, amt1 }
})
const exitedUsd = computed(() => {
    const p0 = usd0.value ?? 0, p1 = usd1.value ?? 0
    return exitedTokens.value.amt0 * p0 + exitedTokens.value.amt1 * p1
})
const anyExiting = computed(() => exitIds.value.size > 0)

// EFFECTIVE held amounts = typed holdings + exited position tokens. The trade
// math (result), heldUsd, and baseline all read these so exit capital flows in.
const effectiveHeld0 = computed(() => n(have0.value) + exitedTokens.value.amt0)
const effectiveHeld1 = computed(() => n(have1.value) + exitedTokens.value.amt1)

// PREFILL the deploy-$ box with the exit value when positions are exited, so the
// exit amount BECOMES the target deposit (Rob's "pull all axis together"). It's
// overridable: once the user types their own value we stop auto-updating it, and
// when all exits clear we remove only the auto-value (a typed override is kept).
// With targetUsd = exitedUsd, cash no longer grows the deposit — it funds buys
// via the cash-first math, shrinking the exited-token sell toward zero.
watch([exitedUsd, anyExiting], ([usd, exiting]) => {
    if (exiting) {
        // keep in sync with the exit value unless the user has overridden it
        if (targetUsdAutoset.value || targetUsd.value === '') {
            targetUsd.value = usd > 0 ? usd.toFixed(2) : ''
            targetUsdAutoset.value = true
        }
    } else if (targetUsdAutoset.value) {
        // exits cleared and the box still holds our auto-value → restore entry mode
        targetUsd.value = ''
        targetUsdAutoset.value = false
    }
})
// a manual edit to the deploy box drops the auto-flag so we stop overwriting it
watch(targetUsd, (v) => {
    if (!targetUsdAutoset.value) return
    // if the new value no longer equals the exit prefill, the user typed it
    const prefill = exitedUsd.value > 0 ? exitedUsd.value.toFixed(2) : ''
    if (v !== prefill) targetUsdAutoset.value = false
})

// ── drift facts for an exited position (phase 1): from entry + out of range ──
// Pair-price drift from entry: reconstruct entry price from entryValue/deposited,
// compare to current price (both token1-per-token0). Distance out of range: where
// current tick sits vs the position's bounds.
function driftFor(p: typeof positions.positions[number]) {
    const d0 = p.pool.token0.decimals, d1 = p.pool.token1.decimals
    const curTick = meta.value?.currentTick ?? p.pool.currentTick
    const curPrice = tickToHumanPrice(curTick, d0, d1)
    // entry price in token1-per-token0 terms, from per-token entry USD values
    let entryPrice: number | null = null
    if (p.entryValue0Usd != null && p.entryValue1Usd != null && p.depositedToken0 > 0 && p.depositedToken1 > 0) {
        const price0Entry = p.entryValue0Usd / p.depositedToken0 // USD per token0 at entry
        const price1Entry = p.entryValue1Usd / p.depositedToken1 // USD per token1 at entry
        if (price1Entry > 0) entryPrice = price0Entry / price1Entry // token1 per token0
    }
    const driftPct = entryPrice != null && entryPrice > 0 ? (curPrice / entryPrice - 1) * 100 : null
    // distance out of range (which side, how far past the bound)
    let outOfRange: { side: 'above' | 'below'; pct: number } | null = null
    if (curTick >= p.tickUpper) {
        const boundPrice = tickToHumanPrice(p.tickUpper, d0, d1)
        outOfRange = { side: 'above', pct: boundPrice > 0 ? (curPrice / boundPrice - 1) * 100 : 0 }
    } else if (curTick < p.tickLower) {
        const boundPrice = tickToHumanPrice(p.tickLower, d0, d1)
        outOfRange = { side: 'below', pct: boundPrice > 0 ? (1 - curPrice / boundPrice) * 100 : 0 }
    }
    return { driftPct, outOfRange }
}

// ── PHASE 2: honest framing (pair type, IL, P&L, days-to-recover) ──
// Pair type is auto-classified from the loaded pool's symbols, USER-OVERRIDABLE.
// null override → use the auto classification.
const pairTypeOverride = ref<PairType | null>(null)
const autoPairType = computed<PairType | null>(() =>
    meta.value ? classifyPair(meta.value.symbol0, meta.value.symbol1) : null,
)
const pairType = computed<PairType | null>(() => pairTypeOverride.value ?? autoPairType.value)
const pairTypeLabel = computed(() => (pairType.value ? pairTypeInfo(pairType.value) : null))
// reset the override when the pool changes (a new pair may classify differently)
watch([poolAddress, chain], () => { pairTypeOverride.value = null })

// PROJECTED fee-yield APR (fraction): the new pool's realized yield. Always the
// objective number; its caveat (pool yield at full TVL, not your $/tick share)
// is stated in the UI. null until metrics resolve.
const projectedAprFrac = computed<number | null>(() => {
    if (!poolMetrics.value) return null
    const pct = feeYieldAprOf(poolMetrics.value)
    return pct == null ? null : pct / 100
})
const projectedAprIsReal = computed(() => poolMetrics.value?.feesUsd7d != null)
// finished label string (built here, not in the template, so strict Volar doesn't
// have to narrow a ComputedRef across two mustaches)
const projectedAprLabel = computed(() => {
    const base = projectedAprIsReal.value ? 'realized pool yield' : 'est. yield'
    const a = projectedAprFrac.value
    return a != null ? `${base} ${(a * 100).toFixed(0)}% APR` : base
})

// Full phase-2 facts for ONE exited position. Reuses driftFor's entry-price
// reconstruction (USD-per-token at entry → token1-per-token0 pair price), then:
//   IL   = divergenceLoss(currentPairPrice / entryPairPrice)   [full-range floor]
//   P&L  = currentValueUsd − principalUsd (all-in, incl. market direction)
//   recover = loss ÷ (positionValue × apr/365), for BOTH apr sources × both losses
function phase2For(p: typeof positions.positions[number]) {
    const d0 = p.pool.token0.decimals, d1 = p.pool.token1.decimals
    const curTick = meta.value?.currentTick ?? p.pool.currentTick
    const currentPairPrice = tickToHumanPrice(curTick, d0, d1)
    // entry pair price (token1 per token0) from per-token entry USD ÷ deposited
    let entryPairPrice: number | null = null
    if (p.entryValue0Usd != null && p.entryValue1Usd != null && p.depositedToken0 > 0 && p.depositedToken1 > 0) {
        const price0Entry = p.entryValue0Usd / p.depositedToken0
        const price1Entry = p.entryValue1Usd / p.depositedToken1
        if (price1Entry > 0) entryPairPrice = price0Entry / price1Entry
    }

    // divergence loss (IL), signed fraction of entry capital (≤ 0)
    const ilFrac = entryPairPrice != null ? divergenceLossFromPrices(entryPairPrice, currentPairPrice) : null

    // total P&L vs entry capital (USD), all-in
    const principal = p.principalUsd
    const current = p.currentValueUsd
    const pnl = principal != null && current != null ? totalPnl(principal, current) : null

    // attribution: how much of the P&L is AMM (IL) vs market direction
    const attribution = pnl ? pnlAttribution(pnl.pct, ilFrac) : { il: ilFrac, directional: null }

    // positive loss magnitudes for the recover clocks (0 if it's a gain)
    const posValue = current ?? 0
    const ilLossUsd = ilFrac != null && ilFrac < 0 ? -ilFrac * (principal ?? posValue) : 0
    const totalLossUsd = pnl && pnl.abs < 0 ? -pnl.abs : 0

    // OBSERVED apr: this position's own run-rate (unlocked + ≥2 snapshots), fraction.
    // Uses the COMBINED yield rate (fees + emissions + realized harvests), not fees
    // alone — a loss is recovered by ALL income, and on an emissions-only pool the
    // fee rate is ~0 so fee-only would wrongly read as "never recovers."
    const rr = history.runRateFor(p.chain, p.id, principal, 0) // 0 = since active
    const observedAprFrac = rr ? rr.aprPct / 100 : null

    const recover = (lossUsd: number, aprFrac: number | null) =>
        aprFrac != null ? daysToRecover(lossUsd, posValue, aprFrac) : null

    return {
        entryPairPrice, currentPairPrice,
        ilFrac, pnl, attribution,
        ilLossUsd, totalLossUsd,
        observedAprFrac,
        // two clocks × two apr sources
        projIlDays: recover(ilLossUsd, projectedAprFrac.value),
        projTotalDays: recover(totalLossUsd, projectedAprFrac.value),
        obsIlDays: recover(ilLossUsd, observedAprFrac),
        obsTotalDays: recover(totalLossUsd, observedAprFrac),
        hasObserved: observedAprFrac != null,
    }
}

// precompute phase-2 facts ONCE per exited position (keyed by id), so the
// template reads a single object per row instead of calling phase2For 8× — and
// so Volar narrows cleanly on that object's nullable fields.
type Phase2 = ReturnType<typeof phase2For>
type ExitedPos = typeof positions.positions[number]
// one row per exited position, each carrying its precomputed phase-2 facts, so
// the template iterates {p, f} pairs — no index-access that strict Volar
// (noUncheckedIndexedAccess) would re-widen to possibly-undefined.
const exitedRows = computed<{ p: ExitedPos; f: Phase2 }[]>(() =>
    samePairPositions.value
        .filter((p) => exitIds.value.has(p.id))
        .map((p) => ({ p, f: phase2For(p) })),
)

// aggregate loss + value across all exited positions. Days-to-recover must be
// recomputed from SUMMED loss and SUMMED value (you can't add two positions'
// day counts — it's loss ÷ earn-rate, not additive). Observed APR is the
// value-weighted mean of the positions that HAVE an observed rate.
const exitedAgg = computed(() => {
    let il = 0, total = 0, value = 0
    let obsWeighted = 0, obsValue = 0
    for (const { p, f } of exitedRows.value) {
        il += f.ilLossUsd
        total += f.totalLossUsd
        value += p.currentValueUsd ?? 0
        if (f.observedAprFrac != null) {
            const v = p.currentValueUsd ?? 0
            obsWeighted += f.observedAprFrac * v
            obsValue += v
        }
    }
    const observedAprFrac = obsValue > 0 ? obsWeighted / obsValue : null
    return { il, total, value, observedAprFrac }
})
const exitedLosses = computed(() => ({ il: exitedAgg.value.il, total: exitedAgg.value.total }))
const anyObserved = computed(() => exitedAgg.value.observedAprFrac != null)

// one of the four recover clocks, computed from the AGGREGATE (summed loss and
// value), so multi-position exits recover correctly.
function recoverAgg(kind: 'projIl' | 'projTotal' | 'obsIl' | 'obsTotal'): number | null {
    const a = exitedAgg.value
    const loss = kind === 'projIl' || kind === 'obsIl' ? a.il : a.total
    const apr = kind === 'projIl' || kind === 'projTotal' ? projectedAprFrac.value : a.observedAprFrac
    if (apr == null) return null
    return daysToRecover(loss, a.value, apr)
}

// pair-type dropdown label for the auto option (plain text, no object)
function pairTypeInfoLabel(t: PairType | null): string {
    return t ? pairTypeInfo(t).label : 'Unknown'
}

// ── persistence (survive tab navigation) ──
function saveState() {
    try {
        localStorage.setItem(LS_KEY, JSON.stringify({
            chain: chain.value, poolAddress: poolAddress.value, mode: mode.value,
            have0: have0.value, have1: have1.value, cashUsd: cashUsd.value,
            targetPct0: targetPct0.value, targetUsd: targetUsd.value,
            lowerPrice: lowerPrice.value, upperPrice: upperPrice.value,
            priceOverride: priceOverride.value, inverted: inverted.value,
        }))
    } catch { /* storage full/blocked — fine */ }
}
// autosave on any input change
watch([chain, poolAddress, mode, have0, have1, cashUsd, targetPct0, targetUsd, lowerPrice, upperPrice, priceOverride, inverted], saveState)

// handoff from Pool Discovery: a pending pool to load, overriding saved state
const PENDING_KEY = 'lp:entryPlanner:pendingPool'
async function loadPendingPool(): Promise<boolean> {
    try {
        const raw = localStorage.getItem(PENDING_KEY)
        if (!raw) return false
        localStorage.removeItem(PENDING_KEY) // consume once
        const p = JSON.parse(raw)
        if (p?.address) {
            chain.value = p.chain ?? 'avalanche'
            poolAddress.value = p.address
            // fresh pool from discovery → clear any stale range so it re-seeds
            lowerPrice.value = ''; upperPrice.value = ''
            await loadPool()
            return true
        }
    } catch { /* ignore */ }
    return false
}
// parent (Toolbox) calls this when switching to the planner after a discovery handoff
defineExpose({ loadPendingPool })

onMounted(async () => {
    // a pending pool from discovery wins over restored state
    if (await loadPendingPool()) return
    try {
        const raw = localStorage.getItem(LS_KEY)
        if (!raw) return
        const s = JSON.parse(raw)
        chain.value = s.chain ?? 'avalanche'
        poolAddress.value = s.poolAddress ?? ''
        mode.value = s.mode ?? 'beginner'
        have0.value = s.have0 ?? ''; have1.value = s.have1 ?? ''; cashUsd.value = s.cashUsd ?? ''
        targetPct0.value = s.targetPct0 ?? '50'; targetUsd.value = s.targetUsd ?? ''
        lowerPrice.value = s.lowerPrice ?? ''; upperPrice.value = s.upperPrice ?? ''
        priceOverride.value = s.priceOverride ?? ''; inverted.value = !!s.inverted
        if (poolAddress.value) await loadPool()
    } catch { /* corrupt state — ignore */ }
})
</script>

<template>
    <div class="planner">
        <h3 class="pl-title">Pair Entry Planner</h3>
        <p class="pl-intro subtle">
            Work out the trade to enter a concentrated-liquidity position from what you already hold —
            including from a token that isn't in the pair. Pure math; it doesn't model competing pool
            depth, so projected fee share isn't included. Your inputs persist across tabs.
        </p>

        <!-- pool selection -->
        <div class="pl-pool">
            <select v-if="knownPools.length" @change="pickKnownPool" class="pl-field">
                <option value="">— your pools —</option>
                <option v-for="kp in knownPools" :key="kp.chain + kp.address" :value="`${kp.chain}|${kp.address}`">
                    {{ kp.label }} · {{ kp.chain }}
                </option>
            </select>
            <select v-model="chain" class="pl-field pl-chain">
                <option value="avalanche">Avalanche</option>
                <option value="ethereum">Ethereum</option>
            </select>
            <input v-model="poolAddress" placeholder="0x pool address" class="pl-field pl-addr num" />
            <button class="pl-load" :disabled="loading" @click="loadPool">{{ loading ? '…' : 'Load pool' }}</button>
        </div>
        <p v-if="loadError" class="pl-error">{{ loadError }}</p>

        <template v-if="meta">
            <!-- pool header -->
            <div class="pl-meta num">
                <strong>{{ meta.symbol0 }} / {{ meta.symbol1 }}</strong>
                <span class="subtle">{{ fmtFeeTier(meta.feeTier) }} · spacing {{ meta.tickSpacing }}</span>
                <button class="pl-flip" @click="inverted = !inverted" title="Flip denomination">⇄ {{ priceUnit
                    }}</button>
            </div>

            <!-- price -->
            <div class="pl-price num">
                <span class="pl-label">Current price</span>
                <strong>{{ dispPrice(currentPrice) }}</strong> <span class="subtle">{{ priceUnit }}</span>
                <span v-if="priceFreshness" class="subtle pl-refreshed"
                    :class="{ stale: !priceWasFresh && (priceAgeMs ?? 0) > 60000 }">{{ priceFreshness }}</span>
                <button class="pl-refresh" @click="refreshPrice(true)" title="Fetch live price (2 calls)">↻
                    live</button>
                <input v-model="priceOverride" placeholder="override (what-if)" class="pl-field pl-override num" />
            </div>

            <!-- holdings: pair tokens + plain cash -->
            <div class="pl-holdings">
                <span class="pl-label">You hold</span>
                <div class="pl-hold-row">
                    <input v-model="have0" type="number" step="any" :placeholder="meta.symbol0" class="pl-field num" />
                    <span class="pl-tok subtle">{{ meta.symbol0 }}</span>
                    <span class="pl-eq subtle">{{ have0Usd != null ? '≈ ' + fmtUsd(have0Usd) : '' }}</span>
                </div>
                <div class="pl-hold-row">
                    <input v-model="have1" type="number" step="any" :placeholder="meta.symbol1" class="pl-field num" />
                    <span class="pl-tok subtle">{{ meta.symbol1 }}</span>
                    <span class="pl-eq subtle">{{ have1Usd != null ? '≈ ' + fmtUsd(have1Usd) : '' }}</span>
                </div>
                <div class="pl-hold-row">
                    <input v-model="cashUsd" type="number" step="any" placeholder="cash" class="pl-field num" />
                    <span class="pl-tok subtle">$ cash</span>
                    <span class="pl-eq subtle">{{ cashNum > 0 ? '≈ ' + fmtUsd(cashNum) : '' }}</span>
                </div>
                <div class="pl-held-total subtle num">Total deployable: {{ fmtUsd(heldUsd) }}</div>
            </div>

            <!-- mode -->
            <div class="pl-modes">
                <button :class="{ active: mode === 'beginner' }" @click="mode = 'beginner'">Beginner (ratio +
                    $)</button>
                <button :class="{ active: mode === 'custom' }" @click="mode = 'custom'">Custom (range)</button>
            </div>

            <!-- beginner: target ratio + $ -->
            <div v-if="mode === 'beginner'" class="pl-mode-in">
                <span class="pl-label">Target</span>
                <input v-model="targetPct0" type="number" step="any" class="pl-field pl-pct num" :disabled="hasRange"
                    :title="hasRange ? 'Range sets the ratio — clear the width to set it manually' : ''" />
                <span class="subtle" :class="{ 'pl-muted-out': hasRange }">% in {{ meta.symbol0 }} by $</span>
                <input v-model="targetUsd" type="number" step="any" placeholder="$" class="pl-field num pl-deploy-in" />
                <span class="subtle">to deploy
                    <em v-if="anyExiting && targetUsdAutoset" class="pl-hint pl-prefill">— prefilled with your exit
                        value; edit to override</em>
                    <em v-else class="pl-hint">— blank: buy to match what you hold</em>
                </span>
                <span v-if="hasRange" class="subtle pl-ratio-note">ratio set by the range below</span>
            </div>

            <!-- custom: range (tick-stepped) -->
            <div v-else class="pl-mode-in">
                <span class="pl-label">Range</span>
                <input v-model="lowerPrice" type="number" :step="priceStep" placeholder="lower" class="pl-field num" />
                <span class="subtle">to</span>
                <input v-model="upperPrice" type="number" :step="priceStep" placeholder="upper" class="pl-field num" />
                <span class="subtle">{{ priceUnit }}</span>
            </div>

            <!-- deploy-$ target (both modes): blank = anchor on holdings (buy the
           complementary side only); a value = size to that total (the max-out).
           On rebalance it's PREFILLED with the exit value (the exit amount becomes
           the target), so cash funds the buy instead of growing the deposit. -->
            <div v-if="mode === 'custom'" class="pl-mode-in">
                <span class="pl-label">Deploy</span>
                <input v-model="targetUsd" type="number" step="any" placeholder="$" class="pl-field num pl-deploy-in" />
                <span class="subtle">total
                    <em v-if="anyExiting && targetUsdAutoset" class="pl-hint pl-prefill">— prefilled with your exit
                        value; edit to override</em>
                    <em v-else class="pl-hint">— blank: buy to match what you hold; set a value to size up</em>
                </span>
            </div>

            <!-- quick-width presets (±% around current price) — both modes -->
            <div v-if="currentPrice != null" class="pl-presets">
                <span class="pl-label">{{ mode === 'beginner' ? 'Range' : 'Quick width' }}</span>
                <button v-for="pct in WIDTH_PRESETS" :key="pct" class="pl-preset"
                    :class="{ active: activePreset === pct }" @click="applyWidthPreset(pct)">±{{ pct }}%</button>
                <span class="subtle pl-preset-hint">
                    {{ mode === 'beginner' ? 'the range sets your token ratio' : 'or type bounds above' }}
                </span>
                <button v-if="hasRange" class="pl-clear-range" @click="lowerPrice = ''; upperPrice = ''"
                    title="Clear the range (back to manual ratio in beginner)">clear</button>
            </div>

            <!-- ── OUTPUT ── -->
            <div v-if="result && split" class="pl-out num">
                <!-- trades: cash-first, token amount + USD, source-tagged. Never a negative qty -->
                <div class="pl-trade">
                    <span class="pl-label">Trades to enter</span>
                    <ul class="pl-trade-list">
                        <li v-if="result.trades.length === 0" class="ok">
                            Holdings already match the target — no trade needed.
                        </li>
                        <template v-else>
                            <li v-for="t in result.trades" :key="t.token + t.side">
                                <strong :class="t.side === 'sell' ? 'pl-sell' : 'pl-buy'">
                                    {{ t.side === 'buy' ? 'Buy' : 'Sell' }} {{ fmtAmt(t.amount) }} {{ t.symbol }}
                                </strong>
                                <span class="subtle">(~{{ fmtUsd(t.usd) }})</span>
                                <span v-if="t.side === 'buy' && result.cash > 0" class="pl-src">from cash</span>
                                <span v-else-if="t.side === 'sell'" class="pl-src fallback">to fund the rest</span>
                            </li>
                        </template>
                    </ul>
                    <!-- cash summary: how cash is applied, and what's kept -->
                    <p v-if="result.cash > 0 && result.noSellNeeded" class="subtle pl-3note">
                        Cash covers the buys{{ result.cashLeftover > 0.01 ? ` — ${fmtUsd(result.cashLeftover)} left
                        over` : '' }}. No {{
                        meta.symbol0 }}/{{ meta.symbol1 }} sold.
                    </p>
                    <p v-else-if="result.buyFundedBySell > 0.01" class="subtle pl-3note">
                        <template v-if="result.cash > 0">Cash funds {{ fmtUsd(result.cashForBuys) }} of the buys; the
                            sell covers the remaining {{ fmtUsd(result.buyFundedBySell) }}.</template>
                        <template v-else>No cash set — the sell funds the buy to reach the ratio. Add cash to avoid
                            selling.</template>
                    </p>
                    <p v-if="result.keptExcessUsd > 0.01" class="subtle pl-3note">
                        You'd keep {{ fmtUsd(result.keptExcessUsd) }} of {{ result.excessSymbol }} (beyond what this
                        position needs).
                    </p>
                </div>

                <div class="pl-grid">
                    <div>
                        <span class="pl-label">Target split</span>
                        {{ fmtPct(split.frac0) }} {{ meta.symbol0 }} · {{ fmtPct(split.frac1) }} {{ meta.symbol1 }}
                        <span class="sub">{{ split.source === 'range' ? 'required by this range' : 'your target'
                            }}</span>
                    </div>
                    <div>
                        <span class="pl-label">You'd deposit</span>
                        {{ fmtAmt(result.target0) }} {{ meta.symbol0 }} · {{ fmtAmt(result.target1) }} {{ meta.symbol1
                        }}
                    </div>
                    <div>
                        <span class="pl-label">Position value</span>
                        {{ fmtUsd(result.totalUsd) }}
                    </div>
                    <div v-if="widthPct != null">
                        <span class="pl-label">Range width</span>
                        {{ widthPct.toFixed(1) }}%
                        <span v-if="pctFromCurrent" class="sub">
                            <template v-if="pctFromCurrent.symmetric">±{{ pctFromCurrent.up.toFixed(0) }}% from
                                current</template>
                            <template v-else>−{{ pctFromCurrent.down.toFixed(0) }}% / +{{ pctFromCurrent.up.toFixed(0)
                                }}% from current</template>
                        </span>
                        <span v-else class="sub">lower→upper span</span>
                    </div>
                    <div v-if="perTick != null">
                        <span class="pl-label">Concentration</span>
                        {{ fmtUsd(perTick) }} / tick
                        <span class="sub">tighter range = higher $/tick</span>
                    </div>
                </div>

                <!-- range position bar (shows once a range is set, either mode) -->
                <div v-if="rangePos != null" class="pl-range">
                    <div class="pl-range-track">
                        <div class="pl-range-now" :style="{ left: rangePos * 100 + '%' }"></div>
                    </div>
                    <div class="pl-range-ends subtle">
                        <span>{{ dispPrice(lowerNum) }}</span>
                        <span>current</span>
                        <span>{{ dispPrice(upperNum) }}</span>
                    </div>
                </div>
            </div>

            <!-- position overlay: planned range in context of existing positions -->
            <div v-if="canOverlay" class="pl-overlay">
                <label class="pl-overlay-toggle">
                    <input type="checkbox" v-model="showPositions" />
                    <span>Show my positions</span>
                    <span v-if="samePairPositions.length" class="subtle">
                        — {{ samePairPositions.length }} in {{ meta.symbol0 }}/{{ meta.symbol1 }}
                    </span>
                    <span v-else class="subtle">— none held in this pair yet</span>
                </label>
                <div v-if="showPositions && prospectiveEntry" class="pl-overlay-bar">
                    <PlannerRangeBar :positions="samePairPositions" :prospective="prospectiveEntry"
                        :highlight-pool="poolAddress" :exit-ids="exitIds" @toggle-exit="toggleExit" />
                    <p class="subtle pl-overlay-note">
                        The dashed <strong>PLAN</strong> row is your prospective range; the gold dot flags positions
                        in the exact pool you're planning. Check <strong>Exit</strong> on a position to fund the new
                        one from its tokens.
                    </p>

                    <!-- rebalance: exiting positions fund the new one; drift + phase-2 facts -->
                    <div v-if="anyExiting" class="pl-rebal">
                        <div class="pl-rebal-head">
                            <span class="pl-label">Rebalance — exiting {{ exitIds.size }}</span>
                            <span class="subtle">{{ fmtUsd(exitedUsd) }} in tokens → the new position</span>
                        </div>

                        <!-- pair type (auto, overridable) + its consequence framing -->
                        <div v-if="pairTypeLabel" class="pl-pairtype">
                            <span class="pl-label">Pair type</span>
                            <select v-model="pairTypeOverride" class="pl-field pl-pt-sel">
                                <option :value="null">{{ pairTypeInfoLabel(autoPairType) }} (auto)</option>
                                <option value="cashflow">Cashflow (stable/volatile)</option>
                                <option value="correlation">Correlation (volatile/volatile)</option>
                                <option value="safe-yield">Safe yield (stable/stable)</option>
                            </select>
                            <span class="subtle pl-pt-note">{{ pairTypeLabel.note }}</span>
                        </div>

                        <ul class="pl-rebal-list">
                            <li v-for="{ p, f } in exitedRows" :key="p.id" class="pl-rebal-item">
                                <div class="pl-rebal-row1">
                                    <strong>#{{ p.id }}</strong>
                                    <span class="subtle"> {{ fmtUsd((p.currentValue0Usd ?? 0) + (p.currentValue1Usd ??
                                        0)) }}</span>
                                    <template v-if="driftFor(p).driftPct != null">
                                        · drift {{ driftFor(p).driftPct! >= 0 ? '+' : '' }}{{
                                        driftFor(p).driftPct!.toFixed(1) }}% from entry
                                    </template>
                                    <template v-if="driftFor(p).outOfRange">
                                        · {{ driftFor(p).outOfRange!.pct.toFixed(1) }}% {{ driftFor(p).outOfRange!.side
                                        }} range
                                    </template>
                                    <template v-else> · in range</template>
                                </div>
                                <!-- phase 2: IL + total P&L side by side, with attribution -->
                                <div class="pl-rebal-loss">
                                    <span v-if="f.ilFrac != null" class="pl-loss-chip" :class="{ neg: f.ilFrac < 0 }">
                                        IL {{ (f.ilFrac * 100).toFixed(2) }}%
                                        <span v-if="f.ilLossUsd > 0" class="subtle">(−{{ fmtUsd(f.ilLossUsd) }})</span>
                                    </span>
                                    <span v-if="f.pnl && f.pnl.pct != null" class="pl-loss-chip"
                                        :class="{ neg: f.pnl.abs < 0, pos: f.pnl.abs >= 0 }">
                                        P&amp;L {{ f.pnl.abs >= 0 ? '+' : '' }}{{ (f.pnl.pct * 100).toFixed(1) }}%
                                        <span class="subtle">({{ f.pnl.abs >= 0 ? '+' : '−' }}{{ fmtUsd(abs(f.pnl.abs))
                                            }})</span>
                                    </span>
                                    <span v-if="f.attribution.directional != null" class="subtle pl-attr">
                                        market {{ f.attribution.directional >= 0 ? '+' : '' }}{{
                                            (f.attribution.directional *
                                        100).toFixed(1) }}%
                                        · AMM {{ f.ilFrac != null ? (f.ilFrac * 100).toFixed(2) + '%' : '—' }}
                                    </span>
                                </div>
                            </li>
                        </ul>

                        <!-- days-to-recover: two clocks (IL / total) × two APR sources -->
                        <div v-if="(exitedLosses.il > 0 || exitedLosses.total > 0)" class="pl-recover">
                            <div class="pl-recover-head">
                                <span class="pl-label">Days to recover</span>
                                <span class="subtle">earn the loss back from the new position's fees</span>
                            </div>
                            <table class="pl-recover-tbl">
                                <thead>
                                    <tr>
                                        <th></th>
                                        <th>IL only<span class="subtle"> (fee-recoverable)</span></th>
                                        <th>Total P&amp;L<span class="subtle"> (market-dependent)</span></th>
                                    </tr>
                                </thead>
                                <tbody>
                                    <tr>
                                        <td class="pl-rc-label">
                                            Projected
                                            <span class="subtle">{{ projectedAprLabel }}</span>
                                        </td>
                                        <td>{{ fmtRecoverTime(recoverAgg('projIl')) }}</td>
                                        <td>{{ fmtRecoverTime(recoverAgg('projTotal')) }}</td>
                                    </tr>
                                    <tr v-if="anyObserved">
                                        <td class="pl-rc-label">
                                            Observed
                                            <span class="subtle">your run-rate</span>
                                        </td>
                                        <td>{{ fmtRecoverTime(recoverAgg('obsIl')) }}</td>
                                        <td>{{ fmtRecoverTime(recoverAgg('obsTotal')) }}</td>
                                    </tr>
                                </tbody>
                            </table>
                            <p class="subtle pl-recover-note">
                                <template v-if="projectedAprFrac == null">Projected yield unavailable for this pool
                                    yet.</template>
                                <template v-else>Projected uses the pool's {{ projectedAprIsReal ? 'realized' :
                                    'estimated' }} yield at full TVL — your actual $/tick share depends on competing
                                    liquidity.</template>
                                <template v-if="anyObserved"> Observed is your own earning rate on the exited
                                    position(s).</template>
                                Total-P&amp;L recovery assumes fees offset a market move, which they may not.
                            </p>
                        </div>

                        <p class="subtle pl-rebal-note">
                            Exited tokens are added to your holdings above and traded into the new range's ratio
                            (cash-first). Drift = how far the pair price moved from where you opened;
                            IL = divergence vs holding; P&amp;L = all-in vs your entry capital.
                        </p>
                    </div>
                </div>
            </div>
        </template>
    </div>
</template>

<style scoped>
.planner {
    max-width: 760px;
}

.pl-title {
    margin: 0 0 4px;
    font-size: 16px;
}

.pl-intro {
    margin: 0 0 16px;
    font-size: 12.5px;
    line-height: 1.5;
}

.pl-pool,
.pl-price,
.pl-modes,
.pl-mode-in {
    display: flex;
    gap: 8px;
    align-items: center;
    flex-wrap: wrap;
    margin-bottom: 10px;
}

.pl-field {
    padding: 5px 8px;
    font-size: 12.5px;
    background: var(--panel);
    border: 1px solid var(--line);
    border-radius: 5px;
    color: var(--text);
    min-width: 0;
}

.pl-addr {
    flex: 1;
    min-width: 200px;
}

.pl-chain {
    max-width: 130px;
}

.pl-override {
    max-width: 160px;
}

.pl-pct {
    max-width: 80px;
}

.pl-deploy-in {
    max-width: 90px;
}

/* quick-width presets */
.pl-presets {
    display: flex;
    gap: 6px;
    align-items: center;
    flex-wrap: wrap;
    margin-bottom: 10px;
}

.pl-preset {
    background: var(--panel);
    border: 1px solid var(--line);
    color: var(--text);
    border-radius: 5px;
    padding: 4px 11px;
    font-size: 12px;
    cursor: pointer;
    font-family: var(--mono, monospace);
}

.pl-preset:hover {
    border-color: var(--gold);
}

.pl-preset.active {
    background: color-mix(in srgb, var(--gold) 16%, transparent);
    border-color: var(--gold);
    color: var(--gold);
    font-weight: 600;
}

.pl-preset-hint {
    font-size: 10.5px;
    margin-left: 4px;
}

.pl-clear-range {
    background: none;
    border: none;
    color: var(--muted);
    font-size: 10.5px;
    cursor: pointer;
    text-decoration: underline;
}

.pl-clear-range:hover {
    color: var(--text);
}

.pl-muted-out {
    opacity: 0.5;
}

.pl-ratio-note {
    font-size: 10.5px;
    color: var(--gold);
}

.pl-field:disabled {
    opacity: 0.45;
}

.pl-hint {
    font-style: normal;
    font-size: 10.5px;
    opacity: 0.8;
}

.pl-prefill {
    color: var(--gold);
    opacity: 1;
}

.pl-label {
    font-size: 10.5px;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--muted);
}

.pl-load,
.pl-refresh,
.pl-flip {
    background: var(--panel);
    border: 1px solid var(--line);
    color: var(--text);
    border-radius: 5px;
    padding: 5px 10px;
    font-size: 12px;
    cursor: pointer;
}

.pl-load {
    background: var(--gold);
    color: #1a1a1a;
    border: none;
}

.pl-load:disabled {
    opacity: 0.6;
}

.pl-flip {
    font-size: 11px;
    color: var(--gold);
}

.pl-refresh {
    padding: 5px 8px;
}

.pl-error {
    font-size: 12px;
    color: var(--red);
    margin: 4px 0 10px;
}

.pl-meta {
    display: flex;
    align-items: baseline;
    gap: 10px;
    margin: 14px 0 8px;
    padding-top: 12px;
    border-top: 1px solid var(--line);
}

.pl-meta strong {
    font-size: 15px;
}

.pl-refreshed {
    margin-left: 4px;
}

.pl-refreshed.stale {
    color: var(--amber);
}

/* holdings block */
.pl-holdings {
    margin-bottom: 12px;
}

.pl-holdings>.pl-label {
    display: block;
    margin-bottom: 6px;
}

.pl-hold-row {
    display: flex;
    gap: 8px;
    align-items: center;
    margin-bottom: 6px;
}

.pl-hold-row .pl-field {
    width: 140px;
    flex: none;
}

.pl-tok {
    min-width: 56px;
}

.pl-eq {
    font-size: 11.5px;
}

/* sits right next to the token label, not far right */
.pl-held-total {
    margin-top: 4px;
    font-size: 12px;
}

.pl-modes button {
    border: 1px solid var(--line);
    background: var(--panel);
    color: var(--muted);
    border-radius: 6px;
    padding: 4px 12px;
    font-size: 12.5px;
    cursor: pointer;
}

.pl-modes button.active {
    color: var(--text);
    border-color: var(--gold);
}

.pl-out {
    margin-top: 12px;
    padding: 12px 14px;
    border: 1px solid color-mix(in srgb, var(--gold) 30%, var(--line));
    border-radius: 8px;
    background: color-mix(in srgb, var(--gold) 4%, transparent);
}

.pl-trade {
    margin-bottom: 12px;
}

.pl-trade-list {
    list-style: none;
    margin: 4px 0 0;
    padding: 0;
}

.pl-trade-list li {
    font-size: 14px;
    margin: 2px 0;
}

.pl-trade-list li.ok {
    color: var(--green);
}

.pl-trade-list strong {
    color: var(--gold);
}

.pl-trade-list strong.pl-sell {
    color: var(--amber);
}

.pl-src {
    font-size: 10.5px;
    color: var(--muted);
    margin-left: 6px;
}

.pl-src.fallback {
    color: var(--amber);
}

.pl-3note {
    margin: 6px 0 0;
    font-size: 11px;
}

.pl-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
    gap: 10px 16px;
    font-size: 13px;
}

.pl-grid .pl-label {
    display: block;
}

.pl-grid .sub {
    display: block;
    font-size: 10.5px;
    color: var(--muted);
}

.pl-range {
    margin-top: 14px;
}

.pl-range-track {
    position: relative;
    height: 6px;
    background: var(--panel);
    border: 1px solid var(--line);
    border-radius: 3px;
}

.pl-range-now {
    position: absolute;
    top: -3px;
    width: 2px;
    height: 12px;
    background: var(--green);
    transform: translateX(-50%);
}

.pl-range-ends {
    display: flex;
    justify-content: space-between;
    font-size: 10.5px;
    margin-top: 4px;
}

/* position overlay */
.pl-overlay {
    margin-top: 16px;
    border-top: 1px solid var(--line);
    padding-top: 12px;
}

.pl-overlay-toggle {
    display: flex;
    align-items: center;
    gap: 7px;
    font-size: 12.5px;
    cursor: pointer;
}

.pl-overlay-toggle input {
    cursor: pointer;
}

.pl-overlay-bar {
    margin-top: 8px;
}

.pl-overlay-note {
    font-size: 11px;
    margin: 6px 0 0;
    line-height: 1.5;
}

/* rebalance exit summary */
.pl-rebal {
    margin-top: 10px;
    padding: 8px 10px;
    border-radius: 8px;
    border: 1px solid color-mix(in srgb, var(--red) 25%, var(--line));
    background: color-mix(in srgb, var(--red) 4%, transparent);
}

.pl-rebal-head {
    display: flex;
    align-items: baseline;
    gap: 10px;
    flex-wrap: wrap;
    margin-bottom: 4px;
}

.pl-rebal-list {
    margin: 2px 0 6px;
    padding-left: 16px;
    font-size: 12px;
    line-height: 1.6;
}

.pl-rebal-list strong {
    color: var(--gold);
}

.pl-rebal-item {
    margin-bottom: 6px;
}

.pl-rebal-row1 {
    line-height: 1.5;
}

.pl-rebal-note {
    font-size: 10.5px;
    margin: 6px 0 0;
    line-height: 1.5;
}

/* pair type selector + consequence note */
.pl-pairtype {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    margin: 2px 0 8px;
}

.pl-pt-sel {
    max-width: 230px;
    font-size: 11.5px;
}

.pl-pt-note {
    font-size: 10.5px;
    line-height: 1.4;
    flex: 1;
    min-width: 180px;
}

/* per-position loss chips */
.pl-rebal-loss {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    margin: 2px 0 2px 2px;
    font-size: 11.5px;
}

.pl-loss-chip {
    padding: 1px 7px;
    border-radius: 4px;
    border: 1px solid var(--line);
    background: var(--panel);
}

.pl-loss-chip.neg {
    color: var(--amber);
    border-color: color-mix(in srgb, var(--amber) 35%, var(--line));
}

.pl-loss-chip.pos {
    color: var(--green);
    border-color: color-mix(in srgb, var(--green) 35%, var(--line));
}

.pl-attr {
    font-size: 10px;
}

/* days-to-recover table */
.pl-recover {
    margin: 8px 0;
    padding: 8px 10px;
    border-radius: 8px;
    border: 1px solid var(--line);
    background: var(--panel);
}

.pl-recover-head {
    display: flex;
    align-items: baseline;
    gap: 10px;
    flex-wrap: wrap;
    margin-bottom: 6px;
}

.pl-recover-tbl {
    width: 100%;
    border-collapse: collapse;
    font-size: 12px;
}

.pl-recover-tbl th,
.pl-recover-tbl td {
    text-align: right;
    padding: 3px 6px;
}

.pl-recover-tbl th:first-child,
.pl-recover-tbl td:first-child {
    text-align: left;
}

.pl-recover-tbl thead th {
    font-weight: 600;
    font-size: 11px;
    border-bottom: 1px solid var(--line);
}

.pl-recover-tbl thead th .subtle {
    font-weight: 400;
    display: block;
    font-size: 9.5px;
}

.pl-rc-label .subtle {
    display: block;
    font-size: 9.5px;
}

.pl-recover-note {
    font-size: 10px;
    margin: 6px 0 0;
    line-height: 1.5;
}
</style>