---
'vitrify': patch
---

The Quasar post-hydration handoff now happens after the next paint, so a `<Suspense>` boundary has
finished rendering before Quasar measures the window.

`QLayout` binds `min-height` from `$q.screen.height` and `QPage` derives its own `min-height` from the
same measurement, while `Screen` refuses to measure until `$q.onSSRHydrated()` runs. vitrify called it
in the app wrapper's `onMounted` — which is *before* the render that hydrates whenever the mounted tree
is still a Suspense fallback, as it is for a lazily loaded route layout. The client's first render then
carried a height the server could not have produced: Vue reports a hydration mismatch, treats it as
check-only, and the DOM keeps the server's `min-height: 0px`, so the shell stays collapsed for the life
of the page.

The handoff is now scheduled on the frame after mount. Nothing in the app changes: no
`manualPostHydrationTrigger`, no `$q.onSSRHydrated()` call in application code.

Measured in an SSR+PWA consumer app at 1280×800 and 1400×900, five loads each on the dev server and on
a production build: zero hydration-mismatch warnings, `min-height: 800px` written by `QLayout` itself,
`.q-page` at `719px`.
