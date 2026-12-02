---
'create-vitrify': patch
---

The generated projects stop depending on devcert.

Every template's devDependencies listed `devcert` beside `@vitejs/plugin-basic-ssl`, but only the
latter is imported: each template's `vitrify.config.ts` already calls the plugin's `getCertificate`.
The entry was a leftover from the devcert era, so a freshly created project installed a package it
never loaded — and one whose sudo-installed CA fails wherever root is unavailable.

The four template lists (vue, quasar, quasarmd3, fastify) lose the entry. The integration fixture
app under `packages/vitrify/test/integration/app/` moves from devcert to the plugin, matching the
config it is built with.

Verified with `lint`, `format:check`, `build` and `test` (46 tests) on this tree, each exit 0.
