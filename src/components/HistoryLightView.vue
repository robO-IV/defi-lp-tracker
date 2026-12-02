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
interface HistoryFile { updatedAt: string; dayCount: number; days: LpDay[]; lending?: LendingDay[] }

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

// per-position value series across the retained days (for the sparkline)
function seriesFor(chain: string, id: string): { values: number[]; inRange: boolean[] } {
    const values: number[] = []
    const inRange: boolean[] = []
    for (const d of days.value) {
        const it = d.items.find((x) => x.chain === chain && x.id === id)
        if (it) { values.push(it.valueUsd); inRange.push(it.inRange) }
    }
    return { values, inRange }
}

// the positions shown (latest day), enriched for display
const positions = computed(() => {
    const d = latestDay.value
    if (!d) return []
    return d.items.map((it) => {
        const pnlUsd = (it.principalUsd != null) ? it.valueUsd - it.principalUsd : null
        const pnlPct = (it.principalUsd != null && it.principalUsd > 0)
            ? (pnlUsd! / it.principalUsd) * 100 : null
        const spark = seriesFor(it.chain, it.id)
        // lineage recovery — only if the browser rebalanceStore has it (in-app fallback)
        const totalReturn = it.valueUsd - (it.principalUsd ?? it.valueUsd)
            + it.unclaimedFeesUsd + it.unclaimedEmissionsUsd
        const rec = rebalance.recoveryFor(it.chain, it.id, totalReturn)
        return {
            key: `${it.chain}:${it.id}`,
            label: it.pairLabel || `#${it.id}`,
            dex: it.dex || '',
            id: it.id,
            valueLabel: fmtUsd(it.valueUsd),
            pnlLabel: pnlPct != null ? fmtPct(pnlPct) : '—',
            pnlNeg: (pnlUsd ?? 0) < 0,
            pnlPos: (pnlUsd ?? 0) >= 0,
            inRange: it.inRange,
            uncollectedLabel: fmtUsd(it.unclaimedFeesUsd + it.unclaimedEmissionsUsd),
            sparkValues: spark.values,
            sparkInRange: spark.inRange,
            hasSpark: spark.values.length >= 2,
            // recovery hint (optional)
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
    if (!d || d.items.length === 0) return null
    let value = 0, principal = 0, uncollected = 0, inRangeCount = 0
    for (const it of d.items) {
        value += it.valueUsd
        principal += it.principalUsd ?? 0
        uncollected += it.unclaimedFeesUsd + it.unclaimedEmissionsUsd
        if (it.inRange) inRangeCount++
    }
    const pnlUsd = principal > 0 ? value - principal : null
    const pnlPct = principal > 0 ? (pnlUsd! / principal) * 100 : null
    return {
        valueLabel: fmtUsd(value),
        pnlLabel: pnlPct != null ? fmtPct(pnlPct) : '—',
        pnlNeg: (pnlUsd ?? 0) < 0,
        pnlPos: (pnlUsd ?? 0) >= 0,
        uncollectedLabel: fmtUsd(uncollected),
        inRangeLabel: `${inRangeCount}/${d.items.length}`,
        count: d.items.length,
    }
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
                        <div class="hlv-pos-main">
                            <div class="hlv-pos-id">
                                <strong>{{ p.label }}</strong>
                                <span class="subtle hlv-pos-sub">#{{ p.id }}<template v-if="p.dex"> · {{ p.dex
                                        }}</template></span>
                            </div>
                            <div class="hlv-pos-figs num">
                                <span class="hlv-pos-val">{{ p.valueLabel }}</span>
                                <span :class="{ pos: p.pnlPos, neg: p.pnlNeg }">{{ p.pnlLabel }}</span>
                                <span class="hlv-range" :class="p.inRange ? 'in' : 'out'">{{ p.inRange ? 'in range' :
                                    'out' }}</span>
                            </div>
                        </div>
                        <div class="hlv-pos-spark" v-if="p.hasSpark">
                            <Sparkline :values="p.sparkValues" :in-range="p.sparkInRange" :width="120" :height="26" />
                        </div>
                        <div v-if="p.recovery" class="hlv-recovery subtle">
                            recovering {{ p.recovery.recoveredLabel }} of {{ p.recovery.targetLabel }} carried loss
                        </div>
                        <div v-else-if="p.recovered" class="hlv-recovery done">✓ lineage recovered</div>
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
                Read-only snapshot from the daily history feed{{ history?.updatedAt ? ' · synced ' + new
                    Date(history.updatedAt).toLocaleString() : '' }}.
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