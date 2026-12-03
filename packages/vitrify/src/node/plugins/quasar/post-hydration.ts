import type { QuasarPluginOptions } from './index.js'

/**
 * `$q.onSSRHydrated()` — the moment the client takes over from the prerendered document.
 *
 * `Screen` holds the server's placeholder (`xs`, 0x0) until this runs, and `QLayout` writes
 * `min-height` from `$q.screen.height` as an inline style. Firing it before the tree that renders
 * the layout has hydrated makes the client's style disagree with the document the server sent; a
 * hydration mismatch is check-only, so the DOM keeps `min-height: 0px` for the life of the page.
 *
 * `manualPostHydrationTrigger` keeps Quasar CLI's meaning exactly: `true` means the app calls
 * `$q.onSSRHydrated()` itself, so vitrify does not; the default `false` lets vitrify fire it from
 * `RootComponent` after that wrapper's `onMounted`.
 */
export const postHydrationHook = (
  config: QuasarPluginOptions
):
  | ((args: {
      instance: { proxy: { $q: { onSSRHydrated?: () => void } } }
    }) => Promise<void>)
  | undefined => {
  // Quasar CLI's own semantics: `true` means the app calls `$q.onSSRHydrated()` itself, so
  // vitrify must not. `false` (the default) means the framework fires it — from `RootComponent`,
  // after that wrapper has mounted.
  if (config.manualPostHydrationTrigger === true) return undefined

  return async ({ instance }) => {
    const {
      proxy: { $q }
    } = instance
    if ($q.onSSRHydrated === void 0) return
    // One frame on, so this runs after the paint that hydrates rather than inside it.
    const handOver = $q.onSSRHydrated
    requestAnimationFrame(() => setTimeout(handOver, 0))
  }
}
