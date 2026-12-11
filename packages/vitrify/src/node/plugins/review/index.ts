import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { resolve, relative, sep } from 'node:path'
import type { Plugin } from 'vite'
import type { VitrifyPlugin } from '../index.js'
import { createReviewApi, REVIEW_API_PATHS } from './api.js'
import { annotatePage } from './annotate.js'
import { launchReviewBrowser, mcpHint, type ReviewBrowser } from './browser.js'
import {
  buildIndex,
  indexStale,
  matchGlob,
  resolveTargets,
  type TargetOverrides
} from './e2e.js'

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
  /**
   * Which spec files a changed file touches. The route table answers it (a page module renders a
   * URL, a spec navigates to that URL); `targets` is the authored override for an app whose router
   * is not a literal table. Defaults are the convention of this repo's own apps.
   */
  e2e?: {
    /** `from` is a path glob, `tests` the spec files it covers. Wins over the derived answer. */
    targets?: TargetOverrides[]
    /** The vue-router table, relative to the app root. Default `src/router/routes.ts`. */
    routes?: string
    /** Which files are specs. Default: any file named `.spec.` anything, at any depth. */
    specs?: string
  }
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

/** One JSON body, bounded — the same shape `api.ts` reads, kept here for the plugin's own route. */
function readJson(req: any, limit = 1_000_000): Promise<any> {
  return new Promise((resolveBody, rejectBody) => {
    let size = 0
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > limit) {
        rejectBody(new Error('body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        resolveBody(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch (err: any) {
        rejectBody(new Error(`invalid json: ${err?.message ?? err}`))
      }
    })
    req.on('error', rejectBody)
  })
}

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
  onSession,
  e2e = {}
}: ReviewPluginOptions = {}): Plugin {
  let api: ReturnType<typeof createReviewApi> & {
    sharedPort: { current: number | null }
  }
  /** Write (or rewrite) the session record once the port is known — set by `configureServer`. */
  let announceSession: ((address?: { port: number } | null) => void) | undefined
  /** The port the real server bound, once known — fastify mode never has it on Vite's server. */
  let boundPort: number | null = null
  const ROUTES = new Set<string>(REVIEW_API_PATHS)
  /**
   * The e2e half: the route table and the specs are read once and re-read only when one of them
   * changes. The index is built lazily — an app with no e2e suite must not pay a glob at startup.
   * `pending` coalesces a save that touches five modules into one answer instead of five.
   */
  const e2eOptions = {
    targets: e2e.targets ?? [],
    routes: e2e.routes ?? 'src/router/routes.ts',
    specs: e2e.specs ?? '**/*.spec.*'
  }
  let e2eIndex: ReturnType<typeof buildIndex> | null = null
  let e2eIndexBuiltAt = 0
  let e2eRoot: string | null = null
  let e2ePending: string[] = []
  let e2eTimer: ReturnType<typeof setTimeout> | undefined
  /** The socket the page's own client listens on; set by `configureServer`. */
  let e2eServer: any = null
  /** The one browser this review lends an agent, once someone asks for it. */
  let reviewBrowser: {
    browser: ReviewBrowser
    close: () => Promise<void>
  } | null = null
  let reviewBrowserStarting: Promise<ReviewBrowser> | null = null

  /**
   * Queue a changed file for the next e2e answer.
   *
   * Two roads lead here on purpose: `hotUpdate` covers modules Vite knows, and the watcher covers a
   * file no module imports (a page nobody has opened yet still has specs). They overlap, so the
   * queue deduplicates — one save is one answer, whichever road reported it first.
   */
  function noteChange(file: string) {
    if (!api || !e2eRoot) return
    const rel = relative(e2eRoot, file).split(sep).join('/')
    if (!rel || rel.startsWith('..')) return
    // The journal, a build, and dependencies are not app changes worth an answer.
    if (
      rel.startsWith('.review/') ||
      rel.startsWith('node_modules/') ||
      rel.startsWith('dist/')
    )
      return
    if (rel === e2eOptions.routes || matchGlob(e2eOptions.specs, rel)) {
      // The index's own inputs changed: drop it, so the next change reads the new table.
      e2eIndex = null
      return
    }
    if (rel.endsWith('.map')) return
    if (e2ePending.includes(rel)) return
    e2ePending.push(rel)
    if (e2eTimer) return
    e2eTimer = setTimeout(() => {
      e2eTimer = undefined
      const changed = e2ePending
      e2ePending = []
      try {
        e2eServer?.reviewAnswerChanged?.(changed)
      } catch (err: any) {
        e2eServer?.config?.logger?.warn?.(
          `review: e2e answer failed (${err?.message ?? err})`,
          { timestamp: true }
        )
      }
    }, 120)
  }
  /** The journal another live server already carries, once that is known — every API path then
   *  answers 409 instead of the dev server refusing to start. See `configureServer`. */
  let foreignLive: { pid?: number; port?: number; url?: string } | null = null
  const reviewPlugin: Plugin & {
    announceSession?: (address?: { port: number } | null) => void
  } = {
    name: 'vitrify-review',
    apply: 'serve',
    configureServer(server) {
      e2eServer = server
      e2eRoot = server.config.root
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
        // The review's own browser, published as a CDP endpoint so an agent-side browser tool
        // attaches to the pages the reviewer is looking at instead of opening a second browser.
        if (pathname === '/review/browser') {
          const answer = (status: number, body: unknown) => {
            res.writeHead(status, {
              'content-type': 'application/json',
              'cache-control': 'no-store'
            })
            res.end(JSON.stringify(body))
          }
          if (req.method === 'GET') {
            return answer(200, {
              ok: true,
              browser: reviewBrowser?.browser ?? null,
              starting: Boolean(reviewBrowserStarting),
              mcp: reviewBrowser ? mcpHint(reviewBrowser.browser.cdp) : null
            })
          }
          if (req.method !== 'POST')
            return answer(405, { ok: false, error: 'GET or POST only' })
          return readJson(req)
            .then(async (body) => {
              if (body?.close === true && reviewBrowser) {
                await reviewBrowser.close()
                reviewBrowser = null
                return answer(200, { ok: true, browser: null })
              }
              reviewBrowserStarting ??= launchReviewBrowser({
                appRoot: server.config.root,
                // The origin the reviewer has open is the app's: one origin, one sign-in.
                origin: `${server.config.server.https ? 'https' : 'http'}://localhost:${boundPort ?? server.config.server.port ?? 0}`,
                profileDir: journalDir,
                args: Array.isArray(body?.args) ? body.args.map(String) : [],
                headless: body?.headless === false ? false : true
              })
                .then((launched) => {
                  reviewBrowser = launched
                  return launched.browser
                })
                .catch((err: any) => {
                  reviewBrowserStarting = null
                  throw err
                })
              try {
                const browser = await reviewBrowserStarting
                answer(200, { ok: true, browser, mcp: mcpHint(browser.cdp) })
              } catch (err: any) {
                answer(501, {
                  ok: false,
                  error: `${err?.message ?? err} — the review lends the app's own Playwright, so this app needs one installed (\`pnpm add -D playwright\`)`
                })
              }
            })
            .catch((err: any) =>
              answer(400, {
                ok: false,
                error: err?.message ?? 'unreadable body'
              })
            )
        }
        // `POST /e2e/targets` is the plugin's question, not the journal's: the route table and the
        // spec text live in this process, so the index answers it and the API only streams.
        if (req.method === 'POST' && pathname === '/e2e/targets') {
          readJson(req)
            .then((body) => {
              const answer = (server as any).reviewAnswerTargets?.(body) ?? {
                ok: false,
                error: 'the e2e index is not ready'
              }
              res.writeHead(answer.ok ? 200 : 400, {
                'content-type': 'application/json',
                'cache-control': 'no-store'
              })
              res.end(JSON.stringify(answer))
            })
            .catch((err: any) => {
              res.writeHead(400, { 'content-type': 'application/json' })
              res.end(
                JSON.stringify({
                  ok: false,
                  error: err?.message ?? 'unreadable body'
                })
              )
            })
          return
        }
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
      /**
       * Compute the targets for a batch of changed files and hand them to the stream.
       *
       * The index is re-read here, not per change: a save costs a map lookup, and a routes or specs
       * edit costs one directory read. Nothing is written to the journal until there is an answer.
       */
      const answerChanged = (changed: string[]) => {
        if (!api || !changed.length) return null
        const root = e2eRoot ?? server.config.root
        try {
          // The index is not rebuilt per change, but it must not answer from a stale route table
          // either: a monorepo usually has the specs outside the dev server's root, so the watcher
          // cannot promise it saw the spec that was just written.
          if (
            e2eIndex &&
            indexStale({
              root,
              routesFile: e2eOptions.routes,
              specsGlob: e2eOptions.specs,
              builtAt: e2eIndexBuiltAt
            })
          ) {
            e2eIndex = null
          }
          if (!e2eIndex) {
            e2eIndex = buildIndex({
              root,
              routesFile: e2eOptions.routes,
              specsGlob: e2eOptions.specs
            })
            e2eIndexBuiltAt = Date.now()
          }
        } catch (err: any) {
          // A route table that cannot be read is a reason to answer with nothing, not to kill a
          // dev server: the reviewer's page and the agent's edits must keep working.
          server.config.logger.warn(
            `review: e2e index unavailable (${err?.message ?? err})`,
            { timestamp: true }
          )
          return null
        }
        const index = e2eIndex
        const targets = resolveTargets({
          changed,
          routes: index.routes,
          specs: index.specs,
          overrides: e2eOptions.targets
        })
        const payload = {
          kind: 'targets',
          ...targets,
          unparsed: index.routes.unparsed,
          missing: index.missing
        }
        api.writeE2e(payload)
        e2eServer?.ws?.send({
          type: 'custom',
          event: 'vitrify-review:e2e',
          data: payload
        })
        return targets
      }
      // The agent's own question, for a change it saw before this server did: "given these files,
      // which specs?" answered now, and appended to the stream so the console sees it too.
      const answerRoute = (body: any) => {
        const changed = Array.isArray(body?.changed)
          ? body.changed.map(String)
          : []
        if (!changed.length)
          return { ok: false, error: 'changed: [paths] is required' }
        const targets = answerChanged(changed)
        if (!targets)
          return { ok: false, error: 'the e2e index is unavailable' }
        return { ok: true, ...targets }
      }
      ;(server as any).reviewAnswerChanged = answerChanged
      ;(server as any).reviewAnswerTargets = answerRoute
      // A file Vite does not track as a module — a page nothing imports yet, a spec that was just
      // added — never reaches `hotUpdate`. The watcher is the second source, and `noteChange`
      // deduplicates the overlap.
      server.watcher.on('change', (file) => noteChange(file))
      server.watcher.on('add', (file) => noteChange(file))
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
          at: new Date().toISOString(),
          // What a consumer needs so it never guesses a path or a port: the same origin answers all
          // of them, and the journal's sibling files are where the rest of the record lives.
          api: {
            state: `${scheme}://localhost:${bound.port}/state`,
            notes: `${scheme}://localhost:${bound.port}/notes?since=0&wait=0`,
            e2e: `${scheme}://localhost:${bound.port}/e2e?since=0&wait=0`,
            targets: `${scheme}://localhost:${bound.port}/e2e/targets`,
            annotate: `${scheme}://localhost:${bound.port}/annotate`,
            browser: `${scheme}://localhost:${bound.port}/review/browser`,
            files: {
              journal: `${journalDir}/journal.jsonl`,
              e2e: `${journalDir}/e2e.jsonl`,
              diag: `${journalDir}/diag.jsonl`
            }
          }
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
    // A changed file that a spec covers is the question this loop could not answer before: the
    // route table says which URL the module renders, the specs say which URLs they exercise, and the
    // answer goes to the e2e stream where the console and the agent both read it. `hotUpdate` is
    // Vite 6+'s name for the legacy `handleHotUpdate`; vitrify runs Vite 8, and the legacy name is on
    // its future-deprecation list.
    async hotUpdate({ file }: any) {
      noteChange(file)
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
    // (the template comes from a build). Vite injects the returned `tags` descriptor itself, so
    // this hook never rewrites the document.
    transformIndexHtml(html: string) {
      // Vite places a `tags` descriptor itself, and it handles every shape: before `</head>`,
      // else before `<body>`, else after the doctype or at the start of the document
      // (`injectToHead` in Vite's html plugin). Writing the tag into `html` as well injected it
      // twice on a document that has a head — two copies of the capture module on one page — and
      // hand-rolling the fallbacks duplicated logic Vite already has, with the artefact of a
      // head-less fragment getting the script at the end of the body instead of at the start.
      if (html.includes('@vitrify-review-client')) return html
      return {
        html,
        tags: [
          {
            tag: 'script',
            attrs: { type: 'module', src: '/@vitrify-review-client' },
            injectTo: 'head' as const
          }
        ]
      }
    }
  }
  // The dev server calls this after a server that is not Vite's bound the port (fastify mode),
  // because Vite's own 'listening' event never fires there.
  reviewPlugin.announceSession = (address) => announceSession?.(address)
  // A dev server that is killed takes its browser with it: a Chromium left behind holds the profile
  // dir and a port, and the next review fails to start for a reason nobody can see.
  const closeBrowser = () => {
    void reviewBrowser?.close().catch(() => undefined)
    reviewBrowser = null
  }
  process.once('exit', closeBrowser)
  return reviewPlugin
}

export { ReviewReporter } from './reporter.js'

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
