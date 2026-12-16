import { defineStore } from 'pinia'
import type { ChainKey } from '../config/contracts'
import { useClaimsStore } from './claimsStore'
import { useCorrelationStore } from './correlationStore'
import { readEnv } from '../config/env'

/**
 * positionHistoryStore — per-position memory across refreshes (localStorage), so
 * signals with a TIME dimension can work. A single snapshot can't tell you "how
 * long out of range", "how much was working on average", or "what's the run
 * rate" — those need observations stamped over time. This is that memory.
 *
 * Tracks, per position:
 *  - the in-range CLOCK (lastInRangeTs) — resets whenever seen in range.
 *  - a rolling SNAPSHOT LOG, one per calendar day (latest value wins), capped to
 *    30 days. Each snapshot carries value, in-range flag (sticky OR — see below),
 *    and unclaimed-fee value (for run-rate deltas).
 *
 * Sticky-OR in-range: a calendar day is flagged inRange=true if the position was
 * in range on ANY check-in that day, even if the last refresh showed out-of-
 * range. (Prevents a late out-of-range refresh from erasing earlier activity.)
 *
 * HEAT v2 gates (see tier3 spec):
 *  - UNLOCK = "working capital": ≥2 in-range days within a TRAILING 7-day window.
 *    This is a rolling LIVENESS test, not a lifetime badge — a position that hasn't
 *    been in range twice in the last week isn't working capital right now, regardless
 *    of older history. The flag is only ever flipped true (never auto-cleared here),
 *    but it's recomputed from the trailing window wherever records are (re)built, so
 *    treat it as the rolling definition above, NOT a permanent one-time unlock.
 *  - ALIVE (rolling): ≥1 in-range day in the last 7 days. Else DEAD. Absence of
 *    an in-range snapshot for 7 days — out of range OR simply not refreshed —
 *    presumes dead ("accuracy by participation").
 *
 * IMPORTANT — observation-limited: only knows what it saw. Manual refresh means
 * every time-based stat is SAMPLED; all derived stats report their basis
 * (check-in count / days covered) so sparse usage visibly skews rather than
 * silently misleads. Memory starts accumulating when a feature ships; run-rates
 * fill in over the following days/weeks.
 */

/** Where a snapshot's value reading came from. 'pi' = the objective 00:00 UTC
 *  daily fetch (what HISTORY CHARTS plot); 'manual' = a live in-app refresh (an
 *  ad-hoc time of day). Liveness/heat use BOTH; charts prefer 'pi'. */
export type SnapshotSource = 'pi' | 'manual'

export interface Snapshot {
    ts: number                    // unix seconds of the (last) refresh that day
    valueUsd: number              // position current value at that refresh
    inRange: boolean              // in range at ANY check-in that day (sticky OR)
    unclaimedFeesUsd: number      // unclaimed fee value (for fee run-rate deltas)
    unclaimedEmissionsUsd: number // unclaimed emissions/rewards value (for emissions run-rate)
    // v6: which reading this is. 'pi' = objective 00:00 UTC daily snapshot; 'manual'
    // = live in-app refresh. Charts prefer pi (manual fills gaps); liveness uses all.
    // Optional for back-compat; undefined is treated as 'manual' (pre-Pi rows).
    source?: SnapshotSource

    // ── v5 RICH FIELDS (optional) ──────────────────────────────────────────
    // Added so history can REPLAY phase-2 math (IL, P&L, drift, concentration)
    // offline — the same pure fns (rebalanceMath) run on a live position OR a
    // replayed row. All optional: v4 rows and any source that can't fill them
    // (e.g. a lean live refresh) simply leave them undefined, and every pre-v5
    // getter ignores them. The Pi fetcher fills the same fields → identical rows.
    //
    // Per-token current state (value split drives IL/P&L; amounts for exact replay)
    currentValue0Usd?: number | null
    currentValue1Usd?: number | null
    // current token QUANTITIES (human units) — for composition shown as token qty,
    // not just USD. Optional: pre-this-version rows + lean refreshes omit them.
    currentAmount0?: number | null
    currentAmount1?: number | null
    // Pool price context at the snapshot (token1 per token0, human) + tick
    pairPrice?: number | null
    currentTick?: number | null
    // the position's range edges (constant across its life) — so the light/
    // restore view can draw a true price bar (lower | current | upper). Optional:
    // pre-this-version rows and lean refreshes omit them.
    tickLower?: number | null
    tickUpper?: number | null
    // The NEW-position fee-yield APR as a fraction, when a metrics source has it
    // (Pi fetcher / enrichment). Live refresh leaves it null → projection absent.
    feeYieldAprFrac?: number | null

    // ── ENTRY ANCHOR (Option 2 — stored once, repeated per row for self-contained
    // replay). These are entry-time facts, constant across a position's life, but
    // carried on each row so a row is replayable in isolation (and so a Pi fetcher
    // that only sees current state can still emit them from the live position).
    // entryPairPrice (token1/token0) = (entryValue0Usd/deposited0)/(entryValue1Usd/deposited1).
    entryValue0Usd?: number | null
    entryValue1Usd?: number | null
    depositedToken0?: number | null
    depositedToken1?: number | null
    // principal (entry capital, USD) and principalUsd for total-P&L replay
    principalUsd?: number | null
}

export interface PositionRecord {
    firstSeenTs: number
    lastSeenTs: number
    lastInRangeTs: number
    everInRange: boolean      // has it EVER been observed in range (for the since-in-range column)
    unlocked: boolean         // has it ever hit ≥2 in-range days in a 7d window
    snapshots: Snapshot[]     // one per calendar day, capped to retention
}

const STORAGE_KEY = 'lp:posHistory:v6' // v6: UTC day-bucketing + source tag (pi/manual)
const LEGACY_KEYS = ['lp:posHistory:v5', 'lp:posHistory:v4'] // migrate forward (data preserved)
// Retention: localStorage keeps a rolling window; a server/file store (Pi) can
// lift this. Exposed as a mutable module value so a future long-history mode can
// raise it without touching the write path.
const DEFAULT_RETENTION_DAYS = 30
let retentionDays = DEFAULT_RETENTION_DAYS
const retentionSecs = () => retentionDays * 86400
const UNLOCK_WINDOW_DAYS = 7
const UNLOCK_MIN_INRANGE_DAYS = 2
const ALIVE_WINDOW_DAYS = 7

type HistoryMap = Record<string, PositionRecord>

// One observation for observeBatch. The REQUIRED fields are the v4 contract
// (unchanged, so existing callers keep working); the OPTIONAL fields are the v5
// rich additions. Any source — the live refresh now, the Pi fetcher later —
// produces this same shape; whatever it can't fill it simply omits.
export interface ObserveItem {
    chain: ChainKey | string
    id: string
    inRange: boolean
    createdAtTs: number
    valueUsd: number
    unclaimedFeesUsd: number
    unclaimedEmissionsUsd: number
    // readable pair name + dex, carried so the light/on-load history view can label
    // positions without live pool metadata. Optional — older snapshots lack them.
    pairLabel?: string
    dex?: string
    // token CONTRACT ADDRESSES — so the standalone history view can compute correlation
    // (which fetches price series BY ADDRESS) with full parity to the live app. pairLabel
    // only carries symbols, which correlation can't use. Optional — older snapshots lack
    // them (correlation stays unavailable for those days, resolves once a snapshot with
    // addresses lands; correlation only needs the CURRENT addresses to fetch history).
    token0Address?: string
    token1Address?: string
    // ── v5 rich (all optional) ──
    currentValue0Usd?: number | null
    currentValue1Usd?: number | null
    currentAmount0?: number | null
    currentAmount1?: number | null
    pairPrice?: number | null
    currentTick?: number | null
    tickLower?: number | null
    tickUpper?: number | null
    feeYieldAprFrac?: number | null
    entryValue0Usd?: number | null
    entryValue1Usd?: number | null
    depositedToken0?: number | null
    depositedToken1?: number | null
    principalUsd?: number | null
    // v6: 'pi' (objective 00:00 UTC fetch) or 'manual' (live refresh). Defaults to
    // 'manual' when a caller omits it (the in-app refresh), so only the Pi path
    // need set it. Charts prefer pi readings; liveness uses all.
    source?: SnapshotSource
}

// Build a Snapshot row from an observation. Single source of truth for both the
// new-record and update paths, so they never drift apart as fields are added.
// Rich fields are copied through verbatim (undefined when the source omits them).
function buildSnapshot(now: number, it: ObserveItem, inRange: boolean): Snapshot {
    return {
        ts: now,
        valueUsd: it.valueUsd,
        inRange,
        unclaimedFeesUsd: it.unclaimedFeesUsd,
        unclaimedEmissionsUsd: it.unclaimedEmissionsUsd,
        source: it.source ?? 'manual', // omitted ⇒ a live in-app refresh
        currentValue0Usd: it.currentValue0Usd,
        currentValue1Usd: it.currentValue1Usd,
        currentAmount0: it.currentAmount0,
        currentAmount1: it.currentAmount1,
        pairPrice: it.pairPrice,
        currentTick: it.currentTick,
        tickLower: it.tickLower,
        tickUpper: it.tickUpper,
        feeYieldAprFrac: it.feeYieldAprFrac,
        entryValue0Usd: it.entryValue0Usd,
        entryValue1Usd: it.entryValue1Usd,
        depositedToken0: it.depositedToken0,
        depositedToken1: it.depositedToken1,
        principalUsd: it.principalUsd,
    }
}

/**
 * v6 migration: re-bucket a record's snapshots to UTC days and tag untagged rows.
 * Earlier versions bucketed by LOCAL day; near a date boundary two local-day rows
 * could now fall in the same UTC day (keep the latest ts, sticky-OR inRange) or a
 * row could shift to the adjacent UTC day. Pre-v6 rows are tagged 'manual' (they
 * predate the Pi). Idempotent: already-UTC data passes through unchanged.
 */
function migrateRecordToUtc(rec: PositionRecord): PositionRecord {
    const byUtcDay = new Map<string, Snapshot>()
    for (const s of rec.snapshots ?? []) {
        const dk = dayKey(s.ts) // now UTC
        const tagged: Snapshot = { ...s, source: s.source ?? 'manual' }
        const prior = byUtcDay.get(dk)
        if (!prior) { byUtcDay.set(dk, tagged); continue }
        // merge collisions: keep the latest reading, OR the in-range flag, prefer a pi source
        byUtcDay.set(dk, {
            ...(tagged.ts >= prior.ts ? tagged : prior),
            inRange: prior.inRange || tagged.inRange,
            source: prior.source === 'pi' || tagged.source === 'pi' ? 'pi' : 'manual',
        })
    }
    return { ...rec, snapshots: [...byUtcDay.values()].sort((a, b) => a.ts - b.ts) }
}

function loadPersisted(): HistoryMap {
    // v6 first; else migrate the newest legacy key (v5/v4) forward, re-bucketing to
    // UTC and tagging rows. Non-destructive: the legacy key is left in place until
    // the first v6 persist() overwrites state.
    try {
        const cur = localStorage.getItem(STORAGE_KEY)
        if (cur) return JSON.parse(cur) as HistoryMap
        for (const k of LEGACY_KEYS) {
            const legacy = localStorage.getItem(k)
            if (legacy) {
                const old = JSON.parse(legacy) as HistoryMap
                const migrated: HistoryMap = {}
                for (const [key, rec] of Object.entries(old)) migrated[key] = migrateRecordToUtc(rec)
                return migrated
            }
        }
        return {}
    } catch {
        return {}
    }
}

const keyOf = (chain: ChainKey | string, id: string) => `${chain}:${id}`
// "Same day" is UTC everywhere — matching the Pi fetcher (cron 00:00 UTC, files
// named by toISOString). The on-chain data is UTC-native and a daily financial
// snapshot must anchor to one objective clock, not the viewer's local timezone
// (which would bucket the Pi's 00:00 UTC reading under the viewer's "yesterday").
const dayKey = (ts: number) => new Date(ts * 1000).toISOString().slice(0, 10) // YYYY-MM-DD (UTC)
// unix-seconds timestamp for 00:00 UTC of the day a ts falls in (for chart x-axis)
const dayStartUtc = (ts: number) => Math.floor(Date.parse(`${dayKey(ts)}T00:00:00Z`) / 1000)

/** distinct in-range CALENDAR DAYS within the trailing window */
function inRangeDaysInWindow(snaps: Snapshot[], windowDays: number, now: number): number {
    const start = now - windowDays * 86400
    const days = new Set<string>()
    for (const s of snaps) if (s.ts >= start && s.inRange) days.add(dayKey(s.ts))
    return days.size
}

/** time-weighted in-range value over a window (for the pair memory band) */
function windowInRangeValue(snaps: Snapshot[], windowDays: number, now: number) {
    const start = now - windowDays * 86400
    const inWin = snaps.filter((s) => s.ts >= start).sort((a, b) => a.ts - b.ts)
    if (inWin.length === 0) return { avgInRangeValue: null as number | null, inRangeDays: 0, totalDays: 0, checkIns: 0 }
    let wVal = 0, inRangeSecs = 0, spanTotal = 0
    for (let i = 0; i < inWin.length; i++) {
        const s = inWin[i]
        const next = i + 1 < inWin.length ? inWin[i + 1].ts : now
        const span = Math.max(0, next - s.ts)
        spanTotal += span
        if (s.inRange) { wVal += s.valueUsd * span; inRangeSecs += span }
    }
    return {
        avgInRangeValue: inRangeSecs > 0 ? wVal / inRangeSecs : 0,
        inRangeDays: inRangeSecs / 86400,
        totalDays: spanTotal / 86400,
        checkIns: inWin.length,
    }
}

export const usePositionHistoryStore = defineStore('positionHistory', {
    state: () => ({
        records: loadPersisted() as HistoryMap,
    }),
    getters: {
        recordFor: (s) => (chain: ChainKey | string, id: string): PositionRecord | null =>
            s.records[keyOf(chain, id)] ?? null,

        /**
         * CHART SERIES for one position: one objective point per UTC day, Pi reading
         * PREFERRED, a manual refresh FILLING a day the Pi missed (Rob's Option 2).
         * This is what the sparkline + the expand modal plot — a regular daily line,
         * not the lumpy every-refresh set. (Liveness/heat still read raw snapshots.)
         * Each point carries the full snapshot so the modal can show drift/IL/etc.
         * Returned oldest→newest.
         */
        chartSeriesFor: (s) => (chain: ChainKey | string, id: string): Snapshot[] => {
            const rec = s.records[keyOf(chain, id)]
            if (!rec?.snapshots?.length) return []
            // one entry per UTC day: a 'pi' row wins; else the latest reading that day
            const byDay = new Map<string, Snapshot>()
            for (const snap of rec.snapshots) {
                const dk = dayKey(snap.ts)
                const prior = byDay.get(dk)
                if (!prior) { byDay.set(dk, snap); continue }
                const priorPi = prior.source === 'pi'
                const snapPi = snap.source === 'pi'
                if (snapPi && !priorPi) byDay.set(dk, snap)            // pi beats manual
                else if (snapPi === priorPi && snap.ts > prior.ts) byDay.set(dk, snap) // same source → latest
                // else keep prior (prior is pi, snap is manual → keep pi)
            }
            return [...byDay.values()].sort((a, b) => a.ts - b.ts)
        },

        /**
         * PAIR DAILY SERIES: one row per UTC day, SUMMED across the pair's positions.
         * The pair analogue of chartSeriesFor — each position contributes one Pi-
         * preferred snapshot per day (manual fills a day the Pi missed), then value,
         * unclaimed fees and unclaimed emissions are summed across the positions that
         * have a reading that day. inRange is sticky-OR per position (any position in
         * range that day counts), inRangeCount = how many were in range.
         *
         * Note on sparsity: positions mint at different times, so early days may sum
         * fewer positions than later days — valueSum reflects "the positions that
         * existed and were observed that day," which is the honest pair value trail.
         * Returned oldest→newest. Feeds the pair summary sparkline + the pair modal;
         * the claims ledger (making income cumulative) is folded at the view layer,
         * same as the single-position modal.
         */
        pairDailyFor: (s) => (
            keys: { chain: ChainKey | string; id: string }[],
        ): {
            ts: number; dayTs: number
            valueUsd: number; unclaimedFeesUsd: number; unclaimedEmissionsUsd: number
            inRange: boolean; inRangeCount: number; positions: number
        }[] => {
            // per-day aggregate across all the pair's positions
            const byDay = new Map<string, {
                ts: number; dayTs: number
                valueUsd: number; unclaimedFeesUsd: number; unclaimedEmissionsUsd: number
                inRange: boolean; inRangeCount: number; positions: number
            }>()
            for (const k of keys) {
                const rec = s.records[keyOf(k.chain, k.id)]
                if (!rec?.snapshots?.length) continue
                // one Pi-preferred snapshot per UTC day for THIS position (mirrors
                // chartSeriesFor's dedup so the pair and single views agree).
                const dayPick = new Map<string, Snapshot>()
                for (const snap of rec.snapshots) {
                    const dk = dayKey(snap.ts)
                    const prior = dayPick.get(dk)
                    if (!prior) { dayPick.set(dk, snap); continue }
                    const priorPi = prior.source === 'pi', snapPi = snap.source === 'pi'
                    if (snapPi && !priorPi) dayPick.set(dk, snap)
                    else if (snapPi === priorPi && snap.ts > prior.ts) dayPick.set(dk, snap)
                }
                // fold this position's daily picks into the cross-position aggregate
                for (const [dk, snap] of dayPick) {
                    const agg = byDay.get(dk) ?? {
                        ts: dayStartUtc(snap.ts), dayTs: dayStartUtc(snap.ts),
                        valueUsd: 0, unclaimedFeesUsd: 0, unclaimedEmissionsUsd: 0,
                        inRange: false, inRangeCount: 0, positions: 0,
                    }
                    agg.valueUsd += snap.valueUsd
                    agg.unclaimedFeesUsd += snap.unclaimedFeesUsd
                    agg.unclaimedEmissionsUsd += snap.unclaimedEmissionsUsd ?? 0
                    if (snap.inRange) { agg.inRange = true; agg.inRangeCount += 1 }
                    agg.positions += 1
                    byDay.set(dk, agg)
                }
            }
            return [...byDay.values()].sort((a, b) => a.dayTs - b.dayTs)
        },

        /** All records with their composite key, for the history view's picker. */
        allRecords: (s): { key: string; chain: string; id: string; record: PositionRecord }[] =>
            Object.entries(s.records).map(([key, record]) => {
                const i = key.indexOf(':')
                return { key, chain: key.slice(0, i), id: key.slice(i + 1), record }
            }),

        /**
         * Portfolio totals per calendar day across ALL tracked positions, for the
         * history headline chart. For each day a position has a snapshot, take that
         * day's value + unclaimed-fee value; sum across positions sharing the day.
         * inRangeCount = positions in range that day (for the day marker).
         * Sorted ascending by day. Observation-limited: a day only appears if ≥1
         * position was snapshotted then (sparse manual refresh shows as gaps).
         */
        portfolioDaily: (s): { dayTs: number; valueUsd: number; feesUsd: number; inRangeCount: number; positions: number }[] => {
            // dayKey → aggregate; keep a representative ts (start of that snapshot day)
            const byDay = new Map<string, { dayTs: number; valueUsd: number; feesUsd: number; inRangeCount: number; positions: number }>()
            for (const rec of Object.values(s.records)) {
                for (const snap of rec.snapshots ?? []) {
                    const k = dayKey(snap.ts)          // UTC day bucket
                    const dayTs = dayStartUtc(snap.ts) // 00:00 UTC of that day
                    const agg = byDay.get(k) ?? { dayTs, valueUsd: 0, feesUsd: 0, inRangeCount: 0, positions: 0 }
                    agg.valueUsd += snap.valueUsd
                    agg.feesUsd += snap.unclaimedFeesUsd
                    if (snap.inRange) agg.inRangeCount += 1
                    agg.positions += 1
                    byDay.set(k, agg)
                }
            }
            return [...byDay.values()].sort((a, b) => a.dayTs - b.dayTs)
        },

        // days since last in-range sighting — NULL until the position has EVER been
        // observed in range (so the column stays blank rather than reporting
        // days-since-mint for a position never caught in range).
        //
        // DERIVED from the snapshot log (the newest in-range snapshot's real ts),
        // NOT from the stored lastInRangeTs. The stored field can be corrupted by a
        // past bug that stamped it Date.now() while replaying dated history (old
        // restores), and Math.max() never heals a too-high value. The snapshots
        // carry the true per-day in-range flags at real timestamps, so deriving
        // here self-corrects: an 8-day-out position reads 8 days regardless of any
        // stale lastInRangeTs. Falls back to the stored field only if there are no
        // snapshots at all.
        daysSinceInRange: (s) => (chain: ChainKey | string, id: string): number | null => {
            const r = s.records[keyOf(chain, id)]
            if (!r || !r.everInRange) return null
            const snaps = r.snapshots ?? []
            const inRangeTs = snaps.filter((sn) => sn.inRange).map((sn) => sn.ts)
            const lastTs = inRangeTs.length ? Math.max(...inRangeTs) : r.lastInRangeTs
            return Math.max(0, (Date.now() / 1000 - lastTs) / 86400)
        },

        /** Heat v2 liveness: { unlocked, alive }. */
        heatState: (s) => (chain: ChainKey | string, id: string): { unlocked: boolean; alive: boolean } => {
            const r = s.records[keyOf(chain, id)]
            if (!r) return { unlocked: false, alive: false }
            const now = Date.now() / 1000
            const unlocked = r.unlocked
            const alive = inRangeDaysInWindow(r.snapshots ?? [], ALIVE_WINDOW_DAYS, now) >= 1
            return { unlocked, alive }
        },

        /** Per-position in-range presence over the window (for the card). */
        presenceFor: (s) => (chain: ChainKey | string, id: string, windowDays = retentionDays) => {
            const r = s.records[keyOf(chain, id)]
            if (!r) return null
            const st = windowInRangeValue(r.snapshots ?? [], windowDays, Date.now() / 1000)
            if (st.checkIns === 0) return null
            return { inRangeDays: st.inRangeDays, totalDays: st.totalDays, checkIns: st.checkIns }
        },

        /**
         * Run-rate projection for one position over a window. Earned fees in the
         * window = unclaimed accrual (now − window-start) + claims made in-window.
         * Annualized over the FULL window days (downtime included), × principal.
         * windowDays = 0 means "since active" (from first in-range snapshot after
         * unlock, i.e. earliest snapshot in the log).
         * Returns null if not unlocked or no principal.
         */
        runRateFor: (s) => (
            chain: ChainKey | string,
            id: string,
            principalUsd: number | null,
            windowDays: number, // 7, 14, or 0 for "since active"
        ): {
            aprPct: number; annualUsd: number; monthlyUsd: number
            // Per-stream split is PURE UNCLAIMED ACCRUAL (the real swap-fee vs emission
            // drip over the window). Claims are kind-agnostic realized income and are
            // NOT folded into either stream — a PHAR harvest must never read as fee
            // yield. They ride their own claimedAnnualUsd instead, so the combined
            // total reconciles: annualUsd = feeAnnualUsd + emissionsAnnualUsd + claimedAnnualUsd.
            feeAnnualUsd: number; emissionsAnnualUsd: number; claimedAnnualUsd: number
            feeAprPct: number; emissionsAprPct: number
            days: number; checkIns: number
        } | null => {
            if (principalUsd == null || principalUsd <= 0) return null
            const r = s.records[keyOf(chain, id)]
            if (!r || !r.unlocked) return null
            const now = Date.now() / 1000
            const snaps = [...(r.snapshots ?? [])].sort((a, b) => a.ts - b.ts)
            if (snaps.length < 2) return null

            const windowStart = windowDays > 0 ? now - windowDays * 86400 : snaps[0].ts
            const inWin = snaps.filter((sn) => sn.ts >= windowStart)
            if (inWin.length < 2) return null

            const startSnap = inWin[0]
            const endSnap = inWin[inWin.length - 1]
            const feeAccrual = Math.max(0, endSnap.unclaimedFeesUsd - startSnap.unclaimedFeesUsd)
            const emisAccrual = Math.max(0, (endSnap.unclaimedEmissionsUsd ?? 0) - (startSnap.unclaimedEmissionsUsd ?? 0))

            // claims made within the window (reconciled from the ledger by timestamp).
            // A claim carries no fee/emission kind, so it is counted as realized income
            // on its OWN line — never attributed to the fee stream (that mislabeled an
            // emissions harvest as fee yield). The combined total includes it; the
            // per-stream fee/emission APRs are unclaimed accrual only.
            const claims = useClaimsStore()
            const entries = claims.entriesFor(chain as ChainKey, id) ?? []
            const claimedInWindow = entries
                .filter((e: { ts: number; usd: number }) => e.ts / 1000 >= startSnap.ts && e.ts / 1000 <= now)
                .reduce((sum: number, e: { usd: number }) => sum + e.usd, 0)

            const days = Math.max(1 / 24, (now - startSnap.ts) / 86400) // full window, downtime included
            const ann = (earned: number) => earned * (365 / days)                 // annualized $ run-rate
            const apr = (earned: number) => (earned / principalUsd) * (365 / days) * 100

            const feeAnnualUsd = ann(feeAccrual)         // pure swap-fee accrual
            const emissionsAnnualUsd = ann(emisAccrual)  // pure emission accrual
            const claimedAnnualUsd = ann(claimedInWindow) // realized harvests (kind-agnostic)
            const annualUsd = feeAnnualUsd + emissionsAnnualUsd + claimedAnnualUsd
            return {
                aprPct: apr(feeAccrual + emisAccrual + claimedInWindow),
                annualUsd,
                monthlyUsd: annualUsd / 12,
                feeAnnualUsd,
                emissionsAnnualUsd,
                claimedAnnualUsd,
                feeAprPct: apr(feeAccrual),       // unclaimed fee accrual only
                emissionsAprPct: apr(emisAccrual), // unclaimed emission accrual only
                days,
                checkIns: inWin.length,
            }
        },

        /** Per-pair time-weighted in-range value (for the pair memory band). */
        pairInRangeStats: (s) => (
            keys: { chain: ChainKey | string; id: string }[],
            windowDays: number,
        ): { avgInRangeValueUsd: number | null; inRangePct: number | null; checkIns: number; daysSinceLastRefresh: number | null } | null => {
            const now = Date.now() / 1000
            const windowStart = now - windowDays * 86400
            const perPos = keys.map((k) => s.records[keyOf(k.chain, k.id)]).filter((r): r is PositionRecord => !!r)
            if (perPos.length === 0) return null

            const tsSet = new Set<number>()
            for (const r of perPos) for (const snap of r.snapshots ?? []) if (snap.ts >= windowStart) tsSet.add(snap.ts)
            const times = [...tsSet].sort((a, b) => a - b)
            if (times.length === 0) return null

            let wInRange = 0, wTotal = 0, spanSum = 0
            for (let i = 0; i < times.length; i++) {
                const t = times[i]
                const next = i + 1 < times.length ? times[i + 1] : now
                const span = Math.max(0, next - t)
                let inRangeVal = 0, totalVal = 0
                for (const r of perPos) {
                    const earlier = (r.snapshots ?? []).filter((sn) => sn.ts <= t)
                    const snap = earlier.length ? earlier[earlier.length - 1] : null
                    if (!snap) continue
                    totalVal += snap.valueUsd
                    if (snap.inRange) inRangeVal += snap.valueUsd
                }
                wInRange += inRangeVal * span
                wTotal += totalVal * span
                spanSum += span
            }
            const avgInRangeValueUsd = spanSum > 0 ? wInRange / spanSum : 0
            const inRangePct = wTotal > 0 ? (wInRange / wTotal) * 100 : null
            const newest = Math.max(...perPos.flatMap((r) => (r.snapshots ?? []).map((sn) => sn.ts)), 0)
            const daysSinceLastRefresh = newest > 0 ? (now - newest) / 86400 : null
            return { avgInRangeValueUsd, inRangePct, checkIns: times.length, daysSinceLastRefresh }
        },
    },
    actions: {
        observeBatch(items: ObserveItem[]) {
            const now = Math.floor(Date.now() / 1000)
            const cutoff = now - retentionSecs()
            const today = dayKey(now)

            for (const it of items) {
                const k = keyOf(it.chain, it.id)
                const existing = this.records[k]
                if (!existing) {
                    this.records[k] = {
                        firstSeenTs: now,
                        lastSeenTs: now,
                        lastInRangeTs: it.inRange ? now : it.createdAtTs,
                        everInRange: it.inRange,
                        unlocked: false,
                        snapshots: [buildSnapshot(now, it, it.inRange)],
                    }
                } else {
                    existing.lastSeenTs = now
                    if (it.inRange) { existing.lastInRangeTs = now; existing.everInRange = true }
                    // sticky-OR: if today already had an in-range sighting, keep it in-range
                    const todaysPrior = (existing.snapshots ?? []).find((s) => dayKey(s.ts) === today)
                    const stickyInRange = (todaysPrior?.inRange ?? false) || it.inRange
                    const kept = (existing.snapshots ?? [])
                        .filter((s) => s.ts >= cutoff)
                        .filter((s) => dayKey(s.ts) !== today)
                    existing.snapshots = [...kept, buildSnapshot(now, it, stickyInRange)]
                }
                // UNLOCK (working-capital liveness): ≥2 in-range days in trailing 7d
                const rec = this.records[k]
                if (!rec.unlocked && inRangeDaysInWindow(rec.snapshots, UNLOCK_WINDOW_DAYS, now) >= UNLOCK_MIN_INRANGE_DAYS) {
                    rec.unlocked = true
                }
            }
            this.persist()
        },

        /** Raise (or reset) how many days of snapshots to keep. A server/file-backed
         *  long-history mode calls this; localStorage defaults to 30. Does not prune
         *  retroactively — the next observeBatch applies the new cutoff. */
        setRetentionDays(days: number) {
            retentionDays = days > 0 ? days : DEFAULT_RETENTION_DAYS
        },

        /**
         * Ingest days of history captured ELSEWHERE (the Pi fetcher's
         * history.json) at their REAL timestamps — NOT "now". observeBatch stamps
         * everything Date.now(), which is right for a live refresh but wrong here:
         * replaying old days through it would collapse them onto today. So this
         * places each day's items at that day's noon-UTC timestamp, one snapshot
         * per position per calendar day, and SKIPS any (position, day) already
         * present — so re-syncing never duplicates and never clobbers a
         * browser-captured day. Best-effort; malformed entries are ignored.
         */
        ingestHistoricalDays(
            days: { day: string; items: ObserveItem[] }[],
        ): number {
            let added = 0
            for (const d of days) {
                if (!d?.day || !Array.isArray(d.items)) continue
                // 00:00 UTC of that calendar day — these ARE the objective Pi
                // readings, so they sit at the day's start (matches the Pi's cron).
                const ts = Math.floor(Date.parse(`${d.day}T00:00:00Z`) / 1000)
                if (!Number.isFinite(ts)) continue
                const dk = dayKey(ts)
                for (const it of d.items) {
                    if (!it?.id || !it?.chain) continue
                    const k = keyOf(it.chain, it.id)
                    const rec = this.records[k]
                    // These come from the Pi's history.json → tag 'pi' (objective).
                    const piItem: ObserveItem = { ...it, source: 'pi', createdAtTs: it.createdAtTs ?? ts }
                    // If a row already exists for that UTC day: a 'pi' row is already
                    // authoritative → skip; a 'manual' row should be REPLACED by this
                    // pi reading (pi preferred). No row → add.
                    const existingIdx = (rec?.snapshots ?? []).findIndex((s) => dayKey(s.ts) === dk)
                    if (rec && existingIdx >= 0) {
                        const ex = rec.snapshots[existingIdx]
                        // An existing 'pi' row is normally authoritative → skip. BUT if its
                        // stored ts doesn't sit at this day's canonical 00:00-UTC mark, it
                        // was written by the old buggy restore (observeBatch stamped it
                        // Date.now() while keeping source:'pi') — a corrupt row. Replace it
                        // with this correctly-dated fresh read so history self-heals.
                        const corruptPiRow = ex.source === 'pi' && ex.ts !== ts
                        if (ex.source === 'pi' && !corruptPiRow) continue // genuine, authoritative
                        rec.snapshots[existingIdx] = buildSnapshot(ts, piItem, it.inRange) // manual/corrupt → fresh pi
                        if (it.inRange) { rec.everInRange = true; rec.lastInRangeTs = Math.max(rec.lastInRangeTs, ts) }
                        added++
                        continue
                    }
                    const snap = buildSnapshot(ts, piItem, it.inRange)
                    if (!rec) {
                        this.records[k] = {
                            firstSeenTs: ts,
                            lastSeenTs: ts,
                            lastInRangeTs: it.inRange ? ts : (it.createdAtTs ?? ts),
                            everInRange: it.inRange,
                            unlocked: false,
                            snapshots: [snap],
                        }
                    } else {
                        rec.snapshots = [...(rec.snapshots ?? []), snap].sort((a, b) => a.ts - b.ts)
                        rec.firstSeenTs = Math.min(rec.firstSeenTs, ts)
                        rec.lastSeenTs = Math.max(rec.lastSeenTs, ts)
                        if (it.inRange) { rec.everInRange = true; rec.lastInRangeTs = Math.max(rec.lastInRangeTs, ts) }
                    }
                    added++
                }
                // recompute UNLOCK for touched positions over the merged history
                for (const it of d.items) {
                    if (!it?.id || !it?.chain) continue
                    const rec = this.records[keyOf(it.chain, it.id)]
                    if (rec && !rec.unlocked &&
                        inRangeDaysInWindow(rec.snapshots, UNLOCK_WINDOW_DAYS, Math.floor(Date.now() / 1000)) >= UNLOCK_MIN_INRANGE_DAYS) {
                        rec.unlocked = true
                    }
                }
            }
            if (added > 0) this.persist()
            return added
        },

        /**
         * Pull the Pi fetcher's combined history.json and merge it in. Best-effort:
         * if no URL is set, or the Pi is unreachable, it quietly does nothing — the
         * app's own browser history still works. Called once on app load. Returns the
         * number of snapshots added (0 on any miss).
         *
         * MULTIPLE ENDPOINTS (LAN-first fallback): set VITE_HISTORY_URLS to a comma-
         * separated list to try endpoints in order and use the first that answers —
         * e.g. the LAN IP first (fast, works at home even with a VPN on), then the
         * Tailscale hostname (works away from home once Tailscale is up). The first
         * reachable one wins; the rest are skipped. VITE_HISTORY_URL (singular) is
         * still honored as a single endpoint / fallback. So:
         *   VITE_HISTORY_URLS="http://192.168.0.222:8787/history.json,http://himbeer4-1:8787/history.json"
         */
        async syncFromRemote(): Promise<number> {
            // build the ordered endpoint list: VITE_HISTORY_URLS (comma-sep) first,
            // then the legacy single VITE_HISTORY_URL, de-duped, blanks dropped.
            const multi = (readEnv('VITE_HISTORY_URLS') || '')
                .split(',').map((u) => u.trim()).filter(Boolean)
            const single = readEnv('VITE_HISTORY_URL')
            // Fall back to the known Pi endpoints (LAN-first, then Tailscale) when no env
            // is set — parity with useHistoryRestore / HistoryLightView, which hardcode
            // the same defaults. Without this, an unset VITE_HISTORY_URL* silently no-ops
            // and the baked correlations never get seeded on the live path.
            const defaults = [
                'http://192.168.0.222:8787/history.json',
                'http://himbeer4-1:8787/history.json',
            ]
            const configured = [...multi, ...(single ? [single] : [])]
            const urls = [...new Set(configured.length ? configured : defaults)]
            if (urls.length === 0) return 0

            for (const url of urls) {
                try {
                    const res = await fetch(url, { cache: 'no-cache' })
                    if (!res.ok) continue // this endpoint answered but not with 200 — try next
                    const data = (await res.json()) as {
                        days?: { day: string; items: ObserveItem[] }[]
                        correlations?: Record<string, { score: number | null; days: number; building: boolean; noData?: boolean; window?: number }>
                    }
                    if (!Array.isArray(data?.days)) continue // wrong shape (e.g. an SPA index.html) — try next
                    // Seed the Pi-baked correlation scores into the correlation store. This is
                    // the NORMAL live-app load path (runs whenever history.json is fetched,
                    // not just the empty-state restore), so correlation shows immediately
                    // without a live CoinGecko fetch. seedScores never clobbers a live score,
                    // so a later refresh's own fetch still wins for a key it resolves.
                    if (data.correlations && Object.keys(data.correlations).length) {
                        useCorrelationStore().seedScores(data.correlations)
                    }
                    return this.ingestHistoricalDays(data.days) // first good endpoint wins
                } catch {
                    continue // unreachable / parse error — try the next endpoint
                }
            }
            return 0 // no endpoint reachable — silent, app continues on localStorage
        },

        persist() {
            try {
                localStorage.setItem(STORAGE_KEY, JSON.stringify(this.records))
            } catch {
                /* storage unavailable — memory is best-effort */
            }
        },

        forget(chain: ChainKey | string, id: string) {
            delete this.records[keyOf(chain, id)]
            this.persist()
        },
    },
})