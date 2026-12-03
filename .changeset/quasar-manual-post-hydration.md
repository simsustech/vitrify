---
'vitrify': patch
---

Quasar's post-hydration hand-over now waits for the paint that hydrates, and the `RootComponent`'s hook dispatch no longer delays it.

`Screen` holds the server's placeholder (`xs`, 0x0) until `$q.onSSRHydrated()` runs, and `QLayout` binds
`min-height` from `$q.screen.height` as an inline style. Firing the hand-over in the app wrapper's
`onMounted` let `Screen` measure the window before Vue finished the render that hydrates, so the
client's `min-height` disagreed with the document and — because a mismatch is check-only — the DOM kept
the server's `0px` for the life of the page.

Two changes:
- `RootComponent` dispatched `hooks.onAppMounted` with `await` inside a loop, so every sibling hook —
  the hand-over among them — waited a microtask turn behind the others. It now calls them together and
  awaits the set.
- The hand-over itself is scheduled one animation frame on, so it lands after the paint that hydrates.

`manualPostHydrationTrigger` keeps Quasar CLI's meaning exactly: `true` means the app calls
`$q.onSSRHydrated()` itself (from, say, a Suspense boundary's `@resolve`) and vitrify does not; the
default `false` lets vitrify fire it.

Measured on an SSR consumer app: `/` 0 warnings at 1440 and 390 with `min-height` written as the real
viewport height, five consecutive loads clean.
