// Ambient declaration so the light entry's side-effect CSS import type-checks
// under vue-tsc even if the project's vite-env.d.ts (which references
// "vite/client") isn't in scope for a given check. Vite handles the actual CSS
// at build time; this only satisfies the type checker. Declaring "*.css" is
// idempotent — it merges with vite/client's identical declaration.
declare module '*.css'