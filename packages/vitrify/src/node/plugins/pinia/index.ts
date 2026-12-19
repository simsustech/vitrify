import type {
  OnAppCreatedHook,
  OnAppRenderedHook
} from '../../vitrify-config.js'
import type { VitrifyPlugin } from '../index.js'

export type PiniaPluginOptions = {
  // Initialize Pinia Colada
  colada?: boolean
}

const piniaOnAppCreated: OnAppCreatedHook = async ({
  app,
  ctx,
  initialState,
  ssrContext
}) => {
  const { createPinia } = await import('pinia')
  const pinia = createPinia()
  ctx.pinia = pinia
  app.use(pinia)

  // SSR Client
  if (initialState?.pinia) pinia.state.value = initialState.pinia
  // SSR Server
  if (ssrContext) ssrContext.pinia = pinia
}

const piniaonAppRenderedHook: OnAppRenderedHook = async ({
  app,
  ssrContext
}) => {
  // SSR Server
  if (ssrContext?.initialState && ssrContext.pinia) {
    ssrContext.initialState.pinia = ssrContext.pinia.state.value
  }
}

const piniaColadaonAppCreated: OnAppCreatedHook = async ({
  app,
  ctx,
  initialState
}) => {
  if (ctx.pinia) {
    const { PiniaColada, hydrateQueryCache, useQueryCache } =
      await import('@pinia/colada')
    app.use(PiniaColada)

    if (initialState?.piniaColada) {
      app.runWithContext(() =>
        hydrateQueryCache(
          useQueryCache(ctx.pinia),
          initialState.piniaColada || {}
        )
      )
    }
  }
}

const piniaColadaonAppRenderedHook: OnAppRenderedHook = async ({
  app,
  ssrContext
}) => {
  // SSR Server
  if (ssrContext?.initialState && ssrContext.pinia) {
    const { useQueryCache, serializeQueryCache } = await import('@pinia/colada')

    // Delete to prevent Non-POJO error
    if (ssrContext.initialState.pinia?._pc_query) {
      delete ssrContext.initialState.pinia._pc_query
    }
    // This hook is stringified into the generated virtual entry, so it cannot call a module-level
    // helper: pending entries are dropped here before State json serialization turns undefined data
    // into null. Settled entries (including an explicit null) pass through unchanged.
    const serialized = app.runWithContext(() =>
      serializeQueryCache(useQueryCache(ssrContext.pinia))
    )
    for (const key of Object.keys(serialized)) {
      const entry = serialized[key]
      if (!Array.isArray(entry) || entry[0] !== undefined || entry[1]) continue
      delete serialized[key]
    }
    ssrContext.initialState.piniaColada = serialized
  }
}

export const PiniaPlugin: VitrifyPlugin<PiniaPluginOptions> = async ({
  ssr = false,
  pwa = false,
  options = {}
}) => {
  const onAppCreated = [piniaOnAppCreated]
  const onAppRendered = [piniaonAppRenderedHook]
  if (options.colada) {
    onAppCreated.push(piniaColadaonAppCreated)
    onAppRendered.push(piniaColadaonAppRenderedHook)
  }

  return {
    plugins: [],
    config: {
      vitrify: {
        hooks: {
          onAppCreated,
          onAppRendered
        }
      }
    }
  }
}
