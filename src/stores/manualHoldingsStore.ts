import { defineStore } from 'pinia'
import type { ChainKey } from '../config/contracts'
import { getCurrentPrice, getHistoricalPrice } from '../services/priceService'

/**
 * manualHoldingsStore — user-entered cash holdings and external debt that the
 * software can't read on-chain, folded into the DeFi-wide portfolio totals.
 *
 *  - Cash:  token (address+chain) + quantity + entry date. Valued LIVE; entry
 *           value kept for a P&L view. Feeds GROSS VALUE.
 *  - Debt:  a USD amount + date + label. Static (no interest). Feeds TOTAL DEBT.
 *
 * Known-token registry: manually-added tokens are persisted here so the user
 * enters an address once, then picks from a dropdown. Auto-discovered tokens
 * (from positions/lending) are merged in by a getter elsewhere — NOT stored here,
 * so they stay live. This store only persists what the user explicitly added.
 *
 * All persisted to localStorage. Per-browser (noted in roadmap).
 */

export interface KnownToken {
    chain: ChainKey
    address: string
    symbol: string
}

export interface CashHolding {
    id: string // local uid
    chain: ChainKey
    address: string
    symbol: string
    quantity: number
    entryTs: number
    entryPriceUsd: number | null // price at time of entry (for P&L); null if unresolved
    // live fields, refreshed:
    currentPriceUsd: number | null
    inLtv: boolean // counts toward LTV (for coverage); default false
}

export interface DebtEntry {
    id: string
    label: string
    usd: number
    entryTs: number
    inLtv: boolean // counts toward LTV (for coverage); default false
}

interface PersistShape {
    cash: CashHolding[]
    debt: DebtEntry[]
    knownTokens: KnownToken[]
}

const LS_KEY = 'lp-tracker:manual-holdings:v1'

function load(): PersistShape {
    try {
        const raw = localStorage.getItem(LS_KEY)
        if (raw) return JSON.parse(raw) as PersistShape
    } catch {
        /* corrupt — start fresh */
    }
    return { cash: [], debt: [], knownTokens: [] }
}

const uid = () => Math.random().toString(36).slice(2, 10)

export const useManualHoldingsStore = defineStore('manualHoldings', {
    state: () => load(),
    getters: {
        /** Live USD value of all cash holdings (quantity × current price). */
        totalCashUsd: (s): number =>
            s.cash.reduce((sum, c) => sum + (c.currentPriceUsd != null ? c.quantity * c.currentPriceUsd : 0), 0),
        /** Entry-cost USD of all cash holdings (quantity × entry price). */
        totalCashEntryUsd: (s): number =>
            s.cash.reduce((sum, c) => sum + (c.entryPriceUsd != null ? c.quantity * c.entryPriceUsd : 0), 0),
        /** Total external debt USD. */
        totalDebtUsd: (s): number => s.debt.reduce((sum, d) => sum + d.usd, 0),
        /** Cash P&L = current value − entry cost (only over holdings with both prices). */
        cashPnlUsd(): number {
            return this.totalCashUsd - this.totalCashEntryUsd
        },
        hasHoldings: (s): boolean => s.cash.length > 0 || s.debt.length > 0,
        /** Cash flagged as leverage collateral (counts toward LTV supplied). */
        ltvCollateralUsd: (s): number =>
            s.cash.reduce((sum, c) => sum + (c.inLtv && c.currentPriceUsd != null ? c.quantity * c.currentPriceUsd : 0), 0),
        /** Debt flagged as leverage (counts toward LTV borrowed). */
        ltvDebtUsd: (s): number =>
            s.debt.reduce((sum, d) => sum + (d.inLtv ? d.usd : 0), 0),
    },
    actions: {
        persist() {
            try {
                const data: PersistShape = { cash: this.cash, debt: this.debt, knownTokens: this.knownTokens }
                localStorage.setItem(LS_KEY, JSON.stringify(data))
            } catch {
                /* quota/unavailable — in-memory still works this session */
            }
        },

        /** Add a token to the remembered registry (dedup by chain:address). */
        rememberToken(t: KnownToken) {
            const key = `${t.chain}:${t.address.toLowerCase()}`
            if (!this.knownTokens.some((k) => `${k.chain}:${k.address.toLowerCase()}` === key)) {
                this.knownTokens.push({ ...t, address: t.address.toLowerCase() })
                this.persist()
            }
        },
        forgetToken(chain: ChainKey, address: string) {
            const key = `${chain}:${address.toLowerCase()}`
            this.knownTokens = this.knownTokens.filter(
                (k) => `${k.chain}:${k.address.toLowerCase()}` !== key,
            )
            this.persist()
        },

        /**
         * Add a cash holding. Resolves entry + current price. Returns an error string
         * if the token can't be priced (so the UI can show "couldn't find X").
         */
        async addCash(input: {
            chain: ChainKey
            address: string
            symbol: string
            quantity: number
            entryTs: number
            inLtv: boolean
        }): Promise<string | null> {
            const currentPriceUsd = await getCurrentPrice(input.chain, input.address)
            if (currentPriceUsd == null) {
                return `Couldn't find a price for ${input.symbol || input.address} on ${input.chain} — check the contract address / CoinGecko listing.`
            }
            // entry price: try historical at entry date; fall back to current if unavailable
            let entryPriceUsd: number | null = null
            try {
                entryPriceUsd = await getHistoricalPrice(input.chain, input.address, input.entryTs, input.symbol)
            } catch {
                entryPriceUsd = null
            }
            this.cash.push({
                id: uid(),
                chain: input.chain,
                address: input.address.toLowerCase(),
                symbol: input.symbol,
                quantity: input.quantity,
                entryTs: input.entryTs,
                entryPriceUsd,
                currentPriceUsd,
                inLtv: input.inLtv,
            })
            this.rememberToken({ chain: input.chain, address: input.address, symbol: input.symbol })
            this.persist()
            return null
        },
        removeCash(id: string) {
            this.cash = this.cash.filter((c) => c.id !== id)
            this.persist()
        },

        addDebt(input: { label: string; usd: number; entryTs: number; inLtv: boolean }) {
            this.debt.push({ id: uid(), label: input.label, usd: input.usd, entryTs: input.entryTs, inLtv: input.inLtv })
            this.persist()
        },
        removeDebt(id: string) {
            this.debt = this.debt.filter((d) => d.id !== id)
            this.persist()
        },

        /** Re-fetch current prices for all cash holdings (called on refresh). */
        async refreshPrices() {
            await Promise.all(
                this.cash.map(async (c) => {
                    const price = await getCurrentPrice(c.chain, c.address)
                    if (price != null) c.currentPriceUsd = price
                }),
            )
            this.persist()
        },
    },
})