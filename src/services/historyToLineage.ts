import { useRebalanceStore } from '../stores/rebalanceStore'

/**
 * historyToLineage — seed the rebalanceStore from a history.json `lineage` block,
 * so the history UI (Pi page + in-app restore) shows recovery bars WITHOUT any
 * browser localStorage. Lineage's book of record is the committed lineage.json,
 * which the Pi folds into history.json; this reads it back out.
 *
 * It fills the store ONLY when the store is otherwise empty (a true read-only
 * history context — the Pi page, or an app with no local ledger). It never
 * overwrites a live/local ledger, so a normal in-app session keeps its own events.
 */

// The lineage block shape in history.json (events map + export stamp).
export interface HistoryLineageBlock {
    events?: Record<string, unknown>
    exportedAt?: string | null
}

/** Seed rebalanceStore.events from the history lineage block, if the store is empty. */
export function seedLineageFromHistory(block: HistoryLineageBlock | undefined): void {
    if (!block || !block.events || typeof block.events !== 'object') return
    const store = useRebalanceStore()
    // only seed a genuinely empty store — never clobber a live/local ledger
    if (Object.keys(store.events).length > 0) return
    const count = Object.keys(block.events).length
    if (count === 0) return
    // the events are the same RebalanceEvent shape the store holds; assign directly.
    // Cast through unknown since the history JSON is loosely typed at the boundary.
    store.events = block.events as typeof store.events
}