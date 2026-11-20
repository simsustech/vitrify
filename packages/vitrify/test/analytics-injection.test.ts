import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, test } from 'vitest'
import { baseConfig } from '../src/node/index.js'

/**
 * Analytics, from an app's own `vitrify.config.*` to the served HTML.
 *
 * `analytics.test.ts` pins what `umamiTag` returns for a given object. This spec
 * pins the step between that and the served page: that `baseConfig` reads a real
 * config file in a real app directory, and that the `html-transform` plugin puts
 * the tag in a document. A fixture that called the builder directly would pass
 * whatever the plugin does, which is how this feature's first version could ship
 * an option that never reached a page.
 *
 * The fixtures are written into `os.tmpdir()`, not committed: `baseConfig` reads
 * three files, and a checked-in copy of them is a directory to keep formatting,
 * linting and pruning for no gain.
 */
type Fixture = {
  dir: URL
  transform: (html: string) => string
}

let withAnalytics: Fixture
let withoutAnalytics: Fixture

async function writeApp(config: string): Promise<Fixture> {
  const dir = await mkdtemp(join(tmpdir(), 'vitrify-analytics-'))
  const url = new URL(`file://${dir}/`)

  await writeFile(
    new URL('package.json', url),
    JSON.stringify({ name: 'app', type: 'module', productName: 'App' })
  )
  // A body is all vitrify needs from the document; the head is what it fills.
  await writeFile(
    new URL('index.html', url),
    '<!doctype html><html lang="en"><head></head><body><div id="app"></div></body></html>'
  )
  await writeFile(new URL('vitrify.config.js', url), config)

  const resolved = await baseConfig({
    command: 'build',
    mode: 'production',
    appDir: url
  })
  const plugins = (resolved.plugins as unknown[]).flat(Infinity) as {
    name?: string
    transformIndexHtml?: { handler: (html: string) => string }
  }[]

  // `html-transform` is the plugin that appends the analytics tag; it is
  // registered `enforce: 'pre'` and only for a build, never for `test`.
  const transform = plugins.find((plugin) => plugin?.name === 'html-transform')

  expect(transform?.transformIndexHtml?.handler).toBeTypeOf('function')

  return { dir: url, transform: transform!.transformIndexHtml!.handler }
}

const sampleHtml = [
  '<!doctype html>',
  '<html lang="en">',
  '<head>',
  '<meta charset="UTF-8" />',
  '<title></title>',
  '</head>',
  '<body>',
  '<div id="app"></div>',
  '</body>',
  '</html>'
].join('\n')

beforeAll(async () => {
  withAnalytics = await writeApp(`export default {
  vitrify: {
    analytics: {
      umami: {
        websiteId: 'abc-123',
        host: 'stats.example.com',
        scriptName: 's.js',
        domains: ['example.com'],
        performance: true,
        errors: true,
        release: '1.4.2'
      }
    }
  }
}
`)

  withoutAnalytics = await writeApp('export default { vitrify: {} }\n')
})

afterAll(async () => {
  await rm(withAnalytics.dir, { recursive: true, force: true })
  await rm(withoutAnalytics.dir, { recursive: true, force: true })
})

const run = (fixture: Fixture, html: string) => fixture.transform(html)

test('an app config reaches the head of the served HTML', () => {
  const output = run(withAnalytics, sampleHtml)

  // The attribute that started this: `data-performance` is the switch Umami
  // v3.1.0 reads for Core Web Vitals, and it is what a site configures.
  expect(output).toContain('data-performance="true"')
  expect(output).toContain('src="https://stats.example.com/s.js"')
  expect(output).toContain('data-website-id="abc-123"')
  expect(output).toContain('data-domains="example.com"')
  expect(output).toContain('data-errors="true"')
  expect(output).toContain('data-release="1.4.2"')
  expect(output).toContain('data-do-not-track="true"')

  // One analytics tag, and still async: a tag a component adds is the thing
  // this feature exists to replace, and `defer` would hold the page's own
  // DOMContentLoaded behind a third party.
  expect(output.match(/data-website-id/gi)).toHaveLength(1)
  expect(output.match(/<script async[^>]*data-website-id/gi)).toHaveLength(1)
  expect(output).not.toContain('defer')

  // In the head, where a crawler and the tracker both find it.
  const tag = output.indexOf('<script async')
  expect(tag).toBeGreaterThan(-1)
  expect(tag).toBeLessThan(output.indexOf('</head>'))
})

test('an app that configures nothing ships no analytics request', () => {
  const output = run(withoutAnalytics, sampleHtml)

  // Absent configuration must produce absent HTML, not a tag with an empty id
  // that a later build forgets to fix.
  expect(output).not.toContain('data-website-id')
  expect(output).not.toContain('script.js')
})
