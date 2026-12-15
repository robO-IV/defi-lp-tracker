<script setup lang="ts">
import { computed, ref } from 'vue'
import { useClaimsStore } from '../stores/claimsStore'
import { useRebalanceStore } from '../stores/rebalanceStore'
import { useCategoryStore } from '../stores/categoryStore'
import { pairTypeInfo, type PairType } from '../services/rebalanceMath'
import type { LPPosition } from '../types/positions'
import { tickToPrice } from '../services/positionCalculator'
import { fmtBreakevenLabel } from '../utils/forecast'

import { usePositionHistoryStore } from '../stores/positionHistoryStore'
import Sparkline from './Sparkline.vue'
import PositionHistoryModal from './PositionHistoryModal.vue'
const history = usePositionHistoryStore()

// self-contained history modal, opened by the sparkline click
const showHistory = ref(false)

// ── in-context history sparkline (GATED like heat) ──
// Shows only once the position is UNLOCKED (≥2 in-range days in 7d) — the same
// gate heat uses to "prove it can earn." Before that: a quiet one-line note, no
// misleading flat line. The band is clickable to open the fuller history chart.
const heat = computed(() => history.heatState(p.value.chain, p.value.id))
const sparkSnaps = computed(() => {
  const rec = history.recordFor(p.value.chain, p.value.id)
  return rec ? [...(rec.snapshots ?? [])].sort((a, b) => a.ts - b.ts) : []
})
const sparkShown = computed(() => heat.value.unlocked && sparkSnaps.value.length >= 2)
const sparkValues = computed(() => sparkSnaps.value.map((s) => s.valueUsd))
const sparkInRange = computed(() => sparkSnaps.value.map((s) => s.inRange))
// one reported fact beside the line: in-range days + value change over the log
const sparkFact = computed(() => {
  const s = sparkSnaps.value
  if (s.length < 2) return ''
  const days = s.length
  const inRangeDays = s.filter((x) => x.inRange).length
  const first = s[0].valueUsd, last = s[s.length - 1].valueUsd
  const chg = first > 0 ? ((last - first) / first) * 100 : null
  const chgStr = chg == null ? '' : ` · ${chg >= 0 ? '+' : ''}${chg.toFixed(1)}% value ${days}d`
  return `In range ${inRangeDays}/${days} days${chgStr}`
})

// ── truncated pool address + copy (format matches PoolDiscovery) ──
const addrShort = computed(() => {
  const a = p.value.pool.address
  return a ? `${a.slice(0, 6)}…${a.slice(-4)}` : ''
})
const copied = ref(false)
async function copyAddress() {
  try {
    await navigator.clipboard.writeText(p.value.pool.address)
    copied.value = true
    setTimeout(() => { copied.value = false }, 1200)
  } catch {
    /* clipboard unavailable (insecure context / denied) — no-op */
  }
}

// $/tick capital density (concentration as a number)
const densityPerTick = computed(() => {
  const span = p.value.tickUpper - p.value.tickLower
  if (span <= 0 || p.value.currentValueUsd == null) return null
  return p.value.currentValueUsd / span
})

// annualized fee APR (true swap fees ÷ principal ÷ age). Uses ONLY fees.totalUsd
// (unclaimed swap fees). Manually-logged claims are NOT added here: a claim carries
// no fee/emission kind, and folding harvests in made an emissions-only pool's PHAR
// harvest read as fee APR. Claims are tracked as realized income (realizedIncomeUsd),
// not attributed to fees.
const feeAprPct = computed(() => {
  if (p.value.principalUsd == null || p.value.principalUsd <= 0) return null
  const days = Math.max(1 / 24, (Date.now() / 1000 - p.value.createdAtTimestamp) / 86400)
  const lifetimeFees = p.value.fees.totalUsd ?? 0
  return (lifetimeFees / p.value.principalUsd) * (365 / days) * 100
})

// annualized emissions APR (unclaimed rewards ÷ principal ÷ age) — the position
// analogue of the pair card's emissionsAprPct. The CURRENT unclaimed rate; the
// lifetime, all-streams figure is totalYieldAprPct.
const emissionsAprPct = computed(() => {
  if (p.value.principalUsd == null || p.value.principalUsd <= 0) return null
  const days = Math.max(1 / 24, (Date.now() / 1000 - p.value.createdAtTimestamp) / 86400)
  return (rewardsUsd.value / p.value.principalUsd) * (365 / days) * 100
})

// Mirror the pair card: show Fee APR only when the position actually earns swap
// fees; an emissions-only correlated pair's "Fee APR 0.0%" is noise. When fees are
// ~0, the emissions APR leads instead. (FEE_EPS matches PairStrategyCard's $0.005.)
// Judged on true swap fees ONLY — a logged harvest (which could be emissions) must
// not flip an emissions-only pool into showing a Fee APR.
const FEE_EPS = 0.005
const hasFeeEarnings = computed(() => (p.value.fees.totalUsd ?? 0) > FEE_EPS)
const showFeeApr = computed(() => hasFeeEarnings.value || (feeAprPct.value ?? 0) > 0.05)
// Whether to surface the fee SOURCE at all (the "Unclaimed fees" tile, Fee APR, …).
// Same claims-excluded, swap-fee-only test as the pair card's hasFeeSource, so an
// emissions-only pool never shows a fee line anywhere. A logged harvest (possibly
// emissions) must not flip this on — hence fees.totalUsd only, not claims.
const showFeeSource = computed(() => showFeeApr.value)

// BLENDED total-yield APR — all income streams as one lifetime number, the
// apples-to-apples figure against a DEX UI's "lifetime APR". Per-stream APRs above
// each read a single CURRENT unclaimed rate (what's accruing now); this folds in
// everything the position has earned: unclaimed fees + unclaimed rewards + every
// logged harvest (claimed, kind-agnostic — a claim is realized income whatever its
// source). Annualized over position age. This is where claimed harvests re-enter
// the rate math after the Fee-APR fix pulled them out — otherwise harvested PHAR
// would vanish from every APR and the number would read far below the DEX's.
const totalYieldAprPct = computed(() => {
  if (p.value.principalUsd == null || p.value.principalUsd <= 0) return null
  const days = Math.max(1 / 24, (Date.now() / 1000 - p.value.createdAtTimestamp) / 86400)
  const lifetimeIncome = (p.value.fees.totalUsd ?? 0) + rewardsUsd.value + totalClaimedUsd.value
  return (lifetimeIncome / p.value.principalUsd) * (365 / days) * 100
})
// Only worth showing once there's real income to annualize (and it differs from a
// per-stream APR enough to add signal rather than noise).
const showTotalYieldApr = computed(() =>
  totalYieldAprPct.value != null &&
  ((p.value.fees.totalUsd ?? 0) + rewardsUsd.value + totalClaimedUsd.value) > FEE_EPS,
)

// projected revenue run-rates (null if not unlocked)
const projSince = computed(() => history.runRateFor(p.value.chain, p.value.id, p.value.principalUsd ?? null, 0))
const proj7 = computed(() => history.runRateFor(p.value.chain, p.value.id, p.value.principalUsd ?? null, 7))
const proj14 = computed(() => history.runRateFor(p.value.chain, p.value.id, p.value.principalUsd ?? null, 14))
const fmtUsd0 = (n: number | null) =>
  n == null ? '—' : n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 })

const props = withDefaults(defineProps<{
  position: LPPosition
  // ladder-opened cards (multi-position pairs) start EXPANDED — the user chose
  // this position from the PairRangeBar. Single-position pairs render the card
  // directly and start COLLAPSED (scannable). Caret toggles either way.
  defaultExpanded?: boolean
  // true when this card is a member of a MULTI-position pair — correlation belongs at
  // the pair level there, so the position modal's correlation overlay is suppressed.
  inMultiPositionPair?: boolean
}>(), { defaultExpanded: false, inMultiPositionPair: false })
const p = computed(() => props.position)

// collapse state: headline + range + status are the scan row; the body (earn-row
// + detail groups) hides behind the caret. Self-contained so it works wherever
// the card is mounted.
const expandedCard = ref(props.defaultExpanded)
// A single position rendered as a MEMBER of a multi-position pair is always full — the
// pair's two-column side-by-side layout compares members, and a collapsed member would
// leave an empty column. So inside a pair there's no caret and no collapse; the card
// stays expanded. Standalone single positions keep the caret as before.
const isExpanded = computed(() => props.inMultiPositionPair || expandedCard.value)
const caretLabel = computed(() => (expandedCard.value ? '▾ details' : '▸ details'))

const pairLabel = computed(() => `${p.value.pool.token0.symbol} / ${p.value.pool.token1.symbol}`)
const dexLabel = computed(() => (p.value.dex === 'pharaoh-cl' ? 'Pharaoh CL' : 'Uniswap V3'))
const feeLabel = computed(() => `${(p.value.pool.feeTier / 100).toFixed(2)}%`)

const d0 = computed(() => p.value.pool.token0.decimals)
const d1 = computed(() => p.value.pool.token1.decimals)

const priceLower = computed(() => tickToPrice(p.value.tickLower, d0.value, d1.value))
const priceUpper = computed(() => tickToPrice(p.value.tickUpper, d0.value, d1.value))
const priceNow = computed(() => tickToPrice(p.value.pool.currentTick, d0.value, d1.value))

/** Where the current price sits within [lower, upper], clamped to 0..1 for the range bar. */
const rangePct = computed(() => {
  const lo = Math.log(priceLower.value)
  const hi = Math.log(priceUpper.value)
  const now = Math.log(priceNow.value)
  return Math.min(1, Math.max(0, (now - lo) / (hi - lo)))
})

const entryDate = computed(() =>
  new Date(p.value.createdAtTimestamp * 1000).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' }),
)

// ── Manual claims ledger (harvested income — fees or emissions, kind-agnostic;
// centralized in claimsStore) ── #274906 60+60+211 / #228388 $5 / #311573 26
const claims = useClaimsStore()
const rebalance = useRebalanceStore()
const categories = useCategoryStore()

// ── pair-type category ── the effective type (manual override else auto-classify),
// its short label for the chip, and whether it's a manual override (for styling + a
// "reset to auto" affordance). Setting it writes the override to the category store
// (persisted to ledger.json on the next export, like claims/lineage).
const CAT_SHORT: Record<PairType, string> = {
  'safe-yield': 'Safe yield', cashflow: 'Cashflow', correlation: 'Correlation',
}
const catType = computed<PairType>(() =>
  categories.categoryFor(p.value.chain, p.value.id, p.value.pool.token0.symbol, p.value.pool.token1.symbol),
)
const catShort = computed(() => CAT_SHORT[catType.value])
const catNote = computed(() => pairTypeInfo(catType.value).note)
const catOverridden = computed(() => categories.isOverridden(p.value.chain, p.value.id))
const catEditing = ref(false)
const CAT_OPTIONS: PairType[] = ['safe-yield', 'cashflow', 'correlation']
function setCategory(e: Event) {
  const val = (e.target as HTMLSelectElement).value as PairType
  categories.setOverride(p.value.chain, p.value.id, val, pairLabel.value + ` #${p.value.id}`)
  catEditing.value = false
}
function resetCategory() {
  categories.clearOverride(p.value.chain, p.value.id)
  catEditing.value = false
}
const newClaimInput = ref<string>('')
const ledgerOpen = ref(false)

// label snapshot so an orphaned claim stays recognizable later
const claimLabel = computed(() => `${p.value.pool.token0.symbol}/${p.value.pool.token1.symbol} #${p.value.id}`)

const claimEntries = computed(() => claims.entriesFor(p.value.chain, p.value.id))
const totalClaimedUsd = computed(() => claims.totalFor(p.value.chain, p.value.id))

// DOUBLE-COUNT GUARDRAIL: claiming moves unclaimed → wallet. If you log a claim
// while the card still shows non-zero unclaimed (i.e. before refreshing after the
// on-chain claim), the same dollars live in BOTH unclaimed and the claim ledger —
// double-counted until you refresh. This flags that window. Soft (doesn't block —
// partial claims are valid), just makes the risk visible so you refresh.
const unclaimedNowUsd = computed(
  () => (p.value.fees?.totalUsd ?? 0) + p.value.rewards.reduce((s, r) => s + (r.usd ?? 0), 0),
)
const claimWarn = computed(() => unclaimedNowUsd.value > 0.01)

function addClaim() {
  const usd = parseFloat(newClaimInput.value)
  if (Number.isNaN(usd)) return
  claims.addEntry(p.value.chain, p.value.id, usd, claimLabel.value)
  newClaimInput.value = ''
}

function deleteClaim(index: number) {
  claims.deleteEntry(p.value.chain, p.value.id, index)
}

const fmtClaimDate = (ts: number) =>
  new Date(ts).toLocaleString('en-US', { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })

const positionPnlUsd = computed(() => {
  if (p.value.principalUsd == null || p.value.currentValueUsd == null) return null
  return p.value.currentValueUsd - p.value.principalUsd
})

const positionPnlPct = computed(() => {
  if (p.value.principalUsd == null || p.value.principalUsd === 0 || positionPnlUsd.value == null) return null
  return (positionPnlUsd.value / p.value.principalUsd) * 100
})

const hasFees = computed(() => (p.value.fees.totalUsd ?? 0) > 0)

const rewardsUsd = computed(() =>
  p.value.rewards.reduce((sum, r) => sum + (r.usd ?? 0), 0),
)
const hasRewards = computed(() => p.value.rewards.length > 0)

// Total UNCOLLECTED (harvestable now) = unclaimed fees + unclaimed rewards. The
// headline "what can I collect" figure; broken out separately in the expanded view.
const uncollectedUsd = computed(() => (p.value.fees.totalUsd ?? 0) + rewardsUsd.value)

// Total return: (unclaimed fees + unclaimed rewards + manually-logged claims +
// capital appreciation) ÷ principal. A grand total, so claim kind doesn't matter
// here — a logged harvest is realized income whether it was fees or emissions.
// total return in USD (the numerator of totalReturnPct) — the figure the lineage
// recovery is measured against.
const totalReturnUsd = computed(() =>
  (p.value.fees.totalUsd ?? 0) + totalClaimedUsd.value + rewardsUsd.value + (positionPnlUsd.value ?? 0),
)
const totalReturnPct = computed(() => {
  if (p.value.principalUsd == null || p.value.principalUsd === 0) return null
  return (totalReturnUsd.value / p.value.principalUsd) * 100
})

// ── LINEAGE RECOVERY ── if this position was funded by a rebalance that carried a
// loss, the ledger tracks how much of that carried total-return debt this position's
// own total return has clawed back. null when there's no lineage or no carried loss.
const recovery = computed(() =>
  rebalance.recoveryFor(p.value.chain, p.value.id, totalReturnUsd.value),
)
// the rebalance events that funded this position (its lineage bricks), for context.
const lineage = computed(() => rebalance.lineageInto(p.value.chain, p.value.id))
// SOURCE BREAKDOWN (1 generation back) — where the carried loss came from. Newest exit
// first; the card shows the latest INLINE_SOURCES inline, the rest behind a dropdown.
const INLINE_SOURCES = 2
const lineageSources = computed(() => rebalance.lineageSourcesInto(p.value.chain, p.value.id))
const inlineSources = computed(() => lineageSources.value.slice(0, INLINE_SOURCES))
const extraSources = computed(() => lineageSources.value.slice(INLINE_SOURCES))
const sourcesOpen = ref(false)
// finished per-source line label (pair · category · #id · exited date · slice) — built
// in script so the template interpolation stays a bare identifier (word-wrap hazard).
function sourceLine(src: {
  pairLabel: string; categoryLabel: string; tokenId: string; exitTs: number; carriedSliceUsd: number
}): string {
  const d = new Date(src.exitTs).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
  const cat = src.categoryLabel ? ` (${src.categoryLabel})` : ''
  const slice = (src.carriedSliceUsd >= 0 ? '+' : '−') + fmtUsd(Math.abs(src.carriedSliceUsd))
  return `${src.pairLabel}${cat} #${src.tokenId} · exited ${d} · ${slice}`
}
const extraSourcesLabel = computed(() =>
  `${extraSources.value.length} earlier source${extraSources.value.length === 1 ? '' : 's'}`)
// Estimated income-only days to close a USD gap at the current total-yield APR.
// Returns a labeled string or '' when it can't be estimated. DELIBERATELY
// income-only and labeled as ONE path — a volatile pair can beat it via principal
// recovery (price moves aren't modelled). Caps the horizon so a near-zero yield
// doesn't print an absurd number. Ported from HistoryLightView.breakEvenEta so the
// live card and the history view read the same way. (This is the allowed forward
// number per the projection-vs-reporting rule: income-only, current-rate.)
// The rate that drives the ETAs: the history store's "since active" run-rate APR.
// This is the ONLY honest choice, and it's the same engine the projected-revenue box
// uses. Crucially it is CLAIM-NEUTRAL in both directions:
//   • it COUNTS claimed income (combined aprPct folds claimedInWindow back in), so
//     harvesting is not punished — a claim is realized income on the journey; and
//   • a claim does NOT zero the rate — accrual steps use max(0, Δunclaimed), so the
//     drop-to-$0 at claim time is read as "no accrual that step", not lost income.
// The point-in-time unclaimed÷principal÷age APRs can't do this: right after a claim
// they collapse toward zero and the ETA balloons. Needs ≥2 snapshots + unlock; null
// otherwise (then no ETA shows — honest about thin data).
const runRateAprPct = computed(() => {
  const rr = history.runRateFor(p.value.chain, p.value.id, p.value.principalUsd ?? null, 0)
  return rr ? rr.aprPct : null
})

// projected recovery/breakeven label: uniform "~Mon 'YY · ~Nd at current yield"
// (date + duration), the same shape every surface uses. Anchored at now.
function incomeEta(aprPct: number | null, value: number, gapUsd: number): string {
  if (aprPct == null || aprPct <= 0 || value <= 0 || gapUsd <= 0) return ''
  const dailyIncome = (value * (aprPct / 100)) / 365
  if (dailyIncome <= 0) return ''
  const days = gapUsd / dailyIncome
  const label = fmtBreakevenLabel(days, Math.floor(Date.now() / 1000))
  return label ? `${label} at current yield` : ''
}

// pre-formatted recovery strings (keep template free of nullable arithmetic)
const recoveryLabels = computed(() => {
  const r = recovery.value
  if (!r) return null
  const pct = r.targetUsd > 0 ? Math.min(100, (r.recoveredUsd / r.targetUsd) * 100) : 0
  return {
    recoveredLabel: fmtUsd(r.recoveredUsd),
    targetLabel: fmtUsd(r.targetUsd),
    remainingLabel: fmtUsd(r.remainingUsd),
    pct,
    pctLabel: `${pct.toFixed(0)}%`,
    recovered: r.recovered,
    sourceCount: lineage.value.reduce((n, e) => n + e.sources.length, 0),
    // income-only days to claw back the REMAINING carried loss at current yield —
    // the lineage-recovery ETA the live card had lost (history still showed it).
    etaLabel: r.recovered
      ? ''
      : incomeEta(runRateAprPct.value, p.value.currentValueUsd ?? 0, r.remainingUsd),
  }
})

// ── OWN breakeven projection ── separate from lineage: how long this position's
// income alone would lift its OWN total return back to its principal (breakeven),
// when it's currently underwater on its own. null/'' when already at or above
// breakeven or when yield can't carry it. Same income-only, current-rate basis.
const ownBreakeven = computed(() => {
  const principal = p.value.principalUsd
  if (principal == null || principal <= 0) return null
  // gap to breakeven = principal − (current value + income already earned)
  //                  = −totalReturnUsd  (since totalReturnUsd = value + income − principal)
  const toBreakeven = -totalReturnUsd.value
  if (toBreakeven <= 0) return null // already whole on its own
  const eta = incomeEta(runRateAprPct.value, p.value.currentValueUsd ?? 0, toBreakeven)
  if (!eta) return null
  return { remainingLabel: fmtUsd(toBreakeven), etaLabel: eta }
})

const fmtUsd = (n: number | null) =>
  n == null ? '—' : n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 2 })
const fmtPrice = (n: number) =>
  n >= 1000 ? n.toLocaleString('en-US', { maximumFractionDigits: 0 }) : n.toPrecision(5)

const statusMeta = computed(() => {
  switch (p.value.status) {
    case 'in-range': return { label: 'In range', cls: 'ok' }
    case 'out-of-range': return { label: 'Out of range', cls: 'warn' }
    default: return { label: 'Closed', cls: 'off' }
  }
})

// entry composition split (% of principal per token)
const entrySplit = computed(() => {
  const v0 = p.value.entryValue0Usd
  const v1 = p.value.entryValue1Usd
  if (v0 == null || v1 == null) return null
  const total = v0 + v1
  if (total <= 0) return null
  return { v0, v1, pct0: (v0 / total) * 100, pct1: (v1 / total) * 100 }
})

// fee-yield (roiPct) sub-label, built here so strict Volar doesn't have to narrow
// a nullable ref across one interpolation (empty when there's nothing to show).
const roiLabel = computed(() =>
  p.value.roiPct == null || p.value.roiPct === 0 ? '' : `${p.value.roiPct.toFixed(2)}% of principal`,
)

// current composition split (% of current value per token)
const currentSplit = computed(() => {
  const v0 = p.value.currentValue0Usd
  const v1 = p.value.currentValue1Usd
  if (v0 == null || v1 == null) return null
  const total = v0 + v1
  if (total <= 0) return null
  return { v0, v1, pct0: (v0 / total) * 100, pct1: (v1 / total) * 100 }
})

// entry→current composition, shown ADJACENT in the headline so the drift story reads
// left→right (entry → now) in one place. Labels built here (not in the template) to
// keep the SFC interpolations bare — a literal inside {{ }} trips the parser.
const sym0 = computed(() => p.value.pool.token0.symbol)
const sym1 = computed(() => p.value.pool.token1.symbol)
const compPct = (s: { pct0: number; pct1: number } | null, a: string, b: string) =>
  s ? `${s.pct0.toFixed(0)}% ${a} · ${s.pct1.toFixed(0)}% ${b}` : ''
const entryCompLabel = computed(() => compPct(entrySplit.value, sym0.value, sym1.value))
const currentCompLabel = computed(() => compPct(currentSplit.value, sym0.value, sym1.value))
const entryCompTitle = computed(() =>
  entrySplit.value ? `Entry: ${fmtUsd(entrySplit.value.v0)} ${sym0.value} · ${fmtUsd(entrySplit.value.v1)} ${sym1.value}` : '')
const currentCompTitle = computed(() =>
  currentSplit.value ? `Now: ${fmtUsd(currentSplit.value.v0)} ${sym0.value} · ${fmtUsd(currentSplit.value.v1)} ${sym1.value}` : '')

</script>

<template>
  <article class="panel card">
    <!-- TOP ZONE: scan row. Left = identity + headline (value · return · uncollected).
         Right = status + caret + range bar. Stacks on narrow screens. Always shown;
         the detail body below collapses behind the caret. -->
    <div class="top">
      <div class="top-left">
        <div class="pair">
          <strong>{{ pairLabel }}</strong>
          <button v-if="addrShort" class="addr num" :class="{ copied }" @click="copyAddress"
            :aria-label="`Copy pool address ${p.pool.address}`" :title="copied ? 'Copied!' : p.pool.address">
            {{ copied ? 'copied ✓' : addrShort }}
          </button>
          <span class="tag" :class="p.dex">{{ dexLabel }}</span>
          <span class="tag fee num">{{ feeLabel }}</span>
          <!-- pair-type category chip: shows the effective type; click to override.
               Gold ring when manually set (distinct from auto). -->
          <button v-if="!catEditing" class="tag cat-chip" :class="[`cat-${catType}`, { overridden: catOverridden }]"
            @click="catEditing = true"
            :title="catNote + (catOverridden ? ' · manual override (click to change)' : ' · auto-classified (click to override)')">
            {{ catShort }}<span v-if="catOverridden" class="cat-chip-dot">•</span>
          </button>
          <span v-else class="cat-edit">
            <select class="cat-select" :value="catType" @change="setCategory">
              <option v-for="o in CAT_OPTIONS" :key="o" :value="o">{{ CAT_SHORT[o] }}</option>
            </select>
            <button v-if="catOverridden" class="cat-reset" @click="resetCategory"
              title="Reset to auto-classified">auto</button>
            <button class="cat-reset" @click="catEditing = false" title="Cancel">✕</button>
          </span>
          <span class="subtle num">#{{ p.id }}</span>
        </div>
        <div class="headline num">
          <div class="hl-main">
            <div class="hl-cap">Current value</div>
            <div class="hl-val">{{ fmtUsd(p.currentValueUsd) }}</div>
          </div>
          <div class="hl-ret">
            <span class="hl-cap">Total return</span>
            <span class="hl-pct" :class="{ pos: (totalReturnPct ?? 0) > 0, neg: (totalReturnPct ?? 0) < 0 }">
              {{ totalReturnPct == null ? '—' : (totalReturnPct >= 0 ? '+' : '') + totalReturnPct.toFixed(2) + '%' }}
            </span>
          </div>
          <div v-if="uncollectedUsd > 0" class="hl-collect">
            <span class="hl-cap">Uncollected</span>
            <span class="hl-amt">{{ fmtUsd(uncollectedUsd) }}</span>
          </div>
        </div>
      </div>

      <div class="top-right">
        <div class="statusline">
          <span class="status" :class="statusMeta.cls"><i aria-hidden="true" />{{ statusMeta.label }}</span>
          <button v-if="!inMultiPositionPair" class="caret" @click="expandedCard = !expandedCard"
            :aria-expanded="expandedCard" :aria-label="expandedCard ? 'Hide details' : 'Show details'">{{ caretLabel
            }}</button>
        </div>
        <!-- compact range bar in the scan row -->
        <div class="range" v-if="p.status !== 'closed'">
          <span class="num edge">{{ fmtPrice(priceLower) }}</span>
          <div class="bar" role="img" :aria-label="`Current price ${fmtPrice(priceNow)} within range`">
            <i class="marker" :class="statusMeta.cls" :style="{ left: rangePct * 100 + '%' }" />
          </div>
          <span class="num edge right">{{ fmtPrice(priceUpper) }}</span>
        </div>
        <p v-else class="subtle closed-range num">Closed · ticks {{ p.tickLower }} → {{ p.tickUpper }}</p>
        <!-- entry → current composition, side by side: the drift story in one place.
             Reads left→right from where the mix started to where it sits now as price
             moved through the range. Dollar splits on hover. -->
        <div v-if="currentSplit" class="composition num" aria-label="Entry and current token composition">
          <span v-if="entryCompLabel" class="comp-entry" :title="entryCompTitle">
            <span class="comp-tag">entry</span> {{ entryCompLabel }}
          </span>
          <span v-if="entryCompLabel" class="comp-arrow" aria-hidden="true">→</span>
          <span class="comp-now" :title="currentCompTitle">
            <span class="comp-tag">now</span> {{ currentCompLabel }}
          </span>
        </div>
      </div>
    </div>

    <!-- ── LINEAGE RECOVERY ── always visible when this position inherited a carried
         loss from a rebalance. Shows progress clawing back that total-return debt —
         the accountability loop made visible. -->
    <div v-if="recoveryLabels" class="recovery" :class="{ done: recoveryLabels.recovered }">
      <div class="rec-head">
        <span class="rec-title">
          <template v-if="recoveryLabels.recovered">✓ Lineage recovered</template>
          <template v-else>Recovering carried loss</template>
        </span>
        <span class="rec-figs num">
          {{ recoveryLabels.recoveredLabel }} / {{ recoveryLabels.targetLabel }}
          <span v-if="!recoveryLabels.recovered" class="subtle">· {{ recoveryLabels.remainingLabel }} to break
            even</span>
          <span v-if="recoveryLabels.etaLabel" class="rec-eta">· {{ recoveryLabels.etaLabel }}</span>
        </span>
      </div>
      <div class="rec-bar" role="img" :aria-label="`${recoveryLabels.pctLabel} of carried loss recovered`">
        <div class="rec-fill" :style="{ width: recoveryLabels.pct + '%' }"></div>
      </div>
      <div class="rec-note subtle">
        Funded by {{ recoveryLabels.sourceCount }} exited position{{ recoveryLabels.sourceCount === 1 ? '' : 's' }} —
        this position's total return pays the lineage back.
      </div>
      <!-- SOURCE BREAKDOWN (1 gen back): where the loss is carried from. Latest inline,
           older behind a dropdown. Each line: pair · category · #id · exited date · slice. -->
      <div v-if="lineageSources.length" class="rec-sources">
        <div v-for="(src, i) in inlineSources" :key="`${src.eventId}:${src.sourceKey}:${i}`" class="rec-src num">
          {{ sourceLine(src) }}
        </div>
        <template v-if="extraSources.length">
          <button class="rec-src-more" @click="sourcesOpen = !sourcesOpen">
            {{ sourcesOpen ? '▾' : '▸' }} {{ extraSourcesLabel }}
          </button>
          <div v-if="sourcesOpen" class="rec-src-extra">
            <div v-for="(src, i) in extraSources" :key="`${src.eventId}:${src.sourceKey}:x${i}`" class="rec-src num">
              {{ sourceLine(src) }}
            </div>
          </div>
        </template>
      </div>
    </div>

    <!-- DETAIL BODY (behind the caret) -->
    <div v-if="isExpanded" class="card-body">
      <!-- EARN ROW: reported history (left) ↔ forward run-rate (right), two columns.
         Both gated on unlock (sparkline + projection light up together). Until
         then, a hint announces the feature. -->
      <div v-if="sparkShown" class="earn-row num">
        <!-- history (sparkline, click to expand) -->
        <button class="spark" @click="showHistory = true" :aria-label="`Open value history for #${p.id}`">
          <Sparkline :values="sparkValues" :in-range="sparkInRange" :baseline="p.principalUsd ?? null" :width="132"
            :height="30" :aria-label="`Value history, ${sparkFact}`" />
          <span class="sk-fact">{{ sparkFact }}</span>
          <span class="sk-more">expand ▸</span>
        </button>
        <!-- forward run-rate (projection) -->
        <div v-if="projSince || proj7 || proj14" class="proj">
          <span class="proj-label">Projected <i>/mo at current rate</i></span>
          <div class="proj-rows">
            <div v-if="projSince"><b>Since active</b> {{ fmtUsd0(projSince.monthlyUsd) }}/mo</div>
            <div v-if="proj7"><b>7-day</b> {{ fmtUsd0(proj7.monthlyUsd) }}/mo</div>
            <div v-if="proj14"><b>14-day</b> {{ fmtUsd0(proj14.monthlyUsd) }}/mo</div>
          </div>
        </div>
      </div>
      <p v-else class="spark-locked subtle">History &amp; projected rate appear once in range ≥2 days</p>

      <!-- Metrics — ONE flowing grid so tiles pack continuously and no band is left
         half-empty (previously two separate full-width grids each left a ragged
         trailing gap, worse when a tile is suppressed). The section labels are
         full-width row headers inside the same grid, so grouping is kept without
         forcing a row break that empties the band. -->
      <div class="group">
        <dl class="grid3 num">
          <div class="cell">
            <dt>Principal</dt>
            <dd>{{ fmtUsd(p.principalUsd) }}</dd>
            <dd class="sub">{{ entryDate }}</dd>
            <dd v-if="entrySplit" class="sub">
              {{ fmtUsd(entrySplit.v0) }} {{ p.pool.token0.symbol }} ({{ entrySplit.pct0.toFixed(0) }}%) ·
              {{ fmtUsd(entrySplit.v1) }} {{ p.pool.token1.symbol }} ({{ entrySplit.pct1.toFixed(0) }}%)
            </dd>
          </div>
          <div class="cell">
            <dt>Position P&amp;L</dt>
            <dd :class="{ pos: (positionPnlUsd ?? 0) > 0, neg: (positionPnlUsd ?? 0) < 0 }">
              {{ positionPnlUsd == null ? '—' : (positionPnlUsd >= 0 ? '+' : '') + fmtUsd(positionPnlUsd) }}
            </dd>
            <dd class="sub">{{ positionPnlPct == null ? '' : (positionPnlPct >= 0 ? '+' : '') +
              positionPnlPct.toFixed(2) +
              '%' }} vs. entry</dd>
          </div>
          <!-- Unclaimed fees tile — shown only when this position actually has a fee
             source. On an emissions-only pool (fees $0.00 lifetime) the tile is noise
             and misreads as "this pool earns fees"; emissions lead instead. Matches
             the pair card's accurate-sourcing rule. -->
          <div v-if="showFeeSource" class="cell">
            <dt>Unclaimed fees</dt>
            <dd :class="{ collect: hasFees }">{{ fmtUsd(p.fees.totalUsd) }}</dd>
            <dd v-if="hasFees" class="sub">
              {{ p.fees.uncollectedToken0.toLocaleString('en-US', { maximumFractionDigits: 2 }) }} {{
                p.pool.token0.symbol
              }} ·
              {{ p.fees.uncollectedToken1.toLocaleString('en-US', { maximumFractionDigits: 2 }) }} {{
                p.pool.token1.symbol
              }}
            </dd>
            <dd v-if="roiLabel" class="sub">{{ roiLabel }}</dd>
          </div>

          <div v-if="showTotalYieldApr && totalYieldAprPct != null" class="cell">
            <dt>Total yield APR</dt>
            <dd class="pos">{{ totalYieldAprPct.toFixed(1) }}%</dd>
            <dd class="sub">lifetime · all income incl. claimed</dd>
          </div>
          <!-- OWN breakeven projection — only when underwater on its own total return.
             Income-only days to lift total return back to principal, at current
             yield. One modelled path (price moves can beat it), hence "at current
             yield". Distinct from the lineage-recovery ETA above. -->
          <div v-if="ownBreakeven" class="cell">
            <dt>Breakeven ETA</dt>
            <dd class="collect">{{ ownBreakeven.etaLabel }}</dd>
            <dd class="sub">{{ ownBreakeven.remainingLabel }} to principal · income only</dd>
          </div>
          <div v-if="feeAprPct != null && showFeeApr" class="cell">
            <dt>Fee APR</dt>
            <dd :class="{ pos: feeAprPct > 0 }">{{ feeAprPct.toFixed(1) }}%</dd>
            <dd class="sub">current unclaimed rate</dd>
          </div>
          <div v-if="emissionsAprPct != null && emissionsAprPct > 0" class="cell">
            <dt>Emissions APR</dt>
            <dd class="pos">{{ emissionsAprPct.toFixed(1) }}%</dd>
            <dd class="sub">current unclaimed rate</dd>
          </div>
          <div v-if="hasRewards" class="cell">
            <dt>Rewards (unclaimed)</dt>
            <dd class="collect">{{ fmtUsd(rewardsUsd) }}</dd>
            <dd class="sub">
              {{p.rewards.map((r) => `${r.amount.toLocaleString('en-US', {
                maximumFractionDigits: r.amount >= 100 ? 2 :
                  4
              })} ${r.symbol}`).join(' · ')}}
            </dd>
          </div>
          <div class="cell">
            <dt>Concentration</dt>
            <dd>{{ densityPerTick == null ? '—' : fmtUsd(densityPerTick) + ' / tick' }}</dd>
            <dd class="sub">value per tick of range</dd>
          </div>
          <div class="cell">
            <dt>Claimed (manual)</dt>
            <dd>
              <button class="claimed-toggle" @click="ledgerOpen = !ledgerOpen">
                {{ fmtUsd(totalClaimedUsd) }} <span class="ledger-caret">{{ ledgerOpen ? '▾' : '▸' }}</span>
              </button>
            </dd>
            <dd v-if="claimEntries.length" class="sub">{{ claimEntries.length }} {{ claimEntries.length === 1 ? 'entry'
              :
              'entries' }}</dd>
          </div>
        </dl>
        <div v-if="ledgerOpen" class="claims-ledger">
          <p class="subtle claim-note">Manual ledger — not fetched. Negatives allowed for adjustments.</p>
          <p v-if="claimWarn" class="claim-warn">
            ⚠ This position still shows unclaimed income. If you just claimed on-chain, refresh
            first — logging now double-counts until the unclaimed figure updates.
          </p>
          <ul v-if="claimEntries.length" class="claim-list num">
            <li v-for="(entry, i) in claimEntries" :key="entry.ts">
              <span class="subtle">{{ fmtClaimDate(entry.ts) }}</span>
              <span>{{ fmtUsd(entry.usd) }}</span>
              <button class="claim-del" @click="deleteClaim(i)" title="Delete this entry">×</button>
            </li>
          </ul>
          <div class="claim-add">
            <input v-model="newClaimInput" type="number" step="any" inputmode="decimal" placeholder="$ claimed"
              class="num" @keydown.enter="addClaim" />
            <button class="claim-save" @click="addClaim">Save</button>
          </div>
        </div>
      </div>

    </div><!-- /card-body -->

    <!-- history overlay (opened by the sparkline click; self-contained). Teleported
         to <body> because this card sets container-type:inline-size, which would
         otherwise trap the modal's position:fixed backdrop inside the card. -->
    <Teleport to="body">
      <PositionHistoryModal v-if="showHistory" :position="p" :show-correlation="!inMultiPositionPair"
        @close="showHistory = false" />
    </Teleport>
  </article>
</template>

<style scoped>
.card {
  padding: 16px 18px;
  margin-bottom: 12px;
  /* make the card a size container so its internal layout responds to the CARD's
     own width, not the viewport — essential in the two-column open-cards grid
     where a card is ~half width but the viewport is wide. */
  container-type: inline-size;
}

header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}

.pair {
  display: flex;
  align-items: center;
  gap: 10px;
  font-size: 15px;
}

.tag {
  font-size: 11px;
  padding: 2px 8px;
  border-radius: 99px;
  border: 1px solid var(--line);
  color: var(--muted);
}

.tag.pharaoh-cl {
  color: var(--gold);
  border-color: color-mix(in srgb, var(--gold) 50%, var(--line));
}

.tag.uniswap-v3 {
  color: var(--uni);
  border-color: color-mix(in srgb, var(--uni) 50%, var(--line));
}

/* pair-type category chip + inline override select */
.cat-chip {
  cursor: pointer;
  background: none;
  display: inline-flex;
  align-items: center;
  gap: 3px;
}

.cat-chip.cat-safe-yield {
  color: var(--green);
  border-color: color-mix(in srgb, var(--green) 45%, var(--line));
}

.cat-chip.cat-cashflow {
  color: var(--amber);
  border-color: color-mix(in srgb, var(--amber) 45%, var(--line));
}

.cat-chip.cat-correlation {
  color: #85B7EB;
  border-color: color-mix(in srgb, #85B7EB 45%, var(--line));
}

.cat-chip.overridden {
  border-width: 1px;
  border-style: solid;
  box-shadow: 0 0 0 1px color-mix(in srgb, var(--gold) 40%, transparent);
}

.cat-chip-dot {
  color: var(--gold);
  font-size: 13px;
  line-height: 0;
}

.cat-edit {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.cat-select {
  font-size: 11px;
  padding: 1px 4px;
  border-radius: 6px;
  background: var(--panel-2);
  color: var(--text);
  border: 1px solid var(--line);
}

.cat-reset {
  font-size: 10px;
  padding: 1px 6px;
  border-radius: 6px;
  cursor: pointer;
  background: none;
  border: 1px solid var(--line);
  color: var(--muted);
}

.status {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  font-size: 13px;
}

.status i {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  display: inline-block;
}

.status.ok i {
  background: var(--green);
}

.status.ok {
  color: var(--green);
}

.status.warn i {
  background: var(--amber);
}

.status.warn {
  color: var(--amber);
}

.status.off i {
  background: var(--muted);
}

.status.off {
  color: var(--muted);
}

.range {
  display: grid;
  grid-template-columns: auto 1fr auto;
  gap: 12px;
  align-items: center;
  margin: 16px 0 6px;
}

.edge {
  font-size: 12.5px;
}

.edge small {
  display: block;
  color: var(--muted);
  font-size: 10.5px;
}

.edge.right {
  text-align: right;
}

.bar {
  position: relative;
  height: 6px;
  border-radius: 3px;
  background: var(--panel-2);
  border: 1px solid var(--line);
}

.marker {
  position: absolute;
  top: 50%;
  transform: translate(-50%, -50%);
  width: 3px;
  height: 16px;
  border-radius: 2px;
  background: var(--green);
}

.marker.warn {
  background: var(--amber);
}

.closed-range {
  margin: 12px 0 4px;
  font-size: 12.5px;
}

/* current composition — sits directly under the range bar as its complement.
   The bar shows WHERE price is in the range; this shows the MIX that position
   implies. Muted and compact so it reads as a caption, not a headline number. */
.composition {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 2px;
  font-size: 11px;
  color: var(--muted);
  cursor: default;
}

.comp-seg {
  white-space: nowrap;
}

.comp-dot {
  opacity: 0.5;
}

/* entry → now composition pairing */
.comp-entry {
  white-space: nowrap;
  opacity: 0.7;
}

.comp-now {
  white-space: nowrap;
}

.comp-arrow {
  opacity: 0.55;
  padding: 0 1px;
}

.comp-tag {
  font-size: 8.5px;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  opacity: 0.65;
  margin-right: 1px;
}

.top-right .composition {
  align-self: stretch;
  justify-content: flex-end;
  flex-wrap: wrap;
}

@container (max-width: 560px) {
  .top-right .composition {
    justify-content: flex-start;
  }
}

.metrics {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 14px 18px;
  margin: 14px 0 0;
}

.metrics dt {
  font-size: 11.5px;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--muted);
}

.metrics dd {
  margin: 3px 0 0;
  font-size: 15px;
}

.metrics dd.subtle {
  font-size: 11.5px;
}

.metrics dd.pos {
  color: var(--green);
}

.metrics dd.neg {
  color: var(--red);
}

.claimed-toggle {
  border: none;
  background: none;
  color: var(--text);
  cursor: pointer;
  font: inherit;
  padding: 0;
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.claimed-toggle:hover {
  color: var(--gold);
}

.claimed-toggle .ledger-caret {
  color: var(--muted);
  font-size: 11px;
}

.claims-ledger {
  grid-column: 1 / -1;
  margin-top: 8px;
  padding-top: 10px;
  border-top: 1px solid var(--line);
}

/* right-align the ledger contents */
.claim-list {
  list-style: none;
  margin: 0 0 8px;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
  align-items: flex-end;
}

.claim-list li {
  display: flex;
  align-items: center;
  gap: 10px;
  font-size: 12.5px;
  justify-content: flex-end;
}

.claim-add {
  display: flex;
  gap: 8px;
  justify-content: flex-end;
}

.claim-note {
  text-align: right;
  margin: 6px 0 0;
  font-size: 11px;
}

.claim-warn {
  margin: 6px 0 0;
  padding: 6px 8px;
  font-size: 11px;
  line-height: 1.4;
  color: var(--amber, var(--gold));
  border: 1px solid color-mix(in srgb, var(--amber, var(--gold)) 40%, var(--line));
  border-radius: 6px;
  background: color-mix(in srgb, var(--amber, var(--gold)) 7%, transparent);
}

.claim-list li span:nth-child(2) {
  margin-left: auto;
}

.claim-add input {
  width: 120px;
  padding: 6px 10px;
  font-size: 13px;
}

.claim-save {
  padding: 6px 14px;
  font-size: 13px;
}

.claim-del {
  border: none;
  background: none;
  color: var(--muted);
  cursor: pointer;
  font-size: 15px;
  line-height: 1;
  padding: 0 4px;
  border-radius: 4px;
}

.claim-del:hover {
  color: var(--red);
}

/* ── Variant A glow-up + collapsible scan row ── */
/* TOP ZONE: identity+headline (left) | status+caret+range (right).
   The right column gets a generous min so the range bar has real width instead
   of hugging the status line; it still leaves the headline its space (1fr). */
.top {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(320px, 0.9fr);
  gap: 12px 24px;
  align-items: start;
}

/* when the CARD (not the viewport) is too narrow for headline + range side by
   side, stack the right zone below. Fires in the two-column open-cards layout. */
@container (max-width: 560px) {
  .top {
    grid-template-columns: 1fr;
  }
}

.top-right {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 8px;
}

@container (max-width: 560px) {
  .top-right {
    align-items: flex-start;
  }
}

.statusline {
  display: flex;
  align-items: center;
  gap: 10px;
}

.caret {
  border: 1px solid var(--line);
  background: var(--panel-2);
  color: var(--muted);
  border-radius: 6px;
  cursor: pointer;
  font-size: 12px;
  padding: 1px 9px;
  line-height: 1.5;
}

.caret:hover {
  color: var(--gold);
  border-color: color-mix(in srgb, var(--gold) 40%, var(--line));
}

.top-right .range {
  width: 100%;
  margin: 0;
}

.card-body {
  margin-top: 2px;
}

/* truncated pool address + copy, next to the pair name */
.addr {
  font-size: 11px;
  color: var(--muted);
  background: var(--panel-2);
  border: 1px solid var(--line);
  border-radius: 6px;
  padding: 1px 7px;
  cursor: pointer;
}

.addr:hover {
  color: var(--text);
  border-color: color-mix(in srgb, var(--gold) 40%, var(--line));
}

.addr.copied {
  color: var(--green);
  border-color: color-mix(in srgb, var(--green) 45%, var(--line));
}

/* headline */
.headline {
  display: flex;
  align-items: flex-end;
  gap: 24px;
  flex-wrap: wrap;
  margin: 10px 0 10px;
}

.hl-cap {
  font-size: 10.5px;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--muted);
  margin-bottom: 3px;
}

.hl-cap.sub {
  text-transform: none;
  letter-spacing: 0;
  margin: 2px 0 0;
}

.hl-val {
  font-size: 28px;
  font-weight: 650;
  letter-spacing: -0.01em;
  line-height: 1;
}

.hl-ret {
  display: flex;
  flex-direction: column;
  gap: 0;
}

.hl-pct {
  font-size: 19px;
  font-weight: 600;
}

.hl-pct.pos {
  color: var(--green);
}

.hl-pct.neg {
  color: var(--red);
}

.hl-collect {
  display: flex;
  flex-direction: column;
  gap: 0;
}

.hl-amt {
  font-size: 16px;
  font-weight: 600;
  color: var(--gold);
}

/* lineage recovery bar — the carried-loss claw-back */
.recovery {
  margin: 10px 16px 0;
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid color-mix(in srgb, var(--amber, var(--gold)) 30%, var(--line));
  background: color-mix(in srgb, var(--amber, var(--gold)) 5%, transparent);
}

.recovery.done {
  border-color: color-mix(in srgb, var(--green) 35%, var(--line));
  background: color-mix(in srgb, var(--green) 6%, transparent);
}

.rec-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  margin-bottom: 5px;
}

.rec-title {
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--muted);
}

.recovery.done .rec-title {
  color: var(--green);
}

.rec-figs {
  font-size: 12.5px;
  font-weight: 600;
}

/* lineage-recovery ETA — gold, matching the position-APR / recovery accent and the
   history card's rec-eta, so the "days to whole" projection reads as forward yield. */
.rec-eta {
  color: var(--gold);
  font-weight: 600;
}

.rec-bar {
  height: 6px;
  border-radius: 3px;
  background: color-mix(in srgb, var(--muted) 20%, transparent);
  overflow: hidden;
}

.rec-fill {
  height: 100%;
  background: var(--amber, var(--gold));
  border-radius: 3px;
  transition: width 0.3s ease;
}

.recovery.done .rec-fill {
  background: var(--green);
}

.rec-note {
  font-size: 10px;
  margin-top: 5px;
  line-height: 1.4;
}

/* source breakdown (where the loss is carried from) */
.rec-sources {
  margin-top: 6px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.rec-src {
  font-size: 10.5px;
  color: var(--muted);
}

.rec-src-more {
  align-self: flex-start;
  margin-top: 2px;
  background: none;
  border: none;
  padding: 0;
  cursor: pointer;
  font-size: 10.5px;
  color: var(--gold);
}

.rec-src-more:hover {
  text-decoration: underline;
}

.rec-src-extra {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin-top: 2px;
}

/* EARN ROW: history (left) ↔ forward rate (right). Two columns that wrap on
   narrow cards so neither side cramps. */
.earn-row {
  display: grid;
  grid-template-columns: minmax(220px, 1fr) minmax(200px, auto);
  gap: 12px;
  align-items: stretch;
  margin: 2px 0 12px;
}

@container (max-width: 460px) {
  .earn-row {
    grid-template-columns: 1fr;
  }
}

/* gated sparkline band (button: click to expand history) */
.spark {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 7px 10px;
  background: var(--panel-2);
  border: 1px solid transparent;
  border-radius: 8px;
  cursor: pointer;
  text-align: left;
}

.spark:hover {
  border-color: color-mix(in srgb, var(--gold) 35%, var(--line));
}

.spark .sk-fact {
  font-size: 11.5px;
  color: var(--muted);
}

.spark .sk-more {
  margin-left: auto;
  font-size: 10.5px;
  color: var(--gold);
}

.spark-locked {
  margin: 2px 0 12px;
  font-size: 11px;
  font-style: italic;
}

/* forward run-rate, compact, beside the sparkline */
.proj {
  padding: 7px 10px;
  border: 1px solid color-mix(in srgb, var(--gold) 30%, var(--line));
  border-radius: 8px;
  background: color-mix(in srgb, var(--gold) 4%, transparent);
}

.proj-label {
  font-size: 9.5px;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--muted);
}

.proj-label i {
  font-style: normal;
  text-transform: none;
  letter-spacing: 0;
  font-size: 9.5px;
}

.proj-rows {
  margin-top: 3px;
  display: flex;
  flex-direction: column;
  gap: 1px;
  font-size: 11.5px;
}

.proj-rows b {
  color: var(--gold);
  font-weight: 600;
  margin-right: 5px;
}

/* grouped sections */
.group {
  border-top: 1px solid var(--line);
  padding-top: 10px;
  margin-top: 10px;
}

/* ONE dense, header-less metrics grid. The section sub-headers were dropped: every
   tile already self-labels via its <dt> (PRINCIPAL, POSITION P&L, …), so the two
   captions were decoration that forced a full-width row break each — leaving the
   half-empty bands. Now all tiles pack continuously and REFLOW around whichever
   render (a suppressed fee tile leaves no hole). Tighter min so a wide card fits
   4-up; tighter row gap trims vertical space. */
.grid3,
.grid2 {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
  gap: 10px 16px;
  margin: 0;
}

.cell dt {
  font-size: 10.5px;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--muted);
  margin: 0;
}

.cell dd {
  margin: 3px 0 0;
  font-size: 15px;
}

.cell dd.sub {
  font-size: 11px;
  color: var(--muted);
}

.cell dd.pos {
  color: var(--green);
}

.cell dd.neg {
  color: var(--red);
}

.cell dd.collect {
  color: var(--gold);
}
</style>