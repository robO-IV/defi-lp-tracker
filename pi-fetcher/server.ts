/**
 * server — a tiny static-file server on the Pi. It does two jobs:
 *
 *   1. Serves the daily history JSON from ~/defi-history/ (history.json and the
 *      dated *.json files). This is what the full app fetches to sync.
 *   2. OPTIONALLY serves the built standalone "light view" page (history.html +
 *      its hashed JS/CSS assets) so you can browse straight to the Pi and see
 *      your last-synced portfolio on any device — no wallet, no live fetch.
 *
 * Node built-ins only (no deps). Run it as a systemd service (see README) so it
 * survives reboots.
 *
 * Routes:
 *   GET /                → the light page (history.html) if DEFI_LIGHT_DIR is set
 *   GET /history.json    → combined rolling history (from the history dir)
 *   GET /<name>.json     → a dated snapshot (from the history dir)
 *   GET /assets/<file>   → the light page's built JS/CSS (from the light dir)
 *   GET /<name>.<ext>    → any other built asset in the light dir (html/js/css/…)
 *
 * Security: JSON is served ONLY from the history dir; static assets ONLY from
 * the light dir. Both resolve + verify the path stays inside its root (no
 * traversal). Read-only GET. Reachable on your LAN/Tailnet (private).
 */

import { createServer } from 'node:http'
import { readFile, stat } from 'node:fs/promises'
import { resolve, normalize, extname } from 'node:path'
import { homedir } from 'node:os'

const PORT = Number(process.env.DEFI_HISTORY_PORT || 8787)
const HISTORY_DIR = process.env.DEFI_HISTORY_DIR || resolve(homedir(), 'defi-history')
// Optional: the built standalone light page. Point this at your `dist/` after
// `npm run build` (the build emits history.html + assets/ there). Unset = the
// Pi only serves JSON (the full-app sync still works; the standalone page 404s).
const LIGHT_DIR = process.env.DEFI_LIGHT_DIR ? resolve(process.env.DEFI_LIGHT_DIR) : null
const HOST = process.env.DEFI_HISTORY_HOST || '0.0.0.0'

const MIME: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
    '.png': 'image/png',
    '.woff2': 'font/woff2',
    '.map': 'application/json',
}

/** Resolve a request path under `root`, guaranteeing it stays inside root. */
function safeResolve(root: string, relPath: string): string | null {
    // strip query, decode, normalize, drop any leading slash so it's relative to root
    const clean = normalize(decodeURIComponent(relPath.split('?')[0])).replace(/^(\.\.(\/|\\|$))+/, '')
    const full = resolve(root, '.' + (clean.startsWith('/') ? clean : '/' + clean))
    return full.startsWith(resolve(root)) ? full : null
}

async function serveFile(res: import('node:http').ServerResponse, filePath: string): Promise<boolean> {
    try {
        const s = await stat(filePath)
        if (!s.isFile()) return false
        const body = await readFile(filePath)
        const type = MIME[extname(filePath).toLowerCase()] || 'application/octet-stream'
        // hashed assets are immutable; html/json should always re-check
        const isAsset = /\/assets\//.test(filePath) && !filePath.endsWith('.html')
        res.writeHead(200, {
            'Content-Type': type,
            'Cache-Control': isAsset ? 'public, max-age=31536000, immutable' : 'no-cache',
        })
        res.end(body)
        return true
    } catch {
        return false
    }
}

const server = createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*')
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS')
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return }
    if (req.method !== 'GET') { res.writeHead(405); res.end('Method Not Allowed'); return }

    const url = (req.url || '/').split('?')[0]
    const isJson = url.endsWith('.json')

    // ── 1. JSON → history dir only (unchanged contract) ──
    if (isJson) {
        const filePath = safeResolve(HISTORY_DIR, url)
        if (filePath && (await serveFile(res, filePath))) return
        res.writeHead(404, { 'Content-Type': 'text/plain' })
        res.end('Not found. Try /history.json')
        return
    }

    // ── 2. everything else → the built light page (if configured) ──
    if (LIGHT_DIR) {
        // "/" serves the light page entry
        const rel = url === '/' ? '/history.html' : url
        const filePath = safeResolve(LIGHT_DIR, rel)
        if (filePath && (await serveFile(res, filePath))) return
        // SPA-ish fallback: unknown non-asset path → the light page entry
        if (!url.includes('.')) {
            const entry = safeResolve(LIGHT_DIR, '/history.html')
            if (entry && (await serveFile(res, entry))) return
        }
    }

    res.writeHead(404, { 'Content-Type': 'text/plain' })
    res.end(LIGHT_DIR ? 'Not found.' : 'Not found. Try /history.json')
})

server.listen(PORT, HOST, () => {
    console.info(`[history-server] JSON from ${HISTORY_DIR} on http://${HOST}:${PORT}`)
    if (LIGHT_DIR) console.info(`[history-server] light page from ${LIGHT_DIR}  (GET / )`)
    else console.info('[history-server] light page disabled (set DEFI_LIGHT_DIR to enable)')
})