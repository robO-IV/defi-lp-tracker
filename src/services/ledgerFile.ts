/**
 * ledgerFile — the committed book of record for BOTH lineage and claims.
 *
 * pi-fetcher/ledger.json is the single source of truth:
 *   { lineage: RebalanceMap, claims: ClaimsMap, exportedAt: string | null }
 *
 * localStorage (in each store) is only a liveness/offline cache layered on top.
 * This module reads the committed file so rebalanceStore + claimsStore share one
 * base, and the export writes both sections together. (The earlier standalone
 * lineage.json has been retired — ledger.json fully supersedes it.)
 */
import ledgerJson from '../../pi-fetcher/ledger.json'

type AnyMap = Record<string, unknown>

interface LedgerShape {
    lineage?: AnyMap
    claims?: AnyMap
    categories?: AnyMap
    exportedAt?: string | null
}

function asMap(v: unknown): AnyMap {
    return v && typeof v === 'object' ? (v as AnyMap) : {}
}

/** Committed lineage events (ledger.json.lineage). */
export function fileLineage(): AnyMap {
    return asMap((ledgerJson as LedgerShape).lineage)
}

/** Committed claims ledgers (ledger.json.claims). */
export function fileClaims(): AnyMap {
    return asMap((ledgerJson as LedgerShape).claims)
}

/** Committed pair-type category overrides (ledger.json.categories). Map of
 *  `chain:tokenId` → PairType. Absent in older ledgers → empty (auto-classify wins). */
export function fileCategories(): AnyMap {
    return asMap((ledgerJson as LedgerShape).categories)
}

/** Committed export stamp (ledger.json.exportedAt). */
export function fileExportedAt(): string | null {
    const e = (ledgerJson as LedgerShape).exportedAt
    return typeof e === 'string' ? e : null
}