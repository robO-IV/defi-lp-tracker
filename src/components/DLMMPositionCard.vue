<script setup lang="ts">
import { computed } from 'vue'
import type { DlmmPosition } from '../services/dlmmService'

const props = defineProps<{ position: DlmmPosition }>()
const p = computed(() => props.position)

const fmtUsd = (n: number | null) =>
    n == null ? '—' : n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 2 })
const fmtAmt = (n: number) =>
    n.toLocaleString('en-US', { maximumFractionDigits: Math.abs(n) >= 100 ? 2 : 4 })

// token value split (% of position per token)
const split = computed(() => {
    const vx = p.value.valueXUsd
    const vy = p.value.valueYUsd
    if (vx == null || vy == null) return null
    const total = vx + vy
    if (total <= 0) return null
    return { vx, vy, pctX: (vx / total) * 100, pctY: (vy / total) * 100 }
})

// bin price via (1 + binStep/1e4)^(id - 2^23)
const ACTIVE_REF = 8388608
const binPrice = (id: number) => {
    const raw = (1 + p.value.binStep / 10000) ** (id - ACTIVE_REF)
    return raw * 10 ** (p.value.decimalsX - p.value.decimalsY)
}
const priceLow = computed(() => binPrice(p.value.binIds[0]))
const priceHigh = computed(() => binPrice(p.value.binIds[p.value.binIds.length - 1]))
const priceNow = computed(() => binPrice(p.value.activeId))
const fmtPrice = (n: number) => (n >= 1000 ? n.toLocaleString('en-US', { maximumFractionDigits: 0 }) : n.toPrecision(4))

// active-price marker position (0–100%) across the bin span, by bin id (linear in id)
const nowPct = computed(() => {
    const ids = p.value.binIds
    if (ids.length < 2) return 50
    const lo = ids[0]
    const hi = ids[ids.length - 1]
    const frac = (p.value.activeId - lo) / (hi - lo)
    return Math.min(100, Math.max(0, frac * 100))
})

const truncate = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`
</script>

<template>
    <article class="card dlmm-card">
        <header class="card-head">
            <div class="title">
                <strong>{{ p.symbolX }} / {{ p.symbolY }}</strong>
                <span class="dex-tag">Pharaoh DLMM</span>
                <span class="bins-tag num">{{ p.binCount }} bins · {{ (p.binStep / 100).toFixed(2) }}% step</span>
            </div>
            <span class="status" :class="p.inRange ? 'ok' : 'warn'">
                <span class="dot"></span>{{ p.inRange ? 'In range' : 'Out of range' }}
            </span>
        </header>

        <!-- price range bar -->
        <div class="range">
            <div class="range-ends num">
                <span>{{ fmtPrice(priceLow) }}</span>
                <span>{{ fmtPrice(priceHigh) }}</span>
            </div>
            <div class="range-track">
                <div class="range-now" :style="{ left: nowPct + '%' }" :class="{ off: !p.inRange }"></div>
            </div>
            <div class="range-now-label num" :class="{ off: !p.inRange }" :style="{ left: nowPct + '%' }">
                {{ fmtPrice(priceNow) }}
            </div>
        </div>

        <dl class="metrics num">
            <div>
                <dt>Value</dt>
                <dd>{{ fmtUsd(p.valueUsd) }}</dd>
                <dd v-if="split" class="subtle">
                    {{ fmtUsd(split.vx) }} {{ p.symbolX }} ({{ split.pctX.toFixed(0) }}%) ·
                    {{ fmtUsd(split.vy) }} {{ p.symbolY }} ({{ split.pctY.toFixed(0) }}%)
                </dd>
            </div>
            <div>
                <dt>Tokens</dt>
                <dd class="subtle">{{ fmtAmt(p.amountX) }} {{ p.symbolX }}</dd>
                <dd class="subtle">{{ fmtAmt(p.amountY) }} {{ p.symbolY }}</dd>
            </div>
            <div>
                <dt>Pool</dt>
                <dd class="subtle">{{ truncate(p.pool) }}</dd>
                <dd class="subtle">bin step {{ p.binStep }}</dd>
            </div>
        </dl>
    </article>
</template>

<style scoped>
.dlmm-card {
    padding: 18px 20px;
}

.card-head {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
}

.title {
    display: flex;
    align-items: baseline;
    gap: 10px;
}

.title strong {
    font-size: 16px;
}

.dex-tag {
    font-size: 11px;
    color: var(--gold);
    border: 1px solid var(--line);
    border-radius: 99px;
    padding: 2px 8px;
}

.bins-tag {
    font-size: 11px;
    color: var(--muted);
}

.status {
    font-size: 12.5px;
    display: inline-flex;
    align-items: center;
    gap: 6px;
}

.status .dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    display: inline-block;
}

.status.ok {
    color: var(--green);
}

.status.ok .dot {
    background: var(--green);
}

.status.warn {
    color: var(--amber);
}

.status.warn .dot {
    background: var(--amber);
}

.range {
    position: relative;
    margin: 16px 0 24px;
}

.range-ends {
    display: flex;
    justify-content: space-between;
    font-size: 11px;
    color: var(--muted);
    margin-bottom: 4px;
}

.range-track {
    position: relative;
    height: 4px;
    background: var(--panel-2);
    border-radius: 2px;
}

.range-now {
    position: absolute;
    top: -3px;
    width: 2px;
    height: 10px;
    background: var(--green);
    border-radius: 1px;
    transform: translateX(-50%);
}

.range-now.off {
    background: var(--amber);
}

.range-now-label {
    position: absolute;
    top: 12px;
    transform: translateX(-50%);
    font-size: 10.5px;
    color: var(--green);
}

.range-now-label.off {
    color: var(--amber);
}

.metrics {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
    gap: 14px;
    margin: 0;
}

.metrics dt {
    font-size: 11px;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: var(--muted);
}

.metrics dd {
    margin: 2px 0 0;
    font-size: 15px;
}

.metrics dd.subtle {
    font-size: 12px;
    color: var(--muted);
}
</style>