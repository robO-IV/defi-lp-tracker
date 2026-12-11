import { defineStore } from 'pinia'
import type { ChainKey } from '../config/contracts'
import { classifyPair, type PairType } from '../services/rebalanceMath'

/**
 * Pair-type category OVERRIDES, centralized.
 *
 * Every LP position has an auto-inferred pair type (safe-yield / cashflow /
 * correlation) from classifyPair(sym0, sym1) in rebalanceMath — the same classifier
 * the Planner uses. That inference is right most of the time but mis-slots some pairs
 * (a stable not in STABLE_SYMBOLS, or a pair the user treats differently). This store
 * holds ONLY the manual overrides, keyed `chain:tokenId`; a position with no override
 * falls through to the auto classification, so the store stays tiny.
 *
 * Persistence mirrors claimsStore exactly: the committed ledger.json `categories`
 * section is the base, localStorage is a liveness/offline cache of un-exported edits,
 * and the combined ledger export stamps this store alongside lineage + claims. That's
 * what keeps the live app and the history-restore view in agreement.
 */

export type { PairType }

const STORAGE_KEY = 'lp:categories:v1'
const META_KEY = 'lp:categories:meta:v1'

// override map: key = `${chain}:${tokenId}` → PairType. A label snapshot rides along
// so an override stays recognizable if the position later disappears from the wallet.
export interface CategoryOverride {
    type: PairType
    label: string
}
type CategoryMap = Record<string, CategoryOverride>

import { fileCategories, fileExportedAt } from '../services/ledgerFile'

interface CategoryMeta { exportedAt: string | null; lastMutatedAt: string | null }

function cacheCategories(): CategoryMap {
    try {
        const raw = localStorage.getItem(STORAGE_KEY)
        return raw ? (JSON.parse(raw) as CategoryMap) : {}
    } catch {
        return {}
    }
}
function loadMeta(): CategoryMeta {
    try {
        const raw = localStorage.getItem(META_KEY)
        if (raw) return JSON.parse(raw) as CategoryMeta
    } catch { /* ignore */ }
    return { exportedAt: fileExportedAt(), lastMutatedAt: null }
}
// committed file (base) overlaid with the cache (un-exported edits win per key)
function loadAll(): CategoryMap {
    return { ...(fileCategories() as CategoryMap), ...cacheCategories() }
}

export const useCategoryStore = defineStore('categories', {
    state: () => {
        const meta = loadMeta()
        return {
            overrides: loadAll() as CategoryMap,
            exportedAt: meta.exportedAt as string | null,
            lastMutatedAt: meta.lastMutatedAt as string | null,
        }
    },
    getters: {
        /** The manual override for a position, if any (else null → auto-classify). */
        overrideFor: (s) => (chain: ChainKey, tokenId: string): PairType | null =>
            s.overrides[`${chain}:${tokenId}`]?.type ?? null,

        /**
         * The EFFECTIVE pair type for a position: the manual override if set, else the
         * auto classification from its two symbols. This is the ONE call every surface
         * uses, so live + history always agree on a position's category.
         */
        categoryFor: (s) => (chain: ChainKey, tokenId: string, symbol0: string, symbol1: string): PairType =>
            s.overrides[`${chain}:${tokenId}`]?.type ?? classifyPair(symbol0, symbol1),

        /** True when a position's category is a manual override (not the auto value). */
        isOverridden: (s) => (chain: ChainKey, tokenId: string): boolean =>
            `${chain}:${tokenId}` in s.overrides,

        /** True when there are edits newer than the last export (needs committing). */
        hasUnexportedChanges: (s): boolean => {
            if (!s.lastMutatedAt) return false
            if (!s.exportedAt) return Object.keys(s.overrides).length > 0
            return new Date(s.lastMutatedAt).getTime() > new Date(s.exportedAt).getTime()
        },
    },
    actions: {
        /** Set (or replace) a position's manual category override. */
        setOverride(chain: ChainKey, tokenId: string, type: PairType, label: string) {
            this.overrides[`${chain}:${tokenId}`] = { type, label }
            this.persist()
        },
        /** Remove a position's override — it reverts to auto-classification. */
        clearOverride(chain: ChainKey, tokenId: string) {
            delete this.overrides[`${chain}:${tokenId}`]
            this.persist()
        },
        clearAll() {
            this.overrides = {}
            this.persist()
        },
        persist() {
            this.lastMutatedAt = new Date().toISOString()
            try {
                localStorage.setItem(STORAGE_KEY, JSON.stringify(this.overrides))
                localStorage.setItem(META_KEY, JSON.stringify({
                    exportedAt: this.exportedAt, lastMutatedAt: this.lastMutatedAt,
                }))
            } catch {
                /* storage unavailable — in-memory only this session */
            }
        },
        /** Mark categories exported at `stamp` (combined ledger export stamps all stores). */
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