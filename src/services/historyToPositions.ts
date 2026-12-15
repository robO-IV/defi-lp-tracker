import type { ChainKey } from '../config/contracts'
import type { Dex, LPPosition, GaugeRewardUsd, PositionStatus } from '../types/positions'
import type { ObserveItem } from '../stores/positionHistoryStore'

/**
 * historyToPositions — reconstruct `LPPosition[]` from a history snapshot's
 * `ObserveItem[]` (the latest day), so the FULL app UI (LPPositionCard, pair
 * strategies, SummaryPanel) can render read-only from history when there's no
 * live data — the in-app restore/fallback.
 *
 * WHY THIS IS SAFE / FAITHFUL
 * The live cards were audited: LPPositionCard reads ZERO raw on-chain fields —
 * no `liquidity`, `sqrtPriceX96`, or `feeGrowth*`. It renders entirely from the
 * DERIVED USD/display fields (value, principal, fees.totalUsd, ticks, token
 * symbols, pool.currentTick, feeTier, entry/current splits, roiPct, status,
 * rewards.usd). Every one of those is in the snapshot (or omittable). So the
 * raw bigint fields are filled with 0n placeholders the UI never reads, and the
 * derived fields carry the REAL history numbers. The card renders identically
 * to live — minus the refresh button.
 *
 * WHAT THE SNAPSHOT CAN'T CARRY (and how we fill it)
 *  - token addresses / decimals, pool address, feeTier: not in ObserveItem.
 *    Symbols come from `pairLabel` ("T0/T1"); decimals default to 18, feeTier 0,
 *    addresses ''. These only affect token-amount FORMATTING and a fee-tier
 *    label — never a dollar figure.
 *  - raw uncollected token amounts: not carried. Set to 0; the USD total
 *    (fees.totalUsd) is what the card actually sums.
 *  - gauge rewards detail: only the USD total (unclaimedEmissionsUsd) is carried.
 *    Synthesized as a single reward row with that `usd` so APR/total-return math
 *    is exact; its token/amount label is cosmetic (reads as a bare symbol).
 *
 * This reconstruction is for DISPLAY/restore only. It must never be fed back
 * into a persistence or rebalance path as if it were a freshly-enriched live
 * position (the bigints are fake). The fallback is strictly read-only.
 */

/** Split a "T0/T1" pair label into two symbols; tolerant of a missing label. */
function splitPair(label: string | undefined, id: string): [string, string] {
    if (label && label.includes('/')) {
        const [a, b] = label.split('/')
        return [a || `#${id}`, b || '']
    }
    return [label || `#${id}`, '']
}

/** One ObserveItem → one LPPosition good enough for the read-only UI. */
export function observeItemToPosition(it: ObserveItem): LPPosition {
    const [sym0, sym1] = splitPair(it.pairLabel, it.id)
    const dex: Dex = it.dex === 'uniswap-v3' || it.dex === 'pharaoh-cl' ? it.dex : 'pharaoh-cl'
    const chain = it.chain as ChainKey

    const principalUsd = it.principalUsd ?? null
    const currentValueUsd = it.valueUsd
    const feesTotalUsd = it.unclaimedFeesUsd
    const emissionsUsd = it.unclaimedEmissionsUsd ?? 0

    // roiPct mirrors the live field: fees.totalUsd / principalUsd, as a percentage.
    const roiPct = principalUsd != null && principalUsd > 0 ? (feesTotalUsd / principalUsd) * 100 : null

    // status: 'closed' never appears in a snapshot (the Pi drops closed positions),
    // so a reconstructed position is in- or out-of-range per the snapshot flag.
    const status: PositionStatus = it.inRange ? 'in-range' : 'out-of-range'

    // rewards: carry only the USD total (what the card's math reads). Synthesize a
    // single row so `rewards.length > 0` is true when there are emissions.
    const rewards: GaugeRewardUsd[] =
        emissionsUsd > 0 ? [{ token: '', symbol: 'rewards', amount: 0, usd: emissionsUsd }] : []

    return {
        id: it.id,
        dex,
        chain,
        owner: '',
        pool: {
            address: '',
            // token addresses from the Pi snapshot (baked into history items) — these let the
            // correlation lookup build the right pairKey on a restored position. Without them
            // the key is ":::" and the Pi's baked correlation scores are never read → "no data".
            token0: { address: it.token0Address ?? '', symbol: sym0, decimals: 18 },
            token1: { address: it.token1Address ?? '', symbol: sym1, decimals: 18 },
            feeTier: 0,
            currentTick: it.currentTick ?? 0,
            // bigint placeholders — the UI never reads these
            sqrtPriceX96: 0n,
            feeGrowthGlobal0X128: 0n,
            feeGrowthGlobal1X128: 0n,
        },
        // range edges from the snapshot (added for the price bar). Real ticks are what
        // let PairRangeBar position + make each per-NFT row clickable to expand its
        // card — with 0/0 placeholders the restored pair wouldn't expand. Fall back to
        // 0 only for pre-tick snapshots (older history), which read flat.
        tickLower: it.tickLower ?? 0,
        tickUpper: it.tickUpper ?? 0,
        liquidity: 0n,
        feeGrowthInside0LastX128: 0n,
        feeGrowthInside1LastX128: 0n,
        depositedToken0: it.depositedToken0 ?? 0,
        depositedToken1: it.depositedToken1 ?? 0,
        entryValue0Usd: it.entryValue0Usd ?? null,
        entryValue1Usd: it.entryValue1Usd ?? null,
        currentValue0Usd: it.currentValue0Usd ?? null,
        currentValue1Usd: it.currentValue1Usd ?? null,
        createdAtTimestamp: it.createdAtTs,
        createdAtBlock: 0,
        rewards,
        principalUsd,
        currentValueUsd,
        fees: {
            collectedToken0: 0,
            collectedToken1: 0,
            uncollectedToken0: 0,
            uncollectedToken1: 0,
            totalUsd: feesTotalUsd,
            manualClaimedUsd: null,
        },
        roiPct,
        status,
    }
}

/** Latest day's items → LPPosition[] for the read-only restore UI. */
export function historyDayToPositions(items: ObserveItem[]): LPPosition[] {
    return items.map(observeItemToPosition)
}