import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { resolve } from 'node:path'
import type { Plugin } from 'vite'
import type { VitrifyPlugin } from '../index.js'
import { createReviewApi, REVIEW_API_PATHS } from './api.js'
import { annotatePage } from './annotate.js'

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
  initialPort: () => number | null,
  annotate?: Parameters<typeof createReviewApi>[0]['annotate']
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
  const api = createReviewApi({
    root: dir,
    title,
    port: () => port.current,
    annotate
  })
  // The caller's own plan for the port is honoured only until someone announces the real one.
  if (initialPort() !== null) port.current = initialPort()
  const entry: SharedEntry = { api, port }
  apisByDir.set(key, entry)
  return Object.assign(api, { sharedPort: port })
}

/**
 * Who answers on the port a session record names — and whose pid says they are.
 *
 * Not `process.kill(pid, 0)`: that asks whether the *process* exists, which a stopped process
 * (SIGSTOP), a zombie, or a recycled pid all answer yes to while nothing listens on the port. A
 * review whose record said "live" and whose port was free killed the whole dev server (the throw
 * sat inside `configureServer`), and the only way out was `kill -9` on a process holding nothing.
 *
 * The pid the health route reports is what makes a restart work: a record left by the server that
 * just exited names this same port, and only "the process that answers is the one the record names"
 * is evidence of a second writer. Without it, every restart after a `kill` read as a foreign review.
 */
async function probeHealth(
  url: string,
  timeoutMs = 400
): Promise<{ reachable: boolean; pid?: number }> {
  return new Promise((resolveProbe) => {
    let settled = false
    const finish = (answer: { reachable: boolean; pid?: number }) => {
      if (settled) return
      settled = true
      resolveProbe(answer)
    }
    try {
      const target = new URL('/review/health', url)
      const request = (
        target.protocol === 'https:' ? httpsRequest : httpRequest
      )(
        target,
        {
          method: 'GET',
          timeout: timeoutMs,
          // A dev server with a self-signed certificate is the normal case, not a finding.
          rejectUnauthorized: false,
          headers: { accept: 'application/json' }
        } as any,
        (res: any) => {
          let body = ''
          res.setEncoding('utf8')
          res.on('data', (chunk: string) => {
            body += chunk
          })
          res.on('end', () => {
            try {
              const parsed = JSON.parse(body)
              finish({ reachable: true, pid: Number(parsed.pid) || undefined })
            } catch {
              finish({ reachable: true })
            }
          })
        }
      )
      request.on('timeout', () => {
        request.destroy()
        finish({ reachable: false })
      })
      request.on('error', () => finish({ reachable: false }))
      request.end()
    } catch {
      finish({ reachable: false }) // an unparsable url is a stale record too
    }
  })
}

/** What a session record says about a journal another process claims. */
interface ForeignSession {
  pid?: number
  port?: number
  url?: string
}

export type SessionVerdict = 'free' | 'stale' | 'live-elsewhere'

/**
 * Whether a journal's recorded session still owns it — the one decision this plugin must get right,
 * kept pure so it can be asserted without spawning a second process (the case that hurt was two
 * processes: a `kill`ed fastify server whose record named a dead pid and a port the new one bound).
 *
 * - `free`: this process wrote it (or nothing did).
 * - `live-elsewhere`: the record's pid is the one answering a health probe — a second writer.
 * - `stale`: neither, so the file is yesterday's record and may be replaced.
 */
export function sessionVerdict(
  record: { pid?: number } | null,
  probe: { reachable: boolean; pid?: number },
  selfPid = process.pid
): SessionVerdict {
  if (!record?.pid || record.pid === selfPid) return 'free'
  if (probe.reachable && probe.pid === record.pid) return 'live-elsewhere'
  return 'stale'
}

/**
 * The raw Vite plugin, for plain-Vite apps and for vitrify itself (`ReviewPlugin` wraps it).
 * Answers only the API paths — the app, its modules and the HMR websocket all fall through.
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
  /** The journal another live server already carries, once that is known — every API path then
   *  answers 409 instead of the dev server refusing to start. See `configureServer`. */
  let foreignLive: { pid?: number; port?: number; url?: string } | null = null
  const reviewPlugin: Plugin & {
    announceSession?: (address?: { port: number } | null) => void
  } = {
    name: 'vitrify-review',
    apply: 'serve',
    configureServer(server) {
      const journalDir = resolve(server.config.root, dir)
      mkdirSync(journalDir, { recursive: true })
      const sessionFile = resolve(journalDir, 'session.json')
      let foreign: ForeignSession | null = null
      if (existsSync(sessionFile)) {
        let old: any = null
        try {
          old = JSON.parse(readFileSync(sessionFile, 'utf8'))
        } catch {
          old = null // an unreadable session file is yesterday's crash, not a live review
        }
        if (old?.pid && old.pid !== process.pid) foreign = old
      }
      // One API per journal, shared by every server that carries this plugin. Two dev servers over
      // one app (the outer one plus the SSR plugin's) mount the review API in both, and with an
      // instance each they diverge: the notes arrive at one and `/state` answers from the other.
      // `apply` keeps the state in memory, so a shared instance is what makes them one journal.
      api = sharedApi(
        journalDir,
        title,
        () => boundPort,
        (body) =>
          annotatePage(body, {
            // The dev server's own origin, which is the app's: `/annotate` and the note's `page`
            // must name the same URL the reviewer has open.
            origin: `${server.config.server.https ? 'https' : 'http'}://localhost:${boundPort ?? server.config.server.port ?? 0}`,
            appRoot: server.config.root,
            journalDir
          })
      )
      server.middlewares.use((req: any, res: any, next: any) => {
        const pathname = new URL(req.url, 'http://localhost').pathname
        if (!ROUTES.has(pathname)) return next()
        // A journal another live server is writing: refuse the API and leave the app alone. The
        // alternative was a throw inside `configureServer`, which took the whole dev server down.
        if (foreignLive) {
          res.writeHead(409, {
            'content-type': 'application/json',
            'cache-control': 'no-store'
          })
          res.end(
            JSON.stringify({
              ok: false,
              error: `review: journal ${journalDir} is live elsewhere (pid ${foreignLive.pid}, port ${foreignLive.port}) — the app runs, this server's review API does not`
            })
          )
          return
        }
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
        const write = () => {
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
        // A record naming another process is settled by its *port*, not by its pid: a stopped or
        // zombie process holds a pid and no socket, and that record is yesterday's review. The
        // decision is made here (once, when the port is known) so the middleware stays synchronous.
        if (!foreign) return write()
        const claimed = foreign
        void probeHealth(
          claimed.url ?? `http://localhost:${claimed.port}`
        ).then((answer) => {
          // The record names a process *and* a port. A restart leaves the old record naming the
          // port this server has just bound, so "something answers" alone would read as a second
          // writer; the answering pid has to be the one the record names.
          if (sessionVerdict(claimed, answer) === 'live-elsewhere') {
            foreignLive = claimed
            server.config.logger.warn(
              `review: journal ${journalDir} is live elsewhere (pid ${claimed.pid}, port ${claimed.port}) — the app runs, the review API answers 409`,
              { timestamp: true }
            )
            return
          }
          rmSync(sessionFile, { force: true })
          foreign = null
          write()
        })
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
