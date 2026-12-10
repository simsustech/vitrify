import { createServer } from 'node:net'
import { join } from 'node:path'
import { loadPlaywright } from './annotate.js'

/**
 * The browser a review session may lend to an agent.
 *
 * A review is a human watching a page while an agent edits it, and until now the agent could only
 * look at that page by running a script of its own — a second browser, a second sign-in, a second set
 * of flags, and nothing on screen to compare notes with. This launches **one** browser for the app
 * under review and publishes its CDP endpoint, so any agent-side browser tool attaches to the same
 * tabs instead of opening its own.
 *
 * It is delivered over CDP on purpose. The Playwright MCP server's HTTP mode is SSE, which pi does
 * not speak (its docs: "The legacy SSE transport is not supported"), while its stdio mode is what pi
 * launches itself — and both modes accept `--cdp-endpoint`, which is the only part an app's dev
 * server is in a position to provide.
 *
 * Lazily launched and lazily imported: a review that never asks for a browser pays nothing, and a dev
 * server that never asks for one never loads Playwright.
 */

export interface ReviewBrowser {
  /** `http://127.0.0.1:<port>` — what `playwright mcp --cdp-endpoint` wants. */
  cdp: string
  origin: string
  at: string
}

/** What an agent should run once this endpoint exists. */
export const mcpHint = (cdp: string) =>
  `npx -y @playwright/mcp@latest --cdp-endpoint ${cdp} --headless --ignore-https-errors`

/** A free local port for CDP. Small range, localhost only: this is a dev convenience, not a service. */
async function freePort(from = 9333, to = 9363): Promise<number> {
  for (let port = from; port <= to; port++) {
    const free = await new Promise<boolean>((settle) => {
      const probe = createServer()
      probe.once('error', () => settle(false))
      probe.once('listening', () => probe.close(() => settle(true)))
      probe.listen(port, '127.0.0.1')
    })
    if (free) return port
  }
  throw new Error(`review: no free CDP port in ${from}-${to}`)
}

/**
 * Launch a headless browser for the app under review and return its endpoint.
 *
 * The flags are the container's, not the app's: a dev server in a sandbox needs `--no-sandbox` and
 * the GPU/zygote workarounds or Chromium never starts at all, and an app that needs different ones
 * passes `args`. The persistent profile lives under the journal dir, so a sign-in survives a reload
 * and a second review does not share a first review's cookies.
 */
export async function launchReviewBrowser({
  appRoot,
  origin,
  profileDir,
  args = [],
  headless = true
}: {
  appRoot: string
  origin: string
  profileDir: string
  args?: string[]
  headless?: boolean
}): Promise<{ browser: ReviewBrowser; close: () => Promise<void> }> {
  const playwright = await loadPlaywright(appRoot)
  const port = await freePort()
  const context = await playwright.chromium.launchPersistentContext(
    join(profileDir, 'browser'),
    {
      headless,
      args: [
        '--no-sandbox',
        '--no-zygote',
        '--in-process-gpu',
        '--disable-gpu',
        // A dev server's certificate is usually self-signed; a browser that refuses it cannot show
        // the app it was launched for.
        '--ignore-certificate-errors',
        `--remote-debugging-port=${port}`,
        ...args
      ]
    } as any
  )
  // One page on the app's own origin: the agent attaches to a browser that is already where the
  // reviewer is, instead of a blank one it must navigate itself.
  const pages = context.pages()
  const page = pages[0] ?? (await context.newPage())
  if (!page.url().startsWith(origin)) {
    await page
      .goto(origin, { waitUntil: 'domcontentloaded' })
      .catch(() => undefined)
  }
  return {
    browser: {
      cdp: `http://127.0.0.1:${port}`,
      origin,
      at: new Date().toISOString()
    },
    close: () => context.close()
  }
}
