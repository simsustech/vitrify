# ReviewPlugin — a dev server that is also the review server

`ReviewPlugin` turns an app's Vite dev server into the review session's server. A reviewer keeps
the page open in their browser (with an annotating browser extension that speaks the review API),
the agent edits the source, and the edit hot-reloads under the reviewer's cursor. Their notes,
questions and verdict land in a journal the agent reads; the page's own runtime errors land in the
same journal without anyone typing anything.

If you are the agent working in an app and someone says "open a review", this file is what you
need. The reviewing console and the agent's tooling are separate programs on the other end of the
wire protocol this plugin serves; nothing about them is required to wire the plugin in.

## Wire it in (one block)

For an app using this repo's vitrify (source/workspace or a release that has `ReviewPlugin`):

```ts
// vitrify.config.ts
import { ReviewPlugin } from 'vitrify/plugins'

export default {
  vitrify: {
    plugins: [
      { plugin: QuasarPlugin, options: quasarConf },
      {
        plugin: ReviewPlugin,
        options: {
          dir: '.review/default', // journal location, relative to the app root
          title: 'My App — review'
        }
      }
    ]
  }
}
```

For a plain-Vite app (no vitrify), the raw plugin is exported too:

```js
// vite.config.mjs
import { reviewVitePlugin } from 'vitrify/plugins' // or a relative path to the built file

export default {
  plugins: [
    vue(),
    reviewVitePlugin({ dir: '.review/default', title: 'Review' })
  ]
}
```

Then run the app's dev server as usual (`vitrify dev` / `vite`) and give the reviewer the URL.

**Check before trusting it:** the dev server must print

```
review: journal <app-root>/.review/default/journal.jsonl
review: api http://localhost:<port>/state
```

and `curl -s http://localhost:<port>/state` must answer `{"rev":0,"round":1,...}`. If your app
derives its CORS/OIDC origin from a host, see _Caveats_ — the plugin does not touch the app's
identity.

## What it does, and what it deliberately does not

| Does                                                                  | Does not                                           |
| --------------------------------------------------------------------- | -------------------------------------------------- |
| Answers the review API's paths on the app's own origin                | Serve, proxy or touch the app itself               |
| Writes the journal (`journal.jsonl`, `shots/`, `diag.jsonl`) in `dir` | Terminate TLS or change the app's certs            |
| Writes `dir/session.json` (pid, port, url, `api`) when it listens     | Register itself in the harness's session registry  |
| Injects a dev-only capture module for the page's errors               | Paint anything into the page, or prevent any click |
| Ships nothing in a build (`apply: 'serve'`, `command !== 'dev'`)      | Exist in `vite build` output at all                |

The paths: `GET /state`; `GET /notes?since=&wait=` (a held request that answers when a note lands);
`POST /note`, `/annotate`, `/handle`, `/reply`, `/retract`, `/question`, `/answer`, `/done`,
`/decision`, `/round`, `/diag`; `GET|POST /e2e` and `GET|POST /e2e/targets` (the change→specs
stream — `POST /e2e/targets` is the plugin's own answer, `POST /e2e` the reporter's events);
`GET|POST /review/browser`; plus `GET /diag` (the page's error tail) and `GET /review/health`.
Everything else falls through to Vite — the app owns its own routes.

`GET /notes?since=&wait=` answers with the notes after `since` **and** `kinds` — the kinds of journal
event that woke it (`note`, `reply`, `question`, `answer`, `done`, `decision`, `round`, `retract`).
`timedOut` and an empty `kinds` are the reviewer being quiet; `kinds: ["decision"]` with no notes is
an approval, which a request carrying only `notes` could not say.

`/annotate` is the agent's own annotation: the plugin drives the app's Playwright (resolved from the
app root, the dev server's own package and the repo root above each — an e2e stack already has a
browser; vitrify ships none), signs in with the app's own flow, anchors the element with the
fingerprint the console uses (`helpers/review-anchor.ts`), crops it, and writes the note.
`POST /retract` withdraws an event by rev — a journal is evidence, so the tombstone is an event too
and `state()` hides what it covered.

`/review/health` is deliberately **not** `/health`: apps very often own that name themselves (a
platform probe, `registerHealthRoutes`), and where they do the app's route answers first and the
plugin's health silently never mounts — a 200 describing the database while the reviewer's journal
may be unwritable.

## The agent's side

The plugin leaves the journal where the harness's tools look, so a session is named by **the journal
dir**, and every URL comes from that dir's `session.json` — never typed, never swept out of a port
range, never read off `/review/health` (that is the liveness probe, not the discovery mechanism).
The record carries `pid`, `port`, `url`, and an `api` block naming each command and the journal's
sibling files, so a consumer assembles neither:

```json
{
  "port": 3103,
  "url": "http://localhost:3103",
  "api": {
    "state": "http://localhost:3103/state",
    "notes": "http://localhost:3103/notes?since=0&wait=0",
    "e2e": "http://localhost:3103/e2e?since=0&wait=0",
    "targets": "http://localhost:3103/e2e/targets",
    "annotate": "http://localhost:3103/annotate",
    "browser": "http://localhost:3103/review/browser",
    "files": {
      "journal": "<app-root>/.review/default/journal.jsonl",
      "e2e": "<app-root>/.review/default/e2e.jsonl",
      "diag": "<app-root>/.review/default/diag.jsonl"
    }
  }
}
```

```sh
dir=.review/default; url=$(node -p "require('./$dir/session.json').url")
curl -s "$url/state"
curl -s "$url/notes?since=0&wait=60000"        # the reviewer's next note
curl -s -X POST "$url/annotate" -H 'content-type: application/json' \
  -d '{"page":"/employee/kennellayout","locator":"#kennel1","signIn":{"email":"…","password":"…"},"comment":"…"}'
curl -s -X POST "$url/retract" -H 'content-type: application/json' \
  -d '{"rev":41,"reason":"typed on the wrong page"}'
```

Reply to a note with `{"noteId":"n01","message":"what you did","status":"addressed"}`, so the
reviewer's console shows the answer on the note rather than an empty thread.

Do **not** use `review_open` for a dev-server review: `review_open` starts a second review server
beside the app, and two servers on one journal is the failure this plugin exists to avoid.

## `/review/browser` — one browser, lent to an agent

The human's page and the agent's page used to be two different browsers. `POST /review/browser`
launches **one** headless browser for the app under review (the app's own Playwright, resolved from
the same roots `POST /annotate` uses and lazily imported), opens it on the app's origin, and answers
with its CDP endpoint:

```sh
curl -s -X POST http://localhost:<port>/review/browser -d '{}' -H 'content-type: application/json'
# {"ok":true,"browser":{"cdp":"http://127.0.0.1:9333","origin":"http://localhost:3103"},
#  "mcp":"npx -y @playwright/mcp@latest --cdp-endpoint http://127.0.0.1:9333 --headless --ignore-https-errors"}
```

An agent registers that command as an MCP server (`pi mcp add …`) and drives the same browser — same
origin, same sign-in (the profile lives under the journal dir, so it survives a reload). `GET` reports
`{ browser, starting, mcp }` — with no Playwright it is a `200` and `browser: null`; `POST` is the
route that tries to launch, and an app with no Playwright gets `501` and the install command, never a
downloaded second copy. `POST {"close":true}` closes it; the dev server takes it down with it.

Why CDP and not MCP inside the plugin: Playwright's MCP server speaks SSE on `--port` and pi does not
support that transport, while its stdio mode is launched by the agent anyway. The endpoint is the part
only the app's dev server can provide, so that is the part it publishes.

### A dependency installed elsewhere freezes the loop

The app is served by a dev server that resolves its dependencies through the workspace's link
graph, so a `pnpm install` in a repo the app `link:`s into breaks the running server in ways git
never shows: a `link:` target rewritten to a `/tmp` mirror leaves a 22-byte placeholder where a
package should be (`Cannot find module '@modular-api/api'`), a pruned store entry leaves a dangling
symlink, and Vite's dependency cache keeps the old resolution (`/interaction/<uid>` answers **500**
with `Cannot find module 'vue-router'` — which reads as a broken login form, because that is all the
e2e capture sees).

The rule: **after any install in a repo the app links, restart the dev server, and never point an
app's `link:` at a path outside `~/Projects`.** A worker that needs a modified dependency should get
that dependency as a normal commit in its own repo — a `/tmp` mirror is invisible in `git status`
and dies with the sandbox that made it.

## The loop's five commands

Everything a review loop needs answers on the dev server's own origin. The port and every URL come
from the journal dir's `session.json` (root `port`/`url` and the `api` block, see _The agent's side_),
so nothing is typed twice.

```sh
dir=.review/default; url=$(node -p "require('./$dir/session.json').url")

# 1 what the agent changed, and which specs cover it
curl -s -X POST -H 'content-type: application/json' -d '{"changed":["src/pages/X.vue"]}' $url/e2e/targets
#   -> {"ok":true,"changed":["src/pages/X.vue"],"tests":[{"file":"…","rule":"route"}],"unmapped":[]}
#      `unmapped` is a finding about coverage, not a tool failure.

# 2 the run of those specs (its reporter posts progress to POST /e2e)
cd packages/api && E2E_OWN_STACK=0 PETBOARDING_E2E_BASE_URL=$url REVIEW_URL=$url \
  pnpm exec playwright test <the files from 1>

# 3 read the run back, from a cursor (both the agent and the console hold one)
curl -s "$url/e2e?since=0&wait=30000"        # kind=targets|test|step|run

# 4 annotate the page, signed in, anchored and cropped by the plugin
curl -s -X POST -H 'content-type: application/json' \
  -d '{"page":"/employee/agenda","locator":".q-header","comment":"…"}' $url/annotate

# 5 lend the agent a browser on the app's origin
curl -s -X POST $url/review/browser          # -> {cdp, mcp}
```

A held `GET` answers the moment **one** event lands, not when a batch is complete: one response never
replays a reporter's whole batch, so keep the `rev` it returns and ask again from it (the console and
the agent each hold their own cursor, and neither steals the other's events). `GET /e2e/targets` is
the same stream narrowed to `kind: targets` — the answer to a changed file, without the run's noise.

Three rules produce the answer and every target names the one that did: `override` (the app's own
`e2e.targets` glob), `route` (the route table says which URL a module renders and a spec's
`page.goto` says which URL it exercises — a route wired through a static import, `component: Page`
or `components: { default: Page }`, maps exactly like a dynamic one), and `name` (the module's own
name in a spec's path, a lead rather than a proof). A file no rule reaches is `unmapped`; a route
table the scanner cannot pair (a template path, a spread group) is reported in `unparsed`, never
guessed at.

**Keep a run's artefacts out of the dev server's watched root.** A report or an auth state written
under the root restarts fastify mid-run (`ERR_CONNECTION_REFUSED`, then 401 on the next file); the
plugin ignores the usual artefact paths, but a suite that writes somewhere new should point at `/tmp`.

**A clean database before a run**, not after a failure: a seed is idempotent by design, so a second
run inherits the first run's rows. Drop, migrate, seed — with the dev server stopped, because a schema
drop under a live pool answers `500` until it reconnects.

## One journal, one writer — and how that is decided

`session.json` is written when the dev server listens (pid, port, url, and the `api` block). On the
next start the plugin reads it and asks two questions: **does the recorded port answer**, and **is
the pid that answers the one the record names** (`/review/health` reports its own pid). A record left
by a killed server names a dead pid and a port this server has just bound — the answer is this
process, not a stranger — so the file is replaced and the API serves normally. A pid that answers
while its port does not
(`SIGSTOP`, a zombie, a recycled pid) is the opposite trap: `process.kill(pid, 0)` says "alive" for
all three, which is why it is not the test. When a _different_ live server really owns the journal, the
API answers **409** with its pid and port, and the app keeps serving — a refusal to mount, never a
throw inside `configureServer`.

`POST /retract {rev}` withdraws an event by tombstone. Nothing is rewritten out of the journal: the
replay keeps the withdrawal after a restart, and `state()` reports `retracted` and marks the note
`withdrawn`.

## `POST /annotate` and the app's sign-in

The route drives the app's own Playwright (resolved from the app root, the dev server's own package
(the process's cwd) and the repo root above each — a split app keeps its browser under the package
that serves it, not always the one being reviewed; vitrify ships none) and anchors the element with
the fingerprint the console uses (`helpers/review-anchor.ts`). Playwright is imported lazily, so a
dev server that never annotates never loads it.

Sign-in is **app-shaped**, because an app that authenticates with a bearer token has nothing in a
cookie jar to replay:

```json
{
  "page": "/employee/kennellayout/2026-12-05",
  "locator": "#kennel1",
  "comment": "the chip spills out of its cell",
  "signIn": { "email": "…", "password": "…" }
}
```

`signIn` takes `url`, `login`, `emailField`, `passwordField`, `submit` and `after` when the app's
login page is not the default shape. An `authState` path still works for cookie-based apps; a
sessionStorage/bearer app needs `signIn`, in the tab that will be read — sessionStorage does not
travel to a second tab.

## The page's errors: the direction that used to be missing

In dev the plugin injects a capture module (`/@vitrify-review-client`) that forwards `error`,
`unhandledrejection` and `console.error` over **Vite's own HMR websocket**
(`import.meta.hot.send('vitrify-review:diag', …)`, falling back to `POST /diag` when the socket is
disabled). The tag lands exactly once: Vite's own `tags` descriptor places it (in the head, else
the body, else after the doctype), rather than a rewritten document plus a tag. Entries land in
`dir/diag.jsonl` with message, stack, page and origin — rate-capped
(10 in the first 10 s, then one per 5 s) and deduplicated, so a render loop that throws every frame
cannot own the journal.

Read them:

```sh
curl -s http://localhost:<port>/diag?tail=20     # the tail, newest last
tail -5 .review/default/diag.jsonl             # the file itself
```

This is the "direct connection to the code" the loop was missing: HMR already showed the agent's
edits to the reviewer; now the reviewer's page failures reach the agent next to the annotations.

## Caveats worth knowing before you promise anything

- **The editor never opens on your machine.** Vite mounts `/__open-in-editor` itself, but it
  launches the editor on the machine running the _dev server_ — inside a sandbox that is nobody's
  editor. The agent's reply on the note is the road to a fix.
- **One journal, one writer.** A second dev server pointed at the same `dir` refuses to start while
  the first is alive (it reads `session.json` and checks the pid). `review_open`'s server beside a
  plugin-mounted one is the same mistake from the other side.
- **The app's origin is the review origin.** If the app derives CORS, cookies or OIDC from one host
  (an app that derives them from one origin does), the review must be opened on _that_ host — the
  plugin changes nothing about the app's identity, which is why it works without a proxy.
- **The journal is per app root.** Keep it under a gitignored `.review/`.
  One dir per review task (`dir: '.review/<slug>'`) keeps two rounds from sharing ids.
- **A numeric port may need to be published.** In a sandbox only the published spans
  (17000–17999, 19000–19999) reach the host; bind the dev server inside one and the reviewer's
  browser can reach it. The console adopts the page's own origin either way, so the number itself
  only has to be reachable.
- **Release floor.** `ReviewPlugin` shipped in vitrify 0.34.0; the e2e stream, `POST /e2e/targets`
  and `POST /review/browser` are the unreleased `minor` in `.changeset/e2e-targets.md`. An app on an
  older release needs that one, or a workspace link to this repo.
- **This is a review surface, not the harness's review server.** No Playwright crops, no registry
  entry, no `hostPort` mapping. Those belong to a harness that drives a review server of its own.

## Files

| File                               | What it is                                                                                                             |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `index.ts`                         | `reviewVitePlugin` (the raw Vite plugin) and `ReviewPlugin` (vitrify's shape, dev-only); capture module; session write |
| `api.ts`                           | The API itself: journal replay, the routes, `GET /diag`, the diag writer, the e2e stream                               |
| `annotate.ts`                      | `POST /annotate`'s browser: Playwright resolution, the app's sign-in, `ANCHOR_SOURCE` injection, the crops             |
| `browser.ts`                       | `POST /review/browser`: one persistent Chromium, its CDP endpoint, the MCP hint                                        |
| `e2e.ts`                           | The change→specs mapping: the route table's scanner, the route/name/override rules                                     |
| `reporter.ts`                      | The Playwright reporter that posts a run's progress to `POST /e2e`                                                     |
| `../../test/review-plugin.test.ts` | The whole claim against a real Vite dev server, including a real websocket client                                      |
| `../../test/loop-runbook.test.ts`  | The five commands of the loop, in order, against a real dev server; a doc that drifts fails here                       |

The API in `api.ts` replaced an earlier implementation of the same paths. The client on the
other end pins its side against these scenarios, so the two cannot drift silently: if you change a
route or a payload here, the client's parity suite is what tells you.
