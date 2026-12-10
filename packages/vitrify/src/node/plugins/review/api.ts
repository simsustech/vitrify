import {
  accessSync,
  appendFileSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync
} from 'node:fs'
import { join } from 'node:path'

/**
 * The review API: a message bus and a journal, carried by whatever server serves the app under
 * review. It is a wire protocol — the browser extension that annotates the page speaks these ten
 * paths, and the agent's tooling speaks them back.
 *
 * The API is deliberately small and self-contained (node:fs, node:path, nothing else) so a dev
 * server can mount it without taking a dependency tree with it: one process, one journal, one
 * origin. It never serves the app, never proxies it, never terminates TLS — the application is the
 * process that carries it.
 *
 * The paths and payloads are a contract shared with the reviewing console and the agent's
 * tooling, which live outside this repo; they pin their side against this implementation, so a
 * change here that is not mirrored there breaks a review session rather than a build.
 */

/** A note is open until the agent addresses it; `done` is the reviewer saying the round is finished.
 *  `withdrawn` is a note the reviewer (or the agent, by way of a correction) named as no longer
 *  standing: the journal keeps it, the round does not count it as work left. */
const NOTE_STATES = ['open', 'handling', 'addressed', 'withdrawn']
export interface ReviewNote {
  id: string
  /** The journal event this note was created by — what `POST /retract` names. */
  rev?: number
  round: number
  status: string
  comment: string
  page: string
  origin: string | null
  anchor: unknown
  viewport: unknown
  shot: string | null
  at: string
  replies?: { message: string; at: string; rev?: number }[]
}

export interface ReviewQuestion {
  id: string
  /** The journal event this question was created by — what `POST /retract` names. */
  rev?: number
  round: number
  status: string
  question: string
  options: string[]
  header: string | null
  multi: boolean
  allowOther: boolean
  page: string | null
  at: string
  answer?: { choice: string[]; comment: string; at: string }
}

export interface ReviewState {
  rev: number
  round: number
  title: string
  journal: string
  notes: ReviewNote[]
  questions: ReviewQuestion[]
  /** `page` is the page the reviewer said this round closes; a verdict inherits it. */
  done: {
    round: number
    at: string
    note: string | null
    page?: string | null
  } | null
  decision: {
    value: string
    page: string
    message: string
    round: number
    at: string
    /** The journal event the verdict was written by — what a 409 for a second verdict names. */
    rev?: number
  } | null
  waiting: boolean
  open: number
  handling: number
  /** Event revs withdrawn by `POST /retract`; `notes` already reflects them. */
  retracted: number[]
}

export interface ReviewApi {
  /** Answers exactly the ten API paths and 404s the rest. */
  handler: (req: any, res: any) => void
  state: () => ReviewState
  journalPath: string
  shotsDir: string
  /** The diag stream's writer, shared by POST /diag and the HMR-socket listener. */
  writeDiag: (entry: Record<string, unknown>) => void
  /**
   * The e2e stream's writer, shared by `POST /e2e` and the plugin's change hook: the change hook
   * writes the targets event, a Playwright reporter writes the run's progress, and both land in
   * one ordered stream the agent and the console read from their own cursor.
   */
  writeE2e: (event: Record<string, unknown>) => { rev: number }
  /** Re-point the reported port, for a second server mounting the same journal. */
  setPort: (next: () => number | null) => void
}

/**
 * The API without a server of its own. `reviewPlugin` mounts the same handler as a Vite
 * dev-server middleware, so an app under review carries its review API on its own origin — the
 * console adopts that origin, and the reviewer's annotations and the agent's edits meet on one
 * page. Replay runs before anything reads the state: a restart must come back with the round the
 * reviewer left.
 */
export function createReviewApi({
  root,
  title = 'Review',
  journalName = 'journal.jsonl',
  port = () => null,
  annotate
}: {
  root: string
  title?: string
  journalName?: string
  /**
   * The port this API is served on, read at request time. The API does not know it (the server
   * does, and only after it listens), so it is a function rather than a value — a number captured
   * here would be a stale guess for every server that binds a free port.
   */
  port?: () => number | null
  /**
   * The browser half, injected: `POST /annotate` needs a real browser and the app's own origin,
   * and this module is deliberately dependency-free so a dev server can mount it bare. When the
   * mount has no browser it leaves this undefined and the route answers 501 with what to install.
   */
  annotate?: (body: any) => Promise<{
    anchor: unknown
    shot: string | null
    pageShot: string | null
    errors: string[]
  }>
}): ReviewApi {
  const journalPath = join(root, journalName)
  const shotsDir = join(root, 'shots')
  mkdirSync(root, { recursive: true })
  // A journal dir that cannot hold crops is a review that loses the reviewer's screenshot, not a
  // reason to refuse to start: crashing here would take the whole dev server with it. `GET /health`
  // reports `writable: false`, and the note still lands.
  try {
    mkdirSync(shotsDir, { recursive: true })
  } catch {
    /* reported by /health */
  }

  /** Whether a note could be written right now. A read-only journal answers 200 and loses the note. */
  const isWritable = (): boolean => {
    try {
      accessSync(root, constants.W_OK)
      return true
    } catch {
      return false
    }
  }

  let portOf = port

  let rev = 0
  let round = 1
  let done: ReviewState['done'] = null
  /** The reviewer's verdict for this round, so `approve` is a fact and not an inference from `done`. */
  let decision: ReviewState['decision'] = null
  const notes: ReviewNote[] = []
  const questions: ReviewQuestion[] = []
  /** Event revs a later `retract` named: kept as a tombstone, never rewritten out of the journal
   *  (a journal that edits itself is not evidence). `state()` hides what they covered. */
  const retracted = new Set<number>()
  /**
   * What the last events were, by rev. `/notes` answers with notes, but a held request is woken by
   * *any* append — a verdict, an answer, a reply — and a caller that only reads `notes` cannot tell
   * "the reviewer was quiet" from "the reviewer approved with no new note". Bounded, and pruned on
   * append, because this is a wake-up index, not a second journal.
   */
  const recentEvents: { rev: number; type: string }[] = []

  /** Replay the journal, so a restart keeps the round exactly as the reviewer left it. */
  function replay() {
    if (!existsSync(journalPath)) return
    for (const line of readFileSync(journalPath, 'utf8').split('\n')) {
      if (!line.trim()) continue
      let event
      try {
        event = JSON.parse(line)
      } catch {
        continue // a half-written last line is a crash, not a fact
      }
      apply(event)
    }
  }

  function apply(event: any) {
    rev = Math.max(rev, Number(event.rev) || 0)
    if (Number.isFinite(Number(event.rev)) && typeof event.type === 'string') {
      recentEvents.push({ rev: Number(event.rev), type: event.type })
      if (recentEvents.length > 500)
        recentEvents.splice(0, recentEvents.length - 500)
    }
    if (event.type === 'round') {
      round = event.round
      done = null
      decision = null
      return
    }
    if (event.type === 'note') {
      notes.push({
        id: event.id,
        rev: event.rev,
        round,
        status: 'open',
        comment: event.comment,
        page: event.page,
        origin: event.origin ?? null,
        anchor: event.anchor ?? null,
        viewport: event.viewport ?? null,
        shot: event.shot ?? null,
        at: event.at
      })
      return
    }
    if (event.type === 'handle') {
      const note = notes.find((n) => n.id === event.noteId)
      if (note && note.status === 'open') note.status = 'handling'
      return
    }
    if (event.type === 'reply') {
      const note = notes.find((n) => n.id === event.noteId)
      if (!note) return
      note.replies = [
        ...(note.replies ?? []),
        { message: event.message, at: event.at, rev: event.rev }
      ]
      if (NOTE_STATES.includes(event.status)) note.status = event.status
      return
    }
    if (event.type === 'retract') {
      const target = Number(event.target)
      if (Number.isFinite(target)) retracted.add(target)
      return
    }
    if (event.type === 'question') {
      questions.push({
        id: event.id,
        rev: event.rev,
        round,
        status: 'open',
        question: event.question,
        options: event.options ?? [],
        header: event.header ?? null,
        multi: Boolean(event.multi),
        allowOther: event.allowOther ?? true,
        page: event.page ?? null,
        at: event.at
      })
      return
    }
    if (event.type === 'answer') {
      // The first open question with that id, and only one: a duplicate id must not close three.
      const question = questions.find(
        (q) => q.id === event.questionId && q.status === 'open'
      )
      if (!question) return
      question.status = 'answered'
      question.answer = {
        choice: event.choice ?? [],
        comment: event.comment ?? '',
        at: event.at
      }
      return
    }
    if (event.type === 'done') {
      done = {
        round,
        at: event.at,
        note: event.note ?? null,
        page: event.page ?? null
      }
      return
    }
    if (event.type === 'decision') {
      decision = {
        value: event.value,
        // A verdict written before `done` carried a page has no other source for it: `apply` has
        // already seen the `done` event, so the round's own page is the honest fallback.
        page: event.page ?? done?.page ?? '/',
        message: event.message ?? '',
        round,
        at: event.at,
        rev: event.rev
      }
    }
  }

  replay()
  /**
   * Who is waiting on a note. A `GET /notes?since=&wait=` holds its response until something lands;
   * this is what wakes it. Without it the agent has to poll, and a polling loop is a question
   * nobody answers: the reviewer annotates and nothing moves until the agent asks again.
   */
  const noteWaiters = new Set<() => void>()

  function append(event: any) {
    rev += 1
    const stamped = { rev, ...event, at: event.at ?? new Date().toISOString() }
    appendFileSync(journalPath, `${JSON.stringify(stamped)}\n`)
    apply(stamped)
    for (const wake of noteWaiters) wake()
    noteWaiters.clear()
    return stamped
  }

  /** Monotone per prefix and never reused: a round's second note is `n02`, not `n01` again. */
  function id(prefix: string) {
    const used = [...notes, ...questions]
      .filter((x) => typeof x.id === 'string' && x.id.startsWith(prefix))
      .map((x) => Number(x.id.slice(prefix.length)))
      .filter(Number.isFinite)
    const next = used.length ? Math.max(...used) + 1 : 1
    return `${prefix}${String(next).padStart(2, '0')}`
  }

  /** What the console and the agent both read: the round as it stands, journal path included. */
  function state(): ReviewState {
    // A retracted note keeps its place in the journal and loses its place in the round: `withdrawn`
    // is not work left, and a retracted reply is not an answer the reader should still weigh.
    const visible = notes.map((note) => ({
      ...note,
      status:
        note.rev !== undefined && retracted.has(note.rev)
          ? 'withdrawn'
          : note.status,
      replies: (note.replies ?? []).filter(
        (reply) => reply.rev === undefined || !retracted.has(reply.rev)
      )
    }))
    // A question has the same tombstone as a note: a retracted one keeps its place in the journal
    // and loses its place in the round — which is what stops it blocking a page's verdict forever.
    const visibleQuestions = questions.map((question) =>
      question.rev !== undefined && retracted.has(question.rev)
        ? { ...question, status: 'withdrawn' }
        : question
    )
    return {
      rev,
      round,
      title,
      journal: journalPath,
      notes: visible,
      questions: visibleQuestions,
      done,
      decision,
      waiting: visibleQuestions.some((q) => q.status === 'open'),
      open: visible.filter(
        (n) => !['addressed', 'withdrawn'].includes(n.status)
      ).length,
      handling: visible.filter((n) => n.status === 'handling').length,
      retracted: [...retracted].sort((a, b) => a - b)
    }
  }

  function json(res: any, status: number, body: unknown) {
    res.writeHead(status, {
      'content-type': 'application/json',
      'cache-control': 'no-store'
    })
    res.end(JSON.stringify(body))
  }

  /**
   * An extension page is the only cross-origin client that matters here, and Firefox gives it a new
   * origin per install; the page under review itself is same-origin and needs nothing.
   */
  function cors(req: any, res: any) {
    const origin = req.headers.origin
    if (!origin) return
    if (
      !/^(chrome|moz)-extension:\/\//i.test(origin) &&
      !/^https?:\/\/localhost(:\d+)?$/i.test(origin)
    )
      return
    res.setHeader('access-control-allow-origin', origin)
    res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS')
    res.setHeader('access-control-allow-headers', 'content-type')
    res.setHeader('access-control-max-age', '600')
  }

  const MAX_BODY = 8 * 1024 * 1024 // a png of one element, not a video

  function readBody(req: any): Promise<any> {
    return new Promise((resolve, reject) => {
      let size = 0
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > MAX_BODY) {
          reject(new Error('body too large'))
          req.destroy()
          return
        }
        chunks.push(chunk)
      })
      req.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        if (!text) return resolve({})
        try {
          resolve(JSON.parse(text))
        } catch (err: any) {
          reject(new Error(`body is not JSON: ${err.message}`))
        }
      })
      req.on('error', reject)
    })
  }

  /** One stream for the page's errors, however they arrive: the POST route or the HMR socket. */
  function writeDiag(entry: Record<string, unknown>) {
    appendFileSync(
      join(root, 'diag.jsonl'),
      JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n'
    )
  }

  // ----------------------------------------------------------------------------------------------
  // The e2e stream: which specs a change touches, and how the run of those specs is going.
  //
  // It is not the notes journal: a run emits one event per test step, which is a rate the review
  // journal was never shaped for (it caps the page's own errors at one per 5 s for exactly that
  // reason). So this stream is a bounded ring in memory plus a file that rotates instead of growing
  // without end, and every reader keeps its own cursor — the console holds one request, the agent
  // holds another, and neither steals the other's events.
  // ----------------------------------------------------------------------------------------------
  const e2ePath = join(root, 'e2e.jsonl')
  /** How many lines the file holds before it is rotated to `e2e.1.jsonl`. Evidence, not unbounded. */
  const E2E_FILE_LINES = 5_000
  /** How many events the memory ring keeps — long enough for a second reader to catch up. */
  const E2E_RING = 500
  let e2eRev = 0
  let e2eLines = 0
  const e2eEvents: { rev: number; kind: string; [key: string]: unknown }[] = []
  const e2eWaiters = new Set<() => void>()

  function replayE2e() {
    if (!existsSync(e2ePath)) return
    for (const line of readFileSync(e2ePath, 'utf8').split('\n')) {
      if (!line.trim()) continue
      let event: any
      try {
        event = JSON.parse(line)
      } catch {
        continue // a half-written last line is a crash, not an event
      }
      if (!event || typeof event.kind !== 'string') continue
      const rev = Number(event.rev) || 0
      e2eRev = Math.max(e2eRev, rev)
      e2eLines++
      e2eEvents.push(event)
    }
    while (e2eEvents.length > E2E_RING) e2eEvents.shift()
  }

  /**
   * Append one e2e event and wake every held request. Rotation is a rename plus a fresh file: a
   * stream this chatty cannot keep everything, and pretending otherwise fills a disk overnight.
   */
  function writeE2e(event: Record<string, unknown>) {
    e2eRev += 1
    const stamped: { rev: number; kind: string; [key: string]: unknown } = {
      ...event,
      rev: e2eRev,
      at: event.at ?? new Date().toISOString(),
      kind: typeof event.kind === 'string' ? event.kind : 'event'
    }
    if (e2eLines >= E2E_FILE_LINES) {
      try {
        writeFileSync(`${e2ePath}.1`, '')
        // Rename, then truncate: the old lines become the previous run's evidence file.
        appendFileSync(`${e2ePath}.1`, readFileSync(e2ePath, 'utf8'))
        writeFileSync(e2ePath, '')
        e2eLines = 0
      } catch {
        /* a journal that cannot rotate keeps appending, which is the smaller failure */
      }
    }
    try {
      appendFileSync(e2ePath, `${JSON.stringify(stamped)}\n`)
      e2eLines++
    } catch {
      /* reported by /review/health: a read-only journal still serves the stream in memory */
    }
    e2eEvents.push(stamped)
    while (e2eEvents.length > E2E_RING) e2eEvents.shift()
    for (const wake of e2eWaiters) wake()
    e2eWaiters.clear()
    return { rev: e2eRev }
  }

  replayE2e()

  /** The picture the console cropped, written where the agent will look for it. */
  function saveShot(noteId: string, dataUrl: unknown) {
    if (typeof dataUrl !== 'string') return null
    const match = /^data:image\/(png|jpeg);base64,(.+)$/.exec(dataUrl)
    if (!match) return null
    const file = join(
      shotsDir,
      `${noteId}.${match[1] === 'jpeg' ? 'jpg' : 'png'}`
    )
    writeFileSync(file, Buffer.from(match[2], 'base64'))
    return `shots/${file.split('/').pop()}`
  }

  const handler = (req: any, res: any) => {
    cors(req, res)
    // A base for parsing only; the Vite middleware mounts the same handler on the app's own port.
    const url = new URL(req.url, 'http://localhost')
    if (req.method === 'OPTIONS') {
      res.writeHead(204)
      return res.end()
    }
    const route = `${req.method} ${url.pathname}`
    const fail = (status: number, error: string) =>
      json(res, status, { ok: false, error })

    if (route === 'GET /state') return json(res, 200, state())

    // The e2e stream, with the same held-request shape as /notes: a caller asks for everything
    // after its cursor and is answered the moment anything (or the timeout) arrives. `/e2e/targets`
    // is the filtered view — the change hook's answer, which is the question the agent actually has.
    if (route === 'GET /e2e' || route === 'GET /e2e/targets') {
      const targetsOnly = url.pathname === '/e2e/targets'
      const kind = url.searchParams.get('kind')
      const since = Number(url.searchParams.get('since')) || 0
      const wait = Math.min(
        Math.max(Number(url.searchParams.get('wait')) || 0, 0),
        60_000
      )
      const matching = () =>
        e2eEvents.filter(
          (event) =>
            event.rev > since &&
            (!targetsOnly || event.kind === 'targets') &&
            (!kind || event.kind === kind)
        )
      const answer = (timedOut: boolean) => {
        const events = timedOut ? [] : matching()
        json(res, 200, {
          ok: true,
          rev: e2eRev,
          timedOut,
          // A cursor older than the ring's first event loses the events in between; saying so is
          // the difference between "nothing happened" and "the reader fell behind".
          truncated: e2eEvents.length > 0 && since < e2eEvents[0].rev - 1,
          kinds: timedOut
            ? []
            : [...new Set(events.map((event) => event.kind))],
          events
        })
      }
      if (matching().length || wait === 0) return answer(false)
      let timer: ReturnType<typeof setTimeout> | undefined
      const wake = (timedOut: boolean) => {
        if (timer) clearTimeout(timer)
        e2eWaiters.delete(onEvent)
        res.removeListener('close', cancel)
        answer(timedOut)
      }
      const onEvent = () => wake(false)
      const cancel = () => {
        if (timer) clearTimeout(timer)
        e2eWaiters.delete(onEvent)
      }
      timer = setTimeout(() => wake(true), wait)
      e2eWaiters.add(onEvent)
      res.on('close', cancel)
      return
    }

    // The reporter's events: one object, or an array of them, so a run can post a batch per test
    // instead of one request per step.
    if (route === 'POST /e2e') {
      return readBody(req).then((body) => {
        const events = Array.isArray(body) ? body : [body]
        if (!events.length) return fail(400, 'no events')
        if (events.length > 1_000)
          return fail(413, 'at most 1000 events per request')
        for (const event of events) {
          if (!event || typeof event !== 'object')
            return fail(400, 'an event must be an object')
          if (typeof event.kind !== 'string' || !event.kind)
            return fail(400, 'an event needs a kind')
        }
        const written = events.map((event) => writeE2e(event))
        json(res, 200, {
          ok: true,
          rev: written[written.length - 1].rev,
          count: events.length
        })
      })
    }

    // Notes since a rev, optionally waiting for them: the agent's one request between a reviewer's
    // annotation and the agent reading it. `wait` is capped (a held response is not a webhook and
    // must not outlive the client's patience); `timedOut` says which of the two happened, so an
    // agent's loop can tell "nothing yet" from "the request died".
    if (route === 'GET /notes') {
      const since = Number(url.searchParams.get('since')) || 0
      const wait = Math.min(
        Math.max(Number(url.searchParams.get('wait')) || 0, 0),
        60_000
      )
      const answer = (timedOut: boolean) =>
        json(res, 200, {
          ok: true,
          rev,
          round,
          timedOut,
          // `kinds` is why a caller can be precise: `decision` with no note is an approval, `answer`
          // is the reviewer replying to a question, `note` is the usual case. Without it a held
          // request that returned `notes: []` looked exactly like silence.
          kinds: timedOut
            ? []
            : [
                ...new Set(
                  recentEvents.filter((e) => e.rev > since).map((e) => e.type)
                )
              ],
          notes: state().notes.filter((n) => (n.rev ?? 0) > since)
        })
      const ready = notes.some((n) => (n.rev ?? 0) > since)
      if (ready || wait === 0) return answer(false)
      let timer: ReturnType<typeof setTimeout> | undefined
      // `timedOut` is the difference between "the reviewer was quiet" and "a note arrived": the
      // timer and the waiter wake the same response, and only one of them is a fact about the note.
      const wake = (timedOut: boolean) => {
        if (timer) clearTimeout(timer)
        noteWaiters.delete(onNote)
        res.removeListener('close', cancel)
        answer(timedOut)
      }
      const onNote = () => wake(false)
      const cancel = () => {
        if (timer) clearTimeout(timer)
        noteWaiters.delete(onNote)
      }
      timer = setTimeout(() => wake(true), wait)
      noteWaiters.add(onNote)
      res.on('close', cancel)
      return
    }

    // The agent's own annotation: the plugin drives a browser, anchors the element with the same
    // code the console uses, crops it, and writes the note — one request instead of a script, a
    // sign-in and a second copy of the fingerprint logic on the agent's side.
    if (route === 'POST /annotate') {
      if (!annotate)
        return fail(
          501,
          'this review API has no browser: POST /annotate is mounted by a dev server (vitrify), not by the bare handler'
        )
      return readBody(req)
        .then(async (body) => {
          let result: Awaited<ReturnType<typeof annotate>>
          try {
            result = await annotate(body)
          } catch (err: any) {
            return fail(400, err.message)
          }
          let note: ReviewNote | null = null
          if (body.comment) {
            if (!String(body.comment).trim())
              return fail(400, 'a note needs a comment')
            const anchor = result.anchor as any
            const event = append({
              type: 'note',
              id: id('n'),
              comment: String(body.comment),
              page: anchor?.page ?? body.page ?? '/',
              origin: anchor?.origin ?? null,
              anchor: result.anchor,
              viewport: anchor?.viewport ?? null,
              // The crop is already a file beside the journal (`shots/…`), not a data URL: this
              // browser wrote it, so there is nothing to decode here.
              shot: result.shot
            })
            note = state().notes.find((n) => n.id === (event as any).id) ?? null
          }
          json(res, 200, {
            ok: true,
            rev,
            anchor: result.anchor ?? null,
            shot: result.shot ?? null,
            pageShot: result.pageShot ?? null,
            errors: result.errors ?? [],
            note
          })
        })
        .catch((err: any) => fail(400, err.message))
    }

    if (route === 'POST /note') {
      return readBody(req)
        .then((body) => {
          if (!body.comment || typeof body.comment !== 'string')
            return fail(400, 'a note needs a comment')
          const noteId = id('n')
          const shot = saveShot(noteId, body.shot)
          const event = append({
            type: 'note',
            id: noteId,
            comment: body.comment,
            page: body.page ?? '/',
            origin: body.origin ?? null,
            anchor: body.anchor ?? null,
            viewport: body.viewport ?? null,
            shot
          })
          json(res, 200, { ok: true, id: event.id, shot, rev: event.rev })
        })
        .catch((err: any) => fail(400, err.message))
    }

    // The agent saying "I am on it", so the reviewer sees which annotation is being worked on.
    if (route === 'POST /handle') {
      return readBody(req)
        .then((body) => {
          if (!body.noteId) return fail(400, 'handle needs noteId')
          const event = append({ type: 'handle', noteId: body.noteId })
          json(res, 200, { ok: true, rev: event.rev })
        })
        .catch((err: any) => fail(400, err.message))
    }

    if (route === 'POST /reply') {
      return readBody(req)
        .then((body) => {
          if (!body.noteId || !body.message)
            return fail(400, 'a reply needs noteId and message')
          const event = append({
            type: 'reply',
            noteId: body.noteId,
            message: String(body.message),
            status: NOTE_STATES.includes(body.status) ? body.status : undefined
          })
          json(res, 200, { ok: true, rev: event.rev })
        })
        .catch((err: any) => fail(400, err.message))
    }

    if (route === 'POST /question') {
      return readBody(req)
        .then((body) => {
          if (!body.question) return fail(400, 'a question needs a question')
          const event = append({
            type: 'question',
            id: id('q'),
            question: String(body.question),
            options: Array.isArray(body.options) ? body.options : [],
            header: body.header ?? null,
            multi: Boolean(body.multi),
            allowOther:
              body.allowOther === undefined ? true : Boolean(body.allowOther),
            page: body.page ?? null
          })
          json(res, 200, { ok: true, id: event.id, rev: event.rev })
        })
        .catch((err: any) => fail(400, err.message))
    }

    if (route === 'POST /answer') {
      return readBody(req)
        .then((body) => {
          if (!body.questionId) return fail(400, 'an answer needs questionId')
          const event = append({
            type: 'answer',
            questionId: body.questionId,
            choice: Array.isArray(body.choice) ? body.choice : [],
            comment: body.comment ?? ''
          })
          json(res, 200, { ok: true, rev: event.rev })
        })
        .catch((err: any) => fail(400, err.message))
    }

    // A journal is evidence, so nothing is rewritten out of it: a wrong reply (an agent's stray
    // "test", a note typed on the wrong page) is withdrawn by a tombstone that `state()` honours.
    if (route === 'POST /retract') {
      return readBody(req)
        .then((body) => {
          let target = Number(body.rev)
          if (!Number.isFinite(target) && body.noteId) {
            target = notes.find((n) => n.id === body.noteId)?.rev ?? NaN
          }
          if (!Number.isFinite(target) && body.questionId) {
            target = questions.find((q) => q.id === body.questionId)?.rev ?? NaN
          }
          if (!Number.isFinite(target) || target < 1)
            return fail(
              400,
              'retract needs a rev, or a noteId/questionId created by one'
            )
          if (retracted.has(target))
            return json(res, 200, {
              ok: true,
              rev,
              retracted: target,
              already: true
            })
          const event = append({
            type: 'retract',
            // `target`, not `rev`: `append` stamps the event's own rev, and a field called `rev`
            // here would overwrite it with the rev being withdrawn.
            target,
            reason: String(body.reason ?? '')
          })
          json(res, 200, { ok: true, rev: event.rev, retracted: target })
        })
        .catch((err: any) => fail(400, err.message))
    }

    if (route === 'POST /done') {
      return readBody(req)
        .then((body) => {
          // The page is the round's own fact, not a string the verdict re-invents: a verdict with no
          // page inherits this one, and one that contradicts it is refused.
          const page =
            typeof body.page === 'string' && body.page.trim() ? body.page : null
          const event = append({ type: 'done', note: body.note ?? null, page })
          json(res, 200, {
            ok: true,
            rev: event.rev,
            round,
            open: state().open
          })
        })
        .catch((err: any) => fail(400, err.message))
    }

    // The verdict: `approve` is the only thing that lets a page close, and `revise` is a press, not
    // a revision. It is its own event because `done` alone cannot say which of the two it was.
    if (route === 'POST /decision') {
      return readBody(req)
        .then((body) => {
          // `value` is the documented key; `decision` is the one a caller reading the skill's prose
          // sends, and a verdict lost to a key name is a round that never closes. Both are named on
          // a 400 so the next caller does not have to guess which key exists.
          const value = body.value ?? body.decision
          if (!value || !['approve', 'revise'].includes(value))
            return fail(
              400,
              "decision needs 'value' or 'decision' set to 'approve' or 'revise'"
            )
          // The round's `done` names the page it closes. A verdict without a page inherits it, and a
          // verdict that names another page is a contradiction, not a second opinion.
          if (
            typeof body.page === 'string' &&
            body.page &&
            done?.page &&
            body.page !== done.page
          )
            return fail(
              400,
              `decision page '${body.page}' does not match the round's done page '${done.page}'; ` +
                'POST /done names the page this round closes'
            )
          const page = body.page ?? done?.page ?? '/'
          const message = String(body.message ?? '')
          // A round takes one verdict. A retry of the very same one is not a second press (a client
          // that lost the response re-sends it), so it answers ok with no new event; a different
          // verdict needs the next round, because the rail cannot say which of the two stands.
          if (decision) {
            const same =
              decision.value === value &&
              decision.page === page &&
              decision.message === message
            if (same)
              return json(res, 200, {
                ok: true,
                rev: decision.rev ?? rev,
                decision,
                already: true
              })
            const verb = decision.value === 'approve' ? 'approved' : 'revised'
            return fail(
              409,
              `round ${decision.round} was already ${verb} at rev ${decision.rev ?? rev}; ` +
                'open the next round with POST /round'
            )
          }
          const event = append({
            type: 'decision',
            value,
            page,
            message
          })
          json(res, 200, {
            ok: true,
            rev: event.rev,
            decision: state().decision
          })
        })
        .catch((err: any) => fail(400, err.message))
    }

    if (route === 'POST /round') {
      round += 1
      const event = append({ type: 'round', round })
      return json(res, 200, { ok: true, rev: event.rev, round })
    }

    // "Is the loop alive" in one request, and the one answer that is not a liveness ping: a review
    // whose journal cannot be written loses the note the reviewer just typed, and a 200 would hide
    // that. `rev`/`round` come from memory, so this never reads the journal.
    if (route === 'GET /review/health') {
      return json(res, 200, {
        ok: true,
        journal: journalPath,
        title,
        port: portOf(),
        // The pid is the identity a session record can be matched against: a record left behind by
        // the server that just exited names this same port, and a restart must not read that as a
        // second writer. One process, one journal, one origin — and now, one pid to compare.
        pid: process.pid,
        rev,
        round,
        writable: isWritable()
      })
    }

    // A blank panel is a bug report with no text. The console posts what threw here, so a
    // browser-side failure is readable from the journal instead of from a human's description.
    // GET: the tail, newest last, so the console and the agent can read what the page threw.
    if (route === 'GET /diag') {
      const tail = Math.min(
        Math.max(Number(url.searchParams.get('tail')) || 20, 1),
        200
      )
      let entries: any[] = []
      try {
        entries = readFileSync(join(root, 'diag.jsonl'), 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((line) => {
            try {
              return JSON.parse(line)
            } catch {
              return null
            }
          })
          .filter(Boolean)
      } catch {
        entries = [] // no errors yet is the normal case, not a failure
      }
      return json(res, 200, { ok: true, entries: entries.slice(-tail) })
    }

    if (route === 'POST /diag') {
      return readBody(req)
        .then((body) => {
          writeDiag({
            where: body.where ?? '?',
            message: body.message ?? '',
            stack: body.stack ?? ''
          })
          json(res, 200, { ok: true })
        })
        .catch((err: any) => fail(400, err.message))
    }

    return fail(
      404,
      `${req.method} ${url.pathname} is not part of the review API`
    )
  }

  const setPort = (next: () => number | null) => {
    portOf = next
  }

  return {
    handler,
    state,
    journalPath,
    shotsDir,
    writeDiag,
    writeE2e,
    setPort
  }
}

export const REVIEW_API_PATHS = [
  // Not `/health`: an app very often owns that name itself (`registerHealthRoutes`, a probe the
  // platform scrapes), and then the app's route answers first and the review health silently never
  // mounts — a 200 that describes the database while the reviewer's journal may be unwritable.
  // Namespacing under the plugin's own path makes the collision impossible rather than likely.
  '/review/health',
  '/state',
  '/notes',
  '/note',
  '/annotate',
  '/handle',
  '/reply',
  '/retract',
  '/question',
  '/answer',
  '/done',
  '/decision',
  '/round',
  '/diag',
  '/review/browser',
  '/e2e',
  '/e2e/targets'
] as const

/** The session record a dev server writes when it listens: what the agent's tools read to find it. */
export interface ReviewSession {
  pid: number
  port: number
  url: string
  dir: string
  title: string
  at: string
}
