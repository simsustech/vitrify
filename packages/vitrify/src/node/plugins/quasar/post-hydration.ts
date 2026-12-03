import type { QuasarPluginOptions } from './index.js'

/**
 * The `onAppMounted` hook that hands the client over to Quasar — or `undefined` when the app
 * keeps that decision.
 *
 * `Screen` refuses to measure the window until `$q.onSSRHydrated()` runs, so the moment of that
 * call is the moment `$q.screen` stops being the server's placeholder (`xs`, 0x0). It cannot be
 * the app wrapper's mount: a route whose `setup()` awaits sits behind a `<Suspense>` boundary, and
 * Vue hydrates that subtree *after* the wrapper mounted. Measuring first makes the subtree's
 * hydrating render disagree with the prerendered document on every screen-dependent value — a
 * class, a text, a style — and `QLayout` keeps the server's `min-height: 0px` for the page's whole
 * life, because Vue treats a mismatch as check-only.
 *
 * Measured on a consumer app at 1440x900 and 390x844: four warnings with the mount trigger, zero
 * with the boundary's `@resolve`, and `QLayout` writing `min-height: 900px` itself.
 *
 * `manualPostHydrationTrigger` is Quasar CLI's own name for the switch, so an app moving between
 * the two understands it already.
 */
export const postHydrationHook = (
  config: QuasarPluginOptions
):
  | ((args: {
      instance: { proxy: { $q: { onSSRHydrated?: () => void } } }
    }) => Promise<void>)
  | undefined => {
  if (config.manualPostHydrationTrigger === true) return undefined

  return async ({ instance }) => {
    const {
      proxy: { $q }
    } = instance
    if ($q.onSSRHydrated === void 0) return
    // Bind it: the narrowing above does not survive into the callback.
    const handOver = $q.onSSRHydrated
    // After the next paint: the mounted tree may still be a `<Suspense>` fallback, and the
    // measurement would then land in the render that hydrates instead of after it.
    requestAnimationFrame(() => setTimeout(handOver, 0))
  }
}
