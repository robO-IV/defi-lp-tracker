# LP Tracker — Roadmap & Known Limitations

## Enhancement roadmap (Path 1: multichain-aware before aggregations)

1. **Wallet persistence** — store address + selected chain(s) in localStorage;
   auto-refresh on page load; `×` button clears wallet AND loaded positions.
   Storage shape is multichain-ready (array of chains) even before the UI is.
2. **Lift manual claims into a store** — move the per-position manual claimed-fee
   ledger out of the card's local state into a Pinia store keyed by `chain:tokenId`,
   so summary-level totals can read it. Card UI unchanged.
3. **Multichain refactor** — wallet store holds a SET of chains; chain dropdown
   becomes checkboxes; `refresh()` loops over selected chains and merges results.
   Test against Pharaoh (Avalanche) AND the existing Uniswap (Ethereum) position.
4. **Summary totals overhaul** (chain-aware): unclaimed fees / manually-claimed /
   sum; cumulative principal vs current value; in-range vs out-of-range value split;
   % of capital in range; conditional "N of M positions" note tied to per-position
   failure reasons.
5. **Per-pool grouping** — subtotals keyed on POOL ADDRESS (chain-aware so cross-chain
   pools never merge), labeled with full token names + address, each linking to the
   right explorer per (chain, dex): phar.gg for Pharaoh, Uniswap/Etherscan for ETH.

Each step is applied manually and tested before the next.

## Known limitations (current)

1. **Collected-fee history is manual.** Free-tier RPC can't index `Collect` events
   (10-block eth_getLogs cap; no subgraph indexes this Pharaoh deployment's positions).
   Lifetime claimed fees are entered by the user as a dated manual ledger per position.
   Re-enabling automatic collected fees requires a paid/archive RPC or a dedicated indexer
   (dormant `getCollectedFeesByToken` helper is kept in pharaohService.ts for that day).
2. **Principal = first mint only.** Later increaseLiquidity adds aren't summed; partial
   decreaseLiquidity isn't subtracted. Best practice: fully exit and re-enter (fresh mint)
   to change position size. Stated as an on-screen warning.
3. **Principal can be null** when: mint lookup fails, position was received by transfer
   (not minted — cross-wallet), or CoinGecko lacks a historical price at entry. Summary
   sums only over positions WITH principal and notes "N of M" when any are excluded.
4. **DLMM positions unsupported.** Different contract/model than CL; separate future work.
5. **Gauge-staked positions** won't appear (gauge owns the NFT).
6. **localStorage is per-browser** — manual claims and saved wallet don't sync across devices.
7. **Avalanche/Alchemy metadata gap** — transfer/NFT timestamps aren't populated, so entry
   dates are resolved via getBlock(mintBlock).

## Lending/borrowing (Aave, Benqi) — still scaffold only.
