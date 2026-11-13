<script setup lang="ts">
import { ref } from 'vue'

// which section is expanded (accordion-style so the page stays scannable)
const open = ref<string>('tier3')
const toggle = (id: string) => (open.value = open.value === id ? '' : id)
const isOpen = (id: string) => open.value === id
</script>

<template>
    <section class="docs">
        <header class="docs-head">
            <h2>How this tracker works</h2>
            <p class="subtle">
                Plain-language notes on what each number means, why it's calculated the way it is, and —
                just as important — what it <em>can't</em> tell you. This is a personal tool: these notes
                keep its logic honest and remembered.
            </p>
        </header>

        <!-- ══════════ TIER 3: PAIR STRATEGY (fully documented) ══════════ -->
        <article class="doc-card">
            <button class="doc-toggle" @click="toggle('tier3')">
                <span class="caret">{{ isOpen('tier3') ? '▾' : '▸' }}</span>
                <span class="doc-title">Pair Strategy view (the ladder)</span>
                <span class="doc-tag">fully documented</span>
            </button>

            <div v-if="isOpen('tier3')" class="doc-body">
                <h3>What it groups, and why</h3>
                <p>
                    When you hold two or more positions in the same token pair (e.g. several p33/USDC ranges),
                    they stop showing as separate cards and group together here as one <strong>strategy</strong>.
                    A pair is the venue-agnostic "lab": the same bet can be expressed different ways — a different
                    fee tier, or a different DEX — and those become <strong>variants</strong> you can compare
                    side by side. Pairs with only one position stay as normal cards; this view is for
                    multi-position strategy.
                </p>

                <h3>The range ladder — column by column</h3>
                <dl class="cols">
                    <dt>Opened</dt>
                    <dd>The date the position was minted.</dd>

                    <dt>Since In Range</dt>
                    <dd>
                        Shows <code>now</code> (green) if the position is currently in range, or how many days it's
                        been since it last was. This comes from <strong>position memory</strong> — the tracker
                        stamps each refresh — so it's only accurate going forward from when that feature was added.
                    </dd>

                    <dt>Width</dt>
                    <dd>
                        How concentrated the range is, measured as <code>upper ÷ lower − 1</code>. This is the
                        band's <em>own</em> size and doesn't change as price moves — so an out-of-range position
                        isn't counted as "wide" just because price wandered away from it. Hover a bar to see the
                        exact low/high prices and how far each edge is from the current price.
                    </dd>

                    <dt>Value</dt>
                    <dd>The position's current USD value.</dd>

                    <dt>Return</dt>
                    <dd>
                        <strong>Total return</strong>, not just price P&amp;L: fees + emissions + capital gain/loss,
                        over principal. A position can be down on price but net positive once fees are counted — this
                        column shows that, where plain P&amp;L wouldn't.
                    </dd>
                </dl>

                <h3>Bar thickness = capital density</h3>
                <p>
                    Each bar's <strong>thickness</strong> reflects how much value is packed per tick of range
                    (current value ÷ tick span). A small, tightly-concentrated position can be <em>thicker</em>
                    than a big spread-out one — it's working harder per tick. And if a position's value shrinks
                    (a price downturn), its bar thins: it's contributing less working capital. Thickness is
                    scaled relative to the densest position in the pair.
                </p>

                <h3 class="heat-h">Heat color = fee throughput</h3>
                <p>
                    The warm glow (amber → gold → orange) answers one question: <strong>is this position
                        actually earning lately?</strong> It's driven by fee APR — annualized fee yield —
                    on an objective scale, so the same APR always shows the same color (important if you ever
                    use it to forecast). Cool/dead means little or no recent earning; bright orange means a
                    strong earner.
                </p>
                <div class="callout">
                    <strong>How heat decides alive vs. dead</strong>
                    <ul>
                        <li><strong>Glow-on at 3 days:</strong> a position needs ~3 days of life before it shows
                            heat, so a brand-new position's noisy early APR doesn't flash misleadingly hot.</li>
                        <li><strong>Glow-off at 7 days out of range:</strong> once a position has been out of range
                            for a week with no earning, it goes dead — so idle positions don't out-glow ones that
                            are actively working now.</li>
                        <li><strong>Claiming never changes heat.</strong> The out-of-range clock is tracked
                            separately from the claims ledger, so claiming fees for cash on a dead position can't
                            make it look alive again. Claiming stays a clean record, not a distortion.</li>
                        <li><strong>The APR number itself</strong> counts lifetime fees (claimed + unclaimed) as
                            evidence of productivity — but the clock above, not the fees, decides whether it's shown.
                        </li>
                    </ul>
                </div>

                <h3>In-range value over time (the 7d / 14d band)</h3>
                <p>
                    A time-weighted average of how much of the pair's capital was actually <em>in range and
                        earning</em> over the last 7 and 14 days, shown as both dollars and a % of the pair. Values
                    that stood longer count more. It tells you deployment efficacy — not a lucky-moment snapshot.
                </p>
                <div class="callout warn">
                    <strong>Important limitation — it's only as good as your refreshing</strong>
                    <p>
                        This average is built from the moments <em>you refreshed the tracker</em>. It's a sampled
                        number, not continuous monitoring. That's why every figure shows its <strong>check-in
                            count</strong> and when you last refreshed — a "14d average" from 1 check-in means very
                        little; from 8 check-ins it's trustworthy. A thin-sample warning appears when there's too
                        little data. One snapshot is kept per day (the latest), so refreshing many times in a day
                        won't skew it. When this tool is eventually hosted with scheduled refreshes, these averages
                        get much richer automatically.
                    </p>
                </div>

                <h3>Pair summary metrics</h3>
                <p>
                    Above the ladder: <strong>P&amp;L</strong> (capital only) sits next to <strong>Total
                        return</strong> (including fees + emissions) — two different stories, shown together.
                    <strong>Fee APR</strong> is annualized; <strong>Earned (realized)</strong> is the un-annualized
                    amount so far, with the time it took. The fees line breaks out unclaimed vs. claimed so
                    claiming stays visible.
                </p>
            </div>
        </article>

        <!-- ══════════ OUTLINED STUBS (to fill in next) ══════════ -->
        <article class="doc-card">
            <button class="doc-toggle" @click="toggle('portfolio')">
                <span class="caret">{{ isOpen('portfolio') ? '▾' : '▸' }}</span>
                <span class="doc-title">Portfolio totals &amp; the by-dex view</span>
                <span class="doc-tag stub">outline</span>
            </button>
            <div v-if="isOpen('portfolio')" class="doc-body">
                <p class="subtle">To document: the tier-1 holistic totals (portfolio value, principal, P&amp;L,
                    unclaimed), how DLMM folds in as value-only, and the by-dex CL/DLMM allocation split.</p>
            </div>
        </article>

        <article class="doc-card">
            <button class="doc-toggle" @click="toggle('lending')">
                <span class="caret">{{ isOpen('lending') ? '▾' : '▸' }}</span>
                <span class="doc-title">Lending, borrowing &amp; coverage</span>
                <span class="doc-tag stub">outline</span>
            </button>
            <div v-if="isOpen('lending')" class="doc-body">
                <p class="subtle">To document: Benqi &amp; Aave supplied/borrowed, the weighted LTV, and the
                    coverage ratio — including why collateral in &gt;90%-utilization markets is excluded.</p>
            </div>
        </article>

        <article class="doc-card">
            <button class="doc-toggle" @click="toggle('dlmm')">
                <span class="caret">{{ isOpen('dlmm') ? '▾' : '▸' }}</span>
                <span class="doc-title">DLMM (bin-based liquidity)</span>
                <span class="doc-tag stub">outline</span>
            </button>
            <div v-if="isOpen('dlmm')" class="doc-body">
                <p class="subtle">To document: how Pharaoh DLMM positions are discovered and valued per bin,
                    why they're currently tracked as value-only (no principal/P&amp;L yet), and what's pending
                    (DLMM fees &amp; emissions).</p>
            </div>
        </article>

        <article class="doc-card">
            <button class="doc-toggle" @click="toggle('fees')">
                <span class="caret">{{ isOpen('fees') ? '▾' : '▸' }}</span>
                <span class="doc-title">Fees, rewards &amp; manual claims</span>
                <span class="doc-tag stub">outline</span>
            </button>
            <div v-if="isOpen('fees')" class="doc-body">
                <p class="subtle">To document: how unclaimed fees are computed from fee-growth, gauge emissions
                    (PHAR), and why claimed fees are a manual ledger you maintain for continuity.</p>
            </div>
        </article>

        <article class="doc-card">
            <button class="doc-toggle" @click="toggle('memory')">
                <span class="caret">{{ isOpen('memory') ? '▾' : '▸' }}</span>
                <span class="doc-title">Position memory (how history works)</span>
                <span class="doc-tag stub">outline</span>
            </button>
            <div v-if="isOpen('memory')" class="doc-body">
                <p class="subtle">To document: what the tracker remembers across refreshes (the in-range clock
                    and daily value snapshots, 30-day retention), and the universal caveat that memory only knows
                    what it has observed.</p>
            </div>
        </article>

        <!-- ══════════ LIMITATIONS (collected, always worth reading) ══════════ -->
        <article class="doc-card limits">
            <button class="doc-toggle" @click="toggle('limits')">
                <span class="caret">{{ isOpen('limits') ? '▾' : '▸' }}</span>
                <span class="doc-title">Limitations &amp; what to trust</span>
                <span class="doc-tag warn-tag">read me</span>
            </button>
            <div v-if="isOpen('limits')" class="doc-body">
                <ul class="limits-list">
                    <li><strong>Memory only knows what it saw.</strong> Time-based stats (heat decay, in-range
                        averages, days-since-in-range) start accumulating when the feature shipped and depend on how
                        often you refresh. Sparse refreshing skews them — that's why check-in counts are always shown.
                    </li>
                    <li><strong>Principal is the initial deposit only.</strong> Adding to or partially removing from
                        a position isn't tracked accurately — for clean P&amp;L, fully exit and re-mint instead.</li>
                    <li><strong>DLMM is value-only.</strong> It counts toward portfolio value but has no tracked
                        principal, so it's excluded from P&amp;L and return math (shown clearly as "value-only").</li>
                    <li><strong>Claimed fees are a manual ledger.</strong> The tracker can't see past claims
                        on-chain, so you record them. They count toward lifetime return but never affect heat.</li>
                    <li><strong>Prices and some reads are best-effort.</strong> On the free API tier, occasional
                        rate-limits can leave a value temporarily missing rather than wrong — a refresh usually fixes
                        it.</li>
                    <li><strong>This is not financial advice.</strong> It's a personal measurement tool to support
                        your own decisions, not make them.</li>
                </ul>
            </div>
        </article>
    </section>
</template>

<style scoped>
.docs {
    max-width: 820px;
}

.docs-head h2 {
    margin: 0 0 6px;
    font-size: 20px;
}

.docs-head p {
    margin: 0 0 18px;
    font-size: 13.5px;
    line-height: 1.55;
}

.doc-card {
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--panel-2);
    margin-bottom: 10px;
    overflow: hidden;
}

.doc-card.limits {
    border-color: color-mix(in srgb, var(--amber) 35%, var(--line));
}

.doc-toggle {
    width: 100%;
    display: flex;
    align-items: center;
    gap: 10px;
    background: none;
    border: none;
    color: var(--text);
    cursor: pointer;
    padding: 12px 16px;
    font-size: 14px;
    text-align: left;
}

.doc-toggle:hover {
    background: var(--panel);
}

.doc-toggle .caret {
    color: var(--muted);
    font-size: 12px;
}

.doc-title {
    font-weight: 600;
}

.doc-tag {
    margin-left: auto;
    font-size: 10px;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--green);
    border: 1px solid color-mix(in srgb, var(--green) 35%, var(--line));
    border-radius: 99px;
    padding: 1px 8px;
}

.doc-tag.stub {
    color: var(--muted);
    border-color: var(--line);
}

.doc-tag.warn-tag {
    color: var(--amber);
    border-color: color-mix(in srgb, var(--amber) 40%, var(--line));
}

.doc-body {
    padding: 4px 18px 18px;
    font-size: 13.5px;
    line-height: 1.6;
    color: var(--text);
    border-top: 1px solid var(--line);
}

.doc-body h3 {
    font-size: 13px;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--gold);
    margin: 18px 0 6px;
}

.doc-body h3.heat-h {
    color: var(--amber);
}

.doc-body p {
    margin: 0 0 10px;
}

.doc-body code {
    font-family: var(--mono, monospace);
    font-size: 12.5px;
    background: var(--panel);
    padding: 1px 5px;
    border-radius: 4px;
}

.cols {
    display: grid;
    grid-template-columns: 120px 1fr;
    gap: 6px 14px;
    margin: 6px 0 4px;
}

.cols dt {
    font-weight: 600;
    font-size: 12.5px;
    color: var(--text);
}

.cols dd {
    margin: 0;
    font-size: 12.5px;
    color: var(--muted);
}

.callout {
    margin: 10px 0;
    padding: 10px 14px;
    border: 1px solid var(--line);
    border-left: 3px solid var(--gold);
    border-radius: 6px;
    background: var(--panel);
    font-size: 12.5px;
}

.callout.warn {
    border-left-color: var(--amber);
}

.callout strong {
    display: block;
    margin-bottom: 6px;
}

.callout ul,
.limits-list {
    margin: 4px 0 0;
    padding-left: 18px;
}

.callout li,
.limits-list li {
    margin: 4px 0;
    color: var(--muted);
}

.callout p {
    margin: 4px 0 0;
    color: var(--muted);
}

.limits-list {
    padding-left: 20px;
}

.limits-list li {
    margin: 8px 0;
    line-height: 1.55;
}

.limits-list strong {
    color: var(--text);
}
</style>