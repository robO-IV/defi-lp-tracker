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
    // auto-discovered from positions
    for (const p of positions.positions) {
        for (const t of [p.pool.token0, p.pool.token1]) {
            const key = `${p.chain}:${t.address.toLowerCase()}`
            if (!map.has(key)) map.set(key, { chain: p.chain, address: t.address.toLowerCase(), symbol: t.symbol })
        }
    }
    // auto-discovered from Benqi lending underlyings (Avalanche)
    for (const m of lending.benqi) {
        const key = `avalanche:${m.underlyingAddress.toLowerCase()}`
        if (!map.has(key)) map.set(key, { chain: 'avalanche', address: m.underlyingAddress.toLowerCase(), symbol: m.symbol })
    }
    // manually-remembered tokens (may add ones not auto-discovered)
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

// pick a known token → fill address+symbol+chain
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

// per-holding live value + P&L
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
                <div class="mp-form">
                    <select v-if="knownTokens.length" @change="pickToken" class="mp-known">
                        <option value="">— known tokens —</option>
                        <option v-for="t in knownTokens" :key="t.chain + t.address" :value="`${t.chain}:${t.address}`">
                            {{ t.symbol }} ({{ chainLabel(t.chain) }})
                        </option>
                    </select>
                    <select v-model="cashChain" class="mp-chain">
                        <option value="avalanche">Avalanche</option>
                        <option value="ethereum">Ethereum</option>
                    </select>
                    <input v-model="cashAddress" placeholder="0x token address" class="num" />
                    <input v-model="cashSymbol" placeholder="symbol" class="mp-sym" />
                    <input v-model="cashQty" type="number" step="any" placeholder="quantity" class="num mp-qty" />
                    <input v-model="cashDate" type="date" class="num" />
                    <label class="mp-ltv"
                        title="Count this as collateral in your LTV. Use for assets that back leverage on a chain/protocol the tool can't read. Leave off for wallet cash you're just tracking.">
                        <input type="checkbox" v-model="cashInLtv" /> in LTV
                    </label>
                    <button class="mp-add" :disabled="cashBusy" @click="submitCash">{{ cashBusy ? '…' : 'Add'
                        }}</button>
                </div>
                <p class="mp-find">
                    Need an address? <a href="https://www.geckoterminal.com" target="_blank" rel="noopener">Find it on
                        GeckoTerminal ↗</a>
                </p>
                <p v-if="cashError" class="mp-error">{{ cashError }}</p>

                <ul v-if="manual.cash.length" class="mp-list num">
                    <li v-for="c in manual.cash" :key="c.id">
                        <span class="mp-l-sym">{{ c.quantity.toLocaleString('en-US', { maximumFractionDigits: 4 }) }} {{
                            c.symbol }}</span>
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
                <div class="mp-form">
                    <input v-model="debtLabel" placeholder="label (e.g. personal loan)" class="mp-sym" />
                    <input v-model="debtUsd" type="number" step="any" placeholder="USD amount" class="num mp-qty" />
                    <input v-model="debtDate" type="date" class="num" />
                    <label class="mp-ltv"
                        title="Count this as borrowed in your LTV. Use for leverage debt on an unsupported protocol. Leave off for traditional/credit debt unrelated to your DeFi leverage.">
                        <input type="checkbox" v-model="debtInLtv" /> in LTV
                    </label>
                    <button class="mp-add" @click="submitDebt">Add</button>
                </div>
                <p v-if="debtInLtv" class="mp-suggest">
                    Counting this debt in LTV — consider also adding the collateral that backs it, or your LTV will read
                    higher than reality.
                </p>
                <p v-if="debtError" class="mp-error">{{ debtError }}</p>

                <ul v-if="manual.debt.length" class="mp-list num">
                    <li v-for="d in manual.debt" :key="d.id">
                        <span class="mp-l-sym">{{ d.label }}</span>
                        <span class="subtle">{{ fmtDate(d.entryTs) }}</span>
                        <span class="mp-l-val">{{ fmtUsd(d.usd) }}</span>
                        <button class="mp-del" @click="manual.removeDebt(d.id)" title="Remove">×</button>
                    </li>
                </ul>
            </template>

            <!-- known-token cleanup -->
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
.mp-ltv {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-size: 12px;
    color: var(--muted);
    cursor: pointer;
}

.mp-suggest {
    font-size: 11px;
    color: var(--gold);
    margin: 8px 0 0;
    line-height: 1.4;
}

.manual-panel {
    min-width: 240px;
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

.mp-form {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    align-items: center;
}

.mp-form input,
.mp-form select {
    padding: 5px 8px;
    font-size: 12.5px;
    background: var(--panel);
    border: 1px solid var(--line);
    border-radius: 5px;
    color: var(--text);
}

.mp-form input.num {
    width: 130px;
}

.mp-sym {
    width: 90px;
}

.mp-qty {
    width: 100px;
}

.mp-known,
.mp-chain {
    max-width: 150px;
}

.mp-add {
    background: var(--gold);
    border: none;
    color: #1a1a1a;
    border-radius: 5px;
    padding: 5px 14px;
    font-size: 12.5px;
    cursor: pointer;
}

.mp-add:disabled {
    opacity: 0.6;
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
    gap: 10px;
    font-size: 12.5px;
}

.mp-l-sym {
    min-width: 110px;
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