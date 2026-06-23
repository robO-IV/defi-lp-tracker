/**
 * Standalone probe — verify we can read Pharaoh CL positions directly from chain.
 * Run OUTSIDE the build:  node probe-pharaoh.mjs
 * Requires ethers installed (you already have it):  npm i ethers   (if needed)
 *
 * Nothing here touches your app. It just proves the contract reads decode
 * correctly against your real wallet before we wire them into the refresh flow.
 */
import { Contract, JsonRpcProvider } from 'ethers'

const RPC = 'https://api.avax.network/ext/bc/C/rpc'
const NFP = '0x0B4478e810D48B5882D4019D435A2f864Bab4F39' // verified Pharaoh CL Position Manager
const WALLET = '0x78d040F78ba949082AaB2C231b8C82ee1b94568E' // your wallet

// Two candidate ABIs for positions(): Uniswap returns `fee` (uint24),
// Ramses V3 forks often return `tickSpacing` (int24) in that slot.
// We'll try Uniswap-style first; if a field looks wrong we'll know.
const NFP_ABI = [
  'function balanceOf(address) view returns (uint256)',
  'function tokenOfOwnerByIndex(address, uint256) view returns (uint256)',
  'function factory() view returns (address)',
  'function positions(uint256 tokenId) view returns (uint96 nonce, address operator, address token0, address token1, uint24 fee, int24 tickLower, int24 tickUpper, uint128 liquidity, uint256 feeGrowthInside0LastX128, uint256 feeGrowthInside1LastX128, uint128 tokensOwed0, uint128 tokensOwed1)',
]

const ERC20_ABI = [
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
]

const provider = new JsonRpcProvider(RPC, 43114, { staticNetwork: true })
const nfp = new Contract(NFP, NFP_ABI, provider)

const main = async () => {
  const bal = await nfp.balanceOf(WALLET)
  console.log(`balanceOf(wallet) = ${bal}\n`)

  for (let i = 0n; i < bal; i++) {
    const tokenId = await nfp.tokenOfOwnerByIndex(WALLET, i)
    const p = await nfp.positions(tokenId)

    // Resolve token symbols/decimals so the output is human-readable
    const t0 = new Contract(p.token0, ERC20_ABI, provider)
    const t1 = new Contract(p.token1, ERC20_ABI, provider)
    const [s0, s1] = await Promise.all([t0.symbol(), t1.symbol()]).catch(() => ['?', '?'])

    console.log(`── Position #${tokenId} ───────────────────────────────`)
    console.log(`  pair         ${s0} / ${s1}`)
    console.log(`  token0       ${p.token0}`)
    console.log(`  token1       ${p.token1}`)
    console.log(`  fee/spacing  ${p.fee}      <-- is this a fee tier (e.g. 10000=1%) or a tick spacing (e.g. 200)?`)
    console.log(`  tickLower    ${p.tickLower}`)
    console.log(`  tickUpper    ${p.tickUpper}`)
    console.log(`  liquidity    ${p.liquidity}`)
    console.log(`  feeGrowthIn0 ${p.feeGrowthInside0LastX128}`)
    console.log(`  feeGrowthIn1 ${p.feeGrowthInside1LastX128}`)
    console.log(`  tokensOwed0  ${p.tokensOwed0}`)
    console.log(`  tokensOwed1  ${p.tokensOwed1}\n`)
  }

  console.log(`factory() = ${await nfp.factory()}`)
}

main().catch((e) => {
  console.error('\nERROR:', e.shortMessage ?? e.message)
  console.error('If the error mentions decoding/overflow, the positions() tuple shape is different — paste this and I\'ll adjust the ABI.')
})
