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

const getFirstOpenPort = async (portNumber: number): Promise<number> => {
  if (!(await isPortReachable(portNumber, { host: 'localhost' }))) {
    return portNumber
  }
  return getFirstOpenPort(portNumber + 1)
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
  base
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
}) {
  const { getAppDir, getCliDir, getCliViteDir, getCwd } =
    await import('../app-urls.js')

  if (!appDir) appDir = getAppDir()
  let config: InlineConfig | ResolvedConfig = {}
  let ssrMode: 'server' | 'fastify' | undefined
  if (ssr === 'ssr') ssrMode = 'server'
  if (ssr === 'fastify') ssrMode = 'fastify'

  const wsPort = await getFirstOpenPort(24678)

  const configBase = await baseConfig({
    framework,
    ssr: ssrMode,
    command: 'dev',
    mode: 'development',
    appDir,
    publicDir,
    base
  })
  config = await resolveConfig(
    {
      ...configBase,
      server: {
        ...configBase.server,
        host,
        port,
        // An app that overrides `server.hmr` gets it: a dev server behind a proxy (a review session
        // on the app's own origin) cannot reach a second port, because the proxy only publishes one.
        // Vite can carry the socket on the main port, so that is the app's call to make. When the app
        // says nothing the separate ws port stands, so nothing changes for the ordinary case.
        hmr: {
          protocol: configBase.server?.https ? 'wss' : 'ws',
          port: wsPort,
          clientPort: wsPort,
          ...((configBase.server?.hmr as Record<string, unknown>) ?? {})
        }
      }
    },
    'serve'
  )

  if (config.server?.https) {
    exitLogs.push(
      `[warning] HTTPS mode enabled. Visit https://{hostname}:${wsPort} to enable a security exception for HMR.`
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
      hmr: {
        protocol: config.server?.https ? 'wss' : 'ws',
        port: wsPort
      }
    }
  })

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
      await setup({
        fastify: app
      })
    }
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
    // `fastify-ssr-plugin` mounts it for the `-m ssr` shape; this covers the fastify shape, with the
    // same `middie` bridge (idempotent: `'use' in app` means it is already registered).
    if (!('use' in app)) {
      const middie = (await import('@fastify/middie')).default
      // @ts-expect-error middie decorates `use` at runtime
      await app.register(middie)
    }
    ;(app as any).use(vite.middlewares)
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
