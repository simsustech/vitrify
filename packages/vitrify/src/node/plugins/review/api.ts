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

/** A note is open until the agent addresses it; `done` is the reviewer saying the round is finished. */
const NOTE_STATES = ['open', 'handling', 'addressed']
export interface ReviewNote {
  id: string
  round: number
  status: string
  comment: string
  page: string
  origin: string | null
  anchor: unknown
  viewport: unknown
  shot: string | null
  at: string
  replies?: { message: string; at: string }[]
}

export interface ReviewQuestion {
  id: string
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
  done: { round: number; at: string; note: string | null } | null
  decision: {
    value: string
    page: string
    message: string
    round: number
    at: string
  } | null
  waiting: boolean
  open: number
  handling: number
}

export interface ReviewApi {
  /** Answers exactly the ten API paths and 404s the rest. */
  handler: (req: any, res: any) => void
  state: () => ReviewState
  journalPath: string
  shotsDir: string
  /** The diag stream's writer, shared by POST /diag and the HMR-socket listener. */
  writeDiag: (entry: Record<string, unknown>) => void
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
  port = () => null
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
    if (event.type === 'round') {
      round = event.round
      done = null
      decision = null
      return
    }
    if (event.type === 'note') {
      notes.push({
        id: event.id,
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
        { message: event.message, at: event.at }
      ]
      if (NOTE_STATES.includes(event.status)) note.status = event.status
      return
    }
    if (event.type === 'question') {
      questions.push({
        id: event.id,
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
      done = { round, at: event.at, note: event.note ?? null }
      return
    }
    if (event.type === 'decision') {
      decision = {
        value: event.value,
        page: event.page,
        message: event.message ?? '',
        round,
        at: event.at
      }
    }
  }

  replay()

  function append(event: any) {
    rev += 1
    const stamped = { rev, ...event, at: event.at ?? new Date().toISOString() }
    appendFileSync(journalPath, `${JSON.stringify(stamped)}\n`)
    apply(stamped)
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
    return {
      rev,
      round,
      title,
      journal: journalPath,
      notes,
      questions,
      done,
      decision,
      waiting: questions.some((q) => q.status === 'open'),
      open: notes.filter((n) => n.status !== 'addressed').length,
      handling: notes.filter((n) => n.status === 'handling').length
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

    if (route === 'POST /done') {
      return readBody(req)
        .then((body) => {
          const event = append({ type: 'done', note: body.note ?? null })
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
          if (!['approve', 'revise'].includes(body.value))
            return fail(400, "decision needs value 'approve' or 'revise'")
          const event = append({
            type: 'decision',
            value: body.value,
            page: body.page ?? '/',
            message: String(body.message ?? '')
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

  return { handler, state, journalPath, shotsDir, writeDiag, setPort }
}

export const REVIEW_API_PATHS = [
  // Not `/health`: an app very often owns that name itself (`registerHealthRoutes`, a probe the
  // platform scrapes), and then the app's route answers first and the review health silently never
  // mounts — a 200 that describes the database while the reviewer's journal may be unwritable.
  // Namespacing under the plugin's own path makes the collision impossible rather than likely.
  '/review/health',
  '/state',
  '/note',
  '/handle',
  '/reply',
  '/question',
  '/answer',
  '/done',
  '/decision',
  '/round',
  '/diag'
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
