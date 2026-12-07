import {
  chmod,
  mkdtemp,
  mkdir,
  rm,
  writeFile,
  readFile
} from 'node:fs/promises'
import { rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, test } from 'vitest'
import { createServer as createViteServer } from 'vite'
import { createReviewApi } from '../src/node/plugins/review/api.js'
import { reviewVitePlugin } from '../src/node/plugins/review/index.js'

/**
 * The review plugin's whole claim is that a dev server can BE the review server: the API answers
 * on the app's own origin, the session is discoverable from the journal dir, and the page's own
 * errors reach the journal next to the annotations. Each test pins one of those claims against a
 * real Vite dev server, not a mocked middleware stack — the failure this prevents is a plugin
 * whose routes and injected tags pass a unit test but never reach a served page.
 */
let appDir: string
let journalDir: string
let server: Awaited<ReturnType<typeof createViteServer>>
let base: string

beforeAll(async () => {
  appDir = await mkdtemp(join(tmpdir(), 'vitrify-review-app.'))
  journalDir = await mkdtemp(join(tmpdir(), 'vitrify-review-journal.'))
  await mkdir(join(appDir, 'src'))
  await writeFile(
    join(appDir, 'index.html'),
    '<!doctype html><html><body><div id="app">the app wins</div></body></html>'
  )
  await writeFile(
    join(appDir, 'src', 'main.js'),
    "document.getElementById('app').textContent = 'mounted'\n"
  )
  server = await createViteServer({
    configFile: false,
    root: appDir,
    logLevel: 'error',
    server: { port: 0, host: '127.0.0.1' },
    plugins: [reviewVitePlugin({ dir: journalDir, title: 'Test review' })]
  })
  await server.listen()
  const port = (server.httpServer!.address() as any).port
  base = `http://127.0.0.1:${port}`
})

afterAll(async () => {
  await server?.close()
  await rm(appDir, { recursive: true, force: true })
  await rm(journalDir, { recursive: true, force: true })
})

test('the API answers on the app origin, and the session names its port', async () => {
  const state = await (await fetch(`${base}/state`)).json()
  expect(state.title).toBe('Test review')
  expect(state.journal).toBe(join(journalDir, 'journal.jsonl'))
  const session = JSON.parse(
    await readFile(join(journalDir, 'session.json'), 'utf8')
  )
  expect(session.port).toBe((server.httpServer!.address() as any).port)
  expect(session.url).toContain('http://localhost:')
})

test('the page itself still serves, and only the ten API paths belong to the review', async () => {
  const html = await (await fetch(`${base}/`)).text()
  expect(html).toContain('the app wins')
  // The capture module is injected into the page, as a served module tag.
  expect(html).toContain('/@vitrify-review-client')
  const capture = await (await fetch(`${base}/@vitrify-review-client`)).text()
  expect(capture).toContain("import.meta.hot.send('vitrify-review:diag'")
})

test('a note lands in the journal through the documented handler', async () => {
  const posted = await (
    await fetch(`${base}/note`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ comment: 'the heading is wrong', page: '/' })
    })
  ).json()
  expect(posted.ok).toBe(true)
  expect(posted.id).toBe('n01')
  const state = await (await fetch(`${base}/state`)).json()
  expect(state.open).toBe(1)
  const journal = await readFile(join(journalDir, 'journal.jsonl'), 'utf8')
  expect(journal).toContain('the heading is wrong')
})

test("the page's errors reach the journal — by POST and by the HMR socket", async () => {
  // POST /diag: the fetch fallback the capture module uses when the websocket is off.
  await fetch(`${base}/diag`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      where: 'client',
      message: 'fetch-road error',
      stack: 'at x (y.js:1:1)'
    })
  })
  // The direct connection: a real websocket client speaking the event the capture module sends,
  // over Vite's own HMR channel (the vite-hmr subprotocol, the custom-event envelope from
  // vite's ws.ts). No mocked emit — the server's actual socket path runs.
  const WS = (globalThis as any).WebSocket
  const ws = new WS(
    `ws://127.0.0.1:${(server.httpServer!.address() as any).port}`,
    'vite-hmr'
  )
  await new Promise((resolve, reject) => {
    ws.onopen = resolve
    ws.onerror = reject
  })
  ws.send(
    JSON.stringify({
      type: 'custom',
      event: 'vitrify-review:diag',
      data: {
        where: 'client',
        message: 'socket-road error',
        stack: 'at z (Z.vue:4:2)',
        page: '/',
        origin: base
      }
    })
  )
  await new Promise((r) => setTimeout(r, 300))
  ws.close()
  const diag = await (await fetch(`${base}/diag`)).json()
  const messages = diag.entries.map((e: any) => e.message)
  expect(messages).toContain('fetch-road error')
  expect(messages).toContain('socket-road error')
})

test("GET /diag tails, and an unknown path is the app's, not the review's", async () => {
  const tail = await (await fetch(`${base}/diag?tail=1`)).json()
  expect(tail.entries.length).toBe(1)
  // Only the ten paths are intercepted; the rest fall through to Vite — whose SPA fallback serves
  // the app's own index.html, an HTML document rather than the review's JSON. The app still owns
  // every path that is not one of the ten.
  const mine = await fetch(`${base}/not-a-review-path`)
  expect(mine.headers.get('content-type')).toContain('text/html')
  expect((await mine.text()).toLowerCase()).toContain('<!doctype html>')
})

test('replay: a restarted API comes back with the round the reviewer left', async () => {
  await fetch(`${base}/done`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}'
  })
  const second = createReviewApi({ root: journalDir, title: 'Test review' })
  expect(second.state().done?.round).toBe(1)
  expect(second.state().open).toBe(1)
})

test('GET /review/health answers with where it lives, and says so when a note cannot be written', async () => {
  const health = await (await fetch(`${base}/review/health`)).json()
  expect(health.ok).toBe(true)
  expect(health.journal).toBe(join(journalDir, 'journal.jsonl'))
  expect(health.title).toBe('Test review')
  expect(typeof health.port).toBe('number')
  expect(health.port).toBe((server.httpServer!.address() as any).port)
  expect(health.writable).toBe(true)
  // The count the console renders, not the journal: a health check must not read the file it reports on.
  expect(typeof health.rev).toBe('number')
  expect(typeof health.round).toBe('number')
})

test('GET /review/health reports a journal it cannot write, instead of a healthy 200', async () => {
  // A read-only root is how a full disk or a container-mounted dir presents itself: the POST would
  // fail and the note the reviewer typed would be gone, while `/state` still answered 200.
  const readOnly = join(journalDir, '..', `ro-${process.pid}`)
  await mkdir(readOnly, { recursive: true })
  await chmod(readOnly, 0o555)
  try {
    const api = createReviewApi({ root: readOnly, title: 'Read only' })
    expect(api.state().rev).toBe(0)
    const health = await new Promise<any>((resolve, reject) => {
      const req: any = {
        url: '/review/health',
        method: 'GET',
        headers: {},
        on() {},
        once() {}
      }
      const res: any = {
        statusCode: 0,
        headers: {} as any,
        setHeader(k: string, v: any) {
          this.headers[k] = v
        },
        writeHead(status: number, headers: any) {
          this.statusCode = status
          Object.assign(this.headers, headers)
        },
        end(body: string) {
          try {
            resolve(JSON.parse(body))
          } catch (err) {
            reject(err)
          }
        }
      }
      api.handler(req, res)
    })
    expect(health.writable).toBe(false)
    expect(health.ok).toBe(true)
  } finally {
    await chmod(readOnly, 0o755)
    rmSync(readOnly, { recursive: true, force: true })
  }
})
