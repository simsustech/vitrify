---
'vitrify': patch
---

Quasar's SSR metadata reaches the served document. `install-quasar` writes `ssrContext._meta`
(`bodyAttrs: 'data-server-rendered'`, and the `headTags`/`bodyTags` Quasar's Meta plugin appends — the
`#qmeta-init` script among them), and this plugin already interpolated it into the HTML. What it
never got was a *server* to write it: Quasar's modules were listed in `optimizeDeps.include`, so they
were prebundled once for the client, and the SSR runner evaluated that client-flavoured copy with
`__QUASAR_SSR_SERVER__` false. The server then skipped its own SSR branch, `_meta` stayed empty, and
every SSR page was served without `data-server-rendered` — which is the fact Quasar's client half
reads (`isRuntimeSsrPreHydration`) to decide whether `Screen` may measure the window before Vue
hydrated. Measured consequence: `QDrawer` hydrated as `aside` over nothing, the bar's title
breakpoint flipped, `QLayout`'s `min-height` stuck at 0px.

The modules are `exclude`d now, so each environment processes them with its own constants
(`ssr.noExternal` already covered the SSR side).
