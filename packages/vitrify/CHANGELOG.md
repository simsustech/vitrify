# vitrify

## 0.35.2

### Patch Changes

- 479fbff: Group `nostics` with `vue-router` in the default code-splitting chunks.

  vue-router 5.7 imports its diagnostics reporter from `nostics`. rolldown 1.6 left `nostics` in
  the `vendor` chunk, which itself imports `vueRouter`, while `vueRouter` imported `nostics` back out
  of `vendor` — an ESM cycle that failed at server import (`an is not a function`) before any page
  rendered. `nostics` now joins the `vue-router` chunk by default, so an app no longer needs a
  manual `chunks` entry for it.

## 0.35.1

### Patch Changes

- 7d7612b: Pinia Colada SSR: serialize a query cache without its pending entries. A pending entry carries
  `undefined` data, which the JSON initial state turned into `null`; `hydrateQueryCache` then read
  that as settled success and Vue reported hydration mismatches on routes whose server render had
  been loading. Pending entries are now dropped before serialization, so the client creates them
  fresh and still pending.

## 0.35.0

### Minor Changes

- 333b479: ReviewPlugin: answer "which spec files does this change touch?" and carry a run's progress.

  The review loop could see the reviewer's notes and the page's errors, but nothing about the e2e
  suite — a change either ran the whole thing or was tested by guesswork. The plugin now reads the
  app's own route table (`path:` ↔ `component: () => import(…)`) and the URLs each spec navigates to,
  and answers with the spec files a changed page covers, the rule that produced each answer
  (`override`, `route`, `name`), and the changes no spec covers. The answer goes to a new `/e2e`
  stream — a held `GET` with its own cursor, alongside `/e2e/targets` for the filtered view and
  `POST /e2e/targets` for "given these files, which specs?" — and `ReviewReporter`, a Playwright
  reporter exported from `vitrify/plugins`, posts a run's `onTestBegin`/`onStepEnd`/`onTestEnd` to the
  same stream, so the console and the agent read one ordered feed.

  The review also lends its browser: `POST /review/browser` launches one headless browser for the app
  under review (the app's own Playwright, lazily imported, one persistent profile per journal), opens
  it on the app's origin, and answers with the CDP endpoint an agent's browser tools attach to — so the
  agent looks at the page the reviewer is looking at instead of a second copy of it. An app with no
  Playwright gets a 501 and the install command. Dev only, like the rest of the plugin.

## 0.34.0

### Minor Changes

- 80c7d3e: Refresh every dependency to its current release, majors included.

  Five majors were taken and read for consumer impact; none needed a code change
  in this repository:

  - `@fastify/static` 10 → 11 defaults `dotfiles` to `'ignore'`. Vitrify registers
    it with `wildcard: false`, and in both v10 and v11 that mode enumerates routes
    with `dot: false`, so dotfiles were already 404 — measured against both
    versions before accepting the bump.
  - `fastify-plugin` 5 → 6, `glob` 14 → 15 (declared, not imported), and
    `@inquirer/prompts` 8 → 9 (Node 20 dropped; the `input`/`rawlist` calls are
    unchanged).
  - `@pinia/colada` 1 → 2 moves global query options under `queryOptions`;
    vitrify installs the plugin with no options and uses `serializeQueryCache` /
    `hydrateQueryCache`, whose signatures are unchanged in v2.

  Consumer-visible: `vitrify`'s peer ranges for `@fastify/static` (`^11.0.0`) and
  `@pinia/colada` (`^2.0.1`) move with the majors, so an app on the previous
  versions has to follow.

  `@pinia/colada` stays at `2.0.1`: `2.0.2` was published today and
  `pnpm-workspace.yaml`'s `minimumReleaseAge: 1440` refuses it.

- 7383ddd: feat(review): retract, a held notes request, in-app annotate, and liveness by port

  The review loop no longer needs anything outside the plugin:

  - `POST /annotate` drives the app's own Playwright (resolved from the app root, imported lazily),
    signs in with the app's own flow, anchors the element with the fingerprint the console uses
    (`vitrify/review-anchor`) and writes the note with its crop;
  - `GET /notes?since=&wait=` holds a request until a note lands (60 s cap, `timedOut` says which);
  - `POST /retract {rev}` withdraws an event by tombstone; `state()` reports `retracted` and marks the
    note `withdrawn`, so nothing is rewritten out of the journal;
  - a session record is settled by the port and the pid `/review/health` reports: a record left by a
    killed server is replaced, a stopped pid with a free port is not "live", and a journal another
    server really owns answers 409 instead of throwing inside `configureServer`.

- d24355f: feat(review): a ReviewPlugin that makes a dev server the review server

  Adds `ReviewPlugin` to `vitrify/plugins`. In dev it mounts the review loop's
  API (notes, questions, answers, rounds, decisions, diag) on the app's own
  origin, so the review console adopts the page the reviewer already has open
  and the agent's edits hot-reload under their cursor. The page's own errors
  flow to the journal over Vite's HMR websocket (fetch fallback), the session
  record is written for the agent's tooling, and nothing ships in a build.

  Three changes in the dev server are part of making that possible:

  - vitrify plugins now receive `command` and `mode`, so a dev-only plugin can
    tell when it is in dev instead of silently returning nothing on every run.
  - an app may set `server.hmr`, so a dev server that must serve one origin can
    carry the socket on its main port.
  - `-m fastify` mounts Vite's middleware chain on the server that listens, so
    routes a plugin registers with `configureServer` are reachable there too.

### Patch Changes

- 5ac6eb8: fix(dev): keep the HMR socket on the page's own origin

  A browser stores a certificate exception per origin (host:port), not per host. The dev server put
  HMR on its own port 24678, which serves the same self-signed certificate as the app but counts as a
  different origin — so under HTTPS the socket was refused until that port was opened by hand, and
  HMR looked broken until you visited it. Under `-m fastify` two servers also raced for that port.

  - one pure `planWebSocket` decision replaces the socket arrangement scattered across the resolved
    config and a second derivation inside `createServer`; the duplicate is what kept re-opening the
    side port after the resolved config had stopped asking for it
  - HTTPS without an inherited server rides the main HTTP server (`ws` + `clientPort`), so the
    exception for the page covers the socket
  - `-m fastify` passes `ws.server` from the renderer; the shape's own server opens no socket
  - plain HTTP is unchanged: the side port stays, where a second origin costs nothing

- 2bfcd53: fix(fastify): stop the SSR plugin encapsulating, so its middleware chain sees POST

  Registering the plugin opened an encapsulated fastify context, and `@fastify/middie`'s single
  `onRequest` hook lived inside it. Scoped, that hook runs only for routes in the same scope — the
  plugin registers one, `GET <base>/*` — so a Vite middleware chain answered every GET and no POST:
  each `POST` matched no route, fastify answered 404 before the chain was consulted. A `ReviewPlugin`
  mounted this way could read `GET /state` and could not accept a single `POST /note`.

  Wrapping in `fastify-plugin` skips encapsulation, so the hook lands on the app instance, where it does
  run for unmatched routes (measured). The plugin's GET route and behaviour are unchanged.

- eb3ec3a: Quasar's post-hydration hand-over now waits for the paint that hydrates, and the `RootComponent`'s hook dispatch no longer delays it.

  `Screen` holds the server's placeholder (`xs`, 0x0) until `$q.onSSRHydrated()` runs, and `QLayout` binds
  `min-height` from `$q.screen.height` as an inline style. Firing the hand-over in the app wrapper's
  `onMounted` let `Screen` measure the window before Vue finished the render that hydrates, so the
  client's `min-height` disagreed with the document and — because a mismatch is check-only — the DOM kept
  the server's `0px` for the life of the page.

  Two changes:
  - `RootComponent` dispatched `hooks.onAppMounted` with `await` inside a loop, so every sibling hook —
    the hand-over among them — waited a microtask turn behind the others. It now calls them together and
    awaits the set.
  - The hand-over itself is scheduled one animation frame on, so it lands after the paint that hydrates.

  `manualPostHydrationTrigger` keeps Quasar CLI's meaning exactly: `true` means the app calls
  `$q.onSSRHydrated()` itself (from, say, a Suspense boundary's `@resolve`) and vitrify does not; the
  default `false` lets vitrify fire it.

  Measured on an SSR consumer app: `/` 0 warnings at 1440 and 390 with `min-height` written as the real
  viewport height, five consecutive loads clean.

- 5973ad2: The SSR template now carries the two facts Quasar reads from the served document.

  `data-server-rendered` decides `isRuntimeSsrPreHydration` (SSR + PWA), and that decides whether
  `Screen` may measure the window before Vue has hydrated. Unset, `Screen` measured inside `install()`
  and every `$q.screen`-dependent render disagreed with the document the server sent — `QDrawer`
  hydrated as `aside` over nothing, the bar's title breakpoint flipped, `QLayout`'s `min-height` stuck.
  It must be in the document: module imports evaluate before the client entry's own statements.

  `#qmeta-init` is the element Quasar's `Meta` plugin removes on a pre-hydrating client; without it
  the install throws and the plugin chain aborts, so the app never mounts.

- cb12901: Quasar's SSR metadata reaches the served document. `install-quasar` writes `ssrContext._meta`
  (`bodyAttrs: 'data-server-rendered'`, and the `headTags`/`bodyTags` Quasar's Meta plugin appends — the
  `#qmeta-init` script among them), and this plugin already interpolated it into the HTML. What it
  never got was a _server_ to write it: Quasar's modules were listed in `optimizeDeps.include`, so they
  were prebundled once for the client, and the SSR runner evaluated that client-flavoured copy with
  `__QUASAR_SSR_SERVER__` false. The server then skipped its own SSR branch, `_meta` stayed empty, and
  every SSR page was served without `data-server-rendered` — which is the fact Quasar's client half
  reads (`isRuntimeSsrPreHydration`) to decide whether `Screen` may measure the window before Vue
  hydrated. Measured consequence: `QDrawer` hydrated as `aside` over nothing, the bar's title
  breakpoint flipped, `QLayout`'s `min-height` stuck at 0px.

  The modules are `exclude`d now, so each environment processes them with its own constants
  (`ssr.noExternal` already covered the SSR side).

## 0.33.0

### Minor Changes

- d7b152b: `vitrify.analytics.umami` now covers every attribute the Umami tracker reads
  (https://umami.is/docs/tracker-configuration), not just the website id, host,
  domains and Do Not Track.

  New options, each emitted as the `data-*` attribute of the same name:
  `performance` (`data-performance="true"`, the Core Web Vitals collection added
  in Umami v3.1.0 — the question that started this), `errors`, `release`,
  `environment`, `autoTrack`, `autoPageview`, `tag`, `distinctId`, `salt`,
  `saltRotation`, `excludeSearch`, `excludeHash`, `sendTo` (`data-host-url`),
  `beforeSend`, `fetchCredentials`, plus `scriptType` on the tag itself.

  `release` and `environment` are omitted unless `errors` is on, because the
  tracker only reads them for captured errors. A `beforeSend` function cannot
  cross into HTML and is warned about; only the name of a function on `window`
  is emitted. So is a `distinctId`, `release` or `environment` beyond Umami's
  length limit, which the tracker would otherwise truncate silently.

  `host` is still the tag's `src` origin and is never sent as `data-host-url`:
  a site that serves the script and collects elsewhere sets `sendTo`.

  Tests: `test/analytics.test.ts` grows to 17 cases over the tag builder;
  `test/analytics-injection.test.ts` (2 cases) covers the step that test could not
  — a real `vitrify.config.*`, read by `baseConfig`, producing the attributes in
  the head, and an app that configures nothing producing no tag. Its fixtures are
  written into `os.tmpdir()`, so nothing extra is committed.

### Patch Changes

- 78e1b0a: The Quasar post-hydration handoff now happens after the next paint, so a `<Suspense>` boundary has
  finished rendering before Quasar measures the window.

  `QLayout` binds `min-height` from `$q.screen.height` and `QPage` derives its own `min-height` from the
  same measurement, while `Screen` refuses to measure until `$q.onSSRHydrated()` runs. vitrify called it
  in the app wrapper's `onMounted` — which is _before_ the render that hydrates whenever the mounted tree
  is still a Suspense fallback, as it is for a lazily loaded route layout. The client's first render then
  carried a height the server could not have produced: Vue reports a hydration mismatch, treats it as
  check-only, and the DOM keeps the server's `min-height: 0px`, so the shell stays collapsed for the life
  of the page.

  The handoff is now scheduled on the frame after mount. Nothing in the app changes: no
  `manualPostHydrationTrigger`, no `$q.onSSRHydrated()` call in application code.

  Measured in an SSR+PWA consumer app at 1280×800 and 1400×900, five loads each on the dev server and on
  a production build: zero hydration-mismatch warnings, `min-height: 800px` written by `QLayout` itself,
  `.q-page` at `719px`.

## 0.32.0

### Minor Changes

- 774474b: Content-hash the client bundle's file names.

  The client build emitted `entryFileNames: '[name].mjs'` and
  `chunkFileNames: '[name].mjs'`, so every chunk kept its name across builds while
  its contents changed. That leaves no `Cache-Control` value that is both safe and
  useful: `immutable` on an unhashed name serves stale code until the name
  eventually changes, and `no-cache` re-validates every chunk on every page view.
  The version that is easy to get wrong is the one that breaks — a returning
  visitor runs an old chunk beside new HTML and hydration fails with an error that
  cannot be reproduced on demand.

  Client output is now `[name]-[hash].mjs`, which makes `immutable` correct and
  removes the revalidation. The two server bundles keep `[name].mjs`: they are
  imported from disk by path (`ssr/server/entry-server.mjs`), so a hash would break
  the import and buy nothing — Node does not cache by URL.

  Hashes are Rolldown's 8 base64url characters, so `-` and `_` appear inside them.
  A `Cache-Control` rule that matches `/name-<hash>.mjs` has to accept both, and
  must not treat a hyphenated word as a hash: `server-renderer.mjs` and
  `_plugin-vue_export-helper.mjs` are real names in the server bundle.

  Anyone who hardcoded a client file name (a service worker precache list, a
  Caddyfile `@hashed` regexp) needs to follow the new names or match the pattern.

## 0.31.0

### Minor Changes

- 9c64d6a: Let a site pass options to `beasties` with `vitrify.beasties`.

  `beasties` inlines each prerendered page's critical CSS with fixed settings
  before now, including `fonts: true`, which inserts a `<link rel="preload">` for
  every font the inlined CSS references — without checking what the document
  already preloads. A site that preloads its own font therefore shipped that font
  twice, once with `crossorigin` and once without, which the browser cannot
  dedupe: 26 kB per page. `vitrify.beasties` takes any `beasties` option, so that
  site can turn the automatic preload off and keep one emitter.

- 9c64d6a: Boot the client after the page has loaded, with `vitrify.deferHydration`.

  Every prerendered page is real HTML — text, links, images and forms are in the
  markup before any JavaScript runs — yet the entry chunk and its `modulepreload`
  links were fetched while the document was still parsing, competing for bandwidth
  with the stylesheet and the fonts. Lighthouse's mobile simulation charges that to
  First Contentful Paint. Measured on a prerendered site: 375 KiB preloaded, FCP
  2.7 s, LCP 3.1 s, performance 67; with the entry deferred, FCP 1.2 s, LCP 1.7 s,
  performance 100 (desktop 97 → 100).

  Enabled, the built HTML carries no module `<script>` and no `modulepreload`
  links; an inline bootstrap imports the entry the build emitted. It starts on
  `load`, on the first interaction, or one second after the first paint — that last
  trigger matters because `load` also waits for third-party tags, and a stalled
  analytics host otherwise leaves the page inert (measured: 8.1 s).

  Off by default: it changes when the app boots, so an app whose above-the-fold UI
  is client-only should leave it off.

### Patch Changes

- 9c64d6a: Stop an analytics tag from holding the page's `DOMContentLoaded`.

  The Umami tag was emitted with `defer`, and a deferred script is executed before
  `DOMContentLoaded` fires — so an analytics host that was slow or unreachable
  delayed the page becoming ready, and anything waiting on that with it. Analytics
  is independent of the app; the tag is now `async`.

- 19ecf6b: Decide Quasar's `dark: 'auto'` before the first paint.

  With `dark: 'auto'` Quasar picks the theme from `prefers-color-scheme` inside its
  Dark plugin — that is, when the app boots. A prerendered page can only carry the
  class the build produced, so a visitor whose OS is dark saw the light theme until
  then: measured `body--light` at 24 ms and `body--dark` at 203 ms, and with
  `deferHydration` the gap becomes about a second of the wrong theme.

  The Quasar plugin now emits an inline `matchMedia` check at the top of `<body>`,
  which sets the class Quasar is about to set itself, so nothing flips.
  `dark: true` and `dark: false` are untouched: those are choices the prerendered
  class already states.

## 0.30.1

### Patch Changes

- 2f8ecac: Stop a prerendered page from shipping its stylesheet twice. The template already
  carries the `<link rel="stylesheet">` that `vite build` injects for the client's
  CSS, and the SSR render returned a link for the same asset from the module
  manifest; both were appended to the head, and `beasties` inlines what each link
  points at. Every prerendered page therefore carried the whole stylesheet twice —
  35 KB of HTML, 6.8 KB gzipped, and a second parse of 1500 rules in the browser.
  Links are now appended only when the head does not already hold the same `rel`
  and `href`, so a `<link rel="preload">` still never cancels the stylesheet it
  preloads.

## 0.30.0

### Minor Changes

- 37d9d42: Let a site pass Quasar's own runtime configuration.

  `QuasarPluginOptions.framework` accepted Quasar's components, directives,
  plugins, language and icon set — everything except the one object Quasar's
  `install` takes for runtime behaviour: `config`. So `dark`, `notify`,
  `loading`, `brand` and every plugin default were out of reach, and a site could
  not follow the operating system's colour scheme at all.

  ```ts
  {
    plugin: QuasarPlugin,
    options: {
      framework: {
        plugins: ['Dialog', 'Meta'],
        config: { dark: 'auto' }
      }
    }
  }
  ```

  The object is spread into the config the plugin already builds, with the
  plugin's own `iconMapFn` applied last — a site must not be able to replace the
  icon resolution the plugin owns.

  `dark` is the reason this matters, and it is not a client-only concern: Quasar's
  **server** build reads it, writes `body--light` or `body--dark` into the
  prerendered HTML, and appends `data-dark-auto` to the body when the mode is
  `auto`. Its client build then reads `prefers-color-scheme` after hydration and
  listens for changes. A component that flipped the class in `onMounted` would
  fight the prerendered markup and flash; the config is applied before either.

## 0.29.0

### Minor Changes

- 2b8b2a4: Inject analytics tags into the served HTML from the config.

  A measuring script added by a component only exists after the client bundle has
  run: the first page view of a visitor on a slow connection is unmeasured, and a
  crawler never sees it at all. The tag now comes from `vitrify.analytics` at build
  time, so it is part of the prerendered HTML — and because the decision is made at
  build time, a site without a website id ships no third-party request anywhere,
  instead of a `<script>` that a runtime guard has to hide.

  ```ts
  vitrify: {
    analytics: {
      umami: {
        websiteId: '…',
        host: 'stats.example.com',   // bare host or full origin
        domains: ['example.com'],    // keeps previews out of the numbers
        // doNotTrack defaults to true
      }
    }
  }
  ```

  Umami is the first tool here because it stores nothing on the visitor's device,
  so the tag needs no consent gate; the `analytics` object is shaped so a
  consent-gated tool can be added beside it rather than folded into it.

### Patch Changes

- 1d78177: fix: do not mistake a `<title>` inside an HTML comment for the document title

  `injectSsrContext` drops the document's pre-existing `<title>` so the
  SSR-collected head tags stay the only source of truth. The matcher was not
  comment-aware, so a `<title>` written inside an HTML comment — as a note
  explaining the empty-title workaround — was matched, and the match ran on to the
  document's real `</title>`, taking the comment's terminator with it. Everything
  after the comment (the module script, the stylesheets and the modulepreloads)
  stayed inside an unterminated comment: the browser executed nothing and the page
  rendered blank.

  Comments are now consumed first and handed back untouched, so only a real
  `<title>` is dropped. A regression test covers the shape that broke and fails
  against the previous matcher; a second test pins the boundary where the comment
  holds the document's only `<title>`.

## 0.28.3

### Patch Changes

- 279c88e: Minify production builds by default, and stop emitting duplicate assets in `<head>`.

  - **`build()` no longer hardcodes `minify: false`.** Production builds are minified unless
    `--debug` is passed or `minify: false` is set explicitly. Previously every vitrify app shipped
    its JavaScript unminified (~327 KiB in a default app).
  - **The `vitrify-setup` `transformIndexHtml` hook de-duplicates `<link>` tags by `href`** instead
    of re-appending every match. A stylesheet that appears twice in the document (with and without
    `crossorigin`, or injected by the SSR pass via `_meta.resourceStyles`) is now referenced once
    and downloaded once.
  - **`injectSsrContext` injects the SSR-collected head tags at the end of `<head>`** rather than
    immediately after the opening tag, so the document's own `<meta charset>` stays inside the
    first 1 KiB. This makes the Lighthouse `charset` audit pass and avoids the browser re-parsing
    the document once it discovers the encoding.

## 0.28.2

### Patch Changes

- a94aef8: chore: update dependencies
- e86f9b4: chore: update dependencies

## 0.28.1

### Patch Changes

- 0b1bcf5: fix(vitrify): correct prerender.d.ts import path for types

## 0.28.0

### Minor Changes

- e968c9f: feat: add `test` key to `VitrifyConfig` for Vitest configuration

  Users can now pass Vitest options directly in their `vitrify.config.ts`.
  The `test` key is merged over vitrify's defaults (`root`, `dir`, `globals`, `environment`).

  ```ts
  import { defineConfig } from 'vitrify'

  export default defineConfig({
    test: {
      environment: 'jsdom',
      globals: false
    }
  })
  ```

## 0.27.2

### Patch Changes

- 5423741: fix: fix vue alias resolution

## 0.27.1

### Patch Changes

- a07a5ce: chore: manual chunks for unocss and pinia
- 2cc4b40: fix: ship working `vitrify/client` TypeScript declarations

  `vitrify/client` was declared in the package `exports` but the file was
  empty and excluded from the published tarball (`files`). It now contains
  ambient declarations for the virtual modules (`virtual:vitrify-hooks`,
  `virtual:static-imports`, `virtual:vitrify-config`, the `virtual:quasar*`
  modules) and the build-time defines (`__BASE_URL__`, `__HOST__`,
  `__IS_PWA__`, `__DEBUG__`, plus `__DEV__`/`__QUASAR_VERSION__`), and
  `client.d.ts` is included in `files`.

  Also removes the dead `import` condition on `vitrify/hooks` (it is a
  types-only subpath) and switches the generated app tsconfig to
  `moduleResolution: "bundler"`.

## 0.27.0

### Minor Changes

- b8ad6b6: feat: add `chunks` code splitting config and fix rolldown chunk duplication

  Rolldown's `maxSize` splitting on a group duplicated modules across
  chunks (vitejs/vite#22286), breaking single-instance libraries like
  Vue's reactivity at runtime (`RefImpl is not a constructor`). Groups now
  capture only their matching modules (`includeDependenciesRecursively:
  false`) and are never split further; the default `vue` group is split
  into per-package chunks (vue, vueRuntimeDom, vueRuntimeCore, ...).

  The unused `manualChunks` option is replaced by `chunks`, a map of
  chunk name → module path fragments. App-defined chunks run at a higher
  priority than the built-in groups, so they can carve modules out of
  them (e.g. `{ typst: ['@myriaddreamin/typst'] }`).

## 0.26.14

### Patch Changes

- 689fa08: fix: derive `__BASE_URL__` from the effective base config

  `__BASE_URL__` (used for vue-router history and SSR) was always
  defined from the default base (`/`), even when the app config set a
  custom `base` (e.g. `/repo-name/` for GitHub Pages project sites). On
  deploy, assets resolved correctly but vue-router never stripped the
  prefix, so the root URL rendered the app's 404 page.

  The define is now derived from the merged, effective base after the
  user config is applied. Users can still override it explicitly via
  `define.__BASE_URL__`.

## 0.26.13

### Patch Changes

- f355c63: fix: inline CSS in SSG builds with a custom base URL

  When the Vite `base` config is set (e.g. `/repo-name/` for GitHub Pages), the prerender step could not resolve built stylesheets — the `base` prefix was not stripped from asset hrefs when reading files from disk, so beasties logged "Unable to locate stylesheet".

  The prerender step now resolves the effective `base` from the merged Vite config and passes it into `prerender()`, which configures beasties' `publicPath` to strip the base prefix when resolving stylesheets on disk.

## 0.26.12

### Patch Changes

- b25aa06: chore: update dependencies

  Major bumps: rolldown 1.1→1.2, vite 8.0→8.2, fastify 5.8→5.11,
  @fastify/static 9→10, magic-string 0.30→1.1, stringify-object 6→7,
  chalk 5→6, sass 1.101→1.102. Also updates root devDeps (commitlint 21,
  oxlint 1.78, oxfmt 0.63, @pinia/colada 1.4) and all workspace package
  devDeps (typescript 7.0, @types/node 26.2).

- b25aa06: fix(vitrify): isolate server entry side effects in SSG builds

  Rolldown's code splitting was merging `ssr/server.ts` (which has a
  top-level `app.listen()` side effect) into the shared chunk imported by
  `entry-server.ts`. This caused the SSG prerender to start an in-process
  fastify server on port 3000, keeping Node alive after all pages were
  generated.

  Added `includeDependenciesRecursively: false` entry-point groups for
  `server`, `entry-server`, `prerender`, and `fastify-ssr-plugin` so
  rolldown keeps each entry in its own chunk. Also added a `vendor` group
  and restored `moduleChunks` for vue/quasar/fastify/beasties to improve
  cache invalidation.

  Additionally fixed a missing `await` on the `prerender()` call in
  `cli.ts` SSG action.

## 0.26.11

### Patch Changes

- d2b1ecf: fix(vitrify): add optimizeDeps to Quasar plugin
- 80fce52: chore: remove **VUE_PROD_HYDRATION_MISMATCH_DETAILS**

## 0.26.10

### Patch Changes

- 99e3391: fix: add prodHydrationMismatchDetails to Vue plugin

## 0.26.9

### Patch Changes

- 08435df: feat: add **DEBUG** define

## 0.26.8

### Patch Changes

- 987d4ab: feat: set **VUE_PROD_HYDRATION_MISMATCH_DETAILS** in debug mode

## 0.26.7

### Patch Changes

- 2f7fa77: chore: update dependencies

## 0.26.6

### Patch Changes

- 5eb8b54: chore: replace eslint/prettier with oxlint/oxfmt

## 0.26.5

### Patch Changes

- 4f4b263: chore: update dependencies

## 0.26.4

### Patch Changes

- 0ca7e83: fix(vitrify): set correct hmr config

## 0.26.3

### Patch Changes

- b205f43: fix(vitrify): fix tsconfig.json rootDir

## 0.26.2

### Patch Changes

- a0288af: chore: update dependencies

## 0.26.1

### Patch Changes

- e8d4d73: fix: add advancedChunking and export vitrify hooks as an object

## 0.26.0

### Minor Changes

- 9ce39d7: feat: update to vite 8

## 0.25.9

### Patch Changes

- 897e319: chore: update dependencies

## 0.25.8

### Patch Changes

- 849ca28: fix(vitrify): fix manual chunking compilation errors

## 0.25.7

### Patch Changes

- 4bd0554: chore: cleanup
- 81f5add: fix(vitrify): fix local https certificates

## 0.25.6

### Patch Changes

- 3efa28e: fix: use fileURLToPath for correct path resolution on Windows

## 0.25.5

### Patch Changes

- 2adad6c: fix(vitrify): fix vue-devtools manual chunks

## 0.25.4

### Patch Changes

- 9bfebdd: chore: update dependencies
- e981aac: chore: update dependencies

## 0.25.3

### Patch Changes

- 21f72d5: fix(vitrify): fix Quasar initialization
- e96ff7b: fix(vitrify): remove vue-router alias

## 0.25.2

### Patch Changes

- 6173355: chore: update dependencies

## 0.25.1

### Patch Changes

- 563f1b8: refactor(vitrify): rename onRendered to onAppRendered

## 0.25.0

### Minor Changes

- ba5329a: feat(vitrify): add files support for hooks and replace onBoot with onAppCreated

## 0.24.2

### Patch Changes

- c844d44: fix(vitrify): remove @vue/devtools-api from serverModules in pinia plugin

## 0.24.1

### Patch Changes

- e9c523b: fix(vitrify): fix pinia colada plugin build errors

## 0.24.0

### Minor Changes

- f913f8c: feat(vitrify): rename onMounted hook to onAppMounted

### Patch Changes

- 5e016dd: fix(vitrify): fix pinia colada plugin
- 95dbb05: chore: update dependencies

## 0.23.0

### Minor Changes

- f4d6982: feat(vitrify): add pinia colada plugin
- d95082c: feat(vitrify): add Pinia VitrifyPlugin
- 7c49449: feat(vitrify): add onCreateApp hook and type the internal render fn
- 59d5e62: feat(vitrify): add onRendered hook which runs before the template render

### Patch Changes

- 75180a3: fix(vitrify): fix SSRContext
- 18cc6e4: refactor(vitrify): rename onRendered to onTemplateRendered

## 0.22.0

### Minor Changes

- 35774d4: feat(vitrify): export vitrify plugins with subpath export
- 80cec96: feat(vitrify): merge dev server config into baseConfig
- 24e048c: refactor(vitrify): refactor and cleanup

### Patch Changes

- 1c32a9e: feat(vitrify): add @fastify/one-line-logger
- 433ead7: feat(vitrify): use environment api in ssr

## 0.21.0

### Minor Changes

- 8ec204c: feat(vitrify): add loadSSRAssets to fastify-ssr-plugin

### Patch Changes

- eae0ac7: fix(vitrify): fix appDir in loadSSRAssets
- 496aab2: chore: update dependencies
- bdd3d59: fix(vitrify): fix manualChunksFn

## 0.20.0

### Minor Changes

- cd0b20a: feat(vitrify): use and export renderHtml function in fastify-ssr-plugin

## 0.19.1

### Patch Changes

- c342b6c: chore: update dependencies

## 0.19.0

### Minor Changes

- 75aec30: feat: add preliminary material design 3 to QuasarPreset

## 0.18.5

### Patch Changes

- 7f6c363: fix(vitrify): fix QuasarPreset QPageSticky safelist
- d45500e: fix(vitrify): fix QuasarPreset Dialog safelist
- 90c16b1: fix(vitrify): fix QuasarPreset fullscreen z-index

## 0.18.4

### Patch Changes

- 7315f9a: fix(vitrify): fix QuasarPreset QBtn fab

## 0.18.3

### Patch Changes

- caeabac: fix(vitrify): fix QuasarPreset QTabs safelist

## 0.18.2

### Patch Changes

- 8357155: fix(vitrify): fix QuasarPreset color extractor

## 0.18.1

### Patch Changes

- 8442589: fix(vitrify): fix QPageSticky safelist

## 0.18.0

### Minor Changes

- e75eebb: feat(vitrify): add minify command

### Patch Changes

- 30ee44a: fix(vitrify): sort html head links

## 0.17.18

### Patch Changes

- 8f10385: fix(vitrify): add svg preload links

## 0.17.17

### Patch Changes

- 1b9ec5f: fix(vitrify): define fontFamily in QuasarPreset theme

## 0.17.16

### Patch Changes

- 54ffeb9: chore: update dependencies

## 0.17.15

### Patch Changes

- 31e320a: fix(vitrify): replace critters with beasties in internalServerModules
- 274cc0f: fix(vitrify): remove html body margin in QuasarPreset

## 0.17.14

### Patch Changes

- f29ccab: chore: update dependencies
- e39a8d4: fix(vitrify): fix QuasarPreset QBtn
- 4f46317: fix(vitrify): fix QuasarPreset QChip
- aa6318b: fix(vitrify): add user defined unocss pipeline include
- 8240130: fix(vitrify): remove double presets from QuasarPreset
- 78a54bd: chore: update dependencies

## 0.17.13

### Patch Changes

- b0b88d2: fix(vitrify): fix QuasarPreset padding and margin
- ab885a3: fix(vitrify): fix QuasarPreset QToggle
- 43074a6: fix(vitrify): fix QuasarPreset q-tabs--not-scrollable
- ad72279: fix(vitrify): fix QuasarPreset QTabs
- 32ee19a: fix(vitrify): fix QuasarPreset QTime

## 0.17.12

### Patch Changes

- 7886838: fix(vitrify): fix QuasarPreset QFab
- 617ace8: fix(vitrify): fix QuasarPreset theme spacing
- a3e920f: fix(vitrify): fix QuasarPreset QDate, flex and size
- 5028f4c: fix(vitrify): fix QBtn, QField, QToggle
- 21a1fe6: fix(vitrify): fix QuasarPreset components

## 0.17.11

### Patch Changes

- d2455d8: fix(vitrify): fix QuasarPreset QCarousel transitions
- 719dd9f: fix(vitrify): remove !important from QuasarPreset q-dark
- fe8c1e2: fix(vitrify): add flex-center class to QuasarPreset
- 8a5db52: fix(vitrify): add inline shortcut to QuasarPreset flex
- d401ef0: fix(vitrify): return presets instead of setting them in the preset configuration in QuasarPreset
- 5a6aa9f: fix(vitrify): fix QuasarPreset QChatMessage and QCheckbox
- 1c79087: fix(vitrify): fix QuasarPreset dark background
- 7a4e3eb: fix(vitrify): fix QuasarPreset QBar QBtn QCard QTabPanel
- e6eedcb: fix(vitrify): fix QuasarPreset z-index
- 03e4141: fix(vitrify): fix QuasarPreset QBar QBtn QCard QTabPanel

## 0.17.10

### Patch Changes

- 31ab88f: fix(vitrify): fix QuasarPreset flex typo
- 2ebd88f: feat(vitrify): add color extractor for QuasarPreset

## 0.17.9

### Patch Changes

- 3233aea: fix(vitrify): fix QuasarPreset theme colors
- 3a622d4: fix(vitrify): add QuasarPreset theme breakpoints
- 267180c: fix(vitrify): fix QuasarPreset pointer events
- 368ee3b: fix(vitrify): fix QuasarPreset q-gutter
- ccbd44e: fix(vitrify): fix QuasarPreset flex gutter

## 0.17.8

### Patch Changes

- fb45e8d: fix(vitrify): add QuasarPreset elevation shortcuts
- 74e851d: fix(vitrify): add QuasarPreset transition preflights
- 53afb17: fix(vitrify): re-enable QLayout preflight
- 4d4999a: fix(vitrify): fix QuasarPreset utility classes bugs
- f422633: feat(vitrify): shrink safelist and add transitions to QuasarPreset

## 0.17.7

### Patch Changes

- a9ba0d9: feat(vitrify): add @unocss/preset-icons to QuasarPreset
- db6c28a: fix(vitrify): fix QuasarPreset flex
- c586c06: feat(vitrify): add iconMapFn support to QuasarPlugin

## 0.17.6

### Patch Changes

- 047e27f: feat(vitrify): add Quasar component BEM classes to UnoCSS theme

## 0.17.5

### Patch Changes

- b07c18f: fix(vitrify): fix QuasarConf types
- a08ce17: feat(vitrify): add plugin safelist map to QuasarPreset

## 0.17.4

### Patch Changes

- 3b7a7ed: fix(vitrify): fix type errors and re-enable QuasarPreset preflights

## 0.17.3

### Patch Changes

- b223acb: fix(vitrify): remove @unocss/reset

## 0.17.2

### Patch Changes

- 8302bf4: fix(vitrify): remove @unocss/reset from main.ts and use a preflight with beasties include comment
- f6eab58: fix(vitrify): set compress to false for beasties prerender

## 0.17.1

### Patch Changes

- f68f809: feat(vitrify): remove quasar components from unocss safelist and add an extractor
- 3bfa18a: fix(vitrify): import @unocss/reset/normalize.css in main.ts

## 0.17.0

### Minor Changes

- feat: add unocss to vitrify

### Patch Changes

- 79eea04: fix(vitrify): replace critters with beasties
- 479236c: fix(vitrify): add logLevel to fastify server

## 0.16.4

### Patch Changes

- 604afe2: fix(vitrify): fix subdir creation when prerendering
- 043ca87: chore: update dependencies

## 0.16.3

### Patch Changes

- 86270ee: chore: update dependencies

## 0.16.2

### Patch Changes

- 10d3e00: chore: update packages

## 0.16.1

### Patch Changes

- 4ffae49: chore: update packages

## 0.16.0

### Minor Changes

- 3c4f8f0: chore: update dependencies

## 0.15.3

### Patch Changes

- 30d4a86: fix: replace builtin-modules with node:module

## 0.15.2

### Patch Changes

- 3d6e374: chore: update packages

## 0.15.1

### Patch Changes

- d8ccbb7: fix: add port to createServer on fastifyRestart

## 0.15.0

### Minor Changes

- b464647: feat: add --port option to CLI

### Patch Changes

- 77d6c3d: fix: replace 127.0.0.1 with localhost (ip6 support)

## 0.14.4

### Patch Changes

- 12d8f9a: chore: update peer dependencies

## 0.14.3

### Patch Changes

- 3a13558: chore: update peer dependencies

## 0.14.2

### Patch Changes

- 16256e9: Update packages

## 0.14.1

### Patch Changes

- 70bebe1: Update packages

## 0.14.0

### Minor Changes

- d8b98ff: feat(vitrify): update to vite v5

## 0.13.2

### Patch Changes

- 7d33df0: fix(vitrify): use transform to remove pwa only code in non-pwa mode
- 7d33df0: fix(vitrify): rearrange PWA import to prevent build errors

## 0.13.1

### Patch Changes

- acaf16b: fix(vitrify): add vite-plugin-pwa to rollupOptions external

## 0.13.0

### Minor Changes

- 8829902: feat(vitrify): add PWA support with vite-plugin-pwa

### Patch Changes

- 6b56a09: fix(vitrify): await app.ready in fastify development mode

## 0.12.2

### Patch Changes

- da26057: fix(vitrify): precompress assets served by fastify-static in ssr plugin
- 135a658: fix(vitrify): fix 'cannot read from undefined' error in main.ts

## 0.12.1

### Patch Changes

- 111526d: fix(vitrify): check if sassVariables are defined before applying

## 0.12.0

### Minor Changes

- 4e30225: feat(vitrify): add live reload functionality in fastify mode

### Patch Changes

- 5152fd9: fix(vitrify): throw error when no valid vitrify.conf is found

## 0.11.10

### Patch Changes

- 39de004: fix(vitrify): fix import paths for Windows platform

## 0.11.9

### Patch Changes

- baef41f: fix(vitrify): fix paths for Windows platform

## 0.11.8

### Patch Changes

- 86cc92a: fix(vitrify): replace .pathname with fileURLToPath

## 0.11.7

### Patch Changes

- 7bec813: Fix prerendering

## 0.11.6

### Patch Changes

- 1f4922c: Add ajv dependency

## 0.11.5

### Patch Changes

- dcf3d1e: Retrieve product name from vitrify config; deprecate plugin-env

## 0.11.4

### Patch Changes

- 905d0c4: Fix onSetup imports

## 0.11.3

### Patch Changes

- 78b6314: Add manualChunks config option and move env plugin to tools

## 0.11.2

### Patch Changes

- a3f6dae: Fix **HOST** definition, inject it as a string

## 0.11.1

### Patch Changes

- dacc241: Move unplugin-vue-components from plugin to root

## 0.11.0

### Minor Changes

- 7ecf044: Add Fastify logger in SSR dev mode, inject html without replacing comments, update create-vitrify templates

## 0.10.6

### Patch Changes

- d188545: Fix CSS injection in SSR dev mode

## 0.10.5

### Patch Changes

- 5e6ec0d: Fix CSS/SASS issues by manually appending preload links to head and injecting SASS into a RootComponent SFC by using a vite transform"

## 0.10.4

### Patch Changes

- 9e4c3c6: Fix loading of manifest during prerender

## 0.10.3

### Patch Changes

- 8786fa7: Fix critical CSS preloadstrategy

## 0.10.2

### Patch Changes

- 1afcf32: Move global SASS to additionalData

## 0.10.1

### Patch Changes

- d46bfe2: Add typescript client types
- d46bfe2: Fix CSS import order
- Updated dependencies [d46bfe2]
  - @vitrify/plugin-env@0.1.1

## 0.10.0

### Minor Changes

- 01cb0c9: Add support for reactive provide/inject variables

### Patch Changes

- b217135: Fix .ts imports in Vite

## 0.9.2

### Patch Changes

- 3acefb9: Fix nested secure development servers in SSR mode, Fix initial state injection

## 0.9.1

### Patch Changes

- e966f19: Fix Quasar SSR constant definition (should depend on the build command, not the transform SSR value)

## 0.9.0

### Minor Changes

- 73b0a26: Add framework.iconSet to Quasar options

### Patch Changes

- 2fef4f7: Add getFirstOpenPort() function to prevent Websocket port errors in Vite

## 0.8.0

### Minor Changes

- 45974ac: @vitrify/plugin-env: isomorphic environment variable retrieval

### Patch Changes

- Updated dependencies [45974ac]
  - @vitrify/plugin-env@0.1.0

## 0.7.2

### Patch Changes

- f6c40d8: Only import Vitrify during development mode in SSR plugin

## 0.7.1

### Patch Changes

- 05f0ea3: Add onSetup to server initialization
- e738725: Cleanup

## 0.7.0

### Minor Changes

- 47c83b1: feat(vitrify): add vitrify.ssr.fastify option to VitrifyConfig\ fix(vitrify): dedupe staticImports array\ fix(vitrify): do not minify internal imports as this breaks the SSR plugin

## 0.6.18

### Patch Changes

- d29cb47: Revert the use of vitrify.css as icons do not seem to work
- 32e3c93: Fix Quasar framework.lang configuration
- f3d8827: Use vitrify.css for global CSS

## 0.6.17

### Patch Changes

- 9e73ec0: Add onRendered to prerender

## 0.6.16

### Patch Changes

- 6a283ec: Various ssr and dev related fixes

## 0.6.15

### Patch Changes

- 1d40a80: Fix manual chunking

## 0.6.14

### Patch Changes

- c68c3dd: Fix quasar/src alias...

## 0.6.13

### Patch Changes

- 6dac566: Use resolvePackageData from vite for package resolution

## 0.6.12

### Patch Changes

- 9a6b8bd: Remove @vue/server-renderer dependency (should fix "Server rendering context not provided" error)
- dedfbae: Fix vue-router types compilation errors

## 0.6.11

### Patch Changes

- 537bdb7: Make renderToString an argument and import dynamically if not defined

## 0.6.10

### Patch Changes

- 9c22676: Create manual chunk for vitrify internals

## 0.6.9

### Patch Changes

- e977a76: Add vue-router to moduleChunks

## 0.6.8

### Patch Changes

- 64bf58c: Update vue-router and fix types

## 0.6.7

### Patch Changes

- 71ccb15: Remove quasar/src alias

## 0.6.6

### Patch Changes

- c4d1f36: Fix vue alias

## 0.6.5

### Patch Changes

- 5e50b77: Fix quasar/src alias

## 0.6.4

### Patch Changes

- eebc9d6: Traverse upwards when resolving packages

## 0.6.3

### Patch Changes

- 86bb2f6: Remove onSetup from entry-server

## 0.6.2

### Patch Changes

- 3bb618c: Add a prerender exports field to vitrify

## 0.6.1

### Patch Changes

- 7097f43: Create manual chunks for vue and quasar to prevent vendor.mjs from getting too large
- cee8ff4: Fix SSR dev mode and onRendered is now integrated into entry-server
- af64563: Dynamically import critters to prevent cjs bundling errors

## 0.6.0

### Minor Changes

- 975fda2: Add critical CSS generation when prerendering

## 0.5.10

### Patch Changes

- 1473cae: Exclude quasar from optimizeDeps (fixes SSR dev mode)

## 0.5.9

### Patch Changes

- 818041e: Fix Quasar treeshaking

## 0.5.8

### Patch Changes

- 8f7d7e5: Fix hydration errors

## 0.5.7

### Patch Changes

- f034563: Remove all manually resolved aliases and problematic package.json import

## 0.5.6

### Patch Changes

- 9715393: Fix rendering errors by aliasing @vue/server-renderer to the local package

## 0.5.5

### Patch Changes

- a9e1ff6: fix: add @vue/server-renderer dependency and add @fastify/middie to internalServerModules

## 0.5.4

### Patch Changes

- 1fd4020: Replace import-meta-resolve by a naive resolving algorithm, fixes compilation errors

## 0.5.3

### Patch Changes

- a8e0471: Fix duplicate CSS imports of Quasar, reduced bundle size

## 0.5.2

### Patch Changes

- 1f71c74: Add a --debug option for build, fix Quasar bundle size, fix unnecessary loading of sideEffects by creating manual chunks for virtual modules"

## 0.5.1

### Patch Changes

- dc69c57: Fix define of Quasar SSR constants; Fix HMR port in development config

## 0.5.0

### Minor Changes

- 2a7351f: Various SSR and development server fixes

## 0.4.0

### Minor Changes

- ae8e8f0: feat: added fastify mode for build and dev commands, fix: css in SSR dev mode should now work, fix: onSetup for fastify server now imports from file, feat: support vitrify.config.ts

## 0.3.0

### Minor Changes

- 4f10c93: Refactor and cleanup: move boot, ssr and setup functions to hooks in VitrifyConfig

## 0.2.5

### Patch Changes

- 2c36071: fix(vitrify): only create manual chunks for files inside src/vite

## 0.2.4

### Patch Changes

- f3e278b: fix(vitrify): move unplugin-vue-components to dependencies

## 0.2.3

### Patch Changes

- e27cba0: fix(ssr): create a separate chunk for prerender file

## 0.2.2

### Patch Changes

- f2fffed: vitrify: update package.json files

## 0.2.1

### Patch Changes

- 58370de: Fix prerendering and add a frameworks folder
- c03bb1c: Fix Quasar SSR injection and retrieval of product name from VitrifyConfig

## 0.2.0

### Minor Changes

- Get app URLs by function and add SASS variables and additionalData to VitrifyConfig

## 0.1.1

### Patch Changes

- 59f2426: Vitrify
