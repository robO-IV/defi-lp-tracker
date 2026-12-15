<script setup lang="ts">
import { ref, computed, onMounted } from 'vue'
import Sparkline from './Sparkline.vue'
import HistoryPositionCard from './HistoryPositionCard.vue'
import { useRebalanceStore } from '../stores/rebalanceStore'
import { useClaimsStore } from '../stores/claimsStore'
import { seedLineageFromHistory } from '../services/historyToLineage'
import { seedClaimsFromHistory } from '../services/historyToClaims'
import { seedCategoriesFromHistory } from '../services/historyToCategories'
import { type ObserveItem, usePositionHistoryStore } from '../stores/positionHistoryStore'
import { useCategoryStore } from '../stores/categoryStore'
import { useCorrelationStore } from '../stores/correlationStore'
import { pairTypeInfo, type PairType } from '../services/rebalanceMath'
import CategoryHistoryModal from './CategoryHistoryModal.vue'
import type { PositionGroup } from '../stores/positionsStore'
import type { ChainKey } from '../config/contracts'

/**
 * HistoryLightView — a lightweight, READ-ONLY portfolio view rendered purely from
 * the Pi fetcher's history.json. No live blockchain fetching, no heavy stores: it
 * works on small screens, loads instantly, and serves two roles —
 *   1. the Pi-hosted "light app" (browse to the Pi, see your last-synced portfolio)
 *   2. the full app's fallback when a live refresh fails / on initial load.
 *
 * It shows the LATEST day's snapshot (current state) with a per-position value
 * sparkline built from the retained days, plus a lending/borrowing section (current
 * exposure, no chart). Lineage-recovery hints render only when the browser's
 * rebalanceStore has lineage for a position (available in the in-app fallback; a
 * Pi-hosted standalone has no localStorage lineage, so the hint gracefully omits).
 */

// ── history.json shape (what the Pi writes) ──
interface LpDay { day: string; fetchedAt: string; items: ObserveItem[] }
interface LendingItem {
    chain: string; protocol: string; wallet: string; asset: string
    // underlying amounts (durable truth) — optional so a pre-expansion history.json
    // still parses; the view falls back to USD-only when they're absent.
    suppliedUnderlying?: number; borrowedUnderlying?: number
    utilizationPct?: number; isCollateral?: boolean
    suppliedUsd: number; borrowedUsd: number; netUsd: number
    healthFactor: number | null; aprSupply: number | null; aprBorrow: number | null
}
interface LendingDay { day: string; fetchedAt: string; items: LendingItem[] }
// DLMM (pool-keyed, bin-based) — its own history block. Value as-of-sync like CL;
// amountX/amountY are the durable composition.
interface DlmmLightItem {
    chain: string; wallet: string; pool: string; pairLabel: string; dex: string
    valueUsd: number; amountX: number; amountY: number
    valueXUsd: number | null; valueYUsd: number | null
    inRange: boolean; binCount: number; activeId: number
}
interface DlmmLightDay { day: string; fetchedAt: string; items: DlmmLightItem[] }
interface HistoryFile {
    updatedAt: string; dayCount: number; days: LpDay[]
    lending?: LendingDay[]; dlmm?: DlmmLightDay[]
    lineage?: { events?: Record<string, unknown>; exportedAt?: string | null }
    claims?: { ledgers?: Record<string, unknown>; exportedAt?: string | null }
    categories?: { overrides?: Record<string, unknown>; exportedAt?: string | null }
    // Pi-computed correlation scores, keyed "chain:lo:hi" (the browser can't reach
    // CoinGecko off the dev proxy, so it reads these instead of live-fetching).
    correlations?: Record<string, { score: number | null; days: number; building: boolean; noData?: boolean; window?: number }>
}

// endpoints to try in order (LAN first, then Tailscale). Mirrors the app's sync.
const props = defineProps<{ endpoints?: string[] }>()
const DEFAULT_ENDPOINTS = [
    'http://192.168.0.222:8787/history.json',
    'http://himbeer4-1:8787/history.json',
]

const rebalance = useRebalanceStore()
const claims = useClaimsStore()
const posHistory = usePositionHistoryStore()
const categories = useCategoryStore()
const correlation = useCorrelationStore()

// ONE-HOME RULE: positions that are a `source` in any lineage event have already
// had their claims absorbed into that event's carriedReturnUsd. So their claims
// must NOT be counted again as standalone income here. Build the set of absorbed
// position keys once; a position in it gets claims suppressed as live income.
const lineageSourceKeys = computed(() => {
    const s = new Set<string>()
    for (const e of rebalance.allEvents) {
        for (const src of e.sources ?? []) if (src.key) s.add(src.key)
    }
    return s
})

const loading = ref(true)
const error = ref('')
const history = ref<HistoryFile | null>(null)

async function load() {
    loading.value = true
    error.value = ''
    const urls = (props.endpoints && props.endpoints.length ? props.endpoints : DEFAULT_ENDPOINTS)
    for (const url of urls) {
        try {
            const res = await fetch(url, { cache: 'no-cache' })
            if (!res.ok) continue
            const data = (await res.json()) as HistoryFile
            if (!Array.isArray(data?.days)) continue // wrong shape (e.g. SPA index.html)
            history.value = data
            // Hydrate the records store from the fetched days. The per-position ROWS read
            // history.value directly, but the CATEGORY tiles ask posHistory.heatState /
            // runRateFor, which read posHistory.records — empty in a fresh browser that never
            // ran the live app. Without this, the working-liquidity bar reads "no in-range
            // liquidity" and category APR is $0 even though the positions have in-range
            // history. Ingest is dedup-guarded (by UTC day-key) and computes unlock per the
            // 7-day rule, so the category uplift (position → pair → category) works from real
            // data exactly as it does live.
            posHistory.ingestHistoricalDays(data.days)
            // seed lineage from the file block so recovery bars show on the Pi page /
            // fallback without any browser localStorage (no-op if a local ledger exists).
            seedLineageFromHistory(data.lineage)
            seedClaimsFromHistory(data.claims)
            seedCategoriesFromHistory(data.categories)
            primeCorrelations(data)
            loading.value = false
            return
        } catch { continue }
    }
    error.value = 'Could not reach the history source.'
    loading.value = false
}
// prime correlation scores for the distinct token-address pairs in the latest day, so
// the category blend + any pair readouts resolve. Mirrors the live app's primeCorrelations.
// Pairs whose snapshot lacks addresses (pre-persistence) are simply skipped.
function primeCorrelations(data: HistoryFile) {
    // PREFER the Pi-baked scores: the standalone/served browser can't reach CoinGecko
    // (no /cg-api proxy off the Vite dev server), so a live fetch would fail → "no data".
    // The Pi computed these with CoinGecko access and baked them into history.json.
    if (data.correlations && Object.keys(data.correlations).length) {
        correlation.seedScores(data.correlations)
        return
    }
    // fallback (older snapshots without baked scores): try a live fetch. Works only when
    // the page IS served by the Vite dev server; otherwise it resolves to "no data".
    const latest = data.days?.at(-1)
    if (!latest) return
    const seen = new Set<string>()
    const pairs: { chain: ChainKey; a: string; b: string }[] = []
    for (const it of latest.items) {
        const a = it.token0Address, b = it.token1Address
        if (!a || !b) continue
        const [lo, hi] = [a.toLowerCase(), b.toLowerCase()].sort()
        const k = `${it.chain}:${lo}:${hi}`
        if (seen.has(k)) continue
        seen.add(k)
        pairs.push({ chain: it.chain as ChainKey, a, b })
    }
    if (pairs.length) correlation.ensureMany(pairs)
}

onMounted(load)

// ── formatters ──
const fmtUsd = (n: number | null | undefined) =>
    n == null ? '—' : n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: n >= 1000 ? 0 : 2 })
const fmtUsd0 = (n: number) => n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 })
const fmtPct = (f: number | null) => (f == null ? '—' : (f >= 0 ? '+' : '') + f.toFixed(1) + '%')
const fmtDay = (iso: string) => {
    const d = new Date(`${iso}T00:00:00Z`)
    return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })
}

// latest day = current state
const latestDay = computed(() => history.value?.days.at(-1) ?? null)
const days = computed(() => history.value?.days ?? [])

// per-position daily rows across the retained days (sparkline + run-rate deltas)
interface Dmy { ts: number; value: number; inRange: boolean; fees: number; emis: number }
function seriesFor(chain: string, id: string): Dmy[] {
    const out: Dmy[] = []
    for (const d of days.value) {
        const it = d.items.find((x) => x.chain === chain && x.id === id)
        if (it) {
            // day ts from the YYYY-MM-DD key (UTC midnight) — good enough for APR spans
            const ts = Math.floor(new Date(`${d.day}T00:00:00Z`).getTime() / 1000)
            out.push({ ts, value: it.valueUsd, inRange: it.inRange, fees: it.unclaimedFeesUsd, emis: it.unclaimedEmissionsUsd ?? 0 })
        }
    }
    return out
}

// Portfolio value series: one point per UTC day = sum of every CL position's value
// that day + every DLMM position's value that day. Drives the portfolio sparkline
// and the portfolio-level deltas. Days are already ascending in `days`.
const portfolioSeries = computed<{ ts: number; value: number }[]>(() => {
    const dlmmDays = history.value?.dlmm ?? []
    const out: { ts: number; value: number }[] = []
    for (const d of days.value) {
        const ts = Math.floor(new Date(`${d.day}T00:00:00Z`).getTime() / 1000)
        let v = 0
        for (const it of d.items) v += it.valueUsd
        // add DLMM value for the same calendar day, if a dlmm day matches
        const dd = dlmmDays.find((x) => x.day === d.day)
        if (dd) for (const it of dd.items) v += it.valueUsd
        out.push({ ts, value: v })
    }
    return out
})

// Total-yield APR from the snapshot series itself (NOT the localStorage store —
// the Pi page has none). Sums POSITIVE day-over-day deltas of unclaimed
// fees+emissions (a claim resets the counter, so negatives are skipped), divides
// by value, annualizes over the covered span. Honest + observation-limited; needs
// ≥2 days to say anything.
function totalYieldApr(rows: Dmy[], currentValue: number): number | null {
    if (rows.length < 2 || currentValue <= 0) return null
    let earned = 0
    for (let i = 1; i < rows.length; i++) {
        const dFee = rows[i].fees - rows[i - 1].fees
        const dEmis = rows[i].emis - rows[i - 1].emis
        if (dFee > 0) earned += dFee
        if (dEmis > 0) earned += dEmis
    }
    const spanSecs = rows[rows.length - 1].ts - rows[0].ts
    if (spanSecs <= 0 || earned <= 0) return null
    const yearFrac = spanSecs / (365 * 86400)
    return (earned / currentValue) / yearFrac * 100 // percent
}

// ── VALUE DELTAS over fixed day windows (1/7/14/30d) ──────────────────────────
// A window's change = current value vs the snapshot at-or-before (now − N days).
// Day-granular (snapshots are one per UTC day). A window is NULL when no snapshot
// is old enough to cover it (early history) — the UI hides it rather than show 0.
export interface DeltaCell { label: string; up: boolean; down: boolean }
export interface Deltas { d1: DeltaCell | null; d7: DeltaCell | null; d14: DeltaCell | null; d30: DeltaCell | null }
const DAY = 86400

// value as of the newest snapshot at or before `cutoffTs`, or null if the series
// doesn't reach that far back.
function valueAsOf(series: { ts: number; value: number }[], cutoffTs: number): number | null {
    let v: number | null = null
    for (const s of series) {
        if (s.ts <= cutoffTs) v = s.value
        else break
    }
    return v
}

// `win` is the window tag (1d/7d/…). Builds a finished label "7d ▲ +2.1%" so the
// template interpolation stays a bare field (no inline string ternary → no
// word-wrap-in-interpolation hazard).
function deltaCell(win: string, current: number, past: number | null): DeltaCell | null {
    if (past == null || past === 0) return null
    const pct = ((current - past) / Math.abs(past)) * 100
    const up = pct > 0.05, down = pct < -0.05
    const arrow = up ? '▲' : down ? '▼' : '·'
    const sign = pct >= 0 ? '+' : ''
    return { label: `${win} ${arrow} ${sign}${pct.toFixed(1)}%`, up, down }
}

// deltas for a value series (ascending by ts). `current` is the latest value.
function deltasFor(series: { ts: number; value: number }[], current: number): Deltas {
    if (series.length < 2) return { d1: null, d7: null, d14: null, d30: null }
    const now = series[series.length - 1].ts
    // require a snapshot at least ~N days old (half-day tolerance) to show a window
    const win = (n: number, tag: string) => {
        const oldest = series[0].ts
        if (now - oldest < (n - 0.5) * DAY) return null // history doesn't span the window
        return deltaCell(tag, current, valueAsOf(series, now - n * DAY))
    }
    return { d1: win(1, '1d'), d7: win(7, '7d'), d14: win(14, '14d'), d30: win(30, '30d') }
}

// Estimated income-only days to break even: remaining carried loss ÷ daily income
// at the current total-yield APR. Returns a labeled string or '' when it can't be
// estimated. DELIBERATELY income-only and labeled as one path — a volatile pair can
// beat it via principal recovery (we don't model price moves). Caps the horizon so
// a near-zero yield doesn't print an absurd number.
function breakEvenEta(aprPct: number | null, value: number, remainingLoss: number): string {
    if (aprPct == null || aprPct <= 0 || value <= 0 || remainingLoss <= 0) return ''
    const dailyIncome = (value * (aprPct / 100)) / 365
    if (dailyIncome <= 0) return ''
    const days = remainingLoss / dailyIncome
    if (days > 3650) return '10y+ at current yield' // beyond a useful horizon
    if (days >= 365) return `~${(days / 365).toFixed(1)}y at current yield`
    if (days >= 60) return `~${Math.round(days / 30)}mo at current yield`
    return `~${Math.round(days)}d at current yield`
}

// Price-bar geometry. Prefer the TRUE range bar (lower|current|upper) when the
// snapshot carries tick edges; else fall back to an entry→current price-context
// bar (both prices derivable from stored anchors). Returns a 0..1 marker position
// plus a mode flag, or null when neither is possible.
function priceBar(it: ObserveItem): { mode: 'range' | 'drift'; pos: number; label: string } | null {
    // TRUE range bar
    if (it.tickLower != null && it.tickUpper != null && it.currentTick != null && it.tickUpper > it.tickLower) {
        const raw = (it.currentTick - it.tickLower) / (it.tickUpper - it.tickLower)
        const pos = Math.max(0, Math.min(1, raw))
        return { mode: 'range', pos, label: it.inRange ? 'in range' : 'out of range' }
    }
    // DRIFT bar: entry price → current price (token1 per token0)
    const dep0 = it.depositedToken0, dep1 = it.depositedToken1
    const ev0 = it.entryValue0Usd, ev1 = it.entryValue1Usd
    if (dep0 && dep1 && dep0 > 0 && dep1 > 0 && ev0 != null && ev1 != null && ev1 > 0 && it.pairPrice != null) {
        const entryPrice = (ev0 / dep0) / (ev1 / dep1) // token1 per token0 at entry
        if (entryPrice > 0) {
            const driftFrac = it.pairPrice / entryPrice - 1
            // map ±50% drift onto the bar, centered at entry (0.5)
            const pos = Math.max(0, Math.min(1, 0.5 + driftFrac))
            const sign = driftFrac >= 0 ? '+' : ''
            return { mode: 'drift', pos, label: `${sign}${(driftFrac * 100).toFixed(1)}% vs entry` }
        }
    }
    return null
}

// the positions shown (latest day), enriched for display
const positions = computed(() => {
    const d = latestDay.value
    if (!d) return []
    return d.items.map((it) => {
        const principal = it.principalUsd
        const pnlUsd = principal != null ? it.valueUsd - principal : null
        const pnlPct = (principal != null && principal > 0) ? (pnlUsd! / principal) * 100 : null
        const rows = seriesFor(it.chain, it.id)
        const sparkValues = rows.map((r) => r.value)
        const sparkInRange = rows.map((r) => r.inRange)
        // value deltas over 1/7/14/30d (hidden windows where history is too short)
        const deltas = deltasFor(rows, it.valueUsd)

        // composition split (per-token dollar value)
        const v0 = it.currentValue0Usd, v1 = it.currentValue1Usd
        const hasComp = v0 != null && v1 != null && (v0 + v1) > 0
        const compPct0 = hasComp ? Math.round((v0! / (v0! + v1!)) * 100) : null
        // token qty for composition, when the snapshot carries current amounts.
        // symbols come from the pair label "T0/T1".
        const fmtQ = (n: number) => n.toLocaleString('en-US', { maximumFractionDigits: n >= 100 ? 1 : 3 })
        const [cSym0, cSym1] = (it.pairLabel && it.pairLabel.includes('/'))
            ? it.pairLabel.split('/') : ['', '']
        const a0 = it.currentAmount0, a1 = it.currentAmount1
        const hasQty = a0 != null && a1 != null
        const compQtyLabel = hasQty ? `${fmtQ(a0!)} ${cSym0} / ${fmtQ(a1!)} ${cSym1}` : ''
        // current composition as % share (not just $) — more legible than a bare dollar
        // split, and the basis for reading drift from entry.
        const compPctLabel = hasComp ? `${compPct0}% ${cSym0} / ${100 - compPct0!}% ${cSym1}` : ''

        // ENTRY composition — from deposited token amounts + entry USD values. Lets the
        // card show DRIFT from entry (how the mix shifted as price moved). % share at
        // entry + the deposited token quantities.
        const ev0 = it.entryValue0Usd, ev1 = it.entryValue1Usd
        const dep0 = it.depositedToken0, dep1 = it.depositedToken1
        const hasEntry = ev0 != null && ev1 != null && (ev0 + ev1) > 0 && dep0 != null && dep1 != null
        const entryPct0 = hasEntry ? Math.round((ev0! / (ev0! + ev1!)) * 100) : null
        const entryCompLabel = hasEntry ? `${entryPct0}% ${cSym0} / ${100 - entryPct0!}% ${cSym1}` : ''
        const entryQtyLabel = hasEntry ? `${fmtQ(dep0!)} ${cSym0} / ${fmtQ(dep1!)} ${cSym1}` : ''
        // drift = current token0 share − entry token0 share (points). Signals how far
        // the position has rotated toward one side since entry.
        const driftPts = (hasComp && entryPct0 != null) ? compPct0! - entryPct0 : null
        const driftLabel = driftPts != null
            ? `${driftPts >= 0 ? '+' : ''}${driftPts}pt ${cSym0} vs entry`
            : ''

        // fees vs rewards (separate)
        const feesUsd = it.unclaimedFeesUsd
        const emisUsd = it.unclaimedEmissionsUsd ?? 0

        // CLAIMED income — realized fees/rewards taken to wallet. Claiming is a TRANSFER,
        // not a loss: it leaves unclaimed/value but stays in total return via this term.
        // ONE-HOME RULE: suppress it if this position is a lineage source (already inside
        // the carried return) — otherwise it would double-count.
        const key = `${it.chain}:${it.id}`
        const absorbed = lineageSourceKeys.value.has(key)
        // totalFor is typed ChainKey; ObserveItem.chain is a loose string from history —
        // cast is safe (the stored value is always a real chain key).
        const claimedUsd = absorbed ? 0 : claims.totalFor(it.chain as ChainKey, it.id)

        // total-yield APR from the series
        const aprPct = totalYieldApr(rows, it.valueUsd)

        // price bar
        const bar = priceBar(it)

        // lineage recovery — only if the browser rebalanceStore has it (in-app restore).
        // total return counts claimed income so a claim doesn't read as a loss.
        const totalReturn = it.valueUsd - (principal ?? it.valueUsd) + feesUsd + emisUsd + claimedUsd
        const rec = rebalance.recoveryFor(it.chain, it.id, totalReturn)

        return {
            key: `${it.chain}:${it.id}`,
            label: it.pairLabel || `#${it.id}`,
            dex: it.dex || '',
            id: it.id,
            valueLabel: fmtUsd(it.valueUsd),
            pnlLabel: pnlPct != null ? fmtPct(pnlPct) : '—',
            pnlUsdLabel: pnlUsd != null ? fmtUsd(pnlUsd) : '—',
            pnlNeg: (pnlUsd ?? 0) < 0,
            pnlPos: (pnlUsd ?? 0) >= 0,
            inRange: it.inRange,
            // precomputed so the template interpolation is a bare identifier — a long
            // inline ternary string here is what an editor auto-format splits across a
            // newline, breaking the SFC parse (the multiline string-in-interpolation bug).
            rangeLabel: it.inRange ? 'in range' : 'out of range',
            // fees/rewards split — each surfaced only when that source is actually present
            // (accurate sourcing: no "fees $0.00" on an emissions-only pool). Claims are
            // kind-agnostic and shown separately; the APR here is one consolidated figure.
            feesLabel: fmtUsd(feesUsd),
            hasFees: feesUsd > 0.005,
            emisLabel: emisUsd > 0.005 ? fmtUsd(emisUsd) : '—',
            uncollectedLabel: fmtUsd(feesUsd + emisUsd),
            // claimed (realized) income — shown when present and not absorbed into lineage
            claimedLabel: claimedUsd > 0.005 ? fmtUsd(claimedUsd) : '—',
            hasClaimed: claimedUsd > 0.005,
            // total-yield APR
            aprLabel: aprPct != null ? fmtPct(aprPct) : '—',
            hasApr: aprPct != null,
            // composition — % share + token qty (dollar split dropped from the headline
            // stat; % and qty are what's meaningful). Entry comp + drift for context.
            hasComp,
            compPct0,
            compLabel: compPctLabel,
            hasQty,
            compQtyLabel,
            hasEntry,
            entryCompLabel,
            entryQtyLabel,
            driftLabel,
            // P&L split: price P&L (value − principal) vs income earned (unclaimed + claimed)
            pnlSplitLabel: principal != null ? `price ${fmtUsd(pnlUsd)} · earned ${fmtUsd(feesUsd + emisUsd + claimedUsd)}` : '',
            // price bar
            bar,
            // sparkline (+ dates for hover)
            sparkValues,
            sparkInRange,
            sparkDates: rows.map((r) => r.ts),
            hasSpark: sparkValues.length >= 2,
            baseline: principal != null && principal > 0 ? principal : null, // sparkline P&L shading
            daysCovered: rows.length,
            deltas,
            // recovery hint (optional, in-app only)
            recovery: rec && !rec.recovered
                ? {
                    recoveredLabel: fmtUsd(rec.recoveredUsd),
                    targetLabel: fmtUsd(rec.targetUsd),
                    remainingLabel: fmtUsd(rec.remainingUsd),
                    // tight loading-range fill %, same math as the live LPPositionCard
                    pct: rec.targetUsd > 0 ? Math.min(100, (rec.recoveredUsd / rec.targetUsd) * 100) : 0,
                    // est. income-only path to breakeven at the current yield. ONE path,
                    // labeled as such — a volatile pair can recover faster via principal
                    // moving back, lowering the income needed. Omitted when APR is unknown.
                    etaLabel: breakEvenEta(aprPct, it.valueUsd, rec.remainingUsd),
                }
                : null,
            recovered: rec ? rec.recovered : false,
            // raw numbers for pair-group aggregation (not displayed directly)
            _chain: it.chain,
            _pairLabel: it.pairLabel || '',
            _value: it.valueUsd,
            _principal: principal,
            _feesUsd: feesUsd,
            _emisUsd: emisUsd,
            _v0: v0, _v1: v1,
            _a0: a0 ?? null, _a1: a1 ?? null,
            _sym0: cSym0, _sym1: cSym1,
            _inRange: it.inRange,
        }
    })
})

// PAIR-STRATEGY GROUPING (mirrors positionsStore.strategiesByPair): group latest-
// day positions by chain + sorted pair symbols; pairs with ≥2 positions become a
// collapsible SUMMARY group, singles stay standalone cards. Pair summary blends
// value / P&L / fees / composition / in-range; the pair sparkline sums the member
// positions' daily values. Reuses the already-enriched `positions` objects.
const expanded = ref<Set<string>>(new Set())
function toggleGroup(key: string) {
    const s = new Set(expanded.value)
    if (s.has(key)) s.delete(key)
    else s.add(key)
    expanded.value = s
}

// sum member positions' daily value series into one pair series (aligned by day).
// Also returns a ts-tagged series so pair deltas can use the same window logic.
function pairSeriesFor(members: { _chain: string; id: string }[]): { values: number[]; inRange: boolean[]; tsSeries: { ts: number; value: number }[] } {
    const values: number[] = []
    const inRange: boolean[] = []
    const tsSeries: { ts: number; value: number }[] = []
    for (const d of days.value) {
        let sum = 0, any = false, anyIn = false
        for (const m of members) {
            const it = d.items.find((x) => x.chain === m._chain && x.id === m.id)
            if (it) { sum += it.valueUsd; any = true; if (it.inRange) anyIn = true }
        }
        if (any) {
            values.push(sum); inRange.push(anyIn)
            tsSeries.push({ ts: Math.floor(new Date(`${d.day}T00:00:00Z`).getTime() / 1000), value: sum })
        }
    }
    return { values, inRange, tsSeries }
}

const pairView = computed(() => {
    // group the enriched positions by chain + sorted pair key
    const groups = new Map<string, typeof positions.value>()
    for (const p of positions.value) {
        const syms = p._pairLabel.includes('/') ? p._pairLabel.split('/').map((x) => x.trim()) : [p._pairLabel]
        const pairKey = `${p._chain}:${[...syms].sort().join('/')}`
        if (!groups.has(pairKey)) groups.set(pairKey, [])
        groups.get(pairKey)!.push(p)
    }

    const pairGroups: Array<{
        key: string; label: string; count: number
        valueLabel: string; pnlLabel: string; pnlPos: boolean; pnlNeg: boolean
        uncollectedLabel: string; inRangeLabel: string
        compPctLabel: string; compQtyLabel: string
        sparkValues: number[]; sparkInRange: boolean[]; sparkDates: number[]; hasSpark: boolean
        principalUsd: number | null
        deltas: Deltas
        members: typeof positions.value
    }> = []
    const singles: typeof positions.value = []

    for (const [key, members] of groups) {
        if (members.length < 2) { singles.push(...members); continue }
        // aggregate
        let value = 0, principal = 0, uncollected = 0, inRangeCount = 0, cmpVal = 0, cmpPrin = 0
        let v0 = 0, v1 = 0, hasComp = true
        let a0 = 0, a1 = 0, hasQty = true
        for (const m of members) {
            value += m._value
            principal += m._principal ?? 0
            uncollected += m._feesUsd + m._emisUsd
            if (m._inRange) inRangeCount++
            if (m._principal != null) { cmpVal += m._value; cmpPrin += m._principal }
            if (m._v0 != null && m._v1 != null) { v0 += m._v0; v1 += m._v1 } else hasComp = false
            if (m._a0 != null && m._a1 != null) { a0 += m._a0; a1 += m._a1 } else hasQty = false
        }
        const pnlPct = cmpPrin > 0 ? ((cmpVal - cmpPrin) / cmpPrin) * 100 : null
        const pnlUsd = cmpVal - cmpPrin
        // pair composition as % share + token qty (labeled), NOT a bare dollar split.
        const pSym0 = members[0]._sym0, pSym1 = members[0]._sym1
        const pFmtQ = (n: number) => n.toLocaleString('en-US', { maximumFractionDigits: n >= 100 ? 1 : 3 })
        const pct0 = hasComp && (v0 + v1) > 0 ? Math.round((v0 / (v0 + v1)) * 100) : null
        const compPctLabel = pct0 != null ? `${pct0}% ${pSym0} / ${100 - pct0}% ${pSym1}` : ''
        const compQtyLabel = hasQty ? `${pFmtQ(a0)} ${pSym0} / ${pFmtQ(a1)} ${pSym1}` : ''
        const series = pairSeriesFor(members.map((m) => ({ _chain: m._chain, id: m.id })))
        pairGroups.push({
            key,
            label: members[0]._pairLabel,
            count: members.length,
            valueLabel: fmtUsd(value),
            pnlLabel: pnlPct != null ? fmtPct(pnlPct) : '—',
            pnlPos: pnlUsd >= 0,
            pnlNeg: pnlUsd < 0,
            uncollectedLabel: fmtUsd(uncollected),
            inRangeLabel: `${inRangeCount}/${members.length}`,
            compPctLabel,
            compQtyLabel,
            sparkValues: series.values,
            sparkInRange: series.inRange,
            sparkDates: series.tsSeries.map((s) => s.ts),
            hasSpark: series.values.length >= 2,
            principalUsd: principal > 0 ? principal : null, // baseline for the sparkline fill
            deltas: deltasFor(series.tsSeries, value),
            members,
        })
    }
    // sort groups by value desc, singles already in positions order
    pairGroups.sort((a, b) => b.members.reduce((s, m) => s + m._value, 0) - a.members.reduce((s, m) => s + m._value, 0))
    return { pairGroups, singles }
})

// ── pair-type mix (same model as the live SummaryPanel, computed over the latest
// history day's items). BAR = working liquidity (unlocked ≥2 in-range days AND in
// range this day); TILES = total composition with APR + $/mo + pair breakdown. Keeps
// the history view in step with the live app. ──
interface HCatBucket { type: PairType; usd: number; pct: number }
interface HCatYield {
    aprPct: number | null; aprBuilding: boolean; mo7: number; mo14: number; mo30: number
    positionCount: number; pairCount: number
    pairs: { label: string; usd: number; pct: number; correlation: number | null }[]
    pnlUsd: number | null; totalReturnUsd: number | null
    pnlPct: number | null; totalReturnPct: number | null
    correlation: number | null
}
const CAT_ORDER: PairType[] = ['safe-yield', 'cashflow', 'correlation']
function symbolsOf(it: ObserveItem): [string, string] {
    const parts = (it.pairLabel || '').split('/')
    return [parts[0]?.trim() ?? '', parts[1]?.trim() ?? '']
}
const categoryWeights = computed(() => {
    const d = latestDay.value
    const items = d?.items ?? []
    const totalMap = new Map<PairType, number>(CAT_ORDER.map((t) => [t, 0]))
    const inMap = new Map<PairType, number>(CAT_ORDER.map((t) => [t, 0]))
    const principalByCat = new Map<PairType, number>(CAT_ORDER.map((t) => [t, 0]))
    const annualByCat = new Map<PairType, number>(CAT_ORDER.map((t) => [t, 0]))
    const aprMaturingByCat = new Map<PairType, boolean>(CAT_ORDER.map((t) => [t, false]))
    const mo7 = new Map<PairType, number>(CAT_ORDER.map((t) => [t, 0]))
    const mo14 = new Map<PairType, number>(CAT_ORDER.map((t) => [t, 0]))
    const mo30 = new Map<PairType, number>(CAT_ORDER.map((t) => [t, 0]))
    const posCount = new Map<PairType, number>(CAT_ORDER.map((t) => [t, 0]))
    // pairAgg now carries token ADDRESSES (from the snapshot) so correlation can be
    // computed by address, with parity to the live app. addr0/addr1 undefined for older
    // snapshots that predate address persistence → that pair's correlation stays null.
    const pairAgg = new Map<PairType, Map<string, { label: string; usd: number; chain: string; addr0?: string; addr1?: string }>>(
        CAT_ORDER.map((t) => [t, new Map()]),
    )
    // PnL + total return accumulators (only positions with a known principal)
    const pnlByCat = new Map<PairType, number>(CAT_ORDER.map((t) => [t, 0]))
    const retByCat = new Map<PairType, number>(CAT_ORDER.map((t) => [t, 0]))
    const pnlPrincByCat = new Map<PairType, number>(CAT_ORDER.map((t) => [t, 0]))
    let totalUsd = 0, inRangeUsd = 0

    for (const it of items) {
        const v = it.valueUsd ?? 0
        if (v <= 0) continue
        const [s0, s1] = symbolsOf(it)
        const t = categories.categoryFor(it.chain as ChainKey, it.id, s0, s1)
        totalMap.set(t, (totalMap.get(t) ?? 0) + v)
        totalUsd += v
        posCount.set(t, (posCount.get(t) ?? 0) + 1)
        const [a, b] = [s0, s1].sort()
        const pm = pairAgg.get(t)!
        const key = `${it.chain}:${a}/${b}`
        const ex = pm.get(key)
        if (ex) {
            ex.usd += v
            // backfill addresses if a later item in the group carries them
            if (!ex.addr0 && it.token0Address) { ex.addr0 = it.token0Address; ex.addr1 = it.token1Address }
        } else {
            pm.set(key, { label: `${a}/${b}`, usd: v, chain: it.chain, addr0: it.token0Address, addr1: it.token1Address })
        }

        const unlocked = posHistory.heatState(it.chain, it.id).unlocked
        if (unlocked && it.inRange) { inMap.set(t, (inMap.get(t) ?? 0) + v); inRangeUsd += v }

        // PnL + total return (positions with a known principal). income = unclaimed fees +
        // unclaimed emissions + claimed (one-home rule: claims absorbed into a lineage
        // source are suppressed, matching the per-position cards).
        if (it.principalUsd != null && it.principalUsd > 0) {
            const pnl = v - it.principalUsd
            const absorbed = lineageSourceKeys.value.has(`${it.chain}:${it.id}`)
            const claimed = absorbed ? 0 : claims.totalFor(it.chain as ChainKey, it.id)
            const income = (it.unclaimedFeesUsd ?? 0) + (it.unclaimedEmissionsUsd ?? 0) + claimed
            pnlByCat.set(t, (pnlByCat.get(t) ?? 0) + pnl)
            retByCat.set(t, (retByCat.get(t) ?? 0) + pnl + income)
            pnlPrincByCat.set(t, (pnlPrincByCat.get(t) ?? 0) + it.principalUsd)
        }

        const principal = it.principalUsd ?? null
        const rr0 = posHistory.runRateFor(it.chain, it.id, principal, 0)
        if (rr0 && principal != null && principal > 0) {
            principalByCat.set(t, (principalByCat.get(t) ?? 0) + principal)
            annualByCat.set(t, (annualByCat.get(t) ?? 0) + rr0.annualUsd)
        } else if (principal != null && principal > 0) {
            aprMaturingByCat.set(t, true) // capital present, run-rate not unlocked yet → maturing
        }
        const rr7 = posHistory.runRateFor(it.chain, it.id, principal, 7)
        if (rr7) mo7.set(t, (mo7.get(t) ?? 0) + rr7.monthlyUsd)
        const rr14 = posHistory.runRateFor(it.chain, it.id, principal, 14)
        if (rr14) mo14.set(t, (mo14.get(t) ?? 0) + rr14.monthlyUsd)
        const rr30 = posHistory.runRateFor(it.chain, it.id, principal, 30)
        if (rr30) mo30.set(t, (mo30.get(t) ?? 0) + rr30.monthlyUsd)
    }

    const toBuckets = (m: Map<PairType, number>, denom: number): HCatBucket[] =>
        CAT_ORDER.map((t) => ({ type: t, usd: m.get(t) ?? 0, pct: denom > 0 ? ((m.get(t) ?? 0) / denom) * 100 : 0 }))

    const yieldByCat = Object.fromEntries(CAT_ORDER.map((t): [PairType, HCatYield] => {
        const principal = principalByCat.get(t) ?? 0
        const annual = annualByCat.get(t) ?? 0
        const catUsd = totalMap.get(t) ?? 0
        // per-pair correlation by ADDRESS (parity with the live app). Pairs whose snapshot
        // predates address persistence (no addr0) resolve to null and are left out of the blend.
        const pairEntries = [...(pairAgg.get(t) ?? new Map()).values()]
            .map((pr) => {
                const corrRes = (pr.addr0 && pr.addr1)
                    ? correlation.scoreFor(pr.chain as ChainKey, pr.addr0, pr.addr1) : null
                return {
                    label: pr.label, usd: pr.usd, pct: catUsd > 0 ? (pr.usd / catUsd) * 100 : 0,
                    correlation: corrRes?.score ?? null,
                }
            })
            .sort((x, y) => y.usd - x.usd)
        // category blended correlation = Σ(pair score × value-share), renormalized to the
        // scored subset so a still-loading / address-less pair doesn't drag the blend to 0.
        let blendNum = 0, blendDen = 0
        for (const pr of pairEntries) {
            if (pr.correlation != null) { blendNum += pr.correlation * pr.usd; blendDen += pr.usd }
        }
        const blendedCorrelation = blendDen > 0 ? blendNum / blendDen : null
        const princ = pnlPrincByCat.get(t) ?? 0
        const aprPct = principal > 0 ? (annual / principal) * 100 : null
        return [t, {
            aprPct,
            aprBuilding: aprPct == null && (aprMaturingByCat.get(t) ?? false),
            mo7: mo7.get(t) ?? 0, mo14: mo14.get(t) ?? 0, mo30: mo30.get(t) ?? 0,
            positionCount: posCount.get(t) ?? 0, pairCount: (pairAgg.get(t) ?? new Map()).size,
            pairs: pairEntries.map((p) => ({ label: p.label, usd: p.usd, pct: p.pct, correlation: p.correlation })),
            pnlUsd: princ > 0 ? (pnlByCat.get(t) ?? 0) : null,
            totalReturnUsd: princ > 0 ? (retByCat.get(t) ?? 0) : null,
            pnlPct: princ > 0 ? ((pnlByCat.get(t) ?? 0) / princ) * 100 : null,
            totalReturnPct: princ > 0 ? ((retByCat.get(t) ?? 0) / princ) * 100 : null,
            correlation: blendedCorrelation,
        }]
    })) as Record<PairType, HCatYield>

    return {
        inRange: toBuckets(inMap, inRangeUsd),
        total: toBuckets(totalMap, totalUsd),
        yieldByCat, inRangeUsd, totalUsd,
    }
})
const CAT_SHORT: Record<PairType, string> = {
    'safe-yield': 'Safe yield', cashflow: 'Cashflow', correlation: 'Correlation',
}
const catOpen = ref(false)
const barBuckets = computed(() => categoryWeights.value.inRange.filter((b) => b.usd > 0))
const hasWorking = computed(() => categoryWeights.value.inRangeUsd > 0)
const hasAnyCats = computed(() => categoryWeights.value.totalUsd > 0)
const activeTiles = computed(() => categoryWeights.value.total.filter((b) => b.usd > 0))
const emptyTiles = computed(() => categoryWeights.value.total.filter((b) => b.usd === 0))
const catY = (t: PairType) => categoryWeights.value.yieldByCat[t]
const catNote = (t: PairType) => pairTypeInfo(t).note
const fmtApr = (n: number | null) => (n == null ? '—' : n.toFixed(1) + '%')
// "building" when capital is present but the run-rate hasn't unlocked (≥2 days in range)
const aprText = (t: PairType) => {
    const y = catY(t)
    return y.aprBuilding ? 'building' : fmtApr(y.aprPct)
}
const fmtMo = (n: number) => fmtUsd0(n) + '/mo'
const moDefault = (t: PairType) => fmtMo(catY(t).mo30)
const moHover = (t: PairType) => `7d ${fmtMo(catY(t).mo7)} · 14d ${fmtMo(catY(t).mo14)} · 30d ${fmtMo(catY(t).mo30)}`
// correlation IS computed here now (parity with the live app): snapshots carry token
// addresses, so the blended category score is fetched by address via primeCorrelations.
// '—' means null (still loading, or a pair whose snapshot predates address persistence).
const fmtCorr = (t: PairType) => { const c = catY(t).correlation; return c == null ? '—' : (c >= 0 ? '+' : '') + c.toFixed(2) }
// per-pair correlation (suppress near-zero → '—', matching the live app), and the
// cashflow gate (correlation is noise for stable/volatile, hidden there like live).
const fmtPairCorr = (c: number | null) => (c == null || Math.abs(c) < 0.005 ? '—' : (c >= 0 ? '+' : '') + c.toFixed(2))
const showCorr = (t: PairType) => t !== 'cashflow'
const fmtPct0 = (n: number) => n.toFixed(0) + '%'
// finished count label (built in script so the template interpolation stays a bare
// call — avoids the multiline-string-in-{{}} SFC parse hazard)
const countsLabel = (t: PairType) => {
    const y = catY(t)
    return `${y.positionCount} pos · ${y.pairCount} ${y.pairCount === 1 ? 'pair' : 'pairs'}`
}
const fmtSigned = (n: number | null) => (n == null ? '—' : (n >= 0 ? '+' : '−') + fmtUsd0(Math.abs(n)))
const fmtSignedPct = (n: number | null) => (n == null ? '' : (n >= 0 ? '+' : '−') + Math.abs(n).toFixed(1) + '%')
const retClass = (n: number | null) => (n == null ? '' : n >= 0 ? 'pos' : 'neg')

// category history chart — builds a PositionGroup from the latest day's items in this
// category, then opens the shared CategoryHistoryModal (same chart as the live app).
const catChartGroup = ref<PositionGroup | null>(null)
const CAT_LABEL: Record<PairType, string> = {
    'safe-yield': 'Safe yield category', cashflow: 'Cashflow category', correlation: 'Correlation category',
}
function openCatChart(t: PairType) {
    const items = (latestDay.value?.items ?? []).filter((it) => {
        const [s0, s1] = symbolsOf(it)
        return (it.valueUsd ?? 0) > 0 && categories.categoryFor(it.chain as ChainKey, it.id, s0, s1) === t
    })
    if (!items.length) { catChartGroup.value = null; return }
    let value = 0, principal = 0, income = 0, inUsd = 0, denom = 0
    for (const it of items) {
        const v = it.valueUsd ?? 0
        value += v
        if (it.principalUsd != null) principal += it.principalUsd
        const absorbed = lineageSourceKeys.value.has(`${it.chain}:${it.id}`)
        income += (it.unclaimedFeesUsd ?? 0) + (it.unclaimedEmissionsUsd ?? 0)
            + (absorbed ? 0 : claims.totalFor(it.chain as ChainKey, it.id))
        if (it.inRange) inUsd += v
        denom += v
    }
    const totalRet = value - principal + income
    catChartGroup.value = {
        label: CAT_LABEL[t],
        keys: items.map((it) => ({ chain: it.chain as ChainKey, id: it.id })),
        principalUsd: principal,
        currentValueUsd: value,
        totalReturnPct: principal > 0 ? (totalRet / principal) * 100 : null,
        unclaimedPlusRewardsUsd: items.reduce((sum, it) => sum + (it.unclaimedFeesUsd ?? 0) + (it.unclaimedEmissionsUsd ?? 0), 0),
        pctInRange: denom > 0 ? (inUsd / denom) * 100 : null,
        positionCount: items.length,
    }
}

// portfolio totals (latest day)
const totals = computed(() => {
    const d = latestDay.value
    const dlmmDay = history.value?.dlmm?.at(-1)
    const hasCl = !!d && d.items.length > 0
    const hasDlmm = !!dlmmDay && dlmmDay.items.length > 0
    if (!hasCl && !hasDlmm) return null
    let value = 0, principal = 0, uncollected = 0, inRangeCount = 0
    const clItems = hasCl ? d!.items : []
    for (const it of clItems) {
        value += it.valueUsd
        principal += it.principalUsd ?? 0
        uncollected += it.unclaimedFeesUsd + it.unclaimedEmissionsUsd
        if (it.inRange) inRangeCount++
    }
    // DLMM counts toward portfolio value + in-range tally (no principal/fees on DLMM).
    const dlmmItems = hasDlmm ? dlmmDay!.items : []
    for (const it of dlmmItems) {
        value += it.valueUsd
        if (it.inRange) inRangeCount++
    }
    const posCount = clItems.length + dlmmItems.length
    const pnlUsd = principal > 0 ? value - principal : null
    // P&L% keys off CL principal only (DLMM has none) — so it's "CL P&L vs CL
    // principal", honest rather than diluted by DLMM value with no cost basis.
    const clValue = clItems.reduce((s, it) => s + it.valueUsd, 0)
    const clPnlPct = principal > 0 ? ((clValue - principal) / principal) * 100 : null
    const ps = portfolioSeries.value
    return {
        valueLabel: fmtUsd(value),
        pnlLabel: clPnlPct != null ? fmtPct(clPnlPct) : '—',
        pnlNeg: (pnlUsd ?? 0) < 0,
        pnlPos: (pnlUsd ?? 0) >= 0,
        uncollectedLabel: fmtUsd(uncollected),
        inRangeLabel: `${inRangeCount}/${posCount}`,
        count: posCount,
        // portfolio value deltas + sparkline (from the summed daily series)
        deltas: deltasFor(ps, value),
        sparkValues: ps.map((p) => p.value),
        sparkDates: ps.map((p) => p.ts),
        hasSpark: ps.length >= 2,
        principalUsd: principal > 0 ? principal : null, // baseline for the sparkline fill
    }
})

// DLMM positions (latest DLMM day) — pool-keyed, value + composition, no chart.
const dlmm = computed(() => {
    const dd = history.value?.dlmm?.at(-1)
    if (!dd || dd.items.length === 0) return null
    const fmtQty = (n: number) =>
        n.toLocaleString('en-US', { maximumFractionDigits: n >= 100 ? 2 : 4 })
    let total = 0
    const rows = dd.items.map((it) => {
        total += it.valueUsd
        return {
            key: it.pool,
            pair: it.pairLabel,
            valueLabel: fmtUsd(it.valueUsd),
            compLabel: `${fmtQty(it.amountX)} / ${fmtQty(it.amountY)} ${it.pairLabel}`,
            binLabel: `${it.binCount} bins`,
            inRange: it.inRange,
            rangeLabel: it.inRange ? 'in range' : 'out',
        }
    })
    return { rows, totalLabel: fmtUsd(total) }
})

// lending (latest lending day) — current exposure, no chart
// LTV = borrowed/supplied (the project's benchmark; same formula + color bands
// as the live LendingBorrowing tab). HF is secondary — surfaced ONLY when a value
// genuinely exists (a null "HF —" is worse than nothing).
const ltvClass = (ltv: number | null) =>
    ltv == null ? '' : ltv < 45 ? 'ltv-green' : ltv <= 65 ? 'ltv-yellow' : 'ltv-red'

const lending = computed(() => {
    const ld = history.value?.lending?.at(-1)
    if (!ld || ld.items.length === 0) return null
    let supplied = 0, borrowed = 0
    // per-protocol supplied/borrowed → per-protocol LTV
    const byProto = new Map<string, { supplied: number; borrowed: number }>()
    const rows = ld.items.map((it) => {
        supplied += it.suppliedUsd
        borrowed += it.borrowedUsd
        const pp = byProto.get(it.protocol) ?? { supplied: 0, borrowed: 0 }
        pp.supplied += it.suppliedUsd; pp.borrowed += it.borrowedUsd
        byProto.set(it.protocol, pp)
        // finished amount strings, built here (never in the template).
        const fmtQty = (n: number | undefined) =>
            n == null ? '' : n.toLocaleString('en-US', { maximumFractionDigits: n >= 100 ? 2 : 4 })
        const suppliedQty = it.suppliedUnderlying && it.suppliedUnderlying > 0
            ? `${fmtQty(it.suppliedUnderlying)} ${it.asset}` : ''
        const borrowedQty = it.borrowedUnderlying && it.borrowedUnderlying > 0
            ? `${fmtQty(it.borrowedUnderlying)} ${it.asset}` : ''
        // HF only when it genuinely exists
        const hasHf = it.healthFactor != null
        // APR captured at snapshot (fractions → %). Supply shown when supplying,
        // borrow shown when there's debt.
        const aprPct = (f: number | null) => (f == null ? '' : (f * 100).toFixed(1) + '%')
        const supplyApr = it.suppliedUsd > 0.01 ? aprPct(it.aprSupply) : ''
        const borrowApr = it.borrowedUsd > 0.01 ? aprPct(it.aprBorrow) : ''
        return {
            key: `${it.chain}:${it.protocol}:${it.asset}`,
            asset: it.asset,
            protocol: it.protocol,
            suppliedLabel: fmtUsd(it.suppliedUsd),
            borrowedLabel: it.borrowedUsd > 0.01 ? fmtUsd(it.borrowedUsd) : '—',
            suppliedQty,
            borrowedQty,
            supplyApr,
            borrowApr,
            hasHf,
            hfLabel: hasHf ? it.healthFactor!.toFixed(2) : '',
            hfWarn: hasHf && it.healthFactor! < 1.5,
        }
    })
    // per-protocol LTV rows (only protocols that carry debt)
    const protoLtv = [...byProto.entries()]
        .map(([protocol, p]) => {
            const ltv = p.borrowed > 0.01 && p.supplied > 0 ? (p.borrowed / p.supplied) * 100 : null
            return { protocol, ltv, ltvLabel: ltv == null ? '' : ltv.toFixed(1) + '%', ltvClass: ltvClass(ltv) }
        })
        .filter((x) => x.ltv != null)
    const portLtv = borrowed > 0.01 && supplied > 0 ? (borrowed / supplied) * 100 : null
    return {
        rows,
        suppliedLabel: fmtUsd(supplied),
        borrowedLabel: fmtUsd(borrowed),
        netLabel: fmtUsd(supplied - borrowed),
        protoLtv,
        portLtvLabel: portLtv == null ? '' : portLtv.toFixed(1) + '%',
        portLtvClass: ltvClass(portLtv),
        hasDebt: borrowed > 0.01,
    }
})

const asOfLabel = computed(() => {
    const d = latestDay.value
    if (!d) return ''
    return `as of ${fmtDay(d.day)} (UTC)`
})

// precomputed so the footer interpolation is a bare identifier (avoids the
// multiline-string-in-interpolation bug when an editor wraps the long line).
const syncedLabel = computed(() => {
    const u = history.value?.updatedAt
    return u ? `synced ${new Date(u).toLocaleString()}` : ''
})
</script>

<template>
    <div class="hlv">
        <div v-if="loading" class="hlv-state">Loading history…</div>
        <div v-else-if="error" class="hlv-state hlv-err">{{ error }}</div>
        <div v-else-if="!latestDay" class="hlv-state">No history yet.</div>

        <template v-else>
            <!-- portfolio totals -->
            <div v-if="totals" class="hlv-totals">
                <div class="hlv-t">
                    <span class="hlv-cap">Portfolio value</span>
                    <strong class="hlv-big num">{{ totals.valueLabel }}</strong>
                    <span class="hlv-sub subtle">{{ asOfLabel }}</span>
                </div>
                <div class="hlv-t">
                    <span class="hlv-cap">P&amp;L</span>
                    <strong class="num" :class="{ pos: totals.pnlPos, neg: totals.pnlNeg }">{{ totals.pnlLabel
                        }}</strong>
                </div>
                <div class="hlv-t">
                    <span class="hlv-cap">Uncollected</span>
                    <strong class="num">{{ totals.uncollectedLabel }}</strong>
                </div>
                <div class="hlv-t">
                    <span class="hlv-cap">In range</span>
                    <strong class="num">{{ totals.inRangeLabel }}</strong>
                </div>
                <div v-if="totals.hasSpark" class="hlv-t hlv-t-spark">
                    <span class="hlv-cap">Value trail</span>
                    <Sparkline :values="totals.sparkValues" :dates="totals.sparkDates" :baseline="totals.principalUsd"
                        :width="220" :height="38" aria-label="Portfolio value history" />
                </div>
            </div>
            <!-- portfolio value deltas (1/7/14/30d) -->
            <div v-if="totals && (totals.deltas.d1 || totals.deltas.d7 || totals.deltas.d14 || totals.deltas.d30)"
                class="hlv-portfolio-deltas num">
                <span class="hlv-cap">Change</span>
                <span v-if="totals.deltas.d1" class="hlv-dlt"
                    :class="{ up: totals.deltas.d1.up, down: totals.deltas.d1.down }">{{ totals.deltas.d1.label
                    }}</span>
                <span v-if="totals.deltas.d7" class="hlv-dlt"
                    :class="{ up: totals.deltas.d7.up, down: totals.deltas.d7.down }">{{ totals.deltas.d7.label
                    }}</span>
                <span v-if="totals.deltas.d14" class="hlv-dlt"
                    :class="{ up: totals.deltas.d14.up, down: totals.deltas.d14.down }">{{ totals.deltas.d14.label
                    }}</span>
                <span v-if="totals.deltas.d30" class="hlv-dlt"
                    :class="{ up: totals.deltas.d30.up, down: totals.deltas.d30.down }">{{ totals.deltas.d30.label
                    }}</span>
            </div>

            <!-- Pair-type mix (history) — mirrors the live SummaryPanel. BAR = working
           liquidity (in range ≥2 days + in range this day); TILES = total composition
           with APR, $/mo and the pair breakdown. -->
            <div v-if="hasAnyCats" class="cat-weight">
                <button class="cat-head" @click="catOpen = !catOpen" :aria-expanded="catOpen">
                    <span class="cat-title">Pair-type mix <i class="cat-sub">working liquidity</i></span>
                    <span class="cat-caret">{{ catOpen ? '▾' : '▸' }}</span>
                </button>
                <span class="cat-bar" role="img" aria-label="pair-type weight of working (in-range) liquidity">
                    <span v-for="b in barBuckets" :key="b.type" class="cat-seg" :class="`cat-${b.type}`"
                        :style="{ width: b.pct + '%' }"
                        :title="`${CAT_SHORT[b.type]} · ${fmtUsd0(b.usd)} · ${fmtPct0(b.pct)} of working liquidity`"></span>
                    <span v-if="!hasWorking" class="cat-bar-empty">no in-range liquidity yet</span>
                </span>
                <div v-if="hasWorking" class="cat-legend">
                    <span v-for="b in barBuckets" :key="b.type" class="cat-leg-col" :class="{ narrow: b.pct < 10 }"
                        :style="{ width: b.pct + '%' }"
                        :title="`${CAT_SHORT[b.type]} · ${fmtPct0(b.pct)} · ${fmtUsd0(b.usd)} · APR ${fmtApr(catY(b.type).aprPct)} · ${moHover(b.type)}`">
                        <span class="cat-leg-line">
                            <span class="cat-dot" :class="`cat-${b.type}`"></span>
                            <span class="cat-leg-label">{{ CAT_SHORT[b.type] }}</span>
                        </span>
                        <span class="cat-leg-nums num">{{ fmtPct0(b.pct) }} · {{ fmtUsd0(b.usd) }}</span>
                        <span class="cat-leg-apr num">{{ aprText(b.type) }} APR</span>
                        <span class="cat-leg-corr num">ρ {{ fmtCorr(b.type) }}</span>
                    </span>
                </div>
                <div v-if="catOpen" class="cat-detail">
                    <div class="cat-detail-head">Total composition — all positions</div>
                    <div class="cat-tiles">
                        <div v-for="b in activeTiles" :key="b.type" class="cat-tile">
                            <div class="ct-head">
                                <div class="ct-head-id">
                                    <span class="cat-dot" :class="`cat-${b.type}`"></span>
                                    <span class="cat-tile-label">{{ CAT_SHORT[b.type] }}</span>
                                    <span class="ct-counts num">{{ countsLabel(b.type) }}</span>
                                </div>
                                <div class="ct-head-val">
                                    <span class="cat-tile-val num">{{ fmtUsd0(b.usd) }}</span>
                                    <span class="cat-tile-pct num">{{ fmtPct0(b.pct) }}</span>
                                    <button class="ct-chart-btn" @click="openCatChart(b.type)"
                                        :title="`Chart ${CAT_SHORT[b.type]} history + path to breakeven`">chart</button>
                                </div>
                            </div>
                            <div v-if="catY(b.type).pairs.length" class="cat-tile-pairs">
                                <span v-for="pr in catY(b.type).pairs" :key="pr.label" class="ct-pair">
                                    <span class="ct-pair-name">{{ pr.label }}</span>
                                    <span v-if="showCorr(b.type)" class="ct-pair-corr num"
                                        :title="`correlation of ${pr.label} token returns (30d)`">ρ {{
                                        fmtPairCorr(pr.correlation) }}</span>
                                    <span class="ct-pair-pct num">{{ fmtPct0(pr.pct) }}</span>
                                </span>
                            </div>
                            <div v-if="catY(b.type).totalReturnUsd != null" class="cat-tile-ret num">
                                <span class="ct-ret-item">
                                    <span class="ct-ret-k">Total return</span>
                                    <span :class="retClass(catY(b.type).totalReturnUsd)">{{
                                        fmtSigned(catY(b.type).totalReturnUsd) }}
                                        <i class="ct-ret-pct">{{ fmtSignedPct(catY(b.type).totalReturnPct) }}</i></span>
                                </span>
                                <span class="ct-ret-item">
                                    <span class="ct-ret-k">Capital P&amp;L</span>
                                    <span :class="retClass(catY(b.type).pnlUsd)">{{ fmtSigned(catY(b.type).pnlUsd)
                                        }}</span>
                                </span>
                            </div>
                            <div class="cat-tile-yield num">
                                <span class="ct-apr">{{ aprText(b.type) }} APR</span>
                                <span class="ct-mo" :title="moHover(b.type)">{{ moDefault(b.type) }} <i
                                        class="ct-win">30d</i></span>
                            </div>
                            <div v-if="showCorr(b.type)" class="cat-tile-corr num">correlation <b>ρ {{ fmtCorr(b.type)
                                    }}</b></div>
                            <div class="cat-tile-note">{{ catNote(b.type) }}</div>
                        </div>
                        <div v-for="b in emptyTiles" :key="b.type" class="cat-tile-empty">
                            <span class="cat-dot" :class="`cat-${b.type}`"></span>
                            <span class="cte-label">{{ CAT_SHORT[b.type] }}</span>
                            <span class="cte-val num">$0</span>
                        </div>
                    </div>
                </div>
            </div>

            <!-- LP positions — pairs with ≥2 positions collapse into a summary group
           (click to expand); singles render as standalone rich cards. -->
            <div class="hlv-section">
                <div class="hlv-sec-label">LP positions ({{ positions.length }})</div>
                <ul class="hlv-list">
                    <!-- pair-strategy groups (collapsed by default) -->
                    <li v-for="g in pairView.pairGroups" :key="g.key" class="hlv-group">
                        <button type="button" class="hlv-group-head" @click="toggleGroup(g.key)"
                            :aria-expanded="expanded.has(g.key)">
                            <span class="hlv-group-caret" :class="{ open: expanded.has(g.key) }">▸</span>
                            <span class="hlv-group-id">
                                <strong>{{ g.label }}</strong>
                                <span class="subtle hlv-group-sub">{{ g.count }} positions</span>
                            </span>
                            <span class="hlv-group-figs num">
                                <span class="hlv-pos-val">{{ g.valueLabel }}</span>
                                <span :class="{ pos: g.pnlPos, neg: g.pnlNeg }">{{ g.pnlLabel }}</span>
                                <span class="hlv-range" :class="g.inRangeLabel.startsWith('0/') ? 'out' : 'in'">{{
                                    g.inRangeLabel }} in range</span>
                            </span>
                            <span class="hlv-group-spark">
                                <Sparkline v-if="g.hasSpark" :values="g.sparkValues" :in-range="g.sparkInRange"
                                    :dates="g.sparkDates" :baseline="g.principalUsd" :width="168" :height="30" />
                            </span>
                        </button>
                        <div v-if="!expanded.has(g.key)" class="hlv-group-meta subtle num">
                            uncollected {{ g.uncollectedLabel }}<template v-if="g.compPctLabel"> · comp {{
                                g.compPctLabel }}</template><template v-if="g.compQtyLabel"> · {{ g.compQtyLabel
                                }}</template>
                        </div>
                        <div v-if="!expanded.has(g.key) && (g.deltas.d1 || g.deltas.d7 || g.deltas.d14 || g.deltas.d30)"
                            class="hlv-group-deltas num">
                            <span v-if="g.deltas.d1" class="hlv-dlt"
                                :class="{ up: g.deltas.d1.up, down: g.deltas.d1.down }">{{
                                g.deltas.d1.label }}</span>
                            <span v-if="g.deltas.d7" class="hlv-dlt"
                                :class="{ up: g.deltas.d7.up, down: g.deltas.d7.down }">{{
                                g.deltas.d7.label }}</span>
                            <span v-if="g.deltas.d14" class="hlv-dlt"
                                :class="{ up: g.deltas.d14.up, down: g.deltas.d14.down }">{{
                                g.deltas.d14.label }}</span>
                            <span v-if="g.deltas.d30" class="hlv-dlt"
                                :class="{ up: g.deltas.d30.up, down: g.deltas.d30.down }">{{
                                g.deltas.d30.label }}</span>
                        </div>
                        <div v-if="expanded.has(g.key)" class="hlv-group-members">
                            <HistoryPositionCard v-for="m in g.members" :key="m.key" :p="m" compact />
                        </div>
                    </li>

                    <!-- standalone single-position pairs -->
                    <li v-for="p in pairView.singles" :key="p.key">
                        <HistoryPositionCard :p="p" />
                    </li>
                </ul>
            </div>

            <!-- DLMM positions (pool-keyed, bin-based) — value + composition, no chart -->
            <div v-if="dlmm" class="hlv-section">
                <div class="hlv-sec-label">DLMM positions · <span class="num">{{ dlmm.totalLabel }}</span></div>
                <ul class="hlv-list">
                    <li v-for="d in dlmm.rows" :key="d.key" class="hlv-pos">
                        <div class="hlv-pos-main">
                            <div class="hlv-pos-id">
                                <strong>{{ d.pair }}</strong>
                                <span class="subtle hlv-pos-sub">{{ d.binLabel }}</span>
                            </div>
                            <div class="hlv-pos-figs num">
                                <span class="hlv-pos-val">{{ d.valueLabel }}</span>
                                <span class="hlv-range" :class="d.inRange ? 'in' : 'out'">{{ d.rangeLabel }}</span>
                            </div>
                        </div>
                        <div class="hlv-dlmm-comp subtle num">{{ d.compLabel }}</div>
                    </li>
                </ul>
            </div>

            <!-- lending / borrowing (no chart) -->
            <div v-if="lending" class="hlv-section">
                <div class="hlv-sec-label">Lending &amp; borrowing</div>
                <div class="hlv-lend-totals num">
                    <span>Supplied <strong>{{ lending.suppliedLabel }}</strong></span>
                    <span>Borrowed <strong>{{ lending.borrowedLabel }}</strong></span>
                    <span>Net <strong>{{ lending.netLabel }}</strong></span>
                    <span v-if="lending.hasDebt">LTV <strong :class="lending.portLtvClass">{{ lending.portLtvLabel
                            }}</strong></span>
                </div>
                <!-- per-protocol LTV (the project's risk benchmark) when there's debt -->
                <div v-if="lending.protoLtv.length > 1" class="hlv-lend-ltv subtle num">
                    <span v-for="pl in lending.protoLtv" :key="pl.protocol">
                        {{ pl.protocol }} LTV <strong :class="pl.ltvClass">{{ pl.ltvLabel }}</strong>
                    </span>
                </div>
                <ul class="hlv-list">
                    <li v-for="r in lending.rows" :key="r.key" class="hlv-lend-row num">
                        <span class="hlv-lend-asset"><strong>{{ r.asset }}</strong> <span class="subtle">{{ r.protocol
                                }}</span></span>
                        <span class="subtle">
                            supplied {{ r.suppliedLabel }}<template v-if="r.suppliedQty"> · {{ r.suppliedQty
                                }}</template><template v-if="r.supplyApr"> · <span class="hlv-apr-green">{{ r.supplyApr
                                    }} APR</span></template>
                        </span>
                        <span class="subtle">
                            borrowed {{ r.borrowedLabel }}<template v-if="r.borrowedQty"> · {{ r.borrowedQty
                                }}</template><template v-if="r.borrowApr"> · <span class="hlv-apr-green">{{ r.borrowApr
                                    }} APR</span></template>
                        </span>
                        <span v-if="r.hasHf" :class="{ 'hf-warn': r.hfWarn }">HF {{ r.hfLabel }}</span>
                    </li>
                </ul>
            </div>

            <p class="hlv-foot subtle">
                Read-only snapshot from the daily history feed<template v-if="syncedLabel"> · {{ syncedLabel
                    }}</template>.
                No live data — open the full app to refresh.
            </p>
        </template>

        <!-- category history chart (breakeven path), opened from a tile's "chart" button -->
        <CategoryHistoryModal v-if="catChartGroup" :group="catChartGroup" @close="catChartGroup = null" />
    </div>
</template>

<style scoped>
.hlv {
    max-width: 760px;
    margin: 0 auto;
    padding: 12px;
}

.hlv-state {
    padding: 40px 0;
    text-align: center;
    color: var(--muted);
}

.hlv-err {
    color: var(--red);
}

.hlv-totals {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(120px, 1fr));
    gap: 12px 16px;
    padding: 14px 16px;
    margin-bottom: 14px;
    border: 1px solid var(--line);
    border-radius: 10px;
    background: var(--panel-2);
}

.hlv-t {
    display: flex;
    flex-direction: column;
    gap: 2px;
}

.hlv-cap {
    font-size: 10px;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--muted);
}

.hlv-t strong {
    font-size: 15px;
}

.hlv-big {
    font-size: 22px !important;
}

.hlv-sub {
    font-size: 10px;
}

.hlv-section {
    margin-bottom: 16px;
}

.hlv-sec-label {
    font-size: 11px;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--muted);
    margin-bottom: 8px;
}

.hlv-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 8px;
}

.hlv-pos {
    padding: 10px 12px;
    border: 1px solid var(--line);
    border-radius: 8px;
    background: var(--panel);
}

.hlv-pos-main {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
}

.hlv-pos-id {
    display: flex;
    flex-direction: column;
    gap: 1px;
    min-width: 0;
}

.hlv-pos-sub {
    font-size: 11px;
}

.hlv-pos-figs {
    display: flex;
    align-items: baseline;
    gap: 10px;
    flex-wrap: wrap;
    font-size: 13px;
}

.hlv-pos-val {
    font-weight: 600;
}

.hlv-range {
    font-size: 10px;
    padding: 1px 6px;
    border-radius: 4px;
}

.hlv-range.in {
    background: color-mix(in srgb, var(--green) 15%, transparent);
    color: var(--green);
}

.hlv-range.out {
    background: color-mix(in srgb, var(--muted) 15%, transparent);
    color: var(--muted);
}

.hlv-pos-spark {
    margin-top: 6px;
}

.hlv-recovery {
    font-size: 11px;
    margin-top: 5px;
}

.hlv-recovery.done {
    color: var(--green);
}

.hlv-dlmm-comp {
    font-size: 11px;
    margin-top: 5px;
}

.hlv-apr {
    font-size: 11px;
    color: var(--gold);
}

/* pair-strategy group */
.hlv-group {
    border: 1px solid var(--line);
    border-radius: 8px;
    background: var(--panel);
    overflow: hidden;
}

.hlv-group-head {
    display: flex;
    align-items: center;
    gap: 10px;
    width: 100%;
    padding: 10px 12px;
    background: none;
    border: none;
    cursor: pointer;
    color: var(--text);
    text-align: left;
}

.hlv-group-head:hover {
    background: color-mix(in srgb, var(--gold) 6%, transparent);
}

.hlv-group-caret {
    font-size: 10px;
    color: var(--muted);
    transition: transform 0.12s;
    flex: none;
}

.hlv-group-caret.open {
    transform: rotate(90deg);
}

.hlv-group-id {
    display: flex;
    flex-direction: column;
    gap: 1px;
    min-width: 0;
}

.hlv-group-sub {
    font-size: 10.5px;
}

.hlv-group-figs {
    display: flex;
    align-items: baseline;
    gap: 10px;
    flex-wrap: wrap;
    font-size: 13px;
    margin-left: auto;
}

.hlv-group-spark {
    flex: none;
    display: flex;
    align-items: center;
}

.hlv-group-meta {
    padding: 0 12px 10px 34px;
    font-size: 11px;
}

/* value-delta rows (portfolio + pair group) */
.hlv-portfolio-deltas {
    display: flex;
    align-items: baseline;
    gap: 14px;
    flex-wrap: wrap;
    font-size: 11px;
    margin: -4px 0 14px;
    color: var(--muted);
}

.hlv-group-deltas {
    display: flex;
    gap: 12px;
    flex-wrap: wrap;
    font-size: 11px;
    padding: 0 12px 10px 34px;
    color: var(--muted);
}

.hlv-dlt {
    color: var(--muted);
}

.hlv-dlt.up {
    color: var(--green);
}

.hlv-dlt.down {
    color: var(--red);
}

/* the value-trail cell spans the full row and its SVG scales to fit — a fixed-
   width sparkline in a 1fr grid cell spills past the card on wide screens. */
.hlv-t-spark {
    display: flex;
    flex-direction: column;
    gap: 3px;
    grid-column: 1 / -1;
    min-width: 0;
}

.hlv-t-spark :deep(svg) {
    width: 100%;
    max-width: 320px;
    height: auto;
}

/* lending APR in green (mirrors the LTV benchmark color for readability) */
.hlv-apr-green {
    color: var(--green);
}

.hlv-group-members {
    padding: 2px 10px 10px;
    display: flex;
    flex-direction: column;
    gap: 8px;
}

@media (max-width: 520px) {
    .hlv-group-spark {
        display: none;
    }

    .hlv-group-figs {
        font-size: 12px;
    }
}

/* two-column body: price bar | sparkline, each ~half */
.hlv-pos-body {
    display: flex;
    gap: 14px;
    align-items: center;
    margin-top: 8px;
}

.hlv-pos-left,
.hlv-pos-right {
    flex: 1 1 0;
    min-width: 0;
}

.hlv-pos-right {
    display: flex;
    justify-content: flex-end;
    align-items: center;
}

.hlv-nospark {
    font-size: 11px;
}

/* price bar */
.hlv-bar-track {
    position: relative;
    height: 6px;
    border-radius: 3px;
    background: color-mix(in srgb, var(--muted) 22%, transparent);
}

.hlv-bar.range .hlv-bar-track {
    background: linear-gradient(90deg,
            color-mix(in srgb, var(--muted) 22%, transparent) 0%,
            color-mix(in srgb, var(--green) 28%, transparent) 50%,
            color-mix(in srgb, var(--muted) 22%, transparent) 100%);
}

.hlv-bar-center {
    position: absolute;
    top: -2px;
    bottom: -2px;
    left: 50%;
    width: 1px;
    background: var(--muted);
    opacity: 0.6;
}

.hlv-bar-marker {
    position: absolute;
    top: 50%;
    width: 9px;
    height: 9px;
    border-radius: 50%;
    transform: translate(-50%, -50%);
    border: 2px solid var(--panel);
}

.hlv-bar-marker.in {
    background: var(--green);
}

.hlv-bar-marker.out {
    background: var(--muted);
}

.hlv-bar-cap {
    font-size: 10px;
    margin-top: 4px;
}

/* stats line */
.hlv-pos-stats {
    display: flex;
    gap: 14px;
    flex-wrap: wrap;
    font-size: 11px;
    margin-top: 8px;
}

.hlv-lend-totals {
    display: flex;
    gap: 18px;
    flex-wrap: wrap;
    font-size: 13px;
    margin-bottom: 8px;
}

.hlv-lend-row {
    display: flex;
    gap: 14px;
    flex-wrap: wrap;
    align-items: baseline;
    padding: 6px 10px;
    border: 1px solid var(--line);
    border-radius: 6px;
    background: var(--panel);
    font-size: 12px;
}

.hlv-lend-asset {
    min-width: 90px;
}

.hf-warn {
    color: var(--amber, var(--red));
    font-weight: 600;
}

.hlv-lend-ltv {
    display: flex;
    gap: 16px;
    flex-wrap: wrap;
    font-size: 11px;
    margin: -2px 0 8px;
}

.ltv-green {
    color: var(--green);
}

.ltv-yellow {
    color: var(--amber, var(--gold));
}

.ltv-red {
    color: var(--red);
}

.pos {
    color: var(--green);
}

.neg {
    color: var(--red);
}

.hlv-foot {
    font-size: 10.5px;
    margin-top: 12px;
    line-height: 1.5;
}

/* ── pair-type mix (history) — same styling as the live SummaryPanel ── */
.cat-weight {
    margin: 16px 0;
    padding-top: 12px;
    border-top: 1px solid var(--line);
}

.cat-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    width: 100%;
    background: none;
    border: none;
    padding: 0;
    cursor: pointer;
    color: inherit;
    margin-bottom: 7px;
}

.cat-title {
    font-size: 11px;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: var(--muted);
    white-space: nowrap;
}

.cat-sub {
    font-style: normal;
    color: var(--green);
    opacity: 0.85;
    margin-left: 4px;
}

.cat-bar {
    position: relative;
    display: flex;
    width: 100%;
    height: 12px;
    border-radius: 6px;
    overflow: hidden;
    background: var(--panel-2);
    gap: 1px;
}

.cat-seg {
    height: 100%;
    min-width: 2px;
}

.cat-bar-empty {
    position: absolute;
    inset: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 10px;
    color: var(--muted);
}

.cat-safe-yield {
    background: var(--green);
}

.cat-cashflow {
    background: var(--amber);
}

.cat-correlation {
    background: #85B7EB;
}

.cat-caret {
    font-size: 11px;
    color: var(--muted);
}

.cat-legend {
    display: flex;
    width: 100%;
    margin-top: 6px;
}

.cat-leg-col {
    display: flex;
    flex-direction: column;
    gap: 1px;
    min-width: 0;
    padding-right: 10px;
    box-sizing: border-box;
    overflow: hidden;
}

.cat-leg-line {
    display: flex;
    align-items: center;
    gap: 5px;
    min-width: 0;
}

.cat-dot {
    width: 9px;
    height: 9px;
    border-radius: 2px;
    flex-shrink: 0;
}

.cat-leg-label {
    font-size: 12px;
    color: var(--text);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}

.cat-leg-nums {
    font-size: 11px;
    color: var(--muted);
    white-space: nowrap;
}

.cat-leg-apr {
    font-size: 11px;
    color: var(--green);
    white-space: nowrap;
}

.cat-leg-corr {
    font-size: 10.5px;
    color: var(--muted);
    opacity: 0.8;
    white-space: nowrap;
}

.cat-leg-col.narrow .cat-leg-apr,
.cat-leg-col.narrow .cat-leg-corr {
    display: none;
}

.cat-detail {
    margin-top: 12px;
}

.cat-detail-head {
    font-size: 10px;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: var(--muted);
    margin-bottom: 8px;
}

.cat-tiles {
    display: flex;
    flex-wrap: wrap;
    gap: 12px;
    align-items: flex-start;
}

.cat-tile {
    flex: 1 1 260px;
    min-width: 240px;
    max-width: 420px;
    display: flex;
    flex-direction: column;
    gap: 5px;
    background: var(--panel-2);
    border-radius: 8px;
    padding: 10px 12px;
}

.ct-head {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    gap: 10px;
}

/* id block shrinks (so a long "N pos · M pairs" can truncate) while the value stays
   fixed — prevents the count text colliding with the dollar value. */
.ct-head-id {
    display: flex;
    align-items: baseline;
    gap: 7px;
    min-width: 0;
    flex: 1 1 auto;
    overflow: hidden;
}

.cat-tile-label {
    font-size: 13px;
    color: var(--text);
    white-space: nowrap;
    flex-shrink: 0;
}

.ct-counts {
    font-size: 11px;
    color: var(--muted);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    min-width: 0;
}

.ct-head-val {
    display: flex;
    align-items: baseline;
    gap: 8px;
    flex-shrink: 0;
}

.cat-tile-val {
    font-size: 16px;
}

.cat-tile-pct {
    font-size: 12px;
    color: var(--muted);
}

.ct-chart-btn {
    font-size: 10px;
    padding: 1px 7px;
    border-radius: 6px;
    cursor: pointer;
    background: none;
    border: 1px solid var(--line);
    color: var(--muted);
    text-transform: uppercase;
    letter-spacing: 0.04em;
}

.ct-chart-btn:hover {
    color: var(--text);
    border-color: var(--muted);
}

.cat-tile-pairs {
    display: flex;
    flex-direction: column;
    gap: 2px;
}

.ct-pair {
    display: flex;
    align-items: baseline;
    gap: 8px;
    font-size: 11.5px;
}

.ct-pair-name {
    color: var(--text);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    flex: 1 1 auto;
    min-width: 0;
}

.ct-pair-corr {
    color: #85B7EB;
    flex-shrink: 0;
    font-size: 10.5px;
}

.ct-pair-pct {
    color: var(--muted);
    flex-shrink: 0;
}

.cat-tile-ret {
    display: flex;
    flex-direction: column;
    gap: 2px;
    font-size: 12px;
}

.ct-ret-item {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    gap: 8px;
}

.ct-ret-k {
    color: var(--muted);
}

.ct-ret-pct {
    font-style: normal;
    font-size: 11px;
    margin-left: 4px;
    opacity: 0.85;
}

.cat-tile-ret .pos {
    color: var(--green);
}

.cat-tile-ret .neg {
    color: var(--red);
}

.cat-tile-yield {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    font-size: 13px;
}

.ct-apr {
    color: var(--green);
    font-weight: 600;
}

.ct-mo {
    color: var(--text);
}

.ct-win {
    font-style: normal;
    font-size: 10px;
    color: var(--muted);
    margin-left: 2px;
}

.cat-tile-corr {
    font-size: 11px;
    color: var(--muted);
}

.cat-tile-corr b {
    color: var(--text);
    font-weight: 600;
}

.cat-tile-note {
    font-size: 10.5px;
    color: var(--muted);
    line-height: 1.35;
}

.cat-tile-empty {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    align-self: flex-start;
    background: var(--panel-2);
    border-radius: 8px;
    padding: 8px 12px;
    opacity: 0.55;
}

.cte-label {
    font-size: 12px;
    color: var(--muted);
}

.cte-val {
    font-size: 12px;
    color: var(--muted);
}
</style>