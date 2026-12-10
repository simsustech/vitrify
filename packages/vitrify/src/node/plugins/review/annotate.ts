import { createRequire } from 'node:module'
import { join } from 'node:path'
import { existsSync } from 'node:fs'
import {
  ANCHOR_SOURCE,
  type AnchorPayload
} from '../../helpers/review-anchor.js'

/**
 * The agent's own annotation, driven by the server that carries the review API.
 *
 * A human annotates by right-clicking in the console's browser; an agent has no such browser, so it
 * asked a script outside the project to sign in, find the element and photograph it — which is how
 * a review loop ended up with three external tools and a note whose selector path came back mangled
 * (`section >> nth:2` → `ection:nth-of-type(3)…`). Here the same fingerprint code the console uses
 * runs inside a page this module drives, so an agent's note and a human's note are one shape.
 *
 * Playwright is resolved from the *app under review*, not from vitrify: an app's e2e stack already
 * has a browser, and a dev-server plugin has no business shipping Chromium to every install. When
 * neither `playwright` nor `@playwright/test` resolves, the route says which command to run.
 */
export interface AnnotateRequest {
  /** Path to open, e.g. `/employee/kennellayout/2026-12-05`. */
  page?: string
  /** CSS selector for the element to anchor and crop. Absent: the note is a page-shaped remark. */
  locator?: string
  /** Viewport for the shot; the note records it, so it must be the one the reviewer will see. */
  viewport?: { width?: number; height?: number }
  /** Playwright storageState JSON (cookies for a signed-in session), as a value or a file path. */
  authState?: string | object
  /** Keep the page shot at this path inside the journal dir, relative (default `page-shot.png`). */
  pageShot?: string
  /** Milliseconds to wait for the page to settle; 30 s is a slow dev server, not a browser. */
  timeout?: number
  /**
   * How to become the reviewed app's user when no `authState` covers it. App-shaped on purpose:
   * the app knows its login page, and an app that authenticates with a bearer token (most OIDC
   * clients) has nothing in a cookie jar to replay.
   */
  signIn?: {
    url?: string
    email: string
    password: string
    login?: string
    emailField?: string
    passwordField?: string
    submit?: string
    after?: string
  }
}

export interface AnnotateContext {
  /** The dev server's own origin, e.g. `https://localhost:3100`. */
  origin: string
  /** The app root, where Playwright is resolved from. */
  appRoot: string
  /** The journal dir; crops land in `shots/` beside the journal. */
  journalDir: string
}

export interface AnnotateResult {
  anchor: AnchorPayload | null
  /** `shots/<file>.png` for the element, relative to the journal dir — the shape a note stores. */
  shot: string | null
  /** The whole page, relative to the journal dir, for an agent to look at. */
  pageShot: string | null
  /** The page's own errors, so a blank render is a finding instead of a mystery. */
  errors: string[]
}

interface PlaywrightLike {
  chromium: {
    launch(options?: object): Promise<any>
    /** Needed by the review browser: one persistent profile, so a sign-in survives a reload. */
    launchPersistentContext(dir: string, options?: object): Promise<any>
  }
  [key: string]: unknown
}

/**
 * An app's browser, if it has one. `@playwright/test` is the common name; `playwright` the bare one.
 * Exported because the review browser (`/review/browser`) launches from the same stack — one resolver,
 * one list of candidates, one error message when the app has no Playwright.
 * The candidate list is resolved from the app root because that is whose e2e stack is being reused.
 */
export async function loadPlaywright(root: string): Promise<PlaywrightLike> {
  // The browser usually lives in the package the app is *served from*, which is not always the
  // package the app renders for: a split app keeps Playwright under `packages/api` while the page
  // under review lives in `packages/app`, and `/review/browser` answered "no Playwright" there.
  // Candidate roots: the given one, the process's cwd (the dev server's own package), its parent
  // (the repo root, where a hoisted dependency resolves), and the given one's parent.
  const roots = [
    root,
    process.cwd(),
    join(root, '..'),
    join(process.cwd(), '..')
  ].filter(Boolean)
  const tried: string[] = []
  for (const candidate of new Set(roots)) {
    const requireFromApp = createRequire(join(candidate, 'package.json'))
    const found = await tryLoad(requireFromApp, tried)
    if (found) return found
  }
  throw new Error(
    `review: no Playwright under ${[...new Set(roots)].join(', ')} — install one to use this route: ` +
      `\`pnpm add -D playwright\` (tried ${tried.join(', ')})`
  )
}

async function tryLoad(
  requireFromApp: NodeRequire,
  tried: string[]
): Promise<PlaywrightLike | null> {
  for (const name of ['playwright', '@playwright/test', 'playwright-core']) {
    try {
      const resolved = requireFromApp.resolve(name)
      tried.push(`${name} (${resolved})`)
      // A CJS package under `import()` lands its exports on `default` (`@playwright/test` is one);
      // reading `.chromium` off the namespace then is undefined, not missing.
      const loaded: any = await import(resolved)
      const pw = (loaded?.chromium ? loaded : loaded?.default) as PlaywrightLike
      if (!pw?.chromium)
        throw new Error(`${name} at ${resolved} has no chromium export`)
      return pw
    } catch {
      tried.push(`${name} (missing)`)
    }
  }
  return null
}

const stamp = () => {
  const at = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${at.getFullYear()}${pad(at.getMonth() + 1)}${pad(at.getDate())}-${pad(at.getHours())}${pad(at.getMinutes())}${pad(at.getSeconds())}`
}

/**
 * Open `page`, anchor `locator` in the page's own realm, crop it, and photograph the page.
 *
 * Chromium runs with the flags a container needs (`--no-sandbox` and friends); a bare host ignores
 * them. Self-signed dev certificates are the normal case here, so TLS verification is off for this
 * browser only — it is the reviewer's own dev server, not a stranger's.
 */
export async function annotatePage(
  request: AnnotateRequest,
  ctx: AnnotateContext
): Promise<AnnotateResult> {
  const { chromium } = await loadPlaywright(ctx.appRoot)
  const width = Number(request.viewport?.width ?? 1440)
  const height = Number(request.viewport?.height ?? 900)
  const timeout = Math.min(
    Math.max(Number(request.timeout ?? 30_000), 1_000),
    120_000
  )

  let storageState: string | object | undefined = request.authState
  if (typeof storageState === 'string' && existsSync(storageState))
    storageState = JSON.parse(
      (await import('node:fs')).readFileSync(storageState, 'utf8')
    )

  const browser = await chromium.launch({
    args: [
      '--no-zygote',
      '--in-process-gpu',
      '--disable-gpu',
      '--no-sandbox',
      // A container's /dev/shm is 64 MB; the default allocation is what makes Chromium die on a
      // page with one large screenshot in flight.
      '--disable-dev-shm-usage'
    ]
  })
  const errors: string[] = []
  try {
    const context = await browser.newContext({
      viewport: { width, height },
      ignoreHTTPSErrors: true,
      storageState: storageState as any
    })
    const page = await context.newPage()
    page.on('pageerror', (err: any) => errors.push(String(err?.message ?? err)))
    page.on('console', (msg: any) => {
      if (msg.type() === 'error') errors.push(String(msg.text()))
    })
    const origin = ctx.origin.replace(/\/$/, '')
    if (request.signIn) {
      // The app's own sign-in, in this browser: its session (a cookie, a bearer token held by the
      // client, whatever it uses) then exists exactly as it does for the reviewer.
      const signIn = request.signIn
      await page.goto(`${origin}${signIn.url ?? request.page ?? '/'}`, {
        waitUntil: 'domcontentloaded',
        timeout
      })
      const login = signIn.login ?? 'button:has-text("Login")'
      await page.locator(login).first().click({ timeout })
      await page.waitForURL(/interaction\/login|\/login/, { timeout })
      await page
        .locator(signIn.emailField ?? 'input[name=email]')
        .first()
        .fill(signIn.email)
      await page
        .locator(signIn.passwordField ?? 'input[name=password]')
        .first()
        .fill(signIn.password)
      await page
        .locator(
          signIn.submit ?? 'button[type=submit], button:has-text("Login")'
        )
        .last()
        .click()
      await page.waitForURL(
        new RegExp(signIn.after ?? '\\/user|\\/employee|\\/admin|\\/customer'),
        { timeout }
      )
    }
    const url = `${origin}${request.page ?? '/'}`
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout })

    let anchor: AnchorPayload | null = null
    let shot: string | null = null
    if (request.locator) {
      // A dev server renders in two steps: the document, then the app's own data. Anchoring at
      // `domcontentloaded` measures a skeleton, so wait for the element itself — and when it never
      // comes, say why in the note (the page's own errors are the reason, usually).
      try {
        await page.waitForSelector(request.locator, {
          timeout: Math.min(timeout, 20_000)
        })
      } catch {
        throw new Error(
          `review: ${request.locator} did not appear on ${url} within ${Math.min(timeout, 20_000)} ms` +
            (errors.length ? ` — page errors: ${errors.join(' | ')}` : '')
        )
      }
      // The fingerprint is injected once and questioned twice: `page.evaluate` with a *string* is
      // an expression, not a function call (a `function (selector) {…}` argument evaluated to a
      // function and never ran — measured on this page), so everything here is a real callback.
      await page.addScriptTag({ content: ANCHOR_SOURCE() })
      const found = await page.evaluate((selector: string) => {
        const el = document.querySelector(selector)
        if (!el) return false
        // Scrolled into view first: a crop of an off-screen element is a crop of nothing.
        el.scrollIntoView({ block: 'center', inline: 'center' })
        return true
      }, request.locator)
      if (!found)
        throw new Error(
          `review: ${request.locator} matches nothing on ${url} — the anchor is the selector, not a guess`
        )
      const measured = await page.evaluate((selector: string) => {
        // Bound by the injected script: `const` at a script's top level is in the global lexical
        // scope, visible to a later evaluation without being a window property.
        const anchor = (globalThis as any).__vitrifyAnchorFor
        return anchor
          ? anchor(document.querySelector(selector))
          : { error: 'anchorFor is not injected' }
      }, request.locator)
      if (
        measured &&
        typeof measured === 'object' &&
        'error' in (measured as any)
      )
        throw new Error(`review: ${String((measured as any).error)}`)
      anchor = measured as AnchorPayload
      const box = anchor!.viewportBox
      shot = `shots/${stamp()}-element.png`
      // `page.screenshot` with a clip, not `locator.screenshot`: the locator variant waits for the
      // element to be "stable", and on a page under HMR it never is — a 30 s timeout with a note
      // half-made. The rect was measured a line above, which is the same photograph without the wait.
      await page.screenshot({
        clip: {
          x: Math.floor(box.x),
          y: Math.floor(box.y),
          width: Math.max(1, Math.ceil(box.w)),
          height: Math.max(1, Math.ceil(box.h))
        },
        path: join(ctx.journalDir, shot),
        timeout
      })
    }
    const pageShot = request.pageShot ?? `page-${stamp()}.png`
    await page.screenshot({
      path: join(ctx.journalDir, pageShot),
      fullPage: false,
      timeout
    })
    return { anchor, shot, pageShot, errors }
  } finally {
    await browser.close()
  }
}
