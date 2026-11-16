<script setup lang="ts">
import { computed, ref } from 'vue'
import { useClaimsStore } from '../stores/claimsStore'
import type { LPPosition } from '../types/positions'
import { tickToPrice } from '../services/positionCalculator'

import { usePositionHistoryStore } from '../stores/positionHistoryStore'
const history = usePositionHistoryStore()

// $/tick capital density (concentration as a number)
const densityPerTick = computed(() => {
  const span = p.value.tickUpper - p.value.tickLower
  if (span <= 0 || p.value.currentValueUsd == null) return null
  return p.value.currentValueUsd / span
})

// annualized fee APR (lifetime fees ÷ principal ÷ age)
const feeAprPct = computed(() => {
  if (p.value.principalUsd == null || p.value.principalUsd <= 0) return null
  const days = Math.max(1 / 24, (Date.now() / 1000 - p.value.createdAtTimestamp) / 86400)
  const lifetimeFees = (p.value.fees.totalUsd ?? 0) + totalClaimedUsd.value
  return (lifetimeFees / p.value.principalUsd) * (365 / days) * 100
})

// projected revenue run-rates (null if not unlocked)
const projSince = computed(() => history.runRateFor(p.value.chain, p.value.id, p.value.principalUsd ?? null, 0))
const proj7 = computed(() => history.runRateFor(p.value.chain, p.value.id, p.value.principalUsd ?? null, 7))
const proj14 = computed(() => history.runRateFor(p.value.chain, p.value.id, p.value.principalUsd ?? null, 14))
const fmtUsd0 = (n: number | null) =>
  n == null ? '—' : n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 })

const props = defineProps<{ position: LPPosition }>()
const p = computed(() => props.position)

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

// ── Manual claimed-fee ledger (now centralized in claimsStore) ── #274906 60+60+211 / #228388 $5 / #311573 26
const claims = useClaimsStore()
const newClaimInput = ref<string>('')
const ledgerOpen = ref(false)

// label snapshot so an orphaned claim stays recognizable later
const claimLabel = computed(() => `${p.value.pool.token0.symbol}/${p.value.pool.token1.symbol} #${p.value.id}`)

const claimEntries = computed(() => claims.entriesFor(p.value.chain, p.value.id))
const totalClaimedUsd = computed(() => claims.totalFor(p.value.chain, p.value.id))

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
const emissionsYieldPct = computed(() => {
  if (p.value.principalUsd == null || p.value.principalUsd === 0) return null
  return (rewardsUsd.value / p.value.principalUsd) * 100
})
const hasRewards = computed(() => p.value.rewards.length > 0)

// Total return: (unclaimed fees + manually-logged claimed fees + capital appreciation) ÷ principal.
const totalReturnPct = computed(() => {
  if (p.value.principalUsd == null || p.value.principalUsd === 0) return null
  const unclaimed = p.value.fees.totalUsd ?? 0
  const claimed = totalClaimedUsd.value
  const rewards = rewardsUsd.value
  const pnl = positionPnlUsd.value ?? 0
  return ((unclaimed + claimed + rewards + pnl) / p.value.principalUsd) * 100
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

// current composition split (% of current value per token)
const currentSplit = computed(() => {
  const v0 = p.value.currentValue0Usd
  const v1 = p.value.currentValue1Usd
  if (v0 == null || v1 == null) return null
  const total = v0 + v1
  if (total <= 0) return null
  return { v0, v1, pct0: (v0 / total) * 100, pct1: (v1 / total) * 100 }
})

</script>

<template>
  <article class="panel card">
    <header>
      <div class="pair">
        <strong>{{ pairLabel }}</strong>
        <span class="tag" :class="p.dex">{{ dexLabel }}</span>
        <span class="tag fee num">{{ feeLabel }}</span>
        <span class="subtle num">#{{ p.id }}</span>
      </div>
      <span class="status" :class="statusMeta.cls">
        <i aria-hidden="true" />{{ statusMeta.label }}
      </span>
    </header>

    <!-- Price range bar: ticks at the edges, live price marker between them -->
    <div class="range" v-if="p.status !== 'closed'">
      <span class="num edge">{{ fmtPrice(priceLower) }}</span>
      <div class="bar" role="img" :aria-label="`Current price ${fmtPrice(priceNow)} within range`">
        <i class="marker" :class="statusMeta.cls" :style="{ left: rangePct * 100 + '%' }" />
      </div>
      <span class="num edge right">{{ fmtPrice(priceUpper) }}</span>
    </div>
    <p v-else class="subtle closed-range num">Range: {{ fmtPrice(priceLower) }} – {{ fmtPrice(priceUpper) }} (ticks {{
      p.tickLower }} → {{ p.tickUpper }})</p>

    <dl class="metrics num">
      <div>
        <dt>Principal at entry</dt>
        <dd>{{ fmtUsd(p.principalUsd) }}</dd>
        <dd class="subtle">{{ entryDate }}</dd>
        <dd v-if="entrySplit" class="subtle">
          {{ fmtUsd(entrySplit.v0) }} {{ p.pool.token0.symbol }} ({{ entrySplit.pct0.toFixed(0) }}%) ·
          {{ fmtUsd(entrySplit.v1) }} {{ p.pool.token1.symbol }} ({{ entrySplit.pct1.toFixed(0) }}%)
        </dd>
      </div>
      <div>
        <dt>Current value</dt>
        <dd>{{ fmtUsd(p.currentValueUsd) }}</dd>
        <dd v-if="currentSplit" class="subtle">
          {{ fmtUsd(currentSplit.v0) }} {{ p.pool.token0.symbol }} ({{ currentSplit.pct0.toFixed(0) }}%) ·
          {{ fmtUsd(currentSplit.v1) }} {{ p.pool.token1.symbol }} ({{ currentSplit.pct1.toFixed(0) }}%)
        </dd>
      </div>
      <div v-if="hasFees">
        <dt>Unclaimed fees</dt>
        <dd>{{ fmtUsd(p.fees.totalUsd) }}</dd>
        <dd class="subtle">
          {{ p.fees.uncollectedToken0.toLocaleString('en-US', { maximumFractionDigits: 2 }) }} {{ p.pool.token0.symbol
          }} ·
          {{ p.fees.uncollectedToken1.toLocaleString('en-US', { maximumFractionDigits: 2 }) }} {{ p.pool.token1.symbol
          }}
        </dd>
      </div>
      <div v-if="hasRewards">
        <dt>Rewards (unclaimed)</dt>
        <dd>{{ fmtUsd(rewardsUsd) }}</dd>
        <dd class="subtle">
          {{p.rewards.map((r) => `${r.amount.toLocaleString('en-US', {
            maximumFractionDigits: r.amount >= 100 ? 2 : 4
          })} ${r.symbol}`).join(' · ')}}
        </dd>
      </div>
      <div v-if="feeAprPct != null">
        <dt>Fee APR</dt>
        <dd :class="{ pos: feeAprPct > 0 }">{{ feeAprPct.toFixed(1) }}%</dd>
        <dd class="subtle">annualized, lifetime</dd>
      </div>
      <div>
        <dt>Claimed (manual)</dt>
        <dd>
          <button class="claimed-toggle" @click="ledgerOpen = !ledgerOpen">
            {{ fmtUsd(totalClaimedUsd) }} <span class="caret">{{ ledgerOpen ? '▾' : '▸' }}</span>
          </button>
        </dd>
        <dd v-if="claimEntries.length" class="subtle">{{ claimEntries.length }} {{ claimEntries.length === 1 ? 'entry' :
          'entries' }}</dd>
      </div>

      <div v-if="ledgerOpen" class="claims-ledger">
        <p class="subtle claim-note">Manual ledger — not fetched. Negatives allowed for adjustments.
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
      <div v-if="hasFees">
        <dt>Fee yield</dt>
        <dd :class="{ pos: (p.roiPct ?? 0) > 0 }">{{ p.roiPct == null ? '—' : p.roiPct.toFixed(2) + '%' }}</dd>
        <dd class="subtle">unclaimed fees ÷ principal</dd>
      </div>
      <div v-if="emissionsYieldPct != null && emissionsYieldPct > 0">
        <dt>Emissions yield</dt>
        <dd :class="{ pos: emissionsYieldPct > 0 }">{{ emissionsYieldPct.toFixed(2) + '%' }}</dd>
        <dd class="subtle">unclaimed rewards ÷ principal</dd>
      </div>
      <div>
        <dt>Position P&amp;L</dt>
        <dd
          :class="{ pos: positionPnlUsd != null && positionPnlUsd > 0, neg: positionPnlUsd != null && positionPnlUsd < 0 }">
          {{ positionPnlUsd == null ? '—' : (positionPnlUsd >= 0 ? '+' : '') + fmtUsd(positionPnlUsd) }}
        </dd>
        <dd class="subtle">{{ positionPnlPct == null ? '' : (positionPnlPct >= 0 ? '+' : '') +
          positionPnlPct.toFixed(2)
          + '%' }} vs. entry</dd>
      </div>
      <div>
        <dt>Total return</dt>
        <dd
          :class="{ pos: totalReturnPct != null && totalReturnPct > 0, neg: totalReturnPct != null && totalReturnPct < 0 }">
          {{ totalReturnPct == null ? '—' : (totalReturnPct >= 0 ? '+' : '') + totalReturnPct.toFixed(2) + '%' }}
        </dd>
        <dd class="subtle">fees + price movement</dd>
      </div>
      <div>
        <dt>Concentration</dt>
        <dd>{{ densityPerTick == null ? '—' : fmtUsd(densityPerTick) + ' / tick' }}</dd>
        <dd class="subtle">value per tick of range</dd>
      </div>
    </dl>
    <div v-if="projSince || proj7 || proj14" class="proj-card num">
      <span class="pc-label">Projected revenue <i>at current rate</i></span>
      <div class="pc-rows">
        <div v-if="projSince"><b>Since active</b> {{ fmtUsd0(projSince.annualUsd) }}/yr · {{
          fmtUsd0(projSince.monthlyUsd) }}/mo</div>
        <div v-if="proj7"><b>7-day rate</b> {{ fmtUsd0(proj7.annualUsd) }}/yr · {{ fmtUsd0(proj7.monthlyUsd) }}/mo</div>
        <div v-if="proj14"><b>14-day rate</b> {{ fmtUsd0(proj14.annualUsd) }}/yr · {{ fmtUsd0(proj14.monthlyUsd) }}/mo
        </div>
      </div>
    </div>
  </article>
</template>

<style scoped>
.proj-card {
  margin-top: 12px;
  padding: 10px 12px;
  border: 1px solid color-mix(in srgb, var(--gold) 30%, var(--line));
  border-radius: 8px;
  background: color-mix(in srgb, var(--gold) 4%, transparent);
}

.pc-label {
  font-size: 10.5px;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--muted);
}

.pc-label i {
  font-style: normal;
  text-transform: none;
  letter-spacing: 0;
  font-size: 10px;
}

.pc-rows {
  margin-top: 4px;
  display: flex;
  flex-direction: column;
  gap: 2px;
  font-size: 12.5px;
}

.pc-rows b {
  color: var(--gold);
  font-weight: 600;
  margin-right: 6px;
}

.card {
  padding: 16px 18px;
  margin-bottom: 12px;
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

.claimed-toggle .caret {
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
</style>
