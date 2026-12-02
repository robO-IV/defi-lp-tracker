/**
 * history-light-main — entry for the Pi-hosted STANDALONE light view
 * (history.html). Kept separate from the app's main.ts so the Pi page bundles
 * only what HistoryLightView needs (Vue + Pinia + Sparkline + rebalanceStore),
 * not the whole live app.
 *
 * Pinia is mounted because HistoryLightView uses useRebalanceStore for the
 * optional lineage-recovery hint. On a standalone Pi page there's no localStorage
 * lineage, so the store is simply empty and the hint gracefully omits — no error.
 */
import { createApp } from 'vue'
import { createPinia } from 'pinia'
import HistoryLightApp from './HistoryLightApp.vue'
import './history-light.css'

createApp(HistoryLightApp).use(createPinia()).mount('#app')