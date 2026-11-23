/**
 * rebalanceMath — pure phase-2 functions for the rebalance/numeraire framing.
 *
 * Everything here is a PURE function over small explicit inputs (no LPPosition,
 * no store, no Vue). That's deliberate: the SAME math has to run on a LIVE
 * position (in the Planner) and on a REPLAYED daily snapshot row (in the history
 * chart / projection), so it can't depend on either shape. Callers map their
 * data into these inputs.
 *
 * The two axes (Rob's refinement — kept separate on purpose):
 *   - CORRELATION governs divergence loss (IL): how far the two legs move APART.
 *     stable/stable and crypto/crypto are both HIGH-correlation → low IL;
 *     stable/volatile is LOW-correlation → high IL.
 *   - PRINCIPAL DRIFT governs whether denominated net worth moved: the volatile
 *     leg's price in the numeraire, independent of IL.
 * classifyPair() answers the correlation axis (by stablecoin-set membership);
 * the loss functions quantify both.
 */

// ── pair-type classification (correlation axis) ──────────────────────────────

export type PairType = 'cashflow' | 'correlation' | 'safe-yield'

/**
 * Known stablecoins on the chains we track (lowercased SYMBOLS). Membership is
 * the whole classifier: count how many of a pair's two legs are stable.
 *   0 stable  → volatile/volatile → 'correlation'  (drift on purpose, low IL)
 *   1 stable  → stable/volatile   → 'cashflow'      (IL matters most, chop unwanted)
 *   2 stable  → stable/stable     → 'safe-yield'    (negligible IL + drift)
 * Symbol-based (not address) so it's chain-agnostic and matches what the UI
 * already shows. Extend freely — a missing stable just mis-slots one pair, which
 * the per-position override fixes.
 */
export const STABLE_SYMBOLS = new Set<string>([
    'usdc', 'usdc.e', 'usdt', 'usdt.e', 'dai', 'dai.e', 'usdce', 'usdte',
    'frax', 'mim', 'tusd', 'usdp', 'gusd', 'lusd', 'susd', 'usdd', 'ageur',
])

export function isStableSymbol(symbol: string): boolean {
    return STABLE_SYMBOLS.has(symbol.trim().toLowerCase())
}

/** Auto-classify a pair by how many legs are stable. User-overridable upstream. */
export function classifyPair(symbol0: string, symbol1: string): PairType {
    const stables = (isStableSymbol(symbol0) ? 1 : 0) + (isStableSymbol(symbol1) ? 1 : 0)
    if (stables >= 2) return 'safe-yield'
    if (stables === 1) return 'cashflow'
    return 'correlation'
}

/** Human label + one-line consequence framing for a pair type. */
export function pairTypeInfo(t: PairType): { label: string; note: string } {
    switch (t) {
        case 'cashflow':
            return {
                label: 'Cashflow (stable/volatile)',
                note: 'Low correlation — IL matters most here; principal chop is unwanted. Watch the volatile side.',
            }
        case 'correlation':
            return {
                label: 'Correlation (volatile/volatile)',
                note: 'High correlation — low IL; principal drift is on purpose. Measure in one leg to strip the market move.',
            }
        case 'safe-yield':
            return {
                label: 'Safe yield (stable/stable)',
                note: 'High correlation — negligible IL and drift. It is about yield, not divergence.',
            }
    }
}

// ── divergence loss (impermanent loss) ───────────────────────────────────────

/**
 * Full-range impermanent loss vs HODL, as a signed fraction (−0.0083 = −0.83%).
 *   IL = 2√k/(1+k) − 1,   k = currentPairPrice / entryPairPrice
 * k is the ratio of the pair price (token1-per-token0) now vs at entry; the
 * formula is symmetric in k↔1/k, so direction of the move doesn't matter, only
 * magnitude. Always ≤ 0 (equals 0 only at k=1).
 *
 * This is the FULL-RANGE figure, which is the honest FLOOR on IL: a concentrated
 * position's real IL is this amplified (worse) in-range and capped once price
 * exits the range. So any days-to-recover built on this is a BEST case. Returns
 * null for non-positive/invalid k.
 */
export function divergenceLoss(k: number): number | null {
    if (!Number.isFinite(k) || k <= 0) return null
    return (2 * Math.sqrt(k)) / (1 + k) - 1
}

/** Convenience: IL from entry+current pair prices rather than a precomputed k. */
export function divergenceLossFromPrices(
    entryPairPrice: number,
    currentPairPrice: number,
): number | null {
    if (!(entryPairPrice > 0) || !(currentPairPrice > 0)) return null
    return divergenceLoss(currentPairPrice / entryPairPrice)
}

// ── total P&L vs entry capital ───────────────────────────────────────────────

/**
 * All-in P&L: current position value minus deposited capital, in whatever unit
 * both are expressed (USD, or a numeraire — caller decides). Includes market
 * direction AND IL together. Returns absolute and as a fraction of deposited.
 */
export function totalPnl(
    depositedValue: number,
    currentValue: number,
): { abs: number; pct: number | null } {
    const abs = currentValue - depositedValue
    const pct = depositedValue > 0 ? abs / depositedValue : null
    return { abs, pct }
}

/**
 * Split a total P&L into the AMM part (IL) and the market/direction part, so the
 * UI can say "how much of my loss is the LP mechanism vs the market move". Given
 * total P&L fraction and the IL fraction (both signed, vs entry capital), the
 * residual is the directional component. All as fractions of deposited capital.
 */
export function pnlAttribution(
    totalPnlPct: number | null,
    ilPct: number | null,
): { il: number | null; directional: number | null } {
    if (totalPnlPct == null) return { il: ilPct, directional: null }
    if (ilPct == null) return { il: null, directional: totalPnlPct }
    return { il: ilPct, directional: totalPnlPct - ilPct }
}

// ── days to recover (the payoff metric) ──────────────────────────────────────

/**
 * How long the new position's fee earnings take to earn back a loss.
 *   days = loss / (positionValue × realizedApr / 365)
 * `loss` is a POSITIVE magnitude in the same unit as positionValue (USD or
 * numeraire). `realizedApr` is a fraction (0.40 = 40%), ideally the REALIZED
 * fee-yield APR (Pharaoh kingdom indexer), not the base-tier estimate.
 * Returns null when there's nothing to recover (loss ≤ 0) or no yield to do it.
 */
export function daysToRecover(
    loss: number,
    positionValue: number,
    realizedApr: number,
): number | null {
    if (!(loss > 0)) return null // nothing to recover (or a gain)
    if (!(positionValue > 0) || !(realizedApr > 0)) return null
    const dailyEarn = (positionValue * realizedApr) / 365
    if (!(dailyEarn > 0)) return null
    return loss / dailyEarn
}

/** Format days-to-recover compactly: days under 2 weeks, else weeks, else months. */
export function fmtRecoverTime(days: number | null): string {
    if (days == null) return '—'
    if (days < 14) return `${days.toFixed(days < 3 ? 1 : 0)} days`
    if (days < 90) return `${(days / 7).toFixed(1)} weeks`
    return `${(days / 30).toFixed(1)} months`
}