import { defineStore } from 'pinia'
import type { ChainKey } from '../config/contracts'
import { useClaimsStore } from './claimsStore'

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
 *  - UNLOCK (one-time): ≥2 in-range days within a trailing 7-day window. Once
 *    unlocked, stays unlocked (proof it can earn).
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

export interface Snapshot {
    ts: number                    // unix seconds of the (last) refresh that day
    valueUsd: number              // position current value at that refresh
    inRange: boolean              // in range at ANY check-in that day (sticky OR)
    unclaimedFeesUsd: number      // unclaimed fee value (for fee run-rate deltas)
    unclaimedEmissionsUsd: number // unclaimed emissions/rewards value (for emissions run-rate)
}

export interface PositionRecord {
    firstSeenTs: number
    lastSeenTs: number
    lastInRangeTs: number
    everInRange: boolean      // has it EVER been observed in range (for the since-in-range column)
    unlocked: boolean         // has it ever hit ≥2 in-range days in a 7d window
    snapshots: Snapshot[]     // one per calendar day, capped to RETENTION_DAYS
}

const STORAGE_KEY = 'lp:posHistory:v4' // v4: snapshots carry emissions; everInRange flag
const RETENTION_DAYS = 30
const RETENTION_SECS = RETENTION_DAYS * 86400
const UNLOCK_WINDOW_DAYS = 7
const UNLOCK_MIN_INRANGE_DAYS = 2
const ALIVE_WINDOW_DAYS = 7

type HistoryMap = Record<string, PositionRecord>

function loadPersisted(): HistoryMap {
    try {
        const raw = localStorage.getItem(STORAGE_KEY)
        return raw ? (JSON.parse(raw) as HistoryMap) : {}
    } catch {
        return {}
    }
}

const keyOf = (chain: ChainKey | string, id: string) => `${chain}:${id}`
const dayKey = (ts: number) => {
    const d = new Date(ts * 1000)
    return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`
}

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

        // days since last in-range sighting — NULL until the position has EVER been
        // observed in range (so the column stays blank rather than reporting
        // days-since-mint for a position never caught in range).
        daysSinceInRange: (s) => (chain: ChainKey | string, id: string): number | null => {
            const r = s.records[keyOf(chain, id)]
            if (!r || !r.everInRange) return null
            return Math.max(0, (Date.now() / 1000 - r.lastInRangeTs) / 86400)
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
        presenceFor: (s) => (chain: ChainKey | string, id: string, windowDays = RETENTION_DAYS) => {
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
            // split so emissions (temporary) are never mistaken for durable fee yield
            feeAnnualUsd: number; emissionsAnnualUsd: number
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
            // Claims are fee harvests, so they count toward the FEE side.
            const claims = useClaimsStore()
            const entries = claims.entriesFor(chain as ChainKey, id) ?? []
            const claimedInWindow = entries
                .filter((e: { ts: number; usd: number }) => e.ts / 1000 >= startSnap.ts && e.ts / 1000 <= now)
                .reduce((sum: number, e: { usd: number }) => sum + e.usd, 0)

            const feeEarned = feeAccrual + claimedInWindow
            const emisEarned = emisAccrual
            const days = Math.max(1 / 24, (now - startSnap.ts) / 86400) // full window, downtime included
            const ann = (earned: number) => (earned / principalUsd) * (365 / days) * principalUsd // = earned × 365/days
            const apr = (earned: number) => (earned / principalUsd) * (365 / days) * 100

            const feeAnnualUsd = ann(feeEarned)
            const emissionsAnnualUsd = ann(emisEarned)
            const annualUsd = feeAnnualUsd + emissionsAnnualUsd
            return {
                aprPct: apr(feeEarned + emisEarned),
                annualUsd,
                monthlyUsd: annualUsd / 12,
                feeAnnualUsd,
                emissionsAnnualUsd,
                feeAprPct: apr(feeEarned),
                emissionsAprPct: apr(emisEarned),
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
        observeBatch(
            items: {
                chain: ChainKey | string
                id: string
                inRange: boolean
                createdAtTs: number
                valueUsd: number
                unclaimedFeesUsd: number
                unclaimedEmissionsUsd: number
            }[],
        ) {
            const now = Math.floor(Date.now() / 1000)
            const cutoff = now - RETENTION_SECS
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
                        snapshots: [{
                            ts: now, valueUsd: it.valueUsd, inRange: it.inRange,
                            unclaimedFeesUsd: it.unclaimedFeesUsd, unclaimedEmissionsUsd: it.unclaimedEmissionsUsd,
                        }],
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
                    existing.snapshots = [
                        ...kept,
                        {
                            ts: now, valueUsd: it.valueUsd, inRange: stickyInRange,
                            unclaimedFeesUsd: it.unclaimedFeesUsd, unclaimedEmissionsUsd: it.unclaimedEmissionsUsd,
                        },
                    ]
                }
                // UNLOCK check (one-time, sticky): ≥2 in-range days in trailing 7d
                const rec = this.records[k]
                if (!rec.unlocked && inRangeDaysInWindow(rec.snapshots, UNLOCK_WINDOW_DAYS, now) >= UNLOCK_MIN_INRANGE_DAYS) {
                    rec.unlocked = true
                }
            }
            this.persist()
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