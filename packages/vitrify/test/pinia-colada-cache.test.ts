import { expect, test } from 'vitest'
import { serializeColadaCache } from '../src/node/plugins/pinia/piniaColadaCache.js'

/**
 * A pending query entry serializes its data as `undefined`; JSON turns that into `null`, and
 * Pinia Colada's `hydrateQueryCache` treats `null` as settled success. The plugin must drop
 * pending entries before the JSON payload is written so the client starts them pending again.
 */
test('a pending query entry is dropped instead of becoming null data', () => {
  const cache = {
    caches: new Map([
      [
        '["pending"]',
        {
          state: { value: { data: undefined, error: null, status: 'pending' } },
          when: 0,
          meta: {}
        }
      ],
      [
        '["success"]',
        {
          state: { value: { data: { id: 1 }, error: null, status: 'success' } },
          when: 0,
          meta: {}
        }
      ],
      [
        '["null-answer"]',
        {
          state: { value: { data: null, error: null, status: 'success' } },
          when: 0,
          meta: {}
        }
      ]
    ])
  }

  const serialized = serializeColadaCache(
    cache as unknown as Parameters<typeof serializeColadaCache>[0]
  )
  const roundTripped = JSON.parse(JSON.stringify(serialized))

  expect(roundTripped['["pending"]']).toBeUndefined()
  expect(roundTripped['["success"]']).toEqual([{ id: 1 }, null, -1, {}])
  expect(roundTripped['["null-answer"]']).toEqual([null, null, -1, {}])
})
