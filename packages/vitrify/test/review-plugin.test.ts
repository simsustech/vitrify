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
