<script setup lang="ts">
/**
 * HistoryLightApp — the root for the Pi-hosted STANDALONE light view.
 *
 * This is NOT the full app. It's a tiny shell (header + the read-only
 * HistoryLightView) that the Pi serves as its own page: browse to the Pi and
 * see your last-synced portfolio on any screen size, no wallet, no live fetch.
 *
 * Endpoints: since this page IS served by the Pi, it fetches history.json from
 * the SAME origin by default (relative URL) — no hardcoded LAN/Tailscale IP
 * needed. That makes it work over LAN, Tailscale, or any host the Pi answers on.
 * The in-app fallback (Dashboard) keeps HistoryLightView's multi-endpoint
 * defaults; only this standalone shell overrides them to same-origin.
 */
import HistoryLightView from './components/HistoryLightView.vue'

// same-origin: the Pi that serves this page also serves history.json next to it.
const endpoints = [new URL('history.json', window.location.href).toString()]
</script>

<template>
    <div class="hla">
        <header class="hla-head">
            <h1>DeFi portfolio — history</h1>
            <span class="subtle">last-synced snapshot</span>
        </header>
        <HistoryLightView :endpoints="endpoints" />
    </div>
</template>

<style scoped>
.hla {
    max-width: 820px;
    margin: 0 auto;
    padding: 18px 14px 48px;
}

.hla-head {
    display: flex;
    align-items: baseline;
    gap: 12px;
    flex-wrap: wrap;
    margin: 4px 0 18px;
    padding-bottom: 12px;
    border-bottom: 1px solid var(--line);
}

.hla-head h1 {
    font-size: 18px;
    font-weight: 600;
    margin: 0;
    letter-spacing: -0.01em;
}

.hla-head .subtle {
    font-size: 12px;
}
</style>