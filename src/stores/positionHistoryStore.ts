import { defineStore } from 'pinia'
import type { ChainKey } from '../config/contracts'

/**
 * positionHistoryStore — small per-position memory that survives refreshes and
 * page reloads (localStorage), so signals that need a TIME dimension can work.
 *
 * A single snapshot can't tell you "how long has this been out of range" or
 * "how fast is it earning lately" — those need observations stamped across
 * refreshes. This store is that memory.
 *
 * Phase 1 (now): tracks the in-range clock. Each refresh stamps whether a
 * position is in range; `lastInRangeTs` resets to now whenever it's seen in
 * range, so `daysSinceInRange` counts weeks-out independently of claims.
 * Claiming never touches this — the out-of-range clock and the claims ledger
 * are fully decoupled, so claiming for cash can't resurrect a dead position's
 * heat or break its tracking.
 *
 * Phase 2 (later): add lastUnclaimedUsd + its ts to compute true between-refresh
 * fee accrual (catches an in-range pool whose volume is drying up). Same store.
 *
 * Accuracy: only knows what it has OBSERVED. Positions tracked from mint get
 * exact clocks; a position already out of range when this shipped is seeded to
 * "dead until proven otherwise" (lastInRangeTs = createdAt), so it reads dead
 * now and only revives if a future refresh sees it back in range.
 */

export interface PositionRecord {
    firstSeenTs: number   // unix seconds — first refresh that observed this position
    lastSeenTs: number    // unix seconds — most recent refresh
    lastInRangeTs: number // unix seconds — most recent time observed IN range (the clock)
}

const STORAGE_KEY = 'lp:posHistory:v1'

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
    },
    actions: {
        /**
         * Reconcile one position against its record on a refresh.
         * @param chain, id   position key
         * @param inRange     is it IN range right now (this refresh)?
         * @param createdAtTs position mint timestamp (unix s), for seeding
         */
        observe(chain: ChainKey | string, id: string, inRange: boolean, createdAtTs: number) {
            const now = Math.floor(Date.now() / 1000)
            const k = keyOf(chain, id)
            const existing = this.records[k]

            if (!existing) {
                // first time we've seen this position. Seed the clock:
                //  - in range now → clock is now (alive)
                //  - out of range now → "dead until proven otherwise": seed to mint, so
                //    daysSinceInRange is large and it reads dead immediately
                this.records[k] = {
                    firstSeenTs: now,
                    lastSeenTs: now,
                    lastInRangeTs: inRange ? now : createdAtTs,
                }
            } else {
                existing.lastSeenTs = now
                if (inRange) existing.lastInRangeTs = now // reset the clock on every in-range sighting
            }
            this.persist()
        },

        /** Reconcile a batch in one pass (one persist write). Call after a refresh. */
        observeBatch(
            items: { chain: ChainKey | string; id: string; inRange: boolean; createdAtTs: number }[],
        ) {
            const now = Math.floor(Date.now() / 1000)
            for (const it of items) {
                const k = keyOf(it.chain, it.id)
                const existing = this.records[k]
                if (!existing) {
                    this.records[k] = {
                        firstSeenTs: now,
                        lastSeenTs: now,
                        lastInRangeTs: it.inRange ? now : it.createdAtTs,
                    }
                } else {
                    existing.lastSeenTs = now
                    if (it.inRange) existing.lastInRangeTs = now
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

        /** Forget one position's history (e.g. on manual cleanup). */
        forget(chain: ChainKey | string, id: string) {
            delete this.records[keyOf(chain, id)]
            this.persist()
        },
    },
})