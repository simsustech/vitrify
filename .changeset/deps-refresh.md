---
'vitrify': minor
'create-vitrify': patch
'@vitrify/tools': patch
---

Refresh every dependency to its current release, majors included.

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
