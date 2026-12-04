import { defineStore } from 'pinia'
import type { ChainKey } from '../config/contracts'

/**
 * Manual claimed-fee ledger, centralized.
 *
 * Each position (keyed `chain:tokenId`) has a list of dated USD entries the user
 * logged. We ALSO snapshot a human label (pair + tokenId) per ledger so an entry
 * stays recognizable even if the position later disappears from the wallet
 * (orphan flagging — see ROADMAP). Persisted to localStorage as one blob.
 */

export interface ClaimEntry {
    ts: number
    usd: number
}

export interface ClaimLedger {
    entries: ClaimEntry[]
    label: string // snapshot, e.g. "p33/USDC #274906" — survives position removal
}

const STORAGE_KEY = 'lp:claims:v2' // v2: centralized blob (v1 was per-card keys)
const META_KEY = 'lp:claims:meta:v1' // exportedAt / lastMutatedAt cache

type ClaimsMap = Record<string, ClaimLedger> // key = `${chain}:${tokenId}`

// ── SOURCE OF TRUTH: ledger.json claims section (committed), NOT localStorage ──
// Same model as rebalanceStore's lineage: the committed file is the base, the
// localStorage blob is a liveness/offline cache of edits since the last export.
// The shared ledgerFile helper reads ledger.json's claims section.
import { fileClaims, fileExportedAt } from '../services/ledgerFile'

interface ClaimsMeta { exportedAt: string | null; lastMutatedAt: string | null }

function cacheClaims(): ClaimsMap {
    try {
        const raw = localStorage.getItem(STORAGE_KEY)
        return raw ? (JSON.parse(raw) as ClaimsMap) : {}
    } catch {
        return {}
    }
}
function loadMeta(): ClaimsMeta {
    try {
        const raw = localStorage.getItem(META_KEY)
        if (raw) return JSON.parse(raw) as ClaimsMeta
    } catch { /* ignore */ }
    return { exportedAt: fileExportedAt(), lastMutatedAt: null }
}
// committed file (base) overlaid with the cache (un-exported edits win per key).
function loadAll(): ClaimsMap {
    return { ...(fileClaims() as ClaimsMap), ...cacheClaims() }
}

export const useClaimsStore = defineStore('claims', {
    state: () => {
        const meta = loadMeta()
        return {
            claims: loadAll() as ClaimsMap,
            exportedAt: meta.exportedAt as string | null,
            lastMutatedAt: meta.lastMutatedAt as string | null,
        }
    },
    getters: {
        /** All entries for a position. */
        entriesFor: (s) => (chain: ChainKey, tokenId: string): ClaimEntry[] =>
            s.claims[`${chain}:${tokenId}`]?.entries ?? [],
        /** Sum of logged claims (USD) for a position; negatives reduce it. */
        totalFor: (s) => (chain: ChainKey, tokenId: string): number =>
            (s.claims[`${chain}:${tokenId}`]?.entries ?? []).reduce((sum, e) => sum + e.usd, 0),
        /** Grand total of all logged claims across every position (for the summary strip). */
        grandTotal: (s): number =>
            Object.values(s.claims).reduce(
                (sum, ledger) => sum + ledger.entries.reduce((a, e) => a + e.usd, 0),
                0,
            ),

        /** True when claims have edits newer than the last export (needs committing). */
        hasUnexportedChanges: (s): boolean => {
            if (!s.lastMutatedAt) return false
            if (!s.exportedAt) return Object.keys(s.claims).length > 0
            return new Date(s.lastMutatedAt).getTime() > new Date(s.exportedAt).getTime()
        },
        /**
 * Orphaned ledgers: claim entries whose chain:tokenId no longer matches any
 * live position. Pass the current positions' keys to compare against.
 * Returns flat entries with their month + label, for grouped display/cleanup.
 */
        orphanedEntries: (s) => (livePositionKeys: Set<string>) => {
            const out: { key: string; index: number; ts: number; usd: number; label: string }[] = []
            for (const [key, ledger] of Object.entries(s.claims)) {
                if (livePositionKeys.has(key)) continue // position still live — not orphaned
                ledger.entries.forEach((e, index) => {
                    out.push({ key, index, ts: e.ts, usd: e.usd, label: ledger.label })
                })
            }
            return out
        },
    },
    actions: {
        addEntry(chain: ChainKey, tokenId: string, usd: number, label: string) {
            const key = `${chain}:${tokenId}`
            if (!this.claims[key]) this.claims[key] = { entries: [], label }
            else this.claims[key].label = label // refresh snapshot in case symbols resolved later
            this.claims[key].entries.push({ ts: Date.now(), usd })
            this.persist()
        },
        deleteEntry(chain: ChainKey, tokenId: string, index: number) {
            const key = `${chain}:${tokenId}`
            this.claims[key]?.entries.splice(index, 1)
            // drop the ledger entirely if it's now empty
            if (this.claims[key] && this.claims[key].entries.length === 0) delete this.claims[key]
            this.persist()
        },
        clearAll() {
            this.claims = {}
            this.persist()
        },
        persist() {
            this.lastMutatedAt = new Date().toISOString()
            try {
                localStorage.setItem(STORAGE_KEY, JSON.stringify(this.claims))
                localStorage.setItem(META_KEY, JSON.stringify({
                    exportedAt: this.exportedAt, lastMutatedAt: this.lastMutatedAt,
                }))
            } catch {
                /* storage unavailable — in-memory only this session */
            }
        },

        /** Mark claims exported at `stamp` (combined ledger export stamps both stores). */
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