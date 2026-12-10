import { useRebalanceStore } from '../stores/rebalanceStore'

/**
 * historyToLineage — seed the rebalanceStore from a history.json `lineage` block,
 * so the history UI (Pi page + in-app restore) shows recovery bars WITHOUT any
 * browser localStorage. Lineage's book of record is the committed lineage.json,
 * which the Pi folds into history.json; this reads it back out.
 *
 * PER-KEY MERGE (not all-or-nothing) — same fix as historyToClaims. The old guard
 * ("seed only if the store is empty") meant a browser with STALE localStorage refused
 * the committed ledger wholesale, so a lineage event that existed only in history.json
 * (committed after that browser's last local write) never surfaced. Now we add only
 * the events the store is MISSING and leave existing ones untouched (local stays
 * authoritative for keys it already holds — never clobber an unexported local event).
 */

// The lineage block shape in history.json (events map + export stamp).
export interface HistoryLineageBlock {
    events?: Record<string, unknown>
    exportedAt?: string | null
}

/**
 * Merge the history lineage block into rebalanceStore.events, adding only keys the
 * store doesn't already have. Existing keys are left as-is.
 */
export function seedLineageFromHistory(block: HistoryLineageBlock | undefined): void {
    if (!block || !block.events || typeof block.events !== 'object') return
    const incoming = block.events as Record<string, unknown>
    if (Object.keys(incoming).length === 0) return
    const store = useRebalanceStore()
    const current = store.events as Record<string, unknown>
    let added = 0
    const merged: Record<string, unknown> = { ...current }
    for (const key of Object.keys(incoming)) {
        if (!(key in merged)) {
            merged[key] = incoming[key]
            added++
        }
    }
    if (added > 0) store.events = merged as typeof store.events
}