import type { BenqiPositionUsd } from '../stores/lendingStore'
import type { AaveAccount, AaveReserve } from '../services/aaveService'

/**
 * historyToLending — reconstruct the lendingStore's shapes from a history
 * snapshot's lending block, so the app's Lending & borrowing tab renders
 * read-only on restore (not just the Pi light view).
 *
 * UNLIKE LP: lending's underlying token QUANTITIES are stored in the snapshot
 * and reconstructed EXACTLY (they don't drift the way LP value does). The USD is
 * as-of-sync and may be stale on restore; the amounts are the durable truth.
 * This is why lending and LP are treated differently — see the snapshot's
 * LendingSnapshotItem note.
 *
 * READ-ONLY. These rows are a view of the last sync, never a live refresh —
 * a real lending refresh replaces them wholesale.
 */

// The lending block shape the Pi writes (mirrors snapshot.ts LendingSnapshotItem).
export interface LendingSnapshotItem {
    chain: string
    protocol: string
    wallet: string
    asset: string
    suppliedUnderlying: number
    borrowedUnderlying: number
    suppliedUsd: number
    borrowedUsd: number
    netUsd: number
    utilizationPct: number
    isCollateral: boolean
    healthFactor: number | null
    aprSupply: number | null
    aprBorrow: number | null
}

export interface RestoredLending {
    benqi: BenqiPositionUsd[]
    aave: AaveAccount | null
    aaveReserves: AaveReserve[]
}

/** Map a snapshot lending block → the lendingStore's benqi / aave / reserves. */
export function historyToLending(items: LendingSnapshotItem[]): RestoredLending {
    const benqi: BenqiPositionUsd[] = []
    const aaveReserves: AaveReserve[] = []

    for (const it of items) {
        if (it.protocol === 'benqi') {
            // BenqiPositionUsd extends BenqiPosition — fill the full shape. qiToken /
            // underlyingAddress aren't in the snapshot; the panel reads symbol +
            // amounts + USD + rates, so empty addresses are harmless placeholders.
            benqi.push({
                symbol: it.asset,
                qiToken: '',
                underlyingAddress: '',
                underlyingDecimals: 18,
                suppliedUnderlying: it.suppliedUnderlying,
                borrowedUnderlying: it.borrowedUnderlying,
                supplyApyPct: (it.aprSupply ?? 0) * 100,
                borrowAprPct: (it.aprBorrow ?? 0) * 100,
                utilizationPct: it.utilizationPct,
                suppliedUsd: it.suppliedUsd,
                borrowedUsd: it.borrowedUsd,
            })
        } else if (it.protocol === 'aave-v3') {
            aaveReserves.push({
                symbol: it.asset,
                asset: '', // underlying address not carried; the panel keys on symbol
                suppliedUnderlying: it.suppliedUnderlying,
                borrowedUnderlying: it.borrowedUnderlying,
                supplyApyPct: (it.aprSupply ?? 0) * 100,
                borrowAprPct: (it.aprBorrow ?? 0) * 100,
                utilizationPct: it.utilizationPct,
                isCollateral: it.isCollateral,
                suppliedUsd: it.suppliedUsd,
                borrowedUsd: it.borrowedUsd,
            })
        }
    }

    // roll the Aave reserves up into an account total (what the tab's header reads).
    // HF comes from whichever reserve carried the account-wide figure (debt rows).
    let aave: AaveAccount | null = null
    if (aaveReserves.length) {
        const suppliedUsd = aaveReserves.reduce((s, r) => s + (r.suppliedUsd ?? 0), 0)
        const borrowedUsd = aaveReserves.reduce((s, r) => s + (r.borrowedUsd ?? 0), 0)
        const hfItem = items.find((i) => i.protocol === 'aave-v3' && i.healthFactor != null)
        aave = {
            suppliedUsd,
            borrowedUsd,
            // these three aren't carried in the snapshot — not shown on restore, so 0 is
            // a safe placeholder (the tab reads supplied/borrowed/HF primarily).
            availableBorrowsUsd: 0,
            liquidationThresholdPct: 0,
            maxLtvPct: 0,
            healthFactor: hfItem?.healthFactor ?? null,
        }
    }

    return { benqi, aave, aaveReserves }
}