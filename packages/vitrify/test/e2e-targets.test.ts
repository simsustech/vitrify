import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, test } from 'vitest'
import { createServer as createViteServer } from 'vite'
import {
  indexRoutes,
  indexSpecs,
  matchGlob,
  resolveTargets,
  specPaths
} from '../src/node/plugins/review/e2e.js'
import { reviewVitePlugin } from '../src/node/plugins/review/index.js'

/**
 * The e2e mapping's whole claim: a changed page file names the specs that cover it, and it says so
 * with the rule that produced the answer. Two kinds of test below — the parser against a route
 * table shaped like a real app's, and the whole wire against a real Vite dev server, because a hook
 * that never fires is the failure a unit test cannot see.
 */

/** A route table with the nesting a real app uses: parent paths, children, a redirect, a spare. */
const ROUTES = `
import IndexPage from '../pages/IndexPage.vue'

const routes = [
  { path: '/', component: IndexPage },
  {
    path: 'employee',
    children: [
      { path: '', component: () => import('../pages/employee/OverviewPage.vue') },
      { path: 'agenda/:date?', component: () => import('../pages/employee/AgendaPage.vue') },
      { path: 'kennellayout', component: () => import('../pages/employee/KennelLayout.vue') },
      {
        path: 'labels',
        children: [
          { path: 'pets', component: () => import('../pages/employee/labels/PetLabelsPage.vue') }
        ]
      }
    ]
  },
  { path: 'account', redirect: '/account/pets' },
  { path: '\\u0064isabled', component: () => import('../pages/Disabled.vue') }
]
export default routes
`

const ACCOUNT_SPEC = `
import { test, expect } from '@playwright/test'
test.describe('account', () => {
  test('pets', async ({ page }) => {
    await page.goto('/account/pets')
    await page.goto('/account/bookings?tab=all')
  })
})
`

const AGENDA_SPEC = `
import { test } from '@playwright/test'
test('agenda', async ({ page }) => {
  await page.goto('/employee/agenda/2024-01-01')
})
`

test('a nested route table yields full URLs and the module each one renders', () => {
  const index = indexRoutes(ROUTES, 'src/router')
  const byModule = (module: string) =>
    index.routes.find((route) => route.module === module)?.full
  expect(byModule('src/pages/employee/KennelLayout.vue')).toBe(
    '/employee/kennellayout'
  )
  expect(byModule('src/pages/employee/AgendaPage.vue')).toBe(
    '/employee/agenda/:date?'
  )
  expect(byModule('src/pages/employee/labels/PetLabelsPage.vue')).toBe(
    '/employee/labels/pets'
  )
  expect(byModule('src/pages/employee/OverviewPage.vue')).toBe('/employee')
  expect(index.unparsed).toEqual([])
})

test('a template path is reported, never guessed at', () => {
  const index = indexRoutes(
    "const r = [{ path: `/${slug}`, component: () => import('../x.vue') }]"
  )
  expect(index.unparsed.length).toBeGreaterThanOrEqual(1)
  expect(index.routes.length).toBe(0)
})

test('a spread route group is reported as incomplete', () => {
  const index = indexRoutes(
    "const r = [{ path: 'x', component: () => import('../x.vue') }, ...adminRoutes]"
  )
  expect(index.unparsed.join(' ')).toContain('spread')
})

test('a spec contributes the URLs it navigates to, query and trailing slash collapsed', () => {
  expect(specPaths(ACCOUNT_SPEC)).toEqual([
    '/account/pets',
    '/account/bookings'
  ])
  expect(specPaths(AGENDA_SPEC)).toEqual(['/employee/agenda/2024-01-01'])
  // A template contributes nothing (there is no literal to compare), and a computed goto is not
  // matched at all: the alternative is a spec silently attributed to the wrong page.
  expect(specPaths("await page.goto('/x/' + id)")).toEqual([])
})

test('the derived answer names the spec by its rule, and an unmapped change says so', () => {
  const routes = indexRoutes(ROUTES, 'src/router')
  const specs = indexSpecs([
    { file: 'tests/e2e/account.spec.ts', source: ACCOUNT_SPEC },
    { file: 'tests/e2e/employee.spec.ts', source: AGENDA_SPEC }
  ])
  const targets = resolveTargets({
    changed: [
      'src/pages/employee/KennelLayout.vue',
      'src/pages/employee/AgendaPage.vue',
      'src/components/NothingCoversMe.vue'
    ],
    routes,
    specs
  })
  expect(targets.tests).toEqual([
    { file: 'tests/e2e/employee.spec.ts', rule: 'route' }
  ])
  expect(targets.unmapped).toEqual([
    'src/pages/employee/KennelLayout.vue',
    'src/components/NothingCoversMe.vue'
  ])
})

test('an index route matches exactly, not the whole subtree it heads', () => {
  const routes = indexRoutes(ROUTES, 'src/router')
  const specs = indexSpecs([
    {
      file: 'tests/e2e/overview.spec.ts',
      source: "test('o', async ({ page }) => { await page.goto('/employee') })"
    },
    {
      file: 'tests/e2e/deep.spec.ts',
      source:
        "test('d', async ({ page }) => { await page.goto('/employee/kennellayout') })"
    }
  ])
  const targets = resolveTargets({
    changed: ['src/pages/employee/OverviewPage.vue'],
    routes,
    specs
  })
  // `/employee` is the parent URL of every page under it: prefix-matching would name the whole
  // suite, so only a spec that navigates to exactly `/employee` is the answer.
  expect(targets.tests).toEqual([
    { file: 'tests/e2e/overview.spec.ts', rule: 'route' }
  ])
})

test('a component with no route falls back to its own name, marked as a lead', () => {
  const routes = indexRoutes(ROUTES, 'src/router')
  const specs = indexSpecs([
    { file: 'tests/e2e/kennelLayout.spec.ts', source: ACCOUNT_SPEC }
  ])
  const targets = resolveTargets({
    changed: ['src/pages/employee/KennelLayout.vue'],
    routes,
    specs
  })
  expect(targets.tests).toEqual([
    { file: 'tests/e2e/kennelLayout.spec.ts', rule: 'name' }
  ])
})

test('an authored override wins over the derived answer', () => {
  const routes = indexRoutes(ROUTES, 'src/router')
  const specs = indexSpecs([
    { file: 'tests/e2e/agenda.spec.ts', source: AGENDA_SPEC }
  ])
  const targets = resolveTargets({
    changed: ['src/pages/employee/AgendaPage.vue'],
    routes,
    specs,
    overrides: [
      { from: 'src/pages/employee/**', tests: ['tests/e2e/agenda.spec.ts'] }
    ]
  })
  expect(targets.tests).toEqual([
    { file: 'tests/e2e/agenda.spec.ts', rule: 'override' }
  ])
})

test('glob matching is a path claim: `*` stays inside one segment, `**` does not', () => {
  expect(matchGlob('src/pages/**', 'src/pages/employee/x.vue')).toBe(true)
  expect(matchGlob('src/pages/*', 'src/pages/employee/x.vue')).toBe(false)
  expect(matchGlob('**/*.spec.*', 'tests/e2e/a.spec.ts')).toBe(true)
  expect(matchGlob('**/*.spec.*', 'tests/e2e/a.test.ts')).toBe(false)
})

// ------------------------------------------------------------------------------------------------
// The wire, against a real dev server: the hook fires, the answer reaches the stream, and a
// held request wakes on it.
// ------------------------------------------------------------------------------------------------
let root: string
let server: Awaited<ReturnType<typeof createViteServer>>
let base: string

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'vitrify-e2e-site.'))
  await mkdir(join(root, 'src', 'router'), { recursive: true })
  await mkdir(join(root, 'src', 'pages', 'employee'), { recursive: true })
  await mkdir(join(root, 'src', 'components'), { recursive: true })
  await mkdir(join(root, 'tests', 'e2e'), { recursive: true })
  await writeFile(join(root, 'src', 'router', 'routes.ts'), ROUTES)
  await writeFile(
    join(root, 'src', 'pages', 'employee', 'KennelLayout.vue'),
    '<template><div>kennels</div></template>\n'
  )
  await writeFile(
    join(root, 'src', 'pages', 'employee', 'AgendaPage.vue'),
    '<template><div>agenda</div></template>\n'
  )
  await writeFile(
    join(root, 'src', 'components', 'NothingCoversMe.vue'),
    '<template><div/>\n'
  )
  await writeFile(join(root, 'tests', 'e2e', 'employee.spec.ts'), AGENDA_SPEC)
  await writeFile(
    join(root, 'index.html'),
    '<!doctype html><html><body><div id="app"></div></body></html>'
  )
  server = await createViteServer({
    configFile: false,
    root,
    logLevel: 'error',
    server: { port: 0, host: '127.0.0.1', watch: { usePolling: false } },
    plugins: [reviewVitePlugin({ dir: '.review/test', title: 'E2E test' })]
  })
  await server.listen()
  const port = (server.httpServer!.address() as any).port
  base = `http://127.0.0.1:${port}`
  // The watcher subscribes asynchronously: a file written before it is ready produces no event,
  // which is a flaky test and not a property of the plugin.
  await new Promise<void>((ready) => {
    const watcher: any = (server as any).watcher
    if (!watcher || typeof watcher.once !== 'function') return ready()
    watcher.once('ready', () => ready())
    setTimeout(ready, 1000)
  })
})

afterAll(async () => {
  await server?.close()
  await rm(root, { recursive: true, force: true })
})

/** Change a file the watcher sees, then answer the question the agent would ask. */
async function askAfter(file: string, body: string) {
  // The cursor is read *before* the write, so the answer holds this change and not the last one —
  // the same discipline an agent needs, and the reason the stream is a cursor rather than a push.
  const rev = (await (await fetch(`${base}/e2e`)).json()).rev
  await writeFile(join(root, file), body)
  const answer = await (
    await fetch(`${base}/e2e/targets?since=${rev}&wait=8000`)
  ).json()
  return answer
}

test(
  'a changed page reaches the stream as targets, naming its spec',
  { timeout: 20_000 },
  async () => {
    const answer = await askAfter(
      'src/pages/employee/AgendaPage.vue',
      '<template><div>agenda 2</div></template>\n'
    )
    expect(answer.timedOut).toBe(false)
    expect(answer.kinds).toContain('targets')
    const event = answer.events.find((e: any) => e.kind === 'targets')
    expect(event.changed).toEqual(['src/pages/employee/AgendaPage.vue'])
    expect(event.tests).toEqual([
      { file: 'tests/e2e/employee.spec.ts', rule: 'route' }
    ])
  }
)

test(
  'a change no spec covers is reported as unmapped, not as silence',
  { timeout: 20_000 },
  async () => {
    const answer = await askAfter(
      'src/components/NothingCoversMe.vue',
      '<template><div>changed</div></template>'
    )
    const event = answer.events.find((e: any) => e.kind === 'targets')
    expect(event.unmapped).toEqual(['src/components/NothingCoversMe.vue'])
    expect(event.tests).toEqual([])
  }
)

test('the agent can ask about files directly, and the answer joins the stream', async () => {
  const answer = await (
    await fetch(`${base}/e2e/targets`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ changed: ['src/pages/employee/KennelLayout.vue'] })
    })
  ).json()
  expect(answer.ok).toBe(true)
  expect(answer.unmapped).toEqual(['src/pages/employee/KennelLayout.vue'])
  const stream = await (await fetch(`${base}/e2e?since=0`)).json()
  expect(stream.events.some((e: any) => e.kind === 'targets')).toBe(true)
})

test('a reporter event posted to /e2e wakes a held request, and a quiet stream says so', async () => {
  // Let the watcher's debounce settle first: a change still in flight would wake the request and
  // the test would be measuring the previous write.
  await new Promise((settle) => setTimeout(settle, 400))
  const rev = (await (await fetch(`${base}/e2e`)).json()).rev
  const quiet = await (await fetch(`${base}/e2e?since=${rev}&wait=150`)).json()
  expect(quiet.timedOut).toBe(true)
  expect(quiet.kinds).toEqual([])
  const posted = await (
    await fetch(`${base}/e2e`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify([
        { kind: 'test', status: 'begin', test: 'employee.spec.ts › agenda' },
        {
          kind: 'step',
          test: 'employee.spec.ts › agenda',
          step: 'open the agenda'
        }
      ])
    })
  ).json()
  expect(posted.count).toBe(2)
  const events = await (await fetch(`${base}/e2e?since=0`)).json()
  expect(events.kinds).toContain('test')
  expect(events.kinds).toContain('step')
  expect(events.truncated).toBe(false)
})

test('a bad reporter body is refused with a reason, not a 404', async () => {
  const answer = await (
    await fetch(`${base}/e2e`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ no: 'kind' })
    })
  ).json()
  expect(answer.ok).toBe(false)
  expect(answer.error).toContain('kind')
})

test('the review lends no browser without one installed, and says how to get one', async () => {
  const empty = await (await fetch(`${base}/review/browser`)).json()
  expect(empty.browser).toBeNull()
  const started = await fetch(`${base}/review/browser`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}'
  })
  // This fixture app has no Playwright, which is the honest failure: the review lends the app's own
  // browser, so an app without one is told what to install rather than given a second copy.
  expect(started.status).toBe(501)
  const body = await started.json()
  expect(body.error).toContain('playwright')
})

test("a run's artefacts do not restart the dev server, and source does", async () => {
  const { isRunArtefact } = await import('../src/node/index.js')
  // A Playwright run writes its report, its screenshots and its auth states under the root the dev
  // server watches; each of those used to bounce fastify mid-run.
  for (const path of [
    '/app/packages/api/playwright-report/index.html',
    '/app/packages/api/test-results/state/check.png',
    '/app/packages/api/tests/e2e/.auth/admin.json',
    '/app/.review/dev/journal.jsonl',
    '/app/packages/api/test-results.json'
  ])
    expect(isRunArtefact(path), path).toBe(true)
  // Real source keeps restarting the server: that is the whole point of the hook.
  for (const path of [
    '/app/packages/api/src/setup.ts',
    '/app/packages/app/src/pages/IndexPage.vue',
    '/app/packages/api/playwright.config.ts'
  ])
    expect(isRunArtefact(path), path).toBe(false)
})

test('a route wired through a static import is mapped, not reported as unmapped', () => {
  // `component: BuildingsPage` and `components: { default: ServicesPage }` are how half the app's
  // routes are declared; the dynamic-import pass alone saw neither, so a page that has specs
  // answered `unmapped` — the one answer worse than no answer.
  const source = `
import BuildingsPage from '../pages/admin/configuration/BuildingsPage/BuildingsPage.vue'
import { ServicesPage } from '../pages/admin/configuration/ServicesPage.vue'
const routes = [{ path: 'admin', children: [
  { path: 'buildings', component: BuildingsPage },
  { path: 'services', components: { default: ServicesPage } }
] }]`
  const index = indexRoutes(source, 'src/router')
  expect(index.routes.map((route) => [route.full, route.module])).toEqual([
    [
      '/admin/buildings',
      'src/pages/admin/configuration/BuildingsPage/BuildingsPage.vue'
    ],
    ['/admin/services', 'src/pages/admin/configuration/ServicesPage.vue']
  ])
})
