import type { OnAppRenderedHook } from '../../vitrify-config.js'
import { useQueryCache } from '@pinia/colada'
import { serializeColadaCache } from './piniaColadaCache.js'

const piniaColadaonAppRenderedHook: OnAppRenderedHook = async ({
  app,
  ssrContext
}) => {
  // SSR Server
  if (ssrContext?.initialState && ssrContext.pinia) {
    // Delete to prevent Non-POJO error
    if (ssrContext.initialState.pinia?._pc_query) {
      delete ssrContext.initialState.pinia._pc_query
    }
    ssrContext.initialState.piniaColada = app.runWithContext(() =>
      serializeColadaCache(useQueryCache())
    )
  }
}

export default piniaColadaonAppRenderedHook
