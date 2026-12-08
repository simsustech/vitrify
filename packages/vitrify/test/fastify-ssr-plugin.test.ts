import { expect, test } from 'vitest'
import Fastify from 'fastify'
import fastifyPlugin from 'fastify-plugin'
import middie from '@fastify/middie'
import { fastifySsrPlugin } from '../src/node/frameworks/vue/fastify-ssr-plugin.js'

/**
 * `fastify register()` opens an encapsulated context, and every hook a plugin adds lives inside it.
 * `@fastify/middie` adds exactly one: an `onRequest` hook, which is how a Vite middleware chain gets
 * to answer on a fastify server at all.
 *
 * Scoped, that hook only runs for routes registered in the same scope. This plugin registers one,
 * `GET <base>/*`, so the chain answered GET and nothing else: every `POST` matched no route, so
 * fastify answered 404 before consulting the middie chain. A review plugin mounted as a Vite
 * middleware could read `GET /state` and could not accept a single `POST /note` — measured on the
 * petboarding `-m fastify` dev server, and reproduced in the control below.
 *
 * A root-level `onRequest` hook does run for unmatched routes, so `fastify-plugin` (which skips
 * encapsulation) is the whole fix.
 */

test('control: a plain registered plugin loses POST to the router', async () => {
  const app = Fastify()
  const chainCalls: string[] = []
  await app.register(async (scoped) => {
    await scoped.register(middie)
    scoped.use((req, _res, next) => {
      chainCalls.push(`${req.method} ${req.url}`)
      next()
    })
    scoped.get('/*', async () => 'document')
  })
  await app.listen({ port: 0, host: '127.0.0.1' })
  const { port } = app.server.address() as { port: number }
  try {
    await fetch(`http://127.0.0.1:${port}/probe`, { method: 'GET' })
    const post = await fetch(`http://127.0.0.1:${port}/probe`, {
      method: 'POST'
    })
    expect(post.status).toBe(404)
    // The middleware never saw the POST - which is the bug, not a routing preference.
    expect(chainCalls).toEqual(['GET /probe'])
  } finally {
    await app.close()
  }
})

test('fastify-plugin makes the same chain answer every method', async () => {
  const app = Fastify()
  const chainCalls: string[] = []
  await app.register(
    fastifyPlugin(
      async (scoped) => {
        await scoped.register(middie)
        scoped.use((req, _res, next) => {
          chainCalls.push(`${req.method} ${req.url}`)
          next()
        })
        scoped.get('/*', async () => 'document')
      },
      { name: 'control-with-fastify-plugin' }
    )
  )
  await app.listen({ port: 0, host: '127.0.0.1' })
  const { port } = app.server.address() as { port: number }
  try {
    const post = await fetch(`http://127.0.0.1:${port}/probe`, {
      method: 'POST'
    })
    expect(chainCalls).toContain('POST /probe')
    // Still 404 because nothing answered it - but it reached the chain, which is the claim.
    expect(post.status).toBe(404)
  } finally {
    await app.close()
  }
})

test('the SSR plugin does not encapsulate, so its middleware chain sees POST', () => {
  // The pin. If anyone drops the `fastify-plugin` wrapper, the review plugin's write side
  // (POST /note, /round, /decision, …) silently stops reaching Vite on the `-m fastify` shape again.
  const skipOverride = Symbol.for('skip-override')
  expect(
    (fastifySsrPlugin as unknown as Record<symbol, unknown>)[skipOverride]
  ).toBe(true)
  expect(
    (fastifySsrPlugin as unknown as Record<symbol, unknown>)[
      Symbol.for('fastify.display-name')
    ]
  ).toBe('vitrify-fastify-ssr')
})
