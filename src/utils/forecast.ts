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

// ── OBSERVED income rate (the single, ungated rate source) ───────────────────────────────────
//
// One place that turns a series of PER-DAY income totals into a rate, so every surface that
// reports or projects income agrees to the dollar: the breakeven ETA, the income-rate chips,
// and (coming) the aggregated-APR of merged positions. This is the OBSERVED trend — what the
// position/pair/category HAS actually earned over the window — and is deliberately UNGATED
// (unlike the store's runRateFor, which gates on the in-range unlock for forward PROJECTION).
//
// The two rates are different ON PURPOSE and that split is now explicit:
//   • observedIncomeRate()  → "at the rate it has actually earned" → breakeven, APR. Ungated.
//   • store runRateFor()    → "proven-active positions projected forward" → the projection ray.
//                             Keep its unlock as a DISPLAY gate; when shown, prefer this source.
//
// `dayTotals` is one non-negative number per day (max(0, Δcumulative-income)); `window` is the
// trailing day count to average (<=0 or >=length means the whole series). Returns null when
// there isn't enough signal (no days, or a flat/zero trend).
export interface ObservedRate { perDay: number; perMonth: number; perYear: number; days: number }

export function observedIncomeRate(dayTotals: number[], window = 0): ObservedRate | null {
    const n = dayTotals.length
    if (n === 0) return null
    const w = window > 0 && window < n ? window : n
    const start = n - w
    let sum = 0, days = 0
    for (let i = start; i < n; i++) { sum += dayTotals[i]; days++ }
    if (days === 0) return null
    const perDay = sum / days
    if (!(perDay > 0)) return null
    return { perDay, perMonth: perDay * 30, perYear: perDay * 365, days }
}

/**
 * The observed ANNUAL rate from day totals, trying progressively longer trailing windows and
 * falling back to the whole series — the exact precedence breakeven/APR should use. Returns
 * null when no window yields a positive rate. Convenience over observedIncomeRate().
 */
export function observedAnnualUsd(dayTotals: number[], windows: number[] = [30, 14]): number | null {
    for (const w of windows) {
        const r = observedIncomeRate(dayTotals, w)
        if (r) return r.perYear
    }
    const whole = observedIncomeRate(dayTotals)
    return whole ? whole.perYear : null
}