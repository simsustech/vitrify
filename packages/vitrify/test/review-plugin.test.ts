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
import { createServer as createHttpServer } from 'node:http'
import { createServer as createViteServer } from 'vite'
import { createReviewApi } from '../src/node/plugins/review/api.js'
import {
  reviewVitePlugin,
  sessionVerdict
} from '../src/node/plugins/review/index.js'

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
  // The two shapes the capture tag has to land in: a document with a head, and a fragment with
  // neither head nor body — Vite's own `injectTo: 'head'` has a fallback for the second.
  await writeFile(
    join(appDir, 'with-head.html'),
    '<!doctype html><html><head><title>head</title></head><body><p>x</p></body></html>'
  )
  await writeFile(
    join(appDir, 'fragment.html'),
    '<!doctype html><div id="fragment">no head, no body</div>'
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

/**
 * A session record names a process, and a process is not a listener. The record this machine left
 * behind named pid 2993500: alive (SIGSTOP-able, `kill -0` answers 0), holding no socket, port free
 * — and the plugin threw from `configureServer`, so `vitrify dev` exited 1 and the only way out was
 * `kill -9`. These two tests are the two halves of that: a dead record starts, a live one refuses
 * the API and leaves the app running.
 */
const freshJournal = (name: string) =>
  mkdtemp(join(tmpdir(), `vitrify-review-${name}-`))

test('a record whose port is dead starts the server and is replaced, not thrown over', async () => {
  const dir = await freshJournal('stale')
  // Port 1 is never bound; the pid is not this process and not necessarily alive either — which is
  // the point: neither fact decides, the port does.
  await writeFile(
    join(dir, 'session.json'),
    JSON.stringify({ pid: 2993500, port: 1, url: 'http://localhost:1' })
  )
  const app = await createViteServer({
    configFile: false,
    root: appDir,
    logLevel: 'error',
    server: { port: 0, host: '127.0.0.1' },
    plugins: [reviewVitePlugin({ dir, title: 'Stale' })]
  })
  try {
    await app.listen()
    const port = (app.httpServer!.address() as any).port
    const state = await (await fetch(`http://127.0.0.1:${port}/state`)).json()
    expect(state.title).toBe('Stale')
    // The record is settled by a port probe (400 ms at most), which is asynchronous by nature.
    await new Promise((r) => setTimeout(r, 600))
    const session = JSON.parse(
      await readFile(join(dir, 'session.json'), 'utf8')
    )
    expect(session.pid).toBe(process.pid)
    expect(session.port).toBe(port)
  } finally {
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a journal another live server carries answers 409, and the app still serves', async () => {
  const dir = await freshJournal('foreign')
  // A stand-in for the other dev server: it answers `/review/health`, so it is a listener, not a pid.
  const other = createHttpServer((req, res) => {
    if (req.url === '/review/health') {
      res.writeHead(200, { 'content-type': 'application/json' })
      // pid 1 is alive on every host and is not this process: a real foreign writer.
      res.end('{"ok":true,"pid":1}')
      return
    }
    res.writeHead(404).end()
  })
  await new Promise<void>((r) => other.listen(0, '127.0.0.1', () => r()))
  const otherPort = (other.address() as any).port
  await writeFile(
    join(dir, 'session.json'),
    JSON.stringify({
      pid: 1,
      port: otherPort,
      url: `http://localhost:${otherPort}`
    })
  )
  const app = await createViteServer({
    configFile: false,
    root: appDir,
    logLevel: 'error',
    server: { port: 0, host: '127.0.0.1' },
    plugins: [reviewVitePlugin({ dir, title: 'Second' })]
  })
  try {
    await app.listen()
    const port = (app.httpServer!.address() as any).port
    // The app is untouched — that is the half a throw used to destroy.
    const html = await (await fetch(`http://127.0.0.1:${port}/`)).text()
    expect(html).toContain('the app wins')
    // Give the probe (400 ms at most) time to settle before asserting the refusal.
    await new Promise((r) => setTimeout(r, 600))
    const refused = await fetch(`http://127.0.0.1:${port}/state`)
    expect(refused.status).toBe(409)
    const body = await refused.json()
    expect(body.ok).toBe(false)
    expect(body.error).toContain('live elsewhere')
    // And the other server's record is intact: this mount did not overwrite a live review.
    const session = JSON.parse(
      await readFile(join(dir, 'session.json'), 'utf8')
    )
    expect(session.port).toBe(otherPort)
  } finally {
    await app.close()
    await new Promise<void>((r) => other.close(() => r()))
    rmSync(dir, { recursive: true, force: true })
  }
})

/**
 * A journal is evidence: nothing is rewritten out of it. A stray reply (an agent's "test") or a
 * note typed on the wrong page is withdrawn by a tombstone the state machine honours — the only
 * repair that does not edit history.
 */
test('POST /retract withdraws a reply and a note, and replay keeps the withdrawal', async () => {
  const dir = await freshJournal('retract')
  const api = createReviewApi({ root: dir, title: 'Retract' })
  // The handler is the mount: answering over a real http server is the same path the plugin's
  // middleware takes, so a test here cannot pass on a stub.
  const mount = createHttpServer((req, res) => api.handler(req, res))
  await new Promise<void>((r) => mount.listen(0, '127.0.0.1', () => r()))
  const base = `http://127.0.0.1:${(mount.address() as any).port}`
  const post = async (path: string, body: unknown) =>
    (
      await fetch(`${base}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body)
      })
    ).json()
  try {
    const note = await post('/note', {
      comment: 'The board has no pet in a kennel',
      page: '/employee/kennellayout'
    })
    const reply = await post('/reply', {
      noteId: note.id,
      status: 'addressed',
      message: 'test'
    })
    // Withdraw the stray reply: the note goes back to what it was, unaddressed, with no reply.
    await post('/retract', { rev: reply.rev, reason: 'stray reply' })
    let state = api.state()
    expect(state.retracted).toContain(reply.rev)
    expect(state.notes[0].replies).toEqual([])
    // Withdraw the note itself: still in the journal, out of the round's open count.
    const retractNote = await post('/retract', {
      noteId: note.id,
      reason: 'wrong page'
    })
    state = api.state()
    expect(state.retracted).toContain(retractNote.retracted)
    expect(state.notes[0].status).toBe('withdrawn')
    expect(state.open).toBe(0)
    // Replay (a restart) must land on the same round: the tombstones are journal events too.
    const replayed = createReviewApi({ root: dir, title: 'Retract' })
    expect(replayed.state().notes[0].status).toBe('withdrawn')
    expect(replayed.state().open).toBe(0)
  } finally {
    await new Promise<void>((r) => mount.close(() => r()))
    rmSync(dir, { recursive: true, force: true })
  }
})

/**
 * The console's contract, pinned with the body it really sends. `anchor` is built in the browser
 * (`bex/src/content/anchor.ts`) and read back by the journal and the console; a field renamed here
 * is a note the reviewer can no longer see highlighted on their page.
 */
test('a console-shaped note body lands and comes back with the same anchor', async () => {
  const dir = await freshJournal('console')
  const api = createReviewApi({ root: dir, title: 'Console' })
  const mount = createHttpServer((req, res) => api.handler(req, res))
  await new Promise<void>((r) => mount.listen(0, '127.0.0.1', () => r()))
  const base = `http://127.0.0.1:${(mount.address() as any).port}`
  // Copied from a real round-5 journal entry (note n21, petboarding), field for field.
  const anchor = {
    path: 'body > div:nth-of-type(1) > div > div:nth-of-type(3) > main > section:nth-of-type(2) > div > div:nth-of-type(2) > div:nth-of-type(1)',
    box: { x: 260, y: 404, w: 167, h: 66 },
    text: 'div · 1name3 las…',
    viewportBox: { x: 260, y: 404, w: 167, h: 66 },
    parentBox: { x: 260, y: 377, w: 888, h: 121 },
    page: '/employee/kennellayout/2026-12-05',
    origin: 'https://localhost:3100',
    viewport: { width: 1440, height: 757 },
    dpr: 1
  }
  try {
    const posted = await (
      await fetch(`${base}/note`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          comment: 'An occupied kennel chip spills out of its cell',
          page: anchor.page,
          origin: anchor.origin,
          anchor,
          viewport: anchor.viewport,
          shot: null
        })
      })
    ).json()
    expect(posted.ok).toBe(true)
    const state = api.state()
    expect(state.notes[0].anchor).toEqual(anchor)
    expect(state.notes[0].origin).toBe(anchor.origin)
    expect(state.notes[0].page).toBe(anchor.page)
  } finally {
    await new Promise<void>((r) => mount.close(() => r()))
    rmSync(dir, { recursive: true, force: true })
  }
})

/**
 * The agent's half of the loop used to poll: a CLI loop that asked `/state` on a timer, and a round
 * that stood still until the next ask. `GET /notes?since=&wait=` is that ask, held open until a
 * note lands — the reviewer annotates and the waiting request answers, with no polling between.
 */
test('GET /notes holds the request until a note lands, then answers with it', async () => {
  const dir = await freshJournal('notes')
  const api = createReviewApi({ root: dir, title: 'Notes' })
  const mount = createHttpServer((req, res) => api.handler(req, res))
  await new Promise<void>((r) => mount.listen(0, '127.0.0.1', () => r()))
  const base = `http://127.0.0.1:${(mount.address() as any).port}`
  try {
    const waiting = fetch(`${base}/notes?since=0&wait=5000`).then((r) =>
      r.json()
    )
    // Arrive after the long-poll is parked: the case the polling loop could not express.
    await new Promise((r) => setTimeout(r, 150))
    await fetch(`${base}/note`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ comment: 'a note arrives', page: '/x' })
    })
    const answered = await waiting
    expect(answered.timedOut).toBe(false)
    expect(answered.notes).toHaveLength(1)
    expect(answered.notes[0].comment).toBe('a note arrives')

    // Nothing new to say is said on time, not by hanging: an agent's loop must be able to tell
    // "the reviewer was quiet" from "the request died".
    const quiet = await (
      await fetch(`${base}/notes?since=${answered.rev}&wait=300`)
    ).json()
    expect(quiet.timedOut).toBe(true)
    expect(quiet.notes).toEqual([])
  } finally {
    await new Promise<void>((r) => mount.close(() => r()))
    rmSync(dir, { recursive: true, force: true })
  }
})

/**
 * The restart that used to read as a foreign review: the record names the process that just exited
 * and the port this dev server has now bound. Probing "does something answer" would say yes —
 * because it is us. The pid in `/review/health` is what settles it, and the decision is pure so it
 * can be asserted for the two-process case without spawning one.
 */
test('a record settles to stale, unless the pid that answers is the pid it names', () => {
  // This process wrote it: nothing to decide.
  expect(
    sessionVerdict({ pid: process.pid }, { reachable: true, pid: process.pid })
  ).toBe('free')
  // A record from a killed server, on a port something now answers (us, after the restart).
  expect(
    sessionVerdict({ pid: 2993500 }, { reachable: true, pid: process.pid })
  ).toBe('stale')
  // Nobody listening: yesterday's record.
  expect(sessionVerdict({ pid: 2993500 }, { reachable: false })).toBe('stale')
  // The pid the record names is the one answering: a second writer, and the API must refuse.
  expect(sessionVerdict({ pid: 1 }, { reachable: true, pid: 1 })).toBe(
    'live-elsewhere'
  )
  // A health answer with no pid (an older build) cannot prove a second writer, so it is not one.
  expect(sessionVerdict({ pid: 1 }, { reachable: true })).toBe('stale')
})

/**
 * A held request must say *what* woke it. A verdict or an answer arrives with no note attached, and
 * a response carrying only `notes: []` is indistinguishable from the reviewer being quiet — which is
 * how an approval could sit unnoticed until the agent asked again.
 */
test('GET /notes reports the kind of event that woke it, not just notes', async () => {
  const dir = await freshJournal('kinds')
  const api = createReviewApi({ root: dir, title: 'Kinds' })
  const mount = createHttpServer((req, res) => api.handler(req, res))
  await new Promise<void>((r) => mount.listen(0, '127.0.0.1', () => r()))
  const base = `http://127.0.0.1:${(mount.address() as any).port}`
  const post = (path: string, body: unknown) =>
    fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    }).then((r) => r.json())
  try {
    // A verdict, with no note: the case `notes` alone could not express.
    const waiting = fetch(`${base}/notes?since=0&wait=5000`).then((r) =>
      r.json()
    )
    await new Promise((r) => setTimeout(r, 150))
    const decided = await post('/decision', {
      value: 'approve',
      page: '/employee/agenda',
      message: 'good'
    })
    const answered = await waiting
    expect(answered.timedOut).toBe(false)
    expect(answered.kinds).toEqual(['decision'])
    expect(answered.notes).toEqual([])
    expect(decided.ok).toBe(true)

    // An answer to the agent's own question is another kind, and it still carries no note.
    const asked = await post('/question', {
      question: 'Keep the fixture?',
      options: [{ label: 'Keep' }, { label: 'Drop' }],
      page: '/x'
    })
    // Register the wait *after* the question, so the only event it can be woken by is the answer.
    const askedRev = (await (await fetch(`${base}/state`)).json()).rev
    const waiting2 = fetch(`${base}/notes?since=${askedRev}&wait=5000`).then(
      (r) => r.json()
    )
    await new Promise((r) => setTimeout(r, 150))
    await post('/answer', {
      questionId: asked.id,
      choice: ['Keep'],
      comment: ''
    })
    const answeredAgain = await waiting2
    expect(answeredAgain.kinds).toEqual(['answer'])

    // Silence is still silence: `timedOut` and no kinds.
    const quiet = await (
      await fetch(`${base}/notes?since=${answeredAgain.rev}&wait=300`)
    ).json()
    expect(quiet.timedOut).toBe(true)
    expect(quiet.kinds).toEqual([])
  } finally {
    await new Promise<void>((r) => mount.close(() => r()))
    rmSync(dir, { recursive: true, force: true })
  }
})

/**
 * A question blocks the page's verdict until it is answered — so a question asked in error (or one
 * the page moved past) could only be removed by an answer nobody wanted. The tombstone is the same
 * one notes use: the journal keeps it, `state()` reports it withdrawn, and `waiting` stops being true.
 */
test('POST /retract withdraws a question, and the page stops waiting on it', async () => {
  const dir = await freshJournal('retract-question')
  const api = createReviewApi({ root: dir, title: 'Questions' })
  const mount = createHttpServer((req, res) => api.handler(req, res))
  await new Promise<void>((r) => mount.listen(0, '127.0.0.1', () => r()))
  const base = `http://127.0.0.1:${(mount.address() as any).port}`
  const post = (path: string, body: unknown) =>
    fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    }).then((r) => r.json())
  try {
    const asked = await post('/question', {
      question: 'Where should the time live?',
      options: [{ label: 'Inline' }, { label: 'Hover' }],
      page: '/x'
    })
    expect(api.state().waiting).toBe(true)
    const retractedQuestion = await post('/retract', {
      questionId: asked.id,
      reason: 'the page moved past this question'
    })
    expect(retractedQuestion.ok).toBe(true)
    const state = api.state()
    expect(state.waiting).toBe(false)
    expect(state.questions[0].status).toBe('withdrawn')
    expect(state.retracted).toContain(asked.rev)
    // A restart replays the tombstone, so the block does not come back.
    expect(
      createReviewApi({ root: dir, title: 'Questions' }).state().waiting
    ).toBe(false)
  } finally {
    await new Promise<void>((r) => mount.close(() => r()))
    rmSync(dir, { recursive: true, force: true })
  }
})

/**
 * A round takes one verdict. Measured: after round 7 was approved, a later `POST /decision` was
 * accepted again at a new rev, and the round read as approved twice — the rail then cannot say
 * whether the page was approved once or reopened. A retry of the *same* verdict is not a second
 * press, so it must answer `ok` without appending an event.
 */
test('POST /decision refuses a second verdict with 409, and an identical retry is idempotent', async () => {
  const dir = await freshJournal('one-verdict')
  const api = createReviewApi({ root: dir, title: 'One verdict' })
  const mount = createHttpServer((req, res) => api.handler(req, res))
  await new Promise<void>((r) => mount.listen(0, '127.0.0.1', () => r()))
  const base = `http://127.0.0.1:${(mount.address() as any).port}`
  const post = async (path: string, body: unknown) => {
    const response = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    })
    return { status: response.status, body: await response.json() }
  }
  const journalLines = async () =>
    (await readFile(join(dir, 'journal.jsonl'), 'utf8'))
      .split('\n')
      .filter(Boolean).length
  try {
    const done = await post('/done', { page: '/employee/agenda/2026-09-12' })
    expect(done.body.ok).toBe(true)
    const first = await post('/decision', {
      value: 'approve',
      page: '/employee/agenda/2026-09-12',
      message: 'ship it'
    })
    expect(first.status).toBe(200)
    expect(first.body.ok).toBe(true)
    expect(api.state().decision?.value).toBe('approve')
    const verdictRev = first.body.rev
    const linesAfterVerdict = await journalLines()

    // The identical retry: accepted, no new event, so the rail does not read two approvals.
    const retry = await post('/decision', {
      value: 'approve',
      page: '/employee/agenda/2026-09-12',
      message: 'ship it'
    })
    expect(retry.status).toBe(200)
    expect(retry.body.ok).toBe(true)
    expect(await journalLines()).toBe(linesAfterVerdict)
    expect(api.state().rev).toBe(verdictRev)

    // A different verdict in a round that already has one: refused, and named.
    const second = await post('/decision', { value: 'revise', message: 'more' })
    expect(second.status).toBe(409)
    expect(second.body.ok).toBe(false)
    expect(second.body.error).toContain('round 1')
    expect(second.body.error).toContain('approve')
    expect(second.body.error).toContain(`rev ${verdictRev}`)
    expect(second.body.error).toContain('POST /round')
    // Nothing was appended: a refused verdict is not a fact about the round.
    expect(await journalLines()).toBe(linesAfterVerdict)
    expect(api.state().decision?.value).toBe('approve')

    // A new round is how the loop says "the page was reviewed": then a verdict is accepted again.
    await post('/round', {})
    const next = await post('/decision', {
      value: 'revise',
      message: 'next page'
    })
    expect(next.status).toBe(200)
    expect(api.state().decision?.value).toBe('revise')
  } finally {
    await new Promise<void>((r) => mount.close(() => r()))
    rmSync(dir, { recursive: true, force: true })
  }
})

/**
 * `POST /decision {"decision":"approve"}` is what a caller reading the skill's own prose sends, and
 * it used to be dropped with "decision needs value 'approve' or 'revise'" — a verdict lost to a key
 * name. `value` stays the documented key; `decision` is an alias; neither is a 400 that names both.
 */
test('POST /decision accepts `decision` as an alias of `value`, and names both when neither is sent', async () => {
  const dir = await freshJournal('decision-alias')
  const api = createReviewApi({ root: dir, title: 'Alias' })
  const mount = createHttpServer((req, res) => api.handler(req, res))
  await new Promise<void>((r) => mount.listen(0, '127.0.0.1', () => r()))
  const base = `http://127.0.0.1:${(mount.address() as any).port}`
  const post = async (body: unknown) => {
    const response = await fetch(`${base}/decision`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    })
    return { status: response.status, body: await response.json() }
  }
  try {
    const missing = await post({})
    expect(missing.status).toBe(400)
    expect(missing.body.error).toContain("'value'")
    expect(missing.body.error).toContain("'decision'")

    const alias = await post({ decision: 'approve', page: '/x' })
    expect(alias.status).toBe(200)
    expect(alias.body.ok).toBe(true)
    expect(api.state().decision?.value).toBe('approve')
  } finally {
    await new Promise<void>((r) => mount.close(() => r()))
    rmSync(dir, { recursive: true, force: true })
  }
})

/**
 * `done` and `decision` are two free strings the client chooses, so the rail could not say which
 * page was approved: `POST /done {"page":"/employee/agenda/2026-09-12"}` followed by a verdict with
 * no page recorded `page: "/"`. The round's `done` names the page; the verdict inherits it, and a
 * verdict that contradicts it is refused rather than silently believed.
 */
test('a verdict page defaults to the round done page, and a mismatch is 400 naming both', async () => {
  const dir = await freshJournal('verdict-page')
  const api = createReviewApi({ root: dir, title: 'Verdict page' })
  const mount = createHttpServer((req, res) => api.handler(req, res))
  await new Promise<void>((r) => mount.listen(0, '127.0.0.1', () => r()))
  const base = `http://127.0.0.1:${(mount.address() as any).port}`
  const post = async (path: string, body: unknown) => {
    const response = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    })
    return { status: response.status, body: await response.json() }
  }
  const page = '/employee/agenda/2026-09-12'
  try {
    await post('/done', { page })
    // No page in the body: the round's own done page is the answer.
    const inherited = await post('/decision', { value: 'approve' })
    expect(inherited.status).toBe(200)
    expect(api.state().decision?.page).toBe(page)
    expect(api.state().done?.page).toBe(page)
    // And replay keeps both: a restart must not move the verdict to '/'.
    const replayed = createReviewApi({ root: dir, title: 'Verdict page' })
    expect(replayed.state().decision?.page).toBe(page)
    expect(replayed.state().done?.page).toBe(page)
  } finally {
    await new Promise<void>((r) => mount.close(() => r()))
    rmSync(dir, { recursive: true, force: true })
  }

  // A body page that contradicts the round's done page: refused, both named.
  const mismatchDir = await freshJournal('verdict-page-mismatch')
  const mismatchApi = createReviewApi({ root: mismatchDir, title: 'Mismatch' })
  const mismatchMount = createHttpServer((req, res) =>
    mismatchApi.handler(req, res)
  )
  await new Promise<void>((r) =>
    mismatchMount.listen(0, '127.0.0.1', () => r())
  )
  const mismatchBase = `http://127.0.0.1:${(mismatchMount.address() as any).port}`
  try {
    const post = async (path: string, body: unknown) => {
      const response = await fetch(`${mismatchBase}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body)
      })
      return { status: response.status, body: await response.json() }
    }
    await post('/done', { page: '/a' })
    const contradicted = await post('/decision', {
      value: 'approve',
      page: '/b'
    })
    expect(contradicted.status).toBe(400)
    expect(contradicted.body.ok).toBe(false)
    expect(contradicted.body.error).toContain('/a')
    expect(contradicted.body.error).toContain('/b')
    expect(mismatchApi.state().decision).toBeNull()
  } finally {
    await new Promise<void>((r) => mismatchMount.close(() => r()))
    rmSync(mismatchDir, { recursive: true, force: true })
  }
})

/**
 * A review surface must not reach a shipped bundle. Two gates, because the interesting one is the
 * one a reviewer would skip: the factory refuses anything but a dev command, and the raw plugin is
 * `apply: 'serve'` so Vite never applies it in a build even if a config mounts it.
 */
test('the plugin is absent from a production build, by the factory and by the hook', async () => {
  const { ReviewPlugin, reviewVitePlugin } =
    await import('../src/node/plugins/review/index.js')
  const built = await ReviewPlugin({
    command: 'build',
    mode: 'production',
    options: {}
  } as any)
  expect(built.plugins).toEqual([])
  const served = await ReviewPlugin({
    command: 'dev',
    mode: 'development',
    options: {}
  } as any)
  expect(served.plugins?.length).toBe(1)
  expect(reviewVitePlugin().apply).toBe('serve')
})

test('the capture script lands exactly once, whatever the document looks like', async () => {
  // Through a real dev server, because the placement is Vite's: a `tags` descriptor is injected
  // before `</head>`, else before `<body>`, else after the doctype. Writing the tag into `html`
  // as well is what produced two copies of the capture module on one page.
  const count = (html: string) =>
    html.split('<script type="module" src="/@vitrify-review-client">').length -
    1
  const documents: [string, string][] = [
    ['/', 'the app wins'],
    ['/with-head.html', '<p>x</p>'],
    ['/fragment.html', 'no head, no body']
  ]
  for (const [path, marker] of documents) {
    const html = await (await fetch(`${base}${path}`)).text()
    expect(count(html), `${path} must carry the capture script once`).toBe(1)
    expect(html, `${path} keeps its own markup`).toContain(marker)
  }
})

test('the hook returns the html untouched and lets Vite place the tag', async () => {
  const { reviewVitePlugin } =
    await import('../src/node/plugins/review/index.js')
  const plugin: any = reviewVitePlugin()
  const transform = plugin.transformIndexHtml
  const call = typeof transform === 'function' ? transform : transform.handler
  const out = call('<!doctype html><div>fragment</div>')
  expect(out.html, 'the hook must not rewrite the document').toBe(
    '<!doctype html><div>fragment</div>'
  )
  expect(out.tags, 'one descriptor, injected into the head by Vite').toEqual([
    {
      tag: 'script',
      attrs: { type: 'module', src: '/@vitrify-review-client' },
      injectTo: 'head'
    }
  ])
  // A document that already carries the tag is left alone: a second copy would double every
  // report the page makes.
  expect(
    call(
      '<html><head><script src="/@vitrify-review-client"></script></head></html>'
    )
  ).toBe(
    '<html><head><script src="/@vitrify-review-client"></script></head></html>'
  )
})
