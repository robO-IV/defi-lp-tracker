<script setup lang="ts">
/**
 * Lending/Borrowing scaffold (brief §3 — lower priority).
 *
 * TODO(aave): Aave V3 has subgraphs per chain on The Graph decentralized
 *   network (search "aave v3" in the explorer); alternatively call
 *   Pool.getUserAccountData(user) + UiPoolDataProvider for per-reserve detail.
 *   Aave V3 Pool — Ethereum: 0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2
 *   Aave V3 Pool — Avalanche: 0x794a61358D6845594F94dc1DB02A252b5b4814aD
 *
 * TODO(benqi): Benqi is a Compound V2 fork (qiTokens) on Avalanche.
 *   Comptroller: 0x486Af39519B4Dc9a7fCcd318217352830E8AD9b4
 *   Per-market data via qiToken.balanceOfUnderlying / borrowBalanceStored.
 *
 * Planned metrics per protocol: supplied assets + APY, borrowed assets + APR,
 * health factor / borrow limit usage, net APY.
 */
import { useWalletStore } from '../stores/walletStore'
const wallet = useWalletStore()

const protocols = [
  { name: 'Aave V3', chains: ['Ethereum', 'Avalanche'] },
  { name: 'Benqi', chains: ['Avalanche'] },
]
</script>

<template>
  <div class="grid">
    <section v-for="proto in protocols" :key="proto.name" class="panel proto">
      <header>
        <strong>{{ proto.name }}</strong>
        <span class="subtle">{{ proto.chains.join(' · ') }}</span>
      </header>
      <p class="subtle">
        Coming soon — supplied &amp; borrowed balances, rates, and health factor
        {{ wallet.address ? `for ${wallet.address.slice(0, 6)}…${wallet.address.slice(-4)}` : '' }}.
      </p>
      <dl class="placeholder num">
        <div><dt>Supplied</dt><dd>—</dd></div>
        <div><dt>Borrowed</dt><dd>—</dd></div>
        <div><dt>Net APY</dt><dd>—</dd></div>
        <div><dt>Health factor</dt><dd>—</dd></div>
      </dl>
    </section>
  </div>
</template>

<style scoped>
.grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 12px; }
.proto { padding: 16px 18px; }
.proto header { display: flex; justify-content: space-between; align-items: baseline; }
.placeholder { display: grid; grid-template-columns: repeat(2, 1fr); gap: 10px; margin: 8px 0 0; }
.placeholder dt { font-size: 11.5px; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); }
.placeholder dd { margin: 2px 0 0; color: var(--muted); }
</style>
