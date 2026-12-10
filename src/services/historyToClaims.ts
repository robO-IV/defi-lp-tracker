import { useClaimsStore } from '../stores/claimsStore'

/**
 * historyToClaims — seed the claimsStore from a history.json `claims` block, so the
 * history UI (Pi page + in-app restore) shows claim-aware income WITHOUT any browser
 * localStorage. Mirrors historyToLineage: the committed ledger.json claims section
 * is folded into history.json by the Pi; this reads it back out.
 *
 * PER-KEY MERGE (not all-or-nothing). The old guard — "seed only if the store is
 * empty" — had a real hole: a browser with STALE localStorage (older claims present,
 * store non-empty) refused the committed ledger entirely, so a claim that existed
 * ONLY in history.json (e.g. the first claim ever for a position, made after that
 * browser's last local write) was never surfaced. The live app dodged this because
 * claimsStore.loadAll() already merges fileClaims() with the local cache; the history
 * views relied on this seeder and didn't. Now we fill in any position ledger the
 * store is MISSING, and leave existing ones untouched (local stays authoritative for
 * keys it already holds — never clobber an unexported local claim).
 */

// The claims block shape in history.json: { ledgers: ClaimsMap, exportedAt }.
export interface HistoryClaimsBlock {
    ledgers?: Record<string, unknown>
    exportedAt?: string | null
}

/**
 * Merge the history claims block into claimsStore.claims, adding only keys the store
 * doesn't already have. Existing keys are left as-is (the live/local ledger wins for
 * anything it already tracks). Reassigns the whole map so Pinia/Vue see the change.
 */
export function seedClaimsFromHistory(block: HistoryClaimsBlock | undefined): void {
    if (!block || !block.ledgers || typeof block.ledgers !== 'object') return
    const incoming = block.ledgers as Record<string, unknown>
    if (Object.keys(incoming).length === 0) return
    const store = useClaimsStore()
    const current = store.claims as Record<string, unknown>
    let added = 0
    const merged: Record<string, unknown> = { ...current }
    for (const key of Object.keys(incoming)) {
        if (!(key in merged)) {
            merged[key] = incoming[key]
            added++
        }
    }
    if (added > 0) store.claims = merged as typeof store.claims
}