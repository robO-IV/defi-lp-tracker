<script setup lang="ts">
import { ref, computed } from 'vue'
import { useManualHoldingsStore, type KnownToken } from '../stores/manualHoldingsStore'
import { usePositionsStore } from '../stores/positionsStore'
import { useLendingStore } from '../stores/lendingStore'
import type { ChainKey } from '../config/contracts'

const manual = useManualHoldingsStore()
const positions = usePositionsStore()
const lending = useLendingStore()
const cashInLtv = ref(false)
const debtInLtv = ref(false)
const open = ref(false)
const mode = ref<'cash' | 'debt'>('cash')

// ── known-token dropdown: manual registry + auto-discovered (positions + lending) ──
const knownTokens = computed<KnownToken[]>(() => {
    const map = new Map<string, KnownToken>()
    for (const p of positions.positions) {
        for (const t of [p.pool.token0, p.pool.token1]) {
            const key = `${p.chain}:${t.address.toLowerCase()}`
            if (!map.has(key)) map.set(key, { chain: p.chain, address: t.address.toLowerCase(), symbol: t.symbol })
        }
    }
    for (const m of lending.benqi) {
        const key = `avalanche:${m.underlyingAddress.toLowerCase()}`
        if (!map.has(key)) map.set(key, { chain: 'avalanche', address: m.underlyingAddress.toLowerCase(), symbol: m.symbol })
    }
    for (const t of manual.knownTokens) {
        const key = `${t.chain}:${t.address.toLowerCase()}`
        if (!map.has(key)) map.set(key, t)
    }
    return [...map.values()].sort((a, b) => a.symbol.localeCompare(b.symbol))
})

// ── cash entry form ──
const cashChain = ref<ChainKey>('avalanche')
const cashAddress = ref('')
const cashSymbol = ref('')
const cashQty = ref('')
const cashDate = ref(new Date().toISOString().slice(0, 10))
const cashError = ref('')
const cashBusy = ref(false)

function pickToken(e: Event) {
    const key = (e.target as HTMLSelectElement).value
    if (!key) return
    const t = knownTokens.value.find((k) => `${k.chain}:${k.address}` === key)
    if (t) {
        cashChain.value = t.chain
        cashAddress.value = t.address
        cashSymbol.value = t.symbol
    }
}

async function submitCash() {
    cashError.value = ''
    const qty = parseFloat(cashQty.value)
    if (!cashAddress.value || Number.isNaN(qty) || qty <= 0) {
        cashError.value = 'Enter a token address and a positive quantity.'
        return
    }
    cashBusy.value = true
    const err = await manual.addCash({
        chain: cashChain.value,
        address: cashAddress.value.trim(),
        symbol: cashSymbol.value.trim() || cashAddress.value.slice(0, 6),
        quantity: qty,
        entryTs: Math.floor(new Date(cashDate.value).getTime() / 1000),
        inLtv: cashInLtv.value,
    })
    cashBusy.value = false
    if (err) {
        cashError.value = err
        return
    }
    cashAddress.value = ''
    cashSymbol.value = ''
    cashQty.value = ''
}

// ── debt entry form ──
const debtLabel = ref('')
const debtUsd = ref('')
const debtDate = ref(new Date().toISOString().slice(0, 10))
const debtError = ref('')

function submitDebt() {
    debtError.value = ''
    const usd = parseFloat(debtUsd.value)
    if (Number.isNaN(usd) || usd <= 0) {
        debtError.value = 'Enter a positive USD amount.'
        return
    }
    manual.addDebt({
        label: debtLabel.value.trim() || 'External debt',
        usd,
        entryTs: Math.floor(new Date(debtDate.value).getTime() / 1000),
        inLtv: debtInLtv.value,
    })
    debtLabel.value = ''
    debtUsd.value = ''
}

const fmtUsd = (n: number | null) =>
    n == null ? '—' : n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 2 })

function cashValue(c: { quantity: number; currentPriceUsd: number | null }) {
    return c.currentPriceUsd != null ? c.quantity * c.currentPriceUsd : null
}
function cashPnl(c: { quantity: number; currentPriceUsd: number | null; entryPriceUsd: number | null }) {
    if (c.currentPriceUsd == null || c.entryPriceUsd == null) return null
    return c.quantity * (c.currentPriceUsd - c.entryPriceUsd)
}
const chainLabel = (c: string) => (c === 'avalanche' ? 'Avalanche' : c === 'ethereum' ? 'Ethereum' : c)
const fmtDate = (ts: number) => new Date(ts * 1000).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
</script>

<template>
    <div class="manual-panel">
        <button class="mp-toggle" @click="open = !open">
            <span>{{ open ? '▾' : '▸' }}</span>
            Cash &amp; debt
            <span v-if="manual.hasHoldings" class="mp-badge num">
                {{ fmtUsd(manual.totalCashUsd) }} cash · {{ fmtUsd(manual.totalDebtUsd) }} debt
            </span>
        </button>

        <div v-if="open" class="mp-body">
            <div class="mp-tabs">
                <button :class="{ active: mode === 'cash' }" @click="mode = 'cash'">Cash</button>
                <button :class="{ active: mode === 'debt' }" @click="mode = 'debt'">Debt</button>
            </div>

            <!-- CASH -->
            <template v-if="mode === 'cash'">
                <!-- grid form: wraps into rows within the panel instead of stretching it -->
                <div class="mp-form mp-form-cash">
                    <select v-if="knownTokens.length" @change="pickToken" class="mp-field mp-span2">
                        <option value="">— known tokens —</option>
                        <option v-for="t in knownTokens" :key="t.chain + t.address" :value="`${t.chain}:${t.address}`">
                            {{ t.symbol }} ({{ chainLabel(t.chain) }})
                        </option>
                    </select>
                    <select v-model="cashChain" class="mp-field">
                        <option value="avalanche">Avalanche</option>
                        <option value="ethereum">Ethereum</option>
                    </select>
                    <input v-model="cashAddress" placeholder="0x token address" class="mp-field mp-span2 num" />
                    <input v-model="cashSymbol" placeholder="symbol" class="mp-field num" />
                    <input v-model="cashQty" type="number" step="any" placeholder="quantity" class="mp-field num" />
                    <input v-model="cashDate" type="date" class="mp-field num" />
                    <label class="mp-field mp-ltv"
                        title="Count this as collateral in your LTV. Use for assets that back leverage on a chain/protocol the tool can't read. Leave off for wallet cash you're just tracking.">
                        <input type="checkbox" v-model="cashInLtv" /> in LTV
                    </label>
                    <button class="mp-field mp-add" :disabled="cashBusy" @click="submitCash">{{ cashBusy ? '…' : 'Add'
                        }}</button>
                </div>
                <p class="mp-find">
                    Need an address? <a href="https://www.geckoterminal.com" target="_blank" rel="noopener">Find it on
                        GeckoTerminal ↗</a>
                </p>
                <p v-if="cashInLtv" class="mp-suggest">
                    Counting this cash as LTV collateral — leave off for wallet cash you're only tracking.
                </p>
                <p v-if="cashError" class="mp-error">{{ cashError }}</p>

                <ul v-if="manual.cash.length" class="mp-list num">
                    <li v-for="c in manual.cash" :key="c.id">
                        <span class="mp-l-sym">{{ c.quantity.toLocaleString('en-US', { maximumFractionDigits: 4 }) }} {{
                            c.symbol }}</span>
                        <span v-if="c.inLtv" class="mp-ltv-tag" title="Counted as collateral in your LTV">LTV</span>
                        <span class="mp-l-val">{{ fmtUsd(cashValue(c)) }}</span>
                        <span v-if="cashPnl(c) != null" class="mp-l-pnl"
                            :class="{ pos: (cashPnl(c) ?? 0) > 0, neg: (cashPnl(c) ?? 0) < 0 }">
                            {{ (cashPnl(c) ?? 0) >= 0 ? '+' : '' }}{{ fmtUsd(cashPnl(c)) }}
                        </span>
                        <span v-else class="mp-l-pnl subtle">—</span>
                        <button class="mp-del" @click="manual.removeCash(c.id)" title="Remove">×</button>
                    </li>
                </ul>
            </template>

            <!-- DEBT -->
            <template v-else>
                <div class="mp-form mp-form-debt">
                    <input v-model="debtLabel" placeholder="label (e.g. personal loan)" class="mp-field mp-span2 num" />
                    <input v-model="debtUsd" type="number" step="any" placeholder="USD amount" class="mp-field num" />
                    <input v-model="debtDate" type="date" class="mp-field num" />
                    <label class="mp-field mp-ltv"
                        title="Count this as borrowed in your LTV. Use for leverage debt on an unsupported protocol. Leave off for traditional/credit debt unrelated to your DeFi leverage.">
                        <input type="checkbox" v-model="debtInLtv" /> in LTV
                    </label>
                    <button class="mp-field mp-add" @click="submitDebt">Add</button>
                </div>
                <p v-if="debtInLtv" class="mp-suggest">
                    Counting this debt in LTV — consider also adding the collateral that backs it, or your LTV will read
                    higher than reality. (Fiat/credit loans usually should NOT be in LTV.)
                </p>
                <p v-if="debtError" class="mp-error">{{ debtError }}</p>

                <ul v-if="manual.debt.length" class="mp-list num">
                    <li v-for="d in manual.debt" :key="d.id">
                        <span class="mp-l-sym">{{ d.label }}</span>
                        <span v-if="d.inLtv" class="mp-ltv-tag" title="Counted as borrowed in your LTV">LTV</span>
                        <span class="subtle mp-l-date">{{ fmtDate(d.entryTs) }}</span>
                        <span class="mp-l-val">{{ fmtUsd(d.usd) }}</span>
                        <button class="mp-del" @click="manual.removeDebt(d.id)" title="Remove">×</button>
                    </li>
                </ul>
            </template>

            <details v-if="manual.knownTokens.length" class="mp-known-manage">
                <summary class="subtle">Remembered tokens ({{ manual.knownTokens.length }})</summary>
                <ul class="num">
                    <li v-for="t in manual.knownTokens" :key="t.chain + t.address">
                        {{ t.symbol }} <span class="subtle">{{ chainLabel(t.chain) }}</span>
                        <button class="mp-del" @click="manual.forgetToken(t.chain, t.address)" title="Forget">×</button>
                    </li>
                </ul>
            </details>
        </div>
    </div>
</template>

<style scoped>
.manual-panel {
    min-width: 240px;
    max-width: 440px;
    /* keep the tool compact so it can't stretch the summary row */
}

.mp-toggle {
    border: none;
    background: none;
    color: var(--text);
    cursor: pointer;
    font-size: 13px;
    display: inline-flex;
    align-items: center;
    gap: 8px;
    padding: 2px 0;
}

.mp-toggle span {
    color: var(--muted);
}

.mp-badge {
    font-size: 11.5px;
    color: var(--muted);
    font-weight: normal;
}

.mp-body {
    margin-top: 12px;
    padding: 14px;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--panel-2);
}

.mp-tabs {
    display: flex;
    gap: 6px;
    margin-bottom: 12px;
}

.mp-tabs button {
    border: 1px solid var(--line);
    background: var(--panel);
    color: var(--muted);
    border-radius: 6px;
    padding: 3px 12px;
    font-size: 12.5px;
    cursor: pointer;
}

.mp-tabs button.active {
    color: var(--text);
    border-color: var(--gold);
}

/* GRID form — columns that wrap into rows inside the panel, never stretch it */
.mp-form {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 6px;
    align-items: center;
}

.mp-field {
    min-width: 0;
    /* allow grid cells to shrink instead of overflowing */
    width: 100%;
    box-sizing: border-box;
    padding: 5px 8px;
    font-size: 12.5px;
    background: var(--panel);
    border: 1px solid var(--line);
    border-radius: 5px;
    color: var(--text);
}

.mp-span2 {
    grid-column: 1 / -1;
}

/* full-width rows for the long fields */

.mp-ltv {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    color: var(--muted);
    cursor: pointer;
    border: none;
    background: none;
    padding: 5px 0;
}

.mp-add {
    background: var(--gold);
    border: none;
    color: #1a1a1a;
    cursor: pointer;
    font-weight: 600;
}

.mp-add:disabled {
    opacity: 0.6;
}

.mp-suggest {
    font-size: 11px;
    color: var(--gold);
    margin: 8px 0 0;
    line-height: 1.4;
}

.mp-find {
    font-size: 11px;
    margin: 8px 0 0;
    color: var(--muted);
}

.mp-find a {
    color: var(--gold);
}

.mp-error {
    font-size: 11.5px;
    color: var(--red);
    margin: 8px 0 0;
}

.mp-list {
    list-style: none;
    margin: 12px 0 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 6px;
}

.mp-list li {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 12.5px;
}

.mp-l-sym {
    min-width: 90px;
}

.mp-l-date {
    font-size: 11px;
}

.mp-l-val {
    margin-left: auto;
}

.mp-l-pnl.pos {
    color: var(--green);
}

.mp-l-pnl.neg {
    color: var(--red);
}

/* LTV flag — visible at a glance on each entry */
.mp-ltv-tag {
    font-size: 9.5px;
    font-weight: 700;
    letter-spacing: 0.04em;
    color: var(--amber);
    border: 1px solid color-mix(in srgb, var(--amber) 45%, var(--line));
    border-radius: 99px;
    padding: 0 6px;
    line-height: 1.5;
}

.mp-del {
    border: none;
    background: none;
    color: var(--muted);
    cursor: pointer;
    font-size: 15px;
    line-height: 1;
    padding: 0 4px;
}

.mp-del:hover {
    color: var(--red);
}

.mp-known-manage {
    margin-top: 14px;
    font-size: 12px;
}

.mp-known-manage ul {
    list-style: none;
    margin: 8px 0 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 4px;
}

.mp-known-manage li {
    display: flex;
    align-items: center;
    gap: 8px;
}
</style>