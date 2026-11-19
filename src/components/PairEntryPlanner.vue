<script setup lang="ts">
import { ref, computed, watch, onMounted } from 'vue'
import type { ChainKey } from '../config/contracts'
import { getPoolMeta, type PoolMeta } from '../services/blockchainService'
import { getCurrentPrice, getCurrentPriceAge } from '../services/priceService'
import { requiredSplit, humanPriceToTick } from '../services/clEntryMath'
import { usePositionsStore } from '../stores/positionsStore'
import PlannerRangeBar from './PlannerRangeBar.vue'

/**
 * PairEntryPlanner — plan a CL entry: set a target position (ratio + $ in
 * Beginner, or a price range in Custom), say what you hold (one/both pair tokens
 * and/or an optional 3rd token), and get the trade(s) to reach it, with $/tick
 * and range width. Pure math; reads a pool once; prices from the price service.
 * State persists across tab navigation. No position reads beyond the pool
 * dropdown convenience.
 */

const positions = usePositionsStore()
const LS_KEY = 'lp:entryPlanner:v1'

// ── pool selection ──
const chain = ref<ChainKey>('avalanche')
const poolAddress = ref('')
const meta = ref<PoolMeta | null>(null)
const loading = ref(false)
const loadError = ref('')

// fee tier formatter — fee() is hundredths-of-a-bip (10000 = 1%, 3000 = 0.3%,
// 500 = 0.05%, 100 = 0.01%). Adaptive decimals so small tiers never show 0.00%.
function fmtFeeTier(ft: number): string {
    const pct = ft / 10000
    if (pct === 0) return '0%'
    const decimals = pct >= 1 ? 2 : pct >= 0.1 ? 2 : pct >= 0.01 ? 3 : 4
    return pct.toFixed(decimals).replace(/\.?0+$/, '') + '%'
}

// known pools from the user's own positions (convenience dropdown)
const knownPools = computed(() => {
    const m = new Map<string, { chain: ChainKey; address: string; label: string }>()
    for (const p of positions.positions) {
        const key = `${p.chain}:${p.pool.address.toLowerCase()}`
        if (!m.has(key)) m.set(key, {
            chain: p.chain, address: p.pool.address,
            label: `${p.pool.token0.symbol}/${p.pool.token1.symbol} (${fmtFeeTier(p.pool.feeTier)})`,
        })
    }
    return [...m.values()]
})
function pickKnownPool(e: Event) {
    const v = (e.target as HTMLSelectElement).value
    if (!v) return
    const [c, addr] = v.split('|')
    chain.value = c as ChainKey
    poolAddress.value = addr
    loadPool()
}

async function loadPool() {
    loadError.value = ''
    meta.value = null
    if (!poolAddress.value.trim()) { loadError.value = 'Enter a pool address.'; return }
    loading.value = true
    try {
        meta.value = await getPoolMeta(chain.value, poolAddress.value.trim())
        await refreshPrice()
        if (currentPrice.value && !lowerPrice.value) {
            lowerPrice.value = (currentPrice.value * 0.9).toPrecision(6)
            upperPrice.value = (currentPrice.value * 1.1).toPrecision(6)
        }
        saveState()
    } catch (e) {
        loadError.value = (e as Error).message
    } finally {
        loading.value = false
    }
}

// ── price (token1 per token0, human) ──
const livePrice = ref<number | null>(null)
const priceOverride = ref('')
const priceWasFresh = ref(false)
const priceAgeMs = ref<number | null>(null)

async function refreshPrice(forceFresh = false) {
    if (!meta.value) return
    const [p0, p1] = await Promise.all([
        getCurrentPrice(chain.value, meta.value.token0, forceFresh),
        getCurrentPrice(chain.value, meta.value.token1, forceFresh),
    ])
    if (p0 != null && p1 != null && p1 > 0) {
        livePrice.value = p0 / p1
        priceWasFresh.value = forceFresh
        const a0 = getCurrentPriceAge(chain.value, meta.value.token0)
        const a1 = getCurrentPriceAge(chain.value, meta.value.token1)
        priceAgeMs.value = forceFresh ? 0 : Math.max(a0 ?? 0, a1 ?? 0)
    }
}
const priceFreshness = computed(() => {
    if (priceAgeMs.value == null) return ''
    if (priceWasFresh.value || priceAgeMs.value < 2000) return 'fresh just now'
    const s = Math.round(priceAgeMs.value / 1000)
    return s < 90 ? `cached ${s}s ago` : `cached ${Math.round(s / 60)}m ago`
})
const currentPrice = computed<number | null>(() => {
    const o = parseFloat(priceOverride.value)
    if (!Number.isNaN(o) && o > 0) return o
    return livePrice.value
})

// ── denomination toggle ──
const inverted = ref(false)
const dispPrice = (p: number | null) => {
    if (p == null) return '—'
    const v = inverted.value ? 1 / p : p
    return v >= 1000 ? v.toLocaleString('en-US', { maximumFractionDigits: 0 }) : v.toPrecision(6)
}
const priceUnit = computed(() =>
    meta.value
        ? (inverted.value ? `${meta.value.symbol0} per ${meta.value.symbol1}` : `${meta.value.symbol1} per ${meta.value.symbol0}`)
        : '',
)

// ── mode + inputs ──
const mode = ref<'beginner' | 'custom'>('beginner')
// holdings: pair tokens + optional 3rd token
const have0 = ref('')
const have1 = ref('')
const cashUsd = ref('')         // plain $ cash on hand (assumed stable), swappable into the pair
// beginner target
const targetPct0 = ref('50')   // target % value in token0
const targetUsd = ref('')      // total $ to deploy (beginner). blank = use all holdings
// custom range
const lowerPrice = ref('')
const upperPrice = ref('')

// token USD prices
const usd0 = ref<number | null>(null)
const usd1 = ref<number | null>(null)
watch(meta, async (m) => {
    if (!m) return
        ;[usd0.value, usd1.value] = await Promise.all([
            getCurrentPrice(chain.value, m.token0),
            getCurrentPrice(chain.value, m.token1),
        ])
})
const n = (s: string) => { const v = parseFloat(s); return Number.isNaN(v) ? 0 : v }

// ── total deployable $ = value of held pair tokens + plain cash (or targetUsd override) ──
const heldUsd = computed(() => {
    let sum = n(cashUsd.value) // cash counts at face value
    if (usd0.value != null) sum += n(have0.value) * usd0.value
    if (usd1.value != null) sum += n(have1.value) * usd1.value
    return sum
})
const deployUsd = computed(() => {
    const t = n(targetUsd.value)
    return t > 0 ? t : heldUsd.value
})

// ── the target split (beginner: % input; custom: derived from range) ──
const split = computed(() => {
    const p = currentPrice.value
    if (p == null) return null
    if (mode.value === 'beginner') {
        const f0 = Math.min(1, Math.max(0, n(targetPct0.value) / 100))
        return { frac0: f0, frac1: 1 - f0, source: 'target' as const }
    }
    const pa = n(lowerPrice.value), pb = n(upperPrice.value)
    if (pa <= 0 || pb <= 0) return null
    const s = requiredSplit(p, pa, pb)
    return { ...s, source: 'range' as const }
})

// ── result: target token amounts, and the trades to reach them from holdings ──
const result = computed(() => {
    if (!split.value || usd0.value == null || usd1.value == null || usd0.value <= 0 || usd1.value <= 0) return null
    const totalUsd = deployUsd.value
    if (totalUsd <= 0) return null
    // target USD in each token, then amounts
    const targetUsd0 = totalUsd * split.value.frac0
    const targetUsd1 = totalUsd * split.value.frac1
    const target0 = targetUsd0 / usd0.value
    const target1 = targetUsd1 / usd1.value
    // held amounts
    const held0 = n(have0.value)
    const held1 = n(have1.value)
    // the trades (in token amounts): positive = must BUY, negative = must SELL
    const need0 = target0 - held0
    const need1 = target1 - held1
    return { totalUsd, targetUsd0, targetUsd1, target0, target1, held0, held1, need0, need1 }
})

// ── custom: $/tick + range width ──
const tickRange = computed(() => {
    if (!meta.value) return null
    const pa = n(lowerPrice.value), pb = n(upperPrice.value)
    if (pa <= 0 || pb <= 0) return null
    const tLo = humanPriceToTick(pa, meta.value.decimals0, meta.value.decimals1)
    const tHi = humanPriceToTick(pb, meta.value.decimals0, meta.value.decimals1)
    return { tLo: Math.min(tLo, tHi), tHi: Math.max(tLo, tHi) }
})
const perTick = computed(() => {
    if (mode.value !== 'custom' || !result.value || !tickRange.value) return null
    const span = tickRange.value.tHi - tickRange.value.tLo
    if (span <= 0) return null
    return result.value.totalUsd / span
})
const widthPct = computed(() => {
    if (mode.value !== 'custom') return null
    const pa = n(lowerPrice.value), pb = n(upperPrice.value)
    const lo = Math.min(pa, pb), hi = Math.max(pa, pb)
    if (lo <= 0 || hi <= lo) return null
    return (hi / lo - 1) * 100   // intrinsic width, matches the ladder's definition
})
const rangePos = computed(() => {
    if (mode.value !== 'custom' || currentPrice.value == null) return null
    const pa = n(lowerPrice.value), pb = n(upperPrice.value)
    const lo = Math.min(pa, pb), hi = Math.max(pa, pb)
    if (lo <= 0 || hi <= lo) return null
    const f = (Math.log(currentPrice.value) - Math.log(lo)) / (Math.log(hi) - Math.log(lo))
    return Math.min(1, Math.max(0, f))
})

// ── tick-aware step for the range inputs (click up/down moves by ~1 tick) ──
// one tick ≈ 0.01% price move; step by tickSpacing to land on valid boundaries.
const priceStep = computed(() => {
    if (!meta.value || !currentPrice.value) return 'any'
    const spacing = meta.value.tickSpacing || 1
    // Δprice for `spacing` ticks at the current price ≈ price × ((1.0001^spacing) − 1)
    const step = currentPrice.value * (Math.pow(1.0001, spacing) - 1)
    return step > 0 ? step.toPrecision(3) : 'any'
})

// ── formatters ──
const fmtUsd = (nn: number | null) =>
    nn == null ? '—' : nn.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 2 })
const fmtAmt = (nn: number) => Math.abs(nn).toLocaleString('en-US', { maximumFractionDigits: Math.abs(nn) >= 100 ? 2 : 6 })
const fmtPct = (f: number) => (f * 100).toFixed(1) + '%'
const abs = (x: number) => Math.abs(x)
const lowerNum = computed(() => n(lowerPrice.value))
const upperNum = computed(() => n(upperPrice.value))

// held-$ equivalents under the inputs
const have0Usd = computed(() => usd0.value != null ? n(have0.value) * usd0.value : null)
const have1Usd = computed(() => usd1.value != null ? n(have1.value) * usd1.value : null)
const cashNum = computed(() => n(cashUsd.value))

// ── position overlay (optional) — see the planned range against existing ──
// Toggle, OFF by default. Shows the user's existing positions of the SAME PAIR
// (any dex/fee), flagging the exact pool being planned, with the prospective
// range as a dashed row. Reuses PairRangeBar.
const showPositions = ref(false)
// same-pair positions: match on the loaded pool's token symbols (order-agnostic)
const samePairPositions = computed(() => {
    if (!meta.value) return []
    const a = meta.value.symbol0.toLowerCase()
    const b = meta.value.symbol1.toLowerCase()
    const pairKey = [a, b].sort().join('/')
    return positions.positions.filter((p) => {
        if (p.chain !== chain.value) return false
        const k = [p.pool.token0.symbol.toLowerCase(), p.pool.token1.symbol.toLowerCase()].sort().join('/')
        return k === pairKey
    })
})
// prospective entry for the bar, built from the custom-mode tick range + pool meta
const prospectiveEntry = computed(() => {
    if (!meta.value || !tickRange.value) return null
    return {
        tickLower: tickRange.value.tLo,
        tickUpper: tickRange.value.tHi,
        currentTick: meta.value.currentTick,
        decimals0: meta.value.decimals0,
        decimals1: meta.value.decimals1,
        perTickUsd: perTick.value, // the planned position's $/tick (null until sized)
    }
})
// the bar is useful when there's a prospective range (overlay's whole point)
const canOverlay = computed(() => !!prospectiveEntry.value)

// ── persistence (survive tab navigation) ──
function saveState() {
    try {
        localStorage.setItem(LS_KEY, JSON.stringify({
            chain: chain.value, poolAddress: poolAddress.value, mode: mode.value,
            have0: have0.value, have1: have1.value, cashUsd: cashUsd.value,
            targetPct0: targetPct0.value, targetUsd: targetUsd.value,
            lowerPrice: lowerPrice.value, upperPrice: upperPrice.value,
            priceOverride: priceOverride.value, inverted: inverted.value,
        }))
    } catch { /* storage full/blocked — fine */ }
}
// autosave on any input change
watch([chain, poolAddress, mode, have0, have1, cashUsd, targetPct0, targetUsd, lowerPrice, upperPrice, priceOverride, inverted], saveState)

// handoff from Pool Discovery: a pending pool to load, overriding saved state
const PENDING_KEY = 'lp:entryPlanner:pendingPool'
async function loadPendingPool(): Promise<boolean> {
    try {
        const raw = localStorage.getItem(PENDING_KEY)
        if (!raw) return false
        localStorage.removeItem(PENDING_KEY) // consume once
        const p = JSON.parse(raw)
        if (p?.address) {
            chain.value = p.chain ?? 'avalanche'
            poolAddress.value = p.address
            // fresh pool from discovery → clear any stale range so it re-seeds
            lowerPrice.value = ''; upperPrice.value = ''
            await loadPool()
            return true
        }
    } catch { /* ignore */ }
    return false
}
// parent (Toolbox) calls this when switching to the planner after a discovery handoff
defineExpose({ loadPendingPool })

onMounted(async () => {
    // a pending pool from discovery wins over restored state
    if (await loadPendingPool()) return
    try {
        const raw = localStorage.getItem(LS_KEY)
        if (!raw) return
        const s = JSON.parse(raw)
        chain.value = s.chain ?? 'avalanche'
        poolAddress.value = s.poolAddress ?? ''
        mode.value = s.mode ?? 'beginner'
        have0.value = s.have0 ?? ''; have1.value = s.have1 ?? ''; cashUsd.value = s.cashUsd ?? ''
        targetPct0.value = s.targetPct0 ?? '50'; targetUsd.value = s.targetUsd ?? ''
        lowerPrice.value = s.lowerPrice ?? ''; upperPrice.value = s.upperPrice ?? ''
        priceOverride.value = s.priceOverride ?? ''; inverted.value = !!s.inverted
        if (poolAddress.value) await loadPool()
    } catch { /* corrupt state — ignore */ }
})
</script>

<template>
    <div class="planner">
        <h3 class="pl-title">Pair Entry Planner</h3>
        <p class="pl-intro subtle">
            Work out the trade to enter a concentrated-liquidity position from what you already hold —
            including from a token that isn't in the pair. Pure math; it doesn't model competing pool
            depth, so projected fee share isn't included. Your inputs persist across tabs.
        </p>

        <!-- pool selection -->
        <div class="pl-pool">
            <select v-if="knownPools.length" @change="pickKnownPool" class="pl-field">
                <option value="">— your pools —</option>
                <option v-for="kp in knownPools" :key="kp.chain + kp.address" :value="`${kp.chain}|${kp.address}`">
                    {{ kp.label }} · {{ kp.chain }}
                </option>
            </select>
            <select v-model="chain" class="pl-field pl-chain">
                <option value="avalanche">Avalanche</option>
                <option value="ethereum">Ethereum</option>
            </select>
            <input v-model="poolAddress" placeholder="0x pool address" class="pl-field pl-addr num" />
            <button class="pl-load" :disabled="loading" @click="loadPool">{{ loading ? '…' : 'Load pool' }}</button>
        </div>
        <p v-if="loadError" class="pl-error">{{ loadError }}</p>

        <template v-if="meta">
            <!-- pool header -->
            <div class="pl-meta num">
                <strong>{{ meta.symbol0 }} / {{ meta.symbol1 }}</strong>
                <span class="subtle">{{ fmtFeeTier(meta.feeTier) }} · spacing {{ meta.tickSpacing }}</span>
                <button class="pl-flip" @click="inverted = !inverted" title="Flip denomination">⇄ {{ priceUnit
                    }}</button>
            </div>

            <!-- price -->
            <div class="pl-price num">
                <span class="pl-label">Current price</span>
                <strong>{{ dispPrice(currentPrice) }}</strong> <span class="subtle">{{ priceUnit }}</span>
                <span v-if="priceFreshness" class="subtle pl-refreshed"
                    :class="{ stale: !priceWasFresh && (priceAgeMs ?? 0) > 60000 }">{{ priceFreshness }}</span>
                <button class="pl-refresh" @click="refreshPrice(true)" title="Fetch live price (2 calls)">↻
                    live</button>
                <input v-model="priceOverride" placeholder="override (what-if)" class="pl-field pl-override num" />
            </div>

            <!-- holdings: pair tokens + plain cash -->
            <div class="pl-holdings">
                <span class="pl-label">You hold</span>
                <div class="pl-hold-row">
                    <input v-model="have0" type="number" step="any" :placeholder="meta.symbol0" class="pl-field num" />
                    <span class="pl-tok subtle">{{ meta.symbol0 }}</span>
                    <span class="pl-eq subtle">{{ have0Usd != null ? '≈ ' + fmtUsd(have0Usd) : '' }}</span>
                </div>
                <div class="pl-hold-row">
                    <input v-model="have1" type="number" step="any" :placeholder="meta.symbol1" class="pl-field num" />
                    <span class="pl-tok subtle">{{ meta.symbol1 }}</span>
                    <span class="pl-eq subtle">{{ have1Usd != null ? '≈ ' + fmtUsd(have1Usd) : '' }}</span>
                </div>
                <div class="pl-hold-row">
                    <input v-model="cashUsd" type="number" step="any" placeholder="cash" class="pl-field num" />
                    <span class="pl-tok subtle">$ cash</span>
                    <span class="pl-eq subtle">{{ cashNum > 0 ? '≈ ' + fmtUsd(cashNum) : '' }}</span>
                </div>
                <div class="pl-held-total subtle num">Total deployable: {{ fmtUsd(heldUsd) }}</div>
            </div>

            <!-- mode -->
            <div class="pl-modes">
                <button :class="{ active: mode === 'beginner' }" @click="mode = 'beginner'">Beginner (ratio +
                    $)</button>
                <button :class="{ active: mode === 'custom' }" @click="mode = 'custom'">Custom (range)</button>
            </div>

            <!-- beginner: target ratio + $ -->
            <div v-if="mode === 'beginner'" class="pl-mode-in">
                <span class="pl-label">Target</span>
                <input v-model="targetPct0" type="number" step="any" class="pl-field pl-pct num" />
                <span class="subtle">% in {{ meta.symbol0 }} by $</span>
                <input v-model="targetUsd" type="number" step="any" placeholder="$" class="pl-field num pl-deploy-in" />
                <span class="subtle">to deploy <em class="pl-hint">— blank uses all you hold</em></span>
            </div>

            <!-- custom: range (tick-stepped) -->
            <div v-else class="pl-mode-in">
                <span class="pl-label">Range</span>
                <input v-model="lowerPrice" type="number" :step="priceStep" placeholder="lower" class="pl-field num" />
                <span class="subtle">to</span>
                <input v-model="upperPrice" type="number" :step="priceStep" placeholder="upper" class="pl-field num" />
                <span class="subtle">{{ priceUnit }}</span>
            </div>

            <!-- ── OUTPUT ── -->
            <div v-if="result && split" class="pl-out num">
                <!-- trades: always phrased as a direction, never a negative qty -->
                <div class="pl-trade">
                    <span class="pl-label">Trades to enter</span>
                    <ul class="pl-trade-list">
                        <li v-if="abs(result.need0) < 1e-9 && abs(result.need1) < 1e-9" class="ok">
                            Holdings already match — no swap needed.
                        </li>
                        <template v-else>
                            <li v-if="result.need0 > 1e-9"><strong>Buy {{ fmtAmt(result.need0) }} {{ meta.symbol0
                                    }}</strong> <span class="subtle">(~{{ fmtUsd(result.need0 * (usd0 ?? 0)) }})</span>
                            </li>
                            <li v-else-if="result.need0 < -1e-9"><strong>Sell {{ fmtAmt(result.need0) }} {{ meta.symbol0
                                    }}</strong> <span class="subtle">(~{{ fmtUsd(abs(result.need0) * (usd0 ?? 0))
                                    }})</span></li>
                            <li v-if="result.need1 > 1e-9"><strong>Buy {{ fmtAmt(result.need1) }} {{ meta.symbol1
                                    }}</strong> <span class="subtle">(~{{ fmtUsd(result.need1 * (usd1 ?? 0)) }})</span>
                            </li>
                            <li v-else-if="result.need1 < -1e-9"><strong>Sell {{ fmtAmt(result.need1) }} {{ meta.symbol1
                                    }}</strong> <span class="subtle">(~{{ fmtUsd(abs(result.need1) * (usd1 ?? 0))
                                    }})</span></li>
                        </template>
                    </ul>
                    <p v-if="cashNum > 0" class="subtle pl-3note">Your cash is included in the deployable total — fund
                        the buys above from
                        it.</p>
                </div>

                <div class="pl-grid">
                    <div>
                        <span class="pl-label">Target split</span>
                        {{ fmtPct(split.frac0) }} {{ meta.symbol0 }} · {{ fmtPct(split.frac1) }} {{ meta.symbol1 }}
                        <span class="sub">{{ split.source === 'range' ? 'required by this range' : 'your target'
                            }}</span>
                    </div>
                    <div>
                        <span class="pl-label">You'd deposit</span>
                        {{ fmtAmt(result.target0) }} {{ meta.symbol0 }} · {{ fmtAmt(result.target1) }} {{ meta.symbol1
                        }}
                    </div>
                    <div>
                        <span class="pl-label">Position value</span>
                        {{ fmtUsd(result.totalUsd) }}
                    </div>
                    <div v-if="mode === 'custom' && widthPct != null">
                        <span class="pl-label">Range width</span>
                        {{ widthPct.toFixed(1) }}%
                        <span class="sub">lower→upper span</span>
                    </div>
                    <div v-if="mode === 'custom' && perTick != null">
                        <span class="pl-label">Concentration</span>
                        {{ fmtUsd(perTick) }} / tick
                        <span class="sub">tighter range = higher $/tick</span>
                    </div>
                </div>

                <!-- range position bar (custom) -->
                <div v-if="mode === 'custom' && rangePos != null" class="pl-range">
                    <div class="pl-range-track">
                        <div class="pl-range-now" :style="{ left: rangePos * 100 + '%' }"></div>
                    </div>
                    <div class="pl-range-ends subtle">
                        <span>{{ dispPrice(lowerNum) }}</span>
                        <span>current</span>
                        <span>{{ dispPrice(upperNum) }}</span>
                    </div>
                </div>
            </div>

            <!-- position overlay: planned range in context of existing positions -->
            <div v-if="canOverlay" class="pl-overlay">
                <label class="pl-overlay-toggle">
                    <input type="checkbox" v-model="showPositions" />
                    <span>Show my positions</span>
                    <span v-if="samePairPositions.length" class="subtle">
                        — {{ samePairPositions.length }} in {{ meta.symbol0 }}/{{ meta.symbol1 }}
                    </span>
                    <span v-else class="subtle">— none held in this pair yet</span>
                </label>
                <div v-if="showPositions && prospectiveEntry" class="pl-overlay-bar">
                    <PlannerRangeBar :positions="samePairPositions" :prospective="prospectiveEntry"
                        :highlight-pool="poolAddress" />
                    <p class="subtle pl-overlay-note">
                        The dashed <strong>PLAN</strong> row is your prospective range; the gold dot flags positions
                        in the exact pool you're planning.
                    </p>
                </div>
            </div>
        </template>
    </div>
</template>

<style scoped>
.planner {
    max-width: 760px;
}

.pl-title {
    margin: 0 0 4px;
    font-size: 16px;
}

.pl-intro {
    margin: 0 0 16px;
    font-size: 12.5px;
    line-height: 1.5;
}

.pl-pool,
.pl-price,
.pl-modes,
.pl-mode-in {
    display: flex;
    gap: 8px;
    align-items: center;
    flex-wrap: wrap;
    margin-bottom: 10px;
}

.pl-field {
    padding: 5px 8px;
    font-size: 12.5px;
    background: var(--panel);
    border: 1px solid var(--line);
    border-radius: 5px;
    color: var(--text);
    min-width: 0;
}

.pl-addr {
    flex: 1;
    min-width: 200px;
}

.pl-chain {
    max-width: 130px;
}

.pl-override {
    max-width: 160px;
}

.pl-pct {
    max-width: 80px;
}

.pl-deploy-in {
    max-width: 90px;
}

.pl-hint {
    font-style: normal;
    font-size: 10.5px;
    opacity: 0.8;
}

.pl-label {
    font-size: 10.5px;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--muted);
}

.pl-load,
.pl-refresh,
.pl-flip {
    background: var(--panel);
    border: 1px solid var(--line);
    color: var(--text);
    border-radius: 5px;
    padding: 5px 10px;
    font-size: 12px;
    cursor: pointer;
}

.pl-load {
    background: var(--gold);
    color: #1a1a1a;
    border: none;
}

.pl-load:disabled {
    opacity: 0.6;
}

.pl-flip {
    font-size: 11px;
    color: var(--gold);
}

.pl-refresh {
    padding: 5px 8px;
}

.pl-error {
    font-size: 12px;
    color: var(--red);
    margin: 4px 0 10px;
}

.pl-meta {
    display: flex;
    align-items: baseline;
    gap: 10px;
    margin: 14px 0 8px;
    padding-top: 12px;
    border-top: 1px solid var(--line);
}

.pl-meta strong {
    font-size: 15px;
}

.pl-refreshed {
    margin-left: 4px;
}

.pl-refreshed.stale {
    color: var(--amber);
}

/* holdings block */
.pl-holdings {
    margin-bottom: 12px;
}

.pl-holdings>.pl-label {
    display: block;
    margin-bottom: 6px;
}

.pl-hold-row {
    display: flex;
    gap: 8px;
    align-items: center;
    margin-bottom: 6px;
}

.pl-hold-row .pl-field {
    width: 140px;
    flex: none;
}

.pl-tok {
    min-width: 56px;
}

.pl-eq {
    font-size: 11.5px;
}

/* sits right next to the token label, not far right */
.pl-held-total {
    margin-top: 4px;
    font-size: 12px;
}

.pl-modes button {
    border: 1px solid var(--line);
    background: var(--panel);
    color: var(--muted);
    border-radius: 6px;
    padding: 4px 12px;
    font-size: 12.5px;
    cursor: pointer;
}

.pl-modes button.active {
    color: var(--text);
    border-color: var(--gold);
}

.pl-out {
    margin-top: 12px;
    padding: 12px 14px;
    border: 1px solid color-mix(in srgb, var(--gold) 30%, var(--line));
    border-radius: 8px;
    background: color-mix(in srgb, var(--gold) 4%, transparent);
}

.pl-trade {
    margin-bottom: 12px;
}

.pl-trade-list {
    list-style: none;
    margin: 4px 0 0;
    padding: 0;
}

.pl-trade-list li {
    font-size: 14px;
    margin: 2px 0;
}

.pl-trade-list li.ok {
    color: var(--green);
}

.pl-trade-list strong {
    color: var(--gold);
}

.pl-3note {
    margin: 6px 0 0;
    font-size: 11px;
}

.pl-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
    gap: 10px 16px;
    font-size: 13px;
}

.pl-grid .pl-label {
    display: block;
}

.pl-grid .sub {
    display: block;
    font-size: 10.5px;
    color: var(--muted);
}

.pl-range {
    margin-top: 14px;
}

.pl-range-track {
    position: relative;
    height: 6px;
    background: var(--panel);
    border: 1px solid var(--line);
    border-radius: 3px;
}

.pl-range-now {
    position: absolute;
    top: -3px;
    width: 2px;
    height: 12px;
    background: var(--green);
    transform: translateX(-50%);
}

.pl-range-ends {
    display: flex;
    justify-content: space-between;
    font-size: 10.5px;
    margin-top: 4px;
}

/* position overlay */
.pl-overlay {
    margin-top: 16px;
    border-top: 1px solid var(--line);
    padding-top: 12px;
}

.pl-overlay-toggle {
    display: flex;
    align-items: center;
    gap: 7px;
    font-size: 12.5px;
    cursor: pointer;
}

.pl-overlay-toggle input {
    cursor: pointer;
}

.pl-overlay-bar {
    margin-top: 8px;
}

.pl-overlay-note {
    font-size: 11px;
    margin: 6px 0 0;
    line-height: 1.5;
}
</style>