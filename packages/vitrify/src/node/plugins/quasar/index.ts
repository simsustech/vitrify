import { fileURLToPath } from 'url'
import type {
  OnAppMountedHook,
  OnTemplateRenderedHook,
  VitrifyConfig,
  OnAppCreatedHook
} from '../../vitrify-config.js'
import { autoDarkScript } from './dark-mode.js'
import { postHydrationHook } from './post-hydration.js'
import type { VitrifyPlugin } from '../index.js'
import { findDepPkgJsonPath } from 'vitefu'
import {
  type QuasarComponents,
  type QuasarDirectives,
  type QuasarIconSets,
  type QuasarPlugins,
  type GlobalQuasarIconMapFn,
  type QuasarIconSet,
  type QuasarPluginOptions as QuasarSdkOptions
} from 'quasar'
import type { QuasarFonts } from '@quasar/extras'
import { QuasarResolver } from 'unplugin-vue-components/resolvers'

export interface QuasarPluginOptions {
  /**
   * Call `$q.onSSRHydrated()` yourself instead of letting vitrify fire it.
   *
   * Same name and same meaning as Quasar CLI's `ssr.manualPostHydrationTrigger`: `true` means the
   * app owns the moment the client takes over, and vitrify will not fire it. The default `false`
   * means vitrify does, from `RootComponent` after that wrapper's `onMounted` — one frame on, so
   * it lands after the paint that hydrates.
   *
   * Setting `true` is for a tree whose first screen-dependent render happens later than that, e.g.
   * a Suspense boundary around an async route component; the app then calls the hook from the
   * boundary's `@resolve`. Until that render, `$q.screen` holds the server's placeholder (`xs`,
   * 0x0), and `QLayout` binds `min-height` from it as an inline style.
   */
  manualPostHydrationTrigger?: boolean
  framework: {
    components?: (keyof QuasarComponents)[]
    directives?: (keyof QuasarDirectives)[]
    plugins?: (keyof QuasarPlugins)[]
    lang?: string
    iconSet?: QuasarIconSets | QuasarIconSet
    iconMapFn?: GlobalQuasarIconMapFn
    /**
     * Quasar's own runtime configuration (`QuasarUIConfiguration`) — `dark`,
     * `notify`, `loading`, `brand`, and every plugin default.
     *
     * It was not reachable before, which is why a site could not follow the
     * operating system's colour scheme. `dark: 'auto'` in particular is not a
     * client-only detail: Quasar's **server** build reads this value, writes
     * `body--light`/`body--dark` into the prerendered HTML and marks the body
     * `data-dark-auto`, and its client build then applies `prefers-color-scheme`
     * after hydration. Setting the class from a component instead fights the
     * prerender and flashes.
     */
    config?: QuasarSdkOptions['config']
  }
  extras?: (QuasarIconSets | QuasarFonts)[]
  disableSass?: boolean
}

export const injectSsrContext: OnTemplateRenderedHook = ({
  html,
  ssrContext
}) => {
  const headTags = ssrContext?._meta.headTags || ''

  // The SSR-collected head tags are authoritative for the document title.
  // vitrify's `productName` handling injects a <title> when the document has
  // none (`addOrReplaceTitle`), and Quasar's Meta plugin injects the per-page
  // title — so without dropping the pre-existing one the built page carries two
  // <title> tags, and a crawler picks arbitrarily between them. Only the title is
  // dropped; every other existing head tag is left alone.
  //
  // A `<title>` that only appears inside an HTML comment is documentation, not a
  // title. Matching it also swallowed the comment's terminator, so everything
  // after it — the module script, the stylesheets, the modulepreloads — stayed
  // inside an unterminated comment and the page rendered blank. Consume comments
  // first so the callback can hand them back untouched.
  const withAuthoritativeTitle = /<title[\s>]/i.test(headTags)
    ? html.replace(
        /<!--[\s\S]*?-->|<title\b[^>]*>[\s\S]*?<\/title>/gi,
        (match) => (match.startsWith('<!--') ? match : '')
      )
    : html

  return withAuthoritativeTitle
    .replace(/(<html[^>]*)(>)/i, (found, start, end) => {
      let matches

      matches = found.match(/\sdir\s*=\s*['"]([^'"]*)['"]/i)
      if (matches) {
        start = start.replace(matches[0], '')
      }

      matches = found.match(/\slang\s*=\s*['"]([^'"]*)['"]/i)
      if (matches) {
        start = start.replace(matches[0], '')
      }

      return `${start} ${ssrContext?._meta.htmlAttrs || ''} ${end}`
    })
    .replace(
      /(<\/head>)/i,
      (_, tag) =>
        // Inject at the END of <head>, not right after its opening tag, so the
        // document's own <meta charset> stays inside the first 1 KiB (the
        // Lighthouse `charset` audit fails otherwise).
        `${headTags}${ssrContext?._meta.resourceStyles || ''}${
          ssrContext?._meta.endingHeadTags || ''
        }${tag}`
    )
    .replace(/(<body[^>]*)(>)/i, (found, start, end) => {
      let classes = ssrContext?._meta.bodyClasses || ''

      const matches = found.match(/\sclass\s*=\s*['"]([^'"]*)['"]/i)

      if (matches) {
        if (matches[1].length > 0) {
          classes += ` ${matches[1]}`
        }
        start = start.replace(matches[0], '')
      }

      return `${start} class="${classes.trim()}" ${
        ssrContext?._meta.bodyAttrs || ''
      }${end}${ssrContext?._meta.bodyTags || ''}`
    })
}

export const QuasarPlugin: VitrifyPlugin<QuasarPluginOptions> = async ({
  ssr = false,
  pwa = false,
  options
}) => {
  let plugins: string[] = []
  const quasarConf: QuasarPluginOptions = options
  return {
    plugins: [
      {
        name: 'vite-plugin-quasar-transform',
        enforce: 'pre',
        transform: (code, id, options) => {
          code = code
            .replaceAll('__QUASAR_SSR__', ssr ? 'true' : 'false')
            .replaceAll(
              '__QUASAR_SSR_SERVER__',
              ssr ? '(import.meta.env.SSR === true)' : 'false'
            )
            .replaceAll(
              '__QUASAR_SSR_CLIENT__',
              ssr ? '(import.meta.env.SSR === false)' : 'false'
            )
            .replaceAll(
              '__QUASAR_SSR_PWA__',
              ssr && pwa ? '(import.meta.env.SSR === false)' : 'false'
            )

          return code
        }
      },
      {
        name: 'vite-plugin-quasar-setup',
        enforce: 'pre',
        config: async (config: VitrifyConfig, env): Promise<VitrifyConfig> => {
          const { vitrify: { urls } = {} } = config

          // if (quasar) quasarConf = quasar
          if (!quasarConf.framework.lang && config.vitrify?.lang)
            quasarConf.framework.lang = config.vitrify.lang

          const globalCss = quasarConf?.extras?.map(
            (extra) => `@quasar/extras/${extra}/${extra}.css`
          )

          const localPackages = ['@quasar/extras', 'quasar']
          // const localPackages: string[] = []
          await (async () => {
            for (const val of localPackages) {
              const pkgDir = await findDepPkgJsonPath(
                val,
                fileURLToPath(config.vitrify!.urls!.app!)
              )
              if (pkgDir) urls!.packages![val] = new URL(`file://${pkgDir}`)
            }
          })()

          // See `postHydrationHook`: the hand-over is scheduled after the paint, and an app that
          // owns the timing (`manualPostHydrationTrigger`) gets none at all.
          const handOver = postHydrationHook(quasarConf)
          const onAppMountedHooks: OnAppMountedHook[] = handOver
            ? [handOver]
            : []

          const onAppCreatedHooks: OnAppCreatedHook[] = [
            async ({ app, ssrContext, staticImports }) => {
              // @ts-expect-error undefined
              const quasarPlugins = await import('virtual:quasar-plugins')
              // @ts-expect-error undefined
              const directives = await import('virtual:quasar-directives')
              // @ts-expect-error undefined
              const { default: lang } = await import('virtual:quasar-lang')
              const { default: iconSet } = await import(
                // @ts-expect-error undefined
                'virtual:quasar-iconSet'
              )
              const { default: iconMapFn } = await import(
                // @ts-expect-error undefined
                'virtual:quasar-iconMapFn'
              )
              const { default: config } = await import(
                // @ts-expect-error undefined
                'virtual:quasar-config'
              )

              const { installQuasar } = await import(
                // @ts-expect-error undefined
                'virtual:quasar'
              )

              app.use(
                installQuasar,
                {
                  plugins: quasarPlugins,
                  directives,
                  lang,
                  iconSet,
                  // The site's own Quasar configuration first (dark mode, plugin
                  // defaults), then the icon map the plugin supplies — a site
                  // cannot override that, and spreading it last would let one
                  // accidentally.
                  config: {
                    ...config,
                    iconMapFn
                  }
                },
                ssrContext
              )
            }
          ]

          /**
           * Importing package.json is problematic
           */
          const version = '?'

          /**
           * All components should have been auto-imported
           */
          if (quasarConf?.framework?.plugins) {
            if (!quasarConf.framework) quasarConf.framework = {}
            quasarConf.framework.plugins = [
              ...new Set(quasarConf.framework.plugins)
            ]
            plugins = quasarConf?.framework.plugins
          }

          return {
            vitrify: {
              urls,
              globalCss,
              staticImports: {
                // quasar: ['Quasar']
              },
              hooks: {
                onAppCreated: onAppCreatedHooks,
                onAppMounted: onAppMountedHooks,
                onTemplateRendered: [injectSsrContext]
              },
              sass: quasarConf.disableSass
                ? undefined
                : {
                    global: ['quasar/src/css/index.sass']
                  }
            },
            resolve: {
              alias: [
                {
                  find: 'quasar/src/',
                  replacement: fileURLToPath(
                    new URL('./src/', config.vitrify!.urls!.packages!.quasar)
                  )
                }
              ]
            },
            optimizeDeps: {
              // Quasar's modules carry the SSR constants (`__QUASAR_SSR_SERVER__` and friends), which
              // this plugin substitutes per environment. A prebundled copy is built once, for the
              // client, and the SSR runner then evaluates the client flavour of `install-quasar`:
              // the server never enters its SSR branch, so `ssrContext._meta` stays empty and the
              // document is served without `data-server-rendered` or Quasar's `#qmeta-init` — the
              // two facts its client half reads to know it is hydrating a server-rendered page.
              // `exclude` (not `include`) is what keeps them environment-local; `ssr.noExternal`
              // then makes the SSR environment process them with the same transform.
              exclude: [
                'quasar',
                'quasar/src/components.js',
                'quasar/src/plugins.js',
                'quasar/src/directives.js',
                'quasar/src/composables.js',
                'quasar/src/utils.js',
                'quasar/src/install-quasar.js'
              ]
            },
            define: {
              __DEV__: process.env.NODE_ENV !== 'production' || true,
              __QUASAR_VERSION__: `'${version}'`
            },
            ssr: {
              noExternal: ['quasar']
            }
          }
        }
      },
      /*
       * `dark: 'auto'` is decided before the first paint.
       *
       * Quasar applies it in the Dark plugin, which runs when the app boots; a
       * prerendered page can only carry the class the build produced, so a
       * visitor whose OS is dark saw the light theme until then — a second of
       * it once `deferHydration` moved the boot after the paint. See
       * `autoDarkScript()`.
       */
      {
        name: 'quasar-dark-mode-before-paint',
        enforce: 'post',
        transformIndexHtml: {
          order: 'post',
          handler: (html) => {
            const script = autoDarkScript(quasarConf.framework.config)

            if (!script) return html
            if (html.includes('prefers-color-scheme')) return html

            return html.replace(/<body([^>]*)>/i, (tag) => tag + script)
          }
        }
      },
      {
        name: 'quasar-virtual-modules',
        enforce: 'pre',
        config: async (config, env) => ({
          resolve: {
            alias: [
              {
                find: new RegExp('^quasar$'),
                replacement: 'virtual:quasar'
              }
              // { find: new RegExp('^quasar$'), replacement: 'virtual:quasar' }
            ]
          }
        }),
        resolveId(id) {
          switch (id) {
            case 'virtual:quasar-plugins':
              return 'virtual:quasar-plugins'
            case 'virtual:quasar-directives':
              return 'virtual:quasar-directives'
            case 'virtual:quasar-lang':
              return 'virtual:quasar-lang'
            case 'virtual:quasar-iconSet':
              return 'virtual:quasar-iconSet'
            case 'virtual:quasar-iconMapFn':
              return 'virtual:quasar-iconMapFn'
            case 'virtual:quasar-config':
              return 'virtual:quasar-config'
            case 'virtual:quasar':
              return { id: 'virtual:quasar', moduleSideEffects: false }
            default:
              return
          }
        },
        load(id) {
          if (id === 'virtual:quasar-plugins') {
            return `export { ${plugins.join(',')} } from 'quasar'`
          } else if (id === 'virtual:quasar-directives') {
            return `export * from 'quasar/src/directives.js'`
          } else if (id === 'virtual:quasar-lang') {
            return `import lang from 'quasar/lang/${
              quasarConf?.framework?.lang || 'en-US'
            }';
          export default lang`
          } else if (id === 'virtual:quasar-iconSet') {
            return `${
              typeof quasarConf.framework.iconSet === 'string'
                ? `import iconSet from 'quasar/icon-set/${
                    quasarConf?.framework.iconSet || 'material-icons'
                  }';
          export default iconSet`
                : `export default ${
                    quasarConf.framework.iconSet
                      ? JSON.stringify(quasarConf.framework.iconSet)
                      : null
                  }`
            }`
          } else if (id === 'virtual:quasar-iconMapFn') {
            return `export default ${
              quasarConf?.framework.iconMapFn?.toString() ?? null
            }`
          } else if (id === 'virtual:quasar-config') {
            // Serialised, because the app-created hook that consumes it is
            // itself stringified into a generated module: a hook cannot close
            // over anything in this file, so the value has to arrive the same
            // way the icon set and the plugins do — as a module.
            return `export default ${JSON.stringify(
              quasarConf.framework.config ?? {}
            )}`
          } else if (id === 'virtual:quasar') {
            return `export * from 'quasar/src/plugins.js';
          export * from 'quasar/src/components.js';
          export * from 'quasar/src/composables.js';
          export * from 'quasar/src/directives.js';
          export * from 'quasar/src/utils.js';
          export * from 'quasar/src/composables.js';
          export { default as installQuasar } from 'quasar/src/install-quasar.js'`
          }
          return null
        }
      }
    ],
    config: {
      vitrify: {
        unpluginVueComponents: {
          resolvers: [QuasarResolver()]
        }
      }
    }
  }
}
