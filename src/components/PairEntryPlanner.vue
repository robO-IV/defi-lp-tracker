<script setup lang="ts">
import { ref, computed, watch, onMounted } from 'vue'
import type { ChainKey } from '../config/contracts'
import { getPoolMeta, type PoolMeta } from '../services/blockchainService'
import { getCurrentPrice, getCurrentPriceAge } from '../services/priceService'
import { requiredSplit, humanPriceToTick, tickToHumanPrice } from '../services/clEntryMath'
import { usePositionsStore } from '../stores/positionsStore'
import { usePositionHistoryStore } from '../stores/positionHistoryStore'
import { useClaimsStore } from '../stores/claimsStore'
import { useRebalanceStore } from '../stores/rebalanceStore'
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
const claims = useClaimsStore()
const rebalance = useRebalanceStore()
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

// effective cash = typed cash + cash from non-matching exit legs (cross-pair exits).
// Everything downstream that spends "cash" reads this, so cross-pair exit value funds
// the new position's buys exactly like typed cash.
const effectiveCashUsd = computed(() => n(cashUsd.value) + exitCashUsd.value)

// ── total deployable $ = value of held pair tokens + plain cash ──
const heldUsd = computed(() => {
    let sum = effectiveCashUsd.value // cash (typed + cross-pair exit) at face value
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
// REBALANCE (exiting ≥1 position) — deploy total is handled in deployUsd as exit
// funding + your added deposit (two labeled sources), NOT here. This baseline is
// the pure-entry anchor only; see exitFundingUsd / addedDepositUsd / deployUsd.
const baselineDeployUsd = computed(() => {
    if (!split.value || usd0.value == null || usd1.value == null) return heldUsd.value

    // entry: anchor on holdings, never sell
    const heldUsd0 = effectiveHeld0.value * usd0.value
    const heldUsd1 = effectiveHeld1.value * usd1.value
    const f0 = split.value.frac0, f1 = split.value.frac1
    let floor = 0
    if (heldUsd0 > 0 && f0 > 0) floor = Math.max(floor, heldUsd0 / f0)
    if (heldUsd1 > 0 && f1 > 0) floor = Math.max(floor, heldUsd1 / f1)
    if (floor <= 0) return effectiveCashUsd.value
    return floor
})

// exit funding = the PRIMARY funding source (exit value), shown separately from the
// typed deposit so it never writes into the editable field.
const exitFundingUsd = computed(() => (anyExiting.value ? exitedUsd.value : 0))
// your ADDED fresh cash = the "Add" field (buy-the-dip capital on top of the exits).
// In rebalance mode this replaces the standalone cash input (which is hidden there):
// cash IS the Add here. Blank = add nothing beyond the exits.
const addedDepositUsd = computed(() => n(targetUsd.value))
// held TARGET-PAIR tokens you're also contributing (typed in the PHAR/WAVAX inputs).
// These grow the deploy too — you can fund a rebalance with exits + fresh cash +
// tokens of the target pair you already hold. (Exit in-kind tokens are separate —
// they're inside exitFundingUsd, not here.)
const heldTargetUsd = computed(() => (have0Usd.value ?? 0) + (have1Usd.value ?? 0))

// deploy total:
//   • rebalancing → exit funding + your added fresh cash + held target-pair tokens.
//     Adding nothing deploys exactly the exit value; adding cash or contributing
//     held pair tokens sizes the position up.
//   • pure entry (no exits) → your typed target if set, else the held-anchored baseline.
const deployUsd = computed(() => {
    if (anyExiting.value) return exitFundingUsd.value + addedDepositUsd.value + heldTargetUsd.value
    const t = addedDepositUsd.value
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
    const cash = effectiveCashUsd.value // typed cash + cross-pair exit cash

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
// EXIT SOURCE universe: ALL active positions on the loaded chain are eligible to
// fund the new position (cross-pollination), not just same-pair ones. Same-pair
// positions still ALSO render in the range bar; this is the superset the ladder and
// the exit math iterate. Exclude the target pool's OWN positions? No — re-tiering
// within the same pool is valid; the per-token math handles it.
const exitSourcePositions = computed(() =>
    positions.positions.filter((p) => p.chain === chain.value),
)
// fund-ladder UI: collapsed by default; when expanded, "collapse to queued" trims
// the unneeded rows out of view (your "unneeded positions can be collapsed back out").
const showFundLadder = ref(false)
const fundCollapsed = ref(false) // true = show only queued rows
// "queued only" collapse only makes sense while something is queued — if the queue
// empties (e.g. you unselect the last source to re-stage), fall back to showing all
// so you're never stuck with an empty, un-reopenable ladder.
const effectiveCollapsed = computed(() => fundCollapsed.value && anyExiting.value)
const fundLadder = computed(() =>
    effectiveCollapsed.value
        ? exitSourcePositions.value.filter((p) => exitIds.value.has(p.id))
        : exitSourcePositions.value,
)
const chainLabel = (c: string) => (c === 'avalanche' ? 'Avalanche' : c === 'ethereum' ? 'Ethereum' : c)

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

// ── REBALANCE: exit selected positions to fund the new one ──
// Checked positions' tokens become funding (per-token: matching → in-kind, else
// cash), flowing into the same cash-first trade math toward the new ratio.
const exitIds = ref<Set<string>>(new Set())

// LOCK-IN: a position's SOURCE-INTRINSIC figures, frozen at the moment it's checked
// into the queue, from its LIVE values (currentValueUsd is the critically-accurate
// real-time number). A later refresh won't shift the planned rebalance. The in-kind
// vs cash split is NOT frozen here — it's target-relative and computed live, so you
// can change the target pool after locking and the mapping follows. Income =
// lifetime (unclaimed fees + rewards + logged claims).
interface LockedExit {
    id: string; chain: string; label: string
    exitUsd: number          // live currentValueUsd at lock time
    basisUsd: number         // principalUsd
    principalPnlUsd: number  // exitUsd − basisUsd
    incomeEarnedUsd: number  // fees + rewards + claimed (lifetime)
    liveValued: boolean      // true if we had to fall back to live (no basis/value)
}
const lockedExits = ref<Record<string, LockedExit>>({})

function captureExit(p: typeof positions.positions[number]): LockedExit {
    const exitUsd = p.currentValueUsd ?? ((p.currentValue0Usd ?? 0) + (p.currentValue1Usd ?? 0))
    const basisUsd = p.principalUsd ?? 0
    const unclaimedFees = p.fees?.totalUsd ?? 0
    const rewardsUsd = (p.rewards ?? []).reduce((sum, r) => sum + (r.usd ?? 0), 0)
    const claimedUsd = claims.totalFor(p.chain, p.id)
    const label = `${p.pool.token0.symbol}/${p.pool.token1.symbol} #${p.id}`
    return {
        id: p.id, chain: p.chain, label,
        exitUsd,
        basisUsd,
        principalPnlUsd: exitUsd - basisUsd,
        incomeEarnedUsd: unclaimedFees + rewardsUsd + claimedUsd,
        liveValued: p.principalUsd == null,
    }
}

function toggleExit(id: string) {
    const next = new Set(exitIds.value)
    if (next.has(id)) {
        next.delete(id)
        const { [id]: _drop, ...rest } = lockedExits.value
        lockedExits.value = rest
    } else {
        next.add(id)
        const p = positions.positions.find((pp) => pp.id === id)
        if (p) lockedExits.value = { ...lockedExits.value, [id]: captureExit(p) }
    }
    exitIds.value = next
}
// re-capture ALL queued sources' live figures at once — the direct way to refresh
// a staged rebalance after a price move, without the unselect/reselect dance.
function relockExits() {
    const fresh: Record<string, LockedExit> = {}
    for (const id of exitIds.value) {
        const p = positions.positions.find((pp) => pp.id === id)
        if (p) fresh[id] = captureExit(p)
    }
    lockedExits.value = fresh
}
// Clear the whole staged rebalance: the exit queue, locked figures, the commit
// fields AND the prefilled target deposit (which was derived from the exits, so it
// must reset too). Called automatically after a commit, and by the manual Clear
// button. The exited positions clear from the ladder's queued state immediately;
// they leave the ladder itself only after the next portfolio refresh fetches the
// post-exit wallet.
// the small "clear" by the range/width: clears the price bounds AND the target
// deposit (they're set together when planning, so clearing one should drop both).
function clearRangeAndTarget() {
    lowerPrice.value = ''
    upperPrice.value = ''
    targetUsd.value = ''
}
function clearStagedRebalance() {
    exitIds.value = new Set()
    lockedExits.value = {}
    commitTokenId.value = ''
    commitNote.value = ''
    extraTargetKeys.value = []
    commitExitDate.value = todayYmd()
    commitDone.value = null
    // the target deposit is now ONLY your added capital (exits fund separately), so
    // clearing the exit queue leaves your typed deposit alone — a cleaner separation.
}
// clear exits when the loaded pool changes (positions may differ) — but NOT while
// restoring persisted state, where we deliberately set the pool and keep the queue.
let restoring = false
watch([poolAddress, chain], () => {
    if (restoring) return
    exitIds.value = new Set(); lockedExits.value = {}
})

// PER-TOKEN exit mapping. For an exited position, each of its TWO tokens is judged
// independently against the loaded (target) pool's token0/token1:
//   - a token that MATCHES a target token flows IN-KIND (amt0/amt1) — you keep it,
//     the sell-less math fills the rest.
//   - a token that matches NEITHER becomes generic CASH on hand (cashUsd), swappable
//     to fund the target buys.
// This subsumes the old same-pair-only case (both match) and cleanly handles the
// cross-pollination cases: P33/USDC → P33/WAVAX contributes P33 in-kind + USDC cash;
// WAVAX/WETH → P33/WAVAX contributes WAVAX in-kind + WETH cash; a fully unrelated
// pair contributes all cash.
function exitedAmountsFor(p: typeof positions.positions[number]): { amt0: number; amt1: number; cashUsd: number } {
    if (!meta.value) return { amt0: 0, amt1: 0, cashUsd: 0 }
    const price0 = usd0.value ?? 0
    const price1 = usd1.value ?? 0
    const tgt0 = meta.value.symbol0.toLowerCase()
    const tgt1 = meta.value.symbol1.toLowerCase()
    let amt0 = 0, amt1 = 0, cashUsd = 0
    // examine each of the position's two tokens by symbol + its current USD value
    const legs: { sym: string; usd: number }[] = [
        { sym: p.pool.token0.symbol.toLowerCase(), usd: p.currentValue0Usd ?? 0 },
        { sym: p.pool.token1.symbol.toLowerCase(), usd: p.currentValue1Usd ?? 0 },
    ]
    for (const leg of legs) {
        if (leg.sym === tgt0 && price0 > 0) amt0 += leg.usd / price0          // in-kind token0
        else if (leg.sym === tgt1 && price1 > 0) amt1 += leg.usd / price1     // in-kind token1
        else cashUsd += leg.usd                                               // non-matching → cash
    }
    return { amt0, amt1, cashUsd }
}
// human-readable breakdown of what ONE exit contributes to the target: which token
// goes in-kind (with amount) and how much becomes cash. Drives the per-row clarity
// ("X WAVAX in-kind · $Y as cash") so you can see each source's actual contribution.
function exitContribution(p: typeof positions.positions[number]): string {
    if (!meta.value) return ''
    const e = exitedAmountsFor(p)
    const parts: string[] = []
    if (e.amt0 > 0) parts.push(`${fmtAmt(e.amt0)} ${meta.value.symbol0} in-kind`)
    if (e.amt1 > 0) parts.push(`${fmtAmt(e.amt1)} ${meta.value.symbol1} in-kind`)
    if (e.cashUsd > 0.01) parts.push(`${fmtUsd(e.cashUsd)} as cash`)
    return parts.join(' · ')
}
// total IN-KIND token amounts coming from ALL exited positions (any pair, per-token
// matched). Iterates every queued exit — not just same-pair — so cross-pollination
// sources contribute their matching legs here and their non-matching legs as cash.
const exitedTokens = computed(() => {
    let amt0 = 0, amt1 = 0
    for (const p of exitSourcePositions.value) {
        if (!exitIds.value.has(p.id)) continue
        const e = exitedAmountsFor(p)
        amt0 += e.amt0; amt1 += e.amt1
    }
    return { amt0, amt1 }
})
// non-matching exit legs → generic cash on hand (prefill). Funds target buys via the
// cash-first trade math, exactly like typed cash.
const exitCashUsd = computed(() => {
    let cash = 0
    for (const p of exitSourcePositions.value) {
        if (!exitIds.value.has(p.id)) continue
        cash += exitedAmountsFor(p).cashUsd
    }
    return cash
})
const exitedUsd = computed(() => {
    const p0 = usd0.value ?? 0, p1 = usd1.value ?? 0
    // total pulled out = in-kind token value + cash from non-matching legs
    return exitedTokens.value.amt0 * p0 + exitedTokens.value.amt1 * p1 + exitCashUsd.value
})
const anyExiting = computed(() => exitIds.value.size > 0)

// ── COMMIT model: what gets written to the rebalance/lineage ledger ──
// The locked exits that are actually queued (source-intrinsic, frozen at check).
const lockedExitList = computed(() =>
    [...exitIds.value].map((id) => lockedExits.value[id]).filter((x): x is LockedExit => !!x),
)
// Carried total-return the lineage owes itself = Σ sources' (principal P&L + income).
const carriedReturnUsd = computed(() =>
    lockedExitList.value.reduce((sum, e) => sum + e.principalPnlUsd + e.incomeEarnedUsd, 0),
)
// rolled-over = exit value actually deployed into the new position (carries lineage),
// capped at the deploy total (if you kept some exit value as cash, only the deployed
// slice rolls over). new capital = the rest of the deposit — fresh "buy-the-dip"
// money (typed cash + typed holdings) that never took the loss.
// lineage split: rolled-over = the exit funding (carries the lineage), new-capital =
// your added fresh cash + any held target-pair tokens you contributed (fresh funds,
// no carried loss). Maps onto the funding sources.
const rolledOverUsd = computed(() => exitFundingUsd.value)
const newCapitalUsd = computed(() => addedDepositUsd.value + heldTargetUsd.value)

// ── commit UI state ──
const commitTokenId = ref('')      // the new position's tokenId (if already minted)
const commitNote = ref('')         // optional free text ("P33 loss → vol/vol recovery")
// exit DATE (YYYY-MM-DD) — when the exit actually happened. Defaults to today; editable
// to backdate a catch-up commit logged after the fact (exits are manual, not fetched).
const todayYmd = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` }
const commitExitDate = ref(todayYmd())
// YYYY-MM-DD → ms epoch at LOCAL noon (noon avoids a UTC/local day-shift). Empty or
// invalid → now, so a cleared field never produces a bogus 1970 date.
function exitTsFromDate(ymd: string): number {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd.trim())
    if (!m) return Date.now()
    const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12, 0, 0)
    return Number.isFinite(d.getTime()) ? d.getTime() : Date.now()
}
const commitDone = ref<string | null>(null) // event id after a successful commit
const commitDoneMsg = ref('')      // static confirmation captured at commit (fields reset after)

// ── multi-target recovery (up to 4 total) ──
// Slot 1 is ALWAYS the new position being planned (tokenId or pending). Up to 3 EXTRA
// recovery targets can be added from existing active positions, so one exit's carried
// loss spreads EQUALLY across all designated targets (1..4). Each extra holds the
// picked position's key; '' means an empty (unselected) extra slot, which is dropped.
const extraTargetKeys = ref<string[]>([]) // "chain:tokenId" of each extra target
const MAX_TARGETS = 4

// source position keys (the exits funding this rebalance) — can't recover a loss INTO
// a position that created it, so these are excluded from the extra-target candidates.
const sourceKeys = computed(() => new Set(lockedExitList.value.map((e) => `${e.chain}:${e.id}`)))

// candidate positions for an EXTRA recovery target: any active position that isn't a
// source, isn't the planned new position (by tokenId), and isn't already picked.
function extraCandidates(forSlot: number): typeof positions.positions {
    const picked = new Set(extraTargetKeys.value.filter((_, i) => i !== forSlot).filter(Boolean))
    const plannedKey = commitTokenId.value.trim() ? `${chain.value}:${commitTokenId.value.trim()}` : ''
    return positions.positions.filter((p) => {
        const k = `${p.chain}:${p.id}`
        if (sourceKeys.value.has(k)) return false        // can't target its own source
        if (k === plannedKey) return false               // already the primary target
        if (picked.has(k)) return false                  // picked in another extra slot
        return true
    })
}
function addExtraTarget() {
    if (extraTargetKeys.value.length < MAX_TARGETS - 1) extraTargetKeys.value.push('')
}
function removeExtraTarget(i: number) { extraTargetKeys.value.splice(i, 1) }

// the final target list for record(): slot 1 (planned) + each non-empty extra. Count
// drives the equal split. Pending primary still counts as a (pending) slot.
const resolvedTargets = computed(() => {
    const out: { toChain: string; toTokenId: string | null; toLabel: string; toPoolLabel?: string }[] = []
    // slot 1 — the planned new position (tokenId or pending)
    const tid = commitTokenId.value.trim()
    out.push({
        toChain: chain.value,
        toTokenId: tid || null,
        toLabel: tid ? `${targetPoolLabel.value} #${tid}` : `${targetPoolLabel.value} (pending)`,
        toPoolLabel: targetPoolLabel.value,
    })
    // extra slots — existing active positions
    for (const key of extraTargetKeys.value) {
        if (!key) continue
        const p = positions.positions.find((pp) => `${pp.chain}:${pp.id}` === key)
        if (!p) continue
        out.push({
            toChain: p.chain,
            toTokenId: p.id,
            toLabel: `${p.pool.token0.symbol}/${p.pool.token1.symbol} #${p.id}`,
            toPoolLabel: `${p.pool.token0.symbol}/${p.pool.token1.symbol}`,
        })
    }
    return out
})
const targetCount = computed(() => resolvedTargets.value.length)
// equal-split display: "N targets · X% each · $Y per target"
const splitLabel = computed(() => {
    const n = targetCount.value
    if (n <= 1) return ''
    const pct = (100 / n).toFixed(n === 3 ? 1 : 0)
    const per = Math.abs(carriedReturnUsd.value) / n
    return `${n} targets · ${pct}% each · ${fmtUsd(per)} per target`
})
// validation: duplicate extra keys collapse (guarded in candidates), and any extra must
// resolve to a live position. Returns a blocking message or '' when clear.
const targetWarning = computed(() => {
    const keys = extraTargetKeys.value.filter(Boolean)
    if (new Set(keys).size !== keys.length) return 'Duplicate recovery target — each position can hold only one slice.'
    for (const k of keys) {
        if (sourceKeys.value.has(k)) return "A recovery target can't be one of this exit's own sources."
    }
    return ''
})

// a block-explorer link to help find the freshly-minted position's tokenId.
// Pharaoh's own UI doesn't surface tokenIds, so on Avalanche we point at the CL
// position-manager NFT contract on Snowtrace — your minted position shows up there
// as an ERC-721 with its tokenId (path form: /nft/<manager>/<tokenId>). On Ethereum
// the Uniswap NFT manager's Etherscan token page serves the same purpose.
const targetExplorerUrl = computed(() => {
    if (chain.value === 'ethereum') {
        const mgr = '0xC36442b4a4522E871399CD717aBDD847Ab11cb67' // Uniswap V3 NFT manager
        return `https://etherscan.io/token/${mgr}`
    }
    // Avalanche — Pharaoh CL NFT position manager on Snowtrace
    const mgr = '0x0B4478e810D48B5882D4019D435A2f864Bab4F39'
    return `https://snowtrace.io/token/${mgr}`
})
const explorerHint = computed(() =>
    chain.value === 'ethereum'
        ? 'find your new position NFT (tokenId) on Etherscan ↗'
        : 'find your new position NFT (tokenId) on Snowtrace ↗',
)
const targetPoolLabel = computed(() =>
    meta.value ? `${meta.value.symbol0}/${meta.value.symbol1}${meta.value.feeTier ? ' ' + fmtFeeTier(meta.value.feeTier) : ''}` : '',
)

// write the rebalance event. pending=true commits without a tokenId (link later via
// the orphan-assignment step on a refresh). Returns nothing; sets commitDone.
function commitRebalance(pending: boolean) {
    if (!anyExiting.value || !meta.value) return
    if (targetWarning.value) return // blocked by validation
    // build the target list. When committing as pending, force slot 1 to pending (drop
    // its tokenId) while keeping any chosen extra targets as real recovery positions.
    const targets = resolvedTargets.value.map((t, i) =>
        i === 0 && pending ? { ...t, toTokenId: null, toLabel: `${targetPoolLabel.value} (pending)` } : t,
    )
    const id = rebalance.record({
        targets,
        sources: lockedExitList.value.map((e) => ({
            key: `${e.chain}:${e.id}`,
            label: e.label,
            exitUsd: e.exitUsd,
            basisUsd: e.basisUsd,
            principalPnlUsd: e.principalPnlUsd,
            incomeEarnedUsd: e.incomeEarnedUsd,
            partial: false,
        })),
        rolledOverUsd: rolledOverUsd.value,
        newCapitalUsd: newCapitalUsd.value,
        note: commitNote.value.trim() || undefined,
        exitTs: exitTsFromDate(commitExitDate.value),
    })
    // capture a static confirmation BEFORE clearing (the message depends on fields
    // we're about to reset), then clear the whole staged rebalance.
    const tid = commitTokenId.value.trim()
    const n = targets.length
    const spread = n > 1 ? ` across ${n} recovery targets` : ''
    commitDoneMsg.value = (!pending && tid)
        ? `✓ Rebalance recorded → #${tid}${spread}.`
        : `✓ Rebalance recorded (pending — link the new position on your next refresh)${spread}.`
    clearStagedRebalance()
    commitDone.value = id
}

// EFFECTIVE held amounts = typed holdings + exited position tokens. The trade
// math (result), heldUsd, and baseline all read these so exit capital flows in.
const effectiveHeld0 = computed(() => n(have0.value) + exitedTokens.value.amt0)
const effectiveHeld1 = computed(() => n(have1.value) + exitedTokens.value.amt1)

// NOTE: exits no longer prefill the target-deposit field. The exit value is the
// PRIMARY funding source, shown separately (exitFundingUsd), and the target-deposit
// field is now ONLY your own added capital. Total deploy = exits + your deposit (see
// deployUsd). This keeps the two scopes clean: the entry 'clear' touches only your
// typed deposit, the rebalance 'clear exits' touches only the exit source — neither
// reaches into the other's number.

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
// Same-pair exits get full phase-2 facts (IL/drift are pair-relative — only
// meaningful vs the target pool). Cross-pair exits show their frozen figures only.
const samePairIds = computed(() => new Set(samePairPositions.value.map((p) => p.id)))
const exitedRows = computed<{ p: ExitedPos; f: Phase2 | null; samePair: boolean }[]>(() =>
    exitSourcePositions.value
        .filter((p) => exitIds.value.has(p.id))
        .map((p) => {
            const samePair = samePairIds.value.has(p.id)
            return { p, f: samePair ? phase2For(p) : null, samePair }
        }),
)

// aggregate loss + value across all exited positions. Days-to-recover must be
// recomputed from SUMMED loss and SUMMED value (you can't add two positions'
// day counts — it's loss ÷ earn-rate, not additive). Observed APR is the
// value-weighted mean of the positions that HAVE an observed rate.
const exitedAgg = computed(() => {
    let il = 0, total = 0, value = 0
    let obsWeighted = 0, obsValue = 0
    for (const { p, f } of exitedRows.value) {
        if (!f) continue // cross-pair exit: no pair-relative IL/recover math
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
    if (restoring) return // don't clobber saved state mid-restore
    try {
        localStorage.setItem(LS_KEY, JSON.stringify({
            chain: chain.value, poolAddress: poolAddress.value, mode: mode.value,
            have0: have0.value, have1: have1.value, cashUsd: cashUsd.value,
            targetPct0: targetPct0.value, targetUsd: targetUsd.value,
            lowerPrice: lowerPrice.value, upperPrice: upperPrice.value,
            priceOverride: priceOverride.value, inverted: inverted.value,
            // rebalance queue: the exit selection + the figures LOCKED at check time, plus
            // the in-progress commit fields — so a round-trip to the portfolio and back
            // doesn't lose a staged rebalance.
            exitIds: [...exitIds.value],
            lockedExits: lockedExits.value,
            commitTokenId: commitTokenId.value, commitNote: commitNote.value,
            extraTargetKeys: [...extraTargetKeys.value],
            commitExitDate: commitExitDate.value,
        }))
    } catch { /* storage full/blocked — fine */ }
}
// autosave on any input change (incl. the exit queue + commit fields)
watch(
    [chain, poolAddress, mode, have0, have1, cashUsd, targetPct0, targetUsd, lowerPrice, upperPrice, priceOverride, inverted, exitIds, lockedExits, commitTokenId, commitNote, extraTargetKeys, commitExitDate],
    saveState,
    { deep: true },
)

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
        restoring = true // suppress the pool-change clear + mid-restore saves
        chain.value = s.chain ?? 'avalanche'
        poolAddress.value = s.poolAddress ?? ''
        mode.value = s.mode ?? 'beginner'
        have0.value = s.have0 ?? ''; have1.value = s.have1 ?? ''; cashUsd.value = s.cashUsd ?? ''
        targetPct0.value = s.targetPct0 ?? '50'; targetUsd.value = s.targetUsd ?? ''
        lowerPrice.value = s.lowerPrice ?? ''; upperPrice.value = s.upperPrice ?? ''
        priceOverride.value = s.priceOverride ?? ''; inverted.value = !!s.inverted
        // restore the staged rebalance queue (locked figures survive the round-trip)
        if (Array.isArray(s.exitIds)) exitIds.value = new Set(s.exitIds)
        if (s.lockedExits && typeof s.lockedExits === 'object') lockedExits.value = s.lockedExits
        commitTokenId.value = s.commitTokenId ?? ''; commitNote.value = s.commitNote ?? ''
        if (Array.isArray(s.extraTargetKeys)) extraTargetKeys.value = s.extraTargetKeys
        if (typeof s.commitExitDate === 'string' && s.commitExitDate) commitExitDate.value = s.commitExitDate
        if (poolAddress.value) await loadPool()
    } catch { /* corrupt state — ignore */ } finally {
        restoring = false
    }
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

            <!-- config inputs in TWO columns to use the horizontal space before the exit
           /rebalance section below: left = holdings + mode; right = range + add +
           funding + width. Stacks on narrow screens. -->
            <div class="pl-config">
                <div class="pl-config-col">
                    <!-- holdings: pair tokens + plain cash -->
                    <div class="pl-holdings">
                        <span class="pl-label">{{ anyExiting ? 'Also contribute' : 'You hold' }}</span>
                        <div class="pl-hold-row">
                            <input v-model="have0" type="number" step="any" :placeholder="meta.symbol0"
                                class="pl-field num" />
                            <span class="pl-tok subtle">{{ meta.symbol0 }}</span>
                            <span class="pl-eq subtle">{{ have0Usd != null ? '≈ ' + fmtUsd(have0Usd) : '' }}</span>
                        </div>
                        <div class="pl-hold-row">
                            <input v-model="have1" type="number" step="any" :placeholder="meta.symbol1"
                                class="pl-field num" />
                            <span class="pl-tok subtle">{{ meta.symbol1 }}</span>
                            <span class="pl-eq subtle">{{ have1Usd != null ? '≈ ' + fmtUsd(have1Usd) : '' }}</span>
                        </div>
                        <!-- standalone cash only in ENTRY mode. In rebalance, "Add" below is the
             fresh-cash lever (cash = Add there), so this row would be redundant. -->
                        <div class="pl-hold-row" v-if="!anyExiting">
                            <input v-model="cashUsd" type="number" step="any" placeholder="cash" class="pl-field num" />
                            <span class="pl-tok subtle">$ cash</span>
                            <span class="pl-eq subtle">{{ cashNum > 0 ? '≈ ' + fmtUsd(cashNum) : '' }}</span>
                        </div>
                        <div v-if="!anyExiting" class="pl-held-total subtle num">Total deployable: {{ fmtUsd(heldUsd) }}
                        </div>
                        <div v-else class="pl-held-total subtle">held target-pair tokens add to your deploy below</div>
                    </div>

                    <!-- mode -->
                    <div class="pl-modes">
                        <button :class="{ active: mode === 'beginner' }" @click="mode = 'beginner'">Beginner (ratio +
                            $)</button>
                        <button :class="{ active: mode === 'custom' }" @click="mode = 'custom'">Custom (range)</button>
                    </div>
                </div><!-- /pl-config-col (left) -->

                <div class="pl-config-col">
                    <!-- beginner: target ratio + $ -->
                    <div v-if="mode === 'beginner'" class="pl-mode-in">
                        <span class="pl-label">Target</span>
                        <input v-model="targetPct0" type="number" step="any" class="pl-field pl-pct num"
                            :disabled="hasRange"
                            :title="hasRange ? 'Range sets the ratio — clear the width to set it manually' : ''" />
                        <span class="subtle" :class="{ 'pl-muted-out': hasRange }">% in {{ meta.symbol0 }} by $</span>
                        <input v-model="targetUsd" type="number" step="any" placeholder="$"
                            class="pl-field num pl-deploy-in" />
                        <span class="subtle">{{ anyExiting ? 'to ADD to exits' : 'to deploy' }}
                            <em v-if="anyExiting" class="pl-hint">— extra capital on top of your exit funding
                                (optional)</em>
                            <em v-else class="pl-hint">— blank: buy to match what you hold</em>
                        </span>
                        <span v-if="hasRange" class="subtle pl-ratio-note">ratio set by the range below</span>
                    </div>

                    <!-- custom: range (tick-stepped) -->
                    <div v-else class="pl-mode-in">
                        <span class="pl-label">Range</span>
                        <input v-model="lowerPrice" type="number" :step="priceStep" placeholder="lower"
                            class="pl-field num" />
                        <span class="subtle">to</span>
                        <input v-model="upperPrice" type="number" :step="priceStep" placeholder="upper"
                            class="pl-field num" />
                        <span class="subtle">{{ priceUnit }}</span>
                    </div>

                    <!-- deploy-$ target (both modes): blank = anchor on holdings (buy the
           complementary side only); a value = size to that total (the max-out).
           On rebalance it's PREFILLED with the exit value (the exit amount becomes
           the target), so cash funds the buy instead of growing the deposit. -->
                    <div v-if="mode === 'custom'" class="pl-mode-in">
                        <span class="pl-label">{{ anyExiting ? 'Add' : 'Deploy' }}</span>
                        <input v-model="targetUsd" type="number" step="any" placeholder="$"
                            class="pl-field num pl-deploy-in" />
                        <span class="subtle">{{ anyExiting ? 'on top of exits' : 'total' }}
                            <em v-if="anyExiting" class="pl-hint">— extra capital on top of your exit funding
                                (optional)</em>
                            <em v-else class="pl-hint">— blank: buy to match what you hold; set a value to size up</em>
                        </span>
                    </div>

                    <!-- funding breakdown (rebalance only): exits are the primary source; your
           added deposit sits on top; total is the two summed. Makes the scopes
           explicit so neither 'clear' reaches into the other's number. -->
                    <div v-if="anyExiting" class="pl-funding num">
                        <span class="pl-fund-line"><span class="subtle">From exits</span> {{ fmtUsd(exitFundingUsd) }}
                            <em class="pl-hint">primary source</em></span>
                        <span class="pl-fund-line" v-if="addedDepositUsd > 0"><span class="subtle">+ Added cash</span>
                            {{ fmtUsd(addedDepositUsd) }} <em class="pl-hint">buy-the-dip</em></span>
                        <span class="pl-fund-line" v-if="heldTargetUsd > 0"><span class="subtle">+ Held {{ meta.symbol0
                                }}/{{ meta.symbol1 }}</span> {{ fmtUsd(heldTargetUsd) }} <em class="pl-hint">tokens you
                                contribute</em></span>
                        <span class="pl-fund-line pl-fund-total"><span class="subtle">= Total deploy</span> <strong>{{
                                fmtUsd(deployUsd) }}</strong></span>
                    </div>

                    <!-- quick-width presets (±% around current price) — both modes -->
                    <div v-if="currentPrice != null" class="pl-presets">
                        <span class="pl-label">{{ mode === 'beginner' ? 'Range' : 'Quick width' }}</span>
                        <button v-for="pct in WIDTH_PRESETS" :key="pct" class="pl-preset"
                            :class="{ active: activePreset === pct }" @click="applyWidthPreset(pct)">±{{ pct
                            }}%</button>
                        <span class="subtle pl-preset-hint">
                            {{ mode === 'beginner' ? 'the range sets your token ratio' : 'or type bounds above' }}
                        </span>
                        <button v-if="hasRange" class="pl-clear-range" @click="clearRangeAndTarget"
                            title="Clear the range and the target deposit">clear</button>
                    </div>
                </div><!-- /pl-config-col (right) -->
            </div><!-- /pl-config -->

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

            <!-- fund ladder (left) + range bar overlay (right) sit side by side. When the
           ladder is collapsed (hidden, or "queued only"), it goes compact and the
           range bar grows to fill the freed horizontal space — the range bar is the
           spatial read on the new pair strategy, so it earns the room. -->
            <div class="pl-fund-overlay-row" :class="{ 'ladder-compact': !showFundLadder || effectiveCollapsed }">
                <!-- ── FUND FROM POSITIONS ── the exit-source ladder over ALL active positions
           (cross-pollination). Same-pair positions ALSO appear in the range bar on
           the right; this ladder is the superset. Collapsed by default. -->
                <div class="pl-fund">
                    <div class="pl-fund-head">
                        <label class="pl-fund-toggle">
                            <input type="checkbox" v-model="showFundLadder" />
                            <span>Fund from positions</span>
                            <span class="subtle">— {{ exitSourcePositions.length }} active on {{ chainLabel(chain)
                                }}<template v-if="anyExiting">, {{ exitIds.size }} queued</template></span>
                        </label>
                        <!-- collapse toggle: available whenever the ladder is open. Shows "queued
               only" when there's a queue to collapse to, and "show all" whenever
               we're collapsed — so you can always get back to the full list even
               after unselecting the last source. -->
                        <button v-if="showFundLadder && (anyExiting || fundCollapsed)" class="pl-fund-collapse"
                            @click="fundCollapsed = !fundCollapsed">
                            {{ effectiveCollapsed ? `show all ${exitSourcePositions.length}` : 'queued only' }}
                        </button>
                    </div>
                    <div v-if="showFundLadder" class="pl-fund-body">
                        <ul class="pl-fund-list">
                            <li v-for="p in fundLadder" :key="p.id" class="pl-fund-row"
                                :class="{ queued: exitIds.has(p.id), 'cross-pair': !samePairIds.has(p.id) }">
                                <label class="pl-fund-check">
                                    <input type="checkbox" :checked="exitIds.has(p.id)"
                                        :disabled="(p.currentValueUsd ?? ((p.currentValue0Usd ?? 0) + (p.currentValue1Usd ?? 0))) <= 0"
                                        @change="toggleExit(p.id)" />
                                    <span class="pl-fund-main">
                                        <span class="pl-fund-top">
                                            <span class="pl-fund-pair">{{ p.pool.token0.symbol }}/{{
                                                p.pool.token1.symbol }}</span>
                                            <span class="subtle pl-fund-id">#{{ p.id }}</span>
                                            <span class="pl-fund-val num">{{ fmtUsd(p.currentValueUsd ??
                                                ((p.currentValue0Usd ?? 0)
                                                + (p.currentValue1Usd ?? 0))) }}</span>
                                        </span>
                                        <span class="pl-fund-tag" :class="samePairIds.has(p.id) ? 'same' : 'cross'">
                                            {{ samePairIds.has(p.id) ? 'same pair — in-kind' : '→ cash + matched legs'
                                            }}
                                        </span>
                                    </span>
                                </label>
                            </li>
                        </ul>
                        <p class="subtle pl-fund-note">
                            Each exited token that matches a target token flows in-kind; non-matching tokens become
                            cash on hand. Values lock in when you check a position.
                        </p>
                    </div>
                </div>

                <!-- position overlay: planned range in context of existing positions (RIGHT) -->
                <div v-if="canOverlay" class="pl-overlay">
                    <label class="pl-overlay-toggle">
                        <input type="checkbox" v-model="showPositions" />
                        <span>Show range bar</span>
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
                            in the exact pool you're planning. Check <strong>Exit</strong> here or in the fund ladder.
                        </p>
                    </div>
                </div>
            </div><!-- /pl-fund-overlay-row -->

            <!-- rebalance detail: exiting positions fund the new one; drift + phase-2 facts -->
            <div v-if="anyExiting" class="pl-rebal">
                <div class="pl-rebal-head">
                    <span class="pl-label">Rebalance — exiting {{ exitIds.size }}</span>
                    <span class="subtle">{{ fmtUsd(exitedUsd) }} → the new position</span>
                    <button class="pl-relock" @click="relockExits"
                        title="Re-capture all queued sources' current values at right-now prices (after a price move)">↻
                        re-lock
                        values</button>
                    <button class="pl-clear" @click="clearStagedRebalance"
                        title="Unqueue all exit sources (your typed deposit is kept)">✕ clear exits</button>
                </div>

                <!-- two columns: exit detail (left) · complete-rebalance (right), so the
                 whole task fits side by side instead of a tall scroll. -->
                <div class="pl-rebal-grid">
                    <div class="pl-rebal-detail">
                        <!-- aggregate contribution: in-kind tokens going straight in vs cash to swap -->
                        <div class="pl-rebal-compose subtle num">
                            <template v-if="exitedTokens.amt0 > 0">{{ fmtAmt(exitedTokens.amt0) }} {{ meta.symbol0
                                }}</template>
                            <template v-if="exitedTokens.amt0 > 0 && exitedTokens.amt1 > 0"> · </template>
                            <template v-if="exitedTokens.amt1 > 0">{{ fmtAmt(exitedTokens.amt1) }} {{ meta.symbol1
                                }}</template>
                            <template v-if="(exitedTokens.amt0 > 0 || exitedTokens.amt1 > 0) && exitCashUsd > 0.01"> go
                                in directly</template>
                            <template v-if="exitCashUsd > 0.01"><template
                                    v-if="exitedTokens.amt0 > 0 || exitedTokens.amt1 > 0"> · </template>{{
                                fmtUsd(exitCashUsd) }} as cash to swap into the ratio</template>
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
                            <li v-for="{ p, f, samePair } in exitedRows" :key="p.id" class="pl-rebal-item">
                                <div class="pl-rebal-row1">
                                    <strong>{{ p.pool.token0.symbol }}/{{ p.pool.token1.symbol }} #{{ p.id }}</strong>
                                    <span class="subtle">{{ fmtUsd((p.currentValue0Usd ?? 0) + (p.currentValue1Usd ??
                                        0)) }}</span>
                                    <span v-if="samePair && driftFor(p).driftPct != null" class="subtle">
                                        drift {{ driftFor(p).driftPct! >= 0 ? '+' : '' }}{{
                                        driftFor(p).driftPct!.toFixed(1) }}%
                                        from entry
                                    </span>
                                    <span v-if="samePair && driftFor(p).outOfRange" class="subtle">
                                        {{ driftFor(p).outOfRange!.pct.toFixed(1) }}% {{ driftFor(p).outOfRange!.side }}
                                        range
                                    </span>
                                    <span v-if="!samePair" class="pl-fund-tag cross">cross-pair → cash + matched
                                        legs</span>
                                </div>
                                <!-- what this exit actually contributes to the target (in-kind vs cash) -->
                                <div class="pl-rebal-contrib subtle">→ {{ exitContribution(p) }}</div>
                                <!-- phase 2 (same-pair only): IL + total P&L side by side, with attribution -->
                                <div v-if="f" class="pl-rebal-loss">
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
                                        price move {{ f.attribution.directional >= 0 ? '+' : '' }}{{
                                            (f.attribution.directional *
                                        100).toFixed(1) }}%
                                        · IL from LP {{ f.ilFrac != null ? (f.ilFrac * 100).toFixed(2) + '%' : '—' }}
                                        <span class="pl-attr-hint">(how much of the P&amp;L was the token price vs.
                                            being in the
                                            pool)</span>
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
                                <template v-else>Projected = pool's {{ projectedAprIsReal ? 'realized' : 'estimated' }}
                                    yield at full TVL; your share depends on competing liquidity.</template>
                                <template v-if="anyObserved"> Observed = your own rate on the exited
                                    position(s).</template>
                                Total-P&amp;L recovery assumes fees offset a market move.
                            </p>
                        </div>

                        <p class="subtle pl-rebal-note">
                            Exited tokens are added to your holdings above and traded into the new range's ratio
                            (cash-first). Drift = how far the pair price moved from where you opened;
                            IL = divergence vs holding; P&amp;L = all-in vs your entry capital.
                        </p>
                    </div><!-- /pl-rebal-detail (left) -->

                    <div class="pl-rebal-complete">
                        <!-- ── COMPLETE REBALANCE ── writes the lineage event. Accountability:
             carried total-return (principal P&L + income) the new position must earn
             back; rolled-over vs buy-the-dip capital split. -->
                        <div class="pl-commit">
                            <div class="pl-commit-head">
                                <span class="pl-label">Complete rebalance</span>
                                <span class="subtle">writes a lineage record — the new position's recovery is tracked
                                    against
                                    it</span>
                            </div>

                            <!-- two columns: lineage facts (left) · commit inputs + actions (right) -->
                            <div class="pl-commit-grid">
                                <div class="pl-commit-facts num">
                                    <div class="pl-cf lead">
                                        <span class="pl-label">Carried total return</span>
                                        <strong :class="{ neg: carriedReturnUsd < 0, pos: carriedReturnUsd >= 0 }">
                                            {{ carriedReturnUsd >= 0 ? '+' : '−' }}{{ fmtUsd(abs(carriedReturnUsd)) }}
                                        </strong>
                                        <span class="sub">{{ carriedReturnUsd < 0
                                            ? 'owed back as total return to break even' : 'lineage enters in profit'
                                                }}</span>
                                    </div>
                                    <div class="pl-cf-row">
                                        <div class="pl-cf">
                                            <span class="pl-label">Rolled over</span>
                                            <strong>{{ fmtUsd(rolledOverUsd) }}</strong>
                                            <span class="sub">carries the lineage</span>
                                        </div>
                                        <div class="pl-cf">
                                            <span class="pl-label">New capital</span>
                                            <strong>{{ fmtUsd(newCapitalUsd) }}</strong>
                                            <span class="sub">fresh funds — helps recover, carries no loss</span>
                                        </div>
                                    </div>
                                </div>

                                <div class="pl-commit-form">
                                    <div class="pl-commit-daterow">
                                        <label class="pl-commit-datelbl">Exit date</label>
                                        <input v-model="commitExitDate" type="date" class="pl-field pl-commit-date"
                                            :max="todayYmd()" />
                                        <span class="subtle pl-commit-datehint">backdate for a catch-up commit</span>
                                    </div>
                                    <input v-model="commitNote" type="text" class="pl-field pl-commit-notefield"
                                        placeholder="note (optional) — e.g. P33 loss → vol/vol recovery" />
                                    <div class="pl-commit-target">
                                        <input v-model="commitTokenId" type="text" class="pl-field pl-commit-tid"
                                            placeholder="new position tokenId (recovery target 1)" />
                                        <a v-if="targetExplorerUrl" :href="targetExplorerUrl" target="_blank"
                                            rel="noopener" class="pl-commit-explorer" :title="explorerHint">find tokenId
                                            ↗</a>
                                    </div>

                                    <!-- EXTRA recovery targets (up to 3 more) — spread the exit's loss across
                   several active earners. Equal split across all designated targets. -->
                                    <div class="pl-targets">
                                        <div v-for="(key, i) in extraTargetKeys" :key="i" class="pl-target-row">
                                            <select v-model="extraTargetKeys[i]" class="pl-field pl-target-sel">
                                                <option value="">— choose a recovery target —</option>
                                                <option v-for="p in extraCandidates(i)" :key="`${p.chain}:${p.id}`"
                                                    :value="`${p.chain}:${p.id}`">
                                                    {{ p.pool.token0.symbol }}/{{ p.pool.token1.symbol }} #{{ p.id }} ·
                                                    {{
                                                    fmtUsd(p.currentValueUsd) }}
                                                </option>
                                            </select>
                                            <button class="pl-target-rm" @click="removeExtraTarget(i)"
                                                title="Remove this recovery target">✕</button>
                                        </div>
                                        <button v-if="extraTargetKeys.length < MAX_TARGETS - 1" class="pl-target-add"
                                            @click="addExtraTarget">+ add recovery target</button>
                                        <p v-if="splitLabel" class="pl-split num">{{ splitLabel }}</p>
                                        <p v-if="targetWarning" class="pl-target-warn">{{ targetWarning }}</p>
                                    </div>

                                    <div class="pl-commit-actions">
                                        <button class="pl-commit-btn primary"
                                            :disabled="!commitTokenId.trim() || !!targetWarning"
                                            @click="commitRebalance(false)">Complete with tokenId</button>
                                        <button class="pl-commit-btn" :disabled="!!targetWarning"
                                            @click="commitRebalance(true)">Commit as pending</button>
                                    </div>
                                    <p v-if="commitDone" class="pl-commit-done">{{ commitDoneMsg }}</p>
                                    <p v-else class="subtle pl-commit-hint">
                                        No tokenId yet? Commit as pending and link the new position on your next
                                        refresh.
                                    </p>
                                </div>
                            </div>
                        </div>
                    </div><!-- /pl-rebal-complete (right) -->
                </div><!-- /pl-rebal-grid -->
            </div>

            <!-- post-commit confirmation — shown after the staged rebalance clears (queue
           empties on commit, so the rebalance section above is gone). Dismisses on
           the next staging action. -->
            <div v-if="commitDone && !anyExiting" class="pl-committed">
                <span>{{ commitDoneMsg }}</span>
                <button class="pl-committed-x" @click="commitDone = null" aria-label="Dismiss">✕</button>
            </div>
        </template>
    </div>
</template>

<style scoped>
.planner {
    max-width: 1040px;
}

/* config inputs in two columns (left: holdings + mode · right: range + add +
   funding + width) to use the horizontal space before the exit/rebalance section.
   Stacks on narrow screens. */
.pl-config {
    display: grid;
    grid-template-columns: minmax(300px, 1fr) minmax(320px, 1fr);
    gap: 10px 28px;
    align-items: start;
    margin-bottom: 4px;
}

.pl-config-col {
    display: flex;
    flex-direction: column;
    gap: 10px;
    min-width: 0;
}

@media (max-width: 720px) {
    .pl-config {
        grid-template-columns: 1fr;
    }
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

/* rebalance funding breakdown: exits + your deposit = total deploy */
.pl-funding {
    display: flex;
    flex-direction: column;
    gap: 2px;
    margin: 2px 0 10px;
    padding: 8px 10px;
    border-radius: 6px;
    background: color-mix(in srgb, var(--gold) 4%, transparent);
    border: 1px solid color-mix(in srgb, var(--gold) 20%, var(--line));
    font-size: 12.5px;
}

.pl-fund-line {
    display: flex;
    align-items: baseline;
    gap: 6px;
}

.pl-fund-total {
    margin-top: 2px;
    padding-top: 4px;
    border-top: 1px solid color-mix(in srgb, var(--line) 60%, transparent);
}

.pl-fund-total strong {
    font-size: 14px;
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

/* trades (left) + summary metrics (right) side by side, using the wider planner.
   Stacks on narrow screens. */
.pl-out {
    margin-top: 12px;
    padding: 12px 14px;
    border: 1px solid color-mix(in srgb, var(--gold) 30%, var(--line));
    border-radius: 8px;
    background: color-mix(in srgb, var(--gold) 4%, transparent);
    display: grid;
    grid-template-columns: minmax(280px, 1fr) minmax(320px, 1.3fr);
    gap: 16px 24px;
    align-items: start;
}

@media (max-width: 720px) {
    .pl-out {
        grid-template-columns: 1fr;
    }
}

.pl-trade {
    margin-bottom: 0;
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
/* range bar is the PROMINENT element (the spatial read on the new pair strategy);
   the fund ladder is the compact companion. When the ladder is EXPANDED it needs
   room so its rows don't collide; when COLLAPSED (.ladder-compact) it shrinks and
   the range bar grows to fill. Both stack full-width on a narrow screen. */
.pl-fund-overlay-row {
    display: flex;
    gap: 20px;
    flex-wrap: wrap;
    align-items: flex-start;
    margin-top: 16px;
    border-top: 1px solid var(--line);
    padding-top: 12px;
}

.pl-fund {
    flex: 1 1 320px;
    min-width: 300px;
}

.pl-fund-overlay-row>.pl-overlay {
    flex: 1 1 380px;
    min-width: 340px;
    margin-top: 0;
    border-top: none;
    padding-top: 0;
}

/* collapsed: ladder gives up its width, range bar takes over */
.pl-fund-overlay-row.ladder-compact>.pl-fund {
    flex: 0 0 auto;
    min-width: 0;
    max-width: 340px;
}

.pl-fund-overlay-row.ladder-compact>.pl-overlay {
    flex: 1 1 auto;
    min-width: 420px;
}

@media (max-width: 660px) {

    .pl-fund,
    .pl-fund-overlay-row>.pl-overlay,
    .pl-fund-overlay-row.ladder-compact>.pl-fund,
    .pl-fund-overlay-row.ladder-compact>.pl-overlay {
        flex-basis: 100%;
        max-width: none;
        min-width: 0;
    }
}

.pl-fund-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
}

.pl-fund-toggle {
    display: flex;
    align-items: center;
    gap: 7px;
    font-size: 12.5px;
    cursor: pointer;
}

.pl-fund-toggle input {
    cursor: pointer;
}

.pl-fund-collapse {
    border: 1px solid var(--line);
    background: var(--panel);
    color: var(--muted);
    border-radius: 6px;
    padding: 2px 9px;
    font-size: 11px;
    cursor: pointer;
    white-space: nowrap;
}

.pl-fund-collapse:hover {
    color: var(--text);
    border-color: var(--gold);
}

.pl-fund-body {
    margin-top: 8px;
}

.pl-fund-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 3px;
    max-height: 260px;
    overflow-y: auto;
    overflow-x: hidden;
}

/* two-line row: [pair · #id ········ value] / [tag] — value pinned right, tag below,
   so nothing collides even in a narrow column. */
.pl-fund-row {
    padding: 5px 8px;
    border-radius: 6px;
    border: 1px solid var(--line);
    background: var(--panel);
    font-size: 12px;
}

.pl-fund-row.queued {
    border-color: color-mix(in srgb, var(--gold) 45%, var(--line));
    background: color-mix(in srgb, var(--gold) 6%, var(--panel));
}

.pl-fund-check {
    display: flex;
    align-items: flex-start;
    gap: 7px;
    cursor: pointer;
    min-width: 0;
}

.pl-fund-check input {
    cursor: pointer;
    margin-top: 2px;
    flex: 0 0 auto;
}

.pl-fund-main {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
    flex: 1 1 auto;
}

.pl-fund-top {
    display: flex;
    align-items: baseline;
    gap: 6px;
    min-width: 0;
}

.pl-fund-pair {
    font-weight: 600;
    white-space: nowrap;
}

.pl-fund-id {
    font-size: 11px;
    white-space: nowrap;
}

.pl-fund-val {
    margin-left: auto;
    flex: 0 0 auto;
    white-space: nowrap;
    font-weight: 600;
}

.pl-fund-tag {
    font-size: 9.5px;
    padding: 1px 5px;
    border-radius: 4px;
    white-space: nowrap;
    align-self: flex-start;
}

.pl-fund-tag.same {
    background: color-mix(in srgb, var(--gold) 15%, transparent);
    color: var(--gold);
}

.pl-fund-tag.cross {
    background: color-mix(in srgb, var(--muted) 15%, transparent);
    color: var(--muted);
}

.pl-fund-note {
    font-size: 10.5px;
    margin: 6px 0 0;
    line-height: 1.5;
}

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

/* complete-rebalance commit block */
.pl-commit {
    margin-top: 12px;
    padding: 10px 12px;
    border-radius: 8px;
    border: 1px solid color-mix(in srgb, var(--gold) 30%, var(--line));
    background: color-mix(in srgb, var(--gold) 4%, transparent);
}

.pl-commit-head {
    display: flex;
    align-items: baseline;
    gap: 10px;
    flex-wrap: wrap;
    margin-bottom: 8px;
}

/* two columns: facts | form. Stacks on narrow. */
.pl-commit-grid {
    display: grid;
    grid-template-columns: minmax(180px, 1fr) minmax(220px, 1.2fr);
    gap: 16px;
    align-items: start;
}

@media (max-width: 620px) {
    .pl-commit-grid {
        grid-template-columns: 1fr;
    }
}

.pl-commit-facts {
    display: flex;
    flex-direction: column;
    gap: 8px;
}

.pl-cf-row {
    display: flex;
    gap: 16px;
    flex-wrap: wrap;
}

.pl-cf {
    display: flex;
    flex-direction: column;
    gap: 1px;
}

.pl-cf.lead strong {
    font-size: 18px;
}

.pl-cf strong {
    font-size: 14px;
}

.pl-cf strong.pos {
    color: var(--green);
}

.pl-cf strong.neg {
    color: var(--red);
}

.pl-cf .sub {
    font-size: 10px;
    color: var(--muted);
}

.pl-commit-form {
    display: flex;
    flex-direction: column;
    gap: 8px;
}

.pl-commit-notefield {
    width: 100%;
}

.pl-commit-target {
    display: flex;
    align-items: center;
    gap: 8px;
}

.pl-commit-tid {
    flex: 1 1 auto;
}

.pl-commit-explorer {
    font-size: 11.5px;
    color: var(--gold);
    text-decoration: none;
    white-space: nowrap;
}

.pl-commit-explorer:hover {
    text-decoration: underline;
}

/* exit-date row */
.pl-commit-daterow {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
}

.pl-commit-datelbl {
    font-size: 11.5px;
    color: var(--muted);
    text-transform: uppercase;
    letter-spacing: 0.04em;
}

.pl-commit-date {
    width: auto;
    flex: 0 0 auto;
}

.pl-commit-datehint {
    font-size: 11px;
}

/* multi-target recovery picker */
.pl-targets {
    display: flex;
    flex-direction: column;
    gap: 6px;
    margin-top: 2px;
}

.pl-target-row {
    display: flex;
    align-items: center;
    gap: 6px;
}

.pl-target-sel {
    flex: 1 1 auto;
    min-width: 0;
}

.pl-target-rm {
    border: 1px solid var(--line);
    background: var(--panel);
    color: var(--muted);
    border-radius: 6px;
    padding: 3px 8px;
    font-size: 11px;
    cursor: pointer;
    flex-shrink: 0;
}

.pl-target-rm:hover {
    color: var(--text);
    border-color: var(--muted);
}

.pl-target-add {
    align-self: flex-start;
    border: 1px dashed var(--line);
    background: none;
    color: var(--muted);
    border-radius: 6px;
    padding: 3px 10px;
    font-size: 11.5px;
    cursor: pointer;
}

.pl-target-add:hover {
    color: var(--text);
    border-color: var(--muted);
}

.pl-split {
    font-size: 11.5px;
    color: var(--gold);
    margin: 2px 0 0;
}

.pl-target-warn {
    font-size: 11.5px;
    color: var(--amber, #d9a441);
    margin: 2px 0 0;
}

.pl-commit-actions {
    display: flex;
    gap: 8px;
    flex-wrap: wrap;
}

.pl-commit-btn {
    border: 1px solid var(--line);
    background: var(--panel);
    color: var(--text);
    border-radius: 6px;
    padding: 6px 14px;
    font-size: 12.5px;
    cursor: pointer;
}

.pl-commit-btn:hover:not(:disabled) {
    border-color: var(--gold);
}

.pl-commit-btn.primary {
    border-color: var(--gold);
    background: color-mix(in srgb, var(--gold) 12%, var(--panel));
}

.pl-commit-btn:disabled {
    opacity: 0.5;
    cursor: not-allowed;
}

.pl-commit-done {
    margin: 8px 0 0;
    font-size: 12px;
    color: var(--green);
}

.pl-commit-hint {
    font-size: 10.5px;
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

/* rebalance body in two columns: exit detail (left) · complete-rebalance (right),
   so the whole task fits side by side. Stacks on narrow. */
.pl-rebal-grid {
    display: grid;
    grid-template-columns: minmax(300px, 1fr) minmax(300px, 1fr);
    gap: 12px 24px;
    align-items: start;
    margin-top: 6px;
}

@media (max-width: 760px) {
    .pl-rebal-grid {
        grid-template-columns: 1fr;
    }
}

.pl-rebal-detail,
.pl-rebal-complete {
    min-width: 0;
}

/* the commit block no longer needs its own border/bg inside the right column */
.pl-rebal-complete .pl-commit {
    margin-top: 0;
}

/* with the whole task now side-by-side, the commit facts/form stack vertically in
   the right column rather than their own inner 2-col grid */
.pl-rebal-complete .pl-commit-grid {
    grid-template-columns: 1fr;
    gap: 10px;
}

.pl-rebal-head {
    display: flex;
    align-items: baseline;
    gap: 10px;
    flex-wrap: wrap;
    margin-bottom: 4px;
}

.pl-relock {
    border: 1px solid var(--line);
    background: var(--panel);
    color: var(--muted);
    border-radius: 6px;
    padding: 2px 9px;
    font-size: 11px;
    cursor: pointer;
    margin-left: auto;
}

.pl-relock:hover {
    color: var(--text);
    border-color: var(--gold);
}

.pl-clear {
    border: 1px solid color-mix(in srgb, var(--red) 40%, var(--line));
    background: var(--panel);
    color: color-mix(in srgb, var(--red) 80%, var(--text));
    border-radius: 6px;
    padding: 2px 9px;
    font-size: 11px;
    cursor: pointer;
}

.pl-clear:hover {
    border-color: var(--red);
    color: var(--red);
    background: color-mix(in srgb, var(--red) 8%, var(--panel));
}

.pl-committed {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    margin-top: 14px;
    padding: 8px 12px;
    border-radius: 8px;
    border: 1px solid color-mix(in srgb, var(--green) 35%, var(--line));
    background: color-mix(in srgb, var(--green) 7%, transparent);
    color: var(--green);
    font-size: 12.5px;
}

.pl-committed-x {
    border: none;
    background: none;
    color: var(--muted);
    cursor: pointer;
    font-size: 13px;
    padding: 0 4px;
}

.pl-committed-x:hover {
    color: var(--text);
}

.pl-attr-hint {
    display: block;
    opacity: 0.75;
    margin-top: 1px;
}

.pl-rebal-compose {
    font-size: 11.5px;
    margin-bottom: 6px;
    line-height: 1.5;
}

.pl-rebal-contrib {
    font-size: 11px;
    margin: 1px 0 2px;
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
    margin-bottom: 8px;
}

.pl-rebal-row1 {
    display: flex;
    align-items: baseline;
    gap: 8px;
    flex-wrap: wrap;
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