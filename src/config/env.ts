/**
 * env — one accessor that works in BOTH the Vite browser build and plain Node
 * (the Pi fetcher under tsx). The app reads Vite's import.meta.env; a headless
 * deploy reads process.env. Services call readEnv() instead of touching
 * import.meta.env directly, so the same code runs in either place.
 *
 * Note on Vite: it statically replaces only LITERAL `import.meta.env.VITE_NAME`
 * accesses at build time. A dynamic `import.meta.env[key]` is left as a runtime
 * object lookup, which Vite still populates — so dynamic reads work in the app.
 * Under plain Node ESM `import.meta.env` is undefined, so we fall back to
 * process.env (reached via globalThis so this file needs no @types/node).
 */

// Capture Vite's env object once. import.meta.env is always present in a Vite
// build; the typeof guard keeps this from throwing in any context that lacks it.
const viteEnv: Record<string, string | undefined> | undefined =
    typeof import.meta !== 'undefined' &&
        (import.meta as ImportMeta & { env?: Record<string, string | undefined> }).env
        ? (import.meta as ImportMeta & { env?: Record<string, string | undefined> }).env
        : undefined

export function readEnv(key: string): string | undefined {
    // Vite / browser
    if (viteEnv && viteEnv[key] != null) return viteEnv[key]
    // Node / the Pi fetcher (via globalThis — no @types/node needed)
    const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
    if (proc?.env && proc.env[key] != null) return proc.env[key]
    return undefined
}