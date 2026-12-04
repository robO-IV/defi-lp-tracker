/**
 * ledgerFile — the committed book of record for BOTH lineage and claims.
 *
 * pi-fetcher/ledger.json is the single source of truth:
 *   { lineage: RebalanceMap, claims: ClaimsMap, exportedAt: string | null }
 *
 * localStorage (in each store) is only a liveness/offline cache layered on top.
 * This module reads the committed file so rebalanceStore + claimsStore share one
 * base, and the export writes both sections together.
 *
 * MIGRATION: ledger.json supersedes the earlier standalone lineage.json. While
 * ledger.json's lineage section is empty, we FALL BACK to the old lineage.json so
 * a repo mid-migration doesn't lose its committed lineage. Claims had no committed
 * file before (localStorage only), so they migrate from the store's cache on first
 * export. Both are imported statically (Vite resolves JSON at build time).
 */
import ledgerJson from '../../pi-fetcher/ledger.json'
import legacyLineageJson from '../../pi-fetcher/lineage.json'

type AnyMap = Record<string, unknown>

interface LedgerShape {
    lineage?: AnyMap
    claims?: AnyMap
    exportedAt?: string | null
}

function asMap(v: unknown): AnyMap {
    return v && typeof v === 'object' ? (v as AnyMap) : {}
}

/** Committed lineage events (ledger.json.lineage, else legacy lineage.json.events). */
export function fileLineage(): AnyMap {
    const l = asMap((ledgerJson as LedgerShape).lineage)
    if (Object.keys(l).length > 0) return l
    // migration fallback: the old standalone lineage.json
    const legacy = asMap((legacyLineageJson as { events?: AnyMap }).events)
    return legacy
}

/** Committed claims ledgers (ledger.json.claims). */
export function fileClaims(): AnyMap {
    return asMap((ledgerJson as LedgerShape).claims)
}

/** Committed export stamp (ledger.json.exportedAt, else legacy lineage.json.exportedAt). */
export function fileExportedAt(): string | null {
    const e = (ledgerJson as LedgerShape).exportedAt
    if (typeof e === 'string') return e
    const legacy = (legacyLineageJson as { exportedAt?: string | null }).exportedAt
    return typeof legacy === 'string' ? legacy : null
}