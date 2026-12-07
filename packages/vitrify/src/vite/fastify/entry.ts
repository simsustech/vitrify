import type { FastifyInstance } from 'fastify'
import type { ViteDevServer } from 'vite'
import { hooks } from 'virtual:vitrify-hooks'
export { default as vitrifyConfig } from 'virtual:vitrify-config'

export const setup = async ({
  fastify,
  mode,
  vite,
  port
}: {
  fastify: FastifyInstance
  mode?: string
  vite?: ViteDevServer
  /** The port this fastify server will listen on, for a renderer that shares its socket. */
  port?: number
}) => {
  if (hooks.onSetup?.length) {
    for (const setup of hooks.onSetup) {
      // The dev server that is already running is handed down, so a hook that renders (the SSR
      // plugin) reuses it instead of creating a second one over the same app.
      await setup(fastify, { mode, vite, port })
    }
  }
  return fastify
}

export { hooks }
