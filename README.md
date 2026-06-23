# LP Tracker — Uniswap V3 + Pharaoh (Vue 3 / TS / Pinia)

Track concentrated-liquidity LP positions (principal, current value, lifetime
fees, ROI, range status) for any wallet on Ethereum or Avalanche.

## Quick start

```bash
npm install
cp .env.example .env   # add your Graph gateway API key (free at thegraph.com/studio/apikeys)
npm run dev
```

Without `VITE_GRAPH_API_KEY`, subgraph queries will fail — the old Graph
hosted service is shut down; everything goes through the decentralized
network gateway now.

## How a refresh works

```
Refresh button
  └─ positionsStore.refresh()
       1. subgraphService    → positions by owner (Uniswap V3 + Pharaoh V3 subgraphs)
       2. blockchainService  → live slot0 / feeGrowthGlobal / ticks() per active pool (RPC)
       3. priceService       → CoinGecko current prices + historical price at entry timestamp
       4. positionCalculator → amounts-from-liquidity, feeGrowthInside fee math, ROI
       5. store commit       → cards render; per-source errors listed without blocking
```

## Research summary (full details in `src/config/contracts.ts` header)

| Item | Finding |
|---|---|
| Uniswap V3 subgraph (ETH) | `5zvR82QoaXYFyDEKLZ9t6v9adgnptxYpKpSbxtgVENFV` via gateway.thegraph.com (API key required) |
| Pharaoh subgraph | **Exists**: "Pharaoh V3 Avalanche", ID `55QMDEQcTAqkeCV1oYWbUH6wj9dETKAfcyha2iuPjATP` |
| Pharaoh CL Position Manager | `0xAAA78E8C4241990B4ce159E105dA08129345946A` (Avalanche) |
| Pharaoh legacy factory | `0xAAA32926fcE6bE95ea2c51cB4Fcb60836D320C42` |
| Pharaoh fee model | Ramses-V3 fork of Uniswap V3 → **same `feeGrowthInside` math applies** |
| CoinGecko historical | Prefer `/coins/{platform}/contract/{addr}/market_chart/range?from&to` (timestamp-based, no symbol mapping); fallback `/coins/{id}/history?date=DD-MM-YYYY` |

## Known gaps (search `TODO` in the code)

- Avalanche **Uniswap V3 subgraph ID** placeholder — confirm via Uniswap docs, then enable in `subgraphService.targetsForChain`.
- **Pharaoh gauge-staked positions** are owned by the gauge contract, so the owner query misses them.
- Verify Pharaoh `positions()` ABI tuple (Ramses returns `tickSpacing` where Uniswap returns `fee`).
- Collected fees valued at *current* prices (should be priced per Collect event date).
- Principal prices *all* deposits at creation time (multiple adds should be priced per tranche).
- `tokensOwed0/1` from the NFP contract not yet added to uncollected fees.
- Lending/Borrowing tab is a scaffold (Aave/Benqi addresses documented in the component).
