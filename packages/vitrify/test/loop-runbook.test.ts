import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, test } from 'vitest'
import { createServer as createViteServer } from 'vite'
import { reviewVitePlugin } from '../src/node/plugins/review/index.js'

/**
 * The review loop's runbook, pinned to a real dev server.
 *
 * `README.md` (this directory's neighbour) promises a reader five commands in order: ask which
 * specs a change touches, run them, read the run back, annotate the page, lend the agent a
 * browser. A README is a claim about a wire, and a wire nobody exercises drifts: the answer's
 * shape, the held request's semantics, the 501 without a browser and the port a consumer reads
 * are each one edit away from a documented behaviour that no longer exists.
 *
 * This test is that block executed in order against a temp fixture app — a route table with one
 * dynamic and one static-import route, one spec that navigates to both — so the doc and the code
 * fail together, not apart. Every command in the block appears below; a route that leaves the
 * block leaves this test with it.
 */

const ROUTES = `
import BuildingsPage from '../pages/BuildingsPage.vue'

const routes = [
  { path: 'kennels/:id', component: () => import('../pages/KennelPage.vue') },
  { path: 'buildings', component: BuildingsPage }
]
export default routes
`

const SPEC = `
import { test } from '@playwright/test'
test('the kennel and the buildings list', async ({ page }) => {
  await page.goto('/kennels/42')
  await page.goto('/buildings')
})
`

let appRoot: string
let server: Awaited<ReturnType<typeof createViteServer>>
let base: string
let port: number
let sessionFile: string

const json = async (res: Response) => res.json() as Promise<any>
const post = (path: string, body: unknown) =>
  fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  })

beforeAll(async () => {
  appRoot = await mkdtemp(join(tmpdir(), 'vitrify-loop-runbook.'))
  sessionFile = join(appRoot, '.review/loop/session.json')
  await mkdir(join(appRoot, 'src', 'router'), { recursive: true })
  await mkdir(join(appRoot, 'src', 'pages'), { recursive: true })
  await mkdir(join(appRoot, 'src', 'components'), { recursive: true })
  await mkdir(join(appRoot, 'tests', 'e2e'), { recursive: true })
  await writeFile(join(appRoot, 'src', 'router', 'routes.ts'), ROUTES)
  await writeFile(
    join(appRoot, 'src', 'pages', 'KennelPage.vue'),
    '<template><div id="kennel1">kennel</div></template>\n'
  )
  await writeFile(
    join(appRoot, 'src', 'pages', 'BuildingsPage.vue'),
    '<template><div>buildings</div></template>\n'
  )
  await writeFile(
    join(appRoot, 'src', 'components', 'NothingCoversMe.vue'),
    '<template><div>untested</div></template>\n'
  )
  await writeFile(join(appRoot, 'tests', 'e2e', 'loop.spec.ts'), SPEC)
  await writeFile(
    join(appRoot, 'index.html'),
    '<!doctype html><html><body><div id="app"></div></body></html>'
  )
  server = await createViteServer({
    configFile: false,
    root: appRoot,
    logLevel: 'error',
    server: { port: 0, host: '127.0.0.1' },
    plugins: [
      reviewVitePlugin({ dir: '.review/loop', title: 'Runbook review' })
    ]
  })
  await server.listen()
  port = (server.httpServer!.address() as any).port
  base = `http://127.0.0.1:${port}`
})

afterAll(async () => {
  await server?.close()
  await rm(appRoot, { recursive: true, force: true })
})

test(
  'the loop means what its runbook says, against a real dev server',
  { timeout: 30_000 },
  async () => {
    // Discovery first: the consumer reads the port from the journal's session record, never
    // typed and never swept out of a port range. `/review/health` is the liveness probe, not the
    // discovery mechanism, and it must report the same port the record does.
    const session = JSON.parse(await readFile(sessionFile, 'utf8'))
    expect(session.port).toBe(port)
    const origin = `http://localhost:${port}`
    for (const key of [
      'state',
      'notes',
      'e2e',
      'targets',
      'annotate',
      'browser'
    ] as const)
      expect(session.api[key], key).toContain(origin)
    expect(session.api.files).toEqual({
      journal: join(appRoot, '.review/loop/journal.jsonl'),
      e2e: join(appRoot, '.review/loop/e2e.jsonl'),
      diag: join(appRoot, '.review/loop/diag.jsonl')
    })

    const health = await json(await fetch(`${base}/review/health`))
    expect(health.ok).toBe(true)
    expect(health.port).toBe(port)
    expect(health.journal).toBe(join(appRoot, '.review/loop/journal.jsonl'))
    expect(health.writable).toBe(true)

    // Command 1 — what the agent changed, and which specs cover it.
    const targets = await json(
      await post('/e2e/targets', {
        changed: [
          'src/pages/KennelPage.vue', // dynamic route: kennels/:id
          'src/pages/BuildingsPage.vue', // route wired through a static import
          'src/components/NothingCoversMe.vue' // no route, no spec: a finding
        ]
      })
    )
    expect(targets.ok).toBe(true)
    expect(targets.changed).toEqual([
      'src/pages/KennelPage.vue',
      'src/pages/BuildingsPage.vue',
      'src/components/NothingCoversMe.vue'
    ])
    // One spec navigates to both URLs, so both pages answer `route` and no third rule is invented.
    expect(targets.tests).toEqual([
      { file: 'tests/e2e/loop.spec.ts', rule: 'route' }
    ])
    expect(targets.unmapped).toEqual(['src/components/NothingCoversMe.vue'])

    // Commands 2 and 3 — the run the reporter posts, read back from a cursor. Quiet is a fact and
    // not an error: `timedOut` distinguishes the reviewer's patience running out from a request
    // that died.
    const cursor = (await json(await fetch(`${base}/e2e?since=0&wait=0`))).rev
    const quiet = await json(
      await fetch(`${base}/e2e?since=${cursor}&wait=150`)
    )
    expect(quiet.timedOut).toBe(true)
    expect(quiet.kinds).toEqual([])
    expect(quiet.events).toEqual([])

    let resolved = false
    const held = fetch(`${base}/e2e?since=${cursor}&wait=5000`).then(
      async (res) => {
        resolved = true
        return json(res)
      }
    )
    await new Promise((settle) => setTimeout(settle, 200))
    expect(resolved).toBe(false)

    // The reporter's first event for a test. A held request answers the moment *one* append lands,
    // so it comes back with that event and not with the rest of the reporter's batch — the cursor
    // it returns is where the reader's next request starts.
    const begun = await json(
      await post('/e2e', {
        kind: 'test',
        status: 'begin',
        test: 'loop.spec.ts › the kennel'
      })
    )
    const answer = await held
    expect(answer.timedOut).toBe(false)
    expect(answer.kinds).toEqual(['test'])
    expect(answer.events.map((event: any) => event.kind)).toEqual(['test'])
    expect(answer.truncated).toBe(false)

    // The rest of the run, from the cursor the wake returned: one held response is not a
    // subscription, so a batch is read across requests.
    const rest = await json(
      await post('/e2e', [
        {
          kind: 'test',
          status: 'passed',
          test: 'loop.spec.ts › the kennel',
          duration: 1200
        },
        { kind: 'run', status: 'passed', tests: 1 }
      ])
    )
    expect(rest.count).toBe(2)
    const tail = await json(
      await fetch(`${base}/e2e?since=${begun.rev}&wait=0`)
    )
    expect(tail.events.map((event: any) => event.kind)).toEqual(['test', 'run'])
    expect(tail.kinds).toEqual(['test', 'run'])

    // Command 4 — annotate the page. The fixture has no Playwright, and the documented failure is
    // that the review lends the app's browser rather than downloading a second copy: the route
    // exists, refuses the note, and names the install.
    const annotate = await post('/annotate', {
      page: '/kennels/42',
      locator: '#kennel1',
      comment: 'the chip spills out of its cell'
    })
    // A bare handler with no browser answers 501; a plugin mount whose resolver finds no
    // Playwright answers 400. This app mounts the plugin, so 400 is the honest one — and either
    // answer names the browser, which is the contract the README promises.
    expect([400, 501]).toContain(annotate.status)
    const annotateBody = await json(annotate)
    expect(annotateBody.ok).toBe(false)
    expect(annotateBody.error).toContain('playwright')

    // Command 5 — lend the agent a browser on the app's origin. `GET` reports what exists (and
    // `browser: null` is a fact, not an error); `POST` is the route that tries to launch, and
    // without the app's Playwright it is the documented 501.
    const idle = await json(await fetch(`${base}/review/browser`))
    expect(idle.ok).toBe(true)
    expect(idle.browser).toBeNull()
    expect(idle.starting).toBe(false)
    expect(idle.mcp).toBeNull()

    const launched = await post('/review/browser', {})
    expect(launched.status).toBe(501)
    const launchedBody = await json(launched)
    expect(launchedBody.ok).toBe(false)
    expect(launchedBody.error).toContain('playwright')
  }
)
