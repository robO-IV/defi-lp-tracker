/**
 * snapshot — the headless daily fetcher. Run by cron at 00:00 UTC on the Pi:
 *   tsx pi-fetcher/snapshot.ts
 *
 * It reuses the app's EXACT pipeline (buildEnrichedPositions) so the data is
 * identical to a browser refresh, then maps each position to an ObserveItem (the
 * positionHistoryStore contract) and appends a dated JSON file to the history
 * dir. The app later reads these files and feeds them through observeBatch, so
 * browser history and Pi history merge on `chain:positionId`.
 *
 * Read-only: it reads chain + API data and writes ONE local JSON file. It never
 * pushes, mutates positions, or touches the app's state.
 */

import './shim' // MUST be first — polyfills localStorage, loads .env, sets bases

import { writeFileSync, readFileSync, mkdirSync, existsSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'
import { buildEnrichedPositions, type PriceLookup } from '../src/services/buildEnrichedPositions'
import { getCurrentPrice, getHistoricalPrice, primeCurrentPrices } from '../src/services/priceService'
import { correlationFor } from '../src/services/correlationService'
import { tickToPrice, amountsFromLiquidity } from '../src/services/positionCalculator'
import { fetchBenqiPositions } from '../src/services/benqiService'
import { fetchAaveAccount, fetchAaveReserves } from '../src/services/aaveService'
import { fetchDlmmPositions } from '../src/services/dlmmService'
import type { ChainKey } from '../src/config/contracts'
import type { LPPosition } from '../src/types/positions'
import type { ObserveItem } from '../src/stores/positionHistoryStore'
import { loadWallets, type WalletConfig } from './wallets'

// ── LENDING/BORROWING snapshot shape ──────────────────────────────────────────
// Current exposure per market/asset, captured daily and kept as a tight rolling
// block (no charting). Designed forward-compatible; the real fetch wires in once
// the app's lending store/service is extracted store-free (like buildEnrichedPositions).
export interface LendingSnapshotItem {
  chain: ChainKey | string
  protocol: string          // e.g. "aave-v3", "benqi"
  wallet: string            // owner address
  asset: string             // token symbol
  // Underlying token QUANTITIES are the durable truth for lending — they don't
  // drift the way LP value does, and the restore renders them exactly (the live
  // Lending tab shows "17.11 sAVAX supplied" etc.). USD below is valued at SYNC
  // time (may be stale on restore); the amounts are not.
  suppliedUnderlying: number
  borrowedUnderlying: number
  suppliedUsd: number       // collateral / supplied value (as of sync)
  borrowedUsd: number       // debt value (as of sync)
  netUsd: number            // suppliedUsd − borrowedUsd (as of sync)
  utilizationPct: number    // market utilization (0 if unknown)
  isCollateral: boolean     // used as collateral (Aave); true for Benqi supplies
  healthFactor: number | null // protocol health factor (null if not borrowing)
  aprSupply: number | null  // supply APR (fraction) if known
  aprBorrow: number | null  // borrow APR (fraction) if known
}

// Capture current lending/borrowing exposure for the given wallets, valued in USD.
//
// It reuses the app's EXACT service functions (fetchBenqiPositions, fetchAaveAccount,
// fetchAaveReserves) — those are already store-free (they take a wallet + use
// getProvider), so no extraction was needed. USD valuation mirrors lendingStore:
// price each underlying by its own address via getCurrentPrice (so sAVAX prices as
// sAVAX, not 1:1 AVAX). Errors are collected, never thrown — a lending failure must
// not sink the whole snapshot.
//
// SCOPE (today): Benqi (Avalanche Core) + Aave V3 (Avalanche). aaveService is
// Avalanche-only right now — the store's own TODO(aave-multichain) notes Ethereum
// Aave would misread Avalanche data until the service is chain-aware — so we
// deliberately do NOT capture Ethereum Aave here. Lending is captured once per run
// (not per wallet-chain) for any wallet that lists an `avalanche` chain; scales to
// per-chain gating the day the service becomes multichain.
async function captureLending(
  wallets: WalletConfig[],
  onError: (m: string) => void,
): Promise<LendingSnapshotItem[]> {
  const items: LendingSnapshotItem[] = []

  for (const w of wallets) {
    const onAvalanche = w.chains.some((c) => c.chain === 'avalanche')
    if (!onAvalanche) continue
    const who = w.address.slice(0, 8)

    // ── Benqi (Avalanche Core markets) ──
    try {
      const { positions, errors } = await fetchBenqiPositions(w.address)
      errors.forEach((e) => onError(e))
      // prime then price each underlying by its own address (sAVAX ≠ AVAX)
      await primeCurrentPrices('avalanche', positions.map((p) => p.underlyingAddress))
      for (const p of positions) {
        const price = await getCurrentPrice('avalanche', p.underlyingAddress)
        const suppliedUsd = price != null ? p.suppliedUnderlying * price : 0
        const borrowedUsd = price != null ? p.borrowedUnderlying * price : 0
        if (price == null) onError(`Benqi ${p.symbol}: no price, USD left 0`)
        items.push({
          chain: 'avalanche',
          protocol: 'benqi',
          wallet: w.address,
          asset: p.symbol,
          suppliedUnderlying: p.suppliedUnderlying,
          borrowedUnderlying: p.borrowedUnderlying,
          suppliedUsd,
          borrowedUsd,
          netUsd: suppliedUsd - borrowedUsd,
          utilizationPct: p.utilizationPct,
          isCollateral: true, // Benqi supplies are collateral by default
          // Benqi health factor is account-level (Comptroller), not per-market —
          // not fabricated here. aprSupply/aprBorrow are per-market, as fractions.
          healthFactor: null,
          aprSupply: p.supplyApyPct / 100,
          aprBorrow: p.borrowAprPct / 100,
        })
      }
    } catch (e) {
      onError(`${who}… Benqi lending: ${(e as Error).message}`)
    }

    // ── Aave V3 (Avalanche) — per-reserve rows, with the account HF on debt rows ──
    try {
      const { account, errors: acctErrors } = await fetchAaveAccount(w.address)
      acctErrors.forEach((e) => onError(e))
      const { reserves, errors: resErrors } = await fetchAaveReserves(w.address)
      resErrors.forEach((e) => onError(e))
      const acctHf = account?.healthFactor ?? null
      for (const r of reserves) {
        const price = await getCurrentPrice('avalanche', r.asset)
        const suppliedUsd = price != null ? r.suppliedUnderlying * price : 0
        const borrowedUsd = price != null ? r.borrowedUnderlying * price : 0
        if (price == null) onError(`Aave ${r.symbol}: no price, USD left 0`)
        items.push({
          chain: 'avalanche',
          protocol: 'aave-v3',
          wallet: w.address,
          asset: r.symbol,
          suppliedUnderlying: r.suppliedUnderlying,
          borrowedUnderlying: r.borrowedUnderlying,
          suppliedUsd,
          borrowedUsd,
          netUsd: suppliedUsd - borrowedUsd,
          utilizationPct: r.utilizationPct,
          isCollateral: r.isCollateral,
          // Aave HF is account-wide; surface it on rows that carry debt so the
          // light view's HF warning is meaningful (supply-only rows show no HF).
          healthFactor: borrowedUsd > 0.01 ? acctHf : null,
          aprSupply: r.supplyApyPct / 100,
          aprBorrow: r.borrowAprPct / 100,
        })
      }
    } catch (e) {
      onError(`${who}… Aave lending: ${(e as Error).message}`)
    }
  }

  return items
}

// ── DLMM snapshot shape ───────────────────────────────────────────────────────
// DLMM (Pharaoh Liquidity-Book, bin-based) positions are a SEPARATE position type
// from CL — pool-keyed, not NFT-keyed (a position = balances across price bins in
// one LBPair). The app never fed these into the CL history (observeBatch is keyed
// on chain:tokenId), so DLMM value was silently dropped from history.json. This
// block captures it in its OWN section (pool-keyed), with LP-style retention —
// it's real price-dominated LP exposure that the monthly close + history UI need.
//
// Like CL and unlike lending: valueUsd is as-of-sync (price-dominated, drifts);
// the underlying amountX/amountY are the durable part. DLMM here carries no
// principal or fees (the service doesn't track them) — value + composition only.
export interface DlmmSnapshotItem {
  chain: ChainKey | string
  wallet: string
  pool: string              // the LBPair contract (the position key)
  pairLabel: string         // "symbolX/symbolY"
  dex: string               // 'pharaoh-dlmm'
  valueUsd: number          // total position value (as of sync)
  amountX: number           // token X underlying (durable)
  amountY: number           // token Y underlying (durable)
  valueXUsd: number | null
  valueYUsd: number | null
  inRange: boolean          // active bin within the viewer's bin span
  binCount: number
  activeId: number
}

// Capture the viewer's DLMM positions per wallet. Reuses the app's EXACT
// fetchDlmmPositions (already store-free: wallet in, valued positions out via
// getProvider/getCurrentPrice/multicall3). Avalanche-only (Pharaoh DLMM). Never
// throws — a DLMM failure must not sink the snapshot.
async function captureDlmm(
  wallets: WalletConfig[],
  onError: (m: string) => void,
): Promise<DlmmSnapshotItem[]> {
  const items: DlmmSnapshotItem[] = []
  for (const w of wallets) {
    if (!w.chains.some((c) => c.chain === 'avalanche')) continue
    const who = w.address.slice(0, 8)
    try {
      const { positions, errors } = await fetchDlmmPositions(w.address)
      errors.forEach((e) => onError(e))
      for (const p of positions) {
        items.push({
          chain: 'avalanche',
          wallet: w.address,
          pool: p.pool,
          pairLabel: `${p.symbolX}/${p.symbolY}`,
          dex: 'pharaoh-dlmm',
          valueUsd: p.valueUsd ?? 0,
          amountX: p.amountX,
          amountY: p.amountY,
          valueXUsd: p.valueXUsd,
          valueYUsd: p.valueYUsd,
          inRange: p.inRange,
          binCount: p.binCount,
          activeId: p.activeId,
        })
      }
    } catch (e) {
      onError(`${who}… DLMM: ${(e as Error).message}`)
    }
  }
  return items
}

// ── prices: a plain in-flight-dedup wrapper over priceService (mirrors the app's
// priceStore, minus Pinia). priceService owns the real cache. ──
const inflight = new Map<string, Promise<number | null>>()
const prices: PriceLookup = {
  current(chain, token) {
    const k = `cur:${chain}:${token.toLowerCase()}`
    if (!inflight.has(k)) inflight.set(k, getCurrentPrice(chain, token))
    return inflight.get(k)!
  },
  historical(chain, token, ts, symbol) {
    const k = `hist:${chain}:${token.toLowerCase()}:${Math.floor(ts / 3600)}`
    if (!inflight.has(k)) inflight.set(k, getHistoricalPrice(chain, token, ts, symbol))
    return inflight.get(k)!
  },
}

/** Map an enriched LPPosition → ObserveItem, exactly as positionsStore does. */
function toObserveItem(p: LPPosition): ObserveItem {
  // current token quantities (human units) — recompute from liquidity + ticks
  // (same proven math the app uses to derive currentValue0/1Usd). Lets the
  // history view show composition as token qty, not just USD.
  const { amount0Raw, amount1Raw } = amountsFromLiquidity(
    p.liquidity, p.pool.currentTick, p.tickLower, p.tickUpper, p.pool.sqrtPriceX96,
  )
  const currentAmount0 = amount0Raw / 10 ** p.pool.token0.decimals
  const currentAmount1 = amount1Raw / 10 ** p.pool.token1.decimals
  return {
    chain: p.chain,
    id: p.id,
    inRange: p.status === 'in-range',
    createdAtTs: p.createdAtTimestamp,
    // pair label + dex so the light/on-load view can render readable position names
    // without the live pool metadata (ObserveItem otherwise carries only chain:id).
    pairLabel: `${p.pool.token0.symbol}/${p.pool.token1.symbol}`,
    dex: p.dex,
    // token contract addresses → lets the standalone history view compute correlation
    // (which fetches price series by address) with parity to the live app.
    token0Address: p.pool.token0.address,
    token1Address: p.pool.token1.address,
    valueUsd: p.currentValueUsd ?? 0,
    unclaimedFeesUsd: p.fees.totalUsd ?? 0,
    unclaimedEmissionsUsd: p.rewards.reduce((s, r) => s + (r.usd ?? 0), 0),
    source: 'pi', // objective 00:00 UTC daily reading — charts prefer these
    // v5 rich fields (same as the app's observeBatch caller)
    currentValue0Usd: p.currentValue0Usd,
    currentValue1Usd: p.currentValue1Usd,
    pairPrice: tickToPrice(p.pool.currentTick, p.pool.token0.decimals, p.pool.token1.decimals),
    currentTick: p.pool.currentTick,
    // range edges → the light/restore view's true price bar (lower | cur | upper)
    tickLower: p.tickLower,
    tickUpper: p.tickUpper,
    // current token quantities → composition shown as token qty
    currentAmount0,
    currentAmount1,
    entryValue0Usd: p.entryValue0Usd,
    entryValue1Usd: p.entryValue1Usd,
    depositedToken0: p.depositedToken0,
    depositedToken1: p.depositedToken1,
    principalUsd: p.principalUsd,
    // feeYieldAprFrac left undefined here too — pool-metrics enrichment is a
    // later add; the app's live refresh also leaves it null.
  }
}

// Read the committed ledger (pi-fetcher/ledger.json): the user-authored book of
// record for BOTH lineage and claims, not fetchable on-chain. The Pi gets it via
// git pull. Returns safe empty blocks if the file is missing or unreadable.
interface LedgerFile {
  lineage: Record<string, unknown>
  claims: Record<string, unknown>
  categories: Record<string, unknown>
  exportedAt: string | null
}
function readLedger(): LedgerFile {
  const here = dirname(fileURLToPath(import.meta.url))
  const asMap = (v: unknown) => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {})
  const ledgerPath = resolve(here, 'ledger.json')
  try {
    if (existsSync(ledgerPath)) {
      const p = JSON.parse(readFileSync(ledgerPath, 'utf8'))
      return {
        lineage: asMap(p?.lineage),
        claims: asMap(p?.claims),
        categories: asMap(p?.categories), // pair-type overrides (absent in older ledgers → {})
        exportedAt: typeof p?.exportedAt === 'string' ? p.exportedAt : null,
      }
    }
  } catch (e) {
    console.warn(`[snapshot] ledger.json unreadable — omitting ledger: ${(e as Error).message}`)
  }
  return { lineage: {}, claims: {}, categories: {}, exportedAt: null }
}

async function run() {
  const startedAt = new Date().toISOString()
  const wallets = loadWallets()
  if (wallets.length === 0) {
    console.error('[snapshot] no wallets configured (pi-fetcher/wallets.json). Nothing to do.')
    process.exit(1)
  }

  const allItems: ObserveItem[] = []
  const allErrors: string[] = []

  for (const w of wallets) {
    const errors: string[] = []
    // `wants` from the wallet config; defaults to pharaoh on avalanche when a
    // chain lists no protocols (today's single-protocol reality, scale-ready).
    const wants = (chain: ChainKey, protocol: 'pharaoh' | 'uniswap') => {
      const entry = w.chains.find((c) => c.chain === chain)
      if (!entry) return false
      if (!entry.protocols || entry.protocols.length === 0) {
        return chain === 'avalanche' && protocol === 'pharaoh'
      }
      return entry.protocols.includes(protocol)
    }
    const chains = w.chains.map((c) => c.chain)

    try {
      const { positions } = await buildEnrichedPositions({
        address: w.address,
        chains,
        wants,
        prices,
        onError: (m) => errors.push(m),
      })
      // match the app: drop closed positions from the snapshot
      const open = positions.filter((p) => p.status !== 'closed')
      allItems.push(...open.map(toObserveItem))
      console.info(`[snapshot] ${w.address.slice(0, 8)}… → ${open.length} open position(s)`)
    } catch (e) {
      errors.push(`${w.address.slice(0, 8)}…: fatal — ${(e as Error).message}`)
    }
    allErrors.push(...errors)
  }

  // ── compute correlation scores on the Pi (it HAS CoinGecko access here) and bake
  // them into history.json. The browser can't fetch CoinGecko off the Vite dev proxy
  // (any LAN / Tailscale / built-app page lacks /cg-api), so the app reads these baked
  // scores instead of live-fetching. Keyed "chain:lo:hi" (lowercased, sorted) to match
  // the correlation store's pairKey. Best-effort: a per-pair failure is recorded as a
  // noData result, never sinks the run. Window 30 (the app's default).
  const CORR_WINDOW = 30
  const correlations: Record<string, { score: number | null; days: number; building: boolean; noData: boolean; window: number; computedAt: string }> = {}
  {
    const seen = new Set<string>()
    const pairs: { chain: ChainKey; a: string; b: string }[] = []
    for (const it of allItems) {
      const a = it.token0Address, b = it.token1Address
      if (!a || !b) continue
      const [lo, hi] = [a.toLowerCase(), b.toLowerCase()].sort()
      const k = `${it.chain}:${lo}:${hi}`
      if (seen.has(k)) continue
      seen.add(k)
      pairs.push({ chain: it.chain as ChainKey, a, b })
    }
    const nowIso = new Date().toISOString()
    for (const pr of pairs) {
      const [lo, hi] = [pr.a.toLowerCase(), pr.b.toLowerCase()].sort()
      const k = `${pr.chain}:${lo}:${hi}`
      try {
        const r = await correlationFor(pr.chain, pr.a, pr.b, CORR_WINDOW)
        correlations[k] = { score: r.score, days: r.days, building: r.building, noData: r.noData ?? false, window: r.window, computedAt: nowIso }
      } catch (e) {
        correlations[k] = { score: null, days: 0, building: false, noData: true, window: CORR_WINDOW, computedAt: nowIso }
        allErrors.push(`correlation ${k}: ${(e as Error).message}`)
      }
    }
    console.info(`[snapshot] computed ${Object.keys(correlations).length} correlation score(s)`)
  }

  // ── write the dated file ──
  const dir = process.env.DEFI_HISTORY_DIR || resolve(homedir(), 'defi-history')
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  const day = new Date().toISOString().slice(0, 10) // YYYY-MM-DD (UTC)
  const file = resolve(dir, `${day}.json`)
  const payload = {
    day,
    fetchedAt: startedAt,
    finishedAt: new Date().toISOString(),
    count: allItems.length,
    items: allItems,
    errors: allErrors,
  }
  writeFileSync(file, JSON.stringify(payload, null, 2))
  console.info(`[snapshot] wrote ${allItems.length} item(s) → ${file}`)
  if (allErrors.length) {
    console.warn(`[snapshot] ${allErrors.length} non-fatal error(s):`)
    for (const e of allErrors) console.warn(`  - ${e}`)
  }

  // ── maintain the rolling combined history.json (what the app fetches) ──
  // One entry per calendar day; re-running the same day REPLACES that day's entry
  // (never duplicates). The app reads days in order and feeds items through
  // observeBatch. Best-effort: a corrupt existing file is rebuilt from today.
  const historyFile = resolve(dir, 'history.json')
  type DayEntry = { day: string; fetchedAt: string; items: typeof allItems }
  // lending/borrowing snapshot: current exposure captured per day, kept as a tight
  // rolling block (no charting — the light/on-load view just shows current state).
  type LendingDay = { day: string; fetchedAt: string; items: LendingSnapshotItem[] }
  // DLMM: its own pool-keyed block, kept UNCAPPED like the CL `days` (real LP
  // exposure that feeds the close + history UI), NOT the lending 3-day block.
  type DlmmDay = { day: string; fetchedAt: string; items: DlmmSnapshotItem[] }
  let days: DayEntry[] = []
  let priorLending: LendingDay[] = []
  let priorDlmm: DlmmDay[] = []
  if (existsSync(historyFile)) {
    try {
      const prev = JSON.parse(readFileSync(historyFile, 'utf8'))
      if (Array.isArray(prev?.days)) days = prev.days as DayEntry[]
      if (Array.isArray(prev?.lending)) priorLending = prev.lending as LendingDay[]
      if (Array.isArray(prev?.dlmm)) priorDlmm = prev.dlmm as DlmmDay[]
    } catch {
      console.warn('[snapshot] history.json was unreadable — rebuilding from today.')
    }
  }
  // build today's lending snapshot — Benqi + Aave V3 (Avalanche), valued in USD.
  // Per-item failures are collected into allErrors; a thrown failure can't sink the
  // run (the whole call is guarded).
  const lendingToday: LendingSnapshotItem[] = await captureLending(
    wallets,
    (m) => allErrors.push(`lending: ${m}`),
  ).catch((e) => {
    allErrors.push(`lending: ${(e as Error).message}`)
    return [] as LendingSnapshotItem[]
  })
  const LENDING_KEEP_DAYS = Number(process.env.DEFI_LENDING_KEEP_DAYS || 3)
  let rollingLending: LendingDay[] = priorLending.filter((d) => d.day !== day)
  rollingLending.push({ day, fetchedAt: startedAt, items: lendingToday })
  rollingLending.sort((a, b) => a.day.localeCompare(b.day))
  if (rollingLending.length > LENDING_KEEP_DAYS) rollingLending = rollingLending.slice(rollingLending.length - LENDING_KEEP_DAYS)

  // build today's DLMM snapshot — Pharaoh DLMM (Avalanche). Guarded like lending.
  const dlmmToday: DlmmSnapshotItem[] = await captureDlmm(
    wallets,
    (m) => allErrors.push(`dlmm: ${m}`),
  ).catch((e) => {
    allErrors.push(`dlmm: ${(e as Error).message}`)
    return [] as DlmmSnapshotItem[]
  })
  // DLMM rolls like CL days: replace today's entry, keep UNCAPPED.
  let dlmmDays: DlmmDay[] = priorDlmm.filter((d) => d.day !== day)
  dlmmDays.push({ day, fetchedAt: startedAt, items: dlmmToday })
  dlmmDays.sort((a, b) => a.day.localeCompare(b.day))

  // drop any existing entry for today, then append today's
  days = days.filter((d) => d.day !== day)
  days.push({ day, fetchedAt: startedAt, items: allItems })
  days.sort((a, b) => a.day.localeCompare(b.day)) // oldest → newest
  // LP retention: a rolling window (default 30 days — a 4-week horizon for run-rate
  // / projections, matching the browser localStorage cap). Raise it anytime via
  // DEFI_LP_KEEP_DAYS without a code change. This caps only the combined file the
  // app fetches; the per-day dated files (YYYY-MM-DD.json) are NEVER pruned, so the
  // full archive persists on disk for a future long-history mode. DLMM shares this
  // window (it's LP-class, charted exposure); lending keeps its own tight 3-day block.
  const LP_KEEP_DAYS = Number(process.env.DEFI_LP_KEEP_DAYS || 30)
  if (days.length > LP_KEEP_DAYS) days = days.slice(days.length - LP_KEEP_DAYS)
  if (dlmmDays.length > LP_KEEP_DAYS) dlmmDays = dlmmDays.slice(dlmmDays.length - LP_KEEP_DAYS)

  // LEDGER: user-authored accountability — lineage + claims — the one thing the Pi
  // can't fetch. Book of record is pi-fetcher/ledger.json (committed, pulled to the
  // Pi). Fold both into history.json so the history UI shows recovery bars + claim-
  // aware income WITHOUT any browser localStorage. Best-effort: missing/corrupt →
  // empty blocks (the UI degrades gracefully).
  const ledger = readLedger()

  const combined = {
    updatedAt: new Date().toISOString(),
    dayCount: days.length,
    days,
    lending: rollingLending, // tight rolling 3-day block (current exposure)
    dlmm: dlmmDays,          // pool-keyed, shares the LP retention window
    // lineage kept as { events, exportedAt } for back-compat with the existing
    // history reader; claims added alongside.
    lineage: { events: ledger.lineage, exportedAt: ledger.exportedAt },
    claims: { ledgers: ledger.claims, exportedAt: ledger.exportedAt },
    categories: { overrides: ledger.categories, exportedAt: ledger.exportedAt },
    // Pi-computed correlation scores (keyed chain:lo:hi) — the browser reads these
    // rather than live-fetching CoinGecko, which it can't reach off the dev proxy.
    correlations,
  }
  writeFileSync(historyFile, JSON.stringify(combined))
  console.info(
    `[snapshot] history.json spans ${days.length} LP day(s), ${dlmmDays.length} DLMM day(s), ${rollingLending.length} lending day(s) + ${Object.keys(ledger.lineage).length} lineage event(s), ${Object.keys(ledger.claims).length} claim ledger(s), ${Object.keys(ledger.categories).length} category override(s) → ${historyFile}`,
  )
}

run().catch((e) => {
  console.error('[snapshot] unhandled failure:', e)
  process.exit(1)
})