import { serializeQueryCache } from '@pinia/colada'

/**
 * Serialize a Pinia Colada query cache for the JSON initial-state payload.
 *
 * A pending entry serializes as `[undefined, null, -1, {}]`, and `JSON.stringify` turns the
 * `undefined` data into `null`. `hydrateQueryCache` then reads a non-`undefined` initial data as
 * a successful empty value, so a query the server rendered as loading hydrates as success with
 * `null` and Vue reports a hydration mismatch (measured in a consumer: every disabled SSR query
 * on authenticated routes). Dropping pending entries lets the client create them fresh, still
 * pending, while settled entries (including an explicit `null` answer) round-trip unchanged.
 */
export const serializeColadaCache = (
  queryCache: Parameters<typeof serializeQueryCache>[0]
) => {
  const serialized = serializeQueryCache(queryCache)
  for (const key of Object.keys(serialized)) {
    const entry = serialized[key]
    if (!Array.isArray(entry) || entry[0] !== undefined || entry[1]) continue
    delete serialized[key]
  }
  return serialized
}
