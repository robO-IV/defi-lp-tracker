import { defineStore } from 'pinia'
import type { ChainKey } from '../config/contracts'

/**
 * Rebalance / lineage ledger.
 *
 * Records REBALANCE EVENTS: closing one or more source positions and deploying
 * the proceeds (optionally topped up with "buy-the-dip" new capital) into a new
 * position. Modeled on claimsStore's conventions — a single localStorage blob,
 * label snapshots that survive position removal, orphan-aware getters.
 *
 * The accountability model (settled with Rob):
 *  - The NEW position runs its own clean stats as always — basis = deployedUsd,
 *    its own P&L and total return, its own income from zero. The ledger never
 *    re-deposits a source's earned income into the new position.
 *  - A source's realized TOTAL RETURN at exit (principal P&L + income it earned
 *    over its life) is what the lineage carries. Income washes into total return
 *    and the break-even math; it is not new money.
 *    e.g. P33/USDC exits −$150 principal but had earned +$100 fees over its life
 *    → realizedReturnUsd = −$50. The lineage owes itself $50, not $150.
 *  - "Recovered" = the active position's cumulative total return ≥ −carriedReturnUsd.
 *  - deployedUsd splits into rolledOverUsd (exit $ that carries the lineage) and
 *    newCapitalUsd (sidelined "buy-the-dip" money that never suffered the loss),
 *    so the recovery question stays honest: don't blame fresh money for old loss.
 */

export interface RebalanceSource {
    key: string               // "chain:tokenId" of the exited position
    label: string             // snapshot, e.g. "P33/USDC #274906" — survives removal
    exitUsd: number           // value pulled OUT of this source into the rebalance
    basisUsd: number          // this source's original cost basis
    principalPnlUsd: number   // capital P&L on the LP position at exit (e.g. −150)
    incomeEarnedUsd: number   // fees + emissions earned over this source's life (e.g. +100)
    // realized TOTAL return this source brings to the lineage = principal + income.
    // This is what the break-even math carries (NOT principal alone).
    realizedReturnUsd: number // = principalPnlUsd + incomeEarnedUsd (e.g. −50)
    partial: boolean          // true if the source wasn't fully closed
}

// A rebalance may be committed BEFORE the new position is minted, so the target
// key can be 'pending' until the freshly-minted position is linked (via the orphan-
// assignment step on a later refresh). 'pending' events still carry the full money
// model and lineage — only the toKey resolves later.
export const PENDING_TARGET = 'pending' as const

export interface RebalanceEvent {
    id: string                // unique (ts-based)
    ts: number                // when the rebalance happened (ms, claimsStore convention)
    toKey: string             // "chain:tokenId" of the NEW position, or PENDING_TARGET
    toLabel: string           // snapshot label of the target (survives removal)
    // target descriptor — kept so a PENDING event is recognizable before it's linked
    // (and the assignment UI can match a newly-minted position to it).
    toChain?: string
    toPoolLabel?: string      // e.g. "ETH/BTC 0.3%" — what you're rebalancing INTO
    sources: RebalanceSource[]  // 1..N positions funding this rebalance

    // ── money model ──
    exitTotalUsd: number      // Σ sources' exitUsd — the prefilled "cash on hand"
    rolledOverUsd: number     // portion of deployedUsd funded by the exits (carries lineage)
    newCapitalUsd: number     // "buy-the-dip" fresh tokens/cash (clean — never took the loss)
    deployedUsd: number       // new position's fresh basis = rolledOverUsd + newCapitalUsd

    // ── accountability ──
    // Σ sources' realizedReturnUsd — the net total-return the lineage owes itself.
    // Negative means the lineage is underwater by this much; "recovered" when the
    // active position's cumulative total return reaches −carriedReturnUsd.
    carriedReturnUsd: number
    note?: string             // optional free text, e.g. "P33 loss → vol/vol for recovery"
}

/** True when an event's target position hasn't been linked yet. */
export const isPending = (e: RebalanceEvent) => e.toKey === PENDING_TARGET

const STORAGE_KEY = 'lp:rebalance:v1'
const META_KEY = 'lp:rebalance:meta:v1' // exportedAt / lastMutatedAt cache

type RebalanceMap = Record<string, RebalanceEvent> // key = event id

// ── SOURCE OF TRUTH: lineage.json (committed to the repo), NOT localStorage ──
// lineage.json is the book of record. localStorage is only a liveness/offline
// cache that holds edits made SINCE the last export (commit). On load we take the
// committed file as the base, then overlay localStorage so un-exported edits are
// preserved; a successful export writes the current ledger back to the file (via
// a download the user commits) and clears the "unsaved" state.
//
// The file lives at pi-fetcher/lineage.json so BOTH the app (static import here)
// and the Pi fetcher (readFileSync) read the same bytes. Shape:
//   { events: RebalanceMap, exportedAt: string | null }
import lineageFile from '../../pi-fetcher/lineage.json'

interface LineageMeta { exportedAt: string | null; lastMutatedAt: string | null }

function fileEvents(): RebalanceMap {
    const f = lineageFile as { events?: RebalanceMap }
    return f && f.events && typeof f.events === 'object' ? f.events : {}
}
function fileExportedAt(): string | null {
    const f = lineageFile as { exportedAt?: string | null }
    return f?.exportedAt ?? null
}

function cacheEvents(): RebalanceMap {
    try {
        const raw = localStorage.getItem(STORAGE_KEY)
        return raw ? (JSON.parse(raw) as RebalanceMap) : {}
    } catch {
        return {}
    }
}
function loadMeta(): LineageMeta {
    try {
        const raw = localStorage.getItem(META_KEY)
        if (raw) return JSON.parse(raw) as LineageMeta
    } catch { /* ignore */ }
    return { exportedAt: fileExportedAt(), lastMutatedAt: null }
}

// Merge the committed file (base) with the localStorage cache (overlay). The cache
// holds the user's un-exported edits, so on a per-id conflict the cache wins — it's
// strictly newer than the last commit. A fresh browser (empty cache) gets exactly
// the committed ledger.
function loadAll(): RebalanceMap {
    return { ...fileEvents(), ...cacheEvents() }
}

const posKey = (chain: ChainKey | string, tokenId: string) => `${chain}:${tokenId}`

export const useRebalanceStore = defineStore('rebalance', {
    state: () => {
        const meta = loadMeta()
        return {
            events: loadAll() as RebalanceMap,
            exportedAt: meta.exportedAt as string | null,
            lastMutatedAt: meta.lastMutatedAt as string | null,
        }
    },
    getters: {
        /** All events, newest first. */
        allEvents: (s): RebalanceEvent[] =>
            Object.values(s.events).sort((a, b) => b.ts - a.ts),

        /** True when the ledger has edits newer than the last export (needs committing). */
        hasUnexportedChanges: (s): boolean => {
            if (!s.lastMutatedAt) return false // nothing mutated this session
            if (!s.exportedAt) return Object.keys(s.events).length > 0 // never exported
            return new Date(s.lastMutatedAt).getTime() > new Date(s.exportedAt).getTime()
        },

        /**
         * Events whose target position hasn't been linked yet (committed before the
         * new position was minted). These drive the orphan-assignment step: once a
         * freshly-minted position appears in a refresh, offer to link it to one of
         * these. Newest first.
         */
        pendingEvents: (s): RebalanceEvent[] =>
            Object.values(s.events).filter((e) => e.toKey === PENDING_TARGET).sort((a, b) => b.ts - a.ts),

        /**
         * Lineage FEEDING a position: the rebalance events whose target is this
         * position (the "bricks" that funded it). Usually 0 or 1, but a position
         * could be the target of multiple rebalances over time.
         */
        lineageInto: (s) => (chain: ChainKey | string, tokenId: string): RebalanceEvent[] => {
            const k = posKey(chain, tokenId)
            return Object.values(s.events).filter((e) => e.toKey === k).sort((a, b) => a.ts - b.ts)
        },

        /**
         * Events a position SOURCED (where this position was closed to fund another).
         * Lets a retired position point forward to where its value streamed.
         */
        lineageFrom: (s) => (chain: ChainKey | string, tokenId: string): RebalanceEvent[] => {
            const k = posKey(chain, tokenId)
            return Object.values(s.events)
                .filter((e) => e.sources.some((src) => src.key === k))
                .sort((a, b) => a.ts - b.ts)
        },

        /**
         * Carried total-return debt a position inherits from its lineage (summed
         * across every rebalance that funded it). Negative = underwater by that much.
         * The recovery TARGET for the active position is −this value.
         */
        carriedReturnInto: (s) => (chain: ChainKey | string, tokenId: string): number => {
            const k = posKey(chain, tokenId)
            return Object.values(s.events)
                .filter((e) => e.toKey === k)
                .reduce((sum, e) => sum + e.carriedReturnUsd, 0)
        },

        /**
         * Recovery status for a position's lineage, given its own cumulative total
         * return (the caller supplies it — the store doesn't reach into positions).
         * recovered = activeTotalReturnUsd ≥ −carriedReturn. Returns null if the
         * position carries no lineage (nothing to recover).
         */
        recoveryFor: (s) => (
            chain: ChainKey | string,
            tokenId: string,
            activeTotalReturnUsd: number,
        ): { carriedReturnUsd: number; targetUsd: number; recoveredUsd: number; remainingUsd: number; recovered: boolean } | null => {
            const k = posKey(chain, tokenId)
            const carried = Object.values(s.events)
                .filter((e) => e.toKey === k)
                .reduce((sum, e) => sum + e.carriedReturnUsd, 0)
            if (carried >= 0) return null // no carried loss → nothing to recover
            const targetUsd = -carried                                   // e.g. $50 to make up
            const recoveredUsd = Math.max(0, Math.min(activeTotalReturnUsd, targetUsd))
            const remainingUsd = Math.max(0, targetUsd - activeTotalReturnUsd)
            return { carriedReturnUsd: carried, targetUsd, recoveredUsd, remainingUsd, recovered: remainingUsd <= 0 }
        },

        /**
         * Every linked (non-pending) target position with its summed carried debt —
         * one row per target, for the portfolio-wide lineage roll-up. Each row is
         * { key, toLabel, carriedReturnUsd }. The caller pairs these with live total
         * returns to compute recovered-vs-outstanding across all lineages.
         */
        lineagedTargets: (s): { key: string; toLabel: string; carriedReturnUsd: number }[] => {
            const byTarget = new Map<string, { key: string; toLabel: string; carriedReturnUsd: number }>()
            for (const e of Object.values(s.events)) {
                if (e.toKey === PENDING_TARGET) continue
                const row = byTarget.get(e.toKey) ?? { key: e.toKey, toLabel: e.toLabel, carriedReturnUsd: 0 }
                row.carriedReturnUsd += e.carriedReturnUsd
                row.toLabel = e.toLabel // latest label wins
                byTarget.set(e.toKey, row)
            }
            return [...byTarget.values()]
        },

        /**
         * Orphaned lineage: events whose TARGET position is no longer live (the
         * active position was itself closed/rebalanced away). Pass live position
         * keys to compare. Mirrors claimsStore.orphanedEntries for cleanup.
         */
        orphanedEvents: (s) => (livePositionKeys: Set<string>): RebalanceEvent[] =>
            Object.values(s.events)
                .filter((e) => !livePositionKeys.has(e.toKey))
                .sort((a, b) => b.ts - a.ts),
    },
    actions: {
        /**
         * Record a rebalance. Derives realizedReturnUsd per source and the event's
         * carriedReturnUsd / deployedUsd from the parts, so callers can't desync them.
         * Returns the created event's id.
         */
        record(input: {
            // target is optional — omit toTokenId to commit as PENDING (new position
            // not minted yet); link it later via assignTarget() on a refresh.
            toChain: ChainKey | string
            toTokenId?: string | null
            toLabel: string
            toPoolLabel?: string
            sources: Array<Omit<RebalanceSource, 'realizedReturnUsd'>>
            rolledOverUsd: number
            newCapitalUsd: number
            note?: string
        }): string {
            const sources: RebalanceSource[] = input.sources.map((src) => ({
                ...src,
                realizedReturnUsd: src.principalPnlUsd + src.incomeEarnedUsd,
            }))
            const id = `rb_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
            const pending = input.toTokenId == null || input.toTokenId === ''

            // DEDUP: re-committing the same staged rebalance (same target pool + same
            // source set) supersedes earlier PENDING commits — the last click is the
            // only valid one. Drop prior pending events that match, so repeated commit
            // clicks don't stack duplicates. Only pending events are superseded; an
            // already-linked event is a real, distinct rebalance and is left alone.
            const srcSig = [...sources.map((s) => s.key)].sort().join(',')
            for (const [eid, ev] of Object.entries(this.events)) {
                if (ev.toKey !== PENDING_TARGET) continue
                if ((ev.toPoolLabel ?? '') !== (input.toPoolLabel ?? '')) continue
                const evSig = [...ev.sources.map((s) => s.key)].sort().join(',')
                if (evSig === srcSig) delete this.events[eid]
            }

            const event: RebalanceEvent = {
                id,
                ts: Date.now(),
                toKey: pending ? PENDING_TARGET : posKey(input.toChain, input.toTokenId as string),
                toLabel: input.toLabel,
                toChain: String(input.toChain),
                toPoolLabel: input.toPoolLabel,
                sources,
                exitTotalUsd: sources.reduce((sum, s) => sum + s.exitUsd, 0),
                rolledOverUsd: input.rolledOverUsd,
                newCapitalUsd: input.newCapitalUsd,
                deployedUsd: input.rolledOverUsd + input.newCapitalUsd,
                carriedReturnUsd: sources.reduce((sum, s) => sum + s.realizedReturnUsd, 0),
                note: input.note,
            }
            this.events[id] = event
            this.persist()
            return id
        },

        /**
         * Resolve a PENDING event's target once the new position has been minted and
         * shows up in a refresh (the orphan-assignment step). Links toKey so the
         * lineage attaches to the now-live active position.
         */
        assignTarget(id: string, chain: ChainKey | string, tokenId: string, label?: string) {
            const e = this.events[id]
            if (!e) return
            e.toKey = posKey(chain, tokenId)
            e.toChain = String(chain)
            if (label) e.toLabel = label
            this.persist()
        },

        /** Update the free-text note on an event. */
        setNote(id: string, note: string) {
            const e = this.events[id]
            if (e) { e.note = note; this.persist() }
        },

        /** Remove a rebalance event (undo a mis-logged rebalance). */
        deleteEvent(id: string) {
            delete this.events[id]
            this.persist()
        },

        clearAll() {
            this.events = {}
            this.persist()
        },

        persist() {
            // every mutation stamps lastMutatedAt → the UI can flag "unsaved since
            // last export" until the user exports (commits) again.
            this.lastMutatedAt = new Date().toISOString()
            try {
                localStorage.setItem(STORAGE_KEY, JSON.stringify(this.events))
                localStorage.setItem(META_KEY, JSON.stringify({
                    exportedAt: this.exportedAt, lastMutatedAt: this.lastMutatedAt,
                }))
            } catch {
                /* storage unavailable — in-memory only this session */
            }
        },

        /**
         * Export the ledger as the lineage.json the user commits to the repo. Returns
         * the pretty-printed JSON string (the caller triggers the download) and stamps
         * exportedAt = now, so the UI shows the ledger has been captured. After this,
         * hasUnexportedChanges is false until the next mutation.
         */
        exportLineage(): string {
            const now = new Date().toISOString()
            this.exportedAt = now
            const payload = { events: this.events, exportedAt: now }
            try {
                localStorage.setItem(META_KEY, JSON.stringify({
                    exportedAt: now, lastMutatedAt: this.lastMutatedAt,
                }))
            } catch { /* ignore */ }
            return JSON.stringify(payload, null, 2)
        },
    },
})