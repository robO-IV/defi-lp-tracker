<script setup lang="ts">
import { computed } from 'vue'

const props = defineProps<{ value: number; label: string }>()

// zone color by value
const color = computed(() => {
    const v = props.value
    if (v < 25) return 'var(--red)'
    if (v < 45) return '#e8833a'   // fear — orange
    if (v < 55) return 'var(--amber)'
    if (v < 75) return '#8bc34a'   // greed — light green
    return 'var(--green)'
})

// 0 → 180° (left), 50 → 90° (up), 100 → 0° (right), measured from positive x-axis
const needle = computed(() => {
    const deg = 180 - (props.value / 100) * 180 // 180° at value 0 (left) → 0° at value 100 (right)
    const rad = (deg * Math.PI) / 180
    const r = 20
    return { x: 30 + r * Math.cos(rad), y: 30 - r * Math.sin(rad) }
})
</script>

<template>
    <div class="fg-gauge" :title="`Fear & Greed: ${value} (${label})`">
        <svg viewBox="0 0 60 38" width="56" height="36">
            <!-- arc track -->
            <path d="M 6 30 A 24 24 0 0 1 54 30" fill="none" stroke="var(--line)" stroke-width="4"
                stroke-linecap="round" />
            <!-- colored arc up to value -->
            <path d="M 6 30 A 24 24 0 0 1 54 30" fill="none" :stroke="color" stroke-width="4" stroke-linecap="round"
                :stroke-dasharray="`${(value / 100) * 75.4} 75.4`" />
            <!-- needle -->
            <line x1="30" y1="30" :x2="needle.x" :y2="needle.y" :stroke="color" stroke-width="1.5"
                stroke-linecap="round" />
            <circle cx="30" cy="30" r="2.5" :fill="color" />
        </svg>
        <div class="fg-text">
            <span class="fg-value" :style="{ color }">{{ value }}</span>
            <span class="fg-label">{{ label }}</span>
        </div>
    </div>
</template>

<style scoped>
.fg-gauge {
    display: inline-flex;
    align-items: center;
    gap: 8px;
}

.fg-text {
    display: flex;
    flex-direction: column;
    line-height: 1.1;
}

.fg-value {
    font-size: 14px;
    font-weight: 600;
}

.fg-label {
    font-size: 10px;
    color: var(--muted);
}
</style>