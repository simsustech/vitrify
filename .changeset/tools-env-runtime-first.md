---
'@vitrify/tools': patch
---

`env.read` answers with the process environment before the value baked into the bundle

`import.meta.env` is the build machine's `.env` frozen into the bundle, and it was consulted first,
so a container that set `VITE_LANG` (or any other `VITE_*` value) was served whatever the image had
been built with — a Dutch deployment read `en-US` from the image's `.env`. The run-time environment
now wins, its `_FILE` secret pointer second, and the baked value is the fallback a dev machine
without exported variables still needs. The ordering is an exported `readEnv()`, so the two
sources can be passed in by a test (`packages/tools` gains vitest, a `test/` directory and a `test`
script for it).
