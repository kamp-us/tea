---
"@kampus/tea": minor
---

**Additive (declaration only): `eventSourcedStore` takes an optional `guard`, and `./persistence` exports its type, `LogGuard`.** A host that must run its own check around a logged store, such as that it still holds a lease, passes `guard` instead of wrapping the store. It runs once around each operation: reads the store answers from memory (`Cmd.answers(ctx).kept`), `logState` and `readLog()`, writes, and a save the log already keeps. What it throws reaches the caller as thrown, or as the `cause` of the engine's error; refusing a read or a repeated save does not end the run's writes. It may run a failed operation again: the retry recovers its own append and never takes over a log another writer moved.

A wrapper that listed the store's methods lost the store's in-memory view, so the engine read the whole log for every owed Cmd: 128 inputs read 82,048 entries, and the same run with `guard` reads none after boot. A wrapper that spread the store kept the view, and its checks never ran for a read the view answered. Neither ran its checks for a save repeated in the same activation, which the engine answers itself. [Guard every operation of a logged store](https://github.com/kamp-us/tea/blob/main/packages/tea/docs/how-to/guard-a-logged-store.md) names both. A store without a `guard` behaves as before.
