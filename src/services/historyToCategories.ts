import { useCategoryStore } from '../stores/categoryStore'

/**
 * historyToCategories — seed the categoryStore from a history.json `categories` block,
 * so the history UI (Pi page + in-app restore) weights pair-types using the SAME
 * manual overrides the live app has, with no browser localStorage. Mirrors
 * historyToClaims / historyToLineage exactly, including the PER-KEY MERGE (add only
 * overrides the store is missing; never clobber an un-exported local override). The
 * all-or-nothing "seed only if empty" guard had a real hole — a stale-localStorage
 * browser refused the committed ledger wholesale, so an override that existed only in
 * history.json never surfaced. Per-key merge fixes that class of bug.
 */

// The categories block shape in history.json: { overrides: CategoryMap, exportedAt }.
export interface HistoryCategoriesBlock {
    overrides?: Record<string, unknown>
    exportedAt?: string | null
}

/**
 * Merge the history categories block into categoryStore.overrides, adding only keys
 * the store doesn't already have. Existing keys are left as-is (local override wins
 * for anything it already tracks).
 */
export function seedCategoriesFromHistory(block: HistoryCategoriesBlock | undefined): void {
    if (!block || !block.overrides || typeof block.overrides !== 'object') return
    const incoming = block.overrides as Record<string, unknown>
    if (Object.keys(incoming).length === 0) return
    const store = useCategoryStore()
    const current = store.overrides as Record<string, unknown>
    let added = 0
    const merged: Record<string, unknown> = { ...current }
    for (const key of Object.keys(incoming)) {
        if (!(key in merged)) {
            merged[key] = incoming[key]
            added++
        }
    }
    if (added > 0) store.overrides = merged as typeof store.overrides
}