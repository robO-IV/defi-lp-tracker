<script setup lang="ts">
import Dashboard from './components/Dashboard.vue'
import { onMounted } from 'vue'
import { usePositionHistoryStore } from './stores/positionHistoryStore'  // adjust path

const history = usePositionHistoryStore()
onMounted(() => {
  history.syncFromRemote()  // best-effort; silent if the Pi is unreachable
})
</script>

<template>
  <header style="display:flex; align-items:baseline; gap:12px; margin-bottom:24px;">
    <h1>Free LP Tracker</h1>
    <span class="subtle">Currently serving Uniswap V3 & Pharaoh CL — concentrated-liquidity positions, fees &amp; ROI</span>
  </header>
  <Dashboard />
</template>
