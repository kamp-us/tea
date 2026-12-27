---
"@kampus/tea": patch
---

Add a how-to for restarting a Node run without repeating a write. It kills a process part way, reads its `fileJournal` log from a new one with `logState` and `logLedger`, then wakes it. Both package indexes find it under "restart". No export, type or runtime behavior changes.
