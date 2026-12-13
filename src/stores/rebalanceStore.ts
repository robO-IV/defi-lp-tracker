import { defineStore } from 'pinia'
import type { ChainKey } from '../config/contracts'
import { classifyPair, pairTypeInfo, type PairType } from '../services/rebalanceMath'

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

// A single recovery TARGET — one position that carries a SLICE of an exit's carried
// loss. An exit distributes its loss across 1..4 of these (equal split this pass).
export interface RebalanceTarget {
    toKey: string             // "chain:tokenId" of the recovery target, or PENDING_TARGET
    toLabel: string           // snapshot label (survives removal)
    toChain?: string
    toPoolLabel?: string      // e.g. "ETH/BTC 0.3%" — what this slice recovers into
    // equal split stores 100/N explicitly, so the slice math is direct AND a future
    // uneven mode (per-target %) is a drop-in with no model change.
    sharePct: number
    // this target's slice of the event's carried return = carriedReturnUsd * sharePct/100.
    carriedReturnUsd: number
}

export interface RebalanceEvent {
    id: string                // unique (ts-based)
    ts: number                // when the rebalance happened (ms, claimsStore convention)
    // ── recovery targets ── one exit distributes its carried loss across 1..4 targets
    // (equal split). Each slice can be PENDING independently (committed before that
    // recovery position was minted). This replaces the former single toKey/toLabel.
    targets: RebalanceTarget[]

    // ── legacy single-target fields (optional) ── older events (and the committed
    // ledger.json before the next export) carry these instead of targets[]. The
    // loadAll() normalizer upgrades them to a one-element targets[] on read, so every
    // event in state always has targets[]. Writers no longer set these.
    toKey?: string
    toLabel?: string
    toChain?: string
    toPoolLabel?: string

    sources: RebalanceSource[]  // 1..N positions funding this rebalance

    // ── money model ──
    exitTotalUsd: number      // Σ sources' exitUsd — the prefilled "cash on hand"
    rolledOverUsd: number     // portion of deployedUsd funded by the exits (carries lineage)
    newCapitalUsd: number     // "buy-the-dip" fresh tokens/cash (clean — never took the loss)
    deployedUsd: number       // new position's fresh basis = rolledOverUsd + newCapitalUsd

    // ── accountability ──
    // Σ sources' realizedReturnUsd — the net total-return the lineage owes itself.
    // Negative means the lineage is underwater by this much. The event's TOTAL; each
    // target carries its sharePct slice of it.
    carriedReturnUsd: number
    note?: string             // optional free text, e.g. "P33 loss → vol/vol for recovery"
}

/** A target slot is pending when its recovery position hasn't been linked yet. */
export const isTargetPending = (t: RebalanceTarget) => t.toKey === PENDING_TARGET
/** Event-level helpers over the targets[] (assumes normalized events). */
export const hasPendingTarget = (e: RebalanceEvent) => (e.targets ?? []).some(isTargetPending)
export const isFullyPending = (e: RebalanceEvent) =>
    (e.targets ?? []).length > 0 && (e.targets ?? []).every(isTargetPending)
/** Back-compat alias: "pending" historically meant the (single) target was unlinked.
 *  Now true when the event has ANY pending slot (so the assignment UI still surfaces it). */
export const isPending = (e: RebalanceEvent) => hasPendingTarget(e)

const STORAGE_KEY = 'lp:rebalance:v1'
const META_KEY = 'lp:rebalance:meta:v1' // exportedAt / lastMutatedAt cache

type RebalanceMap = Record<string, RebalanceEvent> // key = event id

// ── SOURCE OF TRUTH: ledger.json (committed to the repo), NOT localStorage ──
// ledger.json is the combined book of record { lineage, claims, exportedAt }.
// localStorage is only a liveness/offline cache holding edits made SINCE the last
// export (commit). On load we take the committed file as the base, overlay the
// cache so un-exported edits survive; a successful export writes BOTH sections
// back to the file (a download the user commits) and clears the "unsaved" state.
// The shared ledgerFile helper reads ledger.json (falling back to the legacy
// lineage.json while migrating), so this store and claimsStore share one base.
import { fileLineage, fileExportedAt } from '../services/ledgerFile'

interface LineageMeta { exportedAt: string | null; lastMutatedAt: string | null }

function fileEvents(): RebalanceMap {
    return fileLineage() as RebalanceMap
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
// Upgrade a legacy single-target event (toKey/toLabel/...) to the targets[] shape, so
// every event in state always has targets[]. Idempotent — an event that already has a
// non-empty targets[] passes through unchanged. The whole carried return becomes one
// 100%-share slice, so recoveryFor/lineagedTargets produce identical numbers to before.
function normalizeEvent(e: RebalanceEvent): RebalanceEvent {
    if (Array.isArray(e.targets) && e.targets.length > 0) return e
    const target: RebalanceTarget = {
        toKey: e.toKey ?? PENDING_TARGET,
        toLabel: e.toLabel ?? '',
        toChain: e.toChain,
        toPoolLabel: e.toPoolLabel,
        sharePct: 100,
        carriedReturnUsd: e.carriedReturnUsd,
    }
    return { ...e, targets: [target] }
}

function loadAll(): RebalanceMap {
    const merged = { ...fileEvents(), ...cacheEvents() }
    const out: RebalanceMap = {}
    for (const [id, e] of Object.entries(merged)) out[id] = normalizeEvent(e)
    return out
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
            Object.values(s.events).filter((e) => (e.targets ?? []).some((t) => t.toKey === PENDING_TARGET)).sort((a, b) => b.ts - a.ts),

        /**
         * Lineage FEEDING a position: the rebalance events whose target is this
         * position (the "bricks" that funded it). Usually 0 or 1, but a position
         * could be the target of multiple rebalances over time.
         */
        lineageInto: (s) => (chain: ChainKey | string, tokenId: string): RebalanceEvent[] => {
            const k = posKey(chain, tokenId)
            // an event feeds this position if ANY of its target slices point at it.
            return Object.values(s.events)
                .filter((e) => (e.targets ?? []).some((t) => t.toKey === k))
                .sort((a, b) => a.ts - b.ts)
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
            // sum the SLICES aimed at this position, across every event's targets[].
            // A position targeted by several exits accumulates their slices naturally.
            let sum = 0
            for (const e of Object.values(s.events)) {
                for (const t of (e.targets ?? [])) if (t.toKey === k) sum += t.carriedReturnUsd
            }
            return sum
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
            // sum the per-target SLICES aimed at this position (pending slices carry
            // toKey===PENDING_TARGET, so they never match a real key — excluded for free).
            let carried = 0
            for (const e of Object.values(s.events)) {
                for (const t of (e.targets ?? [])) if (t.toKey === k) carried += t.carriedReturnUsd
            }
            if (carried >= 0) return null // no carried loss → nothing to recover
            const targetUsd = -carried                                   // e.g. $50 to make up
            const recoveredUsd = Math.max(0, Math.min(activeTotalReturnUsd, targetUsd))
            const remainingUsd = Math.max(0, targetUsd - activeTotalReturnUsd)
            return { carriedReturnUsd: carried, targetUsd, recoveredUsd, remainingUsd, recovered: remainingUsd <= 0 }
        },

        /**
         * SOURCE BREAKDOWN for a target position — "where the loss is carried from".
         * ONE GENERATION BACK only: the direct sources of the exits that fund THIS
         * position. A source's own prior lineage is NOT traversed (every position is a
         * former parent + active child; we show only this child's immediate parents).
         *
         * One row per (exit event × source): the source's pair + category + tokenId, the
         * exit DATE (the event's ts — one rebalance = one exit moment), and THIS target's
         * carried slice of that source = source.realizedReturnUsd × (target.sharePct/100).
         * Sorted newest exit first, so the caller can show the latest inline and roll the
         * rest into a dropdown. Pair/category are parsed from the stored source label
         * ("PHAR/WAVAX #689963") — no live lookup, since a source is a CLOSED position.
         */
        lineageSourcesInto: (s) => (
            chain: ChainKey | string, tokenId: string,
        ): Array<{
            sourceKey: string; tokenId: string; pairLabel: string
            category: PairType | null; categoryLabel: string
            exitTs: number; carriedSliceUsd: number; eventId: string
        }> => {
            const k = posKey(chain, tokenId)
            const out: Array<{
                sourceKey: string; tokenId: string; pairLabel: string
                category: PairType | null; categoryLabel: string
                exitTs: number; carriedSliceUsd: number; eventId: string
            }> = []
            for (const e of Object.values(s.events)) {
                // this target's slice weight within the event (only if a slot points here)
                const tgt = (e.targets ?? []).find((t) => t.toKey === k)
                if (!tgt) continue
                const weight = (tgt.sharePct ?? 100) / 100
                for (const src of (e.sources ?? [])) {
                    // parse "PHAR/WAVAX #689963" → pair "PHAR/WAVAX", tokenId "689963"
                    const hashIdx = src.label.lastIndexOf('#')
                    const pairLabel = (hashIdx >= 0 ? src.label.slice(0, hashIdx) : src.label).trim()
                    const srcTokenId = hashIdx >= 0 ? src.label.slice(hashIdx + 1).trim() : (src.key.split(':')[1] ?? '')
                    const syms = pairLabel.split('/').map((x) => x.trim())
                    const category = (syms.length === 2 && syms[0] && syms[1]) ? classifyPair(syms[0], syms[1]) : null
                    out.push({
                        sourceKey: src.key,
                        tokenId: srcTokenId,
                        pairLabel,
                        category,
                        // SHORT category name only (strip the "(stable/volatile)" gloss —
                        // that definitional bit belongs in the category panel, not busying
                        // up a lineage line). "Correlation (volatile/volatile)" → "Correlation".
                        categoryLabel: category ? pairTypeInfo(category).label.split(' (')[0] : '',
                        exitTs: e.ts,
                        carriedSliceUsd: src.realizedReturnUsd * weight,
                        eventId: e.id,
                    })
                }
            }
            return out.sort((a, b) => b.exitTs - a.exitTs) // newest exit first
        },

        /**
         * Every linked (non-pending) target position with its summed carried debt —
         * one row per target, for the portfolio-wide lineage roll-up. Each row is
         * { key, toLabel, carriedReturnUsd }. The caller pairs these with live total
         * returns to compute recovered-vs-outstanding across all lineages.
         */
        lineagedTargets: (s): { key: string; toLabel: string; carriedReturnUsd: number }[] => {
            const byTarget = new Map<string, { key: string; toLabel: string; carriedReturnUsd: number }>()
            // iterate every event's target SLICES, bucket by the (linked) target key,
            // sum slices — so a position targeted by several exits shows its total debt.
            for (const e of Object.values(s.events)) {
                for (const t of (e.targets ?? [])) {
                    if (t.toKey === PENDING_TARGET) continue
                    const row = byTarget.get(t.toKey) ?? { key: t.toKey, toLabel: t.toLabel, carriedReturnUsd: 0 }
                    row.carriedReturnUsd += t.carriedReturnUsd
                    row.toLabel = t.toLabel // latest label wins
                    byTarget.set(t.toKey, row)
                }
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
                .filter((e) => {
                    const linked = (e.targets ?? []).filter((t) => t.toKey !== PENDING_TARGET)
                    // not orphaned while any slice is still pending (awaiting assignment),
                    // or while any linked target is still a live position. Orphaned only
                    // when every linked target has vanished AND nothing is pending.
                    if (linked.length === 0) return false // all pending → not orphaned, awaiting assignment
                    return linked.every((t) => !livePositionKeys.has(t.toKey))
                })
                .sort((a, b) => b.ts - a.ts),
    },
    actions: {
        /**
         * Record a rebalance. Derives realizedReturnUsd per source and the event's
         * carriedReturnUsd / deployedUsd from the parts, so callers can't desync them.
         * Returns the created event's id.
         */
        record(input: {
            // RECOVERY TARGETS — up to 4 positions to carry the exit's loss (equal split).
            // Each may be a live position OR left pending (not yet minted). Omitting
            // `targets` (or passing an empty list) commits a single fully-pending slot,
            // preserving the legacy "commit now, assign later" flow. Legacy callers may
            // still pass toTokenId/toLabel to mean a single target (converted below).
            targets?: Array<{ toChain: ChainKey | string; toTokenId?: string | null; toLabel: string; toPoolLabel?: string }>
            // legacy single-target inputs (still accepted)
            toChain?: ChainKey | string
            toTokenId?: string | null
            toLabel?: string
            toPoolLabel?: string
            sources: Array<Omit<RebalanceSource, 'realizedReturnUsd'>>
            rolledOverUsd: number
            newCapitalUsd: number
            note?: string
            // when the exit ACTUALLY happened (ms epoch). Exits aren't fetched on-chain
            // (manual commit), so the date is user-set — defaults to now, backdatable for
            // a catch-up commit logged after the fact. This is the "exited {date}" shown
            // on each source line in a target's lineage. (Deferred: auto-detect via the
            // position-manager burn logs, gated on the paid-Alchemy indexer.)
            exitTs?: number
        }): string {
            const sources: RebalanceSource[] = input.sources.map((src) => ({
                ...src,
                realizedReturnUsd: src.principalPnlUsd + src.incomeEarnedUsd,
            }))
            const id = `rb_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
            const carriedTotal = sources.reduce((sum, s) => sum + s.realizedReturnUsd, 0)

            // Resolve the target list. Prefer the new `targets` array; fall back to the
            // legacy single toTokenId/toLabel; if neither, a single fully-pending slot.
            const rawTargets = (input.targets && input.targets.length > 0)
                ? input.targets
                : [{ toChain: input.toChain ?? '', toTokenId: input.toTokenId, toLabel: input.toLabel ?? '', toPoolLabel: input.toPoolLabel }]
            const n = Math.min(4, Math.max(1, rawTargets.length))
            const slice = rawTargets.slice(0, n)
            // EQUAL SPLIT: every target carries 100/N of the loss. The last slice takes
            // the rounding remainder so the slices sum EXACTLY to carriedTotal (no cent
            // lost to N-way division).
            const sharePct = 100 / n
            const perSlice = carriedTotal / n
            const targets: RebalanceTarget[] = slice.map((t, i) => {
                const pending = t.toTokenId == null || t.toTokenId === ''
                const carriedReturnUsd = i === n - 1
                    ? carriedTotal - perSlice * (n - 1) // remainder on the last slice
                    : perSlice
                return {
                    toKey: pending ? PENDING_TARGET : posKey(t.toChain, t.toTokenId as string),
                    toLabel: t.toLabel,
                    toChain: String(t.toChain),
                    toPoolLabel: t.toPoolLabel,
                    sharePct,
                    carriedReturnUsd,
                }
            })

            // DEDUP: re-committing the same staged rebalance (same target pool set + same
            // source set) supersedes earlier FULLY-PENDING commits — the last click is the
            // only valid one. Only fully-pending events are superseded; a partly/fully
            // linked event is a real, distinct rebalance and is left alone.
            const srcSig = [...sources.map((s) => s.key)].sort().join(',')
            const poolSig = [...slice.map((t) => t.toPoolLabel ?? '')].sort().join('|')
            for (const [eid, ev] of Object.entries(this.events)) {
                if (!isFullyPending(ev)) continue
                const evPoolSig = [...(ev.targets ?? []).map((t) => t.toPoolLabel ?? '')].sort().join('|')
                if (evPoolSig !== poolSig) continue
                const evSig = [...ev.sources.map((s) => s.key)].sort().join(',')
                if (evSig === srcSig) delete this.events[eid]
            }

            const event: RebalanceEvent = {
                id,
                ts: input.exitTs ?? Date.now(), // user-set exit date, else now

                targets,
                sources,
                exitTotalUsd: sources.reduce((sum, s) => sum + s.exitUsd, 0),
                rolledOverUsd: input.rolledOverUsd,
                newCapitalUsd: input.newCapitalUsd,
                deployedUsd: input.rolledOverUsd + input.newCapitalUsd,
                carriedReturnUsd: carriedTotal,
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
        assignTarget(id: string, chain: ChainKey | string, tokenId: string, label?: string, slotIndex?: number) {
            const e = this.events[id]
            if (!e || !Array.isArray(e.targets)) return
            // fill a specific pending slot, or the first pending slot when none given.
            const idx = slotIndex != null
                ? slotIndex
                : e.targets.findIndex((t) => t.toKey === PENDING_TARGET)
            const slot = e.targets[idx]
            if (!slot || slot.toKey !== PENDING_TARGET) return
            slot.toKey = posKey(chain, tokenId)
            slot.toChain = String(chain)
            if (label) slot.toLabel = label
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
         * Mark this store's lineage section exported at `stamp` (the combined ledger
         * export, orchestrated by the panel, stamps both stores with one timestamp).
         * Clears hasUnexportedChanges until the next mutation.
         */
        markExported(stamp: string) {
            this.exportedAt = stamp
            try {
                localStorage.setItem(META_KEY, JSON.stringify({
                    exportedAt: stamp, lastMutatedAt: this.lastMutatedAt,
                }))
            } catch { /* ignore */ }
        },
    },
})