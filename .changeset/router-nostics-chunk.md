---
'vitrify': patch
---

Group `nostics` with `vue-router` in the default code-splitting chunks.

vue-router 5.7 imports its diagnostics reporter from `nostics`. rolldown 1.6 left `nostics` in
the `vendor` chunk, which itself imports `vueRouter`, while `vueRouter` imported `nostics` back out
of `vendor` — an ESM cycle that failed at server import (`an is not a function`) before any page
rendered. `nostics` now joins the `vue-router` chunk by default, so an app no longer needs a
manual `chunks` entry for it.
