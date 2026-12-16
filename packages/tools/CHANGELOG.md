# @vitrify/tools

## 0.5.8

### Patch Changes

- 420054e: `env.read` no longer throws where the build injects no `import.meta.env`

  0.5.7 passed `import.meta.env` straight into `readEnv`, so a plain server bundle — one whose build
  injects no environment object — read through `undefined` and threw `Cannot read properties of
  undefined (reading '<KEY>')` for every key the process does not set, including on a configured one.
  Both sources default to an empty record now, and the test covers a missing source.

## 0.5.7

### Patch Changes

- c412bf5: `env.read` answers with the process environment before the value baked into the bundle

  `import.meta.env` is the build machine's `.env` frozen into the bundle, and it was consulted first,
  so a container that set `VITE_LANG` (or any other `VITE_*` value) was served whatever the image had
  been built with — a Dutch deployment read `en-US` from the image's `.env`. The run-time environment
  now wins, its `_FILE` secret pointer second, and the baked value is the fallback a dev machine
  without exported variables still needs. The ordering is an exported `readEnv()`, so the two
  sources can be passed in by a test (`packages/tools` gains vitest, a `test/` directory and a `test`
  script for it).

## 0.5.6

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

## 0.5.5

### Patch Changes

- a94aef8: chore: update dependencies
- e86f9b4: chore: update dependencies

## 0.5.4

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

## 0.5.3

### Patch Changes

- 2f7fa77: chore: update dependencies

## 0.5.2

### Patch Changes

- 4f4b263: chore: update dependencies

## 0.5.1

### Patch Changes

- a0288af: chore: update dependencies

## 0.5.0

### Minor Changes

- 9ce39d7: feat: update to vite 8

## 0.4.5

### Patch Changes

- 897e319: chore: update dependencies

## 0.4.4

### Patch Changes

- 9bfebdd: chore: update dependencies
- e981aac: chore: update dependencies

## 0.4.3

### Patch Changes

- 6173355: chore: update dependencies

## 0.4.2

### Patch Changes

- 95dbb05: chore: update dependencies

## 0.4.1

### Patch Changes

- 496aab2: chore: update dependencies

## 0.4.0

### Minor Changes

- e1bc56a: feat(tools): add scrypt password hash methods

## 0.3.2

### Patch Changes

- 54ffeb9: chore: update dependencies

## 0.3.1

### Patch Changes

- f29ccab: chore: update dependencies
- 78a54bd: chore: update dependencies

## 0.3.0

### Minor Changes

- feat: add unocss to vitrify

## 0.2.4

### Patch Changes

- 043ca87: chore: update dependencies

## 0.2.3

### Patch Changes

- 86270ee: chore: update dependencies

## 0.2.2

### Patch Changes

- 10d3e00: chore: update packages

## 0.2.1

### Patch Changes

- 4ffae49: chore: update packages

## 0.2.0

### Minor Changes

- 3c4f8f0: chore: update dependencies

## 0.1.7

### Patch Changes

- 3d6e374: chore: update packages

## 0.1.6

### Patch Changes

- 16256e9: Update packages

## 0.1.5

### Patch Changes

- 70bebe1: chore: update @vitrify/tools dependencies

## 0.1.4

### Patch Changes

- e1c104a: fix(tools): replace \_ with . for copying hidden files

## 0.1.3

### Patch Changes

- c836280: (tools): only render .hbs file, copy the others
- e2f91b3: (tools): do not escape input ingenerated package.json

## 0.1.2

### Patch Changes

- dcf3d1e: Retrieve product name from vitrify config; deprecate plugin-env

## 0.1.1

### Patch Changes

- 78b6314: Add manualChunks config option and move env plugin to tools
