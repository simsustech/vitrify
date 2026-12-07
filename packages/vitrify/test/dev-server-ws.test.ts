import { expect, test } from 'vitest'
import { planWebSocket } from '../src/node/bin/dev.js'

/**
 * A browser stores a certificate exception per origin (host:port), so a HMR socket on its own port is
 * a second origin serving the same self-signed certificate and stays refused until that port is
 * opened by hand. These assertions pin the arrangement that avoids it.
 */
test('a server handed down owns the socket', () => {
  expect(
    planWebSocket({ https: true, ssr: 'server', hasInheritedServer: true })
  ).toBe('inherit-server')
  expect(
    planWebSocket({ https: true, ssr: 'fastify', hasInheritedServer: true })
  ).toBe('inherit-server')
})

test("the fastify shape's own server opens no socket at all", () => {
  expect(
    planWebSocket({ https: true, ssr: 'fastify', hasInheritedServer: false })
  ).toBe('none')
  expect(
    planWebSocket({ https: false, ssr: 'fastify', hasInheritedServer: false })
  ).toBe('none')
})

test('https without an inherited server rides the main port, so one exception covers both', () => {
  expect(
    planWebSocket({ https: true, ssr: 'server', hasInheritedServer: false })
  ).toBe('ride-main-port')
  expect(
    planWebSocket({ https: true, ssr: undefined, hasInheritedServer: false })
  ).toBe('ride-main-port')
})

test('plain http keeps the side port, where a second origin costs nothing', () => {
  expect(
    planWebSocket({ https: false, ssr: 'server', hasInheritedServer: false })
  ).toBe('side-port')
})
