# Vitrify configuration

```ts
export interface VitrifyConfig extends ViteUserConfig {
  vitrify?: {
    lang?: string
    /**
     * Vitrify plugins
     */
    plugins?: VitrifyPluginConfig[]
    /**
     * Global CSS imports
     */
    globalCss?: string[]
    /**
     * Static imports in the app: packageName: [imports]
     */
    staticImports?: StaticImports
    hooks?: {
      /**
       * setup() is called directly after instantiating fastify. Use it to register your own plugins, routes etc.
       */
      onSetup?: OnSetupHookFile[]
      /**
       * Functions which run directly after initializing the application
       */
      onAppCreated?: OnAppCreatedHook[]
      /**
       * Functions which run directly after initializing the application
       */
      onAppCreatedFiles?: OnAppCreatedHookFile[]
      /**
       * Functions which run in the onMounted hook of the app
       */
      onAppMounted?: OnAppMountedHook[]
      /**
       * Files with functions which run in the onMounted hook of the app
       */
      onAppMountedFiles?: OnAppMountedHookFile[]
      /**
       * Functions which run after rendering the app (SSR)
       */
      onAppRendered?: onAppRenderedHook[]
      /**
       * Files with functions which run after rendering the app (SSR)
       */
      onAppRenderedFiles?: onAppRenderedHookFile[]
      /**
       * Functions which run after rendering the template (SSR)
       */
      onTemplateRendered?: OnTemplateRenderedHook[]
      /**
       * Files with functions which run after rendering the template (SSR)
       */
      onTemplateRenderedFiles?: OnTemplateRenderedHookFile[]
    }
    /**
     * Global SASS variables
     */
    sass?: {
      variables?: Record<string, string | undefined>
      global?: string[]
    }
    /**
     * Product name of the application. Will be used for the HTML title tag
     */
    productName?: string
    /**
     * URL's for common dev paths and packages, automatically generated
     */
    urls?: {
      app?: URL
      cli?: URL
      src?: URL
      cwd?: URL
      packages?: Record<string, URL>
    }
    /**
     * SSR specific configuration
     */
    ssr?: {
      /**
       * Packages which should not be bundled but installed on the server instead.
       */
      serverModules?: string[]
      fastify?: FastifyServerOptions
    }
    /**
     * Development only configuration
     */
    dev?: {
      alias?: Alias[]
    }
    /**
     * Named code splitting chunks, e.g. `{ typst: ['@myriaddreamin/typst'] }`.
     */
    chunks?: Record<string, string[]>
    /**
     * Enables vite-plugin-pwa
     */
    pwa?: Partial<VitePWAOptions>
    /**
     * Analytics injected into the served HTML at build time. Only Umami for now
     */
    analytics?: VitrifyAnalyticsConfig
    /**
     * UnoCSS Configuration
     */
    unocss?: UnoCSSUserConfig
    /**
     * unplugin-vue-components configuration
     */
    unpluginVueComponents?: unpluginVueComponentsOptions
  }
}
```

```ts
export interface VitrifyAnalyticsConfig {
  umami?: {
    /** Empty means: inject nothing */
    websiteId?: string
    /** Origin, or a bare host which is read as https */
    host: string
    /** `data-performance`: collect Core Web Vitals (v3.1.0+) */
    performance?: boolean
    /** `data-errors`: capture uncaught exceptions and rejections (v3.5.0+) */
    errors?: boolean
    /** …every remaining tracker attribute; see the table below */
  }
}
```

The tag is built at build time from `vitrify.analytics.umami`, so every attribute
Umami's tracker reads can be set there. The mapping is one option per attribute,
and the option name is the attribute name in camelCase.

| Option             | Attribute                | Notes                                       |
| ------------------ | ------------------------ | ------------------------------------------- |
| `host`             | the tag's `src` origin   | never sent as `data-host-url`               |
| `scriptName`       | the tag's `src` path     | default `script.js`                         |
| `scriptType`       | `type`                   | emitted only when set                       |
| `websiteId`        | `data-website-id`        | empty means inject nothing                  |
| `sendTo`           | `data-host-url`          | only when collection is elsewhere           |
| `autoTrack`        | `data-auto-track`        | `false` is emitted, `true` is the default   |
| `autoPageview`     | `data-auto-pageview`     | v3.2.0+                                     |
| `domains`          | `data-domains`           | comma-separated, matched against `hostname` |
| `tag`              | `data-tag`               | v2.11.0+                                    |
| `distinctId`       | `data-distinct-id`       | v3.4.0+, 50 characters                      |
| `salt`             | `data-salt`              | v3.5.0+, needs `ENABLE_CLIENT_SALT`         |
| `saltRotation`     | `data-salt-rotation`     | `hourly`, `daily`, `weekly`, `monthly`      |
| `performance`      | `data-performance`       | v3.1.0+                                     |
| `errors`           | `data-errors`            | v3.5.0+                                     |
| `release`          | `data-release`           | only with `errors`, 100 characters          |
| `environment`      | `data-environment`       | only with `errors`, 50 characters           |
| `excludeSearch`    | `data-exclude-search`    |                                             |
| `excludeHash`      | `data-exclude-hash`      |                                             |
| `doNotTrack`       | `data-do-not-track`      | on unless `false`                           |
| `beforeSend`       | `data-before-send`       | the name of a function on `window`          |
| `fetchCredentials` | `data-fetch-credentials` | `omit` (default), `same-origin`, `include`  |

Three things are deliberately not options: `data-host-url` is `sendTo` rather
than the same value as `host`, `data-cache` is read from a response header and
cannot be set on the tag, and `data-umami-event` belongs on the elements being
tracked, not on the script. A `beforeSend` _function_ cannot cross into HTML,
so only the name of a function on `window` is emitted; a function value is
warned about at build time. So is a `distinctId`, `release` or `environment`
longer than Umami will keep.

```ts
export default defineConfig({
  vitrify: {
    analytics: {
      umami: {
        websiteId: '94db1cb1-74f4-4a40-ad6c-962362670409',
        host: 'analytics.example.com',
        domains: ['example.com'],
        performance: true,
        errors: true,
        release: '1.4.2'
      }
    }
  }
})
```

Served HTML (`async`, never `defer`: a deferred third-party script holds the
page's own `DOMContentLoaded`):

```html
<script
  async
  src="https://analytics.example.com/script.js"
  data-website-id="94db1cb1-74f4-4a40-ad6c-962362670409"
  data-domains="example.com"
  data-performance="true"
  data-errors="true"
  data-release="1.4.2"
  data-do-not-track="true"
></script>
```

[attribute reference](https://umami.is/docs/tracker-configuration)
[source](https://github.com/simsustech/vitrify/blob/master/packages/vitrify/src/node/vitrify-config.ts)
