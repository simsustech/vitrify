---
'vitrify': patch
---

The SSR template now carries the two facts Quasar reads from the served document.

`data-server-rendered` decides `isRuntimeSsrPreHydration` (SSR + PWA), and that decides whether
`Screen` may measure the window before Vue has hydrated. Unset, `Screen` measured inside `install()`
and every `$q.screen`-dependent render disagreed with the document the server sent — `QDrawer`
hydrated as `aside` over nothing, the bar's title breakpoint flipped, `QLayout`'s `min-height` stuck.
It must be in the document: module imports evaluate before the client entry's own statements.

`#qmeta-init` is the element Quasar's `Meta` plugin removes on a pre-hydrating client; without it
the install throws and the plugin chain aborts, so the app never mounts.
