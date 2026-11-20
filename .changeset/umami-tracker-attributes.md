---
'vitrify': minor
---

`vitrify.analytics.umami` now covers every attribute the Umami tracker reads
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
