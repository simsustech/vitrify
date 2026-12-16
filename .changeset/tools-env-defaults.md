---
'@vitrify/tools': patch
---

`env.read` no longer throws where the build injects no `import.meta.env`

0.5.7 passed `import.meta.env` straight into `readEnv`, so a plain server bundle — one whose build
injects no environment object — read through `undefined` and threw `Cannot read properties of
undefined (reading '<KEY>')` for every key the process does not set, including on a configured one.
Both sources default to an empty record now, and the test covers a missing source.
