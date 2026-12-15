<script setup lang="ts">
/**
 * HistoryPositionCard — one rich read-only position card for the history light
 * view. Extracted so it's reused by standalone (unpaired) positions AND by the
 * expanded members of a pair-strategy group. Pure presentational: it takes the
 * already-enriched position object HistoryLightView builds (all display strings
 * precomputed there — nothing computed in the template).
 */
import Sparkline from './Sparkline.vue'

// The enriched position shape from HistoryLightView's `positions` computed. Kept
// permissive (the parent owns the shape); every field is a finished display value.
interface PosView {
    key: string; label: string; dex: string; id: string
    valueLabel: string; pnlLabel: string; pnlPos: boolean; pnlNeg: boolean
    aprLabel: string; hasApr: boolean; inRange: boolean; rangeLabel: string
    feesLabel: string; hasFees: boolean; emisLabel: string; claimedLabel: string; hasClaimed: boolean
    hasComp: boolean; compLabel: string; hasQty: boolean; compQtyLabel: string
    hasEntry: boolean; entryCompLabel: string; entryQtyLabel: string; driftLabel: string
    pnlSplitLabel: string
    bar: { mode: 'range' | 'drift'; pos: number; label: string } | null
    sparkValues: number[]; sparkInRange: boolean[]; sparkDates: number[]; hasSpark: boolean
    baseline?: number | null   // principal → sparkline profit/loss shading
    deltas: {
        d1: { label: string; up: boolean; down: boolean } | null
        d7: { label: string; up: boolean; down: boolean } | null
        d14: { label: string; up: boolean; down: boolean } | null
        d30: { label: string; up: boolean; down: boolean } | null
    }
    recovery: { recoveredLabel: string; targetLabel: string; remainingLabel: string; pct: number; etaLabel: string } | null
    recovered: boolean
}
defineProps<{ p: PosView; compact?: boolean }>()
</script>

<template>
    <div class="hlv-pos" :class="{ compact }">
        <!-- header: name · value · P&L · APR -->
        <div class="hlv-pos-main">
            <div class="hlv-pos-id">
                <strong>{{ p.label }}</strong>
                <span class="subtle hlv-pos-sub">#{{ p.id }}<template v-if="p.dex"> · {{ p.dex }}</template></span>
            </div>
            <div class="hlv-pos-figs num">
                <span class="hlv-pos-val">{{ p.valueLabel }}</span>
                <span :class="{ pos: p.pnlPos, neg: p.pnlNeg }">{{ p.pnlLabel }}</span>
                <span v-if="p.hasApr" class="hlv-apr"
                    title="Total-yield APR (fees + rewards, from the snapshot series)">{{
                    p.aprLabel }} APR</span>
            </div>
        </div>

        <!-- two-column body: price bar (left) · value sparkline (right) -->
        <div class="hlv-pos-body">
            <div class="hlv-pos-left">
                <div v-if="p.bar" class="hlv-bar" :class="p.bar.mode">
                    <div class="hlv-bar-track">
                        <div v-if="p.bar.mode === 'drift'" class="hlv-bar-center"></div>
                        <div class="hlv-bar-marker" :class="p.inRange ? 'in' : 'out'"
                            :style="{ left: (p.bar.pos * 100) + '%' }"></div>
                    </div>
                    <div class="hlv-bar-cap subtle">{{ p.bar.label }}</div>
                </div>
                <div v-else class="hlv-range" :class="p.inRange ? 'in' : 'out'">{{ p.rangeLabel }}</div>
            </div>
            <div class="hlv-pos-right">
                <Sparkline v-if="p.hasSpark" :values="p.sparkValues" :in-range="p.sparkInRange" :dates="p.sparkDates"
                    :baseline="p.baseline ?? null" :width="240" :height="38" />
                <span v-else class="subtle hlv-nospark">building history…</span>
            </div>
        </div>

        <!-- composition: entry → now side by side, so the drift story reads left→right in
         one place (matching the live card). Entry half omitted when there's no entry. -->
        <div v-if="p.hasComp || p.hasEntry" class="hlv-pos-comp subtle num">
            <span v-if="p.hasEntry" class="hlv-comp-entry">entry {{ p.entryCompLabel }}</span>
            <span v-if="p.hasEntry && p.hasComp" class="hlv-comp-arrow" aria-hidden="true">→</span>
            <span v-if="p.hasComp" class="hlv-comp-now">now {{ p.compLabel }}</span>
            <span v-if="p.driftLabel" class="hlv-drift">{{ p.driftLabel }}</span>
        </div>

        <!-- stats line: quantities + fees/rewards split -->
        <div class="hlv-pos-stats subtle num">
            <span v-if="p.hasQty">{{ p.compQtyLabel }}</span>
            <span v-if="p.hasEntry">entry {{ p.entryQtyLabel }}</span>
            <span v-if="p.hasFees">fees {{ p.feesLabel }}</span>
            <span v-if="p.emisLabel !== '—'">rewards {{ p.emisLabel }}</span>
            <span v-if="p.hasClaimed">claimed {{ p.claimedLabel }}</span>
            <span v-if="p.pnlSplitLabel">{{ p.pnlSplitLabel }}</span>
        </div>

        <!-- value deltas over 1/7/14/30d — up green / down red, windows hidden until
         enough history exists -->
        <div class="hlv-deltas num" v-if="p.deltas.d1 || p.deltas.d7 || p.deltas.d14 || p.deltas.d30">
            <span v-if="p.deltas.d1" class="hlv-dlt" :class="{ up: p.deltas.d1.up, down: p.deltas.d1.down }">{{
                p.deltas.d1.label }}</span>
            <span v-if="p.deltas.d7" class="hlv-dlt" :class="{ up: p.deltas.d7.up, down: p.deltas.d7.down }">{{
                p.deltas.d7.label }}</span>
            <span v-if="p.deltas.d14" class="hlv-dlt" :class="{ up: p.deltas.d14.up, down: p.deltas.d14.down }">{{
                p.deltas.d14.label }}</span>
            <span v-if="p.deltas.d30" class="hlv-dlt" :class="{ up: p.deltas.d30.up, down: p.deltas.d30.down }">{{
                p.deltas.d30.label }}</span>
        </div>

        <!-- lineage recovery — a tight loading range of carried-loss claw-back,
         mirroring the live card (recovered / target · remaining to break even) -->
        <div v-if="p.recovery" class="hlv-rec">
            <div class="hlv-rec-head num">
                <span>recovery {{ p.recovery.recoveredLabel }} / {{ p.recovery.targetLabel }}</span>
                <span class="hlv-rec-rem">· {{ p.recovery.remainingLabel }} to break even</span>
                <span v-if="p.recovery.etaLabel" class="hlv-rec-eta">· {{ p.recovery.etaLabel }}</span>
            </div>
            <div class="hlv-rec-bar">
                <div class="hlv-rec-fill" :style="{ width: p.recovery.pct + '%' }"></div>
            </div>
        </div>
        <div v-else-if="p.recovered" class="hlv-recovery done">✓ lineage recovered</div>
    </div>
</template>

<style scoped>
.num {
    font-variant-numeric: tabular-nums;
}

.subtle {
    color: var(--muted);
}

.pos {
    color: var(--green);
}

.neg {
    color: var(--red);
}

.hlv-pos {
    padding: 10px 12px;
    border: 1px solid var(--line);
    border-radius: 8px;
    background: var(--panel);
}

.hlv-pos.compact {
    background: var(--panel-2);
}

.hlv-pos-main {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
}

.hlv-pos-sub {
    font-size: 11px;
}

.hlv-pos-figs {
    display: flex;
    align-items: baseline;
    gap: 10px;
    flex-wrap: wrap;
    font-size: 13px;
}

.hlv-pos-val {
    font-weight: 600;
}

.hlv-range {
    font-size: 10px;
    padding: 1px 6px;
    border-radius: 4px;
}

.hlv-range.in {
    background: color-mix(in srgb, var(--green) 15%, transparent);
    color: var(--green);
}

.hlv-range.out {
    background: color-mix(in srgb, var(--muted) 15%, transparent);
    color: var(--muted);
}

.hlv-apr {
    font-size: 11px;
    color: var(--gold);
}

.hlv-pos-body {
    display: flex;
    gap: 14px;
    align-items: center;
    margin-top: 8px;
}

.hlv-pos-left,
.hlv-pos-right {
    flex: 1 1 0;
    min-width: 0;
}

.hlv-pos-right {
    display: flex;
    justify-content: flex-end;
    align-items: center;
}

.hlv-nospark {
    font-size: 11px;
}

.hlv-bar-track {
    position: relative;
    height: 6px;
    border-radius: 3px;
    background: color-mix(in srgb, var(--muted) 22%, transparent);
}

.hlv-bar.range .hlv-bar-track {
    background: linear-gradient(90deg,
            color-mix(in srgb, var(--muted) 22%, transparent) 0%,
            color-mix(in srgb, var(--green) 28%, transparent) 50%,
            color-mix(in srgb, var(--muted) 22%, transparent) 100%);
}

.hlv-bar-center {
    position: absolute;
    top: -2px;
    bottom: -2px;
    left: 50%;
    width: 1px;
    background: var(--muted);
    opacity: 0.6;
}

.hlv-bar-marker {
    position: absolute;
    top: 50%;
    width: 9px;
    height: 9px;
    border-radius: 50%;
    transform: translate(-50%, -50%);
    border: 2px solid var(--panel);
}

.hlv-bar-marker.in {
    background: var(--green);
}

.hlv-bar-marker.out {
    background: var(--muted);
}

.hlv-bar-cap {
    font-size: 10px;
    margin-top: 4px;
}

.hlv-pos-stats {
    display: flex;
    gap: 14px;
    flex-wrap: wrap;
    font-size: 11px;
    margin-top: 8px;
}

/* entry → now composition on one line, the drift story together */
.hlv-pos-comp {
    display: flex;
    align-items: baseline;
    gap: 7px;
    flex-wrap: wrap;
    font-size: 11px;
    margin-top: 8px;
}

.hlv-comp-entry {
    opacity: 0.7;
}

.hlv-comp-arrow {
    opacity: 0.55;
}

.hlv-comp-now {
    color: var(--text);
}

.hlv-drift {
    color: var(--gold);
}

/* value deltas (1/7/14/30d) */
.hlv-deltas {
    display: flex;
    gap: 12px;
    flex-wrap: wrap;
    font-size: 11px;
    margin-top: 7px;
    color: var(--muted);
}

.hlv-dlt {
    color: var(--muted);
}

.hlv-dlt.up {
    color: var(--green);
}

.hlv-dlt.down {
    color: var(--red);
}

.hlv-recovery {
    font-size: 11px;
    margin-top: 5px;
}

.hlv-recovery.done {
    color: var(--green);
}

/* tight recovery loading range (mirrors the live card's rec-bar) */
/* gold recovery accents — mirrors the position-APR gold so the lineage claw-back
   reads as the "earning back" signal rather than a muted warning */
.hlv-rec {
    margin-top: 7px;
}

.hlv-rec-head {
    display: flex;
    gap: 8px;
    flex-wrap: wrap;
    font-size: 11px;
    margin-bottom: 4px;
    color: var(--gold);
}

.hlv-rec-rem {
    opacity: 0.9;
}

.hlv-rec-eta {
    opacity: 0.75;
    font-style: italic;
}

.hlv-rec-bar {
    height: 5px;
    border-radius: 3px;
    background: color-mix(in srgb, var(--gold) 14%, transparent);
    overflow: hidden;
}

.hlv-rec-fill {
    height: 100%;
    background: var(--gold);
    border-radius: 3px;
    transition: width 0.3s ease;
}
</style>