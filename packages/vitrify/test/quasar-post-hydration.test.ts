import { expect, test, vi } from 'vitest'
import { postHydrationHook } from '../src/node/plugins/quasar/post-hydration.js'

/**
 * `Screen` measures the window only when `$q.onSSRHydrated()` runs, so *when* vitrify calls it
 * decides whether a `<Suspense>` route hydrates against the server's placeholder (`xs`, 0x0) or
 * against the real viewport. Firing at the app wrapper's mount was the cause of four hydration
 * mismatches on a page whose `setup()` awaits; see `post-hydration.ts`.
 */

const instanceWith = ($q: object) => ({ instance: { proxy: { $q } } })

test('hands over one frame after mount, not synchronously', async () => {
  vi.useFakeTimers()
  // The hook runs in the browser; vitest's node environment has no rAF.
  vi.stubGlobal('requestAnimationFrame', (cb: () => void) => setTimeout(cb, 16))
  const calls: number[] = []

  const hook = postHydrationHook({ framework: {} })
  expect(hook, 'a default app gets the hand-over').toBeTypeOf('function')

  const $q = { onSSRHydrated: () => calls.push(1) }
  await hook!(instanceWith($q))
  // Not yet: the mounted tree may still be a `<Suspense>` fallback.
  expect(calls).toHaveLength(0)

  await vi.runAllTimersAsync()
  expect(calls).toHaveLength(1)
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

test('fires by default, so nothing has to be configured', async () => {
  vi.useFakeTimers()
  vi.stubGlobal('requestAnimationFrame', (cb: () => void) => setTimeout(cb, 16))
  const calls: number[] = []

  // No `manualPostHydrationTrigger` in the config at all — vitrify must still hand over.
  const hook = postHydrationHook({ framework: {} })
  expect(hook).toBeTypeOf('function')
  await hook!(instanceWith({ onSSRHydrated: () => calls.push(1) }))
  expect(calls).toHaveLength(0)
  await vi.runAllTimersAsync()
  expect(calls).toHaveLength(1)

  vi.unstubAllGlobals()
  vi.useRealTimers()
})

test('setting it to true leaves the timing to the app', () => {
  // `true` means the app calls `$q.onSSRHydrated()` itself — Quasar CLI's own meaning. No hook,
  // so nothing can fire it before the app's boundary does.
  expect(
    postHydrationHook({ framework: {}, manualPostHydrationTrigger: true })
  ).toBeUndefined()
})

test('leaves a non-SSR app alone', async () => {
  vi.useFakeTimers()
  vi.stubGlobal('requestAnimationFrame', (cb: () => void) => setTimeout(cb, 16))
  const hook = postHydrationHook({ framework: {} })
  await hook!(instanceWith({})) // no `onSSRHydrated`: Quasar was not in SSR mode
  await vi.runAllTimersAsync()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})
