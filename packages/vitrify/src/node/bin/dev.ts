import {
  type LogLevel,
  type InlineConfig,
  type ViteDevServer,
  resolveConfig,
  ResolvedConfig,
  RunnableDevEnvironment
} from 'vite'
import { baseConfig } from '../index.js'
import type { Server } from 'net'
import fastify from 'fastify'
import type { FastifyServerOptions } from 'fastify'
import { fastifySsrPlugin } from '../frameworks/vue/fastify-ssr-plugin.js'
import type {
  OnTemplateRenderedHook,
  OnAppRenderedHook,
  VitrifyConfig
} from '../vitrify-config.js'
import isPortReachable from 'is-port-reachable'
import { exitLogs } from '../helpers/logger.js'
import { fileURLToPath } from 'url'
import type { FastifyInstance } from 'fastify'

declare module 'vite' {
  interface ViteDevServer {
    fastifyRestart: () => Promise<void>
  }
}

/**
 * How the HMR socket should be reached. Kept pure and exported so the decision is testable without
 * booting a server: getting this wrong is invisible until a browser refuses the socket.
 *
 * A browser stores a certificate exception per origin (host:port), so a socket on its own port is a
 * second origin serving the same self-signed certificate — it stays refused until that port is
 * opened by hand. Under HTTPS the socket therefore rides the port the page came from.
 */
export function planWebSocket({
  https,
  ssr,
  hasInheritedServer
}: {
  https: boolean
  ssr?: 'server' | 'fastify'
  hasInheritedServer: boolean
}): 'inherit-server' | 'none' | 'ride-main-port' | 'side-port' {
  // A server handed down (the SSR renderer in the fastify shape) owns the socket; it rides it.
  if (hasInheritedServer) return 'inherit-server'
  // In the fastify shape this process's own server mounts no chain, so it opens no socket.
  if (ssr === 'fastify') return 'none'
  if (https) return 'ride-main-port'
  return 'side-port'
}

const getFirstOpenPort = async (portNumber: number): Promise<number> => {
  if (!(await isPortReachable(portNumber, { host: 'localhost' }))) {
    return portNumber
  }
  return getFirstOpenPort(portNumber + 1)
}

/**
 * Every dev server this helper creates, in this process.
 *
 * A full-stack dev server is two Vites: the one serving the app, and the one a framework plugin
 * starts for the document it renders. Only the second carries the app's own plugins, so a plugin that
 * needs telling when the fastify server listened (the review plugin writes its session record) is
 * unreachable from the code path that knows the port — it walks this process's dev server instead.
 */
const devServers = new Set<any>()

/** Tell every dev server's plugins that a server bound a port. Never a throw: one plugin's gap
 *  must not take a dev server down. */
export function announceDevServers(address: { port: number } | null): void {
  if (!address) return
  for (const devServer of devServers) {
    for (const plugin of devServer?.config?.plugins ?? []) {
      try {
        ;(plugin as any)?.announceSession?.(address)
      } catch {
        /* a plugin's announcement is its own business */
      }
    }
  }
}

export async function createVitrifyDevServer({
  port = 3000,
  logLevel = 'info',
  // mode = 'csr',
  ssr,
  framework = 'vue',
  host,
  appDir,
  publicDir,
  base,
  wsServer,
  wsPort: wsPortOverride
}: {
  port?: number
  logLevel?: LogLevel
  // mode?: 'csr' | 'ssr' | 'fastify'
  ssr?: 'ssr' | 'fastify'
  framework?: 'vue'
  host?: string
  appDir?: URL
  publicDir?: URL
  base?: string
  wsServer?: import('http').Server
  wsPort?: number
}) {
  const { getAppDir, getCliDir, getCliViteDir, getCwd } =
    await import('../app-urls.js')

  if (!appDir) appDir = getAppDir()
  let config: InlineConfig | ResolvedConfig = {}
  let ssrMode: 'server' | 'fastify' | undefined
  if (ssr === 'ssr') ssrMode = 'server'
  if (ssr === 'fastify') ssrMode = 'fastify'

  // In the fastify shape the SSR plugin starts the Vite that renders the document, and that Vite
  // carries the HMR socket on fastify's port (`ws.server`). Opening a side port here as well would
  // create a SECOND TLS origin on this host: it serves the same self-signed certificate, but a
  // browser's certificate exception is scoped per origin (host:port), so the socket would stay
  // refused until someone visited that port by hand. One origin, one exception.

  const configBase = await baseConfig({
    framework,
    ssr: ssrMode,
    command: 'dev',
    mode: 'development',
    appDir,
    publicDir,
    base
  })
  const wsPlan = planWebSocket({
    https: !!configBase.server?.https,
    ssr: ssrMode,
    hasInheritedServer: !!wsServer
  })
  const wsPort =
    wsPlan === 'side-port' ? await getFirstOpenPort(24678) : undefined

  const wsServerConfig: Record<string, unknown> = (() => {
    if (wsPlan === 'inherit-server')
      // The renderer: the socket rides the server handed down.
      return {
        ws: {
          server: wsServer,
          ...(wsPortOverride ? { clientPort: wsPortOverride } : {}),
          ...((configBase.server?.ws as Record<string, unknown>) ?? {})
        }
      }
    if (wsPlan === 'none') return { ws: false }
    if (wsPlan === 'ride-main-port')
      // HTTPS without a handed-down server: ride the main HTTP server, no side port.
      return {
        ws: { ...((configBase.server?.ws as Record<string, unknown>) ?? {}) },
        hmr: {
          protocol: 'wss',
          clientPort: port,
          ...((configBase.server?.hmr as Record<string, unknown>) ?? {})
        }
      }
    return {
      hmr: {
        protocol: configBase.server?.https ? 'wss' : 'ws',
        port: wsPort,
        clientPort: wsPort,
        ...((configBase.server?.hmr as Record<string, unknown>) ?? {})
      }
    }
  })()

  config = await resolveConfig(
    {
      ...configBase,
      server: {
        ...configBase.server,
        host,
        port,
        // The socket arrangement is decided once, by `planWebSocket`, above.
        ...(wsServerConfig as Record<string, unknown>)
      }
    },
    'serve'
  )

  if (config.server?.https) {
    exitLogs.push(
      wsPlan !== 'side-port'
        ? // The socket rides the main port in this shape, so the exception for that origin already
          // covers HMR; there is no second origin to visit.
          `[warning] HTTPS mode enabled with a self-signed certificate. Open the dev server URL and accept the certificate once; the HMR socket uses the same origin.`
        : `[warning] HTTPS mode enabled. Visit https://{hostname}:${wsPort} to enable a security exception for HMR.`
    )
  }

  const vitrifyDevServer = await (
    await import('vite')
  ).createServer({
    // @ts-expect-error configFile is defined more than once
    configFile: false,
    ...config,
    logLevel,
    define: {
      ...config.define,
      __HOST__: `'${host}'`
    },
    server: {
      ...config.server,
      host,
      port,
      // `config.server` above already resolved the socket arrangement (and the port it should ride),
      // so nothing is decided a second time here: re-deriving it is how the side port kept coming
      // back after the resolved config had stopped asking for it. `ws.server` with no `port` keeps
      // Vite off a side listener; `hmr` is left alone so the resolved client port stands.
      ...(wsPlan === 'none' ? { ws: false } : {})
    }
  })

  devServers.add(vitrifyDevServer)
  return vitrifyDevServer
}

export async function createServer({
  port = 3000,
  logLevel = 'info',
  // mode = 'csr',
  ssr,
  framework = 'vue',
  host,
  appDir,
  publicDir,
  vite
}: {
  port?: number
  logLevel?: LogLevel
  // mode?: 'csr' | 'ssr' | 'fastify'
  ssr?: 'ssr' | 'fastify'
  framework?: 'vue'
  host?: string
  appDir?: URL
  publicDir?: URL
  vite?: ViteDevServer
}) {
  const { getAppDir, getCliDir, getCliViteDir, getCwd } =
    await import('../app-urls.js')

  appDir = appDir || getAppDir()
  const cliDir = getCliDir()

  if (!vite) {
    vite = await createVitrifyDevServer({
      port,
      logLevel,
      ssr,
      framework,
      host,
      appDir,
      publicDir
    })
  }

  let setup
  let app: FastifyInstance | undefined
  let server: Server
  let onTemplateRendered: OnTemplateRenderedHook[]
  let onAppRendered: OnAppRenderedHook[]
  let vitrifyConfig: VitrifyConfig

  console.log(`Development mode: ${ssr ? ssr : 'csr'}`)
  if (ssr) {
    const entryUrl =
      ssr === 'fastify'
        ? fileURLToPath(new URL('src/vite/fastify/entry.ts', cliDir))
        : fileURLToPath(new URL(`src/vite/${framework}/ssr/app.ts`, cliDir))

    const environment = vite.environments.ssr as RunnableDevEnvironment
    ;({
      setup,
      hooks: { onTemplateRendered, onAppRendered },
      vitrifyConfig
    } = await environment.runner.import(entryUrl))

    app = fastify({
      logger: {
        transport: {
          target: '@fastify/one-line-logger'
        },
        level: process.env.DEBUG
          ? 'debug'
          : process.env.PINO_LOG_LEVEL || 'info'
      },
      forceCloseConnections: true,
      https: vite.config.server.https,
      ...vitrifyConfig.vitrify?.ssr?.fastify
    } as FastifyServerOptions)
    if (process.env) process.env.MODE = 'development'
    if (setup) {
      // The mode is the dev server's own fact, so it is passed rather than re-derived downstream:
      // an app's setup hook registers the SSR plugin, and that plugin needs to know which branch it
      // is in (`import.meta.env` is undefined in a Node runtime module and answered production).
      await setup({
        fastify: app,
        mode: 'development',
        port: Number(port || 3000),
        // The server this process already runs. Handing it down is what keeps the SSR plugin from
        // starting a second Vite over the same app: two servers meant two plugin chains, and the one
        // rendering the document did not have the review capture in it.
        vite
      })
    }
    // `-m fastify` renders through its own app, which already owns `/*` — registering this plugin
    // there collides with that route (`Method 'GET' already declared`). The capture script reaches
    // the fastify shape another way (see the review plugin's html transform).
    if (ssr === 'ssr') {
      await app.register(fastifySsrPlugin, {
        appDir,
        mode: 'development',
        onTemplateRendered,
        onAppRendered,
        host
      })
    }
    // Vite's own middleware chain has to run on the server that actually listens. In `-m fastify`
    // the app IS that server, but nothing mounted `vite.middlewares`, so every route a Vite plugin
    // registers with `configureServer` answered 404 — including a review API mounted that way.
    // In the fastify shape the setup hook already mounted the chain that matters: the SSR plugin
    // starts a Vite rooted at the app package and mounts its middlewares, and `@fastify/middie`
    // defaults to the `onRequest` hook, so that chain answers before any fastify route. Mounting
    // this server's chain as well split one page across two module graphs — the document's modules
    // came from the renderer, `/@vite/client` came from here — so the HMR socket connected to a
    // server that had never served the page and a live edit reached nothing. One chain only.
    if (ssr !== 'fastify' || !setup) {
      if (!('use' in app)) {
        const middie = (await import('@fastify/middie')).default
        // @ts-expect-error middie decorates `use` at runtime
        await app.register(middie)
      }
      ;(app as any).use(vite.middlewares)
    }
    await app.listen({
      port: Number(port || 3000),
      host
    })
    // Vite's own httpServer never listened here, so anything waiting on its 'listening' event —
    // a review plugin writing its session record, for one — has to be told now that the real port
    // exists. Without this the journal has no session.json and no client can find the API.
    // The address comes from the server that actually listened, not from Vite's (absent here).
    const bound = app.server.address()
    if (bound && typeof bound === 'object') {
      for (const plugin of vite.config.plugins) {
        ;(plugin as any)?.announceSession?.(bound)
      }
      // The second Vite — the one a framework plugin starts for the document, and the only one
      // carrying the app's own plugins — is not in this list. It is reachable through the helper
      // that created it, and a plugin mounted there (a review API on the app's config) needs the
      // port just as much: without it the journal has no session record to discover it by.
      announceDevServers({ port: bound.port })
    }
    server = app.server

    if (ssr === 'fastify') {
      vite.fastifyRestart = async function () {
        if (vite && app) {
          await app.ready()
          await app.close()
          ;({ app, server, vite } = await createServer({
            ssr: 'fastify',
            host: host,
            port,
            appDir,
            publicDir,
            vite
          }))
        }
      }
    }
  } else {
    server = (await vite.listen()).httpServer as Server
  }
  return { app, server, config: vite.config, vite }
}
