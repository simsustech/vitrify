---
'vitrify': patch
---

fix(dev): keep the HMR socket on the page's own origin

A browser stores a certificate exception per origin (host:port), not per host. The dev server put
HMR on its own port 24678, which serves the same self-signed certificate as the app but counts as a
different origin — so under HTTPS the socket was refused until that port was opened by hand, and
HMR looked broken until you visited it. Under `-m fastify` two servers also raced for that port.

- one pure `planWebSocket` decision replaces the socket arrangement scattered across the resolved
  config and a second derivation inside `createServer`; the duplicate is what kept re-opening the
  side port after the resolved config had stopped asking for it
- HTTPS without an inherited server rides the main HTTP server (`ws` + `clientPort`), so the
  exception for the page covers the socket
- `-m fastify` passes `ws.server` from the renderer; the shape's own server opens no socket
- plain HTTP is unchanged: the side port stays, where a second origin costs nothing
