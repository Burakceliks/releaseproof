---
"releaseproof": patch
---

Registry and Rekor downloads are now capped (512 MiB for tarballs, 32 MiB for JSON) and fail with a tool error instead of buffering unbounded responses in memory.
