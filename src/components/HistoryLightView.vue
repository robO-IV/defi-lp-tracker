<script setup lang="ts">
import { ref, computed, onMounted } from 'vue'
import Sparkline from './Sparkline.vue'
import { useRebalanceStore } from '../stores/rebalanceStore'
import type { ObserveItem } from '../stores/positionHistoryStore'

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
}

// endpoints to try in order (LAN first, then Tailscale). Mirrors the app's sync.
const props = defineProps<{ endpoints?: string[] }>()
const DEFAULT_ENDPOINTS = [
    'http://192.168.0.222:8787/history.json',
    'http://himbeer4-1:8787/history.json',
]

const rebalance = useRebalanceStore()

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
            loading.value = false
            return
        } catch { continue }
    }
    error.value = 'Could not reach the history source.'
    loading.value = false
}
onMounted(load)

// ── formatters ──
const fmtUsd = (n: number | null | undefined) =>
    n == null ? '—' : n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: n >= 1000 ? 0 : 2 })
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

        // composition split (per-token dollar value)
        const v0 = it.currentValue0Usd, v1 = it.currentValue1Usd
        const hasComp = v0 != null && v1 != null && (v0 + v1) > 0
        const compPct0 = hasComp ? Math.round((v0! / (v0! + v1!)) * 100) : null

        // fees vs rewards (separate)
        const feesUsd = it.unclaimedFeesUsd
        const emisUsd = it.unclaimedEmissionsUsd ?? 0

        // total-yield APR from the series
        const aprPct = totalYieldApr(rows, it.valueUsd)

        // price bar
        const bar = priceBar(it)

        // lineage recovery — only if the browser rebalanceStore has it (in-app restore)
        const totalReturn = it.valueUsd - (principal ?? it.valueUsd) + feesUsd + emisUsd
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
            // fees/rewards split
            feesLabel: fmtUsd(feesUsd),
            emisLabel: emisUsd > 0.005 ? fmtUsd(emisUsd) : '—',
            uncollectedLabel: fmtUsd(feesUsd + emisUsd),
            // total-yield APR
            aprLabel: aprPct != null ? fmtPct(aprPct) : '—',
            hasApr: aprPct != null,
            // composition
            hasComp,
            compPct0,
            compLabel: hasComp ? `${fmtUsd(v0)} / ${fmtUsd(v1)}` : '',
            // P&L split: price P&L (value − principal) vs fees earned so far
            pnlSplitLabel: principal != null ? `price ${fmtUsd(pnlUsd)} · earned ${fmtUsd(feesUsd + emisUsd)}` : '',
            // price bar
            bar,
            // sparkline
            sparkValues,
            sparkInRange,
            hasSpark: sparkValues.length >= 2,
            daysCovered: rows.length,
            // recovery hint (optional, in-app only)
            recovery: rec && !rec.recovered
                ? { recoveredLabel: fmtUsd(rec.recoveredUsd), targetLabel: fmtUsd(rec.targetUsd) }
                : null,
            recovered: rec ? rec.recovered : false,
        }
    })
})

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
    return {
        valueLabel: fmtUsd(value),
        pnlLabel: clPnlPct != null ? fmtPct(clPnlPct) : '—',
        pnlNeg: (pnlUsd ?? 0) < 0,
        pnlPos: (pnlUsd ?? 0) >= 0,
        uncollectedLabel: fmtUsd(uncollected),
        inRangeLabel: `${inRangeCount}/${posCount}`,
        count: posCount,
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
const lending = computed(() => {
    const ld = history.value?.lending?.at(-1)
    if (!ld || ld.items.length === 0) return null
    let supplied = 0, borrowed = 0
    const rows = ld.items.map((it) => {
        supplied += it.suppliedUsd
        borrowed += it.borrowedUsd
        // finished amount strings, built here (never in the template) — e.g.
        // "17.1102 sAVAX". Omitted when the snapshot predates underlying amounts.
        const fmtQty = (n: number | undefined) =>
            n == null ? '' : n.toLocaleString('en-US', { maximumFractionDigits: n >= 100 ? 2 : 4 })
        const suppliedQty = it.suppliedUnderlying && it.suppliedUnderlying > 0
            ? `${fmtQty(it.suppliedUnderlying)} ${it.asset}` : ''
        const borrowedQty = it.borrowedUnderlying && it.borrowedUnderlying > 0
            ? `${fmtQty(it.borrowedUnderlying)} ${it.asset}` : ''
        return {
            key: `${it.chain}:${it.protocol}:${it.asset}`,
            asset: it.asset,
            protocol: it.protocol,
            suppliedLabel: fmtUsd(it.suppliedUsd),
            borrowedLabel: it.borrowedUsd > 0.01 ? fmtUsd(it.borrowedUsd) : '—',
            suppliedQty,
            borrowedQty,
            hfLabel: it.healthFactor != null ? it.healthFactor.toFixed(2) : '—',
            hfWarn: it.healthFactor != null && it.healthFactor < 1.5,
        }
    })
    return { rows, suppliedLabel: fmtUsd(supplied), borrowedLabel: fmtUsd(borrowed), netLabel: fmtUsd(supplied - borrowed) }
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
            </div>

            <!-- LP positions -->
            <div class="hlv-section">
                <div class="hlv-sec-label">LP positions ({{ positions.length }})</div>
                <ul class="hlv-list">
                    <li v-for="p in positions" :key="p.key" class="hlv-pos">
                        <!-- header: name · value · P&L · APR -->
                        <div class="hlv-pos-main">
                            <div class="hlv-pos-id">
                                <strong>{{ p.label }}</strong>
                                <span class="subtle hlv-pos-sub">#{{ p.id }}<template v-if="p.dex"> · {{ p.dex
                                        }}</template></span>
                            </div>
                            <div class="hlv-pos-figs num">
                                <span class="hlv-pos-val">{{ p.valueLabel }}</span>
                                <span :class="{ pos: p.pnlPos, neg: p.pnlNeg }">{{ p.pnlLabel }}</span>
                                <span v-if="p.hasApr" class="hlv-apr"
                                    title="Total-yield APR (fees + rewards, from the snapshot series)">{{
                                    p.aprLabel }} APR</span>
                            </div>
                        </div>

                        <!-- two-column body: price bar (left) · value sparkline (right) -->
                        <div class="hlv-pos-body">
                            <div class="hlv-pos-left">
                                <div v-if="p.bar" class="hlv-bar" :class="p.bar.mode">
                                    <div class="hlv-bar-track">
                                        <!-- range mode: edges are lower|upper; drift mode: entry at center -->
                                        <div v-if="p.bar.mode === 'drift'" class="hlv-bar-center"></div>
                                        <div class="hlv-bar-marker" :class="p.inRange ? 'in' : 'out'"
                                            :style="{ left: (p.bar.pos * 100) + '%' }"></div>
                                    </div>
                                    <div class="hlv-bar-cap subtle">{{ p.bar.label }}</div>
                                </div>
                                <div v-else class="hlv-range" :class="p.inRange ? 'in' : 'out'">{{ p.rangeLabel }}</div>
                            </div>
                            <div class="hlv-pos-right">
                                <Sparkline v-if="p.hasSpark" :values="p.sparkValues" :in-range="p.sparkInRange"
                                    :width="220" :height="34" />
                                <span v-else class="subtle hlv-nospark">building history…</span>
                            </div>
                        </div>

                        <!-- stats line: composition + fees/rewards split -->
                        <div class="hlv-pos-stats subtle num">
                            <span v-if="p.hasComp">comp {{ p.compLabel }}</span>
                            <span>fees {{ p.feesLabel }}</span>
                            <span v-if="p.emisLabel !== '—'">rewards {{ p.emisLabel }}</span>
                            <span v-if="p.pnlSplitLabel">{{ p.pnlSplitLabel }}</span>
                        </div>

                        <!-- lineage (in-app restore only; absent on the Pi page) -->
                        <div v-if="p.recovery" class="hlv-recovery subtle">
                            recovering {{ p.recovery.recoveredLabel }} of {{ p.recovery.targetLabel }} carried loss
                        </div>
                        <div v-else-if="p.recovered" class="hlv-recovery done">✓ lineage recovered</div>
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
                </div>
                <ul class="hlv-list">
                    <li v-for="r in lending.rows" :key="r.key" class="hlv-lend-row num">
                        <span class="hlv-lend-asset"><strong>{{ r.asset }}</strong> <span class="subtle">{{ r.protocol
                                }}</span></span>
                        <span class="subtle">
                            supplied {{ r.suppliedLabel }}<template v-if="r.suppliedQty"> · {{ r.suppliedQty
                                }}</template>
                        </span>
                        <span class="subtle">
                            borrowed {{ r.borrowedLabel }}<template v-if="r.borrowedQty"> · {{ r.borrowedQty
                                }}</template>
                        </span>
                        <span :class="{ 'hf-warn': r.hfWarn }">HF {{ r.hfLabel }}</span>
                    </li>
                </ul>
            </div>

            <p class="hlv-foot subtle">
                Read-only snapshot from the daily history feed<template v-if="syncedLabel"> · {{ syncedLabel
                    }}</template>.
                No live data — open the full app to refresh.
            </p>
        </template>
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
</style>