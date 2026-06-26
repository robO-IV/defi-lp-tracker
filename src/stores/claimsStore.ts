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

type ClaimsMap = Record<string, ClaimLedger> // key = `${chain}:${tokenId}`

function loadAll(): ClaimsMap {
    try {
        const raw = localStorage.getItem(STORAGE_KEY)
        return raw ? (JSON.parse(raw) as ClaimsMap) : {}
    } catch {
        return {}
    }
}

export const useClaimsStore = defineStore('claims', {
    state: () => ({
        claims: loadAll() as ClaimsMap,
    }),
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
            try {
                localStorage.setItem(STORAGE_KEY, JSON.stringify(this.claims))
            } catch {
                /* storage unavailable — in-memory only this session */
            }
        },
    },
})