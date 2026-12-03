import type { DlmmPosition } from './dlmmService'

/**
 * historyToDlmm — reconstruct `DlmmPosition[]` from a history snapshot's dlmm
 * block, so the app restore populates positionsStore.dlmmPositions (and the
 * dlmmTotalValueUsd / lpSplit getters) read-only from history.
 *
 * Like CL and unlike lending: valueUsd is as-of-sync (price-dominated); the
 * amountX/amountY composition is the durable part. The snapshot carries value +
 * composition + pool metadata the cards read; the raw per-bin balances aren't
 * stored (DlmmBin[]), so binIds is left empty — the DLMM card reads binCount and
 * totals, not the raw bin array, so this renders faithfully.
 *
 * READ-ONLY: a view of the last sync, never live. A real refresh replaces it.
 */

// The dlmm block shape the Pi writes (mirrors snapshot.ts DlmmSnapshotItem).
export interface DlmmSnapshotItem {
    chain: string
    wallet: string
    pool: string
    pairLabel: string
    dex: string
    valueUsd: number
    amountX: number
    amountY: number
    valueXUsd: number | null
    valueYUsd: number | null
    inRange: boolean
    binCount: number
    activeId: number
}

/** Split "symbolX/symbolY" into the two symbols (tolerant of a missing label). */
function splitPair(label: string): [string, string] {
    if (label && label.includes('/')) {
        const [a, b] = label.split('/')
        return [a || '', b || '']
    }
    return [label || '', '']
}

/** One snapshot item → one DlmmPosition for the read-only restore. */
export function dlmmItemToPosition(it: DlmmSnapshotItem): DlmmPosition {
    const [symbolX, symbolY] = splitPair(it.pairLabel)
    return {
        pool: it.pool,
        tokenX: '',
        tokenY: '',
        symbolX,
        symbolY,
        // decimals aren't carried; the card formats amounts that are already in human
        // units (amountX/amountY), so these are display placeholders only.
        decimalsX: 18,
        decimalsY: 18,
        activeId: it.activeId,
        binStep: 0,
        binIds: [], // raw per-bin balances aren't in the snapshot; card reads binCount
        binCount: it.binCount,
        amountX: it.amountX,
        amountY: it.amountY,
        valueXUsd: it.valueXUsd,
        valueYUsd: it.valueYUsd,
        valueUsd: it.valueUsd,
        inRange: it.inRange,
    }
}

/** A snapshot dlmm day's items → DlmmPosition[] for the restore. */
export function historyDayToDlmm(items: DlmmSnapshotItem[]): DlmmPosition[] {
    return items.map(dlmmItemToPosition)
}