<script setup lang="ts">
// Toolbox — planning tools that are API-light and value-added: things you run
// BEFORE committing capital, or to reason about a position, without hammering
// rate-limited endpoints.
import { ref, nextTick } from 'vue'
import PairEntryPlanner from './PairEntryPlanner.vue'

const plannerRef = ref<InstanceType<typeof PairEntryPlanner> | null>(null)
const plannerAnchor = ref<HTMLElement | null>(null)

// Discovery now lives in its own tab; when it hands a pool to the Planner, the
// Dashboard switches to this tab and calls loadPendingPool() (exposed below). The
// pending pool is persisted via localStorage by PoolDiscovery, so it survives the
// tab switch. Triggers the planner load + scrolls it into view.
async function loadPendingPool() {
    await nextTick()
    await plannerRef.value?.loadPendingPool?.()
    plannerAnchor.value?.scrollIntoView({ behavior: 'smooth', block: 'start' })
}
defineExpose({ loadPendingPool })
</script>

<template>
    <section class="toolbox">
        <header class="tb-head">
            <h2>Toolbox</h2>
            <p class="subtle">
                Planning &amp; simulation tools — API-light calculators you run before entering a position or
                to reason about one. Coming together over time; here's the plan.
            </p>
        </header>

        <!-- Pair Entry Planner — the first live tool; Discovery (its own tab) can
             hand it a pool, which loads here via loadPendingPool(). -->
        <div ref="plannerAnchor">
            <PairEntryPlanner ref="plannerRef" />
        </div>

        <h3 class="tb-coming">Coming next</h3>
        <div class="tb-grid">
            <article class="tb-card">
                <div class="tb-card-head">
                    <strong>Pre-entry simulation</strong>
                    <span class="tb-soon">planned</span>
                </div>
                <p>
                    Model a position before you open it: set a range and size, and preview concentration (width),
                    capital density, and how price movement in/out of range would affect it — so you can shape the
                    position intentionally rather than guessing.
                </p>
            </article>

            <article class="tb-card">
                <div class="tb-card-head">
                    <strong>Back-testing</strong>
                    <span class="tb-soon">planned</span>
                </div>
                <p>
                    Replay how a hypothetical range would have performed over a past window — time in range, rough
                    fee capture, and vs-HODL comparison — to pressure-test a strategy before committing real capital.
                </p>
            </article>

            <article class="tb-card">
                <div class="tb-card-head">
                    <strong>Rebalance math</strong>
                    <span class="tb-soon">planned</span>
                </div>
                <p>
                    When a position drifts out of range, calculate what it would take to recenter — the swap
                    needed to return to a target ratio, and the trade-off between staying put and re-minting.
                </p>
            </article>
        </div>

        <p class="tb-note subtle">
            These are intentionally client-side calculators (no heavy API calls) — fast planning aids that
            add value without burning rate-limited requests.
        </p>
    </section>
</template>

<style scoped>
.toolbox {
    max-width: 820px;
}

.tb-head h2 {
    margin: 0 0 6px;
    font-size: 20px;
}

.tb-head p {
    margin: 0 0 20px;
    font-size: 13.5px;
    line-height: 1.55;
}

.tb-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(300px, 1fr));
    gap: 12px;
}

.tb-card {
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--panel-2);
    padding: 14px 16px;
}

.tb-card-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-bottom: 8px;
}

.tb-card-head strong {
    font-size: 14px;
}

.tb-soon {
    font-size: 10px;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--muted);
    border: 1px solid var(--line);
    border-radius: 99px;
    padding: 1px 8px;
}

.tb-card p {
    margin: 0;
    font-size: 12.5px;
    line-height: 1.55;
    color: var(--muted);
}

.tb-sep {
    border: none;
    border-top: 1px solid var(--line);
    margin: 24px 0;
}

.tb-note {
    margin: 18px 0 0;
    font-size: 12px;
}

.tb-coming {
    margin: 28px 0 10px;
    font-size: 13px;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--muted);
}
</style>