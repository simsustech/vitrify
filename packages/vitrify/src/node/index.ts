import vuePlugin from '@vitejs/plugin-vue'
import { deferEntryScript } from './helpers/defer-entry.js'
import { setVitrifyOptions } from './loaded-options.js'
import type {
  Alias,
  InlineConfig,
  Plugin,
  UserConfig as ViteUserConfig
} from 'vite'
import { findDepPkgJsonPath } from 'vitefu'
import { mergeConfig } from 'vite'
import { transform } from 'rolldown/utils'
import fs from 'fs'
import { readFileSync } from 'fs'
import { builtinModules } from 'node:module'
import { visualizer } from 'rollup-plugin-visualizer'
/**
 * Paths a dev server should not restart for: a run's artefacts, not the app.
 *
 * Exported so the rule is testable without a dev server: the failure it prevents is a restart in
 * the middle of a run, which is exactly the state a unit test cannot reproduce.
 */
export const RUN_ARTEFACT_SEGMENTS = [
  'playwright-report',
  'test-results',
  '.review',
  'coverage',
  '.auth',
  'pw-report',
  'pw-results'
]

export function isRunArtefact(file: string): boolean {
  if (!file) return false
  const path = file.split('\\').join('/')
  for (const segment of RUN_ARTEFACT_SEGMENTS) {
    if (path.includes(`/${segment}/`) || path.endsWith(`/${segment}`))
      return true
  }
  // A generated report sits beside the code, not inside a directory.
  return /\/(test-results|playwright-report)[^/]*\.(json|html|xml)$/.test(path)
}

import { fileURLToPath } from 'url'
import type {
  StaticImports,
  OnAppMountedHook,
  VitrifyConfig,
  VitrifyConfigAsync,
  VitrifyCommands,
  VitrifyModes,
  VitrifyUIFrameworks,
  VitrifySSRModes,
  OnAppRenderedHook,
  OnSetupHookFile,
  OnAppCreatedHook,
  OnTemplateRenderedHook,
  OnAppCreatedHookFile,
  OnAppRenderedHookFile,
  OnTemplateRenderedHookFile,
  OnAppMountedHookFile
} from './vitrify-config.js'
import type { VitrifyContext } from './bin/run.js'
import type { VitrifyPlugin } from './plugins/index.js'
import { resolve } from './app-urls.js'
import {
  addOrReplaceTitle,
  appendToBody,
  appendToHead
} from './helpers/utils.js'
import { analyticsTags } from './helpers/analytics.js'
import Components from 'unplugin-vue-components/vite'
import { VitePWA } from 'vite-plugin-pwa'
import UnoCSS from 'unocss/vite'
import { searchForWorkspaceRoot } from 'vite'
import { CodeSplittingGroup, RolldownOptions } from 'rolldown'

const internalServerModules = [
  'util',
  'vitrify',
  'vitrify/dev',
  'vite',
  'fastify',
  '@fastify/static',
  '@fastify/middie',
  '@fastify',
  'node',
  'beasties',
  'node-fetch',
  'ws',
  'abort-controller'
]

const manualChunkNames = [
  'prerender',
  'fastify-ssr-plugin',
  'fastify-csr-plugin',
  'server',
  'entry-server'
]

const moduleChunks: Record<string, string[]> = {
  vue: ['node_modules/vue/'],
  vueRuntimeDom: ['@vue/runtime-dom'],
  vueRuntimeCore: ['@vue/runtime-core'],
  vueReactivity: ['@vue/reactivity'],
  vueShared: ['@vue/shared'],
  vueServerRenderer: ['@vue/server-renderer'],
  vueCompiler: ['@vue/compiler'],
  // nostics is vue-router's diagnostics reporter; grouping it with the router keeps it out of the
  // vendor chunk, which the router imports — the split pair is an ESM cycle that fails at server
  // import (`an is not a function`).
  vueRouter: ['vue-router', 'nostics'],
  // pinia in its own chunk. Precise package-boundary patterns (not '/pinia/')
  // so pnpm's directory hashes (e.g. ..._@pinia+colada@1.4.2_pinia@4.0.3_...)
  // don't drag unrelated modules (vitrify's main.ts, the uno.css entry) in.
  pinia: ['(^|[\\\\/])pinia([\\\\/@]|$)', '(^|[\\\\/])@pinia([\\\\/@]|$)'],
  vueuse: ['@vueuse', 'perfect-debounce', 'hookable'],
  vueDevtools: ['@vue/devtools'],
  quasar: ['(^|[\\\\/])quasar([\\\\/@]|$)'],
  atQuasar: ['@quasar'],
  unocss: [
    // UnoCSS runtime + presets + the uno.css virtual entry land in one chunk,
    // so the generated CSS is emitted as unocss-*.css instead of leaking into
    // whatever chunk happens to import the entry (previously pinia).
    '(^|[\\\\/])unocss([\\\\/@]|$)',
    '(^|[\\\\/])@unocss([\\\\/@]|$)',
    'unocss-preset-quasar',
    // the uno.css virtual entry resolves to a path ending in __uno.css
    '__uno\\.css'
  ],
  fastify: [
    'fastify',
    '@fastify',
    'light-my-request',
    'find-my-way',
    'avvio',
    'pino',
    'pino-pretty',
    'real-require',
    'atomic-sleep',
    'boom',
    'cookie'
  ],
  beasties: ['beasties']
}

export const VIRTUAL_MODULES = [
  'virtual:vitrify-hooks',
  'virtual:static-imports',
  'virtual:vitrify-config',
  'vitrify.sass',
  'vitrify.css'
]

/**
 * Named chunks for framework code. Groups capture only matching modules and
 * are never split further: rolldown's maxSize splitting duplicates modules
 * across chunks and breaks singletons at runtime (vitejs/vite#22286).
 */
const createCodeSplittingGroups = (
  chunks: Record<string, string[]> = {}
): CodeSplittingGroup[] => {
  return [
    ...VIRTUAL_MODULES.map((m) => ({
      name: m,
      test: new RegExp(m),
      priority: 30
    })),
    {
      test: /ssr\/server\.ts$/,
      name: 'server',
      priority: 40,
      includeDependenciesRecursively: false
    },
    {
      test: /ssr\/entry-server\.ts$/,
      name: 'entry-server',
      priority: 40,
      includeDependenciesRecursively: false
    },
    {
      test: /ssr\/prerender\.ts$/,
      name: 'prerender',
      priority: 40,
      includeDependenciesRecursively: false
    },
    {
      test: /ssr\/fastify-ssr-plugin\.ts$/,
      name: 'fastify-ssr-plugin',
      priority: 40,
      includeDependenciesRecursively: false
    },
    {
      test: /(?<!@)quasar/,
      name: 'quasar'
    },
    {
      test: /@quasar/,
      name: 'at_quasar'
    },
    ...Object.entries(moduleChunks).map(([key, value]) => ({
      name: key,
      test: new RegExp(value.join('|')),
      priority: 20,
      // Only matching modules, never split (maxSize duplicates modules — vite#22286)
      includeDependenciesRecursively: false
    })),
    // Higher priority so app chunks can carve modules out of built-in groups.
    ...Object.entries(chunks).map(([key, value]) => ({
      name: key,
      test: new RegExp(value.join('|')),
      priority: 25,
      includeDependenciesRecursively: false
    })),
    {
      name: 'vendor',
      test: /node_modules/,
      priority: 1
    }
  ]
}

export const baseConfig = async ({
  ssr,
  appDir,
  publicDir,
  base = '/',
  command = 'build',
  mode = 'production',
  framework = 'vue',
  debug = false,
  productName
}: {
  ssr?: VitrifySSRModes
  appDir?: URL
  publicDir?: URL
  base?: string
  command?: VitrifyCommands
  mode?: VitrifyModes
  framework?: VitrifyUIFrameworks
  debug?: boolean
  productName?: string
}): Promise<InlineConfig> => {
  const { getAppDir, getCliDir, getCliViteDir, getSrcDir, getCwd } =
    await import('./app-urls.js')
  if (!appDir) {
    appDir = getAppDir()
  }
  const srcDir = getSrcDir(appDir)
  const cwd = getCwd()
  const cliDir = getCliDir()
  const cliViteDir = getCliViteDir(cliDir)
  const frameworkDir = new URL(`${framework}/`, cliViteDir)
  const fastifyDir = new URL('fastify/', cliViteDir)

  if (!publicDir) publicDir = new URL('public/', appDir)

  let rawVitrifyConfig: VitrifyConfig | VitrifyConfigAsync
  let vitrifyConfig: VitrifyConfig

  try {
    if (fs.existsSync(fileURLToPath(new URL('vitrify.config.ts', appDir)))) {
      const configPath = fileURLToPath(new URL('vitrify.config.ts', appDir))

      const content = readFileSync(configPath, {
        encoding: 'utf-8'
      })
      const output = await transform(configPath, content)
      fs.writeFileSync(configPath + '.js', output.code)

      rawVitrifyConfig = (await import('file://' + configPath + '.js')).default
      fs.unlinkSync(configPath + '.js')
    } else {
      rawVitrifyConfig = (
        await import(new URL('vitrify.config.js', appDir).href)
      ).default
    }
    if (typeof rawVitrifyConfig === 'function') {
      vitrifyConfig = await rawVitrifyConfig({ mode, command })
    } else {
      vitrifyConfig = rawVitrifyConfig
    }
  } catch (e) {
    console.log('No valid vitrify.config.(ts|js) file found.')
    throw e
  }

  setVitrifyOptions(vitrifyConfig.vitrify)

  const localPackages = []
  if (framework === 'vue')
    localPackages.push('vue', 'vue-router', '@vue/server-renderer')

  const cliPackages: string[] = []
  const packageUrls: Record<string, URL> =
    vitrifyConfig.vitrify?.urls?.packages || {}
  await (async () => {
    for (const val of localPackages) {
      const pkgDir = await findDepPkgJsonPath(val, fileURLToPath(appDir))
      if (pkgDir) packageUrls![val] = new URL(`file://${pkgDir}`)
    }
  })()
  if (!productName) {
    try {
      ;({ productName } = JSON.parse(
        readFileSync(fileURLToPath(new URL('package.json', appDir)), {
          encoding: 'utf-8'
        })
      ))
      if (!productName) productName = vitrifyConfig.vitrify?.productName
    } catch (e) {
      console.error('package.json not found')
      productName = 'Product name'
    }
  } else {
  }

  const isPwa = !!vitrifyConfig.vitrify?.pwa || false

  const frameworkPlugins: Plugin[] = []
  if (framework === 'vue') {
    frameworkPlugins.push(
      vuePlugin({
        features: {
          prodHydrationMismatchDetails: debug ? true : false
        }
      })
    )
  }

  const vitrifyPlugins: Plugin[] = []
  if (vitrifyConfig.vitrify?.plugins) {
    for (const vitrifyPluginConfig of vitrifyConfig.vitrify.plugins) {
      // `command` and `mode` are part of the plugin contract (`VitrifyPlugin` declares them,
      // `ReviewPlugin` gates on them) and were not being passed: a plugin that is dev-only took
      // `command === undefined` on every run and returned no plugins, so it could never mount.
      const vitrifyPlugin = await vitrifyPluginConfig.plugin({
        ssr,
        pwa: isPwa,
        command,
        mode,
        options: vitrifyPluginConfig.options
      })
      if ('plugin' in vitrifyPlugin) {
        vitrifyPlugins.push(vitrifyPlugin.plugin)
      } else if ('plugins' in vitrifyPlugin) {
        vitrifyPlugins.push(...vitrifyPlugin.plugins)
      }

      if (vitrifyPlugin.config) {
        vitrifyConfig = mergeConfig(vitrifyConfig, vitrifyPlugin.config)
      }
    }
  }

  let onAppRenderedHooks: OnAppRenderedHook[]
  let onAppRenderedFiles: OnAppRenderedHookFile[]
  let onTemplateRenderedHooks: OnTemplateRenderedHook[]
  let onTemplateRenderedFiles: OnTemplateRenderedHookFile[]
  let onAppMountedHooks: OnAppMountedHook[]
  let onAppMountedFiles: OnAppMountedHookFile[]
  let OnAppCreatedHooks: OnAppCreatedHook[]
  let onAppCreatedFiles: OnAppCreatedHookFile[]
  let onSetupFiles: OnSetupHookFile[]
  let globalCss: string[] = []
  let staticImports: StaticImports
  let sassVariables: Record<string, string | undefined>
  let globalSass: string[]
  let serverModules: string[] = internalServerModules

  if (vitrifyConfig.vitrify?.ssr?.serverModules)
    serverModules = [
      ...serverModules,
      ...vitrifyConfig.vitrify.ssr.serverModules
    ]

  const unoCssContentPipelineInclude = [
    /\.(vue|svelte|[jt]sx|mdx?|astro|elm|php|phtml|html)($|\?)/
  ]
  if (
    typeof vitrifyConfig.vitrify?.unocss?.content?.pipeline === 'object' &&
    vitrifyConfig.vitrify?.unocss?.content?.pipeline?.include &&
    Array.isArray(vitrifyConfig.vitrify?.unocss?.content?.pipeline?.include)
  ) {
    unoCssContentPipelineInclude.push(
      ...vitrifyConfig.vitrify.unocss.content.pipeline.include
    )
  }
  if (
    vitrifyConfig.vitrify?.unocss?.presets?.some(async (preset) => {
      if (!Array.isArray(preset)) {
        return (await preset).name === 'quasar'
      }
    })
  ) {
    // unoCssContentPipelineInclude.push(/quasar\/src\/.*\.js/)
  }

  const plugins: ViteUserConfig['plugins'] = [
    {
      name: 'vitrify-transforms',
      enforce: 'pre',
      transform: (code, id) => {
        if (['main.ts', 'vitrify'].every((val) => id.includes(val))) {
          if (!isPwa)
            code = code.replace(
              /\/\/ @vitrify-pwa-only((.|\n)*)\/\/ @vitrify-pwa-only-end/,
              ''
            )
        }
        if (['RootComponent.vue', 'vitrify'].every((val) => id.includes(val))) {
          const css = `${globalCss.map((css) => `@import '${css}';`).join('\n')}\n`

          const sass = [
            ...Object.entries(sassVariables)
              .filter(([key, value]) => value)
              .map(([key, value]) => `${key}: ${value}`),
            ...globalSass.map((sass) => `@import '${sass}'`)
          ].join('\n')
          code = code
            .replace(/<style>(.*?)<\/style>/, '<style>' + css + '</style>')
            .replace(
              /<style lang="sass">(.*?)<\/style>/,
              '<style lang="sass">' + sass + '</style>'
            )
        }

        return code
      }
    },
    ...frameworkPlugins,
    ...vitrifyPlugins,
    {
      name: 'vitrify-setup',
      enforce: 'post',
      config: (config: VitrifyConfig, env) => {
        onAppRenderedHooks = config.vitrify?.hooks?.onAppRendered || []
        onAppRenderedFiles = config.vitrify?.hooks?.onAppRenderedFiles || []
        onTemplateRenderedHooks =
          config.vitrify?.hooks?.onTemplateRendered || []
        onTemplateRenderedFiles =
          config.vitrify?.hooks?.onTemplateRenderedFiles || []
        onAppMountedHooks = config.vitrify?.hooks?.onAppMounted || []
        onAppMountedFiles = config.vitrify?.hooks?.onAppMountedFiles || []
        OnAppCreatedHooks = config.vitrify?.hooks?.onAppCreated || []
        onAppCreatedFiles = config.vitrify?.hooks?.onAppCreatedFiles || []
        onSetupFiles = config?.vitrify?.hooks?.onSetup || []
        globalCss = config.vitrify?.globalCss || []
        staticImports = config.vitrify?.staticImports || {}
        sassVariables = config.vitrify?.sass?.variables || {}
        globalSass = config.vitrify?.sass?.global || []

        return
      },
      async handleHotUpdate({ server, file }) {
        // A run's own artefacts are not app source. `vitrify dev` restarts fastify on any file
        // change under its root, and a Playwright run writes its report, its screenshots and its
        // captured auth states into exactly that tree — so the server bounced while the suite was
        // talking to it (measured: `ERR_CONNECTION_REFUSED` mid-spec, and the next file 401'ing
        // because the restart lost the in-flight session).
        if (isRunArtefact(file)) return
        if (server.fastifyRestart) await server.fastifyRestart()
      },
      configureServer(server) {
        server.middlewares.use('/', (req, res, next) => {
          if (req.url?.endsWith('.html')) req.url = req.url.replace('.html', '')
          next()
        })
      },
      configResolved: (config) => {
        if (process.env.DEBUG) {
          console.log(config)
        }
      },
      resolveId(id) {
        if (VIRTUAL_MODULES.includes(id)) return { id }
        return
      },
      load(id) {
        if (id === 'virtual:vitrify-hooks') {
          return `const onAppMounted = [${onAppMountedHooks
            .map((fn) => `${String(fn)}`)
            .join(', ')}]
            ${onAppMountedFiles
              .map((url, index) => {
                const varName = fileURLToPath(url)
                  .replaceAll('/', '')
                  .replaceAll(':', '')
                  .replaceAll('\\', '')
                  .replaceAll('.', '')
                  .replaceAll('-', '')
                  .replaceAll('_', '')
                  .replaceAll('+', '')

                return `import ${varName} from '${
                  new URL(url, appDir).href
                }'; onAppMounted.push(${varName});`
              })
              .join('\n')}
            const onAppRendered = [${onAppRenderedHooks.map((fn) => `${String(fn)}`).join(', ')}]
            ${onAppRenderedFiles
              .map((url, index) => {
                const varName = fileURLToPath(url)
                  .replaceAll('/', '')
                  .replaceAll(':', '')
                  .replaceAll('\\', '')
                  .replaceAll('.', '')
                  .replaceAll('-', '')
                  .replaceAll('_', '')
                  .replaceAll('+', '')

                return `import ${varName} from '${
                  new URL(url, appDir).href
                }'; onAppRendered.push(${varName});`
              })
              .join('\n')}
            const onTemplateRendered = [${onTemplateRenderedHooks
              .map((fn) => `${String(fn)}`)
              .join(', ')}]
            ${onTemplateRenderedFiles
              .map((url, index) => {
                const varName = fileURLToPath(url)
                  .replaceAll('/', '')
                  .replaceAll(':', '')
                  .replaceAll('\\', '')
                  .replaceAll('.', '')
                  .replaceAll('-', '')
                  .replaceAll('_', '')
                  .replaceAll('+', '')

                return `import ${varName} from '${
                  new URL(url, appDir).href
                }'; onTemplateRendered.push(${varName});`
              })
              .join('\n')}
            const onAppCreated = [${OnAppCreatedHooks.map((fn) => `${String(fn)}`).join(', ')}]
            ${onAppCreatedFiles
              .map((url, index) => {
                const varName = fileURLToPath(url)
                  .replaceAll('/', '')
                  .replaceAll(':', '')
                  .replaceAll('\\', '')
                  .replaceAll('.', '')
                  .replaceAll('-', '')
                  .replaceAll('_', '')
                  .replaceAll('+', '')

                return `import ${varName} from '${
                  new URL(url, appDir).href
                }'; onAppCreated.push(${varName});`
              })
              .join('\n')}
            const onSetup = []
            ${onSetupFiles
              .map((url, index) => {
                const varName = fileURLToPath(url)
                  .replaceAll('/', '')
                  .replaceAll(':', '')
                  .replaceAll('\\', '')
                  .replaceAll('.', '')
                  .replaceAll('-', '')
                  .replaceAll('_', '')
                  .replaceAll('+', '')

                return `import ${varName} from '${
                  new URL(url, appDir).href
                }'; onSetup.push(${varName});`
              })
              .join('\n')}
              export const hooks = {
                onAppMounted,
                onAppRendered,
                onAppCreated,
                onTemplateRendered,
                onSetup
              }`
        } else if (id === 'virtual:static-imports') {
          return `${Object.entries(staticImports)
            .map(([key, value]) => {
              const deduped = [...new Set(value)]
              return `export { ${deduped.join(',')} } from '${key}';`
            })
            .join('\n')}`
        } else if (id === 'vitrify.sass') {
          return [
            ...Object.entries(sassVariables).map(
              ([key, value]) => `${key}: ${value}`
            ),
            ...globalSass.map((sass) => `@import '${sass}'`)
          ].join('\n')
        } else if (id === 'virtual:vitrify-config') {
          return `export default ${JSON.stringify(vitrifyConfig)}`
        }
        return null
      },
      transformIndexHtml: {
        order: 'post',
        handler: (html) => {
          const headContent = html.match(/<head>(.|\n)*<\/head>/)
          if (headContent) {
            const headLinks = headContent[0].match(/<link (.*?)>/g)
            if (headLinks) {
              const headWithoutLinks = headContent[0].replaceAll(
                /<link (.*?)>\n?/g,
                ''
              )
              // De-duplicate by href before re-appending. The head can already
              // contain the same asset twice (e.g. a stylesheet emitted with and
              // without `crossorigin`, or one the SSR pass also injected via
              // `_meta.resourceStyles`); re-adding it verbatim made the browser
              // download that asset twice. Keep the first occurrence.
              const uniqueLinks = [
                ...new Map(
                  headLinks.map((link) => [
                    link.match(/href=["']([^"']+)["']/i)?.[1] ?? link,
                    link
                  ])
                ).values()
              ]
              const headWithSortedLinks = headWithoutLinks.replace(
                '</head>',
                [
                  ...uniqueLinks.sort((link) =>
                    link.includes('.css') ? -1 : 0
                  ),
                  '</head>'
                ].join('\n')
              )
              return html.replace(/<head>(.|\n)*<\/head>/, headWithSortedLinks)
            }
          }
        }
      }
    },
    Components({
      ...vitrifyConfig.vitrify?.unpluginVueComponents,
      exclude: [
        new RegExp(
          `[\\/]node_modules[\\/].*[\\/]!(${serverModules.join('|')})`
        ),
        /[\\/]\.git[\\/]/,
        /[\\/]\.nuxt[\\/]/
      ]
    }),
    UnoCSS({
      ...vitrifyConfig.vitrify?.unocss,
      content: {
        pipeline: {
          include: unoCssContentPipelineInclude
        }
      }
    })
  ]
  if (isPwa) {
    plugins.unshift(
      VitePWA({
        injectRegister: null,
        workbox: {
          globPatterns: ['**/*.{js,mjs,css,html,ico,png,svg,pdf}']
        },
        ...vitrifyConfig.vitrify?.pwa
      })
    )
  }
  if (command !== 'test') {
    plugins.unshift({
      name: 'html-transform',
      enforce: 'pre',
      transformIndexHtml: {
        order: 'pre',
        handler: (html) => {
          let entry: string
          switch (ssr) {
            case 'ssg':
            case 'server':
            case 'client':
              entry = fileURLToPath(
                new URL('ssr/entry-client.ts', frameworkDir)
              )
              break
            case 'fastify':
              entry = fileURLToPath(new URL('entry.ts', fastifyDir))
              break
            default:
              entry = fileURLToPath(new URL('csr/entry.ts', frameworkDir))
          }
          const entryScript = `<script type="module" src="${entry}"></script>`
          html = appendToBody(entryScript, html)
          if (productName) html = addOrReplaceTitle(productName, html)

          // Analytics belongs in the served HTML, not in a component: a tag
          // added after hydration is invisible to a crawler and late for the
          // first page view. An empty website id produces an empty string, so a
          // site that configures nothing ships no third-party request at all.
          const analytics = analyticsTags(vitrifyConfig.vitrify?.analytics)
          if (analytics) html = appendToHead(analytics, html)
          return html
        }
      }
    })

    if (debug) plugins.push(visualizer())

    if (vitrifyConfig.vitrify?.deferHydration === true) {
      /*
       * Deferred hydration, second half.
       *
       * The plugin above adds the entry as a module script, and only after Vite
       * has rewritten its `src` to the built file does the URL exist — so this
       * is the one place that knows both the intent and the final file: it
       * swaps the entry for `deferEntryScript()` and drops the chunk preloads,
       * which would otherwise start the same downloads during parsing.
       */
      plugins.unshift({
        name: 'defer-hydration',
        enforce: 'post',
        transformIndexHtml: {
          order: 'post',
          handler: (html) => {
            const entry =
              /<script[^>]*type="module"[^>]*src="([^"]+)"[^>]*><\/script>/.exec(
                html
              )
            if (entry === null) return html

            return html
              .replace(/<link[^>]*rel="modulepreload"[^>]*>/g, '')
              .replace(entry[0], '')
              .replace('</body>', deferEntryScript(entry[1]) + '</body>')
          }
        }
      })
    }
  }

  // Vue now only exports CJS for Node
  // Add the deps as devDependency
  const vueInternalPkgs = [
    '@vue/runtime-dom',
    '@vue/runtime-core',
    '@vue/reactivity',
    '@vue/shared',
    '@vue/server-renderer'
  ]

  const vuePkgAliases: Alias[] = []
  if (packageUrls['vue']) {
    for (const pkg of vueInternalPkgs) {
      const specifier = pkg.split('/').at(-1)
      const pkgJsonPath =
        (await findDepPkgJsonPath(pkg, fileURLToPath(appDir!))) ||
        (packageUrls['vue']
          ? await findDepPkgJsonPath(
              pkg,
              fileURLToPath(new URL('.', packageUrls['vue']))
            )
          : undefined)
      if (pkgJsonPath)
        vuePkgAliases.push({
          find: pkg,
          replacement: fileURLToPath(
            new URL(
              `./dist/${specifier}.esm-bundler.js`,
              `file://${pkgJsonPath}` || ''
            )
          )
        })

      vuePkgAliases.push(
        {
          find: new RegExp('^vue$'),
          replacement: fileURLToPath(
            new URL('./dist/vue.runtime.esm-bundler.js', packageUrls['vue'])
          )
        },
        // {
        //   find: new RegExp('^vue-router$'),
        //   replacement: fileURLToPath(
        //     new URL(
        //       './dist/vue-router.esm-bundler.js',
        //       packageUrls['vue-router']
        //     )
        //   )
        // },
        ...vuePkgAliases
      )
    }
  }

  const alias: Alias[] = [
    { find: 'src', replacement: fileURLToPath(srcDir) },
    { find: 'app', replacement: fileURLToPath(appDir) },
    { find: 'cwd', replacement: fileURLToPath(cwd) },
    { find: 'boot', replacement: fileURLToPath(new URL('boot/', srcDir)) },
    { find: 'assets', replacement: fileURLToPath(new URL('assets/', srcDir)) }
  ]

  if (framework === 'vue') alias.push(...vuePkgAliases)

  if (mode === 'development' && vitrifyConfig.vitrify?.dev?.alias)
    alias.push(...vitrifyConfig.vitrify.dev.alias)

  if (command === 'test')
    alias.push({
      find: 'vitest',
      replacement: fileURLToPath(new URL(await resolve('vitest', cliDir)))
    })

  let rollupOptions: RolldownOptions = {}
  let noExternal: RegExp[] | string[] = [
    new RegExp(`^(?!(${[...builtinModules, ...serverModules].join('|')}))`)
  ]
  const external = [...builtinModules, ...serverModules]

  if (ssr === 'server') {
    rollupOptions = {
      ...rollupOptions,
      input: [
        fileURLToPath(new URL('ssr/entry-server.ts', frameworkDir)),
        fileURLToPath(new URL('ssr/prerender.ts', frameworkDir)),
        fileURLToPath(new URL('ssr/fastify-ssr-plugin.ts', frameworkDir)),
        fileURLToPath(new URL('ssr/server.ts', frameworkDir))
      ],
      external,
      output: {
        minifyInternalExports: false,
        entryFileNames: '[name].mjs',
        chunkFileNames: '[name].mjs',
        format: 'es',
        codeSplitting: {
          groups: createCodeSplittingGroups(vitrifyConfig.vitrify?.chunks)
        }
      }
    }
    // Create a SSR bundle
    noExternal = [
      new RegExp(`^(?!(${[...builtinModules, ...serverModules].join('|')}))`)
    ]
  } else if (ssr === 'fastify') {
    rollupOptions = {
      ...rollupOptions,
      input: [fileURLToPath(new URL('server.ts', fastifyDir))],
      external,
      output: {
        minifyInternalExports: false,
        entryFileNames: '[name].mjs',
        chunkFileNames: '[name].mjs',
        format: 'es',
        codeSplitting: {
          groups: createCodeSplittingGroups(vitrifyConfig.vitrify?.chunks)
        }
      }
    }
    // Create a SSR bundle
    noExternal = [
      new RegExp(`^(?!(${[...builtinModules, ...serverModules].join('|')}))`)
    ]
  } else {
    rollupOptions = {
      ...rollupOptions,
      external,
      output: {
        minifyInternalExports: false,
        /*
         * Content-hashed client output.
         *
         * Without the hash every chunk keeps its name across builds — `index.mjs`,
         * `vendor.mjs`, `quasar.mjs` — while its contents change, so there is no
         * `Cache-Control` value that is both safe and useful: `immutable` on an
         * unhashed name serves stale code until the name eventually changes, and
         * `no-cache` re-validates every chunk on every page view. Worse, the
         * version that is easy to get wrong is the one that breaks: a returning
         * visitor runs an old chunk beside new HTML and hydration fails with an
         * error nobody can reproduce.
         *
         * Only the client branch. The two server bundles above are imported from
         * disk by path (`ssr/server/entry-server.mjs`); a hash there would break
         * the reference and buy nothing, because Node does not cache by URL.
         */
        entryFileNames: '[name]-[hash].mjs',
        chunkFileNames: '[name]-[hash].mjs',
        format: 'es',
        codeSplitting: {
          groups: createCodeSplittingGroups(vitrifyConfig.vitrify?.chunks)
        }
      }
    }
  }

  const config = {
    root: fileURLToPath(appDir),
    appType: ssr ? 'custom' : 'spa',
    publicDir: fileURLToPath(publicDir),
    base,
    envDir: fileURLToPath(appDir),
    vitrify: {
      productName,
      urls: {
        app: appDir,
        cli: cliDir,
        src: srcDir,
        cwd,
        packages: packageUrls
      }
    },
    plugins,
    optimizeDeps: {
      exclude: [
        'vue',
        'vue-router',
        'virtual:pwa-register/vue',
        ...serverModules,
        ...builtinModules
      ]
    },
    resolve: {
      dedupe: ['vue', 'vue-router'],
      alias
    },
    build: {
      target: 'esnext',
      ssr: ssr === 'server' || ssr === 'fastify' ? true : false,
      ssrManifest: ssr === 'client' || ssr === 'ssg',
      rollupOptions
    },
    ssr: {
      // Create a SSR bundle
      external,
      noExternal
    },
    define: {
      __HOST__: `'localhost'`,
      __IS_PWA__: `${isPwa}`,
      __DEBUG__: `'${debug ? true : false}'`
    },
    // environments: {
    // },
    server: {
      // https: vitrifyConfig.server?.https,
      // middlewareMode: mode === 'ssr' ? 'ssr' : undefined,
      middlewareMode: ssr ? true : false,
      fs: {
        strict: false, // https://github.com/vitejs/vite/issues/8175
        allow: [
          searchForWorkspaceRoot(process.cwd()),
          searchForWorkspaceRoot(fileURLToPath(appDir)),
          searchForWorkspaceRoot(fileURLToPath(cliDir)),
          fileURLToPath(appDir)
        ]
      },
      watch: {
        // During tests we edit the files too fast and sometimes chokidar
        // misses change events, so enforce polling for consistency
        usePolling: true,
        interval: 100
      }
    }
  } as VitrifyConfig

  const mergedConfig = mergeConfig(config, vitrifyConfig)

  // vue-router history/SSR base must track the effective base, unless
  // the user overrides define.__BASE_URL__ explicitly.
  mergedConfig.define ??= {}
  mergedConfig.define.__BASE_URL__ ??= `'${mergedConfig.base ?? '/'}'`

  return mergedConfig
}

export const vitrifyDir = new URL('..', import.meta.url)
export { prerender } from './frameworks/vue/prerender.js'

export type { VitrifyConfig, VitrifyConfigAsync, VitrifyPlugin, VitrifyContext }
export { getVitrifyOptions, setVitrifyOptions } from './loaded-options.js'
