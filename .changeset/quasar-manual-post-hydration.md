---
'vitrify': patch
---

A Quasar app can decide when the client takes over, with `QuasarPluginOptions.manualPostHydrationTrigger`.

`QLayout` binds `min-height` from `$q.screen.height`, an inline style, and `Screen` holds the server's
placeholder (`0x0`) until `$q.onSSRHydrated()` runs. The hand-over therefore decides whether that inline
style hydrates against a value the server could not have produced — and because a hydration mismatch is
check-only, the DOM keeps the server's `min-height: 0px` for the life of the page.

An app that also renders from `$q.screen` (`lt.sm`, `gt.md`) has a second problem this option does not
solve: those values are placeholders on the server, so the tree has to be arranged by breakpoints
instead. Measured on such a page at 1440x900, the hand-over fired at 262 ms *after* Vue had already
reported the mismatches at 259 ms, with `$q.screen` already measured — so this switch is for an app that
needs to own the moment of takeover (a Suspense boundary resolving later than the wrapper's mount), not
a remedy for a render that branches on `screen`.

The option carries Quasar CLI's own name for the same switch.
