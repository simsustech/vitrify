---
'vitrify': minor
---

feat(review): a ReviewPlugin that makes a dev server the review server

Adds `ReviewPlugin` to `vitrify/plugins`. In dev it mounts the review loop's
API (notes, questions, answers, rounds, decisions, diag) on the app's own
origin, so the review console adopts the page the reviewer already has open
and the agent's edits hot-reload under their cursor. The page's own errors
flow to the journal over Vite's HMR websocket (fetch fallback), the session
record is written for the agent's tooling, and nothing ships in a build.

Three changes in the dev server are part of making that possible:

- vitrify plugins now receive `command` and `mode`, so a dev-only plugin can
  tell when it is in dev instead of silently returning nothing on every run.
- an app may set `server.hmr`, so a dev server that must serve one origin can
  carry the socket on its main port.
- `-m fastify` mounts Vite's middleware chain on the server that listens, so
  routes a plugin registers with `configureServer` are reachable there too.
