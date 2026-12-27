---
"@kampus/tea": minor
---

**Additive (declaration only): `eventSourcedStore` takes an optional `guard`, and `./persistence` exports its type, `LogGuard`.** A host that must run its own check around a logged store, such as that it still holds a lease, passes `guard` instead of wrapping the store. It runs once around each operation: reads the store answers from memory (`Cmd.answers(ctx).kept`), `logState` and `readLog()`, writes, and a save the log already keeps. What it throws reaches the caller as thrown, or as the `cause` of the engine's error; refusing a read or a repeated save, before or after a restart, does not end the run's writes. A Cmd whose read was refused before its cell ran stays owed; a repeat of its input's `id` runs it, or confirms it when its `loggedCmd` finds the State no longer asks for it. It may run a failed operation again after it reads its lease again: the retry recovers an append whose reply was lost, and a `StoreConflictError` is final.

A wrapper that listed the store's methods lost the store's in-memory view, so the engine read the whole log for every owed Cmd: 128 inputs read 82,048 entries, and the same run with `guard` reads none after boot. A wrapper that spread the store kept the view, and its checks never ran for a read the view answered. Neither ran its checks for a save repeated in the same activation, which the engine answers itself. [Guard every operation of a logged store](https://github.com/kamp-us/tea/blob/main/packages/tea/docs/how-to/guard-a-logged-store.md) names both.

**Without a `guard`, `eventSourcedStore` reads, writes and refuses as before, and two things change in how the engine drives any logged store, a custom one included.**

- When `appendMessage` answers `appended: false`, the engine tells a message still to be applied from a repeat by `entry.seq`, and no longer reads the log to find out. A custom store must answer with the position the log keeps that message at, or `0` for a repeat whose message it has dropped, as `eventSourcedStore` does.
- When the read before a Cmd is handed out fails, a repeat of its input's `id` hands that Cmd out. Before, the repeat failed with the first error until the run was opened again.
