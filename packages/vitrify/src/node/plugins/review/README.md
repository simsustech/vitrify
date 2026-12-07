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
| Answers the review API's ten paths on the app's own origin            | Serve, proxy or touch the app itself               |
| Writes the journal (`journal.jsonl`, `shots/`, `diag.jsonl`) in `dir` | Terminate TLS or change the app's certs            |
| Writes `dir/session.json` (pid, port, url) when it listens            | Register itself in the harness's session registry  |
| Injects a dev-only capture module for the page's errors               | Paint anything into the page, or prevent any click |
| Ships nothing in a build (`apply: 'serve'`, `command !== 'dev'`)      | Exist in `vite build` output at all                |

The paths: `GET /state`; `POST /note`, `/handle`, `/reply`, `/question`, `/answer`, `/done`,
`/decision`, `/round`, `/diag`; plus `GET /diag` (the page's error tail) and `GET /review/health`.
Everything else falls through to Vite — the app owns its own routes.

`/review/health` is deliberately **not** `/health`: apps very often own that name themselves (a
platform probe, `registerHealthRoutes`), and where they do the app's route answers first and the
plugin's health silently never mounts — a 200 describing the database while the reviewer's journal
may be unwritable.

## The agent's side

The plugin leaves the journal where the harness's CLI already looks, so the tools work with a single
extra argument — **the journal dir as `task`**:

```
review_notes({ task: "/abs/path/to/app/.review/default" })
review_ask({ ... })
```

and from a shell, with whatever client speaks this API.

The CLI reads the port from that dir's `session.json`; never pass `--port` unless the file is
stale. Reply to a note with `reply --id n01 --message "what you did" --status addressed`, so the
reviewer's console shows the answer on the note rather than an empty thread.

Do **not** use `review_open` for a dev-server review: `review_open` starts a second review server
beside the app, and two servers on one journal is the failure this plugin exists to avoid.

## The page's errors: the direction that used to be missing

In dev the plugin injects a capture module (`/@vitrify-review-client`) that forwards `error`,
`unhandledrejection` and `console.error` over **Vite's own HMR websocket**
(`import.meta.hot.send('vitrify-review:diag', …)`, falling back to `POST /diag` when the socket is
disabled). Entries land in `dir/diag.jsonl` with message, stack, page and origin — rate-capped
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
- **Release floor.** `ReviewPlugin` is a vitrify `minor` (changeset `.changeset/review-plugin.md`)
  on top of 0.33.0; an app on an older release needs this one, or a workspace link to this repo.
- **This is a review surface, not the harness's review server.** No Playwright crops, no registry
  entry, no `hostPort` mapping. Those belong to a harness that drives a review server of its own.

## Files

| File                               | What it is                                                                                                             |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `index.ts`                         | `reviewVitePlugin` (the raw Vite plugin) and `ReviewPlugin` (vitrify's shape, dev-only); capture module; session write |
| `api.ts`                           | The API itself: journal replay, the ten routes, `GET /diag`, the diag writer                                           |
| `../../test/review-plugin.test.ts` | The whole claim against a real Vite dev server, including a real websocket client                                      |

The API in `api.ts` replaced an earlier implementation of the same ten paths. The client on the
other end pins its side against these scenarios, so the two cannot drift silently: if you change a
route or a payload here, the client's parity suite is what tells you.
