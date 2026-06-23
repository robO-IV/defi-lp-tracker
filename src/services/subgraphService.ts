import axios from 'axios'
import { SUBGRAPH_IDS, subgraphUrl, type ChainKey } from '../config/contracts'
import type { Dex, SubgraphPosition } from '../types/positions'

/**
 * subgraphService — queries The Graph decentralized network.
 *
 * Both Uniswap V3 and Pharaoh CL (a Ramses-V3/Uniswap-V3 derivative) expose
 * Uniswap-v3-subgraph-style schemas, so a single query template serves both.
 *
 * TODO(pharaoh): open the playground at
 *   https://thegraph.com/explorer/subgraphs/55QMDEQcTAqkeCV1oYWbUH6wj9dETKAfcyha2iuPjATP
 * and confirm field names match 1:1. Ramses forks occasionally rename
 * `feeTier` (dynamic fees) or add gauge fields. Adjust POSITIONS_QUERY
 * per-dex if introspection shows differences.
 * positions staked in gauges aren't shown — see roadmap
 */

// Exact query for "all positions owned by wallet" (deliverable: documented query)
const POSITIONS_QUERY = /* GraphQL */ `
  query PositionsByOwner($owner: String!, $first: Int!, $skip: Int!) {
    positions(
      where: { owner: $owner }
      first: $first
      skip: $skip
      orderBy: id
      orderDirection: asc
    ) {
      id
      owner
      liquidity
      tickLower { tickIdx }
      tickUpper { tickIdx }
      depositedToken0
      depositedToken1
      collectedFeesToken0
      collectedFeesToken1
      feeGrowthInside0LastX128
      feeGrowthInside1LastX128
      transaction { timestamp blockNumber }
      pool {
        id
        feeTier
        tick
        sqrtPrice
        feeGrowthGlobal0X128
        feeGrowthGlobal1X128
        token0 { id symbol decimals }
        token1 { id symbol decimals }
      }
    }
  }
`

export interface SubgraphTarget {
  dex: Dex
  chain: ChainKey
  subgraphId: string
}

/** Which subgraphs to hit for a given chain selection. */
export function targetsForChain(chain: ChainKey): SubgraphTarget[] {
  if (chain === 'ethereum') {
    return [{ dex: 'uniswap-v3', chain, subgraphId: SUBGRAPH_IDS.uniswapV3Ethereum }]
  }
  return [
    // TODO: enable once the Avalanche Uniswap V3 subgraph ID is confirmed in config/contracts.ts
    // { dex: 'uniswap-v3', chain, subgraphId: SUBGRAPH_IDS.uniswapV3Avalanche },
    { dex: 'pharaoh-cl', chain, subgraphId: SUBGRAPH_IDS.pharaohV3Avalanche },
  ]
}

async function querySubgraph<T>(subgraphId: string, query: string, variables: Record<string, unknown>): Promise<T> {
  const url = subgraphUrl(subgraphId)
  const res = await axios.post(
    url,
    { query, variables },
    { headers: { 'Content-Type': 'application/json' }, timeout: 20_000 },
  )
  if (res.data.errors?.length) {
    throw new Error(`Subgraph error (${subgraphId.slice(0, 8)}…): ${res.data.errors[0].message}`)
  }
  return res.data.data as T
}

/** Fetch ALL positions for an owner from one subgraph, paginating past the 1000-row cap. */
export async function fetchPositionsByOwner(target: SubgraphTarget, owner: string): Promise<SubgraphPosition[]> {
  const all: SubgraphPosition[] = []
  const pageSize = 200
  let skip = 0
  // The Graph caps `skip` at 5000; fine for a personal portfolio tracker.
  for (;;) {
    const data = await querySubgraph<{ positions: SubgraphPosition[] }>(target.subgraphId, POSITIONS_QUERY, {
      owner: owner.toLowerCase(), // subgraph stores addresses lowercased
      first: pageSize,
      skip,
    })
    all.push(...data.positions)
    if (data.positions.length < pageSize || skip >= 4800) break
    skip += pageSize
  }
  return all
}

/**
 * Convenience: fetch positions across every relevant DEX for the selected chain.
 * Errors from one subgraph don't sink the others; they're surfaced per-target.
 */
export async function fetchAllPositions(
  chain: ChainKey,
  owner: string,
): Promise<{ positions: Array<{ target: SubgraphTarget; raw: SubgraphPosition }>; errors: string[] }> {
  const targets = targetsForChain(chain)
  const errors: string[] = []
  const positions: Array<{ target: SubgraphTarget; raw: SubgraphPosition }> = []

  const results = await Promise.allSettled(targets.map((t) => fetchPositionsByOwner(t, owner)))
  results.forEach((r, i) => {
    const target = targets[i]
    if (r.status === 'fulfilled') {
      r.value.forEach((raw) => positions.push({ target, raw }))
    } else {
      errors.push(`${target.dex} (${target.chain}): ${r.reason?.message ?? r.reason}`)
    }
  })
  return { positions, errors }
}
