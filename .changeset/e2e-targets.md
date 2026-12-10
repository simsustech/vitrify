---
'vitrify': minor
---

ReviewPlugin: answer "which spec files does this change touch?" and carry a run's progress.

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
