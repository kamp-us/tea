---
"@kampus/tea": minor
---

`logOwed(store)` gives the deliveries a log still owes, the same entries in the same order as `logLedger(await store.readLog()).surviving()`, read from the newest checkpoint and the frames after it instead of from the whole log. It starts no handler, and each Cmd is as the log stores it. A host that asks on every alarm or poll whether a run owes anything pays for the checkpoint and its tail, not the length of the log. A log whose newest checkpoint cannot be used, or a store that is not made by `eventSourcedStore`, is read whole, and a log nothing has written to owes nothing.
