# create-vitrify

## 0.8.11

### Patch Changes

- Updated dependencies [420054e]
  - @vitrify/tools@0.5.8

## 0.8.10

### Patch Changes

- Updated dependencies [c412bf5]
  - @vitrify/tools@0.5.7

## 0.8.9

### Patch Changes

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

- Updated dependencies [80c7d3e]
  - @vitrify/tools@0.5.6

## 0.8.8

### Patch Changes

- b6794d4: The generated projects stop depending on devcert.

  Every template's devDependencies listed `devcert` beside `@vitejs/plugin-basic-ssl`, but only the
  latter is imported: each template's `vitrify.config.ts` already calls the plugin's `getCertificate`.
  The entry was a leftover from the devcert era, so a freshly created project installed a package it
  never loaded — and one whose sudo-installed CA fails wherever root is unavailable.

  The four template lists (vue, quasar, quasarmd3, fastify) lose the entry. The integration fixture
  app under `packages/vitrify/test/integration/app/` moves from devcert to the plugin, matching the
  config it is built with.

  Verified with `lint`, `format:check`, `build` and `test` (46 tests) on this tree, each exit 0.

## 0.8.7

### Patch Changes

- a94aef8: chore: update dependencies
- e86f9b4: chore: update dependencies
- Updated dependencies [a94aef8]
- Updated dependencies [e86f9b4]
  - @vitrify/tools@0.5.5

## 0.8.6

### Patch Changes

- 5423741: fix: fix vue alias resolution

## 0.8.5

### Patch Changes

- a07a5ce: chore: manual chunks for unocss and pinia
- Updated dependencies [a07a5ce]
- Updated dependencies [2cc4b40]
  - @vitrify/tools@0.5.4

## 0.8.4

### Patch Changes

- 2f7fa77: chore: update dependencies
- Updated dependencies [2f7fa77]
  - @vitrify/tools@0.5.3

## 0.8.3

### Patch Changes

- 5eb8b54: chore: replace eslint/prettier with oxlint/oxfmt

## 0.8.2

### Patch Changes

- 4f4b263: chore: update dependencies
- Updated dependencies [4f4b263]
  - @vitrify/tools@0.5.2

## 0.8.1

### Patch Changes

- a0288af: chore: update dependencies
- Updated dependencies [a0288af]
  - @vitrify/tools@0.5.1

## 0.8.0

### Minor Changes

- 9ce39d7: feat: update to vite 8

### Patch Changes

- Updated dependencies [9ce39d7]
  - @vitrify/tools@0.5.0

## 0.7.6

### Patch Changes

- 897e319: chore: update dependencies
- Updated dependencies [897e319]
  - @vitrify/tools@0.4.5

## 0.7.5

### Patch Changes

- 9bfebdd: chore: update dependencies
- e981aac: chore: update dependencies
- Updated dependencies [9bfebdd]
- Updated dependencies [e981aac]
  - @vitrify/tools@0.4.4

## 0.7.4

### Patch Changes

- 6173355: chore: update dependencies
- Updated dependencies [6173355]
  - @vitrify/tools@0.4.3

## 0.7.3

### Patch Changes

- 56f2318: chore(create-vitrify): update vue template

## 0.7.2

### Patch Changes

- d406768: fix(create-vitrify): update quasar md3 template

## 0.7.1

### Patch Changes

- 95dbb05: chore: update dependencies
- Updated dependencies [95dbb05]
  - @vitrify/tools@0.4.2

## 0.7.0

### Minor Changes

- 6e54fe5: feat(create-vitrify): update templates

## 0.6.5

### Patch Changes

- Updated dependencies [e1bc56a]
  - @vitrify/tools@0.4.0

## 0.6.4

### Patch Changes

- 54ffeb9: chore: update dependencies
- Updated dependencies [54ffeb9]
  - @vitrify/tools@0.3.2

## 0.6.3

### Patch Changes

- f29ccab: chore: update dependencies
- 78a54bd: chore: update dependencies
- Updated dependencies [f29ccab]
- Updated dependencies [78a54bd]
  - @vitrify/tools@0.3.1

## 0.6.2

### Patch Changes

- a9637fd: feat(create-vitrify): add plugins to QuasarPreset in quasar template

## 0.6.1

### Patch Changes

- c8514bc: fix(create-vitrify): add @unocss/reset and animated-unocss packages to quasar templae
- b8f3457: fix(create-vitrify): add QuasarPreset import to quasar template vitrify.config.ts

## 0.6.0

### Minor Changes

- feat: add unocss to vitrify
- 4385453: feat(create-vitrify): update create-vitrify Quasar project template

### Patch Changes

- Updated dependencies
  - @vitrify/tools@0.3.0

## 0.5.3

### Patch Changes

- 86270ee: chore: update dependencies
- Updated dependencies [86270ee]
  - @vitrify/tools@0.2.3

## 0.5.2

### Patch Changes

- 10d3e00: chore: update packages
- Updated dependencies [10d3e00]
  - @vitrify/tools@0.2.2

## 0.5.1

### Patch Changes

- 4ffae49: chore: update packages
- Updated dependencies [4ffae49]
  - @vitrify/tools@0.2.1

## 0.5.0

### Minor Changes

- 3c4f8f0: chore: update dependencies

### Patch Changes

- Updated dependencies [3c4f8f0]
  - @vitrify/tools@0.2.0

## 0.4.6

### Patch Changes

- 3d6e374: chore: update packages
- Updated dependencies [3d6e374]
  - @vitrify/tools@0.1.7

## 0.4.5

### Patch Changes

- 16256e9: Update packages
- Updated dependencies [16256e9]
  - @vitrify/tools@0.1.6

## 0.4.4

### Patch Changes

- 70bebe1: Update packages
- Updated dependencies [70bebe1]
  - @vitrify/tools@0.1.5

## 0.4.3

### Patch Changes

- 5b569c3: (create-vitrify): add node env to CLI script

## 0.4.2

### Patch Changes

- 3d57e77: Fix package.json for Quasar project

## 0.4.1

### Patch Changes

- f04f365: Make @vitrify/tools a dependency of create-vitrify instead of devDependency

## 0.4.0

### Minor Changes

- 7ecf044: Add Fastify logger in SSR dev mode, inject html without replacing comments, update create-vitrify templates

## 0.3.6

### Patch Changes

- 975fda2: Add critical CSS generation when prerendering

## 0.3.5

### Patch Changes

- 8f7d7e5: Fix hydration errors

## 0.3.4

### Patch Changes

- 9715393: Fix rendering errors by aliasing @vue/server-renderer to the local package

## 0.3.3

### Patch Changes

- a9e1ff6: fix: add @vue/server-renderer dependency and add @fastify/middie to internalServerModules

## 0.3.2

### Patch Changes

- 1fd4020: Replace import-meta-resolve by a naive resolving algorithm, fixes compilation errors

## 0.3.1

### Patch Changes

- a8e0471: Fix duplicate CSS imports of Quasar, reduced bundle size

## 0.3.0

### Minor Changes

- ae8e8f0: feat: added fastify mode for build and dev commands, fix: css in SSR dev mode should now work, fix: onSetup for fastify server now imports from file, feat: support vitrify.config.ts

## 0.2.0

### Minor Changes

- 4f10c93: Refactor and cleanup: move boot, ssr and setup functions to hooks in VitrifyConfig

## 0.1.1

### Patch Changes

- 59f2426: Vitrify
