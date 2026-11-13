import { defineStore } from 'pinia'
import type { ChainKey } from '../config/contracts'

/**
 * positionHistoryStore — per-position memory across refreshes (localStorage), so
 * signals with a TIME dimension can work. A single snapshot can't tell you
 * "how long out of range" or "how much was working on average" — those need
 * observations stamped over time. This is that memory.
 *
 * Tracks, per position:
 *  - the in-range CLOCK (lastInRangeTs) — resets whenever seen in range; powers
 *    the out-of-range heat decay, fully independent of claiming.
 *  - a rolling SNAPSHOT LOG ({ts, valueUsd, inRange}), capped to 30 days, which
 *    feeds: per-pair time-weighted in-range value, and per-position in-range
 *    presence ("in range X of 30 days").
 *
 * IMPORTANT — observation-limited: this only knows what it saw. Refresh is
 * manual, so every time-weighted stat is a SAMPLED average of the moments the
 * user refreshed. All derived stats are therefore reported WITH their basis
 * (check-in count, last-refresh age) so sparse usage visibly skews the number
 * rather than silently misleading. Positions tracked from mint get accurate
 * history; one already out of range when this shipped is seeded "dead until
 * proven otherwise".
 */

export interface Snapshot {
    ts: number        // unix seconds of the refresh
    valueUsd: number  // position current value at that refresh
    inRange: boolean  // was it in range at that refresh
}

export interface PositionRecord {
    firstSeenTs: number
    lastSeenTs: number
    lastInRangeTs: number
    snapshots: Snapshot[] // rolling, capped to RETENTION_DAYS
}

const STORAGE_KEY = 'lp:posHistory:v2' // v2: adds snapshot log
const RETENTION_DAYS = 30
const RETENTION_SECS = RETENTION_DAYS * 86400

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

/**
 * Time-weighted average over snapshots in a window: each snapshot's value is
 * weighted by the span until the NEXT snapshot (or `now` for the last one), so
 * a value that stood for 3 days counts 3× one that stood 1 day. Returns the
 * weighted figures plus the sample basis.
 */
function windowStats(
    snapshots: Snapshot[],
    windowDays: number,
    now: number,
): {
    avgInRangeValue: number | null   // time-weighted $ that was in range
    avgPairFraction: number | null   // this is per-position; pair rollup computed elsewhere
    inRangeDays: number              // days (within window) spent in range
    totalDays: number                // days of coverage within window
    checkIns: number
} {
    const windowStart = now - windowDays * 86400
    const inWin = snapshots.filter((s) => s.ts >= windowStart).sort((a, b) => a.ts - b.ts)
    if (inWin.length === 0) {
        return { avgInRangeValue: null, avgPairFraction: null, inRangeDays: 0, totalDays: 0, checkIns: 0 }
    }
    let wInRangeValue = 0 // Σ (value × span) over in-range snapshots
    let wSpanTotal = 0    // Σ span over all snapshots (coverage)
    let inRangeSecs = 0
    for (let i = 0; i < inWin.length; i++) {
        const s = inWin[i]
        const next = i + 1 < inWin.length ? inWin[i + 1].ts : now
        const span = Math.max(0, next - s.ts)
        wSpanTotal += span
        if (s.inRange) {
            wInRangeValue += s.valueUsd * span
            inRangeSecs += span
        }
    }
    return {
        avgInRangeValue: inRangeSecs > 0 ? wInRangeValue / inRangeSecs : 0,
        avgPairFraction: null,
        inRangeDays: inRangeSecs / 86400,
        totalDays: wSpanTotal / 86400,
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

        /** Days since this position was last observed in range. Null if never recorded. */
        daysSinceInRange: (s) => (chain: ChainKey | string, id: string): number | null => {
            const r = s.records[keyOf(chain, id)]
            if (!r) return null
            return Math.max(0, (Date.now() / 1000 - r.lastInRangeTs) / 86400)
        },

        /**
         * Per-position in-range PRESENCE over the window: how many days it was in
         * range, out of how many days covered, across N check-ins. For the card.
         */
        presenceFor: (s) => (chain: ChainKey | string, id: string, windowDays = RETENTION_DAYS) => {
            const r = s.records[keyOf(chain, id)]
            if (!r) return null
            const st = windowStats(r.snapshots ?? [], windowDays, Date.now() / 1000)
            if (st.checkIns === 0) return null
            return { inRangeDays: st.inRangeDays, totalDays: st.totalDays, checkIns: st.checkIns }
        },

        /**
         * Per-PAIR time-weighted in-range value over the window. Pass the set of
         * position keys in the pair; returns avg $ that was working, the % of the
         * pair's (time-weighted) value that was in range, and the sample basis.
         */
        pairInRangeStats: (s) => (
            keys: { chain: ChainKey | string; id: string }[],
            windowDays: number,
        ): {
            avgInRangeValueUsd: number | null
            inRangePct: number | null
            checkIns: number
            daysSinceLastRefresh: number | null
        } | null => {
            const now = Date.now() / 1000
            const windowStart = now - windowDays * 86400

            // collect the union of all snapshot timestamps across the pair's positions
            // (each position may have slightly different ts, but refreshes stamp them
            //  together, so timestamps align in practice). We bucket by ts.
            const perPos = keys
                .map((k) => s.records[keyOf(k.chain, k.id)])
                .filter((r): r is PositionRecord => !!r)
            if (perPos.length === 0) return null

            // gather all distinct refresh timestamps in-window, sorted
            const tsSet = new Set<number>()
            for (const r of perPos) for (const snap of r.snapshots ?? []) if (snap.ts >= windowStart) tsSet.add(snap.ts)
            const times = [...tsSet].sort((a, b) => a - b)
            if (times.length === 0) return null

            // for each refresh ts, sum in-range value and total value across the pair
            let wInRange = 0 // Σ (inRangeValue × span)
            let wTotal = 0   // Σ (totalValue × span)
            let inRangeValSpanSum = 0 // Σ span where we had an in-range reading (for avg $)
            for (let i = 0; i < times.length; i++) {
                const t = times[i]
                const next = i + 1 < times.length ? times[i + 1] : now
                const span = Math.max(0, next - t)
                let inRangeVal = 0
                let totalVal = 0
                for (const r of perPos) {
                    // nearest snapshot at or before t for this position
                    const snaps = (r.snapshots ?? []).filter((sn) => sn.ts <= t)
                    const snap = snaps.length ? snaps[snaps.length - 1] : null
                    if (!snap) continue
                    totalVal += snap.valueUsd
                    if (snap.inRange) inRangeVal += snap.valueUsd
                }
                wInRange += inRangeVal * span
                wTotal += totalVal * span
                inRangeValSpanSum += span
            }

            const avgInRangeValueUsd = inRangeValSpanSum > 0 ? wInRange / inRangeValSpanSum : 0
            const inRangePct = wTotal > 0 ? (wInRange / wTotal) * 100 : null
            // last refresh age: newest ts across the pair
            const newest = Math.max(...perPos.flatMap((r) => (r.snapshots ?? []).map((sn) => sn.ts)), 0)
            const daysSinceLastRefresh = newest > 0 ? (now - newest) / 86400 : null

            return { avgInRangeValueUsd, inRangePct, checkIns: times.length, daysSinceLastRefresh }
        },
    },
    actions: {
        observeBatch(
            items: { chain: ChainKey | string; id: string; inRange: boolean; createdAtTs: number; valueUsd: number }[],
        ) {
            const now = Math.floor(Date.now() / 1000)
            const cutoff = now - RETENTION_SECS
            // local calendar day key, so "one snapshot per day" means the user's day
            const dayKey = (ts: number) => {
                const d = new Date(ts * 1000)
                return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`
            }
            const today = dayKey(now)

            for (const it of items) {
                const k = keyOf(it.chain, it.id)
                const existing = this.records[k]
                const snap: Snapshot = { ts: now, valueUsd: it.valueUsd, inRange: it.inRange }
                if (!existing) {
                    this.records[k] = {
                        firstSeenTs: now,
                        lastSeenTs: now,
                        lastInRangeTs: it.inRange ? now : it.createdAtTs,
                        snapshots: [snap],
                    }
                } else {
                    existing.lastSeenTs = now
                    if (it.inRange) existing.lastInRangeTs = now
                    // Keep AT MOST ONE snapshot per calendar day — the latest. Multiple
                    // refreshes in a day (common while testing) collapse to today's final
                    // reading, so the 7/14-day time-weighting isn't distorted by refresh
                    // frequency and storage stays ~30 points max. Then prune to 30 days.
                    const kept = (existing.snapshots ?? [])
                        .filter((s) => s.ts >= cutoff)
                        .filter((s) => dayKey(s.ts) !== today) // drop any earlier snapshot from today
                    existing.snapshots = [...kept, snap]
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