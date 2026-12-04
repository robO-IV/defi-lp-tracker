<script setup lang="ts">
import { computed, ref } from 'vue'
import { usePositionsStore } from '../stores/positionsStore'
import { useClaimsStore } from '../stores/claimsStore'
import { useRebalanceStore } from '../stores/rebalanceStore'
import PairStrategyCard from './PairStrategyCard.vue'

const claims = useClaimsStore()
const rebalance = useRebalanceStore()
const orphansOpen = ref(false)
const pendingOpen = ref(true) // pending rebalances need attention — start open

// ── PENDING REBALANCE ASSIGNMENT ── rebalances committed before the new position
// was minted carry toKey='pending'. Once positions refresh, surface them so the
// freshly-minted target can be linked, attaching its lineage.
const pendingEvents = computed(() => rebalance.pendingEvents)

// positions already linked as a rebalance target (can't be a candidate again).
const linkedTargetKeys = computed(
    () => new Set(rebalance.allEvents.filter((e) => e.toKey !== 'pending').map((e) => e.toKey)),
)
// a rebalance target is, by definition, a position IN THE TARGET PAIR — so pair is
// a HARD filter: only unlinked positions matching the event's target pool are
// candidates (there may be several PHAR/WAVAX positions if you didn't exit the
// originals). Age is the SECONDARY sort — the freshly-minted one leads, but every
// position in the pair is selectable. If the pool label can't be parsed (older
// event), fall back to all unlinked so you're never stuck.
function candidatesFor(e: { toPoolLabel?: string }): typeof positions.positions {
    const unlinked = positions.positions.filter((p) => !linkedTargetKeys.value.has(`${p.chain}:${p.id}`))
    const pairOf = (p: typeof positions.positions[number]) =>
        [p.pool.token0.symbol.toLowerCase(), p.pool.token1.symbol.toLowerCase()].sort().join('/')
    // target pair from the event's pool label (e.g. "PHAR/WAVAX 1%" → "phar/wavax")
    const targetPair = (e.toPoolLabel ?? '').split(' ')[0].toLowerCase()
    const wantPair = targetPair.split('/').filter(Boolean).sort().join('/')
    const inPair = wantPair ? unlinked.filter((p) => pairOf(p) === wantPair) : []
    const pool = inPair.length > 0 ? inPair : (wantPair ? inPair : unlinked) // empty if pair known but none match
    // newest first within the pair (the just-minted target leads)
    return [...pool].sort((a, b) => (b.createdAtTimestamp ?? 0) - (a.createdAtTimestamp ?? 0))
}
// the target pair name from an event's pool label ("PHAR/WAVAX 1%" → "PHAR/WAVAX").
// In a helper (not inline) so the template interpolation stays a single short
// expression — an inline string split/concat breaks if an editor word-wraps it.
function targetPairName(e: { toPoolLabel?: string }): string {
    return (e.toPoolLabel ?? '').split(' ')[0] ?? ''
}
function assignPlaceholder(e: { toPoolLabel?: string }): string {
    const pair = targetPairName(e)
    return pair ? `— choose the minted ${pair} position —` : '— choose the minted position —'
}
function pendingEmptyMsg(e: { toPoolLabel?: string }): string {
    const pair = targetPairName(e)
    return pair
        ? `No unlinked ${pair} position yet — mint it, then refresh.`
        : 'No unlinked position yet — mint it, then refresh.'
}
// per-candidate option label, also a helper to keep the template line short & safe.
function candidateLabel(p: typeof positions.positions[number]): string {
    return `${p.pool.token0.symbol}/${p.pool.token1.symbol} #${p.id} · opened ${ageLabel(p)} · ${fmtUsd(p.currentValueUsd)}`
}

// age label so you can confirm "opened today" at a glance in the dropdown
function ageLabel(p: typeof positions.positions[number]): string {
    const days = (Date.now() / 1000 - (p.createdAtTimestamp ?? 0)) / 86400
    if (days < 1) return 'today'
    if (days < 2) return 'yesterday'
    return `${Math.floor(days)}d ago`
}
// which candidate is chosen per pending event (keyed by event id)
const assignChoice = ref<Record<string, string>>({})
function assignPending(eventId: string) {
    const posKey = assignChoice.value[eventId]
    if (!posKey) return
    const p = positions.positions.find((pp) => `${pp.chain}:${pp.id}` === posKey)
    if (!p) return
    const label = `${p.pool.token0.symbol}/${p.pool.token1.symbol} #${p.id}`
    rebalance.assignTarget(eventId, p.chain, p.id, label)
    delete assignChoice.value[eventId]
}
const fmtEventDate = (ts: number) =>
    new Date(ts).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })

// ── PORTFOLIO LINEAGE ROLL-UP ── sum every live lineage's carried debt and how
// much its target position has recovered, for a one-line portfolio accountability
// read: total carried loss across all rebalances, recovered vs still outstanding.
const lineageRollup = computed(() => {
    let carried = 0, recovered = 0, outstanding = 0, count = 0
    for (const t of rebalance.lineagedTargets) {
        if (t.carriedReturnUsd >= 0) continue // only lineages carrying a loss
        const [chain, id] = t.key.split(':')
        const pos = positions.positions.find((p) => p.chain === chain && p.id === id)
        if (!pos) continue // target not live (closed/rebalanced away) — skip
        // this target's own total return in USD (same formula as the card)
        const fees = pos.fees?.totalUsd ?? 0
        const rewards = (pos.rewards ?? []).reduce((sum, r) => sum + (r.usd ?? 0), 0)
        const claimed = claims.totalFor(pos.chain, pos.id)
        const pnl = (pos.currentValueUsd != null && pos.principalUsd != null)
            ? pos.currentValueUsd - pos.principalUsd : 0
        const totalReturn = fees + rewards + claimed + pnl
        const target = -t.carriedReturnUsd
        carried += target
        recovered += Math.max(0, Math.min(totalReturn, target))
        outstanding += Math.max(0, target - totalReturn)
        count++
    }
    if (count === 0) return null
    const pct = carried > 0 ? Math.min(100, (recovered / carried) * 100) : 100
    return { carried, recovered, outstanding, count, pct, allRecovered: outstanding <= 0.005 }
})

// ── LEDGER EXPORT (book of record = committed ledger.json { lineage, claims };
// localStorage is a cache). ONE export downloads both sections as ledger.json; the
// user commits it. The dated stamp confirms capture and flags un-exported drift in
// EITHER section. Mutating lineage OR claims flips the stamp to "unsaved". ──
const hasAnyLedger = computed(
    () => rebalance.allEvents.length > 0 || Object.keys(claims.claims).length > 0,
)
const hasUnexported = computed(
    () => rebalance.hasUnexportedChanges || claims.hasUnexportedChanges,
)

// the most recent export stamp across both stores (they're stamped together, but
// be defensive and take the later of the two).
const lastExportedAt = computed(() => {
    const a = rebalance.exportedAt ? new Date(rebalance.exportedAt).getTime() : 0
    const b = claims.exportedAt ? new Date(claims.exportedAt).getTime() : 0
    const t = Math.max(a, b)
    return t > 0 ? new Date(t) : null
})

// finished stamp string, built here (template interpolation stays a bare id)
const exportStamp = computed(() => {
    if (hasUnexported.value) return 'unsaved changes since last export'
    const d = lastExportedAt.value
    if (d) {
        return `exported ${d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}, ${d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}`
    }
    return 'not yet exported'
})

function exportLedger() {
    const now = new Date().toISOString()
    const payload = {
        lineage: rebalance.events,
        claims: claims.claims,
        exportedAt: now,
    }
    rebalance.markExported(now)
    claims.markExported(now)
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = 'ledger.json'
    document.body.appendChild(a)
    a.click()
    a.remove()
    URL.revokeObjectURL(url)
}

// set of live position keys, to detect which claims are orphaned
const livePositionKeys = computed(
    () => new Set(positions.positions.map((p) => `${p.chain}:${p.id}`)),
)

// orphaned entries grouped by month, newest month first
const orphansByMonth = computed(() => {
    const entries = claims.orphanedEntries(livePositionKeys.value)
    const groups = new Map<string, { monthLabel: string; total: number; items: typeof entries }>()
    for (const e of entries) {
        const d = new Date(e.ts)
        const monthKey = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
        const monthLabel = d.toLocaleDateString('en-US', { year: 'numeric', month: 'long' })
        if (!groups.has(monthKey)) groups.set(monthKey, { monthLabel, total: 0, items: [] })
        const g = groups.get(monthKey)!
        g.total += e.usd
        g.items.push(e)
    }
    // sort months descending, entries within month descending by date
    return [...groups.entries()]
        .sort((a, b) => (a[0] < b[0] ? 1 : -1))
        .map(([, g]) => ({ ...g, items: [...g.items].sort((a, b) => b.ts - a.ts) }))
})

const orphanCount = computed(() => orphansByMonth.value.reduce((n, m) => n + m.items.length, 0))

const fmtClaimDate = (ts: number) =>
    new Date(ts).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })

function removeOrphan(key: string, ts: number) {
    // find the entry's current index by timestamp (indexes shift as we delete)
    const ledger = claims.claims[key]
    if (!ledger) return
    const idx = ledger.entries.findIndex((e) => e.ts === ts)
    if (idx !== -1) {
        const [chain, tokenId] = key.split(':')
        claims.deleteEntry(chain as any, tokenId, idx)
    }
}

const positions = usePositionsStore()
const t = computed(() => positions.grandTotals)

// By-dex tier is now SECONDARY to the pair strategy view — starts COLLAPSED. The
// pair strategy cards (tier 3) are the primary lens on the portfolio now, so the
// dex rollup is demoted to an on-demand breakdown behind its toggle. The pair tier
// is always open (no toggle), so no collapse state is needed for it anymore.
const dexTierOpen = ref(false)

// (Removed: truncateAddr / poolExplorerUrl / copyAddr / copiedAddr — dead code left
// over from the old per-pool tier, which no longer renders. They were unused.)

const fmtUsd = (n: number | null) =>
    n == null ? '—' : n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 2 })
const fmtPct = (n: number | null) =>
    n == null ? '—' : (n >= 0 ? '+' : '') + n.toFixed(2) + '%'


const dexLabel = (dex: string) => (dex === 'pharaoh-cl' ? 'Pharaoh CL' : dex === 'uniswap-v3' ? 'Uniswap V3' : dex)
const chainLabel = (chain: string) => (chain === 'avalanche' ? 'Avalanche' : chain === 'ethereum' ? 'Ethereum' : chain)
</script>

<template>
    <section v-if="positions.positions.length" class="summary-panel panel">

        <!-- Tier 1: holistic totals -->
        <div class="tier1">
            <div class="metric">
                <span class="label">Active Positions</span>
                <span class="value num">{{ positions.totalActiveCount }}</span>
                <span v-if="positions.dlmmPositions.length" class="note num">
                    {{ positions.positions.length }} CL · {{ positions.dlmmPositions.length }} DLMM
                </span>
            </div>
            <div class="metric big">
                <span class="label">Portfolio value</span>
                <span class="value num">{{ fmtUsd(t.currentValueUsd) }}</span>
                <span v-if="positions.dlmmPositions.length" class="note num">
                    incl. DLMM {{ fmtUsd(positions.dlmmTotalValueUsd) }} · value-only
                </span>
            </div>
            <div class="metric">
                <span class="label">Principal</span>
                <span class="value num">{{ fmtUsd(t.principalUsd) }}</span>
                <span v-if="t.principalCount < t.positionCount" class="note num">
                    {{ t.principalCount }} of {{ t.positionCount }} positions
                </span>
                <span v-if="positions.dlmmPositions.length" class="note num">
                    CL cost basis
                </span>
            </div>
            <div class="metric">
                <span class="label">P&amp;L <template v-if="positions.dlmmPositions.length">(CL)</template></span>
                <span class="value num" :class="{ pos: t.pnlUsd > 0, neg: t.pnlUsd < 0 }">
                    {{ fmtUsd(t.pnlUsd) }} <small>{{ fmtPct(t.pnlPct) }}</small>
                </span>
            </div>
            <div class="metric">
                <span class="label">Unclaimed (fees + rewards)</span>
                <span class="value num">{{ fmtUsd(t.unclaimedPlusRewardsUsd) }}</span>
                <span class="note num">{{ fmtUsd(t.unclaimedUsd) }} fees · {{ fmtUsd(t.rewardsUsd) }} rewards · {{
                    fmtUsd(t.claimedUsd) }} claimed</span>
            </div>
            <div class="metric">
                <span class="label">In range</span>
                <span class="value num">{{ fmtPct(t.pctInRange) }}</span>
                <span class="note num">{{ fmtUsd(t.inRangeUsd) }} in · {{ fmtUsd(t.outRangeUsd) }} out</span>
            </div>
        </div><!-- /tier1 -->
        <!-- Tier 2: by dex (chain noted) -->
        <div class="tier3-wrap">
            <button class="tier3-toggle" @click="dexTierOpen = !dexTierOpen">
                <span>{{ dexTierOpen ? '▾' : '▸' }}</span>
                By dex ({{ positions.totalsByDex.length }})
            </button>

            <div v-if="dexTierOpen" class="tier2">
                <div v-if="positions.dlmmPositions.length" class="lp-split num">
                    <span class="label">LP value</span>
                    {{ fmtUsd(positions.lpSplit.total) }}
                    <span class="sub">
                        CL {{ fmtUsd(positions.lpSplit.clUsd) }} ({{ positions.lpSplit.clPct?.toFixed(0) }}%) ·
                        DLMM {{ fmtUsd(positions.lpSplit.dlmmUsd) }} ({{ positions.lpSplit.dlmmPct?.toFixed(0)
                        }}%)
                    </span>
                </div>
                <div v-for="g in positions.totalsByDex" :key="g.dex + g.chain" class="dex-group">
                    <div class="dex-head">
                        <strong>{{ dexLabel(g.dex) }}</strong>
                        <span class="dex-chain">{{ chainLabel(g.chain) }}</span>
                        <span class="dex-count num">{{ g.positionCount }} positions</span>
                    </div>
                    <div class="dex-metrics num">
                        <div>
                            <span class="label">Value</span> {{ fmtUsd(g.currentValueUsd) }}
                            <span class="sub">{{ fmtPct(g.allocationPct) }} of portfolio</span>
                        </div>

                        <div><span class="label">Principal</span> {{ fmtUsd(g.principalUsd) }}</div>
                        <div>
                            <span class="label">P&amp;L</span>
                            <span :class="{ pos: g.pnlUsd > 0, neg: g.pnlUsd < 0 }">{{ fmtUsd(g.pnlUsd) }} {{
                                fmtPct(g.pnlPct) }}</span>
                        </div>
                        <div>
                            <span class="label">Total return</span>
                            <span :class="{ pos: (g.totalReturnPct ?? 0) > 0, neg: (g.totalReturnPct ?? 0) < 0 }">{{
                                fmtPct(g.totalReturnPct) }}</span>
                        </div>
                        <div>
                            <span class="label">Fees</span>
                            <span class="label">Unclaimed (fees + rewards)</span> {{
                                fmtUsd(g.unclaimedPlusRewardsUsd)
                            }}
                            <span class="sub">
                                {{g.unclaimedByAsset.map((a) => `${a.amount.toLocaleString('en-US', {
                                    maximumFractionDigits: a.amount >= 100 ? 2 : 4
                                })} ${a.symbol}`).join(' · ')}}
                            </span>
                            <span class="sub">{{ fmtUsd(g.claimedUsd) }}
                                claimed</span>
                        </div>
                        <div>
                            <span class="label">In range</span> {{ fmtPct(g.pctInRange) }}
                            <span class="sub">{{ fmtUsd(g.inRangeUsd) }} in · {{ fmtUsd(g.outRangeUsd) }} out</span>
                        </div>
                    </div>
                </div><!---->
            </div><!-- /tier2 -->
        </div><!-- /tier2-wrap -->
        <!-- Tier 3: by pair (strategy lab) — the PRIMARY portfolio lens, always open
             (no toggle). The pair strategy cards carry their own headline + collapse. -->
        <div class="tier3">
            <template v-if="positions.strategiesByPair.length">
                <div class="tier3-head">By pair ({{ positions.strategiesByPair.length }})</div>
                <div class="pair-list">
                    <PairStrategyCard v-for="st in positions.strategiesByPair" :key="st.pairKey" :strategy="st" />
                </div>
            </template>

            <div v-else class="tier3-placeholder subtle">
                <span class="t3p-label">By pair</span>
                <span class="t3p-hint">
                    When you hold two or more positions in the same pair, they group here as a
                    strategy — blended yield, per-position breakout, and (once you run the same
                    pair at different fee tiers or on different dexes) a side-by-side variant
                    comparison.
                </span>
            </div>
        </div>
        <!-- Portfolio lineage roll-up — total carried loss across all rebalances and
             how much has been recovered. The holistic accountability read. -->
        <div v-if="lineageRollup" class="lineage-rollup" :class="{ done: lineageRollup.allRecovered }">
            <div class="lr-head">
                <span class="lr-title">Lineage recovery</span>
                <span class="subtle">{{ lineageRollup.count }} active {{ lineageRollup.count === 1 ? 'lineage' :
                    'lineages' }}
                    carrying a loss</span>
            </div>
            <div class="lr-figs num">
                <span><strong>{{ fmtUsd(lineageRollup.recovered) }}</strong> recovered of {{
                    fmtUsd(lineageRollup.carried)
                    }}</span>
                <span v-if="!lineageRollup.allRecovered" class="subtle">· {{ fmtUsd(lineageRollup.outstanding) }} still
                    outstanding</span>
                <span v-else class="lr-done-tag">✓ all lineages whole</span>
            </div>
            <div class="lr-bar" role="img" :aria-label="`portfolio lineage recovery`">
                <div class="lr-fill" :style="{ width: lineageRollup.pct + '%' }"></div>
            </div>
        </div>

        <!-- Ledger export: ledger.json (committed) is the book of record for BOTH
             lineage + claims; this downloads it to commit. Dated stamp confirms
             capture + flags drift in either section. -->
        <div v-if="hasAnyLedger" class="lineage-export" :class="{ unsaved: hasUnexported }">
            <div class="le-text">
                <span class="le-title">Ledger (lineage + claims)</span>
                <span class="le-stamp" :class="{ warn: hasUnexported }">{{ exportStamp }}</span>
            </div>
            <button type="button" class="le-btn" @click="exportLedger">Export ledger.json</button>
        </div>

        <!-- Pending rebalances — committed before the new position was minted;
             link the freshly-minted target here to attach its lineage. -->
        <div v-if="pendingEvents.length > 0" class="pending-rb">
            <button class="pending-toggle" @click="pendingOpen = !pendingOpen">
                <span>{{ pendingOpen ? '▾' : '▸' }}</span>
                Pending rebalances ({{ pendingEvents.length }})
                <span class="pending-hint">— link the new position to attach its lineage</span>
            </button>
            <div v-if="pendingOpen" class="pending-list">
                <div v-for="e in pendingEvents" :key="e.id" class="pending-item">
                    <div class="pending-row1 num">
                        <strong>{{ e.toPoolLabel || e.toLabel }}</strong>
                        <span class="subtle">· {{ fmtEventDate(e.ts) }} · {{ fmtUsd(e.deployedUsd) }} deployed</span>
                        <span class="subtle">· carried {{ e.carriedReturnUsd >= 0 ? '+' : '−' }}{{
                            fmtUsd(Math.abs(e.carriedReturnUsd)) }}</span>
                    </div>
                    <div v-if="e.note" class="pending-note subtle">{{ e.note }}</div>
                    <div class="pending-assign">
                        <template v-if="candidatesFor(e).length > 0">
                            <select v-model="assignChoice[e.id]" class="pending-select">
                                <option value="">{{ assignPlaceholder(e) }}</option>
                                <option v-for="p in candidatesFor(e)" :key="`${p.chain}:${p.id}`"
                                    :value="`${p.chain}:${p.id}`">
                                    {{ candidateLabel(p) }}
                                </option>
                            </select>
                            <button class="pending-link" :disabled="!assignChoice[e.id]"
                                @click="assignPending(e.id)">Link</button>
                        </template>
                        <span v-else class="subtle pending-empty">{{ pendingEmptyMsg(e) }}</span>
                        <button class="pending-del" title="Discard this pending rebalance"
                            @click="rebalance.deleteEvent(e.id)">×</button>
                    </div>
                </div>
            </div>
        </div>

        <!-- Orphaned claims (cleanup) — only shows if any exist -->
        <div v-if="orphanCount > 0" class="orphans">
            <button class="orphan-toggle" @click="orphansOpen = !orphansOpen">
                <span>{{ orphansOpen ? '▾' : '▸' }}</span>
                Orphaned claims ({{ orphanCount }})
                <span class="orphan-hint">— from exited positions; clean up when ready</span>
            </button>

            <div v-if="orphansOpen" class="orphan-list">
                <div v-for="m in orphansByMonth" :key="m.monthLabel" class="orphan-month">
                    <div class="orphan-month-head num">
                        <strong>{{ m.monthLabel }}</strong>
                        <span class="subtle">{{ fmtUsd(m.total) }} claimed</span>
                    </div>
                    <ul class="num">
                        <li v-for="e in m.items" :key="e.key + e.ts">
                            <span class="subtle">{{ fmtClaimDate(e.ts) }}</span>
                            <span class="orphan-label">{{ e.label }}</span>
                            <span class="orphan-amt">{{ fmtUsd(e.usd) }}</span>
                            <button class="orphan-del" @click="removeOrphan(e.key, e.ts)"
                                title="Remove this claim">×</button>
                        </li>
                    </ul>
                </div>
            </div>
        </div>
    </section>
</template>


<style scoped>
/*.lp-split {
  flex: 0 0 100%;        /* take the whole row */
/*  width: 100%;
  margin: 4px 0 12px;
}*/

.lp-split {
    flex-basis: 100%;
    width: 100%;
    margin: 0;
    /* was 4px 0 12px — close the gap to the card */
    padding: 0 0 0 20px;
    /* match the card's inner left padding */
    font-size: 13px;
}

.lp-split .label {
    font-size: 11px;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: var(--muted);
    margin-right: 6px;
}

.lp-split .sub {
    display: block;
    font-size: 11.5px;
    color: var(--muted);
    margin-top: 2px;
}

.summary-panel {
    padding: 18px 20px;
    margin-bottom: 16px;
}

.defi-band {
    display: flex;
    gap: 36px;
    flex-wrap: wrap;
    padding-bottom: 16px;
    margin-bottom: 16px;
    border-bottom: 1px solid var(--line);
}

.db-metric {
    display: flex;
    flex-direction: column;
    gap: 2px;
}

.db-label {
    font-size: 11px;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: var(--muted);
}

.db-value {
    font-size: 19px;
}

.db-value.pos {
    color: var(--green);
}

.db-value.warn {
    color: var(--amber);
}

.db-value.neg {
    color: var(--red);
}

.db-sub {
    font-size: 11px;
    color: var(--muted);
}

.db-sub.hint {
    color: var(--gold);
}

.tier1 {
    display: flex;
    gap: 32px;
    flex-wrap: wrap;
    align-items: flex-start;
}

.tier2 {
    display: flex;
    gap: 14px;
    flex-wrap: wrap;
    margin-top: 18px;
    padding-top: 16px;
    border-top: 1px solid var(--line);
}

.tier3 {
    margin-top: 18px;
    padding-top: 16px;
    border-top: 1px solid var(--line);
}

.tier3-toggle {
    border: none;
    background: none;
    color: var(--text);
    cursor: pointer;
    font-size: 13px;
    padding: 2px 0;
    display: inline-flex;
    align-items: center;
    gap: 8px;
}

/* always-open pair section label (replaces the old collapsible toggle) */
.tier3-head {
    font-size: 11px;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: var(--muted);
    padding: 2px 0;
}

.tier3-toggle span {
    color: var(--muted);
}

.pair-list {
    display: flex;
    flex-direction: column;
    gap: 12px;
    margin-top: 12px;
}

.pool-list {
    display: flex;
    flex-direction: column;
    gap: 10px;
    margin-top: 12px;
}

.pool-row {
    background: var(--panel-2);
    border: 1px solid var(--line);
    border-radius: var(--radius);
    padding: 12px 14px;
}

.pool-head {
    display: flex;
    align-items: baseline;
    gap: 8px;
}

.pool-head strong {
    font-size: 14px;
}

.pool-dex {
    font-size: 11px;
    color: var(--gold);
}

.pool-count {
    font-size: 11px;
    color: var(--muted);
    margin-left: auto;
}

.pool-addr {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 6px 0 10px;
}

.addr-copy {
    border: 1px solid var(--line);
    background: var(--panel);
    color: var(--muted);
    border-radius: 6px;
    padding: 2px 8px;
    cursor: pointer;
    font-size: 11.5px;
    display: inline-flex;
    align-items: center;
    gap: 8px;
}

.addr-copy:hover {
    border-color: var(--gold);
    color: var(--text);
}

.copy-hint {
    font-size: 10px;
    color: var(--gold);
}

.addr-link {
    color: var(--muted);
    text-decoration: none;
    font-size: 13px;
}

.addr-link:hover {
    color: var(--gold);
}

.pool-metrics {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(120px, 1fr));
    gap: 8px 16px;
    font-size: 13px;
}

.pool-metrics .label {
    display: block;
    font-size: 10.5px;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--muted);
}

.pool-metrics .sub {
    display: block;
    font-size: 10.5px;
    color: var(--muted);
}

.pool-metrics .pos {
    color: var(--green);
}

.pool-metrics .neg {
    color: var(--red);
}

.dex-group {
    flex: 1;
    min-width: 260px;
    background: var(--panel-2);
    border: 1px solid var(--line);
    border-radius: var(--radius);
    padding: 12px 14px;
}

.dex-head {
    display: flex;
    align-items: baseline;
    gap: 8px;
    margin-bottom: 10px;
}

.dex-head strong {
    font-size: 14px;
}

.dex-chain {
    font-size: 11px;
    color: var(--gold);
}

.dex-count {
    font-size: 11px;
    color: var(--muted);
    margin-left: auto;
}

.dex-metrics {
    display: grid;
    grid-template-columns: repeat(2, 1fr);
    gap: 8px 16px;
    font-size: 13px;
}

.dex-metrics .label {
    display: block;
    font-size: 10.5px;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--muted);
}

.dex-metrics .sub {
    display: block;
    font-size: 10.5px;
    color: var(--muted);
    margin-top: 1px;
}

.dex-metrics .pos {
    color: var(--green);
}

.dex-metrics .neg {
    color: var(--red);
}

.metric {
    display: flex;
    flex-direction: column;
    gap: 3px;
}

.metric .label {
    font-size: 11px;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: var(--muted);
}

.metric .value {
    font-size: 17px;
}

.metric.big .value {
    font-size: 22px;
}

.metric .value small {
    font-size: 12px;
    color: var(--muted);
    margin-left: 4px;
}

.metric .note {
    font-size: 11.5px;
    color: var(--muted);
}

.metric .value.pos {
    color: var(--green);
}

.metric .value.neg {
    color: var(--red);
}

/* portfolio lineage roll-up */
.lineage-rollup {
    margin-top: 18px;
    padding: 10px 12px;
    border-radius: 8px;
    border: 1px solid color-mix(in srgb, var(--amber, var(--gold)) 30%, var(--line));
    background: color-mix(in srgb, var(--amber, var(--gold)) 5%, transparent);
}

.lineage-rollup.done {
    border-color: color-mix(in srgb, var(--green) 35%, var(--line));
    background: color-mix(in srgb, var(--green) 6%, transparent);
}

.lr-head {
    display: flex;
    align-items: baseline;
    gap: 8px;
    flex-wrap: wrap;
    margin-bottom: 6px;
}

.lr-title {
    font-size: 11px;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--muted);
    font-weight: 600;
}

.lr-figs {
    font-size: 12.5px;
    display: flex;
    gap: 8px;
    flex-wrap: wrap;
    align-items: baseline;
    margin-bottom: 6px;
}

.lr-done-tag {
    color: var(--green);
    font-weight: 600;
}

.lr-bar {
    height: 6px;
    border-radius: 3px;
    background: color-mix(in srgb, var(--muted) 20%, transparent);
    overflow: hidden;
}

.lr-fill {
    height: 100%;
    background: var(--amber, var(--gold));
    border-radius: 3px;
    transition: width 0.3s ease;
}

.lineage-rollup.done .lr-fill {
    background: var(--green);
}

.lineage-export {
    margin-top: 10px;
    padding: 8px 12px;
    border-radius: 8px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
    border: 1px solid var(--line);
    background: var(--panel-2);
}

.lineage-export.unsaved {
    border-color: color-mix(in srgb, var(--amber, var(--gold)) 45%, var(--line));
}

.le-text {
    display: flex;
    align-items: baseline;
    gap: 10px;
    flex-wrap: wrap;
}

.le-title {
    font-size: 11px;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--muted);
    font-weight: 600;
}

.le-stamp {
    font-size: 12px;
    color: var(--green);
}

.le-stamp.warn {
    color: var(--amber, var(--gold));
    font-weight: 600;
}

.le-btn {
    border: 1px solid var(--line);
    background: var(--panel);
    color: var(--text);
    border-radius: 6px;
    padding: 5px 12px;
    font-size: 12.5px;
    cursor: pointer;
}

.le-btn:hover {
    border-color: var(--gold);
}

/* pending rebalance assignment */
.pending-rb {
    margin-top: 18px;
    padding-top: 16px;
    border-top: 1px solid var(--line);
}

.pending-toggle {
    border: none;
    background: none;
    color: var(--text);
    cursor: pointer;
    font-size: 13px;
    display: inline-flex;
    align-items: center;
    gap: 8px;
    padding: 2px 0;
}

.pending-toggle span:first-child {
    color: var(--muted);
}

.pending-hint {
    color: var(--gold);
    font-size: 11.5px;
    font-weight: normal;
}

.pending-list {
    margin-top: 12px;
    display: flex;
    flex-direction: column;
    gap: 12px;
}

.pending-item {
    padding: 10px 12px;
    border-radius: 8px;
    border: 1px solid color-mix(in srgb, var(--gold) 30%, var(--line));
    background: color-mix(in srgb, var(--gold) 4%, transparent);
}

.pending-row1 {
    font-size: 13px;
    display: flex;
    gap: 6px;
    align-items: baseline;
    flex-wrap: wrap;
}

.pending-row1 strong {
    color: var(--gold);
}

.pending-note {
    font-size: 11.5px;
    margin-top: 3px;
}

.pending-assign {
    display: flex;
    gap: 8px;
    align-items: center;
    margin-top: 8px;
    flex-wrap: wrap;
}

.pending-select {
    flex: 1 1 auto;
    min-width: 200px;
    padding: 5px 8px;
    font-size: 12.5px;
    background: var(--panel);
    border: 1px solid var(--line);
    border-radius: 5px;
    color: var(--text);
}

.pending-link {
    border: 1px solid var(--gold);
    background: color-mix(in srgb, var(--gold) 12%, var(--panel));
    color: var(--text);
    border-radius: 6px;
    padding: 5px 14px;
    font-size: 12.5px;
    cursor: pointer;
}

.pending-link:disabled {
    opacity: 0.5;
    cursor: not-allowed;
}

.pending-empty {
    flex: 1 1 auto;
    font-size: 11.5px;
    font-style: italic;
}

.pending-del {
    border: none;
    background: none;
    color: var(--muted);
    cursor: pointer;
    font-size: 16px;
    line-height: 1;
    padding: 0 6px;
    border-radius: 4px;
}

.pending-del:hover {
    color: var(--red);
}

.orphans {
    margin-top: 18px;
    padding-top: 16px;
    border-top: 1px solid var(--line);
}

.orphan-toggle {
    border: none;
    background: none;
    color: var(--text);
    cursor: pointer;
    font-size: 13px;
    display: inline-flex;
    align-items: center;
    gap: 8px;
    padding: 2px 0;
}

.orphan-toggle span {
    color: var(--muted);
}

.orphan-hint {
    color: var(--muted);
    font-size: 11.5px;
    font-weight: normal;
}

.orphan-list {
    margin-top: 12px;
    display: flex;
    flex-direction: column;
    gap: 14px;
}

.orphan-month-head {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    margin-bottom: 6px;
}

.orphan-month-head strong {
    font-size: 13px;
}

.orphan-list ul {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 4px;
}

.orphan-list li {
    display: flex;
    align-items: center;
    gap: 12px;
    font-size: 12.5px;
}

.orphan-label {
    color: var(--muted);
}

.orphan-amt {
    margin-left: auto;
}

.orphan-del {
    border: none;
    background: none;
    color: var(--muted);
    cursor: pointer;
    font-size: 15px;
    line-height: 1;
    padding: 0 4px;
    border-radius: 4px;
}

.orphan-del:hover {
    color: var(--red);
}
</style>