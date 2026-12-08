---
"vitrify": patch
---

fix(fastify): stop the SSR plugin encapsulating, so its middleware chain sees POST

Registering the plugin opened an encapsulated fastify context, and `@fastify/middie`'s single
`onRequest` hook lived inside it. Scoped, that hook runs only for routes in the same scope — the
plugin registers one, `GET <base>/*` — so a Vite middleware chain answered every GET and no POST:
each `POST` matched no route, fastify answered 404 before the chain was consulted. A `ReviewPlugin`
mounted this way could read `GET /state` and could not accept a single `POST /note`.

Wrapping in `fastify-plugin` skips encapsulation, so the hook lands on the app instance, where it does
run for unmatched routes (measured). The plugin's GET route and behaviour are unchanged.
