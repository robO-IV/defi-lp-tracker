<script setup lang="ts">
import Dashboard from './components/Dashboard.vue'
</script>

<template>
  <header style="display:flex; align-items:baseline; gap:12px; margin-bottom:24px;">
    <h1>Free LP Tracker</h1>
    <span class="subtle">Currently serving Uniswap V3 & Pharaoh CL — concentrated-liquidity positions, fees &amp; ROI</span>
  </header>
  <Dashboard />
</template>
