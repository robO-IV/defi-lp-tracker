import { ref } from 'vue'
import { usePositionsStore } from '../stores/positionsStore'
import { usePositionHistoryStore, type ObserveItem } from '../stores/positionHistoryStore'
import { useLendingStore } from '../stores/lendingStore'
import { historyDayToPositions } from '../services/historyToPositions'
import { historyToLending, type LendingSnapshotItem } from '../services/historyToLending'
import { historyDayToDlmm, type DlmmSnapshotItem } from '../services/historyToDlmm'
import { seedLineageFromHistory } from '../services/historyToLineage'
import { seedClaimsFromHistory } from '../services/historyToClaims'
import { seedCategoriesFromHistory } from '../services/historyToCategories'
import { useCorrelationStore } from '../stores/correlationStore'

/**
 * useHistoryRestore — load the Pi's history.json and RESTORE the full app UI
 * read-only from it, so the in-app fallback renders the real LPPositionCard /
 * pair strategies / SummaryPanel (not a stripped light view) when there's no
 * live data. This is the desktop-first "restore" role; the Pi-hosted phone page
 * keeps its own compact HistoryLightView.
 *
 * HOW IT RESTORES
 *  1. Fetch history.json (LAN-first, then Tailscale — mirrors the app's sync).
 *  2. Reconstruct the LATEST day's items → LPPosition[] (historyToPositions) and
 *     set them as positionsStore.positions. The pair-strategy and summary getters
 *     derive from `positions`, so the whole tier-3 console lights up with no fetch.
 *  3. Feed ALL retained days through observeBatch at their real timestamps, so the
 *     in-card history charts + run-rate have their full series (the Pi marks these
 *     'pi', which the charts prefer).
 *
 * READ-ONLY. The reconstructed positions carry placeholder bigints the UI never
 * reads; they must not be persisted or fed into a rebalance commit. Restore is a
 * view of the past, not a live state — a real refresh replaces it wholesale.
 */

const DEFAULT_ENDPOINTS = [
    'http://192.168.0.222:8787/history.json',
    'http://himbeer4-1:8787/history.json',
]

interface LpDay {
    day: string
    fetchedAt: string
    items: ObserveItem[]
}
interface LendingDay {
    day: string
    fetchedAt: string
    items: LendingSnapshotItem[]
}
interface DlmmDay {
    day: string
    fetchedAt: string
    items: DlmmSnapshotItem[]
}
interface HistoryFile {
    updatedAt: string
    dayCount: number
    days: LpDay[]
    lending?: LendingDay[]
    dlmm?: DlmmDay[]
    lineage?: { events?: Record<string, unknown>; exportedAt?: string | null }
    claims?: { ledgers?: Record<string, unknown>; exportedAt?: string | null }
    categories?: { overrides?: Record<string, unknown>; exportedAt?: string | null }
    // Pi-computed correlation scores (keyed "chain:lo:hi") — seeded so a history restore
    // shows the same correlation the Pi page does, WITHOUT a live CoinGecko fetch.
    correlations?: Record<string, { score: number | null; days: number; building: boolean; noData?: boolean; window?: number }>
}

export function useHistoryRestore(endpoints: string[] = DEFAULT_ENDPOINTS) {
    const positions = usePositionsStore()
    const history = usePositionHistoryStore()
    const lending = useLendingStore()
    const correlation = useCorrelationStore()

    const loading = ref(false)
    const error = ref('')
    const restored = ref(false)
    const asOf = ref<string>('')
    const dayCount = ref(0)

    async function fetchHistory(): Promise<HistoryFile | null> {
        for (const url of endpoints) {
            try {
                const res = await fetch(url, { cache: 'no-cache' })
                if (!res.ok) continue
                const data = (await res.json()) as HistoryFile
                if (!Array.isArray(data?.days)) continue // wrong shape (e.g. SPA index.html)
                return data
            } catch {
                continue
            }
        }
        return null
    }

    async function restore(): Promise<boolean> {
        loading.value = true
        error.value = ''
        try {
            const data = await fetchHistory()
            if (!data || data.days.length === 0) {
                error.value = 'Could not reach the history source.'
                return false
            }

            // feed every retained day through ingestHistoricalDays, which places each
            // day's items at that day's REAL 00:00-UTC timestamp — NOT now. (observeBatch
            // stamps everything Date.now(), right for a live refresh but wrong for
            // replaying dated history: it would collapse all days onto today, resetting
            // the "since in range" clock + heat and plotting old in-range dots as recent.)
            history.ingestHistoricalDays(data.days)

            // reconstruct the LATEST day as the current positions
            const latest = data.days[data.days.length - 1]
            positions.positions = historyDayToPositions(latest.items)

            // restore DLMM from the latest dlmm day (value as-of-sync; composition
            // exact) → positionsStore.dlmmPositions, so lpSplit / dlmmTotalValueUsd and
            // the DLMM cards render. Only if the block exists and is non-empty.
            const latestDlmm = data.dlmm?.[data.dlmm.length - 1]
            if (latestDlmm && latestDlmm.items.length) {
                positions.dlmmPositions = historyDayToDlmm(latestDlmm.items)
            }

            // seed lineage from the file block (no-op if a local ledger already exists),
            // so restored positions show recovery bars from the committed ledger.
            seedLineageFromHistory(data.lineage)
            seedClaimsFromHistory(data.claims)
            seedCategoriesFromHistory(data.categories)
            // seed the Pi-baked correlation scores so a restore shows correlation immediately
            // (the live app CAN fetch CoinGecko, but a fresh fetch hasn't run at restore time,
            // and seedScores never clobbers a later live score for the same key).
            if (data.correlations && Object.keys(data.correlations).length) {
                correlation.seedScores(data.correlations)
            }

            // restore lending from the latest lending day (USD as-of-sync; underlying
            // token amounts exact). Only if the block exists and is non-empty.
            const latestLending = data.lending?.[data.lending.length - 1]
            if (latestLending && latestLending.items.length) {
                const restoredLending = historyToLending(latestLending.items)
                lending.benqi = restoredLending.benqi
                lending.aave = restoredLending.aave
                lending.aaveReserves = restoredLending.aaveReserves
            }

            dayCount.value = data.days.length
            const d = new Date(`${latest.day}T00:00:00Z`)
            asOf.value = d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })
            restored.value = true
            return true
        } catch (e) {
            error.value = (e as Error).message
            return false
        } finally {
            loading.value = false
        }
    }

    return { restore, loading, error, restored, asOf, dayCount }
}