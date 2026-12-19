---
'vitrify': patch
---

Pinia Colada SSR: serialize a query cache without its pending entries. A pending entry carries
`undefined` data, which the JSON initial state turned into `null`; `hydrateQueryCache` then read
that as settled success and Vue reported hydration mismatches on routes whose server render had
been loading. Pending entries are now dropped before serialization, so the client creates them
fresh and still pending.
