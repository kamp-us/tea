---
"@kampus/tea": minor
---

**Breaking:** On a store that keeps a log (`eventSourcedStore`), every `interpret` cell says what a restart may do with a request whose reply never came back. Before this, a wake always sent it again, which could start a second build or make a second charge.

Wrap each cell with the new `recover(handler, choice)` from `@kampus/tea/promise` or `@kampus/tea/effect`. The choice is `{ _tag: "repeat" }` when a second send is harmless, `{ _tag: "receipt", key }` when the receiver keeps the key, the input and its first outcome in one write, `{ _tag: "query", key, withinMs, ask }` when it can say what became of a key, or `{ _tag: "hold", key, check }` when none of these is true. A cell without one does not compile, and where the store's type was widened the run is refused at start with `RecoveryUndeclaredError`, before anything is loaded or sent. Runs on other stores change nothing.

Work that a restart cannot settle stays owed and is reported to `onError` as an `UnresolvedDeliveryNotice` with its key and what to check, while the rest of the run goes on. A receiver's answer that the Cmd's schemas refuse counts as no answer, and so does a throw from a handler called again: it is reported with its key and no longer rejects `ready`. A handler's first call is unchanged.

For an agent, declare `recovery` on each `tool()` and `modelRecovery` on `defineAgent`; a wrapper passed to `.with` declares again with `recover`. A tool handler is now handed `call`, whose `id` and `callId` make a key for the receiver, and may return `owed()` when it does not know what became of its request. A run that waits on such a call rejects with a `DriveStalledError` that names it, without waiting for `deadlineMs`. `DriveFailedError` names one the run left behind.
