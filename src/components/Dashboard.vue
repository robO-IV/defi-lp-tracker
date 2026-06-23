<script setup lang="ts">
import { ref } from 'vue'
import WalletInput from './WalletInput.vue'
import LPPositions from './LPPositions.vue'
import LendingBorrowing from './LendingBorrowing.vue'
import { usePositionsStore } from '../stores/positionsStore'

const tab = ref<'lp' | 'lending'>('lp')
const positions = usePositionsStore()
</script>

<template>
  <WalletInput />

  <!-- Error surface: partial failures listed without hiding successful data -->
  <div v-if="positions.errors.length" class="panel errors" role="alert">
    <strong>Some data couldn't load</strong>
    <ul>
      <li v-for="(e, i) in positions.errors" :key="i">{{ e }}</li>
    </ul>
  </div>

  <nav class="tabs" role="tablist">
    <button role="tab" :aria-selected="tab === 'lp'" :class="{ active: tab === 'lp' }" @click="tab = 'lp'">
      LP positions
    </button>
    <button role="tab" :aria-selected="tab === 'lending'" :class="{ active: tab === 'lending' }" @click="tab = 'lending'">
      Lending &amp; borrowing
    </button>
  </nav>

  <LPPositions v-if="tab === 'lp'" />
  <LendingBorrowing v-else />
</template>

<style scoped>
.errors {
  margin-top: 16px; padding: 12px 16px;
  border-color: color-mix(in srgb, var(--red) 45%, var(--line));
  font-size: 13px;
}
.errors ul { margin: 6px 0 0; padding-left: 18px; color: var(--muted); }
.tabs { display: flex; gap: 8px; margin: 22px 0 16px; }
.tabs button { border: none; background: none; color: var(--muted); padding: 6px 2px; border-bottom: 2px solid transparent; border-radius: 0; }
.tabs button.active { color: var(--text); border-bottom-color: var(--gold); }
</style>
