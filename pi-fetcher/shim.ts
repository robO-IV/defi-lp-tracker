/**
 * shim — Node adapter, imported FIRST (before any app service) so the browser
 * assumptions in the shared code hold under tsx. It does three things:
 *
 *  1. Polyfills localStorage. priceService and some stores read/write it at
 *     module-load time; without this they throw under Node.
 *  2. Loads the Pi's .env into process.env (dotenv) so readEnv() finds the keys.
 *  3. Points the services at DIRECT upstream URLs (the app uses Vite proxy paths
 *     like /cg-api, which don't exist headless). Set via process.env so the
 *     services' readEnv('VITE_*_BASE') picks them up — the same seam the env
 *     refactor added, no app code touched.
 *
 * IMPORTANT: import this module for its side effects BEFORE importing any service
 * that reads env or localStorage. snapshot.ts does `import './shim'` on line 1.
 */

import { config as loadDotenv } from 'dotenv'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

// ── 1) localStorage polyfill (in-memory; the Pi has no browser storage) ──
// priceService persists historical prices here; a Map is enough. Survives only
// for the process lifetime, which is fine — priceService also has an in-memory
// cache, and historical prices are re-fetchable.
if (typeof (globalThis as { localStorage?: unknown }).localStorage === 'undefined') {
  const store = new Map<string, string>()
  ;(globalThis as { localStorage: unknown }).localStorage = {
    getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
    setItem: (k: string, v: string) => { store.set(k, String(v)) },
    removeItem: (k: string) => { store.delete(k) },
    clear: () => { store.clear() },
    key: (i: number) => [...store.keys()][i] ?? null,
    get length() { return store.size },
  }
}

// ── 2) load .env from this folder (pi-fetcher/.env), keys + optional overrides ──
const here = dirname(fileURLToPath(import.meta.url))
loadDotenv({ path: resolve(here, '.env') })

// ── 3) direct upstream base URLs (override the app's proxy-path defaults) ──
// Only set a base if the .env didn't already provide one, so the operator can
// override in .env if an endpoint ever moves. These mirror vite.config.ts.
function setDefault(key: string, value: string) {
  if (!process.env[key]) process.env[key] = value
}
setDefault('VITE_CG_BASE', 'https://api.coingecko.com/api/v3')
setDefault('VITE_KINGDOM_BASE', 'https://gateway.kingdomsubgraph.com')
setDefault('VITE_DEXPAPRIKA_BASE', 'https://api.dexpaprika.com')
// VITE_GRAPH_GATEWAY defaults to the real gateway inside contracts.ts already.
// Keys (VITE_GRAPH_API_KEY, VITE_DEXPAPRIKA_KEY, VITE_COINGECKO_API_KEY,
// VITE_ALCHEMY_API_KEY) come from .env — never defaulted here.

// ── CoinGecko key: the app injects it via the Vite proxy header; headless we
// must send it ourselves. priceService uses axios, so add a global request
// interceptor that attaches the demo-key header to CoinGecko calls only. This is
// the one piece the proxy did that the services don't, so the fetcher does it. ──
import axios from 'axios'
const cgKey = process.env.VITE_COINGECKO_API_KEY
if (cgKey) {
  axios.interceptors.request.use((cfg) => {
    const url = `${cfg.baseURL ?? ''}${cfg.url ?? ''}`
    if (url.includes('api.coingecko.com')) {
      cfg.headers = cfg.headers ?? {}
      ;(cfg.headers as Record<string, string>)['x-cg-demo-api-key'] = cgKey
    }
    return cfg
  })
}

// DexPaprika auth is handled inside dexPaprikaService (reads VITE_DEXPAPRIKA_KEY
// and sets the Authorization header itself), so no interceptor needed there.
// The Graph key is baked into subgraphUrl() via readEnv('VITE_GRAPH_API_KEY').

export {} // module marker
