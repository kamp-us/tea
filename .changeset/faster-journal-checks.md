---
"@kampus/tea": patch
---

Speed up `journalConformance` in `@kampus/tea/testing/pbt` by extending each model stream in place and building the path to a mismatched record only on failure. The driver still receives the same reads, writes and timing checks.
