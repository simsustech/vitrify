---
'vitrify': minor
---

feat(review): retract, a held notes request, in-app annotate, and liveness by port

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
