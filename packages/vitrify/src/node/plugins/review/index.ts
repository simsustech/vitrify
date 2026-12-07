import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { Plugin } from 'vite'
import type { VitrifyPlugin } from '../index.js'
import { createReviewApi, REVIEW_API_PATHS } from './api.js'

/**
 * The review loop as a first-class vitrify plugin.
 *
 * A review session is the agent editing an application while a human watches it in their browser
 * and annotates what must change. The browser extension that carries the annotations adopts "the
 * page under review's own origin" as the review origin — so the review API rides *inside* the app's
 * dev server: one origin, one page, and every edit hot-reloads under the reviewer's cursor.
 *
 * What this plugin adds on top of the raw API:
 *
 * - **The client's errors reach the agent.** HMR already shows the agent's edits on the reviewer's
 *   page; in the other direction nothing flowed — a runtime error lived in the browser console and
 *   the agent never saw it. In dev the plugin injects a capture script (see `clientCapture`) that
 *   forwards `error`, `unhandledrejection` and `console.error` over Vite's own HMR websocket
 *   (`import.meta.hot.send`, `fetch('/diag')` when the socket is off) — stack, location and all —
 *   so the journal carries the page's own failure story next to the reviewer's notes.
 * - **The session is discoverable.** When the dev server listens, the plugin writes the journal
 *   dir's `session.json` (pid, port, url): the agent's tools take their port from that file and
 *   work unchanged, as if a standalone review server had been started beside the app.
 *
 * Never in a build: the plugin only exists while `command === 'dev'`.
 */

export interface ReviewSessionInfo {
  pid: number
  port: number
  url: string
  dir: string
  title: string
  at: string
}

export interface ReviewPluginOptions {
  /** The journal dir, relative to the app root. Default `.review/default`. */
  dir?: string
  /** What the console shows as the review's name. */
  title?: string
  /** Called with the session record once the dev server listens (registry hooks, custom URLs). */
  onSession?: (session: ReviewSessionInfo) => void
}

/**
 * The capture script injected into the reviewed page. Plain string on purpose: no bundling step
 * between what is written here and what runs in the browser, so the script stays readable in the
 * devtools. The app always wins — nothing is prevented, nothing is painted; the errors only flow.
 * They ride Vite's own HMR websocket (`import.meta.hot.send`): dev-only by construction, buffered
 * until the socket connects, same-origin, no HTTP layer — the page's direct line to the server.
 * `fetch('/diag')` stays as the fallback for apps that disable the websocket.
 * Rate-capped and deduplicated, or one broken reconnect loop would fill the journal in a second.
 */
const clientCapture = `
;(function () {
  if (window.__vitrifyReviewErrors) return
  var sent = 0
  var lastAt = 0
  var seen = new Set()
  window.addEventListener('error', function (e) {
    ship(e.message, e.error && e.error.stack)
  }, true)
  window.addEventListener('unhandledrejection', function (e) {
    var reason = e.reason
    ship('unhandledrejection: ' + (reason && (reason.stack || reason.message) || String(reason)), reason && reason.stack)
  }, true)
  var nativeError = console.error
  console.error = function () {
    try { ship(Array.prototype.map.call(arguments, String).join(' ')) } catch (e) {}
    return nativeError.apply(console, arguments)
  }
  function ship(message, stack) {
    try {
      var now = Date.now()
      // Cap: 10 in the first 10s, then one per 5s — a render loop that throws every frame must not
      // own the journal. The first errors of a burst are the informative ones anyway.
      if (sent >= 10 && now - lastAt < 5000) return
      if (now - lastAt < 200) return
      var key = (message || '') + '@' + (location.pathname || '/')
      if (seen.has(key) && sent >= 10) return
      seen.add(key)
      if (seen.size > 50) seen.clear()
      lastAt = now
      sent++
      var payload = {
        where: 'client',
        message: String(message || '').slice(0, 2000),
        stack: String(stack || '').slice(0, 4000),
        page: location.pathname || '/',
        origin: location.origin
      }
      // hot.send returns whether it sent, it does not throw: on a dead socket it answered false
      // and the old code returned anyway, so the fetch fallback was unreachable and every page error
      // went nowhere. Only a true send skips the POST.
      if (import.meta.hot) {
        try { if (import.meta.hot.send('vitrify-review:diag', payload) === true) return } catch (e) {}
      }
      fetch('/diag', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        keepalive: true,
        body: JSON.stringify(payload)
      }).catch(function () {})
    } catch (e) {}
  }
  window.__vitrifyReviewErrors = true
})()
`

/**
 * One `createReviewApi` per journal directory, process-wide. A review server is "the server for this
 * journal", not "a server per Vite instance": two instances replaying the same file disagree the
 * moment one of them appends, which reads as notes vanishing and `/state` contradicting `/review/health`.
 * Keyed by resolved dir so two relative `dir`s that name the same journal share one API.
 */
type SharedEntry = {
  api: ReturnType<typeof createReviewApi>
  /** The port is shared with the API, not per mount: only one mount announces, and `/review/health`
   *  must report the port the server is really on, whichever mount happened to ask. */
  port: { current: number | null }
}

const apisByDir = new Map<string, SharedEntry>()

function sharedApi(
  dir: string,
  title: string,
  initialPort: () => number | null
): ReturnType<typeof createReviewApi> & {
  sharedPort: { current: number | null }
} {
  const key = resolve(dir)
  const existing = apisByDir.get(key)
  if (existing) {
    // A second mount reuses the state that was already replayed, and the port cell that the
    // announcing mount will fill in.
    return Object.assign(existing.api, { sharedPort: existing.port })
  }
  const port = { current: null as number | null }
  const api = createReviewApi({ root: dir, title, port: () => port.current })
  // The caller's own plan for the port is honoured only until someone announces the real one.
  if (initialPort() !== null) port.current = initialPort()
  const entry: SharedEntry = { api, port }
  apisByDir.set(key, entry)
  return Object.assign(api, { sharedPort: port })
}

/**
 * The raw Vite plugin, for plain-Vite apps and for vitrify itself (`ReviewPlugin` wraps it).
 * Answers only the ten API paths — the app, its modules and the HMR websocket all fall through.
 */
export function reviewVitePlugin({
  dir = '.review/default',
  title = 'Review',
  onSession
}: ReviewPluginOptions = {}): Plugin {
  let api: ReturnType<typeof createReviewApi> & {
    sharedPort: { current: number | null }
  }
  /** Write (or rewrite) the session record once the port is known — set by `configureServer`. */
  let announceSession: ((address?: { port: number } | null) => void) | undefined
  /** The port the real server bound, once known — fastify mode never has it on Vite's server. */
  let boundPort: number | null = null
  const ROUTES = new Set<string>(REVIEW_API_PATHS)
  const reviewPlugin: Plugin & {
    announceSession?: (address?: { port: number } | null) => void
  } = {
    name: 'vitrify-review',
    apply: 'serve',
    configureServer(server) {
      const journalDir = resolve(server.config.root, dir)
      mkdirSync(journalDir, { recursive: true })
      const sessionFile = resolve(journalDir, 'session.json')
      if (existsSync(sessionFile)) {
        let old: any = null
        try {
          old = JSON.parse(readFileSync(sessionFile, 'utf8'))
        } catch {
          old = null // an unreadable session file is yesterday's crash, not a live review
        }
        if (old?.pid && old.pid !== process.pid) {
          // Only ESRCH means "no such process", i.e. the writer died. EPERM means the pid is alive
          // and not ours — a recycled pid, or a session started by another user — and that is still
          // a second writer on this journal. Letting EPERM escape killed the dev server itself on
          // this machine (pid 535540 belonged to another uid), which is a far worse outcome than the
          // message it replaces.
          let live = false
          try {
            process.kill(old.pid, 0)
            live = true
          } catch (err: any) {
            if (err.code !== 'ESRCH') live = true
          }
          if (live) {
            throw new Error(
              `review: session ${journalDir} is already live (pid ${old.pid}, port ${old.port}) — stop it first`
            )
          }
        }
      }
      // One API per journal, shared by every server that carries this plugin. Two dev servers over
      // one app (the outer one plus the SSR plugin's) mount the review API in both, and with an
      // instance each they diverge: the notes arrive at one and `/state` answers from the other.
      // `apply` keeps the state in memory, so a shared instance is what makes them one journal.
      api = sharedApi(journalDir, title, () => boundPort)
      server.middlewares.use((req: any, res: any, next: any) => {
        const pathname = new URL(req.url, 'http://localhost').pathname
        if (!ROUTES.has(pathname)) return next()
        api.handler(req, res)
      })
      // The page's direct line (import.meta.hot.send) lands in the same diag stream the POST route
      // writes — one journal for the reviewer's notes and the page's own failures, whichever road
      // they took.
      server.ws.on('vitrify-review:diag', (data: any) => {
        api.writeDiag({
          where: String(data?.where ?? 'client'),
          message: String(data?.message ?? '').slice(0, 2000),
          stack: String(data?.stack ?? '').slice(0, 4000),
          page: data?.page ?? '/',
          origin: data?.origin ?? null
        })
      })
      // The session is written when the port exists, not at configure time. In a fastify run the
      // listening server is not Vite's, so this can also be called from outside (`announceSession`)
      // with the address the real server bound; `server.httpServer` then still answers, because
      // vitrify mounts Vite's middleware chain there.
      // `address` comes from the caller when the listening server is not Vite's (fastify mode):
      // that server holds the port and Vite's own httpServer is absent there.
      const announce = (address?: { port: number } | null) => {
        const bound =
          address ??
          (server.httpServer?.address() as { port: number } | string | null)
        if (!bound || typeof bound !== 'object') return
        const scheme = server.config.server.https ? 'https' : 'http'
        const session = {
          pid: process.pid,
          port: bound.port,
          url: `${scheme}://localhost:${bound.port}`,
          dir: journalDir,
          title,
          at: new Date().toISOString()
        }
        boundPort = bound.port
        // Tell the shared cell too: the instance `/review/health` answers from may have been created
        // by a different mount, and a null port there is a diagnostic that lies.
        api.sharedPort.current = bound.port
        writeFileSync(sessionFile, JSON.stringify(session, null, 2) + '\n')
        onSession?.(session)
        server.config.logger.info(
          `review: journal ${api.journalPath}\nreview: api ${scheme}://localhost:${bound.port}/state`,
          { timestamp: true }
        )
      }
      announceSession = announce
      if (server.httpServer?.listening) announce()
      else server.httpServer?.once('listening', announce)
    },
    // The capture script rides in as a module the dev server serves itself — no file on disk, and
    // the HTML transform stays one line.
    resolveId(id: string) {
      if (id === '/@vitrify-review-client') return '\0vitrify-review-client'
      return null
    },
    load(id: string) {
      if (id === '\0vitrify-review-client') return clientCapture
      return null
    },
    // One hook for both shapes: a plain dev server (Vite owns the document) and an SSR render
    // (the template comes from a build). Vite injects the returned tag; the string replacement
    // covers a document Vite builds but does not inject into.
    transformIndexHtml(html: string) {
      const tag =
        '<script type="module" src="/@vitrify-review-client"></script>'
      if (html.includes('@vitrify-review-client')) return html
      return {
        html: html.replace('</head>', `    ${tag}\n  </head>`),
        tags: [
          {
            tag: 'script',
            attrs: { type: 'module', src: '/@vitrify-review-client' },
            injectTo: 'head'
          }
        ]
      }
    }
  }
  // The dev server calls this after a server that is not Vite's bound the port (fastify mode),
  // because Vite's own 'listening' event never fires there.
  reviewPlugin.announceSession = (address) => announceSession?.(address)
  return reviewPlugin
}

/** The vitrify shape: `{ plugin: ReviewPlugin, options: { dir, title } }` in a vitrify config. */
export const ReviewPlugin: VitrifyPlugin<ReviewPluginOptions> = async ({
  command,
  mode,
  options = {}
}) => {
  // Dev only — a build must never carry the review API or the error capture into a shipped bundle.
  // `mode === 'development'` is the same gate the config's own dev block uses (basic-ssl).
  if (command !== 'dev' || (mode && mode !== 'development'))
    return { plugins: [] }
  return { plugins: [reviewVitePlugin(options)] }
}
