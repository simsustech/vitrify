import type { FastifyPluginAsync, FastifyRequest, FastifyReply } from 'fastify'
import fastifyPlugin from 'fastify-plugin'
import fastifyStatic from '@fastify/static'
import { readFileSync } from 'fs'
import { fileURLToPath } from 'url'
import {
  addOrReplaceAppDiv,
  appendToBody,
  appendToHead
} from '../../helpers/utils.js'
import type { ViteDevServer } from 'vite'
import type {
  OnAppRenderedHook,
  OnTemplateRenderedHook,
  SSRContext
} from '../../vitrify-config.js'
import { getAppDir } from '../../app-urls.js'
import { stringify } from 'devalue'
import stringifyObject from 'stringify-object'

type ProvideFn = (
  req: FastifyRequest,
  res: FastifyReply
) => Promise<Record<string, unknown | { value: unknown }>>

export interface FastifySsrOptions {
  baseUrl?: string
  provide?: ProvideFn
  vitrifyDir?: URL
  /**
   * The running dev server, when the caller has one. Reused rather than duplicated: a second Vite
   * over the same app carries its own plugin chain, so the document it renders misses every document
   * hook (the review capture, for one) that the outer server's plugins provide.
   */
  vite?: ViteDevServer
  // frameworkDir?: URL
  onAppRendered?: OnAppRenderedHook[]
  onTemplateRendered?: OnTemplateRenderedHook[]
  appDir?: URL
  publicDir?: URL
  mode?: string
  host?: string
  /** The port fastify will listen on; the renderer's HMR client is told to use this one. */
  port?: number
}

const ssrPluginBody: FastifyPluginAsync<FastifySsrOptions> = async (
  fastify,
  options
) => {
  options.baseUrl = options.baseUrl || '/'
  options.mode = options.mode || process.env.MODE || import.meta.env.MODE
  // The dev server that is already running, when there is one. Using it instead of starting another
  // is the whole point: a second Vite over the same app has its own plugin chain, so the document
  // it renders misses every document hook the outer server's plugins provide.
  options.appDir = options.appDir || new URL('../../..', import.meta.url)

  if (
    options.baseUrl.charAt(options.baseUrl.length - 1) !== '/' ||
    options.baseUrl.charAt(0) !== '/'
  )
    throw new Error('baseUrl should start and end with a /')
  if (options.mode === 'development') {
    options.vitrifyDir =
      options.vitrifyDir || (await import('vitrify')).vitrifyDir
    const frameworkDir = new URL('src/vite/vue/', options.vitrifyDir)

    options.appDir = options.appDir || new URL('../../..', import.meta.url)

    // Reuse the running server when the caller handed one over; only a standalone registration
    // (no outer dev server to borrow from) starts its own.
    let vite = options.vite
    let ownVite = false
    if (!vite) {
      const { createVitrifyDevServer } = await import('vitrify/dev')
      vite = await createVitrifyDevServer({
        appDir: options.appDir,
        ssr: 'ssr',
        framework: 'vue',
        base: options.baseUrl,
        host: options.host,
        // This server renders the document, so it is the one whose module graph the page's HMR
        // client must talk to. Fastify owns the port, and Vite's documented way to share it is
        // `server.ws.server`: the websocket upgrades arrive on fastify's own HTTP server instead of
        // a side port nobody published.
        wsServer: (fastify as any).server,
        wsPort: options.port
      })
      ownVite = true
    }

    if (!('use' in fastify)) {
      const middie = (await import('@fastify/middie')).default
      // @ts-expect-error undefined
      await fastify.register(middie)
    }
    // Mounting a borrowed server's middleware a second time is what made the two chains diverge:
    // the outer server already mounted it, so only a server this plugin started needs mounting.
    //
    // Mounted under its own base, not at `/`: a second app in the same process (this plugin is how
    // the interaction UI runs inside the provider's server) has its own Vite, and Vite's base
    // middleware passes a non-base URL straight through in middleware mode. Mounted at `/`, that
    // chain answered every URL before the host's chain existed and served the *interaction* client
    // entry for the host's pages — `window.__BASE_URL__` then sent the host's router to
    // `/interaction/`, which has no uid, so every login landed on an empty interaction document.
    if (ownVite) fastify.use(options.baseUrl, vite.middlewares)

    fastify.get(`${options.baseUrl}*`, async (req, res) => {
      try {
        const url = req.raw.url?.replace(options.baseUrl!, '/')
        const provide = options.provide ? await options.provide(req, res) : {}

        let template = readFileSync(
          new URL('index.html', frameworkDir)
        ).toString()

        template = await vite.transformIndexHtml(url!, template)

        const entryUrl = fileURLToPath(
          new URL('ssr/entry-server.ts', frameworkDir)
        )
        const environment = vite.environments.ssr
        // @ts-expect-error missing type
        const { render } = await environment.runner.import(entryUrl)
        // const render = (await vite!.ssrLoadModule(entryUrl)).render
        let manifest
        // TODO: https://github.com/vitejs/vite/issues/2282
        try {
          manifest = {}
        } catch (e) {
          manifest = {}
        }

        const html = await renderHtml({
          req,
          res,
          url: url ?? '/',
          provide,
          onAppRendered: options.onAppRendered,
          onTemplateRendered: options.onTemplateRendered,
          template,
          manifest,
          render
        })

        res.code(200)
        res.type('text/html')
        res.send(html)
        // res.status(200).set({ 'Content-Type': 'text/html' }).end(html)
      } catch (e: any) {
        console.error(e.stack)
        if (vite) vite.ssrFixStacktrace(e)
        res.code(500)
        res.send(e.stack)
      }
    })
  } else {
    options.appDir = options.appDir || new URL('../../..', import.meta.url)
    fastify.register(fastifyStatic, {
      root: fileURLToPath(new URL('./dist/ssr/client', options.appDir)),
      wildcard: false,
      index: false,
      preCompressed: true,
      // the app's assets are served by the route this plugin adds below, so the reply decorator is
      // not needed: without this, an api that also serves static files (a library shipping its own
      // interaction pages, say) dies with "The decorator 'sendFile' has already been added!"
      decorateReply: false,
      prefix: options.baseUrl
    })

    fastify.get(`${options.baseUrl}*`, async (req, res) => {
      const url = req.raw.url?.replace(options.baseUrl!, '/')
      const provide = options.provide ? await options.provide(req, res) : {}

      const { template, manifest, render, onAppRendered, onTemplateRendered } =
        await loadSSRAssets({
          distDir: new URL('./dist/', options.appDir)
        })

      const html = await renderHtml({
        req,
        res,
        url: url ?? '/',
        provide,
        onAppRendered,
        onTemplateRendered,
        template,
        manifest,
        render
      })

      res.code(200)
      res.type('text/html')
      res.send(html)
    })
  }
}

const linkKey = (tag: string) => {
  const rel = tag.match(/\brel=["']([^"']+)["']/i)?.[1]?.toLowerCase()
  const href = tag.match(/\bhref=["']([^"']+)["']/i)?.[1]

  return rel && href ? `${rel} ${href}` : null
}

/**
 * Exported for the regression test in `test/duplicate-head-links.test.ts`.
 *
 * The template already carries the `<link rel="stylesheet">` that `vite build`
 * injected for the client's CSS, and the SSR render returns a link for the same
 * asset out of the module manifest. Appending that verbatim put the same
 * stylesheet in the head twice, and `beasties` inlines whatever each link points
 * at — so every prerendered page shipped the whole stylesheet twice: 35 KB of
 * HTML per page, 6.8 KB gzipped, and a second parse of 1500 rules in the browser.
 *
 * Links are matched on rel **and** href, so a `<link rel="preload">` never
 * cancels the `<link rel="stylesheet">` it preloads. The first occurrence wins,
 * which keeps the template's `crossorigin` on the asset it loads.
 */
export const renderTemplate = ({
  template,
  initialStateScript,
  appHtml,
  preloadLinks,
  deferHydration
}: {
  template: string
  initialStateScript: string
  appHtml: string
  preloadLinks: string
  deferHydration?: boolean
}) => {
  const seen = new Set(
    [...template.matchAll(/<link\b[^>]*>/gi)]
      .map(([tag]) => linkKey(tag))
      .filter((key): key is string => key !== null)
  )

  // A page that hydrates on idle must not prefetch its own chunks: the
  // `modulepreload` links the SSR pass emits start those downloads during HTML
  // parsing, which is exactly the bandwidth `deferHydration` keeps for the
  // stylesheet, the fonts and the images. Stylesheet and font preloads stay.
  const deferChunks = deferHydration === true

  const links = (preloadLinks.match(/<link\b[^>]*>/gi) ?? [])
    .filter((tag) => !(deferChunks && tag.includes('rel="modulepreload"')))
    .filter((tag) => {
      const key = linkKey(tag)

      if (key === null) return true
      if (seen.has(key)) return false

      seen.add(key)

      return true
    })

  return appendToHead(
    links.join('\n'),
    appendToBody(initialStateScript, addOrReplaceAppDiv(appHtml, template))
  )
}

const renderHtml = async (options: {
  url: string
  req: FastifyRequest | { headers: Record<string, unknown>; url: string }
  res: FastifyReply | Record<string, unknown>
  provide: Record<string, unknown>
  onAppRendered?: OnAppRenderedHook[]
  onTemplateRendered?: OnTemplateRenderedHook[]
  template: string
  manifest: Record<string, unknown>
  render: any
  deferHydration?: boolean
}) => {
  const ssrContextonAppRendered: (() => unknown)[] = []
  const ssrContext: SSRContext = {
    req: options.req,
    res: options.res,
    provide: options.provide,
    initialState: {},
    _modules: new Set(),
    _meta: {},
    __qMetaList: [],
    onRenderedList: ssrContextonAppRendered,
    onRendered: (fn: () => unknown) => {
      ssrContextonAppRendered.push(fn)
    }
  }

  const onAppRendered = options.onAppRendered ?? []
  const onTemplateRendered = options.onTemplateRendered ?? []

  const {
    html: appHtml,
    preloadLinks,
    app
  } = await options.render(options.url, options.manifest, ssrContext)

  if (ssrContextonAppRendered?.length) {
    for (const ssrFunction of ssrContextonAppRendered) {
      await ssrFunction()
    }
  }

  if (onAppRendered?.length) {
    for (const ssrFunction of onAppRendered) {
      await ssrFunction({ app, ssrContext })
    }
  }

  // if (!ssrContext.initialState) ssrContext.initialState = {}
  ssrContext.initialState.provide = options.provide

  const ssrContextInitialStateStringified: Record<
    keyof SSRContext['initialState'],
    string
  > = {}
  for (const key in ssrContext.initialState) {
    if (key === 'provide') {
      ssrContextInitialStateStringified[key] = JSON.stringify(
        ssrContext.initialState.provide
      )
    } else if (key === 'piniaColada') {
      ssrContextInitialStateStringified[key] = JSON.stringify(
        ssrContext.initialState.piniaColada
      )
    } else {
      ssrContextInitialStateStringified[key] = stringify(
        ssrContext.initialState[key]
      )
    }
  }

  const initialStateScript = `
  <script>
  __INITIAL_STATE__ = ${stringifyObject(ssrContextInitialStateStringified)}
  </script>`

  let html = renderTemplate({
    template: options.template,
    appHtml,
    initialStateScript,
    preloadLinks,
    deferHydration: options.deferHydration
  })

  if (onTemplateRendered?.length) {
    for (const ssrFunction of onTemplateRendered) {
      html = await ssrFunction({ html, ssrContext })
    }
  }

  return html
}

const loadSSRAssets = async (
  {
    mode,
    distDir
  }: {
    mode?: 'ssr' | 'ssg'
    distDir?: URL
  } = {
    mode: 'ssr'
  }
) => {
  const appDir = getAppDir(new URL(import.meta.url))
  const baseOutDir = distDir || new URL('dist/', appDir)

  let templatePath, manifestPath, entryServerPath
  const vitrifyHooksPath = fileURLToPath(
    new URL('ssr/server/virtual_vitrify-hooks.mjs', baseOutDir)
  )
  if (mode === 'ssg') {
    templatePath = fileURLToPath(new URL('static/index.html', baseOutDir))
    manifestPath = fileURLToPath(
      new URL('static/.vite/ssr-manifest.json', baseOutDir)
    )
    entryServerPath = fileURLToPath(
      new URL('ssr/server/entry-server.mjs', baseOutDir)
    )
  } else {
    templatePath = fileURLToPath(new URL('ssr/client/index.html', baseOutDir))
    manifestPath = fileURLToPath(
      new URL('ssr/client/.vite/ssr-manifest.json', baseOutDir)
    )
    entryServerPath = fileURLToPath(
      new URL('ssr/server/entry-server.mjs', baseOutDir)
    )
  }
  try {
    const template = readFileSync(templatePath).toString()
    const manifest = JSON.parse(readFileSync(manifestPath).toString())
    const entryServer = await import(entryServerPath)
    const { render, getRoutes } = entryServer
    const {
      hooks: { onTemplateRendered, onAppRendered }
    } = await import(vitrifyHooksPath)

    return {
      template,
      manifest,
      render,
      getRoutes,
      onAppRendered,
      onTemplateRendered
    }
  } catch (e) {
    console.error(e)
    throw new Error('Unable to load SSR asset files')
  }
}

/**
 * Wrapped in `fastify-plugin` so registering this does NOT open an encapsulated context.
 *
 * Without it the plugin's own scope owns every hook it adds — and `@fastify/middie` installs one
 * `onRequest` hook. Scoped, that hook runs only for routes registered in this plugin, which is
 * exactly one: the `GET` catch-all. Every other method then falls to fastify's router, matches no
 * route, and answers 404 *before* the middleware chain is consulted. That is why a review plugin
 * mounted as a Vite middleware could read `GET /state` on this shape and could not accept a single
 * `POST /note` — the notes never reached Vite at all.
 *
 * A root-level `onRequest` hook does run for unmatched routes (measured), so `fastify-plugin` is the
 * whole fix: the chain sees every method again.
 */
const fastifySsrPlugin = fastifyPlugin(ssrPluginBody, {
  name: 'vitrify-fastify-ssr'
})

export { fastifySsrPlugin, renderHtml, loadSSRAssets }
export type FastifySsrPlugin = typeof fastifySsrPlugin
