import { useClaimsStore } from '../stores/claimsStore'

/**
 * historyToClaims — seed the claimsStore from a history.json `claims` block, so the
 * history UI (Pi page + in-app restore) shows claim-aware income WITHOUT any browser
 * localStorage. Mirrors historyToLineage: the committed ledger.json claims section
 * is folded into history.json by the Pi; this reads it back out.
 *
 * Seeds ONLY when the store is empty (a true read-only history context), never
 * overwriting a live/local claims ledger.
 */

// The claims block shape in history.json: { ledgers: ClaimsMap, exportedAt }.
export interface HistoryClaimsBlock {
    ledgers?: Record<string, unknown>
    exportedAt?: string | null
}

/** Seed claimsStore.claims from the history claims block, if the store is empty. */
export function seedClaimsFromHistory(block: HistoryClaimsBlock | undefined): void {
    if (!block || !block.ledgers || typeof block.ledgers !== 'object') return
    const store = useClaimsStore()
    if (Object.keys(store.claims).length > 0) return // never clobber a live ledger
    if (Object.keys(block.ledgers).length === 0) return
    store.claims = block.ledgers as typeof store.claims
}