---
"releaseproof": patch
---

Retry transient registry and Rekor GET failures (`429`, `502`, `503`, `504`, and network errors) up to three attempts, respecting `Retry-After`.
