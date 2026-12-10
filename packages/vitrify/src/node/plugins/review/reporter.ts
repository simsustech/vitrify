import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { join, resolve } from 'node:path'

/**
 * The Playwright reporter that turns a run into the review plugin's e2e stream.
 *
 * A run is the half of the loop the reviewer could never see: the suite runs for minutes and
 * everything it learned arrives at the end, in a report nobody has open. Playwright hands a
 * reporter `onTestBegin`, `onStepEnd`, `onTestEnd` — the progress itself — and this forwards it to
 * `POST /e2e` on the app's own dev server, where the review API already keeps one ordered stream
 * for the console and the agent.
 *
 * Typed locally rather than against `@playwright/test`: vitrify does not depend on Playwright (an
 * app's e2e stack does), and a reporter only needs the four callbacks and four shapes below.
 */
interface PlaywrightTest {
  title: string
  location?: { file: string; line: number; column: number }
  titlePath: () => string[]
}

interface PlaywrightResult {
  status?: string
  duration?: number
  error?: { message?: string; stack?: string }
}

interface PlaywrightStep {
  title: string
  category?: string
  duration?: number
  error?: { message?: string }
}

interface ReporterOptions {
  /** The journal dir whose `session.json` names the dev server. Default `.review/default`. */
  dir?: string
  /** The review origin, when the run should not discover it (a suite against another host). */
  url?: string
  /** Seconds to hold a batch before sending it; a test with 40 steps must not be 40 requests. */
  flush?: number
}

interface E2eEvent {
  kind: string
  at?: string
  [key: string]: unknown
}

const MAX_BATCH = 200

export class ReviewReporter {
  private readonly dir: string
  private readonly explicitUrl?: string
  private readonly flushMs: number
  private url: string | null = null
  private settled = false
  private pending: E2eEvent[] = []
  private timer: ReturnType<typeof setTimeout> | undefined
  /** Failures to reach the API. After the first, the file fallback is written beside every event. */
  private unreachable = 0
  /** Requests still on the wire; `onEnd` awaits them so the last events are not lost to an exit. */
  private inFlight: Promise<void>[] = []

  constructor(options: ReporterOptions = {}) {
    this.dir = resolve(process.cwd(), options.dir ?? '.review/default')
    this.explicitUrl = options.url
    this.flushMs = Math.max(Number(options.flush ?? 250), 0)
  }

  /** Nothing is printed by this reporter: the app's own reporters keep stdio. */
  printsToStdio() {
    return false
  }

  onBegin(_config: unknown, suite: { allTests?: () => unknown[] }) {
    const tests =
      typeof suite?.allTests === 'function'
        ? suite.allTests().length
        : undefined
    this.emit({ kind: 'run', status: 'begin', tests })
  }

  onTestBegin(test: PlaywrightTest) {
    this.emit({ kind: 'test', status: 'begin', test: this.name(test) })
  }

  onStepEnd(
    test: PlaywrightTest,
    _result: PlaywrightResult,
    step: PlaywrightStep
  ) {
    // An app's own `test.step` and its assertions are the progress a reviewer cares about;
    // Playwright's internal fixtures (`beforeAll`, per-action bookkeeping under `pw:api`) would be
    // one event per click, which is a log, not a status.
    if (
      step?.category &&
      step.category !== 'test.step' &&
      step.category !== 'expect'
    )
      return
    this.emit({
      kind: 'step',
      test: this.name(test),
      step: step?.title,
      error: step?.error?.message,
      duration: step?.duration
    })
  }

  onTestEnd(test: PlaywrightTest, result: PlaywrightResult) {
    this.emit({
      kind: 'test',
      status: result?.status ?? 'unknown',
      test: this.name(test),
      file: test?.location?.file,
      line: test?.location?.line,
      duration: result?.duration,
      error: result?.error?.message
    })
  }

  /**
   * The run's last event is the one a reader needs most ("did it end green?"), and an exit waits
   * for nothing: the final batch is awaited instead of fired and forgotten.
   */
  async onEnd(result: PlaywrightResult) {
    this.emit({ kind: 'run', status: result?.status ?? 'done' })
    this.settled = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    if (this.pending.length) {
      const batch = this.pending.splice(0, this.pending.length)
      this.inFlight.push(this.send(batch))
    }
    await Promise.all(this.inFlight)
  }

  private name(test: PlaywrightTest): string {
    try {
      return test.titlePath().filter(Boolean).join(' › ')
    } catch {
      return test?.title ?? 'unknown test'
    }
  }

  private emit(event: E2eEvent) {
    this.pending.push({ at: new Date().toISOString(), ...event })
    if (this.pending.length >= MAX_BATCH) return this.flush()
    if (this.timer || this.settled) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.flush()
    }, this.flushMs)
    // A reporter must not hold the run open: the timer is unref'd where the runtime allows it.
    ;(this.timer as any)?.unref?.()
  }

  private baseUrl(): string | null {
    if (this.explicitUrl) return this.explicitUrl.replace(/\/$/, '')
    const fromEnv = process.env.REVIEW_URL
    if (fromEnv) return fromEnv.replace(/\/$/, '')
    try {
      const session = JSON.parse(
        readFileSync(join(this.dir, 'session.json'), 'utf8')
      )
      if (session?.url) return String(session.url).replace(/\/$/, '')
    } catch {
      /* no session: the run predates the dev server, which is the fallback's whole point */
    }
    return null
  }

  private flush() {
    if (!this.pending.length) return
    const batch = this.pending.splice(0, this.pending.length)
    this.inFlight.push(this.send(batch))
  }

  private send(batch: E2eEvent[]): Promise<void> {
    const url = this.baseUrl()
    if (!url) {
      this.fallback(batch)
      return Promise.resolve()
    }
    let target: URL
    try {
      target = new URL('/e2e', url)
    } catch {
      this.fallback(batch)
      return Promise.resolve()
    }
    const body = JSON.stringify(batch)
    return new Promise<void>((settle) => {
      const request = (
        target.protocol === 'https:' ? httpsRequest : httpRequest
      )(
        target,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'content-length': String(Buffer.byteLength(body))
          },
          // The dev server's certificate is usually self-signed; this is a local reporter, not a
          // network client, and NODE_TLS_REJECT_UNAUTHORIZED=0 is not something an app should need.
          rejectUnauthorized: false,
          timeout: 5000
        } as any,
        (res: any) => {
          res.resume()
          this.unreachable =
            res.statusCode && res.statusCode < 400 ? 0 : this.unreachable + 1
          res.on('end', () => settle())
          res.on('close', () => settle())
        }
      )
      request.on('error', () => {
        this.unreachable++
        this.fallback(batch)
        settle()
      })
      request.on('timeout', () => {
        request.destroy()
        settle()
      })
      request.end(body)
    })
  }

  /**
   * No API to answer: the run writes the same events beside the journal, so a suite against a
   * preview build still leaves a record and never fails because the review server was absent.
   */
  private fallback(batch: E2eEvent[]) {
    if (this.unreachable === 0) this.unreachable++
    try {
      const file = join(this.dir, 'e2e.jsonl')
      if (!existsSync(this.dir)) return
      appendFileSync(
        file,
        batch.map((event) => `${JSON.stringify(event)}\n`).join('')
      )
    } catch {
      /* a read-only journal must not fail a test run */
    }
  }
}

export default ReviewReporter
