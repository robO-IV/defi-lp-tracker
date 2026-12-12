/**
 * Shared forecast-label formatting, so every surface that projects a breakeven /
 * recovery date reads IDENTICALLY — the single-position chart, the position card, the
 * pair summary, the pair chart, and the expanded chart.
 *
 * Uniform shape (Rob's call): "~Mon 'YY · ~Nd" — the projected DATE first (with a
 * two-digit 'YY, because recoveries routinely run past a year), then the duration. The
 * date is the headline; the duration is the context beside it.
 */

const DAY = 86400

/** "Mar '27" — month + two-digit year, UTC. */
export function fmtMonthYear(tsSec: number): string {
    const d = new Date(tsSec * 1000)
    const mon = d.toLocaleDateString('en-US', { month: 'short', timeZone: 'UTC' })
    const yy = String(d.getUTCFullYear()).slice(-2)
    return `${mon} '${yy}`
}

/** Duration half: "~12d" / "~3mo" / "~1.4y". Empty for non-positive/huge spans. */
export function fmtDuration(days: number): string {
    if (!Number.isFinite(days) || days <= 0) return ''
    if (days > 3650) return '10y+'
    if (days >= 365) return `~${(days / 365).toFixed(1)}y`
    if (days >= 60) return `~${Math.round(days / 30)}mo`
    return `~${Math.round(days)}d`
}

/**
 * The uniform combined label: "~Mon 'YY · ~Nd".
 *   daysFromNow — projected days until the target is reached (from nowTsSec).
 *   nowTsSec    — the anchor (usually the last history timestamp), in seconds.
 * Returns '' when the projection can't resolve (flat/negative yield, or beyond horizon).
 */
export function fmtBreakevenLabel(daysFromNow: number | null, nowTsSec: number): string {
    if (daysFromNow == null || !Number.isFinite(daysFromNow)) return ''
    if (daysFromNow <= 0) return 'now'
    if (daysFromNow > 3650) return '' // beyond the forecast horizon → no absurd date
    const date = fmtMonthYear(nowTsSec + daysFromNow * DAY)
    const dur = fmtDuration(daysFromNow)
    return dur ? `${date} · ${dur}` : date
}

/**
 * Convenience: days-to-target from a USD gap and an annual run-rate (USD/yr). Returns
 * null when the gap is already closed or there's no positive run-rate to close it.
 */
export function daysToClose(gapUsd: number, annualRunRateUsd: number): number | null {
    if (gapUsd <= 0) return 0
    if (annualRunRateUsd <= 0) return null
    return gapUsd / (annualRunRateUsd / 365)
}