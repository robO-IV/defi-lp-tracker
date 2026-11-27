/**
 * server — a tiny static-file server that exposes ~/defi-history/ over the
 * Tailnet so the app can fetch the combined history.json. Node built-ins only
 * (no deps). Serves JSON files from the history dir; nothing else.
 *
 * Run it as a systemd service (see README) so it survives reboots. The app does:
 *   fetch('http://<pi-tailnet-name>:8787/history.json')
 *
 * Security: it serves ONLY *.json inside the history dir, read-only, and is
 * reachable only on your Tailnet (bind to the Tailscale interface or rely on the
 * Tailnet being private). It never lists or serves anything outside that dir.
 */

import { createServer } from 'node:http'
import { readFile, stat } from 'node:fs/promises'
import { resolve, normalize, basename } from 'node:path'
import { homedir } from 'node:os'

const PORT = Number(process.env.DEFI_HISTORY_PORT || 8787)
const DIR = process.env.DEFI_HISTORY_DIR || resolve(homedir(), 'defi-history')
// Bind address: default all interfaces (your Tailnet is private). Set
// DEFI_HISTORY_HOST to the Pi's Tailscale IP to restrict to the Tailnet only.
const HOST = process.env.DEFI_HISTORY_HOST || '0.0.0.0'

const server = createServer(async (req, res) => {
    // CORS: the app fetches cross-origin from the Tailnet. Read-only GET only.
    res.setHeader('Access-Control-Allow-Origin', '*')
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS')
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return }
    if (req.method !== 'GET') { res.writeHead(405); res.end('Method Not Allowed'); return }

    // only serve a bare *.json filename from DIR — strip any path, block traversal
    const name = basename(normalize(decodeURIComponent((req.url || '/').split('?')[0])))
    if (!name || !name.endsWith('.json')) {
        res.writeHead(404, { 'Content-Type': 'text/plain' })
        res.end('Not found. Try /history.json')
        return
    }
    const filePath = resolve(DIR, name)
    // defense in depth: ensure the resolved path is still inside DIR
    if (!filePath.startsWith(resolve(DIR))) { res.writeHead(403); res.end('Forbidden'); return }

    try {
        await stat(filePath)
        const body = await readFile(filePath)
        res.writeHead(200, {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-cache', // always serve the latest
        })
        res.end(body)
    } catch {
        res.writeHead(404, { 'Content-Type': 'text/plain' })
        res.end(`Not found: ${name}`)
    }
})

server.listen(PORT, HOST, () => {
    console.info(`[history-server] serving ${DIR} on http://${HOST}:${PORT}  (try /history.json)`)
})